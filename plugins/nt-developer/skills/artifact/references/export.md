# 図を SVG / PNG / PDF で書き出す

対象は claude.ai の Artifact だけにしろ。

- `WebFetch` で Artifact の URL を取ると、HTML が手元にキャッシュされる
- `mcp__nt-developer__artifact_export` を `action: list`・`html: <キャッシュの HTML のパス>` で呼ぶと、`figures` に見出し・キャプション・`index` が返る。`skipped` は無視してよい
- 図と形式（SVG / PNG / PDF。複数可）が依頼で決まっていなければ、`AskUserQuestion` で選ばせろ
- `action: extract`・`html`・`index`・`out`（.svg）で SVG を作れ。`unresolved_ids` が空でなければ、参照先が見つからなかったとそのまま報告しろ
- PNG・PDF は `action: png` / `pdf` に `svg` と `out` を渡せ
- PNG を Read で開き、元の Artifact と同じに出ているか確かめろ。PDF だけでも確認用に PNG を作れ。崩れていたら手で直さず、`hooks/artifact-export/svg.ts` の CSS の絞り込み・symbol の解決を疑え。枠の中が黒く潰れていたら `fill: none` の規則が落ちている
- 保存先が依頼に無ければ `AskUserQuestion` で聞け（既定は `$HOME/Downloads`）。決まってから移し、絶対パスを報告しろ
