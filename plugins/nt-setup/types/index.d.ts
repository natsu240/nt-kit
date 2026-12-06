/** prompted は人が入力したか、notices はセッションの開始時の sync が Claude に頼むことで、人が次に打った入力に添えて消す。 */
export type Inbox = { prompted: boolean; notices: string[] }

declare module 'claude-code' {
  interface PluginState {
    'nt-setup': {
      inbox: Inbox
    }
  }
}
