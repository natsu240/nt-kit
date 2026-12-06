---
paths:
  - "plugins/*/skills/**"
  - ".claude/skills/**"
---

# skill を書くときの注意

- SKILL.md を膨らませるな。判断の規則だけを書き、コマンドの組み立て・値の取得のような決まった処理はスクリプト・hook・mod へ移せ
- `claude -p` から無人実行される skill の完了・エラー報告は stdout に出せ。`claude -p` は会話の出力しか持たず stderr へ出した内容はどこにも残らないので、無言で失敗したのと同じになる
- nt-developer の skill の frontmatter に `effort` を書くな。skill の effort はそのターンの終わりまでユーザーが選んだ effort を上書きし、同じターンで続けて起動する skill の作業まで下げる。agent の `effort` はサブエージェントの中だけに効くので書いてよい
