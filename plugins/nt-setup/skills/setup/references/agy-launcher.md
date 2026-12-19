# agy-launcher

本物の Google Antigravity CLI（`agy`）を `~/.local/share/agy/agy` へ移し、`~/.local/bin/agy` を起動スクリプト `~/.local/share/agy/agy-launcher.sh` へのリンクにする。起動のたびに `agy update` を流してから本物を起動する。Orca のチャットが起動する `agy acp` は自分では更新しないため、これが無いとチャット UI では新しい版が入らない。モデルを呼ばないのでトークンは使わない。

## 前提

- macOS
- agy を install スクリプトで `~/.local/bin/agy` に入れてある
- PATH で `~/.local/bin` が他の agy より前にある

## 聞く値

無い。

## 伝えること

- 登録した瞬間に `~/.local/bin/agy` の本物を `~/.local/share/agy/agy` へ移す
- 1分以内に確かめ済みなら更新を飛ばす。更新が10秒で終わらなければ手元の版で起動し、更新は裏で続けて次の起動で使う（10分で打ち切る）
- 更新の出力は `~/.local/share/agy/update.log` に残る。更新で残る旧版（`agy.<数字>.old`）は更新の後に消す
- install スクリプトで入れ直して `~/.local/bin/agy` が本物に戻っても、次の sync で移し直す
- 起動中の `agy acp` には反映されない。Orca のチャットを開き直すと新しい版で起動する
- 解除すると本物を `~/.local/bin/agy` に戻す
