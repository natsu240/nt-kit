# ログイン

- Laravel のローカル環境なら、`browser` の設定のログインの値と `page` で `mcp__nt-developer__browser_login` を呼べ。Cookie の値を会話に出すな
- `browser.login.command` があれば、`command: true`・`user`・`url`・`page` で呼べ
- どちらでもなければ `form: true`・`url`・`page` で呼べ。`browser.login.form` が無ければユーザーに聞いて書き込め
- Google などの SSO で `form` では通らないなら、`open -g -a "Google Chrome" <URL>` でユーザーの Chrome に開き、`orca computer` でアカウントを選んで操作しろ。画像は `orca computer get-app-state --app com.google.Chrome --json` の `result.screenshot.path` にある。パスワード・2 段階認証だけはユーザーに頼め
