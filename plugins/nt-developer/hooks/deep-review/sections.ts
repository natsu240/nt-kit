/** 条件が当てはまる回だけ依頼文に足す指示。レビュアーと検証役は同じ依頼文を読む。 */

export const INCREMENTAL_SECTION = '## 再レビュー\n\n前回レビューしたコミットからの差分だ。前回の指摘が直ったかと、修正が PR の目的を壊していないかだけを見ろ。筋の通った反論があった指摘は `withdrawn` を true にしろ。'

export const OPEN_PRS_RULE = 'レビュアーは、両方マージすると壊れるもの・同じことをしているもの・未マージの変更を前提にしたものを探せ。同じ行を書き換えるだけの競合は出すな。目的がぶつかるなら `depends_on_intent` を true にしろ。検証役は両方の目的で分け、片方の目的で直し方が決まれば `adopt`、ぶつかる・読み取れないときだけ `ask` にして `"category": "design"` を足し、両方の目的を `reason` に書け。'

export const INTERNAL_SEARCH_RULE = '資料で決まった方針と差分が食い違えば指摘し、検証役はその方針で判断しろ。足りなければ `mcp__nt-developer__doc_search` で探せ。'

export const LEGACY_RULE = '抽出条件・並び順・NULL と空文字・境界値が移行元と一致するか、移行元のコードで確かめろ。'

export const RULES_FINDINGS_SECTION = '## ルール照合の指摘\n\n`engines` に `rules` を含む指摘の `impact` はルールの原文だ。困り方で `reject` にせず、行が差分に無い・ルールが依頼文に無い・行が対象外という誤りだけを確かめろ。approve を止めるかは違反の中身で決めろ。「この PR では直さなくてよい。チケットにするかを決める」で始まる指摘は、同じチケットがあれば `reject`、無ければ `ask` にし、`reason` に同じ文を書け。'

export const URGENCY_SECTION = '## 急ぎか\n\nPR が急ぎかを `quality-axes.md` で決めて `urgency` に書け。根拠の無い急ぎは false にし、作者への確認を `new_findings` に足せ。'
