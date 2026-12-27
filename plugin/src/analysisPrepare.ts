// Build redacted first-use summary for an analysis request from a frozen snapshot.
// Used by Worker `analysis.prepare`; only reads the safe numeric snapshot payload.

import {
  type SnapshotMeta,
  type SnapshotSelectionReport,
  type SnapshotSummaryData,
  type SnapshotTaskItem
} from './protocol.ts'
import { sanitizeText } from './localOrchestration.ts'

function fmtDuration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '未知'
  const total = Math.max(0, Math.round(sec))
  if (total < 60) return `${total} 秒`
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest > 0 ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`
}

function fmtTokens(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '未知'
  return Math.round(n).toLocaleString('en-US')
}

export function buildAnalysisSummaryText(input: {
  meta: SnapshotMeta
  summary: SnapshotSummaryData
  tasks: SnapshotTaskItem[]
  selection?: SnapshotSelectionReport | null
}): string {
  const { meta, summary, tasks, selection } = input
  const lines: string[] = []
  lines.push(`【分析范围】${sanitizeText(meta.scope.label, 160)}（${meta.scope.kind}）`)
  const a = summary.itemAttribution
  if (a) lines.push(`【派发归属】原生 ${a.origin}，事项链接 ${a.link}，继承 ${a.inherited}，推断 ${a.run}。排除其他事项 ${a.other}，待核实 ${a.pending}。`)
  if (summary.coordinator?.gaps.some(g => g.reason === 'mixed_items')) {
    lines.push('混合 Run 的协调者用量无法分摊，仅列可确认部分。')
  }
  const included = Array.isArray(meta.scope.included) ? meta.scope.included : []
  if (meta.scope.kind === 'project' || included.length > 0) {
    const reqs = included.filter((o) => o.kind === 'requirement')
    const runs = included.filter((o) => o.kind === 'run')
    const fmtList = (list: typeof included, empty: string): string => {
      if (list.length === 0) return empty
      const shown = list.slice(0, 8).map((o) => `${sanitizeText(o.label, 60)}（${sanitizeText(o.id, 80)}）`)
      return `${shown.join('、')}${list.length > shown.length ? ` 等 ${list.length} 个` : ''}`
    }
    lines.push(
      `【纳入对象】需求 ${reqs.length} 个：${fmtList(reqs, '无')}；Run ${runs.length} 个：${fmtList(runs, '无')}；任务 ${tasks.length} 个；派发 ${meta.scope.dispatchIds.length} 个`
    )
  }
  lines.push(
    `【固定版本】快照 ${meta.snapshotId} rev ${meta.versions.revision} · 规则 ${meta.versions.rulesVersion} · 数据版本 ${meta.versions.dataVersion.slice(0, 12)}`
  )
  lines.push(`【截止时刻】${meta.asOfIso} · 时区 ${meta.tz}`)
  const d = summary.durations.durations
  lines.push(
    `【历时】交付 ${fmtDuration(d.delivery.durationSec)} · 处理 ${fmtDuration(d.processing.durationSec)} · 编排 ${fmtDuration(d.orchestration.durationSec)} · 执行 ${fmtDuration(d.execution.durationSec)}`
  )
  lines.push(
    `【并行】活跃执行 ${fmtDuration(summary.execution.activeSec)} · 累计派发 ${fmtDuration(summary.execution.dispatchSumSec)} · 平均并行度 ${summary.execution.avgParallelism ?? '—'} · 峰值 ${summary.execution.dispatchPeak}`
  )
  lines.push(
    `【用量】Worker ${fmtTokens(summary.tokens.workerTotal)} Token · ${summary.coordinator?.status === 'unknown' ? '协调者用量未知' : `协调者估算 ${fmtTokens(summary.tokens.coordinatorTotal)} Token`} · 合计 ${fmtTokens(summary.tokens.combinedTotal)} Token（不含缓存读取 ${fmtTokens(summary.tokens.nonCache)}，命中率 ${summary.tokens.cacheHitRate}%）`
  )
  lines.push(
    `【返工】Token ${fmtTokens(summary.tokens.reworkTokens)}（${summary.tokens.reworkTokensPct === null ? '—' : `${summary.tokens.reworkTokensPct}%`}）· 耗时 ${fmtDuration(summary.execution.reworkSec)}（${summary.execution.reworkPct === null ? '—' : `${summary.execution.reworkPct}%`}）`
  )
  if (selection) {
    const w = selection.window
    const u = selection.usage
    const cutoff = w.asOfIso || new Date(w.asOf * 1000).toISOString()
    lines.push(
      `【时间选区】[${w.start}, ${w.end}) 左闭右开 · 截止 ${cutoff}${w.clippedByAsOf ? '（已按截止截断）' : ''} · Worker ${fmtTokens(u.total)} Token（新增输入 ${fmtTokens(u.input)} · 输出 ${fmtTokens(u.output)} · 缓存读 ${fmtTokens(u.cacheRead)} · 缓存写 ${fmtTokens(u.cacheWrite)} · 命中率 ${u.cacheHitRate}% · ${u.turns} 轮）· 累计起点 ${fmtTokens(selection.cumulativeStart.total)} → 窗口后累计 ${fmtTokens(selection.cumulativeEnd.total)}`
    )
    const p = selection.pricing
    const priceDate = p.effectiveFrom ? `生效日期 ${p.effectiveFrom}` : `核验日期 ${p.verifiedAt}`
    const subtotalText =
      p.pricedTurns > 0
        ? `${p.currency} 已定价小计 ${p.pricedSubtotal}（已定价模型：${p.pricedModels.length > 0 ? p.pricedModels.join('、') : '无'}${p.partialModels.length > 0 ? `；部分覆盖：${p.partialModels.join('、')}` : ''}）`
        : `${p.currency} 已定价小计：无可计价轮次（未覆盖 ${fmtTokens(p.uncoveredTokens)} Token / ${p.uncoveredTurns} 轮，不按免费处理）`
    lines.push(
      `【选区价格】${p.source}（${p.catalogVersion}，${priceDate}${p.referenceEstimate ? '，参考估算' : ''}）· 范围与依据：${p.basis} · ${subtotalText} · 未定价 ${p.unpricedModels.length > 0 ? p.unpricedModels.join('、') : '无'}（未覆盖 ${fmtTokens(p.uncoveredTokens)} Token / ${p.uncoveredTurns} 轮）`
    )
    if (selection.background.usage.length > 0) {
      lines.push(
        `【窗外背景】${selection.background.usage.length} 条用量单列，不计入选区用量；近邻：${selection.background.usage
          .slice(0, 3)
          .map((b) => `${b.position === 'before' ? '窗口前' : '窗口后'} ${b.turnId} ${fmtTokens(b.total)}`)
          .join('；')}`
      )
    }
    lines.push('【峰值归因边界】时间相邻的工具返回仅作线索，不直接认定为新增输入的原因。')
  }
  const reworkTasks = tasks.filter((t) => t.isRework || t.workload === 'rework')
  lines.push(
    `【任务】共 ${tasks.length} 个${reworkTasks.length > 0 ? `，其中返工/修复 ${reworkTasks.length} 个：${reworkTasks.slice(0, 5).map((t) => sanitizeText(t.label, 40)).join('、')}` : ''}`
  )
  const missing = summary.missingReasons
  if (missing.length > 0) {
    const shown = missing.slice(0, 6).map((m) => sanitizeText(m.message, 100))
    lines.push(`【数据缺口 ${missing.length}】${shown.join('；')}${missing.length > shown.length ? '…' : ''}`)
  } else {
    lines.push('【数据缺口】无')
  }
  lines.push('【边界】分析对话独立计费，不进入原任务、沟通列表或项目基准；原始日志与密钥不进入提示或索引。')
  return lines.join('\n')
}

export function buildDefaultAnalysisPrompt(
  questionType: string,
  question: string | null,
  scopeLabel: string | null
): string {
  const scope = scopeLabel ? `范围：${sanitizeText(scopeLabel, 160)}。` : ''
  if (questionType === '自定义问题' && question) {
    return `$analyze-task ${scope}请围绕以下问题复盘：${sanitizeText(question, 2000)} 先给结论，再列证据并区分已验证事实、合理推断与数据不足。`
  }
  const focus: Record<string, string> = {
    综合复盘: '综合复盘本次交付：先列结论，再解释耗时、Token 与原因，并给出可验证的建议。',
    耗时: '只分析耗时：区分交付、处理、编排、执行与累计派发，指出影响交付的最长环节。',
    Token: '只分析 Token：拆分新增输入、缓存读写、输出与协调开销，指出用量集中位置与证据。',
    编排: '只分析编排：检查依赖、并行机会、等待与协调瓶颈，给出可验证的调整建议。',
    重复劳动: '只分析重复劳动：列出有证据的重试、重复调用或返工线索，说明依据与不确定性。',
    自定义问题: '按分析范围复盘本次交付。'
  }
  return `$analyze-task ${scope}${focus[questionType] ?? focus['综合复盘']} 区分已验证事实、合理推断与数据不足。`
}
