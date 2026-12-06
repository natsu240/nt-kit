---
name: code-style-cicd
description: GitHub Actions 等の CI/CD ワークフローを書く・編集する前に起動しろ。
---

- 必須チェックの workflow を `on.pull_request.paths` で絞るな。走らない PR がマージできなくなる。ジョブの中で差分を見て絞れ
- 衝突しうる本番デプロイの workflow 同士は `concurrency: { group: <共通名>, cancel-in-progress: false }` で直列化しろ
