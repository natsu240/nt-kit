# CLAUDE.md

README は人間向けの地図（インストール手順）だ。作業のために読む必要はない。

## 運用

- `plugins/` を触る変更も README.md / CLAUDE.md だけの更新も PR にしてマージしろ。README.md / CLAUDE.md だけなら version も tag も上げるな
- `plugin.json` の version を上げる桁は変更の種類で決めろ。判断できないときは低い桁（patch）に倒せ。
  - **patch**（`x.y.Z`）: 既存の skill / hook / agent の挙動が変わらない変更。文言・誤字・規約の追記、テストの追加、リファクタ
  - **minor**（`x.Y.0`）: skill / hook / agent / workflow の新規追加、既存 skill への引数・分岐の追加、hook の検知範囲の拡大
  - **major**（`X.0.0`）: skill / hook / agent / output style の削除・改名、起動方法や引数の互換を壊す変更、プラグイン間の依存関係の変更
  - 1つの PR で複数の種類が混ざるときは、最も高い桁を1回だけ上げろ。桁を2つ同時に動かすな
- 実装計画は GitHub Issue の description で管理する。
- skill・hook・agent の指示文は命令形（「〜しろ」「〜するな」）で書け。「必ず」「絶対」・太字・「止まるな」「最後まで」「徹底」を付けるのは、取り消せない操作・外部への送信・削除の規則／hook か `scripts/validate-skills.sh` でも止めている規則／守られなかったから強めた規則（gripe で文句が出た・git blame で辿った PR が違反を理由に強めた）だけにしろ。

## macOS と Linux / WSL の両方で動くように書け

- BSD と GNU で書き方が違うコマンド（`stat`・`date`・`sed -i`・`find -E`・`shasum`）は、両方で通る書き方にするか OS で分岐しろ
- 定期実行のジョブは launchd の plist と systemd のユーザー単位の unit を両方置け。片方の OS でしか意味の無いジョブは job.sh の `ONLY_OS` で絞れ
- 秘密の値は macOS では Keychain、Linux では `~/.claude/secrets/<サービス名>`（権限 600）から読め
- テストは Linux で通せ。macOS にしか無いもの（`/usr/libexec/PlistBuddy`・アプリのパス決め打ち）に頼るな

## 一気通貫で進めろ

着手を承認されたら、ブランチ作成 → 実装 → コミット → PR → マージまで確認を取らずに進めろ。計画・実装・レビューは1セッションで通せ（`/gripe` は無人の Claude が最後まで進むため、途中で次のセッションへ渡すと誰も続きをやらない）。

止まって確認を取るのは、ユーザーが範囲を明示したとき・破壊的変更を含むとき・hook や conflict で止まったとき・作業を複数の Issue / PR に分けようとするときだけだ。

独立した Issue は並行して進めろ。先にマージされたぶんで競合しても rebase するな。後からマージする側が競合を直してマージコミットで解決しろ。

サブ Issue に切る判断はユーザーの承諾を得ろ（承諾なしに分けると PR が複数立ち、そのぶんレビューが増える）。1つのサブ Issue は1セッションで扱い、次のサブ Issue へは進むな（詳細は `/nt-developer:plan` の `references/issue-route.md`「Relationships / Sub-issues」節）。
