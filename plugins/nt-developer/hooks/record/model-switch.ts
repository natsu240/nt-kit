import type { EngineInterface } from 'claude-code'

const LAST_MODEL = { plugin: 'nt-developer', key: 'lastModel' } as const
const OTLP_LOGS_ENDPOINT = 'http://localhost:4318/v1/logs'

/** OTLP/JSON のログ1件。 */
export function modelSwitchLog(sessionId: string, from: string, to: string, nowMs: number): unknown {
  const attr = (key: string, value: string) => ({ key, value: { stringValue: value } })
  return {
    resourceLogs: [
      {
        resource: { attributes: [attr('service.name', 'claude-code')] },
        scopeLogs: [
          {
            scope: { name: 'nt-developer.log-model-switch' },
            logRecords: [
              {
                timeUnixNano: String(nowMs * 1_000_000),
                severityText: 'INFO',
                eventName: 'model_switch',
                body: { stringValue: 'model_switch' },
                attributes: [attr('session.id', sessionId), attr('from_model', from), attr('to_model', to)],
              },
            ],
          },
        ],
      },
    ],
  }
}

/**
 * メインのループのターンの始まりに、前のターンとモデルが違えばローカルの OTel Collector へ送る。
 *
 * Collector が無い環境でも動きを変えないよう、送れなくても何もしない。
 */
export async function recordModelSwitch($: EngineInterface): Promise<void> {
  const model = await $.session.model()
  const { value: last } = await $.state.get(LAST_MODEL)
  if (last === model) return
  await $.state.set(LAST_MODEL, model)
  if (last === undefined) return
  const body = JSON.stringify(modelSwitchLog(await $.session.id(), last, model, await $.clock.now()))
  await Promise.race([$.http.fetch(OTLP_LOGS_ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).catch(() => undefined), $.clock.sleep(2_000)])
}
