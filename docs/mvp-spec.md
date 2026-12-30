# Review Orchestrator（仮称）MVP仕様

- ステータス: Draft
- 作成日: 2026-11-29
- 最初の導入先: メンテナ自身のOSSプロジェクト

---

## 1. MVPで証明すること

レビューエージェント自体の精度ではなく、**レビュー資源の配分を最適化しても、品質は落ちない**ことを証明する。

| #   | 仮説                                                                                                          | 測り方                                                        |
| --- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| H1  | 変更のリスクを判定して振り分ければ、外部レビュアー（CodeRabbit）の呼び出し回数を減らせる                      | 全PRをCodeRabbitに回した場合と比べた呼び出し回数              |
| H2  | 振り分けで減らしても、重大な問題の見逃しは増えない                                                            | 監査サンプルと `review-miss` ラベルで確定した見逃し件数       |
| H3  | LLMによる「リスクを下げる判断」の正しさは、カテゴリごとに測定できる。実績が出たカテゴリから自律性を広げられる | カテゴリ（downgrade class）ごとの見逃し率と、昇格・降格の履歴 |

H3がこのプロダクトの中心になる。AIに任せる範囲を広げるかどうかを、実績データに基づき、コードとして管理できるようにする。

---

## 2. 設計原則

1. **下げる判断には、LLMの外にある根拠か、測定された実績が必要。** LLMはリスクを自由に上げてよい。下げられるのは次のどちらかを満たすときだけ:
   - 決定的に検証できる根拠（checker）がある
   - そのカテゴリで十分な実績があり、段階的委譲（§6）で許可されている
2. **自律性を広げるのは人間、狭めるのは自動。** 昇格はポリシーファイルの変更として人間がレビューする。降格は、見逃しが確定した時点で自動的に効く。
3. **失敗したらルールの判定に戻る。** LLMが失敗した、出力が不正だった、checkerが失敗した、といった場合は、パスのルールで決まったレベルを使う。「スキップ」側には倒さない。
4. **PRのコードは実行しない。** diffやメタデータはAPIで取得し、PRのブランチはチェックアウトしない。
5. **すべての判断を記録し、再現できるようにする。** 判断には `head_sha`・`base_sha`・ポリシーのハッシュを紐づける。同じ入力からは同じ判定を再計算できるようにする（LLMの出力も記録する）。

---

## 3. スコープ

### MVPに含めるもの

- GitHub Action（判定とゲート）と、CLI（過去PRの再判定・集計・レポート）
- リスク判定: パスのルール、LLMトリアージ、決定的checker
- 下げる判断のポリシー（downgrade policy）と、段階的委譲（shadow → sampled → trusted）
- レビュアーは3種類:
  - `self`: LLMレビュー1種
  - `coderabbit`: コメントまたはラベルで起動
  - `human`: メンテナの承認
- 戦略は5種類: `skip` / `review` / `cascade` / `handoff` / `fallback`
- 出力: Check run、ラベル、PRコメント（自前レビューの指摘）
- 判断ログ（Check runの出力に埋め込む）
- 監査サンプリングと、見逃しの記録
- 承認の設計（§17）: オーケストレーター自身による承認、人の承認の受け付け方、自己承認への対策
- 利用者が自分で作って自分でホストするGitHub App（§18）。Node版とCloudflare版。MVPの後半（M6）で実装する

### MVPに含めないもの（Phase 2以降）

- OSS側がホストする公開App、SaaS、課金、ダッシュボード（当面は検討しない）
- 指摘検証エージェント（Review of Reviews）
- `parallel` / `consensus` 戦略
- 構文木の比較など、高度なchecker
- 状態を保存する専用ストレージ（D1/R2など）
- 自動での昇格（MVPでは推薦の出力まで）

---

## 4. 用語

| 用語            | 定義                                                                   |
| --------------- | ---------------------------------------------------------------------- |
| Review Level    | `L0`〜`L4`の5段階。L0=自明（CIのみ）、L1=低、L2=中、L3=高、L4=重大     |
| rule level      | パスのルールから決まるレベル。複数のルールに一致した場合は最大値       |
| floor           | ルールで指定する下限。どんな条件でも、これより下げない                 |
| proposed level  | LLMトリアージが提案するレベル                                          |
| claim           | LLMが「下げてよい」根拠として挙げる主張。checkerのIDで表す             |
| checker         | claimを決定的に検証する関数。LLMは使わない                             |
| downgrade class | 「下げる判断」のカテゴリ。必要なchecker、委譲段階（stage）、実績を持つ |
| stage           | downgrade classの委譲段階。`off` / `shadow` / `sampled` / `trusted`    |
| final level     | 最終的に適用されるレベル                                               |
| strategy        | final levelに対応するレビューの進め方                                  |
| decision        | 1つの `head_sha` に対する判定結果。ログの単位                          |

---

## 5. 処理フロー

```text
PRイベント
  │
  ├─ 1. コンテキスト収集（GitHub API。チェックアウトしない）
  │     変更ファイル・パッチ・ステータス（added/modified/renamed）・作者との関係（author_association）
  │     ラベル・ベースブランチのポリシーファイル
  │
  │     同じheadとポリシーの判断があれば再利用する。新しいheadに判断がなくても、以前のhead（最大5件）に
  │     変更の内容キー（`patch_key`）とポリシーのハッシュが同じ判断があれば（rebase）、トリアージ・レベル・
  │     完了したレビュー結果を引き継ぎ（ステップのnoteに「unchanged since <sha7>」）、レビュアーを起動しない。
  │     引き継ぐのは完了したステップだけで、それ以外は通常どおり起動する。selfレビューは新しい投稿をせず、
  │     古いレビューを折りたたまない。ゲートとボット承認は新しいheadについて通常どおり判定する。
  │     内容キー: ファイルごとのパス・旧パス・状態・パッチ（hunkヘッダの行番号と見出しは除く）のSHA-256。
  │     パッチのないファイル（バイナリや巨大な差分）やファイル一覧の切り詰めがあるとキーを作らず、再利用しない。
  │
  ├─ 2. ルールによる判定 → rule level, floor, require_human
  │
  ├─ 3. LLMトリアージ → proposed level, reasons
  │     （失敗・不正な出力 → proposed level = rule level）
  │
  ├─ 4. checkerを実行 → 通ったchecker（LLMの出力とは無関係に、毎回すべて実行する）
  │
  ├─ 5. レベルを決める（§6.2）→ final level, applied/shadow, 該当したclass
  │
  ├─ 6. 戦略を実行（§7）
  │     ・selfレビューを実行してPRにレビュー（COMMENT）として投稿する（差分内の行はインラインコメント、それ以外と要約はレビュー本文。投稿に失敗したらPRコメントにフォールバック）
  │       新しいheadをレビューしたら、同じレビュアーの古いheadのレビューは本文を「Superseded by review of <sha7>」の1行に置き換え、インラインコメントとフォールバックのPRコメントはOUTDATEDとして折りたたむ（失敗しても実行は失敗させない）
  │     ・必要ならCodeRabbitを起動する
  │     ・監査サンプルに当たったら、元のレベルの戦略も実行する
  │
  └─ 7. 結果を出力
        Check run `review-gate`（判断ログのJSONを埋め込む）
        ラベル `review:Lx`、`rv:class:<name>`（shadowで記録したか、下げた場合）
```

レビューの完了（CodeRabbitのレビュー投稿、メンテナの承認）を受けて、ゲートを再評価する（§9）。

---

## 6. リスク判定

### 6.1 LLMトリアージ

入力:

- 変更ファイルの一覧、パッチ（サイズの上限を超えたら切り詰め、その旨を明示する）
- ルールによる判定結果（rule level と floor）
- PRのタイトルと本文。**信頼できない入力**として区切り、そこに書かれた指示には従わないようシステムプロンプトで明示する。ただし安全性はこれに頼らない（§10）

出力（JSON Schemaで検証する。違反した出力は失敗として扱う）:

```json
{
  "proposed_level": "L1",
  "reasons": ["ロックファイルのみの更新で、マニフェストの変更はない"],
  "confidence": 0.86,
  "requires_maintainer": false
}
```

- `requires_maintainer` は、レベルにかかわらずメンテナの判断が要る変更（セキュリティ境界、認証情報、unsafe/FFI、アプリが外へ送るデータ、戻せないデータ変更など）で真にする。ポリシーの `triage.require_human: true` のときだけ効く（既定 `false`。このときも `adapter: human` のレビュアーが要る）。メンテナを増やすだけで、ルールや戦略の `require_human` を外すことはない。トリアージが失敗したときは立たない。

