# 手元の画像・動画を GitHub へ載せる

ローカルのパスを本文に貼るな。`gh`（v2.99.0 以上）の `--attach '<パス>#<代替テキスト>'` で上げろ。「アップロードする手段が無い」と結論するな。

- 本文の `![<代替テキスト>](<パス>)` が URL に置き換わり、参照されない添付は末尾に付く。複数はフラグを繰り返せ（1コマンド50ファイルまで）
- 動画は H.264 の .mp4・100MB 以下にし、`#<代替テキスト>` を付けず、上下を空行で挟んだ単独の段落に置け。何を録ったかは直前の段落に書け
- 一部が失敗しても本文は作られる。失敗した分だけ付け直せ
- `--attach` は `gh issue create`・`gh issue edit <番号> -F <本文ファイル>`・`gh pr create`・`gh pr edit`・`gh issue comment`・`gh pr comment` にあり、`gh pr review` には無い
- GitHub に既にある画像（`https://github.com/user-attachments/...`）は上げ直さず、その URL を使え
