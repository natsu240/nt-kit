# chat-compact

launchd（`com.claude.chat-compact`）・systemd（`claude-chat-compact.timer`）が10分おきに、Claude を使わずに、`BOT` の bot のチャットを `orca bot chats` と `orca agent list` で読み、次の全部に当たるチャットへ素の `/compact` を `orca agent send` で送って会話を圧縮させる。記録は `~/.claude/scripts/chat-compact-stdout.log` に残る。

- 題名が「<ジョブ> run <番号>」の自動化の回でなく、閉じていない
- 最後のやり取りから60分以上あき、24時間以内に動きがある（古いチャットは圧縮しない）
- `orca agent list` に開いたチャットとして出ていて、working でない
- 前回の圧縮の後に新しいやり取りがある。lastAsked が `/compact` のままなら送らない。送った時刻を `~/.claude/state/chat-compact/state.json` に残し、送ってから30分以内の動き（圧縮そのもの）も新しいやり取りとみなさない

## 前提

- Orca が起動している。起動していない回は何もしない
- `BOT` の bot がある

## 聞く値

| キー | 中身 |
|---|---|
| `BOT` | 対象の Orca の bot のフォルダ名（`~/.orca/bots/<フォルダ名>`） |

## 伝えること

- 登録すると10分以内に動き、条件に当たるチャットへその場で `/compact` を送る
- 圧縮は bot のエージェントが行うのでトークンを使い、終わるまで10〜15分かかる
- 送らずに対象だけ見るには `NT_CHAT_COMPACT_DRY_RUN=1 node ~/.claude/scripts/chat-compact.ts`
