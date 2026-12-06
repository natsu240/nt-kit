# 型ごとの JSON

`?` の付いたキーは省ける。文章の値では `` `コード` ``・`**強調**`・`[文字](URL)` だけが効き、それ以外の HTML は文字として出る。

## 共通

- `type`: `table` / `article` / `diagram`
- `title`、`meta?`（冒頭の小さな1行。時点・資料の状態）、`lead?`（結論を1〜2文）、`sources?`（出典の文字列の配列）
- `stats?`: 数字の帯。2〜4件の `{ value, unit?, label, hot? }`。注意を向けたい数字だけ `hot: true`

## 表（table）

- `columns`: `{ key, label, kind?, width?, sub?, detail?, emptyLabel? }` の配列
  - `kind`: `text`（既定。太字。`sub` に指定したキーの値を下に小さく出す）／`number`／`ratio`（0〜100 の棒。`detail` のキーの値を下に小さく出す）／`tags`（文字列の配列。空なら `emptyLabel` を赤で出す）／`note`
  - `width`: 列幅の初期値（px）
- `rows`: 1件が1行のオブジェクト。`columns` の `key` のほか `group?`（同じ値の行を見出しでまとめる）
- `filters?`: 絞り込みのボタン。`{ label, key, value }`（値が一致・配列なら含む行）か `{ label, key, empty: true }`（空の行）
- `vote?`: `{ label? }`。各行に採用 / 却下のボタンを付ける。このとき各行に一意の `id` が要る。押された結果は `votes` としてページに保存される

## 読み物（article）

- `conclusions?`: 結論カード。3件までの `{ title, body? }`。見出しは短い言い切り
- `note?`: 結論カードに入らない補足を1文
- `sections`: 上から順に並ぶ節。全部に `kind`・`title`・`intro?`（節の要約を1文）・`kicker?`（見出しの上の小さな英字ラベル）を書く。目次は mod が作る
  - `text`: `items` は段落の配列。段落は文字列か、小見出しを付ける `{ title, body }`
  - `issues`: `items` は `{ title, body }`。問題と根拠
  - `bars`: `items` は `{ label, value, hot? }`。`unit` 必須、`chartTitle?`・`foot?`（集計の対象・時点）・`findings?`（わかったことの文字列の配列）
  - `routes`: `items` は `{ from, fromNote?, to, toNote? }`。左の対象を右の行き先へ振り分ける
  - `proposals`: `items` は `{ title, points }`。`points` はやることの文字列の配列
  - `compare`: `columns` は比べる2つの名前、`items` は `{ topic, a, b, same }`
  - `open`: `items` は決まっていないことの文字列の配列

## 構成図（diagram）

- `sections?`: 既定では図より上に並ぶ文章の節。形は読み物の `sections` と同じで、`bars` だけは使えない。`fold?` は図と同じ
- `sectionsBelow?`: `true` で `sections` を図のすぐ後（`cards` より上）に並べる。図を一番上に見せたいときに使え
- `figures`: 図の配列。各図は `{ title, note?, caption?, fold?, width?, height?, direction?, layers?, zones?, nodes, edges?, labels?, lines? }`。座標は左上が原点だ
  - `caption`: 図の下の説明。`\n` で改行する
  - `width`・`height`: 省くと mod が中身の外周に余白を足して決める。両方書くか両方省け。書くなら中身をその中に収めろ。`layers` を使う図では書くな
  - `layers`: 役割の層 `{ id?, label, nodes }`。`nodes` は層に入れる箱の id を並べた順に書く。層に入れた箱に `x`・`y` を書くな。`id` を付けると `edges` の端と囲みの `nodes` に指定できる
  - `direction`: 層の向き。`down`（既定。層を上から下へ積み、層の中の箱を左から右へ）／`right`（層を左から右へ並べ、層の中の箱を上から下へ）
  - `fold: true`: 見出しを押すと開く閉じたトグルにする。普段は見せなくてよい補足（前の仕組み等）に使え
  - `zones`: 囲み `{ id?, kind, x, y, w, h, label? }` か `{ id?, kind, nodes, label? }`。`nodes` に箱・層・囲みの id を書くなら `x`・`y`・`w`・`h` は書くな。中身に書いていない箱に枠がかかると組み立てないので、その箱は枠の外へ離せ。層に入れた箱は書けないので、層ごと囲め。囲む層は続けて並べろ。`id` を付けると `edges` の端に指定できる（`nodes` の id と重ねるな。囲みの中にある箱・囲みとは結べない）。先に書いたものが下に描かれるので、外側から順に書け
    - AWS のグループ（公式のグループアイコンと枠の色が付く）: `account` / `cloud` / `region` / `vpc` / `public` / `private`
    - `az`（太い破線）、`other`（AWS の外の囲み。破線）、`group`（並行して動くもののまとまり。薄い破線）、`cluster`、`panel` / `panel-accent`（案を並べて比べる白い台紙。`label` は台紙の上に出る）
  - `nodes`: 箱 `{ id, x, y, label, sub?, w?, h?, tone?, icon?, iconSize? }`。`w`・`h` の既定は 160×56。層に入れた箱は `x`・`y` を省く
    - `tone`: `plain`（既定）/ `accent`（今回作る・おすすめ）/ `warn` / `danger` / `soft`（人・外部）/ `ghost`（無い・いない）
    - `icon`: AWS 公式アイコンのファイル名から `Arch_`・`Res_` と大きさを除いた名前（`<サービス名をハイフンでつないだもの>`）。付けると箱の代わりにアイコン（既定 56px）を描き、名前をその下に出す。下から出入りする矢印は mod が名前の下端から出入りさせる。見つからなければ近い名前が返る
    - AWS 以外は `<配布元>/<配布物の SVG のファイル名から .svg を除いた名前>` で書け。配布元は見つからないときの返答に出る
  - `edges`: 矢印 `{ from, to, label?, tone?, dashed?, via?, fromSide?, toSide? }`。`from`・`to` は箱・囲み・層の `id`
    - 他の箱を跨ぐときは `via` に曲がり角の `[x, y]` を順に書け（`via` を書いた矢印は束ねない）
    - `fromSide`・`toSide`: 出る辺・入る辺を `top` / `bottom` / `left` / `right` で指定する。`via` と一緒に書くな
    - `tone`: `accent`（既定）/ `plain` / `ext`（AWS の外への破線）/ `warn` / `danger`
  - `labels`: 枠に属さない文字 `{ x, y, text, tone?, size?, anchor? }`。行の見出し・✓ ✗ の印に使え
  - `lines`: 区切りの破線 `{ x1, y1, x2, y2 }`
- `cards?`: `{ title?, items, legend? }`。`items` は `{ mark, title, body? }` で、`mark` は `ok`（✓）/ `warn`（!）/ `todo`（?）/ `ng`（✗）。`legend` で印ごとの凡例の文言を変えられる
- `table?`: 図の下の表 `{ caption?, columns, rows }`。`rows` は文字列の配列の配列。図に無い情報（正確なポート・コスト等）だけを載せろ
- `facts?`: 気をつける点 `{ title, body }` の配列
- `footer?`: ページ末尾の文字列の配列
