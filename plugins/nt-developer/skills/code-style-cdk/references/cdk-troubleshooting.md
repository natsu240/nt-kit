# CDK のエラー対応表

出所: [aws/agent-toolkit-for-aws](https://github.com/aws/agent-toolkit-for-aws) の `aws-core` プラグイン同梱 `aws-cdk` skill（Apache-2.0）の抜粋訳。

| エラー | 原因 → 対処 |
|---|---|
| `DeployFailed` / `DeploymentError` | CDK が出すこのエラー自体は原因ではない。CloudFormation のイベントを見ろ: `aws cloudformation describe-stack-events --stack-name $STACK --query "StackEvents[?contains(ResourceStatus,'FAILED')]"` |
| `ConcurrentReadLock` / `ConcurrentWriteLock` | `rm -rf cdk.out` してやり直せ。CI で並列実行するなら `--output ./cdk.out.$BUILD_ID` で出力先を分けろ |
| `NoStacksMatched` | CDK が見るのは論理 ID（コンストラクタの第2引数）で CloudFormation 上の名前ではない。`cdk list` で ID を確認しろ |
| API Gateway のステージ競合 | `RestApi` に `deploy: false` を指定し、`Deployment` と `Stage` を自分で作れ |
