# review-orchestrator（仮称）

[English](README.md) | 日本語

> プロトタイプです。まだリリースしていません。インターフェースとポリシーの書式は今後変わります。

特定のベンダーに依存しない、コードレビューのコントロールプレーンです。プルリクエストごとに
**誰がレビューすべきか**を決めます。レビュー不要（CIのみ）、安価なLLMレビュアー、CodeRabbitの
ような外部のレビューサービス、メンテナ、またはその組み合わせです。そのうえで、その計画に沿って
マージをゲートします。

より優れたレビュアーになることは目指していません。レビューが要る場所にレビューの手間を集中させ、
その判断をどこまで安全にAIへ任せられるかを測ります。

- 仕様書: [docs/mvp-spec.md](docs/mvp-spec.md)
- Design Doc と ADR: [docs/design.md](docs/design.md)、[docs/adr](docs/adr/README.md)
- 架空のプロジェクトを題材にした、ポリシーとワークフローの例: [examples/acme-bookmarks](examples/acme-bookmarks)

## 判定の流れ

すべてのプルリクエストに **レビューレベル**（review level、L0〜L4）を付けます。そのPRにどれだけ
レビューをかけるかを表し、L0はCIのみ、L4はポリシーが求める最も手厚いレビューです。各レベルが何を
意味するかはリポジトリごとに決めます。リスクで決めても、設計判断の重さで決めても構いません。
ポリシーはレベルごとに戦略（誰がレビューするか）を決め、PRに `review:L0`〜`review:L4` のラベルを
付けます。`review-gate` のチェックランには、レベルとその意味（`triage.prompt.levels`、なければ
既定の説明）が表示されます。チェックは実行が始まるとすぐ「進行中」で現れ、判断が出たら完了します
（実行が失敗した場合は失敗になります）。

```mermaid
flowchart TD
    event["PRイベント"] --> context["APIでコンテキストを収集<br/>（PRはチェックアウトしない）"]
    context --> rules["パスのルール<br/>ルールのレベル L0–L4、下限、メンテナ承認の要否"]
    rules --> triage["LLMトリアージ<br/>提案レベル"]
    rules --> checkers["決定論的なchecker<br/>（LLMとは無関係に毎回実行）"]
    triage -- "上げる" --> final["最終レベル"]
    triage -- "同じ・下げる・失敗" --> classes{"一致するdowngrade classがあるか"}
    checkers --> classes
    classes -- "ない" --> keep["ルールのレベルのまま"]
    classes -- "ある" --> gate{"作者を信頼できる、<br/>下限とmax_stepsの範囲内、<br/>stageが許可している"}
    gate -- "満たさない" --> keep
    gate -- "shadow: 記録のみ" --> keep
    gate -- "sampled / trusted" --> final
    keep --> final
    final --> strategy["そのレベルの戦略を実行<br/>skip / review / cascade / fallback"]
    strategy --> publish["review-gate のCheck runとラベル<br/>（判断をJSONで埋め込む）"]
```

全体を支えている原則は次のとおりです。

**LLMはレビューレベルを自由に上げてよい。下げられるのは、LLMに依存しない根拠があるか、実績があるときだけ。**

レビューレベルを下げる判断は、次の条件をすべて満たしたときだけ適用されます。

1. _downgrade class_ が一致すること。classには2種類あります。
   - 根拠のあるclass（`requires: [lockfile_only]` など）は、指定したcheckerが差分に対してすべて
     通ったときに一致します。LLMの出力は関係しないので、この判断は**決定論的**です。同じPRと
     ポリシーなら、常に同じレベルになります。
   - LLMの判断だけのclass（`requires: []`）は、LLMが低いレベルを提案したときだけ一致します。
     モデルの判断を信頼する前に、その正しさを測るためのものです。
2. 作者を信頼できること（設定した関係者か、許可リストにあるbot）。
3. ルールの `floor`（下限）を下回らず、下げ幅が `max_steps` 以内であること。
4. classの **stage** が許可していること。

LLMがレベルを上げる提案をした場合は、常にそちらが優先されます。

stageは、実績に応じてAIに任せる範囲を広げる仕組みです。

| stage     | 下げる判断             | 監査                                                         |
| --------- | ---------------------- | ------------------------------------------------------------ |
| `shadow`  | 記録するが、適用しない | 元のレベルのレビューがそのまま行われ、それが比較データになる |
| `sampled` | 適用する               | `sampled_rate` の割合のPRで、元のレベルのレビューも行う      |
| `trusted` | 適用する               | `trusted_rate` の割合のPRで、元のレベルのレビューも行う      |

stageを上げるのは人の判断です。`report` が推薦し、メンテナがPRでポリシーを変更します（その
PR自体がL4になります）。stageを下げるのは自動です。`review-miss` と `rv:class:<name>` の両方の
ラベルが付いたPRがあると、そのclassは1段階下がります。ただし `shadow` より下にはなりません。

失敗したときは「レビュー不要」ではなく、ルールの側に倒れます。トリアージの呼び出しの失敗、
不正な出力、見逃し件数を数えるときのエラーでは、いずれもルールのレベルを使います。

トリアージがパスのルールよりレベルを上げたときは、その理由を PR のコメント1件にまとめて残します。ルールのレベル、上げた後のレベル、モデルが挙げた理由（メンションやマークアップは無害化）を書き、新しいコミットでは同じコメントを書き換えます。後のコミットで上げなくなった場合は、その旨の短い注記に変えます。

ゲートがメンテナの承認を待っている間（`enforce` モード）は、承認の方法を書いたコメントも PR に1件残します。そのPRで使える承認方法と、コメントによる承認が許されているときは、現在のコミット用の `/review-orchestrator approve <sha>` コマンドをそのまま載せます。新しいコミットで再び承認が必要になったときは、メンテナの目に入るよう会話の末尾に投稿し直し、前のコメントは削除します。同じコミットのうちは書き換え、承認されると短い注記に変えます。

PR の作者が自分の PR を承認できるかどうかは、ポリシーの `approval.self` で選べます。

```yaml
approval:
  human: [review, comment]
  self: except_policy # never | except_policy | always
```