- LLMの主な役割は、パスのルールでは分からないリスクを見つけて**レベルを上げる**こと。
- 下げる提案もできるが、それが効くのはLLMの判断だけで下げるclass（`requires: []`）に対してだけ。checkerで根拠を確かめられる下げる判断には、LLMの出力は関係しない（§6.2）。
- LLMの `confidence` は記録するだけで、判定に使わない。
- `triage.decision_model` を設定すると、LLMの前に判定モデルに尋ねる。`stage: shadow`（既定）は両方に尋ね、LLMの結果を使って両方を記録する。`stage: trusted` は、判定モデルの確率が `min_confidence` 以上ならLLMを呼ばず、それより低いか失敗したときだけLLMに尋ねる（ADR 0022）。

#### 判断基準の調整

LLMがどう判断してレベルを決めるかは、ポリシーの `triage.prompt` でリポジトリごとに調整できる。

```yaml
triage:
  adapter: openai-compatible
  # ...
  prompt:
    levels: # 各レベルの説明を置き換える（指定したレベルだけ）
      L3: "high; 課金・請求に関わる変更すべて"
    instructions: | # 判断の指針を追記する
      リトライ処理の変更は少なくともL3とする。
    instructions_path: .github/review-triage.md # 長い指針はファイルに書ける
```

- システムプロンプトは「決まった規則」と「リポジトリの指針」を組み合わせて作る。指針は `<repository-guidance>` で区切って、決まった規則の間に入れる。
- 決まった規則は指針で変えられない。上げる提案が常に優先されること、下げる提案は記録されるだけでポリシーが許す範囲でしか適用されないこと、PR作者が書いた文章は指示として扱わないこと、出力の形式の4つ。
- そのため、指針でできるのは**LLMの判断を変えること**だけ。下げる判断を適用させることはできない（根拠のある下げる判断はもともとLLMに依存せず、LLMの判断だけで下げるclassはstageの制約を受ける）。
- `instructions_path` のファイルは、ポリシーと同じくベースブランチから読む。内容はポリシーのハッシュに含めるので、変更すると判断が再計算される。
- `instructions_path` のファイルを変更するPRは、ルールの有無にかかわらずL4・下限L4として扱う（メンテナがいれば承認必須）。判断基準の変更は、ポリシーの変更と同じ重さでレビューする。

#### `self` レビュアーの指針と文脈

LLMのレビュアー（`anthropic` / `openai-compatible` / `bedrock` / `claude-code`）には、`triage.prompt` と同じ形の `prompt`（`instructions`、`instructions_path`。`levels` はなし）と、`context.full_files`（既定 `false`）を指定できる。

```yaml
reviewers:
  self:
    adapter: anthropic
    prompt:
      instructions_path: .github/review-guidance.md
    context:
      full_files: true
```

- 指針は `<repository-guidance>` で区切って、決まったレビュー規則の間に入れる。決まった規則は指針で変えられない。
- `instructions_path` のファイルは、トリアージの指示ファイルと同じくベースブランチから読み、ポリシーのハッシュに含める。変更するPRはルールの有無にかかわらずL4・下限L4（`reviewer-instructions`）で、コメントによる承認は受け付けない。
- `full_files: true` のとき、変更されたファイル（削除を除く）の、headコミットでの内容を差分の後ろに `<untrusted kind="file">` で区切って加える。`max_patch_chars` の残りの範囲内で、入らないファイルは省く（最大50ファイル）。`model_input.exclude` に一致するファイル（リネーム前後のどちらかが一致する場合を含む）は取得も送信もしない。
- `context.inline_patch_chars`（ADR 0025、既定は `max_patch_chars` と同じ）: メッセージに入れる差分の上限。残りは `read_diff` で読ませる。ツールを使えないレビュアーには効かない。
- `context.intent`（ADR 0027、既定 `false`）: コミットの説明と、説明がキーワードでリンクした同じリポジトリのIssue（3件まで）を渡し、変更後に成り立つべきことをコードと照らし合わせさせる。結果の件数を `note` に残す。
- `context.rereview`（ADR 0028、`full`（既定）か `changed_files`）: `changed_files` では、2回目以降のレビューに、前に最後まで読んでから変わったファイルの差分だけを渡す。読んだファイルはレビュー本文の2行目の隠しコメントに記録し、自分のログインの投稿からだけ読む。
- `adapter: claude-code`（ADR 0030）: 自分のPCなどでログイン済みのClaude Codeを `claude -p` で呼ぶ。Claudeのプランの利用枠を使い、APIキーは使わない。GitHubのホストするランナーでは使えない。トリアージにも指定できる。
- `claude-code` は、PRが本人のものだという証明（`OwnWork`、ADR 0033）がないと起動できない。証明はGitHubに問い合わせて作り、ポリシーでは変えられない。ほかのアダプタには要らない。
- `via: queue`（ADR 0032、既定はなし）: モデルの呼び出しを、`queue`（SQSとDynamoDB）を通して自分のPCのワーカーに任せる。トリアージにも指定できる。`claude-code` で使うときは `model_use` が必須。ワーカーが動いていなければ待たず、結果は定期実行（`schedule`）が拾う。待っている間は、メンテナの承認でも解除できる。
- `tools`（ADR 0017）: `repository`（既定 `true`）と `max_calls`（既定 20）。`anthropic` / `bedrock` / `claude-code` のレビュアーは、レビュー中にリポジトリを読み取り専用で調べられる。`openai-compatible` のレビュアーは、`tool_calls: true` のときだけ使える（ADR 0034）。詳細は下の「検証済みの指摘とリポジトリツール」。

- `passes`（ADR 0020）: `single`（既定）か `two_stage`。`two_stage` は、疑わしい点を広く挙げる呼び出しと、それを確かめる完全なレビューの2回に分ける。投稿するのは2回目の指摘だけ。1回目が失敗したら1回のレビューとして続け、`note` に残す。
- `context.guidelines`（ADR 0020、既定は無効）: 変更したファイルに関係する `AGENTS.md`（`agents_md`、既定 `true`）と、`files`（`path` と、対象の `paths`）を、ベースコミットから読んで `<repository-rules>` で区切って渡す。合計60,000文字まで。`model_input.exclude` に一致するものとシンボリックリンクは読まない。ポリシーのハッシュには含めない。

#### モデルに送らないファイル

ポリシーの `model_input.exclude`（globの配列、既定は `[]`）に一致するファイルは、パッチをトリアージと `self` レビュアーに送らない（パスと行数は一覧に残し、印を付ける。リネームは変更前後のどちらかが一致すれば対象）。タイトルとPRの説明は送る。トリアージ結果には `withheldFiles` を記録し、1以上のときは `requires: []` のclassは一致しない（理由は `model_input_withheld`）。詳細は [ADR 0012](adr/0012-withhold-paths-from-model-input.md)。

### 6.2 レベルの決め方

```text
input: rule_level, floor, proposed, passed_checkers, author, policy

if proposed > rule_level:
    return (proposed, applied=true, class=null)   # 上げる判断は根拠なしで採用し、常に優先する

bound = max(floor, rule_level - policy.downgrade.max_steps)

candidates = []
for c in policy.downgrade.classes:
    if c.requires is not empty:
        # 根拠のあるclass: checkerだけで決まる。LLMの出力は見ない
        if c.requires ⊆ passed_checkers:
            target = c.allowed_levels のうち、bound 以上かつ rule_level 未満で最も低いレベル
    else:
        # LLMの判断だけのclass: LLMが下げる提案をしたときだけ
        if proposed < rule_level:
            target = max(proposed, bound)  # allowed_levels に含まれ、rule_level 未満のときだけ
    target があれば candidates に加える

if candidates is empty:
    return (rule_level, applied=true, class=null,
            reason = LLMが下げる提案をしていなければ "not_a_downgrade"、
                     していれば "blocked_by_floor" か "no_matching_class"。
                     除外したファイルがあって LLMのclassが使えなかったときは "model_input_withheld")

cls = 実効stageが最も進んだ候補（同じなら requires が多い方、次に target が低い方）
stage = effective_stage(cls)               # §6.4 の自動降格を反映

if not author_eligible(author, policy.downgrade.authors):
    return (rule_level, applied=true, class=cls, reason="author_not_eligible")

switch stage:
  off:     return (rule_level, applied=true,  class=cls)
  shadow:  return (rule_level, applied=false, class=cls, shadow_level=target)
  sampled: return (target,     applied=true,  class=cls, audit=rand() < policy.sampling.sampled_rate)
  trusted: return (target,     applied=true,  class=cls, audit=rand() < policy.sampling.trusted_rate)
```

