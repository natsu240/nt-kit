# Orca が指定のサイズで描けないとき

headless の Chrome で撮り直せ。操作・確認は Orca のまま続けろ。

- `mcp__nt-developer__headless_chrome_start` で起動し、出たフォルダを `mcp__nt-developer__headless_chrome` の `folder` に渡せ
- ログインは `browser_login` に `chrome` を渡してやり直し、撮るまでの操作は `goto` / `click` / `wait` / `eval` でやり直せ
- `screenshot` で撮り、Read で崩れを確かめろ。終わったら失敗しても `mcp__nt-developer__headless_chrome_stop` で止めろ
