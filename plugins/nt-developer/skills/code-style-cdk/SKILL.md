---
name: code-style-cdk
description: AWS CDKのコードを書く・編集する前に起動しろ。
---

- `cdk synth` / デプロイが落ちたら `${CLAUDE_SKILL_DIR}/references/cdk-troubleshooting.md` でエラー名から原因を引け
- Construct の ID を変える・移すとリソースが作り直され中身が消える。デプロイ前に必ず `cdk diff` で置換（replace）が無いか確かめろ
- 中身のあるバケットを消せるようにするなら `removalPolicy: DESTROY` と `autoDeleteObjects: true` を両方指定しろ
- スタック間参照は2回のデプロイで消せ。1回目で import を消して export 側に `this.exportValue()` を足し、2回目でそれを消せ
- `aws-iac-mcp-server` があれば、synth したテンプレートを `validate_cloudformation_template` と `check_cloudformation_template_compliance` で検証しろ
