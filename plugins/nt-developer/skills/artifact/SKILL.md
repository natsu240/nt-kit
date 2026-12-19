---
name: artifact
description: Artifactでレポート・一覧・提案書・インフラ構成図・スライドのページを作る・直す・SVG/PNG/PDFで書き出す前に起動しろ。
user-invocable: true
---

HTML を書くな。型を選んで JSON を書け。キーは `${CLAUDE_SKILL_DIR}/references/types.md` にある。

- 短い行の一覧・採否を集める一覧 → `table`
- 上から読む提案書・報告書・比較 → `article`
- 箱と矢印 → `diagram`。先に `references/architecture.md` を読め
- 書き出し → `references/export.md` を読め
- どれでもない → Artifact の `quickstart` で標準の型を選び `type_url` で作れ

## 進め方

- JSON をスクラッチパッドに置き `mcp__nt-developer__artifact_preview` の `data` に渡せ。URL を見せ、返事が来るまで公開するな
- 直すときは JSON だけを Edit しろ。既存のページは `references/build.md` を読め
- 組み立てた `.html` を同じ `file_path` で公開しろ
- 頼まれていない列・注記・まとめを足すな。数値は実測し、変更前後を示せ
- 型の見た目が悪ければ mod の組み立ての不具合としてユーザーに報告しろ。JSON の記述をサブエージェントに任せるな
