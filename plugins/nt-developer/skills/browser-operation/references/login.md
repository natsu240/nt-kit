# ログイン

- Laravel のローカル環境なら、`browser` の設定のログインの値と `page` で `mcp__nt-developer__browser_login` を呼べ。Cookie の値を会話に出すな
- `browser.login.command` があれば、`command: true`・`user`・`url`・`page` で呼べ
- どちらでもなければ `form: true`・`url`・`page` で呼べ。`browser.login.form` が無ければユーザーに足してもらえ