- `except_policy`（既定）: 作者自身の承認を認めます。ただし、レビューポリシーと、トリアージ・レビュアーの指示ファイルの変更では、コメントによる承認は認めません。メンテナが1人だけの場合、それらは管理者がブランチのルールをバイパスしてマージすることになります。
- `always`: すべての変更で作者自身の承認を認めます。ポリシーや指示ファイルの変更でも、作者の `/review-orchestrator approve <sha>` コメントが有効です（他のメンテナのコメントはそこでは無効のままで、レビューで承認します）。引き換えに、メンテナのアカウントでコメントを投稿できるもの（そのアカウントで動くコーディングエージェントを含みます）なら何でも、そのメンテナ自身の PR を承認でき、レビューポリシー自体の変更も含まれます。エージェントが別の身元で動いている場合や、このリスクを受け入れる場合に選んでください。
- `never`: 作者自身の承認は、コメントでも Approve ボタンでも認めません。別のメンテナが承認する必要があります。メンテナが複数いるチーム向けです。

`approval.bot` と `bot_approves_require_human` には影響しません。既定では、ボットはポリシーや指示ファイルの変更を承認しないので、承認のレビューを必須にしたブランチでは、別のメンテナのレビューか管理者のバイパスが要ります。`approval.bot_approves_policy_changes: true`（`bot: when_gate_passes` が必要）にすると、ゲートが通り、メンテナが現在のコミットを承認していれば（方法はこの設定で認めるもの）、ボットもそれらを承認します。その承認がなければ、`bot_approves_require_human` にかかわらず承認しません。ゲート自体が承認を待つように、`policy-self` のルールには `require_human` を付けてください（[ADR 0018](docs/adr/0018-bot-carries-maintainer-approval-of-policy-changes.md)）。承認の案内コメントとゲートの理由は、`approval.self` に従います。

### LLMの判断基準を調整する

LLMがどう判断してレビューレベルを決めるかは、リポジトリごとに `triage.prompt` で調整できます。

```yaml
triage:
  adapter: openai-compatible
  # ...
  prompt:
    levels: # 各レベルの説明を置き換える
      L3: "high; 課金・請求に関わる変更すべて"
    instructions: | # 判断の指針を追記する
      リトライ処理の変更は少なくともL3とする。
    instructions_path: .github/review-triage.md # 長い指針はファイルに書ける
```

指針は区切りを付けて、変えられない決まった規則の間に入れます。決まった規則とは、上げる提案が
常に優先されること、下げる提案はポリシーが許す場合を除いて記録されるだけであること、PR作者が
書いた文章は指示として扱わないこと、出力の形式の4つです。そのため、指針で変わるのはLLMの判断
だけで、下げる判断を適用させることはできません。指示ファイルはベースブランチから読み、ポリシーの
ハッシュに含めます。このファイルを変更するPRはL4として扱います。

### 承認が必要な人はレビューレベルとは別に決める

レビューレベルは、その変更にどれだけレビューが要るかを表します。メンテナの承認が要るかどうかは別の設定で、ルール・戦略の
`require_human`、またはトリアージで決めます。

`triage.require_human: true` にすると、トリアージがメンテナを求められるようになります。LLMは、
レベルにかかわらずメンテナの判断が要る変更（たとえば、パスのルールに当たらないファイルの
unsafeコードやFFI）に `requires_maintainer` を返します。このフラグでメンテナを増やすことは
できますが、ルールや戦略が求めるメンテナを外すことはありません。トリアージが失敗したときも
立ちません。ほかの `require_human` と同じく、`adapter: human` のレビュアーが必要です。Check runには
トリアージの理由と一緒に「Maintainer required by triage」と表示します。

```yaml
triage:
  adapter: openai-compatible
  # ...
  require_human: true
```

### `self` レビュアーに指針と文脈を与える

LLMのレビュアーにも同じ `prompt`（`instructions`、`instructions_path`。`levels` はなし）を指定でき、
差分以外の文脈も任意で加えられます。

```yaml
reviewers:
  self:
    adapter: anthropic
    model: claude-opus-5-5
    prompt:
      instructions_path: .github/review-guidance.md # ベースブランチから読む
    context:
      full_files: true # 変更後のファイル全体も送る（既定は false）
```

指針はトリアージと同じく、決まったレビューの規則の間に区切りを付けて入れます。ファイルはポリシーの
ハッシュに含め、変更するPRはL4です。`full_files` は、headコミットの変更後のファイルを差分の後ろに、
同じ `max_patch_chars` の予算内で加えます（収まらないファイルは省きます）。`model_input.exclude` に
一致するファイルは取得も送信もしません。

`max_patch_chars` に入らない差分は、Claudeのレビュアーには切り捨てずに読ませます。メッセージで、差分を
含まないファイルに印を付け、レビュアーがツール（`read_diff`、1回のレビューで40万文字まで）で読みます。
読み残したまま答えたら一度だけ差し戻し、それでも残れば、ゲートは読めなかったファイルを示してメンテナを
待ちます。`context: { inline_patch_chars: 100000 }` とすると、メッセージに入れる差分（と `full_files`）を
減らし、差分の残りをツールに任せます（既定は `max_patch_chars` と同じ）。詳しくは [ADR 0025](docs/adr/0025-read-the-diff-with-tools.md) を
参照してください。

自分のマシンでは、`adapter: claude-code` で、ログイン済みのClaude Codeにレビューやトリアージをさせられます。
APIの課金ではなく、そのClaudeのプランの利用枠を使います。標準のツール、設定、認証情報は渡さず、レビュー用の
読み取りツールだけを使わせます。動かせるのは、そのマシンのGitHubトークンの持ち主本人のPRだけです
（[ADR 0033](docs/adr/0033-claude-code-requires-proof-of-own-work.md)）。利用枠を使い切るとステップは unavailable になり、APIキーには切り替えません
（[ADR 0030](docs/adr/0030-claude-code-as-a-model-client.md)）。

`via: queue` を付けると、処理はGitHub Actionsに残したまま、モデルの呼び出しだけをSQSのキューを通して自分のマシンに
任せられます。`openai-compatible` で動かすローカルのモデルにも使えます。手順は [docs/queue-worker.md](docs/queue-worker.md) に
あります。

