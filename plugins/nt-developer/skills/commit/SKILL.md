---
name: commit
description: git commitをする前に起動しろ。
---

聞かずにコミットしろ。

- 未 push のコミットの目的に収まる直しは `mcp__nt-developer__commit_fixup` で畳め
- `mcp__nt-developer__base_sync` で base を取り込め。判断が要る衝突だけ箇所を示して止まれ
- 計画か依頼と合わない hunk は除いて作業ツリーに残せ。計画は `mcp__nt-developer__plan_update` で差分に合わせろ
- 独立した項目で変更が重ならないときだけ分けろ。違反を直すリファクタは別にしろ
- パスを明示してステージし、`git diff --cached` で漏れを確かめろ
- `type(scope): 日本語の説明` で書け。第1行で言い切れなければ理由を数行足せ
- hash・第1行・ファイル数・除いた hunk を報告し、`/pr` を起動しろ。「コミットだけ」なら起動するな
