# Design Doc: review-orchestrator

- ステータス: プロトタイプ（未リリース）
- 最終更新: 2026-11-29
- 要件と仕様: [mvp-spec.md](mvp-spec.md)
- 決定の経緯: [adr/](adr/README.md)

この文書は、**今の実装がどういう構造で、どう動くか**を説明する。何を作るか（要件）は仕様書に、なぜそう決めたかはADRに書く。

## 1. 概要

PRごとに、誰がレビューすべきか（CIのみ、安価なLLMレビュアー、CodeRabbitのような外部サービス、メンテナ、またはその組み合わせ）を決め、その計画に沿ってマージをゲートする。結果は `review-gate` というCheck runとラベルで出す。

```mermaid
flowchart LR
    subgraph runtimes["実行形態（ADR 0007）"]
        action["GitHub Action<br/>src/apps/action"]
        node["Node サーバー<br/>src/apps/server"]
        worker["Cloudflare Worker<br/>src/apps/worker"]
        cli["CLI<br/>src/apps/cli"]
    end
    server["サーバー本体<br/>src/server<br/>webhook・App認証・PRごとの状態"]
    engine["エンジン<br/>src/engine<br/>decide → progress → publish"]
    core["コア（入出力なし）<br/>src/core<br/>ルール・レベル解決・戦略・ゲート・判断ログ"]
    policy["ポリシー<br/>src/policy"]
    checkers["checker<br/>src/checkers"]
    triage["トリアージ<br/>src/triage"]
    adapters["レビュアー<br/>src/adapters<br/>self・coderabbit・人の承認"]
    llm["LLMクライアント<br/>src/llm"]
    gh["GitHubポート<br/>src/github"]

    action --> engine
    cli --> engine
    node --> server
    worker --> server
    server --> engine
    engine --> core
    engine --> policy
    engine --> checkers
    engine --> triage
    engine --> adapters
    triage --> llm
    adapters --> llm
    engine --> gh
    adapters --> gh
```

## 2. 層と責務

| 層           | ディレクトリ   | 責務                                                                                 | 依存してよいもの              |
| ------------ | -------------- | ------------------------------------------------------------------------------------ | ----------------------------- |
| コア         | `src/core`     | レベル、パスのルール、レベルの解決、戦略の計画、ゲート、判断ログの埋め込み、レポート | ポリシーの型だけ。入出力なし  |
| ポリシー     | `src/policy`   | YAMLの読み込み、valibotでの検証、`${VAR}` の置換、ハッシュ                           | コア                          |
| checker      | `src/checkers` | 差分から決定的に根拠を確かめる                                                       | コア                          |
| トリアージ   | `src/triage`   | プロンプトの組み立て、LLMの出力の検証                                                | LLMクライアント               |
| レビュアー   | `src/adapters` | 起動と観測（self、coderabbit）、人の承認の判定                                       | GitHubポート、LLMクライアント |
| エンジン     | `src/engine`   | 判断・進行・公開の流れ、ボット承認                                                   | 上のすべて                    |
| GitHubポート | `src/github`   | GitHub APIの抽象（`GitHubPort`）とOctokitの実装                                      | —                             |
| サーバー本体 | `src/server`   | webhookの検証と振り分け、App認証、PRごとの状態とキューの抽象                         | エンジン                      |
| 入口         | `src/apps/*`   | 実行形態ごとの起動                                                                   | エンジン、サーバー本体        |

テストでは、`GitHubPort` とLLMクライアントを偽物に差し替える（`test/fakes.ts`）。

## 3. PRの処理の流れ

```mermaid
sequenceDiagram
    participant GH as GitHub
    participant RT as 実行形態（Action / サーバー）
    participant EN as エンジン
    participant LLM as LLM
    participant RV as レビュアー

    GH->>RT: PRイベント
    RT->>EN: handlePullRequest
    EN->>GH: PRの情報と差分（チェックアウトしない）
    EN->>GH: ポリシー（ベースコミットから）
    EN->>GH: 既存のreview-gateの判断
    alt 同じheadとポリシーの判断がある
        EN->>EN: 判断を再利用
    else 以前のheadに、変更が同じで同じポリシーの判断がある（rebase）
        EN->>EN: 完了したレビューを引き継ぐ
    else ない
        EN->>EN: パスのルール → rule level
        EN->>LLM: トリアージ（提案レベル）
        EN->>EN: checker → レベルの解決 → 戦略の計画
    end
    EN->>RV: 観測・起動（cascade、fallback、デバウンス）
    EN->>GH: 人の承認の確認
    EN->>EN: ゲートの判定
    EN->>GH: Check run、ラベル、（設定なら）ボットの承認
```

1. **判断（decide）**: ルール、トリアージ、checker、レベルの解決（[ADR 0002](adr/0002-llm-raises-freely-lowers-with-evidence.md)、[0003](adr/0003-deterministic-evidence-backed-downgrades.md)）、戦略の計画。結果は判断（Decision）として1つのオブジェクトにまとまる。
2. **進行（progress）**: 起動済みのレビュアーを観測し、計画が必要とする次のレビュアーを起動する。何度呼んでも安全（冪等）で、レビューのイベントのたびに呼ばれる。
3. **公開（publish）**: Check run（判断ログを埋め込む）、ラベル、ボットの承認、Approveボタン。

## 4. データ

