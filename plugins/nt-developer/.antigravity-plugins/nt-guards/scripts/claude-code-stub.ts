// nt-developer の hooks が実行時に読む 'claude-code' の名前の代わり。Antigravity では Claude Code のエンジンが無いので、呼ばれたら失敗させる。
export function update() {
  throw new Error('claude-code の update は Antigravity では使えない')
}