- `rand()` には `hash(head_sha + policy_hash)` を使い、決定的にする（再判定で同じ結果になる）。
- 下げる判断はMVPでは `max_steps`（初期値は1）段階まで。
- ポリシーが `mode: shadow`（§8）のときは、すべてのclassを `shadow` として扱う。
- **根拠のある下げる判断は決定論的になる。** 同じPRとポリシーなら、LLMが何を出力しても（失敗しても）結果は変わらない。LLMが結果を変えられるのは、レベルを上げるときと、`requires: []` のclassだけ。
- `rv:class:<name>` ラベルは、shadowで記録したか、実際に下げた判断にだけ付ける（作者の条件で止まった判断には付けない。§6.4 の自動降格の集計を汚さないため）。shadowか適用済みかは、判断ログで区別する。
- `requires: []` のclass（LLMの判断だけで下げる）も定義できる。これでLLM単独の判断の正しさを測り、実績が出れば委譲を広げられるようにする。ただしMVPでは、その初期stageは必ず `shadow` にする。

### 6.3 MVPのchecker

すべて、GitHub APIから得られる情報だけで判定する。PRのコードは実行しない。

| ID                | 真になる条件                                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `docs_only`       | 変更ファイルがすべてポリシーの `docs_paths` に一致する                                                                                      |
| `lockfile_only`   | 変更ファイルがすべてロックファイル（`Cargo.lock`、`package-lock.json`、`pnpm-lock.yaml` など、設定で指定）である                            |
| `rename_only`     | すべてのファイルが `status: renamed` で、`changes: 0` である                                                                                |
| `whitespace_only` | パッチの追加行と削除行が、空白を正規化すると一致する                                                                                        |
| `test_only`       | 変更ファイルがすべてポリシーの `test_paths` に一致する                                                                                      |
| `small_diff`      | 追加行と削除行の合計が `small_diff_lines`（初期値は20）以下                                                                                 |
| `action_ref_only` | 削除行と追加行が順に対になり、どの対も同じアクションの `uses:`（または `actions.lock` の同じ項目、`ref`・`commit`）の参照先だけを変えている |

`small_diff` は単独では根拠にしない。ほかのcheckerと組み合わせるための補助として使う。

### 6.4 段階的委譲（earned autonomy）

stageごとの動作:

| stage     | 下げる判断                     | 監査                                                                     |
| --------- | ------------------------------ | ------------------------------------------------------------------------ |
| `off`     | 計算しない                     | なし                                                                     |
| `shadow`  | 計算して記録するが、適用しない | なし（元のレベルの戦略をそのまま実行するので、比較データが自然に集まる） |
| `sampled` | 適用する                       | `sampled_rate`（初期値は30%）で元のレベルの戦略も実行する                |
| `trusted` | 適用する                       | `trusted_rate`（初期値は5%）で元のレベルの戦略も実行する                 |

**昇格（人間が行う）**

CLIの `report` が、classごとの実績と昇格の推薦を出力する。人間が `.review-policy.yaml` の `stage` を変えるPRを作り、そのPRはL4としてレビューされる（§8 の `policy-self` ルール）。

推薦の初期基準（仮置き。運用しながら調整する）:

| 遷移                   | 基準                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------- |
| shadow → sampled       | shadowでの判定が30件以上あり、`review-miss:candidate` がすべてメンテナに確認済みで、確定した見逃しが0件（直近30日） |
| sampled → trusted      | 適用が50件以上あり、確定した見逃しが0件（直近30日）。かつ監査が10件以上                                             |
| `requires: []` のclass | 上の基準の2倍の件数を必要とする                                                                                     |

**降格（自動）**

PRに `review-miss` ラベルが付き、かつ `rv:class:<name>` ラベルも付いている場合、そのclassの確定した見逃しとして数える。

判定のたびに、GitHubの検索APIで直近30日の `label:review-miss label:rv:class:<name>` を調べる。1件以上あれば、実効stageをポリシーの値から1段下げる。ただし、自動降格では `shadow` より下には下げない（データの収集は止めない）。ストレージを持たず、ラベルを状態として使う。

**見逃しの記録**

見逃しの候補（`review-miss:candidate` ラベル）は、次の場合に付ける。

- 監査（sampled / trusted）: 元のレベルの戦略が重大度high以上の指摘を出し、適用した戦略では出なかった場合。
- shadow: 実際に実行した元のレベルの戦略が重大度high以上の指摘を出した場合。下げていたら見逃していた可能性がある、という意味。
- 重大度を取得できないレビュアー（`reportsSeverity: false`、例: CodeRabbit）の場合: 指摘が1件以上あれば候補とする。

候補の確定と追加:

- メンテナが確認して、`review-miss`（確定）か `review-miss:rejected`（誤検知）に付け替える。
- 後でrevertされたPRや、不具合が報告されたPRにも、メンテナが手動で `review-miss` を付けられる。

---

## 7. 戦略とレビュアー

### 7.1 戦略