### 4.1 判断（Decision）

`src/core/types.ts` の `Decision`。Check runのsummaryに、base64のJSONで埋め込む（[ADR 0005](adr/0005-decision-log-in-check-runs.md)）。

- 入力の識別: `repo`、`pr`、`headSha`、`baseSha`、`policyHash`、`policySource`
- 判定: `rule`、`triage`、`checkers`、`resolution`（最終レベル、適用したか、監査、下げる判断の結果）
- 進行: `steps`（レビュアーごとの状態）
- ゲート: `gate`（結論、強制した場合の結論、理由、人の承認とその方法）
- 見逃し候補: `missCandidate`

### 4.2 PRごとの状態（サーバーだけ）

`src/server/types.ts` の `PrState`。最新のheadを最初に受け取った時刻（デバウンス用）、まだ判断に取り込んでいないボタンのクリック、処理中に新しい仕事が来たかを見分ける版番号。処理の途中で届いたイベントは、`mergeAfterRun` で失わないように合成する。

## 5. 実行形態

|                | GitHub Action                | Nodeサーバー                 | Cloudflare Worker          |
| -------------- | ---------------------------- | ---------------------------- | -------------------------- |
| 入口           | `src/apps/action/main.ts`    | `src/apps/server/main.ts`    | `src/apps/worker/index.ts` |
| トリガー       | ワークフローのイベント       | webhook                      | webhook                    |
| PRごとの直列化 | ワークフローの `concurrency` | プロセス内のPromiseの連鎖    | Durable Objectの `alarm()` |
| デバウンス     | 待機してheadを確かめる       | タイマーで再評価を予約       | `setAlarm` で再評価を予約  |
| 身元           | `github-actions[bot]`        | 利用者のApp（`<slug>[bot]`） | 利用者のApp                |
| Approveボタン  | 不可                         | 可                           | 可                         |
| 状態の保存     | なし（Check runのみ）        | メモリ（再起動で消える）     | Durable Objectのストレージ |

デバウンスは `RunContext.debounce` に抽象化した。`"ready"`（進める）、`"superseded"`（新しいコミットが来たので中止）、`"wait"`（まだ待つ。再評価は予約済み）のいずれかを返す。

### ボタンによる承認の流れ（サーバー）

```mermaid
sequenceDiagram
    participant M as メンテナ
    participant GH as GitHub
    participant S as サーバー
    participant Q as PRごとのキュー
    participant EN as エンジン

    EN->>GH: review-gate（Approveボタン付き）
    M->>GH: Approveをクリック
    GH->>S: check_run.requested_action（Appにだけ届く）
    S->>S: 署名の検証、Appとチェック名の確認
    S->>Q: クリックを状態に追加して予約
    Q->>EN: 再評価（クリックを渡す）
    EN->>GH: 押した人の権限、headの一致を確認
    EN->>GH: review-gate（成功、ボタンなし）、ボットの承認
```

## 6. 拡張点

- **レビュアー**: `ReviewerAdapter`（`trigger` と `observe`）を実装し、`src/adapters/index.ts` に登録する。
- **checker**: `src/checkers/index.ts` に追加し、`CHECKER_IDS` に名前を加える。APIのデータだけを使い、疑わしいときは `false` を返す。
- **LLMプロバイダ**: `LlmClient`（`generateJson`）を実装する。Claudeは公式SDK、それ以外はOpenAI互換のエンドポイント。
- **実行基盤**: `PullRequestQueue` を実装し、`createWebhookHandler` と `processPullRequest` を呼ぶ入口を書く。

## 7. セキュリティの境界

[ADR 0004](adr/0004-safety-invariants.md) の不変条件のほかに:

- サーバーは、署名が一致しないwebhookを拒否し、`ALLOWED_REPOS` にないリポジトリを処理しない。
- ボタンのクリックは、押した人が設定したメンテナで書き込み権限を持ち、Check runが現在のheadのものであるときだけ承認として扱う（[ADR 0008](adr/0008-approval-design.md)）。
- コミットするバンドルはminifyしない（[ADR 0009](adr/0009-toolchain.md)）。

## 8. テスト

- `npm run check`: 型チェック、Oxlint、Oxfmt、vitest。
- 単体テスト: ルール、checker、レベルの解決（プロンプトインジェクションのケースを含む）、戦略とゲート、トリアージのプロンプト、ポリシー、承認、サーバー（署名、イベント、ハンドラー、キュー、デバウンス、ボタン）。
- 結合テスト: 偽物の `GitHubPort` を使い、PRの処理を端から端まで（`test/engine.test.ts`、`test/server.test.ts`）。
- 手動で確かめたこと: 実在のリポジトリでの `explain`（読み取りのみ、LLMなし）、ローカルでのNodeサーバーと `wrangler dev`（署名付きのテスト用webhook）。

## 9. 既知の制約

仕様書の §16 と §18.6 にまとめている。主なもの:

- 実際のリポジトリで、ActionやAppとして動かしたことはない。LLMも実際には呼んでいない。
- CodeRabbitの、指摘が0件のときの振る舞いと、自動レビューを無効にしたときの起動方法は未確認。
- ボットの承認が、ブランチ保護の必須の承認件数に数えられるかは未確認。
- Nodeサーバーは1プロセスで動かす前提で、再起動すると待機中の予約が消える。
