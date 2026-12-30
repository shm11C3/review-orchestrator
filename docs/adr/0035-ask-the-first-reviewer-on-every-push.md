# ADR 0035: `handoff` で、pushのたびに1人目のレビュアーへ頼めるようにする

- ステータス: 採用（使うかはリポジトリごとに決める）
- 日付: 2026-12-30
- 関連: [ADR 0014](0014-gate-blocks-on-serious-findings.md)、[ADR 0019](0019-coderabbit-requested-once-per-pull-request.md)、[ADR 0024](0024-handoff-between-two-reviewers.md)、[ADR 0029](0029-model-outage-waits-for-a-maintainer.md)

## 背景

`handoff` では、CodeRabbitがPRを一度レビューすると、後のpushはすべて2人目が見る。HardwareVisualizerのL4では、後のpushも毎回まずCodeRabbitに頼み、断られたときだけClaudeに回したい。

`review` にCodeRabbitだけを書くと、一度のレビューが後のheadの結果にも使われ（ADR 0019）、後のpushを誰も見ない。

HardwareVisualizerの12月13日から30日のPRで、次のことを確かめた。

- 一度レビューした後にラベルを付け直しても、レビューは来なかった。CodeRabbitのCheck runは `Review skipped: incremental reviews are disabled` だった。設定が `auto_incremental_review: false` だからである。本人が `@coderabbitai review` と書いたときは、後のpushもレビューした。
- CodeRabbitは、指摘が直ったときや `@coderabbitai approve` を受けたときにも、本文のない `APPROVED` を新しいheadに付ける。これはそのheadのレビューではない。指摘のないレビューも、同じ形の `APPROVED` になる。
- CodeRabbitのCheck runは、レビューしたheadでだけ `success` になり、そうでなければ `skipped` か `cancelled` だった。

## 決定

1. **`handoff` に、1人の `reviewers` と `fallback` を書けるようにする。** この形では、headごとに1人目へ頼む。2人を書く形の動きは変えない。両方は書けない。
2. **1人目の結果に数えるのは、いまのheadのレビューだけにする。** 本文のあるレビューか、CodeRabbitのCheck runの `success` を証拠にする。どちらもなければ、レビューはまだないとみなす。Check runは名前だけでなく、作ったAppでも見分ける。
3. **`fallback` は、1人目が使えない、失敗した、または `wait_minutes` 以内に返事がないときに動く。** そのレビューは、どのレベルでもゲートを満たす。`review` と `cascade` の `fallback` の規則は変えない。
4. **前のheadへの変更要求は、回答されるまでゲートを止める。** 1人目が断られてfallbackがレビューしたheadでも同じである。
5. **CodeRabbitが自分で始めたレビューがあれば、重ねて頼まない。**
6. **この形を使うポリシーでは、一度のレビューで足りるレベルのPRから、レビューの後にラベルを外す。** `auto_incremental_review: true` にすると、ラベルの付いたPRはpushのたびにレビューされ、2人目と重なるからである。

## 検討した代替案

- **コメントで頼む**: `github-actions[bot]` の `@coderabbitai review` には反応しなかった。人のトークンが要る。
- **L4だけ別のラベルにする**: `auto_incremental_review` はラベルごとに変えられない。

## 結果

- CodeRabbitの設定で `auto_incremental_review: true` が要る。`false` のままでは、後のpushは毎回 `wait_minutes` 待ってからfallbackに回る。
- CodeRabbitの利用枠を、pushのたびに使う。
- Check runの形はCodeRabbitの文書にない。変わったときは、指摘のないレビューを認識できず、待ち時間の後にfallbackが見る。通りすぎる側には倒れない。
- 設定を変えた実際のPRでは、まだ確かめていない。