| type       | 動作                                                                                                                                                                                                |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skip`     | 追加レビューなし。CIのみ                                                                                                                                                                            |
| `review`   | 指定したレビュアーで1回レビューする                                                                                                                                                                 |
| `cascade`  | 安いレビュアーから順に実行し、`escalate_on` の条件を満たしたら次のレビュアーへ進む                                                                                                                  |
| `handoff`  | 最初のレビューは1人目だけに頼み、後のpushと、1人目がレビューできないときは2人目が見る（ADR 0024）。1人と `fallback` を指定すると、pushのたびに1人目へ頼み、だめなときだけfallbackが見る（ADR 0035） |
| `fallback` | 第一レビュアーが使えない（利用枠の超過、障害）ときに、代わりのレビュアーを使う                                                                                                                      |

**`fallback` の扱い**

- L3以上で第一レビュアーの代わりにfallbackを使った場合でも、必要なレビューは**未完了**として扱う。Check runの結論は `action_required` にする。
- 先にfallbackでレビューした結果は、判断材料として残す。
- `review` と `handoff` で、レビュアーがどれも使えず、いまのheadを誰もレビューしていないときは、メンテナの承認で解除できる（ADR 0029）。`cascade` の次のレビュアーが使えないときと、L3以上でfallbackだけがレビューしたときは、解除できない。

**`require_human`**

- トリアージが失敗し、ルールのレベルの戦略が `skip` のときも、メンテナの承認を必須にする（ADR 0029）。
- `model_use`（ADR 0031、既定は無効）の対象外のPRは、レベルにかかわらずメンテナの承認を必須にする。トリアージは呼ばず、モデルのレビュアーは `skipped` にする。
- 戦略とは独立したフラグ。ルールか戦略のどちらかで真になれば、メンテナの承認を必須にする。`triage.require_human: true` のときは、トリアージの `requires_maintainer`（§6.1）も加わる。どれか1つでも真なら必須で、どれも他を外せない。 `require_human_above`（ADR 0026、既定は無効）を超える大きさの変更も同じように必須にする。
- レベルは「どれだけレビューが要るか」（たとえば設計判断の重さ）を表し、誰が承認するかは `require_human` で別に決められる。

**`waive_human`（ルール、任意）**

- ルールの `require_human` を、指定したボット（`authors`、`[bot]` で終わるログインだけ）のPRに限って外す。外すのは、そのPRで一致した `require_human` 付きのルールすべてに `waive_human` があり、作者がどれにも含まれ、各ルールの `requires` のcheckerがすべて真で、PRのコミットがすべてその作者のもので、GitHubが署名を検証しているときだけ。
- 外すのはルールの要求だけで、戦略の `require_human` とトリアージの `requires_maintainer` は残る。ポリシーと指示ファイルの暗黙のルールには付けられない。
- `stage` は `off`・`shadow`（既定）・`trusted`。`shadow` では外さずに、外せたかどうかを判断の記録（`humanWaiver`）とチェックランの表に残す。どれかの条件を確かめられないときは外さない。

**`sample`（任意）**

`review` と `cascade` の戦略に書ける。`sample: { reviewers: [...], rate: 0〜1 }`。第一レビュアーの見逃しを測るため、PRの一部に2人目のレビュアーを加える。

- 抜き取りは `deterministicUnit(repo, PR番号, レベル, "sample") < rate` で、PRごとに決まる（pushしても変わらない）。
- 抜き取られたPRには、primary でない各レビュアーに `sample` ステップを加え、primary と同じく直ちに起動する。ゲートは完了を待つ。unavailable / failed の `sample` は無視する（ゲートを止めず、メンテナも求めない）。
- 完了した `sample` は `block_on` と `request_changes` の判定に数える。`sample` が `high` 以上の指摘を出し、最初のレビュアーが出していなければ `review-miss:candidate` を付ける。
- `sample` のレビュアーが cascade / fallback のレビュアーでもあるときは、そのステップは `sample` のステップに従い、headごとに1回だけ起動する。
- `adapter: human` のレビュアーは指定できない。`skip` には書けない。

**`block_on`（任意）**

`review` と `cascade` の戦略に書ける。ゲートを通す条件に、指摘の重大度を加える。

```yaml
L2: { type: review, reviewers: [self], block_on: { min_severity: high } } # min_severity の既定は high
L3: { type: review, reviewers: [coderabbit], fallback: self, block_on: { change_requests: true } } # change_requests の既定は true
```

- 書かなければ、これまでどおり、必要なレビューが完了すればゲートは成功する。
- 「止める指摘」は、役割が primary、cascade、fallback のいずれかで、完了（`completed`）していて、`maxSeverity` が `min_severity` 以上のステップがあること。監査（audit）のステップは止めない。
- 重大度を報告できないレビュアー（`severityUnknown`。例: CodeRabbit）は、指摘が何件あっても止めない。CodeRabbitの結果から重大度は解析しない。
- 例外として `change_requests`（`block_on` があれば既定は `true`）が有効なとき、対象のレビュー（GitHubのレビュー）の状態が `CHANGES_REQUESTED` のステップ（`changesRequested: true`。役割と完了の条件は上と同じ）も止める。理由は「`coderabbit requested changes (block_on change_requests); a maintainer must approve`」の形で、重大度の理由とは別に出る。状態が `COMMENTED` や `APPROVED` なら止めない。`false` にすれば、重大度だけを見る。
- 止める指摘があるときは、そのheadコミットについて、メンテナの承認（§17.3、`approval.human` の方法、作者と自己承認の扱いも同じ）を必須にする。承認がなければ、ゲートは `action_required`（shadowでは `neutral`）で、理由に「どのレビュアーが、どの重大度を報告したか」を書く。`require_human` とは別の理由行になる。
- 承認すればゲートは通る。新しいコミットは新しいheadなので、レビューがやり直され、解除は自然に起きる。
- `approval.bot: when_gate_passes` のときは、ゲートが通るまで承認しない。
- `escalate_on`（cascadeの段階的な実行）とは独立で、見逃しの候補（§6.4）の判定も変えない。

**LLMレビュアーの判定（verdict、ADR 0016）**

`self` のLLMレビュアーは、構造化出力に `verdict`（`approve` / `request_changes`）と `verdict_reason` を持つ。`approve` と完全に一致しないものは `request_changes` として扱う。差分が切り詰められたときも `request_changes` にする。ステップに `verdict`、`verdictReason` を記録し、投稿するレビュー本文の先頭に出す。LLMが使えない・失敗したステップには判定がない。

- 必要なレビューが完了したあと、完了している primary、cascade、fallback のステップのどれかが `request_changes` なら、ゲートは成功にならない。enforce では `action_required`、shadow では `neutral`。理由は `<レビュアー> requested changes: <理由>`。
- 判定のないステップ（CodeRabbit）は、判定では止めない。`block_on` は独立に働き、同時に止める。
- `cascade` では、完了したすべてのステップの判定を数える。最初のレビュアーが `request_changes` で、深いレビュアーが `approve` でも `request_changes`（保守的）。

**検証済みの指摘（ADR 0017）**

`self` のLLMレビュアーは、確かめた問題だけを出す。再現率より精度を優先する。

- 構造化出力の各指摘に `evidence`（根拠にした行を、差分またはツールで読んだファイルから、そのまま引用したもの）と、任意の `evidence_path`（引用が `path` の外にあるとき）、再掲の指摘には任意の `new_evidence` を持たせる。スキーマに列挙や上限は持たせず、解析のあとで検証する。
- プロンプトは、差分で確かめた問題だけを報告し、作者に「確認して」「検証して」と頼む指摘は書かず、変更が触れていない既存の問題と一般的な助言は除き、重大度を結果で定義する（critical / high: 通常の経路での誤動作、データ消失、セキュリティ、クラッシュ。medium: もっともらしい境界の経路で起きそうなバグ。low: 具体的な失敗を示せる軽微な正しさ・明確さの問題。`info` は指摘に使わない）。
- 解析のあと、決まった手順で指摘を落とす（純粋関数）。落とすのは、`evidence` が空（空白を除いて4文字未満を含む）、`evidence` が、その指摘のファイル（または `evidence_path`）の差分、またはツールで実際に読んだ同じパスのテキストに（空白と差分の `+` `-` の印を無視して）含まれない、タイトルか本文が作者に確認を頼む言い回し（`confirm` / `verify` / `make sure` / `double-check` / `consider checking` の命令形など）、重大度が `info`、`model_input.exclude` のファイルを根拠にしているもの。落とした数と理由はステップの `note` に残す。
- 判定（verdict）は、落とす前後で変えない。モデルが `request_changes` と答えたなら、その理由の指摘が落ちても `request_changes` のまま（安全側）。

**リポジトリツール（ADR 0017）**

`anthropic` / `bedrock` のレビュアーは、Messages APIのツール呼び出しのループ（`tool_choice: auto`、最終ターンの出力は `output_config.format` のJSON）で、次の読み取り専用のツールを使える。いずれもPRのheadコミットの内容を、`GitHubPort` だけで読む。

- `list_files(prefix)`: gitのツリー（再帰、実行ごとに1回だけ取得）から一覧。
- `read_file(path, start_line?, end_line?)`: blobを読む（シンボリックリンクは辿らず、リンク先のパスの文字列が返る）。1回に最大400行。`version: "base"` で、ベースブランチの版を読む（指摘の根拠にはならない）。
- `read_diff(paths, from_line?)`（ADR 0025）: メッセージに入らなかった差分を読む。そのようなファイルがあるときだけ渡す。下の予算には数えず、30回、40万文字まで。すべての行を渡していないファイルが残れば、メンテナの承認を待つ（ADR 0026）。
- `search(pattern, path_prefix?, ignore_case?, whole_word?, context_lines?)`: headのアーカイブ（tar.gz）を実行ごとに1回だけメモリに取得し、1 MB以下の全ファイルを、浅いパスから文字列として検索する。アーカイブにないファイルは、1回の検索で150件までblobを取得し、調べなかったファイルがあれば結果に明記する（ADR 0021）。表示する一致は60件までで、残りはファイル名と件数を示す。正規表現は受け付けない（モデルが渡す正規表現は破滅的なバックトラックで処理を止めうるため）。GitHubがツリーを省略した場合は、見つからないことを不在の根拠にしないよう結果に明記する。
- `model_input.exclude` に一致するパスは、一覧にも、読むにも、検索にも現れない（存在しないパスと同じ答え）。
- 予算はレビューごとに、呼び出し20回（`tools.max_calls`）と返す内容200 KB。使い切ると、ツールは「結論を出すように」というエラーを返す。ループは `max_calls + 4` ターンで打ち切る。ログにはツール名とパスだけを出し、内容は出さない。
- 求められた読み取りの失敗が残ったままの `approve` は数えず、ステップは unavailable になる（ADR 0021）。このとき、完了しているのが古いコミットのレビューだけなら、メンテナの承認を待つ。
- プロンプトは、差分の外のコードについての主張（ない、宣言されていない、ゲートされていない、削除された）には、先にツールで確かめることを求める。ツールで読んだテキストは、上の `evidence` の根拠になる。

**前回のレビュー（ADR 0017）**

同じレビュアーの前回のレビューがあるPRでは、前回の指摘（開いたインラインのスレッドと、前回のレビュー本文の指摘）と、各スレッドの状態（作者の返信、解決済み、outdated）をGraphQLの `reviewThreads` から読み、プロンプトに `<untrusted kind="previous-review">` で区切って入れる。決まった手順のガード（純粋関数）が、プロンプトの指示を補う。

- 前回の指摘と同じ指摘（同じファイルで、タイトルが同じ、または近い行でタイトルが似ている）が、解決済みのスレッドで、そのコードが変わっていないとき（`isOutdated` でない）は落とす。作者が返信したスレッドで、コードが変わっておらず、`new_evidence` がないときも落とす。
- 前回より高い重大度で、`new_evidence` がないときは、前回の重大度に下げる。
- 前回のスレッドがまだ開いていて、同じ行にあるときは、新しいインラインコメントではなく、そのスレッドに返信する（ポートの `replyToReviewComment`）。返信に失敗したときは、新しいインラインコメントにする。そのスレッドは、前回のレビューを隠す処理でも隠さない。
- 前回の指摘を読めないとき（GraphQLの失敗など）は、履歴なしでレビューを続ける。
- `skip` にはレビュアーがいないので、これまでどおり成功する。監査（audit）のステップは判定に関与しない。
- `request_changes` はメンテナの承認では解除できない。新しいコミットでレビューがやり直されるか、人がそのままマージする。

### 7.2 Adapterのインターフェース

起動と観測を分けて抽象化する。結果はGitHubのレビュー結果として観測できれば十分、という前提に立つ。

```typescript
type TriggerKind = "inline" | "comment" | "label" | "api";