`self` レビュアーは、確かめた指摘だけを出します（再現率より精度を優先します）。各指摘は、根拠にした行を
そのまま引用し、決まった手順のフィルターが、引用が差分（またはレビュアーが読んだファイル）にない指摘、
作者に「確認して」「検証して」と頼む指摘、info の指摘を落とします。落とした数はステップの `note` に残ります。
判定（verdict）はモデルの答えのままで、残った指摘から計算し直しません。Claudeのレビュアー（`anthropic`、
`bedrock`、`claude-code`）は、差分の外に「ない」と主張する前に、PRのheadをリポジトリから読み取り専用で調べられます
（`list_files`、`read_file`、`search`。1回のレビューで呼び出し20回、200 KBまで）。`tools: { repository: false }`
で止め、`tools: { max_calls: N }` で予算を変えます（`openai-compatible` では
`tool_calls: true` を指定したときだけ使えます。[ADR 0034](docs/adr/0034-repository-tools-for-openai-compatible-models.md)）。`model_input.exclude` に一致するパスは、ツールからは見えません。
`search` は、headのアーカイブを1回だけ取得してメモリ上で読み（展開も実行もしません）、1 MB以下の全ファイルを調べます。
レビュアーが求めたコードをGitHubが返さなかったとき（APIの上限など）は、承認を数えません。ステップは unavailable になり、
次のレビュアーか fallback に進みます。そこに古いコミットへのCodeRabbitのレビューしかなければ、ゲートはメンテナを待ちます
（[ADR 0021](docs/adr/0021-unreadable-code-is-not-a-review.md)）。再レビューでは、前回の指摘と作者の返信を
（信頼しないデータとして区切って）渡します。答えた・解決した指摘は新しい根拠なしには繰り返さず、根拠なしに
重大度を上げず、同じ行でまだ開いている指摘は、そのスレッドに返信します。詳しくは
[ADR 0017](docs/adr/0017-verified-findings-with-repository-tools.md) を参照してください。

### 2段階レビューとリポジトリの規約

Claudeのレビュアーの見逃しを減らすための設定が3つあります。どれも既定では無効です
（[ADR 0020](docs/adr/0020-two-stage-review-and-repository-rules.md)、
[ADR 0027](docs/adr/0027-check-the-change-against-its-intent.md)）。

```yaml
reviewers:
  self:
    adapter: anthropic
    model: claude-opus-5-5
    passes: two_stage # 既定は single
    context:
      intent: true
      guidelines:
        agents_md: true # guidelines を書いたときの既定
        files:
          - path: .agents/rules/documentation.md
            paths: ["docs/**"]
```

- `passes: two_stage` は、まず疑わしい点を広く挙げ、次に1件ずつ確かめます。投稿するのは、2段階目で確かめた
  指摘だけで、根拠の規則は変わりません。時間とトークンはおよそ2倍です。1段階目が失敗したら、1段階のレビューとして続けます。
- `context.guidelines` は、リポジトリの規約を渡します。変更したファイルのディレクトリとその上の `AGENTS.md` と、
  `paths` が変更したファイルに一致した `files` です。ベースコミットから読むので、PRが自分を審査する規約を
  変えることはできません。`model_input.exclude` に一致するパスは送りません。渡した規約と、渡せなかった規約
  （合計60,000文字を超えた、またはファイルがない）は、ステップの `note` に残ります。
- `context.intent` は、コミットの説明と、PRの説明がキーワード（`Closes #12`、`Part of #7` など）でリンクした
  同じリポジトリのIssueを3件まで加え、そこに書かれたことをコードと照らし合わせさせます。確かめる対象として
  扱うので、「テスト済み」「対象外」と書いてあっても指摘は消えません。照らし合わせた件数は `note` に残ります。

### 2回目以降は変わったファイルだけを渡す

既定では、pushのたびに差分の全体を渡します。`context.rereview: changed_files` にすると、同じレビュアーが前に読んでから
変わったファイルの差分だけを渡します。ほかのファイルは「読んだもの」として一覧に示し、必要なら `read_diff` で読めます
（[ADR 0028](docs/adr/0028-send-changed-files-only-on-rereview.md)）。読んだファイルは、レビューの隠し行に記録します。
記録がないとき、変わったファイルがないとき、リポジトリのツールが無効なときは、全体を渡します。

有効にする前に、`eval-review` で過去のコミットを両方のレビュアーに通して比べられます（[eval/README.md](eval/README.md)）。

### 大規模な変更でメンテナに聞く

大規模な変更は、設計の判断を含むことが多くあります。`require_human_above` を書くと、上限を超えた変更では、
レベルやレビューの結果にかかわらず、ゲートがメンテナを待ちます。既定では無効です
（[ADR 0026](docs/adr/0026-maintainer-for-unread-and-large-changes.md)）。

```yaml
require_human_above:
  changed_lines: 1000 # 追加と削除の合計
  changed_files: 60 # どちらかを超えれば対象。片方だけでもよい
  exclude: ["docs/**", "**/*.md"] # 生成されたファイルやドキュメントなど
```

`paths.lockfiles` は数えません。レベルとレビュアーは変わりません。承認はコミットごとなので、pushするとまた必要です。

### 自分のPRだけにモデルを使う

個人のClaudeのプランで動くレビュアー（`claude-code`）に、他の人のコントリビューションを読ませるべきではありません。
`model_use` を書くと、トリアージとモデルのレビュアーを、書いた作者のPRだけに使います
（[ADR 0031](docs/adr/0031-models-only-for-listed-authors.md)）。書かなければ、すべてのPRに使います。

```yaml
model_use:
  authors: [your-login] # PRの作者。botは [bot] を付けて書く
  commit_authors: [claude] # そのPRに入っていてよい、ほかのコミットの作者
```

それ以外のPRと、自分のPRでも他の人のコミットが入ったものは、パスのルールのレベルのまま、レベルにかかわらず
メンテナを待ちます。CodeRabbitには今までどおり頼みますが、その結果だけではゲートを通しません。Dependabotなどの
botも、書かなければ対象外です。

### 重大な指摘でゲートを止める

