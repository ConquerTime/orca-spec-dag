import type { PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca'
import type { OrcaWorkerApi, PanelCaller, PanelRequestContext } from 'orca/worker'
import { PANEL_RESPONSE_BUDGET_BYTES } from './protocol.ts'
import type { ResponsePart } from './panelResponse.ts'

// JSON 已转义控制字符。再编码一层时每个 UTF-16 单元至多占 3 字节，预留信封空间。
const PART_LENGTH = Math.floor((PANEL_RESPONSE_BUDGET_BYTES - 1024) / 3)

type Transfer = {
  panel: PanelCaller
  json: string
  offset: number
  timer: ReturnType<typeof setTimeout>
}

export function createPanelTransport(orca: OrcaWorkerApi) {
  const transfers = new Map<string, Transfer>()
  const prefix = Date.now().toString(36) + Math.random().toString(36).slice(2)
  let serial = 0

  function drop(id: string) {
    const transfer = transfers.get(id)
    if (transfer) clearTimeout(transfer.timer)
    transfers.delete(id)
  }

  function clear(panelId?: string | null) {
    for (const [id, transfer] of transfers) {
      if (!panelId || transfer.panel.id === panelId) drop(id)
    }
  }

  function next({ responseId, offset }: Pick<ResponsePart, 'responseId' | 'offset'>, ctx: PanelRequestContext): ResponsePart {
    const transfer = transfers.get(responseId)
    if (
      !transfer || transfer.offset !== offset || !ctx.panel?.id ||
      transfer.panel.id !== ctx.panel.id || transfer.panel.surface !== ctx.panel.surface ||
      transfer.panel.contributionId !== ctx.panel.contributionId
    ) {
      throw new Error('分段响应已失效或不属于当前面板，请刷新重试。')
    }
    const { json } = transfer
    let end = Math.min(offset + PART_LENGTH, json.length)
    // 不在 emoji 等字符的代理对中间断开。
    const last = json.charCodeAt(end - 1)
    if (last >= 0xd800 && last <= 0xdbff) end--
    const more = end < json.length
    transfer.offset = end
    if (!more) drop(responseId)
    return { responseId, offset, text: json.slice(offset, end), more }
  }

  function handle<K extends keyof PluginRequests>(
    name: K,
    load: (input: PluginRequestInput<K>, ctx: PanelRequestContext) => Promise<PluginRequestOutput<K>>
  ) {
    return orca.panels.handle(name, async (input, ctx) => {
      const value = await load(input, ctx)
      const json = JSON.stringify(value)
      if (Buffer.byteLength(json, 'utf8') <= PANEL_RESPONSE_BUDGET_BYTES) return value
      if (!ctx.panel?.id || ctx.signal?.aborted) throw new Error('面板已关闭，请重新打开。')
      // 同时打开的多个视图独立读取各自冻结的响应，超时或关闭即释放。
      if (transfers.size >= 8) throw new Error('正在读取多个大型响应，请稍后刷新。')
      const responseId = prefix + '-' + (++serial)
      const timer = setTimeout(() => drop(responseId), 30_000)
      transfers.set(responseId, { panel: ctx.panel, json, offset: 0, timer })
      // PluginRequests 描述面板解包后的业务结果，分段信封只在传输层可见。
      return next({ responseId, offset: 0 }, ctx) as PluginRequestOutput<K>
    })
  }

  return { handle, next, clear }
}
