---
name: code-style
description: 言語・領域を問わず何か実装する前に起動しろ。
---

判断軸は `${CLAUDE_SKILL_DIR}/../../references/quality-axes.md` だ。書き方はリポジトリの rules skill を正にし、プロジェクトのルール（CLAUDE.md・rules skill 等）と食い違ったら下の規則よりプロジェクト側に従え。

- laravel-boost の MCP があれば、ルート・スキーマ・リレーションの確認に先に使え。`composer.json` に `laravel/boost` があれば、`.claude/skills/` の skill を PHP の実装前に起動しろ
- 統合する前に、各実装の中身と呼び出し元が生きているか確かめ、生きている方に合わせろ
- ブロックが閉じた後・2文以上続いた後の return の前・処理のまとまりの間に空行を入れろ。代入や呼び出しだけの並びは詰めてよい。詰めた既存コードに合わせるな
- 自前で書く前に、`vendor/`・`node_modules/` の定数・専用メソッドと、言語標準・フレームワークの機能を確かめろ。新規パッケージの追加はユーザーに聞け
