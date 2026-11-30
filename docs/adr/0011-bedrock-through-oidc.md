# ADR 0011: Amazon BedrockはGitHub OIDCで使い、AWSのロールはenvironmentで絞る

- ステータス: 採用
- 日付: 2026-11-29

## 背景

利用者の自分のAWSアカウントで、Amazon Bedrock経由のClaudeを使えるようにしたい。GitHub Actionsでは、長期間有効なAWSのキーやAPIキーをGitHubに保存したくない。

ワークフローは `pull_request_target`（ベースブランチのワークフロー）、`pull_request_review`（PRのマージ用のrefで動く）、`workflow_dispatch` で動く。GitHubのドキュメントには、`pull_request_target` のときのOIDCトークンの `sub` の形式が載っていない。一方、environmentを指定したジョブの `sub` は、トリガーに関係なく `repo:OWNER/REPO:environment:NAME` と明記されている。

## 決定

- アダプター `bedrock` を追加する。公式のAnthropic SDKのBedrock用クライアント（`bedrock-mantle` のMessages API）を使い、構造化出力の処理はClaude APIのクライアントと共通にする。ポリシーには秘密情報を書かない。認証情報は環境から読む（Bedrock APIキー、`configure-aws-credentials` が設定する一時的な認証情報、AWSの既定の認証情報チェーンの順）。
- IAMロールの信頼ポリシーは、environment `review-orchestrator` の `sub` だけを信頼する。environmentのデプロイできるブランチを既定のブランチに限ることで、ベースブランチのワークフローだけがロールを引き受けられるようにする。
- 生成するワークフローは、2つのジョブに分ける。PRイベントと手動実行のジョブだけがenvironmentと `id-token: write` を持ち、ロールを引き受ける。レビューイベントのジョブ（PRのマージ用のrefで動く）は、AWSのロールを持たない。
- 権限は、AWSの管理ポリシー `AmazonBedrockMantleInferenceAccess`、または `bedrock-mantle:CreateInference` などを推奨する（従来の `bedrock:InvokeModel` とは名前空間が違う）。

## 検討した代替案

- **`sub` を `pull_request_target` の形式で絞る**: 形式がドキュメントにないので、推測に基づく信頼ポリシーになる。
- **AWSのアクセスキーをSecretsに置く**: 長期間有効な鍵がGitHubに残る。

## 結果

- レビューイベントで再評価するときは、LLMを使う手順が「利用不可」になり、ゲートがそれを報告する。判断そのものは保存したものを再利用するので、トリアージはやり直さない。
- 2026-07-15以降に作られたリポジトリは、`sub` に数値のIDを含む形式になる。手順書に両方の形式を書いた。
- IAMの正確なアクション名は、AWSのサービス認可リファレンスで確かめる必要がある。
- バンドルにAWS SDKの一部が含まれ、サイズが増える。