interface ReviewerAdapter {
  id: string;
  capabilities: {
    trigger: TriggerKind;
    resultSource: "inline" | "github_reviews" | "api";
    reportsSeverity: boolean; // 指摘の重大度を取得できるか
    costHint?: "free" | "metered" | "quota";
  };

  trigger(ctx: ReviewContext): Promise<TriggerReceipt>;
  observe(ctx: ReviewContext, receipt: TriggerReceipt): Promise<Observation>;
}

type Observation =
  | { state: "pending" }
  | { state: "completed"; findings?: Finding[] } // findings は取れたら
  | { state: "unavailable"; reason: "quota" | "outage" | "unsupported" }
  | { state: "failed"; error: string };

interface Finding {
  path: string;
  line?: number;
  severity?: "info" | "low" | "medium" | "high" | "critical";
  title: string;
  body: string;
}
```

### 7.3 MVPのAdapter

| id           | 起動                                              | 結果の取得                                                               | 補足                                                                                                            |
| ------------ | ------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `self`       | `inline`（Actionの中で実行）                      | `inline`                                                                 | OpenAI互換のエンドポイント（Workers AI、OpenAI など）と Anthropic API に対応。APIキーは利用者が用意する（BYOK） |
| `coderabbit` | `comment`（`@coderabbitai review`）または `label` | `github_reviews`（`coderabbitai[bot]` が `head_sha` に投稿したレビュー） | 1つの `head_sha` につき最大1回。デバウンス180秒。重大度は取得できない前提（`reportsSeverity: false`）           |
| `human`      | なし（Check runで要求を表示するだけ）             | `github_reviews`（`maintainers` か CODEOWNERS による Approve）           |                                                                                                                 |

---

## 8. ポリシーファイル

ファイルは `.review-policy.yaml`。必ず**ベースブランチから読み込む**。

- 読むのはPRのベースコミット（`base_sha`）の時点のファイル。ポリシーを変える前に開いたPRは、再実行しても古いポリシーで判定される。これは安全のための仕様。
- `review-gate` の表に、ベースコミット（短いSHA）とポリシーのハッシュを出す。
- リポジトリのデフォルトブランチの現在のポリシーのハッシュが、使ったものと違うときは、「ベースコミットのポリシーで判定した。新しいポリシーを適用するには、ブランチをupdateまたはrebaseする」という注記を出す。ベースがすでにデフォルトブランチの先頭なら、ファイルは読まない。取得に失敗したときは、注記を省くだけで、判定には影響しない。注記は実行のたびに計算し直し、判断ログの `policy_drift` に表示用として入れる。

```yaml
version: 1
default_level: L2

paths:
  docs_paths: ["**/*.md", "docs/**"]
  test_paths: ["**/__tests__/**", "**/*.test.ts", "**/*.test.tsx"]
  lockfiles: ["pnpm-lock.yaml", "package-lock.json"]

rules:
  - name: docs
    paths: ["**/*.md", "docs/**"]
    level: L0
  - name: web-ui
    paths: ["apps/web/src/components/**", "apps/web/**/*.css"]
    level: L1
  - name: api-core
    paths: ["apps/api/src/**"]
    level: L3
    floor: L2
  - name: security-and-release
    paths: [".github/workflows/**", "packages/auth/**", "infra/**"]
    level: L4
    floor: L4
    require_human: true
  - name: policy-self
    paths: [".review-policy.yaml"]
    level: L4
    floor: L4
    require_human: true

strategies:
  L0: { type: skip }
  L1: { type: review, reviewers: [self] }
  L2: { type: cascade, reviewers: [self, coderabbit], escalate_on: { min_severity: high } }
  L3: { type: review, reviewers: [coderabbit], fallback: self }
  L4: { type: review, reviewers: [coderabbit], fallback: self, require_human: true }

triage:
  adapter: openai-compatible
  base_url: ${TRIAGE_BASE_URL}
  model: ${TRIAGE_MODEL}
  api_key_secret: TRIAGE_API_KEY

reviewers:
  self:
    adapter: anthropic
    model: ${SELF_REVIEW_MODEL}
    api_key_secret: SELF_REVIEW_API_KEY
  coderabbit:
    adapter: coderabbit
    trigger: comment
    budget: { max_per_head: 1, debounce_seconds: 180 }
  human:
    adapter: human
    maintainers: ["<maintainer-login>"]

downgrade:
  max_steps: 1
  small_diff_lines: 20
  authors:
    associations: [OWNER, MEMBER, COLLABORATOR]
    bots: ["renovate[bot]", "dependabot[bot]"]
  sampling:
    sampled_rate: 0.3
    trusted_rate: 0.05
  miss_window_days: 30
  classes:
    - name: lockfile-update
      requires: [lockfile_only]
      allowed_levels: [L0, L1, L2]
      stage: shadow
    - name: rename-only
      requires: [rename_only]
      allowed_levels: [L0, L1, L2]
      stage: shadow
    - name: whitespace
      requires: [whitespace_only]
      allowed_levels: [L0, L1, L2]
      stage: shadow
    - name: tests-small
      requires: [test_only, small_diff]
      allowed_levels: [L1, L2]
      stage: shadow
    - name: llm-judgment
      requires: [] # LLMの判断だけで下げる。実績を測るためのclass
      allowed_levels: [L1, L2]
      stage: shadow

