# claude-launcher

`~/.local/bin/claude` に起動スクリプトを置く。起動のたびに `claude update` を流してから、`~/.local/share/claude/versions` の実行できる一番新しい版を `~/.local/share/claude/stable/claude-code` に写して起動する。Orca は自分が起動する Claude に `DISABLE_AUTOUPDATER=1` を付けるため、これが無いとチャット UI では新しい版が入らない。

## 前提

- macOS
- Claude Code をネイティブ版で入れてある（`~/.local/share/claude/versions` がある）
- PATH で `~/.local/bin` が他の claude より前にある（otel の差し込みスクリプトはその後ろに並べてよい）

## 聞く値

無い。

## 伝えること

- 既にある `~/.local/bin/claude`（ネイティブ版のシンボリックリンクか手で置いた起動スクリプト）を置き換える
- 1分以内に確かめ済みなら更新を飛ばす。更新が10秒で終わらなければ手元の版で起動し、更新は裏で続けて次の起動で使う（10分で打ち切る）
- 更新の出力は `~/.local/share/claude/stable/update.log` に残る
- 起動スクリプトを置くと Claude Code は旧版を自動で消さなくなるので、mac-cache-cleanup も登録するよう勧めろ
- 解除すると `~/.local/bin/claude` が消える。`~/.local/share/claude/stable/claude-code install` でネイティブ版のリンクを戻すよう案内しろ
