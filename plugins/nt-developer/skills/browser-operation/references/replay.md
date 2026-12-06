# 同じ操作をやり直すとき

- 変更前後の撮り比べのように同じ操作をまたやるなら、`browser_close` / `headless_chrome_stop` に `record`（スクラッチパッドの JSON）を渡せ
- やり直すときは `mcp__nt-developer__browser_replay` に `record` と `dir` を渡せ。Orca で描けないサイズなら `chrome: true` を付けろ
- 記録に残るのは `@e<番号>` で指した操作だけだ。`orca exec` を挟むと書き出せない
- 止まったら、返った番号の操作から手で続けろ
