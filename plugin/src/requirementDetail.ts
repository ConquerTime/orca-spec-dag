import { forSpec } from './attribution.ts'
// Requirement detail projection: interpretation-first detail page built only from
// local dashboard / run bundle / token facts and retained analysis associations.
// No model calls, no network requests, no raw session bodies or unfounded claims.

import { computeCoordinatorLedger } from './coordinatorUsage.ts'
import type { GhRepoGraph } from './githubSync.ts'
import { sanitizeText, type LocalDispatchRecord, type LocalRunsBundle, type LocalTaskRecord } from './localOrchestration.ts'
import { resolveOverviewTimezone } from './overview.ts'
import { classifyStep, compileReworkRegex, extractRoleFromTitle, type StepClassification } from './projection.ts'
import type {
  AnalysisChatRecord,
  AlertItem,
  CoordinatorGap,
  DashboardPayload,
  DispatchWorkload,
  EntityKind,
  NodeStatus,
  PluginSettings,
  RequirementAnalysisLink,
  RequirementDetailAttention,
  RequirementDetailDeadline,
  RequirementDetailInterpretation,
  RequirementDetailPayload,
  RequirementDetailRetrospective,
  RequirementDetailRun,
  RequirementDetailTask,
  RequirementDetailTaskDispatch,
  RequirementDetailUsage,
  SpecSwimlane,
  TimeMetrics,
  TokenProvenance
} from './protocol.ts'
import { computeRequirementQuality, mapNodeTasks } from './quality.ts'
import { computeRequirementDurations, computeTimeMetrics, normalizeDispatchTime, toTimedDispatchInput } from './timeStats.ts'
import type { TokenCollectionResult } from './tokenTailer.ts'
import { computeTimelineTokenUsage } from './tokenUsage.ts'
import { round1 } from './stats.mjs'
import { provenanceDetail } from './provenance.ts'