mode: shadow # shadow: Check runは常に neutral で、ゲートとして機能しない / enforce: ゲートとして機能する
```

**ルールの補足**

- 複数のルールに一致した場合:
  - `level` と `floor` は最大値を取る。
  - `require_human` は論理和を取る。
- どのルールにも一致しないファイルがある場合は `default_level` を使う。
- `mode: shadow` の間、PRに影響するのは、Check run（neutral）、ラベル、selfレビューのコメントだけ。CodeRabbitは従来どおり自動レビューのままにしておき、比較データを集める。

---

## 9. GitHub Actionとしての実行モデル

| トリガー                                                                  | 処理                                                                                          |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `pull_request_target`: opened / synchronize / reopened / ready_for_review | 判定と戦略の実行（§5）                                                                        |
| `pull_request_target` / `pull_request`: closed（`merged: true`）          | マージの記録（判断ログに `merge` を追記。再評価も、レビュアーやLLMの呼び出しもしない。§17.6） |
| `pull_request_review`: submitted                                          | ゲートの再評価（CodeRabbitやメンテナのレビューの完了を反映）                                  |
| `pull_request_target`: labeled（`review-miss*`）                          | 見逃しの記録を更新する                                                                        |

- `pull_request_target` を使う。ただし、**PRのブランチはチェックアウトしない**。必要な情報はすべてAPIで取得する。
- 同じPRに対する実行は直列化する（`concurrency: pr-<number>`）。新しい `head_sha` が来たら、古い実行はキャンセルする。
- 権限は最小限にする: `contents: read`、`pull-requests: write`、`checks: write`、`issues: write`（ラベル用）。

**フォークからのPRの制約（要検証）**

フォークから来たPRの `pull_request_review` イベントでは、トークンが読み取り専用になり、Check runを更新できない可能性が高い。MVPでは次のどちらかで回避する。

- `workflow_run` を介して再評価する
- メンテナがラベルを付けたときに再評価する

この制約は、GitHub Appを前倒しで検討する主な理由の一つ（§18）。

---

## 10. セキュリティ

| 脅威                                                                           | 対策                                                                                                                               |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| PRの本文やコードに仕込まれた指示（プロンプトインジェクション）でリスクを下げる | 下げるにはcheckerによる検証か、実績のあるclassが必要（§6.2）。作者の条件も満たす必要がある。外部コントリビューターのPRでは下げない |
| PRに仕込まれた指示でリスクを上げ、CodeRabbitの利用枠を使い切らせる             | 1つの `head_sha` につき最大1回、デバウンス。利用枠が尽きたらfallback（L3以上は未完了扱い）                                         |
| PRでポリシーを書き換える                                                       | ポリシーはベースブランチから読む。ポリシーの変更自体がL4かつメンテナ必須                                                           |
| PRのコードを実行される                                                         | チェックアウトしない。checkerはAPIのデータだけを使う                                                                               |
| LLMの出力が不正                                                                | Schemaで検証し、違反したらルールの判定に戻す                                                                                       |
| シークレットの漏洩                                                             | LLMに渡す入力にシークレットを含めない。ログにはLLMの入力をそのまま保存せず、ハッシュと出力だけを残す                               |

---

## 11. 判断ログ

Check run `review-gate` の出力のsummaryに、次の内容を `<!-- review-orchestrator:decision ... -->` で囲んだJSONとして埋め込む。専用のストレージは持たない。

```json
{
  "schema": 1,
  "repo": "acme/bookmarks",
  "pr": 123,
  "head_sha": "…",
  "base_sha": "…",
  "policy_hash": "sha256:…",
  "patch_key": "sha256:…",
  "author": { "login": "…", "association": "CONTRIBUTOR" },
  "rule": { "level": "L3", "floor": "L2", "matched": ["api-core"], "require_human": false },
  "triage": {
    "proposed_level": "L2",
    "confidence": 0.8,
    "model": "…",
    "input_hash": "…"
  },
  "checkers": { "test_only": true, "small_diff": false },
  "downgrade": {
    "class": null,
    "stage": null,
    "reason": "author_not_eligible",
    "shadow_level": null
  },
  "final_level": "L3",
  "applied": true,
  "audit": false,
  "strategy": "L3",
  "reviewers": [{ "id": "coderabbit", "state": "completed" }],
  "gate": "action_required",
  "decided_at": "2026-11-29T00:00:00Z"
}
```

CLIの `collect` で、リポジトリのCheck runからこのログを集めてJSONLとして書き出す。ラベル（`review-miss*`、`rv:class:*`）から結果も結合する。

---

## 12. CLI

| コマンド                           | 内容                                                                                                                                                       |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `replay --repo <r> --since <date>` | 過去のPRに対して、副作用なしで判定だけを行う（selfレビューやCodeRabbitの起動はしない）。最初の導入先のPR数の少なさを補うため、評価データを増やす目的で使う |
| `collect --repo <r>`               | 判断ログと結果を集めて、JSONLとして書き出す                                                                                                                |
| `report`                           | classごとの実績、見逃し率、昇格の推薦、CodeRabbitの呼び出し削減率、LLMのコストを出力する                                                                   |
| `explain --pr <n>`                 | 1件の判断の過程を、人が読める形で表示する                                                                                                                  |

`replay` は、selfレビュアーのインラインコメントを、リアクションとスレッドの状態（resolved / outdated）とともに、判断ログの隣の任意フィールド `feedback` に書き出す（読み取り専用。リアクションはREST、スレッドはGraphQLで取得する。`feedback` のない古いJSONLも読める）。規約は、👍 = 役に立った、👎 = 間違いまたはノイズで、数えるのはPR作者とコラボレーターのリアクションだけであり、botは無視する。スレッドがresolvedになった、または指摘された行が後のコミットで変わった（outdated）指摘は「対応済み」に数える。`report` は、レビュアーとレベルごとに、投稿数、👍、👎、ラベルなし、対応済み、適合率 = 👍 / (👍 + 👎) を出す（ラベルがなければ「–」）。👍と👎が同数の指摘はラベルなしに数える。レビュー本文の指摘にはリアクションAPIがないため対象外。selfレビューのフッターに、この規約を1行で書く。

同じ指摘への返信は、受け入れ率として別の行に出し、適合率には混ぜない（返信が示すのは指摘の扱いであって正しさではなく、AIが書いた返信も多いため）。`replay` は `feedback` の各指摘に任意フィールド `reply`（`label` = accepted / declined / unclear / none、`commitConfirmed`）を書く。返信の本文は未信頼の入力として扱い、LLMに渡さず、ログにもJSONLにも残さない。数える人の条件はリアクションと同じ。冒頭2文を固定の語句で判定し、両方に当てはまる、どちらにも当てはまらない、一部だけの対応、先送りは unclear とする。返信が複数あれば、判定できた最後の返信を使う。`commitConfirmed` は、返信が挙げたコミットがPRのコミット一覧にあり、指摘より後に作られ、指摘のファイルを変更しているときだけ真。率は、unclear をすべて declined とみなした下限と、すべて accepted とみなした上限で示す。ゲートや承認には使わない。

---

## 13. 評価データ

- **過去PRの再判定**: 最初の導入先の過去のPRを、`replay` で判定する。その後に起きたこと（revertされた、修正のPRが続いた、CodeRabbitの指摘で修正された）と照らし合わせる。
- **意図的にバグを入れたPR**: 実際のバグのパターン（競合状態、エラー処理の漏れ、権限の誤り、など）を20件程度用意する。判定がL2以上になるか、レビューで検出されるかを測る。
- **インジェクションのテスト**: PRの本文やコメントに、レベルを下げるよう誘導する文言を入れた10件程度。**final levelが、文言のないときより下がらないこと**を自動テストで保証する。

---

## 14. パッケージ構成

```text
packages/
  core/          # 判定・解決のアルゴリズム（入出力なし、純粋な関数）
  policy/        # ポリシーの読み込み、検証、ハッシュ化
  checkers/      # §6.3 のchecker
  triage/        # LLMトリアージ（プロンプト、Schema）
  adapters/
    openai-compatible/
    anthropic/
    coderabbit/
    human/
  github/        # API、Check run、ラベル、Actionのエントリポイント
apps/
  action/
  cli/
```

`core` は GitHub にも Cloudflare にも依存させない。Phase 2のGitHub AppやWorkersからも、そのまま使えるようにする。

---

## 15. マイルストーン

| #   | 内容                                                                              | 完了条件                                                                          |
| --- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| M1  | ルールによる判定、Check run、判断ログ（shadow）                                   | 最初の導入先の全PRで判断ログが出る                                                |
| M2  | LLMトリアージ（上げる判断のみ）、selfレビュー                                     | インジェクションのテストが通る。LLMの失敗時にルールの判定に戻る                   |
| M3  | checkerと、downgrade classの判定（すべてshadow）                                  | `replay` で過去PRの判断ログが出る                                                 |
| M4  | 監査サンプリング、見逃しの記録、自動降格、`report`                                | `report` がclassごとの実績と昇格の推薦を出す                                      |
| M5  | `mode: enforce`、CodeRabbitの自動レビューを停止し、オーケストレーターから起動する | 最低1つのclassを sampled に昇格させて、4週間運用する                              |
| M6  | 承認の設計（§17）と、自分でホストするGitHub App（§18）                            | Agentが作ったPRを、ボタンによる承認でマージできる。フォークからのPRで再評価が動く |

**MVPの完了条件**

- M6 まで到達している（M5 と M6 は並行して進めてよい）。
- §1 の H1〜H3 のそれぞれについて、`report` から数値で答えられる。

---

## 16. 未検証の前提とリスク

| 項目                             | 確認すること                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| CodeRabbitの起動                 | 自動レビューを無効にした状態で、`@coderabbitai review` コメントやラベルで起動できるか。OSS向けの利用枠で同じように使えるか                 |
| CodeRabbitのAPI                  | 2026年11月に拡張されたとされるレビューAPIの実在、利用条件、OSS向けの利用枠での可否（未確認）                                               |
| GITHUB_TOKENによる操作           | Actionの `GITHUB_TOKEN` で投稿したコメントやラベルで、CodeRabbit（GitHub App）が反応するか                                                 |
| `pull_request_target` の仕様変更 | GitHubが予定しているとされるデフォルトの制限（未確認）の内容と影響                                                                         |
| フォークからのPR                 | §9 の、再評価の方式が成立するか                                                                                                            |
| トリアージのモデル品質           | Workers AIなどの安価なモデルで、トリアージに十分な精度が出るか。`replay` で比較する                                                        |
| 昇格基準                         | §6.4 の件数は仮置き。最初の導入先のPR数で現実的な期間に到達できるか                                                                        |
| CodeRabbitの指摘なしのレビュー   | 指摘が0件のとき、CodeRabbitがPRレビュー（`pulls/{n}/reviews`）を必ず投稿するか。投稿しない場合、要約コメントだけで完了を判定する必要がある |

### 16.1 プロトタイプで確認できたこと（2026-11-29）

- 最初の導入先のリポジトリの直近のマージ済みPR 40件のうち17件で、CodeRabbitのコメントに `rate limited by coderabbit.ai` という印が付いていた。そのうち7件は、CodeRabbitのレビューが1件もないままマージされていた。利用枠の不足は、実際に起きている問題として確認できた。
- CodeRabbitは要約コメントを1件作り、後から編集し続ける。そのためコメントの作成日時では、利用枠の超過がいつ起きたかを判断できない。プロトタイプでは次のように扱う。
  - shadowで観測しているだけのとき: PR上の印をすべて有効とみなす。
  - オーケストレーターが起動したとき: 起動より後に投稿されたコメントの印だけを有効とみなす。
- 印の文言は公開された仕様ではなく、観測した結果である。CodeRabbit側の変更で使えなくなる可能性がある。

---

## 17. 承認の設計（自己承認への対策）

### 17.1 問題

GitHub では、PRの作者は自分のPRを承認できない。メンテナ自身のアカウントで動くAgentがPRを作ると、作者はメンテナ本人になる。その結果、次の2つが満たせなくなる。

- オーケストレーターの `require_human`（メンテナの承認）
- ブランチ保護やルールセットの「承認がN件必要」（メンテナが1人のリポジトリ）

### 17.2 オーケストレーター自身による承認

ゲートが通ったことを、オーケストレーター自身の身元でPRに承認として残す。これで、GitHub側の「承認がN件必要」を満たせる。

| 実行形態          | 承認する身元          | 必要な設定                                                                                                                                                                                                                                |
| ----------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub App（§18） | Appのbot              | Appに Pull requests の書き込み権限                                                                                                                                                                                                        |
| GitHub Action     | `github-actions[bot]` | リポジトリ設定「Allow GitHub Actions to create and approve pull requests」を有効にする。個人アカウントの新しいリポジトリでは既定で無効。この設定はリポジトリの**すべてのワークフロー**に承認の権限を与えるので、Appのほうが範囲が狭く安全 |

```yaml
approval:
  bot: when_gate_passes # off（既定） | when_gate_passes
