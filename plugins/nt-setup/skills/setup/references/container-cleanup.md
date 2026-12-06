# container-cleanup

1日ごと（登録直後にも1回）に次の3つだけを消す。名前付きボリューム・タグ付きイメージ・止まっているコンテナは消さない。

- Podman のビルドが残した作業用コンテナ（`podman ps -a --external` で状態が `storage`）のうち、作られてから24時間以上たったもの
- 名前が64桁の16進で、どのコンテナにも付いていないボリューム
- タグが無く、作られてから24時間以上たち、どのコンテナにも使われていないイメージ

`docker volume prune` / `docker system prune` に置き換えるな（Podman では使われていない名前付きボリュームまで消える）。

## 前提

- `docker info` が通る（Podman なら互換の `docker` クライアントで `podman machine` につながっている）

## 聞く値

無い。

## 伝えること

- 結果は `~/.claude/scripts/nt-container-cleanup.log` に残る
