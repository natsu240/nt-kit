# 図を SVG / PNG / PDF で書き出す

対象は claude.ai の Artifact に限定しろ。Artifact 以外の HTML から SVG を抜く用途には使うな。

## Artifact の HTML を手元に置く

`WebFetch` で対象の Artifact URL を取得しろ。フル HTML がローカルにキャッシュされる。

## 図を一覧させる

`mcp__nt-developer__artifact_export` を `action: list`・`html: <キャッシュHTMLのパス>` で呼べ。`figures` に見出し・キャプション・`index` が入る。`skipped`（アイコンスプライト等、対象外と判定した `<svg>`）は無視してよい。

- 図が1枚なら選ばせずそのまま進め
- 図が複数あれば、依頼で図が決まっていればそれを使え。決まっていなければ各図の見出し・キャプションを添えて `AskUserQuestion` でどれを書き出すか選ばせろ（1枚 or 複数選択）

## 出力形式を確認する

依頼に形式が書いてあればそれを使え。無ければ `AskUserQuestion` で「SVG単独ファイル / PNG / PDF」を複数選択で確認しろ。どれか1つに絞らせるな、複数選ばれたら全部書き出せ。

## 書き出す

ここで作るのは作業用のファイルだ。最終的な置き場所は「渡す」で確認して決めるので、この時点で `$HOME/Downloads` 等の本番の置き場所を勝手に決めるな。

選ばれた図ごとに:

`artifact_export` を `action: extract`・`html`・`index`（list の index）・`out`（出力先.svg）で呼べ。XML として読めるかはツールが確かめる（読めなければ理由を返す）。`unresolved_ids` が空でなければ、参照先が見つからなかった旨をそのまま報告しろ、黒塗りで誤魔化すな。

PNG が必要なら `action: png`、PDF が必要なら `action: pdf` で、`svg`（出力先.svg）と `out` を渡して続けて呼べ（PDF のページサイズは図の寸法に合わせて作られる）。

生成した PNG を `Read` で自分の目で見て、文字・アイコン・枠線が元の Artifact と同じに出ているか確認しろ。PDF だけを頼まれた場合も、確認用に PNG を作って目で見ろ（PDF は `Read` で見られない）。崩れていたら手元での応急編集で済ませず、ツールの抽出の処理（`hooks/artifact-export/svg.ts` の CSS の絞り込み・symbol の解決）を疑え。

枠の中が真っ黒に潰れていたら CSS の絞り込みが規則を捨てている。SVG は `fill` 未指定の図形を黒で塗るため、`fill: none` の規則が落ちると枠が塗り潰されて中身が見えなくなる。

## 渡す

依頼に保存先が書いてあればそれを使え。無ければ `AskUserQuestion` で確認しろ（既定は `$HOME/Downloads`）。置き場所は依頼者が決めるので、決まっていないのに置いたり `SendUserFile` だけで済ませたりするな。

保存先が決まったら「書き出す」で作ったファイルをそこへ移し、絶対パスを報告しろ。`SendUserFile` はそのうえで追加で渡したいときだけ使え。