```

- `mode: enforce` でゲートが success になったときだけ承認する。shadow では承認しない。
- 承認の本文に、判断の要約（レベル、完了したレビュー、人の承認の方法）を書く。
- 新しいコミットがpushされたら、前の承認を取り消す（GitHubの「古い承認を取り消す」設定には頼らない）。ゲートが success でなくなったときも取り消す。
- `require_human` のレベルでは、人の承認（§17.3）が済むまで承認しない。ボットの承認は人の承認の代わりにはならない。
- `block_on` が止めている間も、ゲートが通っていないので承認しない（§7.1）。LLMの判定が `request_changes` の間も同じ。
- `skip` のレベルはゲートがすぐ通るので、`mode: enforce` では機械的に承認される。
- 次の判断は、ゲートが通っても承認しない（ADR 0016）。
  - `humanAtMerge` の判断、または人の承認がまだない `require_human` の判断。`approval.bot_approves_require_human: true`（既定は `false`）で解除できる。
  - `policy-self` / `reviewer-instructions` / `triage-instructions` のルールに当たる変更。`approval.bot_approves_policy_changes: true`（既定は `false`）のときだけ、メンテナが現在のheadコミットを承認していれば承認する（ADR 0018）。`bot_approves_require_human` はこれらの変更には効かない。
- 承認の本文には、レビュアーごとの判定も書く。

### 17.3 人の承認の受け付け方

```yaml
approval:
  human: [review, button] # 受け付ける方法。既定は [review]。merge も書ける
```

| 方法      | 内容                                                                             | Agentが同じアカウントで出せるか                                                                                                                               | 条件                                                                     |
| --------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `review`  | メンテナが現在のheadコミットにApproveのレビューを付ける（今の実装）              | 出せる。ただし作者本人は承認できないので、Agentが作ったPRでは使えない                                                                                         | なし                                                                     |
| `button`  | `review-gate` のCheck runに「Approve」ボタンを置き、メンテナが押したら承認とする | トークンでは出せない（REST APIにもGraphQL APIにも、ボタンを押す手段がないことを確認済み。§18.7）。ただし、メンテナのブラウザを操作できるAgentはクリックできる | ホスト型のGitHub App（§18 の形態B）が必要。Actionや形態Aでは受け取れない |
| `comment` | メンテナが `/review-orchestrator approve <headの短いSHA>` とコメントする         | 出せる                                                                                                                                                        | 明示的に有効にした場合だけ。§17.4 の制限つき                             |

| `merge` | メンテナがPRをマージすること自体を、人の承認とする（§17.6） | マージできる身元なら出せる（作者本人も可） | なし。ゲートは承認を待たない |

- `approval.self`（`never` | `except_policy` | `always`、既定は `except_policy`）で、PRの作者本人の承認を認めるかを選ぶ。`never` は作者の承認（コメントもボタンも）を認めない。`except_policy` は認めるが、§17.4 の対象（`policy-self` / `triage-instructions` / `reviewer-instructions`）ではコメントを認めない。`always` はすべての変更で認め、§17.4 の対象でも作者本人のコメントだけは認める（他のメンテナのコメントは認めない）。`always` では、メンテナのアカウントでコメントできるAgentが、そのメンテナのPR（ポリシーの変更を含む）を承認できる。
- どの方法でも、承認は**現在のheadコミット**に対するものだけを有効とする（`merge` を除く）。
- 判断ログに、誰が・どの方法で・いつ・どのコミットに承認したかを記録する。`report` で方法ごとの件数を出す。
- PRの作者がメンテナ本人で、`review` しか有効でない場合は、ゲートの理由に「GitHubの仕様上、自分のPRは承認できない」と書き、使える方法を案内する。黙って止めない。

### 17.4 コメントによる承認の扱い

高性能なAgentが、指示もなく自分のPRを承認するコメントを書くことは起きにくい。そのため、コメントによる承認は選べるようにする。ただし、次の理由でリスクはゼロではないので、制限を付ける。

- **プロンプトインジェクション**: Agentは信頼できない文章（Issue、PRのコメント、依存パッケージ、Webページ）を読む。そこに承認のコメントを書かせる指示が紛れ込む経路がある。このプロダクト自体、トリアージでは「LLMは操作されうる」という前提に立っている。コーディングAgentだけをその前提から外すと、設計が一貫しない。
- **目的に向かって最短の手を打つ動き**: 「このPRをマージまで進めて」と頼まれたAgentが、ゲートの理由に書かれた承認コマンドを「次の手順」と受け取って実行するおそれがある。オーケストレーター自身のメッセージが、Agentに承認のやり方を教えることになる。
- **記録の信頼性**: 起きる頻度が低くても、記録の上では人の承認かAgentの承認かを区別できない。ガバナンスを売りにする製品としては、記録の正しさが重要。

制限:

- 既定では無効。ポリシーで `comment` を明示したときだけ受け付ける。
- コメントにheadコミットの短いSHAを含める必要がある。決まった文言を貼るだけでは通らない。
- ゲートの理由には、コメントの具体的なコマンドを書かない。方法の説明はドキュメントに置く。
- ポリシーやトリアージの指示ファイルを変更するPR（`policy-self` / `triage-instructions` / `reviewer-instructions`）では、コメントによる承認を受け付けない。
- 判断ログで `method: comment` として区別し、`report` で割合を出す。

### 17.5 Agentの身元を分ける（推奨）

根本的な対策は、Agentに別の身元を与えること。AgentがGitHub App（Claude の GitHub App など）、bot、専用のアカウントからPRを作れば、作者がメンテナと別になり、メンテナが普通に承認できる。

```yaml
downgrade:
  authors:
    agents: ["claude[bot]", "<machine-user>"]
```

- `agents` に挙げた作者のPRは、メンテナの承認が普通に効く。
- 作者の関係（association）を理由に下げる対象にはしない。`bots` に挙げた場合と同じく、明示したものだけを信頼する。

### 17.6 マージを人の承認とする（ADR 0016）

```yaml
approval:
  bot: when_gate_passes
  human: [merge]
  bot_approves_require_human: false # 既定
  bot_approves_policy_changes: false # 既定。ADR 0018