既定では、必要なレビューが完了すれば、`review-gate` は指摘の内容にかかわらず成功します。`review` または `cascade` の戦略に `block_on` を書くと、必要なレビューが完了し、かつどのレビューも `min_severity`（既定は `high`）以上の指摘を出していないときだけ成功します。メンテナが承認すれば、止まった指摘は解除されます。承認がない間はゲートが `action_required`（shadowでは neutral）になるので、`approval.bot: when_gate_passes` でもPRを承認しません。新しいコミットを push すれば、LLMのレビューはやり直され、解除されることがあります。CodeRabbitは、一度レビューした後は再依頼しません。変更要求は、CodeRabbitが新しいレビューを投稿するか、メンテナが `@coderabbitai approve` をコメントするまで、後のコミットに引き継がれます。重大度を報告するレビュアー（LLMの `self` など）は `min_severity` で止めます。CodeRabbitの結果は重大度を解析しませんが、レビューの状態が `CHANGES_REQUESTED` なら止めます（`block_on: { change_requests: false }` で無効にできます）。それ以外の指摘では止めません。`block_on` は `escalate_on` とは独立です。

```yaml
strategies:
  L2: { type: review, reviewers: [self], block_on: { min_severity: high } }
```

### 2人目のレビュアーを抜き取りで足す

ほとんど段階が上がらないcascadeでは、最初のレビュアーが何を見逃しているのか分かりません。`review` または `cascade` の戦略に `sample` を書くと、そのレベルのPRの一部に2人目のレビュアーも加わり、2人の結果を比べられます（`report` に一致率が出ます）。

```yaml
strategies:
  L3:
    type: cascade
    reviewers: [claude-opus-high, coderabbit]
    escalate_on: { min_severity: high }
    fallback: coderabbit
    sample: { reviewers: [coderabbit], rate: 0.3 }
```

- 抜き取るかどうかはPRごと（リポジトリ、PR番号、レベル）に決まるので、同じPRへのpushでは同じ結果になります。`rate` は0〜1、`reviewers` は `reviewers:` に定義したレビュアーです（`adapter: human` は不可）。
- 抜き取られたPRには、primary でないレビュアーごとに `sample` ステップが加わります。primary と同じく、すぐに起動します。ゲートはその完了を待ち（`waiting for the sampled reviewer ...`）、check run にも抜き取り対象であることが出ます。
- `sample` は任意です。unavailable や failed で終わった場合は無視され、ゲートを止めず、fallback も起動せず、メンテナも求めません。
- 完了した `sample` は、必須のレビューと同じく `block_on` と `request_changes` の判定に数えます。`high` の指摘が出れば、メンテナが承認するまでゲートが止まります。
- `sample` のレビュアーが `high` 以上の指摘を出し、最初のレビュアーが出していないときは、`review-miss:candidate` を付けます。
- `sample` のレビュアーがcascadeやfallbackのレビュアーでもある場合（上の `coderabbit`）は、headごとに1回だけ起動します。cascadeやfallbackのステップは、レビュアーをもう一度起動せず、`sample` のステップの結果に従います。
- shadow では、ほかのステップと同じ扱いです（利用枠を使うサービスは観察だけ）。

### Claudeが判断し、人はマージで承認する

`self` のレビュアーは、短い理由とともに `approve` か `request_changes` の判定も返し、レビューの先頭に出します。`approve` と完全に一致しない判定は `request_changes` として扱います。必要なレビューが完了したあと、どれかが `request_changes` を出していれば、ゲートは `action_required`（shadowでは neutral）です。cascadeでは、完了したすべてのステップを数えます。判定のないレビュアー（CodeRabbit）はこれでは止まらず、`block_on` はこれまでどおり並行して働きます。`approval.bot: when_gate_passes` はゲートが通ったときに承認するので、ボットの承認はClaudeの判定に従います。ゲートを止めない指摘があっても承認し、承認の本文にその件数と最も高い重大度を書きます。

メンテナが1人のリポジトリでは、`approval.human: [merge]` で、マージすることをメンテナの承認にできます。ゲートは承認を待たず、`require_human` と `block_on` の保留は `humanAtMerge` として記録され、その判断をボットは承認しません（`approval.bot_approves_require_human: true` で許可できます。ポリシーとプロンプトの変更は、`approval.bot_approves_policy_changes: true` で、メンテナが明示的に承認したときだけボットが承認します）。ワークフローの `pull_request_target` の `types` に `closed` を足すと、Actionがマージを各レビュアーの判定とともに判断ログに記録し、`report` が `approve` のあとのマージと `request_changes` に逆らったマージを数えます。詳しくは [ADR 0016](docs/adr/0016-claude-verdict-and-merge-as-human-approval.md) を参照してください。

```yaml
approval:
  bot: when_gate_passes
  human: [merge]
```

### モデルに送らないファイル

クリーンルーム方式の仕様書とその実装のように、LLMに渡してはならない内容があるリポジトリでは、`model_input.exclude` にglobを書きます（ルールの `paths` と同じ意味です）。

```yaml
model_input:
  exclude: ["docs/specs/sensors/**", "secret/**"]
```

一致したファイル（一致するパスからのリネーム、一致するパスへのリネームを含む）は、パスと行数を変更ファイルの一覧に残して「内容は送らない」と印を付けますが、パッチはトリアージにも `self` レビュアーにも送りません。除外したファイルがあるPRでは、LLMの判断だけで下げることはできなくなります（LLMの判断だけで下げるclassは一致しません。上げる提案は有効です）。変更ファイルがすべて対象のときは、`self` レビュアーはLLMを呼ばず、利用不可として代わりのレビュアーに任せます。PRのタイトルと説明は送られるので、除外したファイルの内容を貼らないでください。CodeRabbitなどの外部のレビュアーは、この設定の対象外です。

## リポジトリへの導入

はじめての方は [docs/getting-started.md](docs/getting-started.md)（英語）の短いガイドから始めてください。
最初はAPIキーのシークレットで試し、本格的に動かすときにOIDCへ移ります。

### 1. 設定ゼロ: ワークフローファイル1つ

