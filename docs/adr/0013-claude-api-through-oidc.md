# ADR 0013: Claude APIはGitHub OIDCのWorkload Identity Federationで使い、ルールはenvironmentで絞る

- ステータス: 採用（トークンの渡し方は [ADR 0015](0015-oidc-token-file-and-refresh.md) で変更）
- 日付: 2026-12-12

## 背景

Claude APIを使うアダプター `anthropic` は、長期間有効なAPIキーをGitHubのSecretsに置く必要があった。Amazon Bedrockでは [ADR 0011](0011-bedrock-through-oidc.md) でOIDCを使い、長期間有効な鍵を置かない形にしている。Claude APIにも同じ形を用意したい。

AnthropicのWorkload Identity Federationは、GitHub ActionsのOIDCトークン（issuerは `https://token.actions.githubusercontent.com`、audienceは `https://api.anthropic.com`）を、短命のAnthropicのアクセストークンに交換する。公式SDKは、`ANTHROPIC_FEDERATION_RULE_ID`、`ANTHROPIC_ORGANIZATION_ID` と、`ANTHROPIC_IDENTITY_TOKEN` または `ANTHROPIC_IDENTITY_TOKEN_FILE` が設定されていれば、これを自動で行う。`ANTHROPIC_API_KEY` が設定されていればそちらが優先される。

## 決定

- アダプター `anthropic` は、APIキーがなく、フェデレーション用の変数がそろっているときに、SDKの公開オプション `config`（`oidc_federation`）で認証する。どちらもなければ、両方の設定方法を示す `config` エラーにする。これまでと同じ種類のエラーなので、認証情報がないレビュアーは利用不可になり、フォールバックが働く。
- Actionは、ルールのIDがあり、APIキーも他のトークンもないときだけ、`core.getIDToken("https://api.anthropic.com")` でトークンを取り、マスクして、メモリ上の環境変数 `ANTHROPIC_IDENTITY_TOKEN` に入れる。ファイルには書かない。取得に失敗しても警告だけを出し、実行は失敗させない。
- Claude Consoleのフェデレーションルールは、environment `review-orchestrator` の `sub`（`repo:OWNER/REPO:environment:review-orchestrator`）だけを信頼する。environmentのデプロイできるブランチは既定のブランチに限る。
- 生成するワークフローは、ADR 0011と同じ2つのジョブに分ける。`id-token: write` とルールのID（変数）は、PRイベントと手動実行のジョブだけに渡し、レビューイベントのジョブには渡さない。`init --anthropic-auth oidc` で選ぶ（既定は `key`）。

## 検討した代替案

- **`subject_prefix` を `repo:OWNER/*` のように広くする**: フォークからのPRのワークフローにも一致する。
- **APIキーをSecretsに置き続ける**: 長期間有効な鍵がGitHubに残る。
- **トークンをファイルに書き、`ANTHROPIC_IDENTITY_TOKEN_FILE` を使う**: 平文のファイルが残る。メモリ上の環境変数で足りる。

## 結果

- レビューイベントでは、Claude APIを使うレビュアーが「利用不可」になり、ゲートがそれを報告する。保存した判断は再利用するので、トリアージはやり直さない。
- SDKの `config` は、トークンをファイルでしか指定できない。値で渡す `ANTHROPIC_IDENTITY_TOKEN` は、SDKが `process.env` から読むので、環境が `process.env` でない場所（Cloudflare Workers）では使えない。そこではファイルかAPIキーを使う。
- 古いAPIキーのSecretがワークフローに残っていると、フェデレーションより優先される。手順書に書いた。
- Actionの入力 `check-claude-auth` で、実際のワークフローファイルから認証を検証できる（OIDCトークンのclaimを記録し、課金されないトークン数の計算を呼ぶ）。Consoleのテスト手順はenvironmentなしで別のワークフローから動くので、このルールでは通らない。
- ルールの `subject_prefix` を誤ると、他のワークフローがClaudeを使えてしまう。environmentの `sub` を使う理由はADR 0011と同じである。
