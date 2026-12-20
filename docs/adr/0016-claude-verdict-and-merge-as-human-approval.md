# ADR 0016: Claudeの判定でゲートを通し、人の承認はマージで行う

- ステータス: 採用
- 日付: 2026-12-12

## 背景

メンテナが1人のリポジトリでは、メンテナ本人のアカウントで動くエージェントが作ったPRを、メンテナは承認できない（GitHubは作者の自己承認を認めない。ADR 0008）。コメントによる承認（`/review-orchestrator approve <sha>`）は使えるが、PRごとにコマンドを打つ手間があり、ゲートが通っても人が一度手を止めることになる。

一方、`self` のLLMレビュアーは、差分を読んで「このPRは、このままマージしてよい水準か」を判断できる。重大度（ADR 0014の `block_on`）は指摘ごとの深刻さしか表さず、「指摘は軽微なので通してよい」「指摘は1件だが直すべき」という全体の判断を表せない。

## 決定

「Claudeのレビュアーが、PRが十分によいかを決める。ボットはそれに従って承認する。人は、マージすることで承認する」とする。

- **LLMレビュアーの判定（verdict）**: `self` の構造化出力に `verdict`（`approve` / `request_changes`）と `verdict_reason`（短い理由）を足す。`approve` は、変更が正しく、このままマージしても安全なとき（軽微な指摘では止めない）。`request_changes` は、マージ前に直すべき指摘があるとき。スキーマに列挙や上限は持たせず、解析のあとで検証する。`approve` と完全に一致しないものは、すべて `request_changes` として扱う（安全側に倒す）。差分が切り詰められたときも、見ていない部分は承認できないので `request_changes` にする。ステップに `verdict` と `verdictReason` を記録し、投稿するレビュー本文の先頭に判定を出す。LLMが使えない、または失敗したステップには判定がない。
- **ゲートは判定に従う**: 必要なレビューが完了したあと、完了しているprimary、cascade、fallbackのステップのどれかが `request_changes` なら、ゲートは成功にならない（enforceでは `action_required`、shadowでは neutral）。理由は `<レビュアー> requested changes: <理由>`。判定のないステップ（CodeRabbitなど）は、判定では止めない。`block_on` はこれまでどおり働き、同時に止める。`cascade` では、完了したすべてのステップの判定を数える。最初のレビュアーが `request_changes` で、深いレビュアーが `approve` でも、`request_changes` のままにする（保守的）。`skip` の戦略にはレビュアーがいないので、これまでどおり成功する。監査（audit）のステップは判定に関与しない。
- **人の承認はマージ**: `approval.human` に新しい値 `merge` を足す（`human: [merge]` が想定する使い方で、他の方法との併用もできる）。`merge` があるとき、ゲートはメンテナの承認を待たない。`require_human`（ルールか戦略）と `block_on` の保留は「メンテナの承認が必要」という待ちにならず、判断ログに `humanAtMerge: true`（その要件は、マージする人が満たす）を記録し、理由に「a maintainer decides at merge」と書く。`block_on` の指摘と `request_changes` の判定は、これまでどおりゲートを `action_required` にする。人はそれでもマージできる（ルールセットのバイパスなど）。それが明示的な人の判断になる。
- **ボットの承認**: `approval.bot: when_gate_passes` は、そのまま切り替えの設定。ゲートが成功したとき（レビューが完了し、LLMの判定がすべて `approve` で、`block_on` に当たらない）に承認し、新しいpushやゲートが通らなくなったときに取り消す（既存の `syncBotApproval`）。`mode: enforce` が必要。`skip` のレベルはすぐ通るので、機械的に承認される。次の場合はボットが承認しない。
  - `humanAtMerge` の判断、または人の承認がまだない `require_human` の判断。新しい設定 `approval.bot_approves_require_human: true`（既定は `false`）で解除できる。
  - `policy-self`、`reviewer-instructions`、`triage-instructions` のルールに当たる変更。設定にかかわらず承認しない（ADR 0018 で、メンテナが承認した変更は `approval.bot_approves_policy_changes` で承認できるようにした）。
- **マージの記録**: Actionは `pull_request_target` / `pull_request` の `closed` で `merged: true` のイベントを受け、check runから既存の判断を読み直し（再評価せず、レビュアーもLLMも呼ばない）、`merge: { by, at, gateConclusion, verdicts }` を判断ログに追記する。check runの結論は変えない。以前の判断がなければ、何もしない。`report` は、レビュアーごとに「`request_changes` のままマージされた数」と「`approve` のあとにマージされた数」を数える。

## 検討した代替案

- **コメントによる承認だけ**: 今ある方法だが、PRごとに手間がかかる。メンテナが1人のとき、ボットの承認がなければ、ゲートが通ってもマージまでに人の手作業が1つ増える。
- **GitHub Appの承認ボタン**: ボタンの受け取りに、ホスト型のGitHub Appが必要（ADR 0007、ADR 0008）。Actionだけで使いたい利用者には届かない。
- **重大度だけでゲートを決める（`block_on` のみ）**: 重大度は指摘ごとの深刻さで、「全体として通してよいか」という判断ではない。軽微な指摘が多いPRと、重大な指摘が1件のPRを分けられるが、「指摘はないが、このPRは安全と言い切れない」は表せない。

## 結果

- ADR 0002（LLMがリスクを下げるには根拠が要る）との関係: この決定でLLMはリスクのレベルを下げず、必要なレビュアーも外さない。LLMの `approve` は、ボットの承認を付けるか、保留するかを決めるだけで、レベルや戦略は変えない。人の承認が要るもの（`require_human`、`humanAtMerge`）とpolicy-selfは、既定ではボットが承認しない。LLMの判定が誤って `approve` になっても、これらの変更は人のマージを必要とする。LLMが誤って `approve` を出す場合の影響は、`require_human` でも `block_on` でも保護されていない変更に限られる。
- 判定の質は `report` の「マージされた数」で測る。`request_changes` のままマージされることが多ければ、判定が厳しすぎるか、指示（`prompt`）の調整が要る。
- `merge` だけにすると、メンテナの設定（`human` のレビュアー）がなくても `require_human` が書ける。`merge` に他の方法を併用したときは、その方法での承認があればこれまでどおり保留を解除し、なければマージで決める。
- `request_changes` の判定は、承認では解除できない。コードを直して新しいコミットを push する（レビューがやり直される）か、人がそのままマージする。
- ワークフローの `pull_request_target` の `types` に `closed` を足す必要がある（`init` と `examples/` は更新済み）。既存のワークフローは、足すまで、マージを記録しない。
- ホスト型のGitHub App（`src/server`）は、マージのイベントをまだ処理しない。
- `skip` のレベルはボットが機械的に承認するので、「承認がN件必要」のルールセットを使うリポジトリで、ドキュメントのみの変更などが人の手なしに通る。