再利用可能なワークフローを呼び出します。自分で書くのはトリガー、付与する権限、ジョブ1つだけです。
ジョブ、concurrency グループ、フォークの判定、コメントの絞り込みは
[`review.yml`](.github/workflows/review.yml) にあり、固定したバージョンとともに更新されます。
リポジトリにポリシーファイルがなければ、組み込みのポリシーが shadow モードで動きます。すべてのPRに
`review:L0`〜`review:L4` のラベルと、理由を書いた neutral の `review-gate` チェックが付きます。
何もゲートせず、LLMも呼びません。

```yaml
# .github/workflows/review-orchestrator.yml
on:
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review, closed]
  pull_request_review:
    types: [submitted, dismissed]
  issue_comment:
    types: [created, edited]
  workflow_dispatch:
    inputs:
      pr-number:
        description: Pull request to re-evaluate
        required: true
jobs:
  review:
    # @v0 は最新の v0.x.y に追従する。本番ではコミットSHAで固定する
    uses: shm11C3/review-orchestrator/.github/workflows/review.yml@v0
    permissions:
      contents: read
      pull-requests: write
      checks: write
      issues: write
      statuses: write
    secrets:
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

このワークフローは、固定したのと同じコミットのActionを実行します（review-orchestrator 自身を
チェックアウトし、プルリクエストはチェックアウトしません）。`@v0.8.0` なら v0.8.0 を、SHA ならその
SHA を実行します。`job.workflow_repository` と `job.workflow_sha` コンテキストを使うため、
GitHub.com が必要です（GitHub Enterprise Server にはまだありません）。その場合は下のようにActionを
直接使ってください。

**入力**（すべて任意。`with:` で渡します）:

| 入力                          | 既定値                | 意味                                                                                                                                                                                                                                                                     |
| ----------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `environment`                 | なし                  | GitHub OIDC でLLMを呼べる実行の環境（Claude APIのフェデレーション、Amazon Bedrock）。フェデレーションルールやAWSロールはこの環境だけを信頼します。デプロイ先ブランチはデフォルトブランチに限定してください。呼び出し側の `permissions` に `id-token: write` が必要です。 |
| `policy-path`                 | `.review-policy.yaml` | ポリシーファイル（ベースブランチから読みます）。                                                                                                                                                                                                                         |
| `dry-run`                     | `false`               | GitHubへの書き込みと有料レビュアーの呼び出しをせず、判断だけをログに出します。                                                                                                                                                                                           |
| `builtin-policy-when-missing` | `true`                | ポリシーファイルがないとき組み込みポリシーを使います。                                                                                                                                                                                                                   |
| `check-claude-auth`           | `false`               | PRを処理せず、Claudeの認証情報を検証します。自分の `workflow_dispatch` の入力から `${{ inputs.check-claude-auth \|\| false }}` で渡します。                                                                                                                              |
| `aws-role-arn`, `aws-region`  | なし                  | Actionの前に GitHub OIDC でこのロールを引き受けます（Amazon Bedrock 用。`environment` が必要）。`environment` に変数 `AWS_ROLE_ARN` / `AWS_REGION` を設定してあればそれも使います（リポジトリ単位の `AWS_ROLE_ARN` だけではロールを引き受けません）。                    |
| `app-id`, `app-slug`          | なし                  | 動かす身元にする自分のGitHub App。Secretの `REVIEW_APP_PRIVATE_KEY` も要ります。                                                                                                                                                                                         |
| `timeout-minutes`             | `15`                  | 各ジョブのタイムアウト。                                                                                                                                                                                                                                                 |

**呼び出し側が付与するもの。** `review` ジョブの `permissions` に、少なくとも `contents: read`、
`pull-requests: write`、`checks: write`、`issues: write`、`statuses: write`、`environment` を使うなら `id-token: write` も。
呼び出されたワークフローは権限を増やせません。レビューとコメントは、この5つだけを宣言した別のジョブで動くため
OIDCトークンを受け取らず、環境もLLMの認証情報もありません。

**Actionに渡るSecretsとVariables。** ポリシーが必要とするSecretsだけを、`secrets:` の下に名前で渡します
（上の例は `ANTHROPIC_API_KEY` を渡しています。`init` はポリシーに合う行を書き出し、OIDC経由のClaudeや
Amazon Bedrockでは何も書きません）。ワークフローが受け取れるSecretsは `ANTHROPIC_API_KEY`、
`OPENAI_API_KEY`、`TRIAGE_API_KEY`、`REVIEW_API_KEY` で、いずれも任意です。`secrets: inherit` も使えますが、
リポジトリのすべてのSecretsをワークフローに渡してしまうため、必要以上の権限を与えます。Variables の
`ANTHROPIC_FEDERATION_RULE_ID`、`ANTHROPIC_ORGANIZATION_ID`、`ANTHROPIC_WORKSPACE_ID`、`TRIAGE_BASE_URL`、
`TRIAGE_MODEL`、`REVIEW_BASE_URL`、`REVIEW_MODEL`（`init` が生成する名前）は、リポジトリ（または環境）の
Variablesから読みます。ポリシーの `api_key_secret` が別の名前なら再利用ワークフローでは渡せないので、
Actionを直接使ってください。

**Actionを直接使う**方法も引き続き使えます。別名のSecret、GitHub Enterprise Server、追加のステップなどの
独自構成向けで、`uses: shm11C3/review-orchestrator@v0` に `github-token: ${{ secrets.GITHUB_TOKEN }}` と
`env` のSecretsを渡します。`init --workflow standalone` は、その完全な2ジョブのワークフローを書き出します。

**自分のGitHub Appとして動かす。** `app-id`、`app-slug` と、Secretの `REVIEW_APP_PRIVATE_KEY` を渡すと、
`github-actions[bot]` の代わりに自分のAppとして動きます。APIの上限もApp側の別枠になり、サーバーは
要りません。手順は [docs/github-app-in-actions.md](docs/github-app-in-actions.md) を参照してください。

### 2. `init` でポリシーを生成する

リポジトリのチェックアウトで実行します。

```bash
npx -y github:shm11C3/review-orchestrator init \
  --triage openai-compatible --self anthropic --maintainer <your-login>
