# 動画

- 画面の切り替わり・アニメーション・操作の流れを見せたいときだけ、`mcp__nt-developer__browser_record` を `start`（`path` にスクラッチパッドの .mp4）で録り、`stop` で止めろ
- 録れるのは `browser_open` のタブだけだ。100MB を超えたと返ったら、操作を短くして録り直せ
- 合否は `ffmpeg -v error -ss <秒> -i <動画> -frames:v 1 <画像>.png` で要所のコマを抜き、Read で確かめろ