function asString(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

function parseTsSec(v: string | null | undefined): number | null {
  if (!v) return null
  const s = String(v).trim()
  if (!s) return null
  const withTz = /[+-]\d{2}:?\d{2}$/.test(s) || s.endsWith('Z') ? s : s.includes(' ') && !s.includes('T') ? s.replace(' ', 'T') + 'Z' : s.includes('T') ? s + 'Z' : s
  const ms = Date.parse(withTz)
  return Number.isFinite(ms) ? Math.round(ms / 1000) : null
}

function fmtDuration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '未知'
  const total = Math.max(0, Math.round(sec))
  if (total < 60) return `${total} 秒`
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return minutes * 60 === total ? `${minutes} 分钟` : `${round1(total / 60)} 分钟`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest > 0 ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`
}

function fmtInt(n: number | null | undefined): string {
  const v = Math.round(Number.isFinite(Number(n)) ? Number(n) : 0)
  return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function statusLabel(status: NodeStatus): string {
  switch (status) {
    case 'completed':
      return '已完成'
    case 'in_progress':
      return '进行中'
    case 'ready':
      return '待验收'
    case 'failed':
      return '失败'
    case 'blocked':
      return '阻塞'
    default:
      return '等待前置'
  }
}

function mapRawStatus(raw: string): NodeStatus {
  if (raw === 'completed') return 'completed'
  if (raw === 'failed') return 'failed'
  if (raw === 'dispatched' || raw === 'in_progress') return 'in_progress'
  if (raw === 'ready') return 'ready'
  if (raw === 'blocked') return 'blocked'
  return 'pending'
}


const BLOCKER_KINDS: Record<string, true> = {
  task_failed: true,
  cross_spec_block: true,
  item_waiting: true,
  agent_waiting: true,
  dangling_ready: true,
  pr_conflict: true,
  node_blocked: true
}

function buildAttention(spec: SpecSwimlane, alerts: AlertItem[]): RequirementDetailAttention[] {
  const out: RequirementDetailAttention[] = []
  const seenIds = new Set<string>()
  for (const a of alerts) {
    if (a.specKey && a.specKey !== spec.specKey) continue
    if (!a.specKey) continue
    const rawItemText =
      a.kind === 'item_waiting' ? spec.itemQuestion || spec.itemWaitText || a.summary : a.summary
    const summary = sanitizeText(rawItemText, 80)
    const tooltip = sanitizeText(
      a.kind === 'item_waiting' ? `等待人工：${rawItemText}` : a.tooltip,
      240
    )
    if (seenIds.has(a.id)) continue
    seenIds.add(a.id)
    out.push({
      id: a.id,
      severity: a.severity,
      kind: a.kind,
      summary,
      tooltip,
      nodeId: a.nodeId ?? null,
      runId: a.runId ?? null,
      taskId: a.taskId ?? null,
      pendingHuman: a.kind === 'item_waiting' || a.kind === 'agent_waiting' || a.kind === 'dangling_ready',
      url: a.url ?? null,
      analyzeQuestion: sanitizeText(
        `围绕「${summary}」说明发生了什么、可能原因和下一步检查；区分已验证事实、合理推断与数据不足。`,
        400
      )
    })
  }
  // Item waiting may have no matching alert in hand-built dashboards; keep it visible once.
  if (
    (spec.itemStatus === 'waiting' || spec.itemQuestion || spec.itemWaitText) &&
    !out.some((a) => a.kind === 'item_waiting')
  ) {
    const raw = spec.itemQuestion || spec.itemWaitText || '等待人工决策'
    const summary = sanitizeText(raw, 80)
    out.push({
      id: `p1:item:${spec.itemNumber ?? spec.specKey}`,
      severity: 'P1',
      kind: 'item_waiting',
      summary,
      tooltip: sanitizeText(`等待人工：${raw}`, 240),
      nodeId: null,
      runId: null,
      taskId: null,
      pendingHuman: true,
      url: null,
      analyzeQuestion: sanitizeText(
        `围绕「${summary}」说明发生了什么、可能原因和下一步检查；区分已验证事实、合理推断与数据不足。`,
        400
      )
    })
  }
  for (const node of spec.nodes) {
    if (node.status !== 'failed' && node.status !== 'blocked' && !node.flags.waitingHuman) continue
    const already = out.some((a) => a.nodeId === node.id && (a.kind === 'task_failed' || a.kind === 'agent_waiting' || a.kind === 'cross_spec_block'))
    if (already) continue
    const summary = sanitizeText(`${node.issueNumber !== null ? `#${node.issueNumber} ` : ''}${node.title}：${statusLabel(node.status)}`, 80)
    out.push({
      id: `node:${node.id}`,
      severity: node.status === 'failed' ? 'P0' : 'P1',
      kind: 'node_blocked',
      summary,
      tooltip: sanitizeText(`节点状态：${statusLabel(node.status)}${node.flags.waitingHuman ? ' · 等待人工' : ''}`, 240),
      nodeId: node.id,
      runId: null,
      taskId: null,
      pendingHuman: node.flags.waitingHuman,
      url: node.url,
      analyzeQuestion: sanitizeText(
        `围绕「${summary}」说明发生了什么、可能原因和下一步检查；区分已验证事实、合理推断与数据不足。`,
        400
      )
    })
  }
  return out
}

function buildDeadline(spec: SpecSwimlane, nowSec: number): RequirementDetailDeadline {
  const at = parseTsSec(spec.itemDueAt)
  if (at === null) {
    return {
      state: 'unknown',
      at: null,
      iso: null,
      source: '缺失',
      note: '数据源未提供截止时间，不能推算或补造'
    }
  }
  return {
    state: 'known',
    at,
    iso: new Date(at * 1000).toISOString(),
    source: 'Item 截止时间',
    note: at < nowSec ? '已超过截止时间（按固定截止时刻判断）' : '未超过截止时间（按固定截止时刻判断）'
  }
}

function buildPlainLines(opts: {
  spec: SpecSwimlane
  usage: RequirementDetailUsage
  qualitySummary: ReturnType<typeof computeRequirementQuality>['summary']
  durations: RequirementDetailPayload['durations']
}): string[] {
  const { spec, usage, qualitySummary, durations } = opts
  const c = spec.counts
  const lines: string[] = []
  lines.push(
    `共有 ${c.total} 个业务子任务：已完成 ${c.completed} 个，进行中 ${c.inProgress} 个，待验收 ${c.ready} 个，失败 ${c.failed} 个，阻塞 ${c.blocked} 个，等待前置 ${c.pending} 个。`
  )
  const primaryKey = durations.primaryKey
  const primary = primaryKey ? durations.durations[primaryKey] : null
  if (primary && primary.durationSec !== null) {
    const suffix = primary.state === 'ongoing' ? '（截至固定截止时刻，仍在进行）' : ''
    lines.push(`${primary.label} ${fmtDuration(primary.durationSec)}${suffix}；${primary.startLabel} → ${primary.endLabel}。`)
  } else if (primary) {
    lines.push(`${primary.label}暂不可用：${primary.reason || '缺少可靠时间边界'}。`)
  }
  if (spec.attribution) {
    const a = spec.attribution
    lines.push(`按派发归属纳入 ${a.origin + a.link + a.inherited + a.run} 次，排除其他事项 ${a.other} 次，待核实 ${a.pending} 次。`)
  }
  const missingParts: string[] = []
  if (usage.unknown.dispatchMissing > 0) missingParts.push(`${usage.unknown.dispatchMissing} 个派发缺少 Token 日志`)
  if (usage.unknown.dispatchSummaryOnly > 0) missingParts.push(`${usage.unknown.dispatchSummaryOnly} 个派发仅有会话汇总`)
  if (usage.unknown.pendingEvents > 0) missingParts.push(`${usage.unknown.pendingEvents} 条事件归属待定`)
  if (usage.unknown.untimedEvents > 0) missingParts.push(`${usage.unknown.untimedEvents} 条事件缺少时间`)
  if (usage.unknown.coordinatorGaps.length > 0) missingParts.push(`${usage.unknown.coordinatorGaps.length} 项协调者记录缺口`)
  lines.push(
    `Worker 已确认 ${fmtInt(usage.known.workerTotal)} Token，协调者${usage.coordinator?.status === 'unknown' ? '用量未知' : `估算 ${fmtInt(usage.known.coordinatorTotal)} Token`}（单列，不计入 Worker）；${missingParts.length > 0 ? `缺口：${missingParts.join('、')}。` : '覆盖完整，未见缺口。'}`
  )
  const q = qualitySummary
  lines.push(
    q.firstPassPct !== null
      ? `一次通过率 ${q.numerator}/${q.denominator}（${q.firstPassPct}%）；未验收 ${q.unacceptedCount} 个、历史缺失 ${q.missingAcceptanceCount} 个未计入分母。`
      : `一次通过率暂无样本（首轮验收结果可确认的单元 0 个；未验收 ${q.unacceptedCount} 个、历史缺失 ${q.missingAcceptanceCount} 个未计入分母）。`
  )
  return lines
}

function buildRetrospective(opts: {
  spec: SpecSwimlane
  execution: TimeMetrics
  usage: RequirementDetailUsage
  qualitySummary: ReturnType<typeof computeRequirementQuality>['summary']
  durations: RequirementDetailPayload['durations']
  reworkSec: number | null
  reworkPct: number | null
}): RequirementDetailRetrospective {
  const { spec, usage, qualitySummary: q, durations } = opts
  const delivery = durations.durations.delivery
  const facts: string[] = []
  let headline = '需求已完成'
  if (delivery.durationSec !== null) {
    headline = `需求已完成：从提出到验收用了 ${fmtDuration(delivery.durationSec)}`
    facts.push(`交付历时 ${fmtDuration(delivery.durationSec)}（${delivery.startLabel} → ${delivery.endLabel}）。`)
  } else {
    const key = durations.primaryKey
    const primary = key ? durations.durations[key] : null
    if (primary && primary.durationSec !== null) {
      headline = `需求已完成：${primary.label} ${fmtDuration(primary.durationSec)}`
      facts.push(`${primary.label} ${fmtDuration(primary.durationSec)}（缺少可靠验收边界）。`)
    } else {
      headline = '需求已完成：缺少可靠的时间边界'
      facts.push('未找到可核实的历时边界，不能推断交付时长。')
    }
  }
  const active = opts.execution.activeSec
  const dispatchSum = opts.execution.dispatchSumSec
  facts.push(`活跃执行 ${fmtDuration(active)}，累计派发 ${fmtDuration(dispatchSum)}。`)
  const gapNote =
    usage.unknown.dispatchMissing > 0 || usage.unknown.dispatchSummaryOnly > 0 || usage.unknown.pendingEvents > 0
      ? `（仍存在缺口：缺失 ${usage.unknown.dispatchMissing} 个派发、仅汇总 ${usage.unknown.dispatchSummaryOnly} 个派发、待定 ${usage.unknown.pendingEvents} 条事件）`
      : ''
  facts.push(
    `Worker ${fmtInt(usage.known.workerTotal)} Token；协调者${usage.coordinator?.status === 'unknown' ? '用量未知' : `估算 ${fmtInt(usage.known.coordinatorTotal)} Token`}（单列）；已知合计 ${fmtInt(usage.known.combinedTotal)}${gapNote}。`
  )
  if (q.fixes > 0 || (opts.reworkSec !== null && opts.reworkSec > 0)) {
    facts.push(
      `确认修复 ${q.fixes} 次，返工耗时 ${fmtDuration(opts.reworkSec)}${opts.reworkPct !== null ? `（占活跃执行 ${opts.reworkPct}%）` : ''}，返工 Token ${fmtInt(usage.reworkTokens)}。`
    )
  } else {
    facts.push('未确认修复或返工记录。')
  }
  facts.push(
    q.firstPassPct !== null
      ? `一次通过：${q.numerator}/${q.denominator}（${q.firstPassPct}%）。`
      : `一次通过：暂无样本（首轮验收结果可确认的单元 0 个）。`
  )
  facts.push(
    `测试单元：通过 ${q.tests.passed} 个、失败 ${q.tests.failed} 个、待确认 ${q.tests.unknown} 个、无记录 ${q.tests.none} 个；审查 ${q.reviewRounds} 轮；未验收 ${q.unacceptedCount} 个、历史缺失 ${q.missingAcceptanceCount} 个单列。`
  )
  facts.push('重新打开：未知（当前数据源缺少重开事件记录，不据此推断）。')
  return { available: true, headline, facts }
}

function findSpec(dashboard: DashboardPayload, specKey: string): SpecSwimlane | null {
  return dashboard.specs.find((s) => s.specKey === specKey) ?? null
}

function emptyCoordinatorGaps(coordinator: ReturnType<typeof computeCoordinatorLedger> | null): CoordinatorGap[] {
  if (!coordinator) return []
  return coordinator.gaps ?? []
}

export function buildRequirementDetail(input: {
  dashboard: DashboardPayload
  bundle: LocalRunsBundle
  tokenResult: TokenCollectionResult
  ghGraph: GhRepoGraph | null
  settings: PluginSettings
  specKey: string
  entityKind: EntityKind
  botName?: string | null
  projectKey?: string | null
  timezone?: string | null
  nowSec?: number
  analyses?: AnalysisChatRecord[]
}): RequirementDetailPayload {
  const spec = findSpec(input.dashboard, input.specKey)
  if (!spec) {
    const err = new Error(`未找到需求：${input.specKey}`) as Error & { code: string }
    err.code = 'scope_not_found'
    throw err
  }
  input = { ...input, bundle: forSpec(input.bundle, spec.specKey) }
  const nowSec = Math.round(input.nowSec ?? input.dashboard.asOf ?? Math.round(Date.now() / 1000))
  const tz = resolveOverviewTimezone(input.timezone)
  const runIds = [spec.currentRunId, ...spec.historicalRunIds].filter((x): x is string => Boolean(x))
  const runIdSet = new Set(runIds)
  const tasks: LocalTaskRecord[] = []
  const dispatches: LocalDispatchRecord[] = []
  const seenDispatches = new Set<string>()
  for (const rid of runIds) {
    for (const t of input.bundle.tasksByRun.get(rid) ?? []) tasks.push(t)
    for (const d of input.bundle.dispatchesByRun.get(rid) ?? []) {
      if (d.dispatchId && seenDispatches.has(d.dispatchId)) continue
      if (d.dispatchId) seenDispatches.add(d.dispatchId)
      dispatches.push(d)
    }
  }
  const dispatchIds = dispatches.map((d) => d.dispatchId).filter(Boolean)
  const taskIds = new Set(tasks.map((t) => t.id))
  const reworkRegex = compileReworkRegex(input.settings.reworkPattern)

  // Classify each task once (same rules as overview and timeline).
  const classByTask = new Map<string, StepClassification>()
  const reworkDispatchIds = new Set<string>()
  const workloadByDispatch = new Map<string, DispatchWorkload>()
  for (const t of tasks) {
    const ds = input.bundle.dispatchesByTask.get(t.id) ?? []
    const turnsByDispatch = new Map<string, number>()
    let turns = 0
    for (const d of ds) {
      const m = input.tokenResult.byDispatch.get(d.dispatchId)
      if (!m) continue
      turnsByDispatch.set(d.dispatchId, m.usage.turns)
      turns += m.usage.turns
    }
    const cls = classifyStep({
      title: t.title,
      status: t.status,
      dispatches: ds,
      turns,
      turnsByDispatch,
      reworkRegex,
      highTurnsThreshold: input.settings.highTurnsThreshold
    })
    classByTask.set(t.id, cls)
    for (const c of cls.dispatchClasses) {
      if (!c.dispatchId) continue
      workloadByDispatch.set(c.dispatchId, c.workload)
      if (c.isRework) reworkDispatchIds.add(c.dispatchId)
    }
  }

  // Duration metrics (full lifecycle, same as projection).
  const durations =
    spec.durationMetrics ??
    computeRequirementDurations({
      scope: 'requirement',
      evidence: spec.timeEvidence,
      runCreatedAts: runIds.map((rid) => input.bundle.runs.get(rid)?.createdAt ?? null),
      taskCompletedAts: tasks.map((t) => t.completedAt),
      dispatches: dispatches.map((d) => {
        const w = workloadByDispatch.get(d.dispatchId) ?? 'unknown'
        return toTimedDispatchInput(d, w === 'rework', w)
      }),
      nowSec
    })

  const execution: TimeMetrics =
    spec.time ??
    computeTimeMetrics(
      dispatches.map((d) => {
        const w = workloadByDispatch.get(d.dispatchId) ?? 'unknown'
        return toTimedDispatchInput(d, w === 'rework', w)
      }),
      { nowSec }
    )

  const quality = computeRequirementQuality({
    lane: spec,
    tasks,
    bundle: input.bundle,
    tokenResult: input.tokenResult,
    ghGraph: input.ghGraph,
    settings: input.settings
  })

  // Usage: Worker vs coordinator, known vs unknown.
  const workerUsage = computeTimelineTokenUsage(input.tokenResult, {
    dispatchIds,
    windowStart: null,
    windowEnd: null
  })
  const coordinator =
    spec.coordinatorUsage ??
    computeCoordinatorLedger(input.tokenResult, {
      mixedRuns: input.bundle.mixedRuns,
      runIds,
      workerTotal: workerUsage.bucket.total,
      asOf: nowSec
    })
  const coordinatorTotal = coordinator?.bucket.total ?? 0
  const combinedTotal = workerUsage.bucket.total + coordinatorTotal
  const coordinatorSharePct = coordinator?.sharePct ?? null
  const coordinatorGaps = emptyCoordinatorGaps(coordinator)
  const coordinatorGapTokens = coordinatorGaps.reduce(
    (sum, g) => sum + (g.amountKnown === false ? 0 : Number.isFinite(g.tokens) ? g.tokens : 0),
    0
  )
  const reworkTokens =
    reworkDispatchIds.size > 0
      ? computeTimelineTokenUsage(input.tokenResult, {
          dispatchIds: [...reworkDispatchIds],
          windowStart: null,
          windowEnd: null
        }).bucket.total
      : 0
  const unknownNotes: string[] = []
  for (const note of workerUsage.coverage.notes) unknownNotes.push(note)
  if (coordinator?.notes) for (const note of coordinator.notes) unknownNotes.push(note)
  const usage: RequirementDetailUsage = {
    worker: workerUsage,
    coordinator,
    combinedTotal,
    coordinatorSharePct,
    known: {
      workerTotal: workerUsage.bucket.total,
      coordinatorTotal,
      combinedTotal
    },
    unknown: {
      dispatchMissing: workerUsage.coverage.dispatchMissing,
      dispatchSummaryOnly: workerUsage.coverage.dispatchSummaryOnly,
      pendingTokens: workerUsage.pending.total,
      pendingEvents: workerUsage.pendingEvents,
      untimedTokens: workerUsage.untimed.total,
      untimedEvents: workerUsage.untimedEvents,
      coordinatorGaps,
      coordinatorGapTokens,
      notes: [...new Set(unknownNotes)]
    },
    reworkTokens,
    reworkTokensPct: workerUsage.bucket.total > 0 ? round1((reworkTokens / workerUsage.bucket.total) * 100) : null
  }

  // Attention / blockers.
  const attention = buildAttention(spec, input.dashboard.alerts ?? [])
  const blockers = attention.filter((a) => BLOCKER_KINDS[a.kind] && (a.severity === 'P0' || a.severity === 'P1' || a.pendingHuman))
  const deadline = buildDeadline(spec, nowSec)

  const total = spec.counts.total
  const allCompleted = total > 0 && spec.counts.completed >= total
  const phase: RequirementDetailInterpretation['phase'] = allCompleted
    ? 'completed'
    : spec.counts.failed > 0
      ? 'failed'
      : total === 0
        ? 'pending'
        : 'running'
  const phaseLabel =
    phase === 'completed' ? '已完成' : phase === 'failed' ? '存在失败' : phase === 'pending' ? '等待开始' : '进行中'
  const plainLines = buildPlainLines({ spec, usage, qualitySummary: quality.summary, durations })
  const retrospective =
    phase === 'completed'
      ? buildRetrospective({
          spec,
          execution,
          usage,
          qualitySummary: quality.summary,
          durations,
          reworkSec: execution.reworkSec,
          reworkPct: execution.reworkPct
        })
      : null
  const headline =
    phase === 'completed'
      ? (retrospective?.headline ?? `需求已完成：${spec.counts.completed}/${total} 个子任务已完成`)
      : phase === 'failed'
        ? `需求存在失败：${spec.counts.failed} 个失败、${spec.counts.completed}/${total} 个已完成`
        : phase === 'pending'
          ? '需求尚未开始执行'
          : `需求进行中：${spec.counts.completed}/${total} 个子任务已完成${blockers.length > 0 ? `，${blockers.length} 项需要关注` : ''}`

  // Tasks and dispatches, grouped by node order.
  const nodeTasks = mapNodeTasks(spec, tasks, input.bundle, input.ghGraph)
  const nodeByTaskId = new Map<string, string>()
  const nodeOrder = new Map<string, number>()
  spec.nodes.forEach((n, idx) => {
    nodeOrder.set(n.id, idx)
    for (const t of nodeTasks.get(n.id) ?? []) nodeByTaskId.set(t.id, n.id)
  })
  const nodeById = new Map(spec.nodes.map((n) => [n.id, n]))
  const sortedTasks = tasks.slice().sort((a, b) => {
    const na = nodeOrder.get(nodeByTaskId.get(a.id) ?? '') ?? 9999
    const nb = nodeOrder.get(nodeByTaskId.get(b.id) ?? '') ?? 9999
    if (na !== nb) return na - nb
    const sa = earliestStart(input.bundle.dispatchesByTask.get(a.id) ?? [])
    const sb = earliestStart(input.bundle.dispatchesByTask.get(b.id) ?? [])
    if (sa !== sb) return sa - sb
    return a.id.localeCompare(b.id)
  })

  const taskRows: RequirementDetailTask[] = sortedTasks.map((t) => {
    const ds = (input.bundle.dispatchesByTask.get(t.id) ?? [])
      .slice()
      .sort((a, b) => earliestStart([a]) - earliestStart([b]) || a.dispatchId.localeCompare(b.dispatchId))
    const cls = classByTask.get(t.id)!
    const dcById = new Map((cls.dispatchClasses ?? []).map((c) => [c.dispatchId, c]))
    let durSum = 0
    let hasDur = false
    const dispatchRows: RequirementDetailTaskDispatch[] = ds.map((d) => {
      const dc = dcById.get(d.dispatchId)
      const workload = dc?.workload ?? 'unknown'
      const isRework = Boolean(dc?.isRework)
      const norm = normalizeDispatchTime(toTimedDispatchInput(d, isRework, workload), nowSec)
      const metric = input.tokenResult.byDispatch.get(d.dispatchId)
      const singleUsage = computeTimelineTokenUsage(input.tokenResult, {
        dispatchIds: [d.dispatchId],
        windowStart: null,
        windowEnd: null
      })
      const provenance: TokenProvenance = metric?.provenance ?? 'unknown_missing'
      const detail = metric?.detail ?? (metric?.events ? 'events' : 'summary_only')
      const tokensKnown = Boolean(metric) && provenance !== 'unknown_missing' && detail !== 'missing'
      const missingReason = !tokensKnown
        ? !metric
          ? '缺少本地 Token 日志或会话记录'
          : detail === 'summary_only'
            ? '仅有会话汇总，缺少逐轮明细'
            : '未找到本地日志或会话记录'
        : null
      let durationSec: number | null = null
      if (!norm.invalid && norm.start !== null && norm.end !== null) {
        durationSec = Math.max(0, Math.round(norm.end - norm.start))
        durSum += durationSec
        hasDur = true
      }
      return {
        dispatchId: d.dispatchId,
        attribution: d.attribution,
        runId: d.runId,
        status: d.status,
        workload,
        isRework,
        classificationBasis: sanitizeText(dc?.reason ?? cls.basis, 200),
        signals: dc?.signals ?? [],
        model: metric?.model ?? d.dockModel ?? null,
        provenance,
        provenanceDetail: provenanceDetail(provenance),
        startTs: norm.start !== null ? Math.round(norm.start) : null,
        endTs: norm.ongoing || norm.end === null ? null : Math.round(norm.end),
        durationSec,
        ongoing: norm.ongoing,
        tokensTotal: singleUsage.bucket.total,
        turns: singleUsage.bucket.turns,
        tokensKnown,
        missingReason
      }
    })
    const nodeId = nodeByTaskId.get(t.id) ?? null
    const node = nodeId ? nodeById.get(nodeId) : null
    return {
      taskId: t.id,
      runId: t.runId,
      title: sanitizeText(t.title, 160),
      status: mapRawStatus(t.status),
      rawStatus: t.status,
      nodeId,
      nodeLabel: node ? sanitizeText(node.title, 160) : null,
      category: cls.category,
      workload: cls.workload,
      isRework: cls.isRework,
      classificationBasis: sanitizeText(cls.basis, 200),
      deps: t.deps,
      createdAt: parseTsSec(t.createdAt),
      completedAt: parseTsSec(t.completedAt),
      durationSec: hasDur ? Math.round(durSum) : null,
      dispatches: dispatchRows
    }
  })

  const runs: RequirementDetailRun[] = runIds.map((rid) => {
    const run = input.bundle.runs.get(rid)
    return {
      runId: rid,
      objective: sanitizeText(run?.objective ?? rid, 160),
      isCurrent: rid === spec.currentRunId,
      taskCount: (input.bundle.tasksByRun.get(rid) ?? []).length,
      dispatchCount: (input.bundle.dispatchesByRun.get(rid) ?? []).length,
      createdAt: run?.createdAt ?? null
    }
  })

  // Linked analysis history for this requirement only.
  const links: RequirementAnalysisLink[] = []
  for (const rec of input.analyses ?? []) {
    const scope = rec.scope
    const linked = scope?.specKey ? scope.specKey === spec.specKey
      : scope?.dispatchId ? seenDispatches.has(scope.dispatchId)
      : scope?.taskId ? taskIds.has(scope.taskId)
      : scope?.runId && runIdSet.has(scope.runId) && !input.bundle.mixedRuns?.has(scope.runId)
    if (!linked) continue
    const sessionAddress = asString(rec.sessionAddress) ?? asString(rec.fallback?.sessionAddress) ?? null
    const copyId = sessionAddress || asString(rec.analysisId) || 'unknown'
    links.push({
      analysisId: rec.analysisId,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      status: rec.status,
      statusLabel: rec.statusLabel || rec.status,
      questionType: asString(rec.target?.questionType),
      question: asString(rec.target?.question),
      scopeLabel: asString(rec.target?.scopeLabel) ?? asString(scope?.label),
      sessionId: rec.sessionId ?? null,
      sessionAddress,
      copyId,
      requestId: rec.requestId ?? null,
      operationId: rec.operationId ?? null,
      snapshotStatus: rec.snapshotStatus ?? { state: 'not_bound', hint: null },
      analysisUsage: rec.analysisUsage,
      agent: asString(rec.target?.agent),
      model: asString(rec.target?.model),
      error: rec.error
        ? { code: sanitizeText(rec.error.code, 80), message: sanitizeText(rec.error.message, 240) }
        : null
    })
  }
  links.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

  return {
    entityKind: input.entityKind,
    botName: input.botName ?? input.dashboard.botName ?? null,
    projectKey: input.projectKey ?? input.dashboard.projectKey ?? null,
    generatedAt: new Date(nowSec * 1000).toISOString(),
    asOf: nowSec,
    timezone: tz,
    specKey: spec.specKey,
    title: sanitizeText(spec.title, 160),
    shortLabel: sanitizeText(spec.shortLabel, 160),
    color: spec.color,
    repo: spec.repo,
    parentIssueNumber: spec.parentIssueNumber,
    parentIssueUrl: spec.parentIssueUrl,
    parentIssueState: spec.parentIssueState,
    itemNumber: spec.itemNumber,
    itemStatus: spec.itemStatus,
    itemDueAt: spec.itemDueAt ?? null,
    currentRunId: spec.currentRunId,
    historicalRunIds: spec.historicalRunIds,
    counts: spec.counts,
    durations,
    execution,
    interpretation: {
      phase,
      phaseLabel,
      headline,
      plainLines,
      blockers,
      deadline,
      retrospective
    },
    quality,
    runs,
    tasks: taskRows,
    attention,
    usage,
    analyses: links
  }
}

function earliestStart(dispatches: LocalDispatchRecord[]): number {
  let best = Number.POSITIVE_INFINITY
  for (const d of dispatches) {
    if (d.startTs !== null && Number.isFinite(d.startTs) && d.startTs < best) best = d.startTs
  }
  for (const d of dispatches) {
    if (d.startTs === null || !Number.isFinite(d.startTs)) {
      const parsed = parseTsSec(d.dispatchedAt)
      if (parsed !== null && parsed < best) best = parsed
    }
  }
  return best
}