```

`init` はロックファイル、CodeRabbit、Dependabot / Renovate を検出し、`.review-policy.yaml` と
呼び出し側のワークフローを書き出します（どちらも shadow モード。`--workflow standalone` なら完全な2ジョブのワークフロー）。`--force` を付けない限り既存の
ファイルは上書きせず、追加すべき Secrets と Variables を表示します。ポリシーには、どのリポジトリでも
使えるルール（CI のワークフロー、リリースと署名のファイル、ロックファイル、ドキュメント）が入っていて、
LLM を選んだときはトリアージも有効になるので、自分でルールを書く前から意味のあるレベルが付きます。
`init --suggest` は、直近50件のマージ済み PR からパスのルールの下書きを作ります（読み取り専用。根拠付きの
`rules:` を表示するだけなので、使うものを自分で貼ってください）。そのあと、両方のファイルをコミットしてください。

### 3. コーディングエージェントに任せる

- Claude Code: [`skills/review-orchestrator-setup`](skills/review-orchestrator-setup) を
  リポジトリの `.claude/skills/`（または `~/.claude/skills/`）にコピーし、Claudeに
  review-orchestrator の導入を頼みます。`init` を実行し、ディレクトリ構成に合わせてルールを
  調整し、検証と実際のPRでの試行まで行ってから、追加すべき Secrets を伝えます。
- その他のエージェント: [docs/setup-prompt.md](docs/setup-prompt.md) のプロンプトを貼り付けます。

### Amazon Bedrock で Claude を使う

`adapter: bedrock` を使うと、自分の AWS アカウント経由で Claude を呼べます。GitHub Actions では、
ワークフローが GitHub の OIDC で IAM ロールを引き受けるので、GitHub に AWS のキーを保存しません。
`init --self bedrock` でポリシーとワークフローを生成できます。手順は
[docs/bedrock.md](docs/bedrock.md) を参照してください。

### GitHub OIDC で Claude API を使う

`adapter: anthropic` は、API キーの代わりに Anthropic の Workload Identity Federation も使えます。
GitHub に `ANTHROPIC_API_KEY` を保存しません。
`init --self anthropic --anthropic-auth oidc` でポリシーとワークフローを生成し、`setup-claude-oidc --repo <owner>/<repo>` で
GitHub の environment と Claude のフェデレーションルールを作れます（`--apply` を付けるまでは、作る内容を表示するだけです）。設定と検証の手順は
[docs/anthropic-oidc.md](docs/anthropic-oidc.md)、完全な例は
[examples/claude-api-oidc](examples/claude-api-oidc) を参照してください。

再評価の job（`pull_request_review` と `issue_comment`）は Claude の認証情報を持たないため、PR の job が head に記録した判断を進めるだけで、自分では判断しません。この job が始めるはずの LLM レビューは「利用不可」にせず待たせるので、代わりにフォールバックが動くことはありません。そのステップの注記に、コミットを push するか、その PR についてワークフローを実行する（`workflow_dispatch` で `pr-number` を指定）よう表示します。

### コミットする前にポリシーを確かめる（読み取り専用）

```bash
RO="npx -y github:shm11C3/review-orchestrator"
$RO validate --policy .review-policy.yaml
$RO explain --repo <owner>/<repo> --pr <n> --policy .review-policy.yaml --no-llm
$RO replay --repo <owner>/<repo> --limit 50 --no-llm --policy .review-policy.yaml --out replay.jsonl
$RO report --in replay.jsonl --policy .review-policy.yaml
```

`explain` と `replay` は、GitHubに書き込まず、レビュアーも起動しません。トークンは
`GITHUB_TOKEN` を使い、未設定なら `gh auth token` を使います。

`report` は、記録されたステップからレビュアーごとの集計も出します。実行数と結果、指摘数と実行ごとの最大の
重大度、`block_on` で止めた回数、レベルごとの `review-miss:candidate` の数、同じPRの同じheadで2つのレビュアーが
完了したときの一致度です。`enforce` に上げるときや、レベルごとに安いモデルを選ぶときの根拠に使えます。

Anthropic APIを通り、リポジトリのツールを使うレビューは自動プロンプトキャッシュ（`cache_control`）を使い、
ツールループの各ターンは前のターンのプロンプトをキャッシュから読みます。1回だけの呼び出し（トリアージ、ツールを
使わないレビュー）はキャッシュしません。キャッシュの書き込みは通常の入力より高く、読まれることもないためです。Amazon Bedrockでは、インストール済みのSDKがこのパラメーターを
文書化していないため送りません。トリアージとレビューのたびに、トークン使用量（呼び出し数、入力、キャッシュ読み取り、
キャッシュ書き込み、出力）がチェックランと判断ログに記録され、`report` がレビュアーとレベルごとに合計と実行あたりの
平均を出します。表示するのはトークンだけで、価格は変わるため見積もりません。

`replay` は、`self` レビュアーのインラインコメントへのリアクションも読み、`report` がレビュアーとレベルごとの
適合率（precision）にします。規約はレビューのフッターに書かれています。指摘が役に立ったら 👍、間違い
またはノイズなら 👎 を付けます。数えるのはPR作者とコラボレーターのリアクションだけで、botは無視します。
スレッドが解決された、または指摘された行がその後のコミットで変わった指摘は「対応済み」にも数えます。
`report` は、投稿数、役に立った、間違い、ラベルなし、対応済み、適合率（役に立った / (役に立った + 間違い)、
ラベルがなければ「–」）を出します。レビュー本文の指摘にはラベルを付けられません。`feedback` のない古い
`replay` ファイルも、そのまま読めます。

`report` は、同じ指摘への返信から、受け入れ率（acceptance）の行もレビュアーとレベルごとに出します。返信のあった数、
受け入れ、退けた、判定不能の件数です。受け入れ率は適合率とは別の指標で、適合率の計算には影響しません。返信で分かるのは
指摘をどう扱ったかであり、指摘が正しかったかではないためです。返信の多くをAIが書いている場合もあります。数えるのは
PR作者とコラボレーターの返信だけで、botは無視します。冒頭の2文を、「Fixed in <commit>」「Declined」「修正しました」
「対応不要」などの固定の語句で判定し、当てはまらないものは判定不能とします。率は範囲で示し、下限は判定不能をすべて
退けたとみなした値、上限はすべて受け入れたとみなした値です。「commit confirmed」は、返信が挙げたコミットがそのPRにあり、
指摘より後に、指摘されたファイルを変更していることを表します。返信の本文はモデルに送らず、`replay` のファイルにも
書きません。

### 4. 自分の GitHub App を動かす

Action では、Check run のボタンのクリックを受け取れず、フォークからのPRにレビューが付いたときの
再評価もできません。これらが必要なら、`create-app` で自分の GitHub App を作り、サーバーを
Docker、Node が動く任意の環境、Cloudflare Workers のいずれかで動かします。ホストするのは
利用者自身です。これを使うと、メンテナ自身のアカウントでコーディングエージェントが作ったPRを、
`review-gate` チェックの **Approve** ボタンで承認できます。必要な条件がすべて満たされたら、App が
PRを承認することもできます（`approval.bot`）。手順は [docs/self-hosting.md](docs/self-hosting.md) を
参照してください。

### enforce に切り替える

`mode: shadow` の間はチェックが常に neutral で、CodeRabbitは自身の自動レビューを続けます。
オーケストレーターはそれを観測するだけです。`report` の結果で裏付けが取れたら、`mode: enforce`
に切り替え、CodeRabbitの自動レビューを無効にし、`review-gate` を必須チェックにします。

ゲートは2つの形で公開されます。判断ログ付きの `review-gate` チェックランと、同じコンテキスト名のコミットステータスです。更新のたびに同時に書きます。ブランチルールやルールセットでは `review-gate` を必須にしてください。ルールは名前で必須チェックを探しますが、ワークフローのトークンで作ったチェックランは、ルールが見ないチェックスイート（キャンセルされた実行のものや別のワークフローのもの）に入ることがあり、チェックが成功していても `Required status check "review-gate" is expected` と表示されます。コミットステータスはどのスイートにも属さないため、ルールから常に見えます。このためワークフローには `statuses: write` が必要です。ない場合は警告をログに出して続行し、チェックランは書かれます。dry-run はどちらも書きません。

チェックランのタイトルとコミットステータスには、ゲートがその状態にある理由を1行で書きます。ポリシーの名前、レビュアー名、ログイン名だけで組み立て、モデルの出力は入れません。例: `L4: Waiting for coderabbit, then maintainer approval (rule release)`、`L1: Needs maintainer approval (rule release-and-security)`、`L4: Needs maintainer approval (coderabbit requested changes)`、`L3: claude requested changes`、`L4: Passed, approved by alice`。shadow モードではステータスの先頭が `Not enforced (shadow mode):` になります。

待っているゲートは、失敗ではなく待ちとして表示します。必要なレビュアーが動いている間、チェックランは進行中のままで、コミットステータスは `pending` です。残っているのがメンテナの承認だけのとき（`require_human` や、承認で解除できる `block_on` の保留）も、チェックランは進行中のままで、コミットステータスは `pending` です。どちらにも上の1行（`L1: Needs maintainer approval (rule release-and-security)` など）が出ます。必須チェックが `pending` の間はマージできず、承認されると両方が `success` になるので、自動マージがそのまま進みます。この1行により、決定の前に止まった実行が残す `Reviewing` と区別できます。承認では解除できないもの（レビュアーの `request_changes`、使えない必須レビュアー、レベルを満たさないfallback、マージで判断する保留（`approval.human: [merge]`））は、これまでどおり失敗です。判断ログはどちらの場合も `action_required` のままなので、`report` と `gate` の出力は変わりません。ホスト型のGitHub AppでApproveボタンを使うときは、GitHubがボタンを完了したチェックランにしか出さないため、チェックランは `action_required` で完了させます。コミットステータスはその場合も `pending` です。

CodeRabbitへの依頼を記録するコメントには、依頼した理由も書きます。理由は、strategyに含まれている、前のレビュアーの指摘でcascadeが進んだ、完了できなかったレビュアーの代わり、`sample` で選ばれた、下げたレベルの監査、のいずれかです。

CodeRabbitには、そのPRを一度レビューするまで依頼します。その後は、どのコミットのものでも最新のレビューを、後のすべてのコミットの結果にします（新しいレビューが投稿されるまで）。チェックランには `review of abc1234, not requested again` と出ます。行コメントのスレッドへの返信は、レビューとして数えません。書き込み権限のあるメンテナが `@coderabbitai approve` をコメントすると（作成者自身も、`approval.self` が `never` でなければ含みます）、それより前のレビューへの回答になります。変更要求はゲートを止めなくなり、CodeRabbitには再依頼しません。それより新しい変更要求は、もう一度ゲートを止めます。このコマンドの投稿で再評価が走るので、待っているステップもその場で完了します。shadow では、現在のコミットのレビューだけを数えます。

このため、CodeRabbitの指摘なしのレビューの後に push したコードは、メンテナが `@coderabbitai review` をコメントしない限り、CodeRabbitは再びレビューしません。LLMレビュアーは毎回のコミットをレビューします。CodeRabbitだけに頼る戦略では、後のコミットはレビューされません。

依頼の前に、そのコミット用の短いコメント（メンションなし）を残します。`max_per_head` を数え、並行して動く実行が同じレビューを二重に依頼しないようにするためです。`trigger: comment` では、その後に `@coderabbitai review` のコメントを続けます。

新しいコミットが来ると、それより前のコミットに開いたまま残った `review-gate`（pendingのゲート、メンテナの承認待ちのゲート、pushでキャンセルされた実行の仮チェック）を `cancelled` で完了させ、タイトルを `Superseded by <commit>`、コミットステータスを `error` にします。完了済みのゲートはそのままです。

公開リポジトリでは、GitHubが `pull_request_target` を
[2026-12-02 から既定でブロックします](https://github.blog/changelog/2026-11-02-pull_request_target-blocked-by-default-december-2/)。
実行はジョブもラベルもゲートもないまま「Startup failure」で終わります。Settings > Actions > Policies で、
`.github/workflows/review-orchestrator.yml` だけを対象にした有効なポリシーを作り、「Restrict events」で
`pull_request_target`、`pull_request_review`、`issue_comment`、`workflow_dispatch` を許可してください
（許可リストなので、書かなかったイベントもブロックされます）。このルールのないポリシーを有効にしても、
ブロックは解除されません。非公開リポジトリには影響しません。管理者権限があれば、次のコマンドで作れます。

```bash
gh api -X POST repos/<owner>/<repo>/actions/policies --input - <<'EOF'
{
  "name": "allow-review-orchestrator",
  "enforcement": "active",
  "conditions": {
    "workflow_path": { "include": [".github/workflows/review-orchestrator.yml"], "exclude": [] }
  },
  "rules": [
    {
      "type": "restrict_action_events",
      "parameters": {
        "allowed_events": [
          "pull_request_target",
          "pull_request_review",
          "issue_comment",
          "workflow_dispatch"
        ]
      }
    }
  ]
}
EOF
```

ワークフローは `pull_request_target` を使うので、フォークからのPRでも動きます。これが安全なのは、
PRの内容をチェックアウトも実行もしないからです。ポリシーは常にベースコミットから読むので、PRが
自分を判定するルールを書き換えることはできません。

そのため、ポリシーを変える前に開いたPRは、再実行しても古いポリシーで判定され続けます。
`review-gate` の表には、使ったベースコミットとポリシーのハッシュが出ます。デフォルトブランチの
ポリシーがそれと違うときは、その旨の注記も出ます。新しいポリシーを適用するには、PRのブランチを
デフォルトブランチに追従（updateまたはrebase）してください。（注記のためのAPI呼び出しは1回で、
失敗したときは黙って省きます。）

## 構成

| パス           | 内容                                                                                         |
| -------------- | -------------------------------------------------------------------------------------------- |
| `src/core`     | 純粋なロジック: レベル、ルール、レベルの解決、戦略とゲート、判断ログ、レポート               |
| `src/policy`   | ポリシーのスキーマ（valibot）と読み込み                                                      |
| `src/checkers` | 決定論的なchecker                                                                            |
| `src/triage`   | LLMトリアージのプロンプトと解析                                                              |
| `src/llm`      | プロバイダに依存しないJSONクライアント: Claude API、Amazon Bedrock、OpenAI互換エンドポイント |
| `src/adapters` | レビュアー: `self`（LLMレビュー）、`coderabbit`、メンテナ承認                                |
| `src/github`   | GitHubのポート（インターフェース）とOctokitによる実装                                        |
| `src/engine`   | decide → progress → publish                                                                  |
| `src/setup`    | `init`: リポジトリの検出、スターターのポリシーとワークフロー、組み込みポリシー               |
| `src/server`   | 自分でホストする App サーバー: Webhook、App の認証、PRごとの状態とキューの抽象               |
| `src/apps`     | 入口: Action、CLI、Node サーバー、Cloudflare Worker                                          |

`src/core` は入出力を持たないので、将来 GitHub App や Worker からもそのまま使えます。

## 開発

```bash
npm run check   # 型チェック、oxlint、oxfmt --check、vitest
npm run build   # dist/action.js と dist/cli.js
```

`dist/action.js` と `dist/cli.js` は Rolldown でバンドルし、gitに含めています。これで
Action と `npx github:` がビルドなしで動きます。古いままだとCIが失敗するので、ソースを
変更したらコミット前に `npm run build` を実行してください。

バンドルはあえて minify していません。Action はリポジトリのトークンとAPIキーを持って動くので、
コミットされたコードは読める状態に保ち、差分をレビューできるようにしておくべきです。不具合の
報告に載るスタックトレースも読めるほうがよいです。minify するとサイズはおよそ半分になります
（Action の gzip 後で 534 KB → 311 KB）が、Action にとっては問題にならない差です。

## MVP仕様に対する状況

実装済み: 仕様のM1〜M4（ルール、Check runと判断ログ、上げる判断はいつでも採用し根拠のある
下げる判断は決定論的に行うLLMトリアージ、6種類のchecker、shadow / sampled / trusted の
stageを持つdowngrade class、決定論的な監査の抽選、見逃し候補と自動降格、`replay` / `collect` /
`report` / `explain`）、`self`・`coderabbit`・メンテナ承認のアダプター、設定ゼロで動く組み込み
ポリシーと `init`、セットアップ用のSkill、プロンプトインジェクションのケースを含む100件のテスト。

実在のリポジトリで確認したこと（読み取り専用、`--no-llm`）: CIの変更（L4 + メンテナ承認）、
コアロジックのリファクタリング、ドキュメントだけのPRが、意図どおりに判定されました。その
リポジトリでは、直近のマージ済みPR 40件のうち17件にCodeRabbitの利用枠超過の印があり、そのうち
7件はCodeRabbitのレビューが一度もありませんでした。アダプターはこの印を検出するようにしています。

未対応:

- 実際のリポジトリで Action や App として動かしたことはなく、LLMも実際には呼んでいません。App サーバーは、ローカル（Node と `wrangler dev`）で署名付きのテスト用 Webhook を使って動かしました。
- CodeRabbit: 指摘が0件のときにも必ずPRレビューを投稿するか、自動レビューを無効にした状態で
  `@coderabbitai review` にどう応じるかは未確認です。
- Action では、フォークからのPRで `pull_request_review` 時に再評価できません（トークンが読み取り専用
  になる）。自分でホストする App ではこの制約はありません。
- `collect` は、各PRの最新のheadコミットに対する判断しか取得できません。
- まだ公開していません。GitHub に `shm11C3/review-orchestrator` はまだなく、`v0` タグもありません。

## ライセンス

[Apache License 2.0](LICENSE)。Copyright 2026 shm11C3 and review-orchestrator contributors。
貢献も同じライセンスで受け付けます（ライセンスの第5条）。`dist/` のバンドルには第三者の
ソフトウェアが含まれます。その一覧とライセンスは
[dist/THIRD_PARTY_LICENSES.txt](dist/THIRD_PARTY_LICENSES.txt) にあります。

脆弱性の報告方法は [SECURITY.md](SECURITY.md) を参照してください。