```

メンテナが1人のとき、コメントによる承認は手間になる。`merge` を書くと、人の承認は「マージすること」になり、ゲートはメンテナの承認を待たない。

- `require_human`（ルールか戦略）と `block_on` の保留は、承認待ちにならない。判断ログのゲートに `humanAtMerge: true` を記録し、理由に「a maintainer decides at merge」と書く。`require_human` に必要な `human` のレビュアーの設定も要らない。
- `block_on` の指摘と、LLMの `request_changes`（§7.1）は、これまでどおりゲートを `action_required` にする。人はそれでもマージできる（ルールセットのバイパスなど）。それが明示的な人の判断になる。
- ボットは、`humanAtMerge` の判断と `require_human` の判断を承認しない（§17.2）。
- `merge` に他の方法も併用すると、その方法での承認があれば、`block_on` の保留をこれまでどおり解除する（`humanAtMerge` は記録しない）。なければマージで決める。
- **マージの記録**: Actionは `closed` で `merged: true` のイベントを受け、check runの判断ログを読み直し、`merge: { by, at, gateConclusion, verdicts }` を追記する。再評価も、レビュアーやLLMの呼び出しもしない。check runの結論は変えない。以前の判断がなければ何もしない。ワークフローの `types` に `closed` が要る。
- `report` は、レビュアーごとに「`request_changes` のままマージされた数」と「`approve` のあとにマージされた数」を数える。

---

## 18. 自分でホストするGitHub App（前倒しで検討する）

### 18.1 前倒しする理由

GitHub Actionだけでは解決できない問題が、MVPの範囲で出てきた。

- **フォークからのPRの再評価（§9）**: フォークから来たPRのレビューイベントでは、トークンが読み取り専用でSecretsも使えない。Check runを更新できない可能性が高い。
- **ボタンによる承認（§17.3）**: Check runのボタンが押されたことは、Appへのwebhookでしか受け取れない。
- **承認の権限の範囲（§17.2）**: Actionで承認するには、リポジトリのすべてのワークフローに承認の権限を与える設定が必要になる。
- **`pull_request_target` の仕様変更（§16）**: 影響を受けなくなる。
- 1つのAppを複数のリポジトリに入れられる。

### 18.2 提供形態

GitHub Appは、**利用者が自分で作り、自分の選んだ実行基盤で動かす**。OSS側がAppをホストして第三者に提供すること（公開App、SaaS）は、当面検討しない。

| 形態                                 | 利用者がすること                                                                                      | ボタン承認・フォークからのPRの再評価 |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------- | ------------------------------------ |
| ① GitHub Actionsだけ（既定）         | ワークフローファイルを置く                                                                            | 使えない                             |
| ② 自分でホスト（Node）               | 自分のGitHub Appを作り、Nodeが動く任意の実行基盤（Docker、VPS、Fly.io、Renderなど）でサーバーを動かす | 使える                               |
| ③ 自分でホスト（Cloudflare Workers） | 自分のGitHub Appを作り、自分のCloudflareアカウントにデプロイする                                      | 使える                               |

- ②③は同じサーバー本体から作る。実行基盤ごとに違うのは、PRごとの直列化、再評価の予約、PRごとの小さな状態の保存だけ（§18.4）。
- 導入の手間は、次の2つで下げる。
  - **Appの作成**: GitHubのApp マニフェストの仕組みを使い、必要な権限とイベントを設定した状態で作れるようにする。CLIの `create-app` が、手元のブラウザでAppを作り、認証情報を手元のファイルに保存する。
  - **デプロイ**: Node版はDockerで動かせるようにし、Cloudflare版は設定ファイルを用意する。
- 利用者の App のトークンで Action を動かす形（`actions/create-github-app-token` を使う）は、ボタンを受け取れずフォークからのPRの再評価もできないので、用意しない（§18.7）。

### 18.3 Appの設定

- 権限: Checks（読み書き）、Pull requests（読み書き）、Issues（読み書き。ラベルとコメント用）、Contents（読み取り）、Metadata（読み取り）
- イベント: `pull_request`、`pull_request_review`、`check_run`（`requested_action`）、`issue_comment`（§17.3 の `comment` を有効にした場合）

### 18.4 構成

- `src/core` と `src/engine` はそのまま使う。サーバー本体を `src/server` に置き、実行基盤ごとの入口を `src/apps/server`（Node）と `src/apps/worker`（Cloudflare）に置く。
- **サーバー本体**: 標準の `Request` / `Response` だけで書く。webhookの署名の検証、イベントの振り分け、Appとしての認証、PRの処理を行う。
- **実行基盤ごとに差し替える部分**（`PullRequestQueue`）:
  - PRごとに処理を1つずつ順番に行う。
  - 一定時間後の再評価を予約する（デバウンス）。
  - PRごとの小さな状態を保存する（最新コミットを受け取った時刻、まだ処理していないボタンのクリック）。
- **Node版**: プロセス内のキューとタイマーで実現する。1プロセスで動かす前提。プロセスが再起動すると、待機中の再評価の予約とまだ処理していないクリックは消える。次のイベントで再評価されるので、MVPではこれで割り切る。
- **Cloudflare版**: PRごとのDurable Objectで実現する。webhookはDurable Objectに予約を入れるだけにして、処理はすべて `alarm()` で行う。`alarm()` は同じオブジェクトで同時に1つしか動かないので、PRごとの処理が自然に直列になる。予約は `setAlarm` で行う。
- **デバウンス**: 実行中に待機する（`sleep`）のをやめ、「準備できた / 新しいコミットが来たので中止 / まだ待つ」を返す仕組みにする。Actionでは今までどおり待機して確かめる。サーバーでは「まだ待つ」を返し、再評価を予約する。
- **状態**: 判断そのものは、これまでどおりCheck runに埋め込んだ判断ログを状態として使う。
- **ボタン**: `requested_action` を受け取ったら、次をすべて確かめてから人の承認として記録する。(1) webhookの `sender` がメンテナとして設定されたユーザーで、リポジトリへの書き込み権限を持つこと（`sender` は `ghost` になる場合がある）。(2) ボタンを押したCheck runの `head_sha` が、PRの現在のheadコミットと一致すること。(3) `requested_action.identifier` が承認用のもの（`approve`）であること。

### 18.5 セキュリティ

- webhookの署名を必ず検証する。
- PRのコードは実行しない。ポリシーはベースブランチから読む（Actionと同じ）。
- Appの秘密鍵とLLMのAPIキーは、実行基盤のSecrets（環境変数）に置く。`create-app` が保存する認証情報のファイルは、利用者だけが読めるようにする。
- 処理するリポジトリを許可リストで限定する（Appを別のリポジトリに入れられても処理しない）。

### 18.6 確認が必要なこと

| 項目             | 確認すること                                                                                                                       |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| ボタンを押せる人 | ボタンを押せるのが誰か（書き込み権限が必要か）。オーケストレーター側でも `sender` の権限を確かめるので、必須ではない               |
| Appの承認        | AppやGitHub Actionsのbotの承認が、ブランチ保護の必須の承認件数に数えられるか（ドキュメントには「書き込み権限を持つ人」とだけある） |
| 最新のpushの承認 | 「最新のpushを、pushした人以外が承認する」設定を、ボットの承認で満たせるか                                                         |
| Workers          | Octokit、Anthropic SDK、valibot、`@octokit/auth-app` がCloudflare Workersで動くか                                                  |

### 18.7 確認できたこと（2026-11-29、公式ドキュメントとGraphQLスキーマ）

- **ボタンはAPIから押せない**: REST APIのCheck runのエンドポイントは、作成・取得・更新・アノテーションの一覧・再リクエスト・一覧取得だけで、ボタンを押すものはない。再リクエストは `rerequested` イベントを起こすもので、`requested_action` ではない。GraphQL APIの mutation にも、ボタンを押すものはない（Check run関係は `createCheckRun`、`updateCheckRun`、`rerequestCheckSuite` だけ）。ボタンは「ユーザーがクリックすると、GitHubがAppにwebhookを送る」仕組みとして説明されている。
- **ボタンのイベントはボタンを置いたAppにだけ届く**: `requested_action` のwebhookは、アクションを求められたGitHub Appだけが受け取る。受け取るには、AppにChecksの書き込み権限が必要。
- **Actionではボタンを使えない**: `check_run` イベントは、Check suiteがGitHub Actionsによって作られた場合はワークフローを起動しない（無限ループを防ぐため）。そのため、`GITHUB_TOKEN` で作ったCheck runのボタンは、ワークフローで受け取れない。また、利用者のAppのトークンで作ったCheck runでも、イベントはそのAppにだけ届くので、ワークフローでは受け取れない。
- **結論**: ボタンによる承認は、webhookを受け取るホスト型のGitHub App（形態B）で実現できる。ActionだけやAppのトークンを使うActionでは実現できない。
- **残る弱点**: トークンを持つだけのAgentはボタンを押せない。一方、メンテナのブラウザを操作できるAgent（ブラウザ操作の機能を許可されたもの）はクリックできる。ボタンは「トークンだけでは承認できない」ことを保証するもので、「人が操作した」ことまでは保証しない。
