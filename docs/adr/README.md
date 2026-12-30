# Architecture Decision Records

決定の経緯を残す。新しい決定は、次の番号で追加する。決定を変えるときは、元のADRのステータスを更新し、新しいADRで理由を書く。

| #                                                                 | 決定                                                                                   |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| [0001](0001-review-orchestration-not-a-reviewer.md)               | レビュアーではなく、レビューのオーケストレーターを作る                                 |
| [0002](0002-llm-raises-freely-lowers-with-evidence.md)            | LLMはリスクを自由に上げてよく、下げるには根拠か実績が必要                              |
| [0003](0003-deterministic-evidence-backed-downgrades.md)          | 根拠のある下げる判断は、LLMの出力に依存させない                                        |
| [0004](0004-safety-invariants.md)                                 | 安全のための不変条件                                                                   |
| [0005](0005-decision-log-in-check-runs.md)                        | 判断ログはCheck runに埋め込み、専用のストレージを持たない                              |
| [0006](0006-tunable-triage-within-fixed-rules.md)                 | トリアージの判断基準はリポジトリごとに調整できるが、決まった規則は変えられない         |
| [0007](0007-delivery-action-and-self-hosted-app.md)               | 提供形態は、GitHub Actionと、利用者が自分でホストするGitHub App                        |
| [0008](0008-approval-design.md)                                   | 承認の設計（自己承認への対策）                                                         |
| [0009](0009-toolchain.md)                                         | ツールチェーンとリポジトリの運用                                                       |
| [0010](0010-license-apache-2.md)                                  | ライセンスはApache License 2.0                                                         |
| [0011](0011-bedrock-through-oidc.md)                              | Amazon BedrockはGitHub OIDCで使い、AWSのロールはenvironmentで絞る                      |
| [0012](0012-withhold-paths-from-model-input.md)                   | 指定したパスの内容は、LLMに送らない                                                    |
| [0013](0013-claude-api-through-oidc.md)                           | Claude APIはGitHub OIDCのWorkload Identity Federationで使い、ルールはenvironmentで絞る |
| [0014](0014-gate-blocks-on-serious-findings.md)                   | ゲートは重大な指摘で止め、メンテナの承認で解除する                                     |
| [0015](0015-oidc-token-file-and-refresh.md)                       | GitHubのOIDCトークンはRUNNER_TEMPのファイルで渡し、期限の前に更新する                  |
| [0016](0016-claude-verdict-and-merge-as-human-approval.md)        | Claudeの判定でゲートを通し、人の承認はマージで行う                                     |
| [0017](0017-verified-findings-with-repository-tools.md)           | 再現率より精度を優先し、根拠のある指摘だけを、リポジトリを調べたうえで出す             |
| [0018](0018-bot-carries-maintainer-approval-of-policy-changes.md) | メンテナが承認したポリシーの変更は、設定すればボットも承認する                         |
| [0019](0019-coderabbit-requested-once-per-pull-request.md)        | CodeRabbitへの依頼は、PRごとに一度レビューされるまでにする                             |
| [0020](0020-two-stage-review-and-repository-rules.md)             | 疑いの洗い出しと確認を分け、リポジトリの規約を渡す                                     |
| [0021](0021-unreadable-code-is-not-a-review.md)                   | コードを読めなかったレビューの承認は数えず、headのコードは一括で取得する               |
| [0022](0022-decision-model-before-the-triage-llm.md)              | トリアージは判定モデルに先に尋ね、確度が低いときだけLLMに回す                          |
| [0023](0023-own-github-app-in-actions.md)                         | Actionを、利用者のGitHub Appの身元でも動かせるようにする                               |
| [0024](0024-handoff-between-two-reviewers.md)                     | 最初のレビューと、その後のpushのレビューを、別のレビュアーに分ける                     |
| [0025](0025-read-the-diff-with-tools.md)                          | 大きい差分はツールで読ませ、読んだ範囲で承認の可否を決める                             |
| [0026](0026-maintainer-for-unread-and-large-changes.md)           | 読み切れなかった変更と大規模な変更は、メンテナの承認を待つ                             |
| [0027](0027-check-the-change-against-its-intent.md)               | 変更の意図をレビュアーに渡し、コードと照らし合わせる                                   |
| [0028](0028-send-changed-files-only-on-rereview.md)               | 2回目以降のレビューには、変わったファイルの差分だけを渡す                              |
| [0029](0029-model-outage-waits-for-a-maintainer.md)               | モデルが使えない間は、レビューなしで通さず、メンテナの承認で進めるようにする           |
| [0030](0030-claude-code-as-a-model-client.md)                     | Claude Codeのプログラムを、モデルの接続の1つにする                                     |
| [0031](0031-models-only-for-listed-authors.md)                    | モデルを使うPRを、作者で限れるようにする                                               |
| [0032](0032-reviews-on-a-worker-through-a-queue.md)               | モデルの呼び出しを、キューを通して自分のPCのワーカーに任せられるようにする             |
| [0033](0033-claude-code-requires-proof-of-own-work.md)            | 本人のPRであることの証明がなければ、Claude Codeを呼べないようにする                    |
| [0034](0034-repository-tools-for-openai-compatible-models.md)     | OpenAI互換のモデルでも、リポジトリを読むツールでレビューできるようにする               |
| [0035](0035-ask-the-first-reviewer-on-every-push.md)              | `handoff` で、pushのたびに1人目のレビュアーへ頼めるようにする                          |
