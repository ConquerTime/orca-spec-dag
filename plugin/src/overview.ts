// Project overview projection: the first-open home surface. Built only from local
// dashboard / timeline / token facts for the selected project and window. No model
// calls, no external network requests; browsing and refreshing stay local.

import type { GhRepoGraph } from './githubSync.ts'
import type { LocalDispatchRecord, LocalRunsBundle, LocalTaskRecord } from './localOrchestration.ts'
import { sanitizeText } from './localOrchestration.ts'
import { classifyStep, compileReworkRegex } from './projection.ts'
import { aggregateQualitySummaries, computeRequirementQuality } from './quality.ts'
import type {
  DashboardPayload,
  DurationState,
  EntityKind,
  GithubSyncStatus,
  OverviewAnomaly,
  OverviewAttention,
  OverviewCoverage,
  OverviewCoverageState,
  OverviewHint,
  OverviewPayload,
  OverviewRankItem,
  OverviewRankMetric,
  OverviewRanking,
  OverviewRankings,
  OverviewRequirement,
  OverviewRun,
  OverviewState,
  OverviewSummary,
  OverviewTrendPoint,
  PluginSettings,
  SpecCounts,
  StepCategory,
  TimelineRange,
  TimelineTokenUsage
} from './protocol.ts'
import { projectTimeline } from './timeline.ts'
import { mergeRanges, normalizeDispatchTime, toTimedDispatchInput, unionSeconds } from './timeStats.ts'
import type { TokenCollectionResult } from './tokenTailer.ts'
import { computeTimelineTokenUsage } from './tokenUsage.ts'
import { buildPeerBenchmarks, type PeerBenchmarkTaskInput } from './peerBenchmark.ts'

export type OverviewBuildInput = {
  dashboard: DashboardPayload
  bundle: LocalRunsBundle
  tokenResult: TokenCollectionResult
  ghGraph: GhRepoGraph | null
  settings: PluginSettings
  range: TimelineRange
  timezone?: string | null
  entityKind: EntityKind
  nowSec: number
}

const round1 = (v: number): number => Math.round(v * 10) / 10

const PENDING_HUMAN_KINDS: Record<string, true> = {
  item_waiting: true,
  agent_waiting: true,
  dangling_ready: true
}

const tzFormatterCache = new Map<string, Intl.DateTimeFormat>()

function tzFormatter(tz: string): Intl.DateTimeFormat {
  const hit = tzFormatterCache.get(tz)
  if (hit) return hit
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  })
  tzFormatterCache.set(tz, fmt)
  return fmt
}

export function resolveOverviewTimezone(input?: string | null): string {
  const local = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    } catch {
      return 'UTC'
    }
  })()
  const candidate = input && input.trim() ? input.trim().slice(0, 80) : local
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate })
    return candidate
  } catch {
    return local
  }
}

function tzParts(ts: number, tz: string): { y: number; mo: number; da: number; h: number; mi: number; se: number } {
  const out: Record<string, number> = {}
  for (const part of tzFormatter(tz).formatToParts(new Date(ts * 1000))) {
    if (part.type !== 'literal') out[part.type] = Number(part.value)
  }
  return { y: out.year, mo: out.month, da: out.day, h: out.hour, mi: out.minute, se: out.second }
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function dayKey(ts: number, tz: string): string {
  const p = tzParts(ts, tz)
  return `${p.y}-${pad2(p.mo)}-${pad2(p.da)}`
}

function tzOffsetSec(ts: number, tz: string): number {
  const p = tzParts(ts, tz)
  return (Date.UTC(p.y, p.mo - 1, p.da, p.h, p.mi, p.se) - ts * 1000) / 1000
}

function dayStartSec(key: string, tz: string): number {
  const [y, mo, da] = key.split('-').map(Number)
  const guess = Date.UTC(y, mo - 1, da) / 1000
  let start = guess - tzOffsetSec(guess, tz)
  start = guess - tzOffsetSec(start, tz)
  return start
}

function nextDayKey(key: string): string {
  const [y, mo, da] = key.split('-').map(Number)
  const d = new Date(Date.UTC(y, mo - 1, da + 1))
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

function iterateDayKeys(startKey: string, endKey: string): string[] {
  const out: string[] = []
  let cur = startKey
  let guard = 0
  while (cur <= endKey && guard < 4000) {
    out.push(cur)
    const next = nextDayKey(cur)
    if (next === cur) break
    cur = next
    guard++
  }
  return out
}

function dayKeysBetweenKeys(startKey: string, endKey: string): string[] {
  if (startKey > endKey) return []
  return iterateDayKeys(startKey, endKey)
}

function windowForRange(range: TimelineRange, nowSec: number): { start: number | null; end: number | null } {
  if (range === '1h') return { start: nowSec - 3600, end: nowSec }
  if (range === '7d') return { start: nowSec - 7 * 86400, end: nowSec }
  if (range === '30d') return { start: nowSec - 30 * 86400, end: nowSec }
  return { start: null, end: null }
}

function inWindow(t: number, ws: number | null, we: number | null): boolean {
  return (ws === null || t >= ws) && (we === null || t < we)
}

function normalizeCoverageState(usage: TimelineTokenUsage | undefined): OverviewCoverageState {
  if (!usage) return 'none'
  const c = usage.coverage
  if (c.dispatchTotal <= 0) return 'none'
  if (c.dispatchWithEvents === 0 && c.dispatchSummaryOnly === 0 && c.dispatchMissing > 0) return 'no_logs'
  if (
    c.dispatchMissing > 0 ||
    c.dispatchSummaryOnly > 0 ||
    usage.pendingEvents > 0 ||
    usage.untimedEvents > 0 ||
    usage.status === 'partial'
  ) {
    return 'partial'
  }
  return 'complete'
}

function buildCoverage(
  usage: TimelineTokenUsage | undefined,
  tokenCoveragePct: number
): OverviewCoverage {
  const state = normalizeCoverageState(usage)
  const c = usage?.coverage
  const reasons: string[] = []
  const dispatchTotal = c?.dispatchTotal ?? 0
  const dispatchWithEvents = c?.dispatchWithEvents ?? 0
  const dispatchSummaryOnly = c?.dispatchSummaryOnly ?? 0
  const dispatchMissing = c?.dispatchMissing ?? 0
  if (dispatchMissing > 0) reasons.push(`${dispatchMissing} 个派发缺少可用日志或会话记录`)
  if (dispatchSummaryOnly > 0) reasons.push(`${dispatchSummaryOnly} 个派发仅有会话汇总、缺少逐轮明细`)
  if (usage && usage.pendingEvents > 0) reasons.push(`${usage.pendingEvents} 条事件归属待定`)
  if (usage && usage.untimedEvents > 0) reasons.push(`${usage.untimedEvents} 条事件缺少时间戳`)
  if (c) {
    for (const note of c.notes) reasons.push(note)
  }
  const usableDispatches = dispatchWithEvents + dispatchSummaryOnly
  const pct = dispatchTotal > 0 ? round1((usableDispatches / dispatchTotal) * 100) : tokenCoveragePct
  return {
    state,
    tokenCoveragePct: pct,
    dispatchTotal,
    dispatchWithEvents,
    dispatchSummaryOnly,
    dispatchMissing,
    knownTokens: usage?.bucket.total ?? 0,
    pendingTokens: usage?.pending.total ?? 0,
    pendingEvents: usage?.pendingEvents ?? 0,
    untimedEvents: usage?.untimedEvents ?? 0,
    missingReasons: reasons
  }
}

function anomalyFromAlert(a: DashboardPayload['alerts'][number]): OverviewAnomaly {
  return {
    id: a.id,
    severity: a.severity,
    kind: a.kind,
    summary: a.summary,
    nodeId: a.nodeId ?? null,
    runId: a.runId ?? null,
    taskId: a.taskId ?? null,
    url: a.url ?? null
  }
}

function dispatchOverlapsWindow(
  d: { start: number | null; end: number | null; ongoing?: boolean },
  ws: number | null,
  we: number | null,
  nowSec: number
): boolean {
  if (ws === null && we === null) return true
  if (d.start === null) return false
  const end = d.end !== null ? d.end : nowSec
  if (end <= d.start) return false
  return (ws === null || end > ws) && (we === null || d.start < we)
}

type RankMetricFact = {
  value: number | null
  basis: string | null
  partial: boolean
  note: string | null
}

const RANK_METRICS: OverviewRankMetric[] = ['duration', 'tokens', 'rework', 'wait', 'coordinator', 'repeated']

const RANK_DEFINITIONS: Record<
  OverviewRankMetric,
  { label: string; unit: 'sec' | 'tokens' | 'count'; note: string }
> = {
  duration: {
    label: '历时',
    unit: 'sec',
    note: '按历时降序：优先交付历时，缺少可靠交付边界时改用执行历时并标明口径；均缺失列为未知。'
  },
  tokens: {
    label: 'Token',
    unit: 'tokens',
    note: '按窗口内已归属、去重的 Worker Token 降序；协调者另计；缺日志或未派发列为未知，部分覆盖保留已知小计。'
  },
  rework: {
    label: '返工',
    unit: 'sec',
    note: '按确认返工耗时降序：仅明确失败重试或可核实修复目标，不含首次开发、复审与同步；无有效派发列为未知。'
  },
  wait: {
    label: '等待',
    unit: 'sec',
    note: '按派发间空窗降序（执行历时 − 活跃执行）；不含首派前与验收等待；无有效派发列为未知。'
  },
  coordinator: {
    label: '协调开销',
    unit: 'tokens',
    note: '按协调者估算 Token 降序（单列，不与 Worker 相加）；缺少协调者时段或日志列为未知，估算缺口标为部分。'
  },
  repeated: {
    label: '重复调用',
    unit: 'count',
    note: '按重复调用候选数降序：同一任务后续派发或带 retry/follow_up 的派发；仅为调查线索，不直接判为浪费；无执行记录列为未知。'
  }
}

function countRepeatedCalls(
  tasks: LocalTaskRecord[],
  bundle: LocalRunsBundle,
  scopeDispatchIds: Set<string>
): { count: number; taskCount: number } | null {
  if (scopeDispatchIds.size === 0) return null
  let count = 0
  let taskCount = 0
  for (const task of tasks) {
    const ds = (bundle.dispatchesByTask.get(task.id) ?? [])
      .filter((d) => scopeDispatchIds.has(d.dispatchId))
      .slice()
      .sort((a, b) => {
        const sa = a.startTs !== null && Number.isFinite(a.startTs) ? a.startTs : Number.POSITIVE_INFINITY
        const sb = b.startTs !== null && Number.isFinite(b.startTs) ? b.startTs : Number.POSITIVE_INFINITY
        return sa - sb || a.dispatchId.localeCompare(b.dispatchId)
      })
    if (ds.length === 0) continue
    const candidates = new Set<string>()
    ds.forEach((d, idx) => {
      if (idx > 0) candidates.add(d.dispatchId)
      if (d.retryOfDispatchId || d.followUpOfDispatchId) candidates.add(d.dispatchId)
    })
    if (candidates.size > 0) {
      taskCount++
      count += candidates.size
    }
  }
  return { count, taskCount }
}

function buildRankings(opts: {
  requirements: OverviewRequirement[]
  facts: Map<string, { order: number; facts: Record<OverviewRankMetric, RankMetricFact> }>
  scopeLabel: string
  scopeNote: string
}): OverviewRankings {
  const metrics = {} as Record<OverviewRankMetric, OverviewRanking>
  for (const metric of RANK_METRICS) {
    const def = RANK_DEFINITIONS[metric]
    const entries = opts.requirements.map((req) => {
      const fact = opts.facts.get(req.specKey)?.facts[metric] ?? {
        value: null,
        basis: null,
        partial: false,
        note: '无可用数据'
      }
      const order = opts.facts.get(req.specKey)?.order ?? 0
      const unknown = fact.value === null
      return {
        order,
        item: {
          specKey: req.specKey,
          shortLabel: req.shortLabel,
          title: req.title,
          color: req.color,
          rank: null as number | null,
          value: fact.value,
          basis: fact.basis,
          unknown,
          partial: fact.partial,
          note: fact.note
        } satisfies OverviewRankItem
      }
    })
    entries.sort((a, b) => {
      if (a.item.unknown !== b.item.unknown) return a.item.unknown ? 1 : -1
      if (!a.item.unknown && a.item.value !== b.item.value) return (b.item.value ?? 0) - (a.item.value ?? 0)
      return a.order - b.order
    })
    let nextRank = 0
    for (const entry of entries) {
      entry.item.rank = entry.item.unknown ? null : ++nextRank
    }
    const items = entries.map((e) => e.item)
    metrics[metric] = {
      metric,
      label: def.label,
      unit: def.unit,
      scopeLabel: opts.scopeLabel,
      scopeNote: opts.scopeNote,
      note: def.note,
      unknownCount: items.filter((i) => i.unknown).length,
      partialCount: items.filter((i) => i.partial).length,
      items
    }
  }
  return metrics
}

export function buildOverview(opts: OverviewBuildInput): OverviewPayload {
  const nowSec = Math.round(opts.nowSec)
  const tz = resolveOverviewTimezone(opts.timezone)
  const range = opts.range
  const { start: windowStart, end: windowEnd } = windowForRange(range, nowSec)
  const dashboard = opts.dashboard
  const freshness = dashboard.freshness
  const ghStatus: GithubSyncStatus = freshness.githubStatus
  const offlineActive = ghStatus === 'stale' || ghStatus === 'offline' || ghStatus === 'unauthenticated'

  const timeline = projectTimeline({
    dashboard,
    bundle: opts.bundle,
    tokenResult: opts.tokenResult,
    ghGraph: opts.ghGraph,
    settings: opts.settings,
    range,
    nowSec
  })

  const specRunIds = new Map<string, string[]>()
  const scopeRunIds = new Set<string>()
  for (const spec of dashboard.specs) {
    const ids = [spec.currentRunId, ...spec.historicalRunIds].filter((x): x is string => Boolean(x))
    specRunIds.set(spec.specKey, ids)
    for (const id of ids) scopeRunIds.add(id)
  }

  const scopeDispatches = new Map<string, LocalDispatchRecord>()
  for (const rid of scopeRunIds) {
    for (const d of opts.bundle.dispatchesByRun.get(rid) ?? []) {
      if (d.dispatchId && !scopeDispatches.has(d.dispatchId)) scopeDispatches.set(d.dispatchId, d)
    }
  }

  // Classify the full associated tasks once, then clip each confirmed rework dispatch to the window.
  const reworkRegex = compileReworkRegex(opts.settings.reworkPattern)
  const reworkDispatchIds = new Set<string>()
  const taskTypeByKey = new Map<string, StepCategory>()
  for (const rid of scopeRunIds) {
    for (const task of opts.bundle.tasksByRun.get(rid) ?? []) {
      const ds = opts.bundle.dispatchesByTask.get(task.id) ?? []
      const turnsByDispatch = new Map<string, number>()
      let turns = 0
      for (const d of ds) {
        const metric = opts.tokenResult.byDispatch.get(d.dispatchId)
        if (!metric) continue
        turnsByDispatch.set(d.dispatchId, metric.usage.turns)
        turns += metric.usage.turns
      }
      const cls = classifyStep({
        title: task.title,
        status: task.status,
        dispatches: ds,
        turns,
        turnsByDispatch,
        reworkRegex,
        highTurnsThreshold: opts.settings.highTurnsThreshold
      })
      taskTypeByKey.set(`${rid}::${task.id}`, cls.category)
      for (const c of cls.dispatchClasses) {
        if (c.isRework && c.dispatchId) reworkDispatchIds.add(c.dispatchId)
      }
    }
  }
  const reworkTokensByDispatch = new Map<string, number>()
  for (const id of reworkDispatchIds) {
    if (!scopeDispatches.has(id)) continue
    reworkTokensByDispatch.set(
      id,
      computeTimelineTokenUsage(opts.tokenResult, {
        dispatchIds: [id],
        windowStart,
        windowEnd
      }).bucket.total
    )
  }

  const alertsBySpec = new Map<string, DashboardPayload['alerts']>()
  for (const a of dashboard.alerts) {
    if (!a.specKey) continue
    const arr = alertsBySpec.get(a.specKey) ?? []
    arr.push(a)
    alertsBySpec.set(a.specKey, arr)
  }

  // Per-requirement rows derived from the same window-scoped timeline as the detail pages.
  const rawRequirements: Array<{ req: OverviewRequirement; order: number }> = []
  let deliveredInWindow = 0
  let requirementsCompleted = 0
  let subtasksTotal = 0
  let subtasksCompleted = 0

  const rankFacts = new Map<string, { order: number; facts: Record<OverviewRankMetric, RankMetricFact> }>()

  dashboard.specs.forEach((spec, idx) => {
    const lane = timeline.lanes.find((l) => l.specKey === spec.specKey) ?? null
    const laneNodes = lane?.nodes ?? []

    const reworkSeen = new Set<string>()
    let reworkTokens = 0
    for (const rid of specRunIds.get(spec.specKey) ?? []) {
      for (const d of opts.bundle.dispatchesByRun.get(rid) ?? []) {
        if (!d.dispatchId || reworkSeen.has(d.dispatchId)) continue
        if (!reworkDispatchIds.has(d.dispatchId)) continue
        reworkSeen.add(d.dispatchId)
        reworkTokens += reworkTokensByDispatch.get(d.dispatchId) ?? 0
      }
    }

    const anomalies = (alertsBySpec.get(spec.specKey) ?? []).map(anomalyFromAlert)
    const pendingReasons: string[] = []
    if (spec.itemStatus === 'waiting' || spec.itemQuestion || spec.itemWaitText) {
      pendingReasons.push(spec.itemQuestion || spec.itemWaitText || 'Item 等待人工决策')
    }
    for (const node of spec.nodes) {
      if (node.flags.waitingHuman) pendingReasons.push(`节点「${node.title}」等待人工`)
    }
    for (const a of alertsBySpec.get(spec.specKey) ?? []) {
      if (!PENDING_HUMAN_KINDS[a.kind]) continue
      if (!pendingReasons.includes(a.tooltip)) pendingReasons.push(a.tooltip)
    }

    const delivery = lane?.durations?.durations.delivery
    const deliveryState: DurationState = delivery?.state ?? 'missing'
    const deliverySec = delivery?.durationSec ?? null

    const nodeCompletions = laneNodes
      .filter((n) => n.status === 'completed' && n.metrics.lastEnd !== null)
      .map((n) => n.metrics.lastEnd as number)
    const completionEnd =
      delivery?.state === 'complete' && delivery.end !== null
        ? delivery.end
        : nodeCompletions.length > 0
          ? Math.max(...nodeCompletions)
          : null
    const isComplete = spec.counts.total > 0 && spec.counts.completed >= spec.counts.total
    if (isComplete) requirementsCompleted++
    const delivered =
      isComplete &&
      (windowStart === null && windowEnd === null
        ? true
        : completionEnd !== null && inWindow(completionEnd, windowStart, windowEnd))
    if (delivered) deliveredInWindow++
    subtasksTotal += spec.counts.total
    subtasksCompleted += spec.counts.completed

    const completedInWindow = laneNodes.filter((n) => {
      if (n.status !== 'completed' || n.metrics.lastEnd === null) return false
      return (
        (windowStart === null || n.metrics.lastEnd >= windowStart) &&
        (windowEnd === null || n.metrics.lastEnd <= windowEnd)
      )
    }).length

    const windowDispatchIds = new Set<string>()
    for (const rid of specRunIds.get(spec.specKey) ?? []) {
      for (const d of opts.bundle.dispatchesByRun.get(rid) ?? []) {
        if (!d.dispatchId || windowDispatchIds.has(d.dispatchId)) continue
        const norm = normalizeDispatchTime(toTimedDispatchInput(d, false), nowSec)
        if (dispatchOverlapsWindow(norm, windowStart, windowEnd, nowSec)) windowDispatchIds.add(d.dispatchId)
      }
    }

    const workerTokens = lane?.tokens?.bucket.total ?? 0
    const coordinatorTokens = lane?.coordinator?.bucket.total ?? 0
    const turns = lane?.tokens?.bucket.turns ?? 0
    const specTasks = (specRunIds.get(spec.specKey) ?? []).flatMap((rid) => opts.bundle.tasksByRun.get(rid) ?? [])
    const quality = computeRequirementQuality({
      lane: spec,
      tasks: specTasks,
      bundle: opts.bundle,
      tokenResult: opts.tokenResult,
      ghGraph: opts.ghGraph,
      settings: opts.settings
    }).summary
    const req: OverviewRequirement = {
      specKey: spec.specKey,
      title: spec.title,
      shortLabel: spec.shortLabel,
      color: spec.color,
      parentIssueNumber: spec.parentIssueNumber,
      itemNumber: spec.itemNumber,
      itemStatus: spec.itemStatus,
      itemWaitText: spec.itemWaitText,
      itemQuestion: spec.itemQuestion,
      currentRunId: spec.currentRunId,
      historicalRunIds: spec.historicalRunIds,
      progressPct: spec.counts.progressPct,
      counts: spec.counts as SpecCounts,
      deliverySec,
      deliveryState,
      executionSec: lane?.metrics.totalSec ?? null,
      activeSec: lane?.metrics.activeSec ?? null,
      waitSec: lane?.metrics.waitSec ?? null,
      dispatchSumSec: lane?.metrics.dispatchSumSec ?? null,
      reworkSec: lane?.metrics.reworkSec ?? null,
      reworkPct: lane?.metrics.reworkPct ?? null,
      workerTokens,
      coordinatorTokens,
      reworkTokens,
      reworkTokensPct: workerTokens > 0 ? round1((reworkTokens / workerTokens) * 100) : null,
      turns,
      coverageState: normalizeCoverageState(lane?.tokens),
      dispatchCount: lane?.metrics.dispatchCount ?? 0,
      windowDispatchCount: windowDispatchIds.size,
      completedSubtasksInWindow: completedInWindow,
      pendingHuman: pendingReasons.length > 0,
      pendingHumanReasons: pendingReasons,
      anomalyCount: anomalies.length,
      anomalies,
      deliveredInWindow: delivered,
      quality
    }
    const specScopeDispatchIds = new Set<string>()
    for (const rid of specRunIds.get(spec.specKey) ?? []) {
      for (const d of opts.bundle.dispatchesByRun.get(rid) ?? []) {
        if (d.dispatchId) specScopeDispatchIds.add(d.dispatchId)
      }
    }
    const repeatedCalls = countRepeatedCalls(specTasks, opts.bundle, specScopeDispatchIds)
    let durationValue: number | null = null
    let durationBasis: string | null = null
    if (
      req.deliverySec !== null &&
      req.deliveryState !== 'missing' &&
      req.deliveryState !== 'anomalous'
    ) {
      durationValue = req.deliverySec
      durationBasis = '交付历时'
    } else if (req.executionSec !== null) {
      durationValue = req.executionSec
      durationBasis = '执行历时'
    }
    const tokenUnknown = req.coverageState === 'no_logs' || req.dispatchCount === 0
    const ledger = lane?.coordinator ?? null
    let coordinatorValue: number | null = null
    let coordinatorPartial = false
    let coordinatorNote: string | null = null
    if (!ledger || ledger.status === 'unassigned') {
      coordinatorValue = null
      coordinatorNote = '未找到协调者记录或时段，协调开销未知'
    } else if (ledger.status === 'unknown') {
      coordinatorValue = null
      coordinatorNote = ledger.notes[0] || '协调者缺少可用时段或日志，协调开销未知'
    } else {
      coordinatorValue = ledger.bucket.total
      coordinatorPartial = ledger.status === 'partial'
      coordinatorNote =
        ledger.status === 'partial'
          ? ledger.notes[0] || '协调者估算存在缺口，显示已知小计'
          : '协调者区间估算（单列，不与 Worker 相加）'
    }
    rankFacts.set(spec.specKey, {
      order: idx,
      facts: {
        duration: {
          value: durationValue,
          basis: durationBasis,
          partial: false,
          note: durationValue === null ? '缺少交付与执行历时边界' : null
        },
        tokens: {
          value: tokenUnknown ? null : req.workerTokens,
          basis: 'Worker Token',
          partial: req.coverageState === 'partial',
          note: tokenUnknown
            ? req.dispatchCount === 0
              ? '无执行记录'
              : '缺少本地 Token 日志，用量未知'
            : req.coverageState === 'partial'
              ? '部分派发缺少日志或逐轮明细，显示已知小计'
              : null
        },
        rework: {
          value: req.reworkSec,
          basis: '确认返工',
          partial: false,
          note: req.reworkSec === null ? '无有效派发，返工耗时未知' : req.reworkTokens > 0 ? `返工 Token ${req.reworkTokens}` : null
        },
        wait: {
          value: req.waitSec,
          basis: '派发间空窗',
          partial: false,
          note: req.waitSec === null ? '无有效派发，等待未知' : null
        },
        coordinator: {
          value: coordinatorValue,
          basis: '协调者估算',
          partial: coordinatorPartial,
          note: coordinatorNote
        },
        repeated: {
          value: repeatedCalls ? repeatedCalls.count : null,
          basis: '重复调用候选',
          partial: Boolean(repeatedCalls && repeatedCalls.count > 0),
          note: repeatedCalls
            ? repeatedCalls.count > 0
              ? `${repeatedCalls.taskCount} 个任务存在重复派发/重试/跟进候选，仅作调查线索，不直接判为浪费`
              : '未发现重复派发/重试/跟进候选'
            : '无执行记录，重复调用候选未知'
        }
      }
    })
    rawRequirements.push({ req, order: idx })
  })

  rawRequirements.sort((a, b) => {
    const pa = a.req.pendingHuman ? 0 : 1
    const pb = b.req.pendingHuman ? 0 : 1
    if (pa !== pb) return pa - pb
    if (a.req.anomalyCount !== b.req.anomalyCount) return b.req.anomalyCount - a.req.anomalyCount
    return a.order - b.order
  })
  const requirements = rawRequirements.map((x) => x.req)
  const rangeText =
    range === '1h' ? '最近 1 小时' : range === '7d' ? '7 天' : range === '30d' ? '30 天' : '全部'
  const entityText =
    opts.entityKind === 'project'
      ? dashboard.projectKey || '当前项目'
      : dashboard.botName || '当前 Bot'
  const rankings = buildRankings({
    requirements,
    facts: rankFacts,
    scopeLabel: `${opts.entityKind === 'project' ? '项目' : 'Bot'} ${entityText} · 窗口 ${rangeText} · 纳入 ${requirements.length} 个需求（当前与历史 Run）`,
    scopeNote: '仅统计当前项目关联需求及其当前/历史 Run；临时 Run 不单独纳入；未知项单独列在末尾，不按 0 计。'
  })

  const peerTaskInputs: PeerBenchmarkTaskInput[] = []
  const seenPeerTasks = new Set<string>()
  for (const spec of dashboard.specs) {
    for (const rid of specRunIds.get(spec.specKey) ?? []) {
      for (const task of opts.bundle.tasksByRun.get(rid) ?? []) {
        if (!task.id) continue
        const key = `${rid}::${task.id}`
        if (seenPeerTasks.has(key)) continue
        seenPeerTasks.add(key)
        peerTaskInputs.push({
          specKey: spec.specKey,
          specLabel: spec.shortLabel,
          runId: rid,
          task,
          dispatches: opts.bundle.dispatchesByTask.get(task.id) ?? [],
          taskType: taskTypeByKey.get(key) ?? 'unclassified'
        })
      }
    }
  }
  const peerBenchmarks = buildPeerBenchmarks({
    projectKey: dashboard.projectKey ?? null,
    projectLabel: `${opts.entityKind === 'project' ? '项目' : 'Bot'} ${entityText}`,
    rangeLabel: rangeText,
    tasks: peerTaskInputs,
    tokenResult: opts.tokenResult,
    windowStart,
    windowEnd,
    nowSec,
    pendingTokens: timeline.tokens?.pending.total ?? 0,
    pendingEvents: timeline.tokens?.pendingEvents ?? 0
  })

  // Rework tokens across the project: dedupe dispatches shared across specs.
  let reworkTokens = 0
  for (const id of reworkTokensByDispatch.keys()) {
    reworkTokens += reworkTokensByDispatch.get(id) ?? 0
  }

  const projectUsage = timeline.tokens
  const bucket = projectUsage?.bucket
  const workerTokens = bucket?.total ?? 0
  const coordinatorTokens = timeline.coordinator?.bucket.total ?? 0
  const reworkTokensPct = workerTokens > 0 ? round1((reworkTokens / workerTokens) * 100) : null

  const coverage = buildCoverage(projectUsage, freshness.tokenCoveragePct)
  const completedDelivery = requirements
    .filter((r) => r.deliveryState === 'complete')
    .map((r) => r.deliverySec)
    .filter((v): v is number => v !== null)
  const avgDeliverySec =
    completedDelivery.length > 0
      ? round1(completedDelivery.reduce((a, b) => a + b, 0) / completedDelivery.length)
      : null

  const windowDispatchIds = new Set<string>()
  for (const d of scopeDispatches.values()) {
    const norm = normalizeDispatchTime(toTimedDispatchInput(d, false), nowSec)
    if (dispatchOverlapsWindow(norm, windowStart, windowEnd, nowSec)) windowDispatchIds.add(d.dispatchId)
  }

  const specLabelByKey = new Map(requirements.map((r) => [r.specKey, r.shortLabel]))
  const attentionRaw: OverviewAttention[] = dashboard.alerts.map((a) => {
    const rawSummary =
      a.kind === 'item_waiting'
        ? (a.specKey ? dashboard.specs.find((s) => s.specKey === a.specKey)?.itemQuestion ?? null : null) ||
          (a.specKey ? dashboard.specs.find((s) => s.specKey === a.specKey)?.itemWaitText ?? null : null) ||
          a.summary
        : a.summary
    const summary = sanitizeText(rawSummary, 80)
    return {
      id: a.id,
      severity: a.severity,
      kind: a.kind,
      anchor: a.anchor,
      summary,
      tooltip: sanitizeText(a.tooltip, 240),
      pendingHuman: Boolean(PENDING_HUMAN_KINDS[a.kind]),
      specKey: a.specKey ?? null,
      specLabel: a.specKey ? specLabelByKey.get(a.specKey) ?? null : null,
      nodeId: a.nodeId ?? null,
      runId: a.runId ?? null,
      taskId: a.taskId ?? null,
      itemNumber: a.itemNumber ?? null,
      workspaceId: a.workspaceId ?? null,
      terminalId: a.terminalId ?? null,
      url: a.url ?? null,
      analyzeQuestion: sanitizeText(
        `围绕「${summary}」说明发生了什么、可能原因和下一步检查；区分已验证事实、合理推断与数据不足。`,
        400
      )
    }
  })
  const attentionScore = (a: OverviewAttention): number => {
    if (a.severity === 'P0') return 0
    if (a.pendingHuman) return 1
    if (a.severity === 'P1') return 2
    return 3
  }
  const attention = attentionRaw
    .map((a, i) => ({ a, i }))
    .sort((x, y) => attentionScore(x.a) - attentionScore(y.a) || x.i - y.i)
    .map((x) => x.a)

  const summary: OverviewSummary = {
    specCount: dashboard.specs.length,
    requirementsCompleted,
    deliveredInWindow,
    subtasksTotal,
    subtasksCompleted,
    progressPct: subtasksTotal > 0 ? Math.round((subtasksCompleted / subtasksTotal) * 100) : 0,
    completedSubtasksInWindow: timeline.summary.completedCount,
    avgDeliverySec,
    activeSec: timeline.summary.activeSec,
    dispatchSumSec: timeline.summary.dispatchSumSec,
    reworkSec: timeline.summary.reworkSec,
    reworkPct: timeline.summary.reworkPct,
    dispatchCount: timeline.summary.dispatchCount,
    windowDispatchCount: windowDispatchIds.size,
    ongoingCount: timeline.summary.ongoingCount,
    workerTokens,
    coordinatorTokens,
    inputTokens: bucket?.input ?? 0,
    outputTokens: bucket?.output ?? 0,
    cacheReadTokens: bucket?.cacheRead ?? 0,
    cacheWriteTokens: bucket?.cacheWrite ?? 0,
    workerNonCacheTokens: bucket?.nonCache ?? 0,
    reworkTokens,
    reworkTokensPct,
    turns: bucket?.turns ?? 0,
    waitingHumanCount: dashboard.summary.waitingHumanCount,
    anomalyCount: attention.length,
    coverage,
    quality: aggregateQualitySummaries(requirements.map((r) => r.quality))
  }

  // Trend buckets: attributed Worker token events, completed subtasks and unioned rework time.
  const trend = buildTrend({
    range,
    tz,
    nowSec,
    windowStart,
    windowEnd,
    dispatchIds: scopeDispatches.keys(),
    dispatches: scopeDispatches.values(),
    reworkDispatchIds,
    tokenResult: opts.tokenResult,
    completions: timeline.completions
  })

  const runs: OverviewRun[] = (dashboard.availableRuns ?? []).map((r) => ({
    id: r.id,
    objective: r.objective,
    taskCount: r.taskCount,
    dispatchCount: r.dispatchCount,
    updatedAt: r.updatedAt,
    createdAt: r.createdAt,
    coordinatorSessionId: r.coordinatorSessionId,
    linkedSpecKeys: requirements
      .filter((req) => req.currentRunId === r.id || req.historicalRunIds.includes(r.id))
      .map((req) => req.specKey)
  }))

  const isEmpty =
    dashboard.specs.length === 0 &&
    dashboard.coordinationItems.length === 0 &&
    (dashboard.availableRuns?.length ?? 0) === 0 &&
    (dashboard.communicationSessions?.length ?? 0) === 0

  const states: OverviewState[] = []
  if (isEmpty) {
    states.push('empty')
  } else {
    if (coverage.state === 'no_logs') states.push('no_logs')
    else if (coverage.state === 'partial') states.push('partial_coverage')
    if (offlineActive) states.push('offline_cache')
    if (states.length === 0) states.push('ready')
  }
  const hints = buildHints({
    isEmpty,
    isLocalOnly: !dashboard.repo,
    offlineActive,
    freshness,
    coverage,
    attention,
    summary,
    requirements,
    hasActivityInWindow: timeline.summary.dispatchCount > 0 || timeline.summary.completedCount > 0
  })

  return {
    entityKind: opts.entityKind,
    botName: dashboard.botName ?? null,
    projectKey: dashboard.projectKey ?? null,
    repo: dashboard.repo ?? null,
    githubMode: dashboard.repo ? 'repo' : 'none',
    range,
    timezone: tz,
    asOf: nowSec,
    generatedAt: new Date(nowSec * 1000).toISOString(),
    windowStart,
    windowEnd,
    states,
    primaryState: states[0],
    summary,
    requirements,
    rankings,
    peerBenchmarks,
    attention,
    hints,
    trend,
    runs,
    emptyMessage: isEmpty
      ? '当前项目暂无交付需求或本地执行记录'
      : dashboard.specs.length === 0
        ? dashboard.emptyMessage || '当前项目暂无交付需求，可查看独立 Run 列表'
        : null,
    offlineCache: {
      active: offlineActive,
      status: ghStatus,
      syncedAt: freshness.githubSyncedAt,
      note: freshness.githubNote
    },
    freshness
  }
}

function buildHints(opts: {
  isEmpty: boolean
  isLocalOnly: boolean
  offlineActive: boolean
  freshness: DashboardPayload['freshness']
  coverage: OverviewCoverage
  attention: OverviewAttention[]
  summary: OverviewSummary
  requirements: OverviewRequirement[]
  hasActivityInWindow: boolean
}): OverviewHint[] {
  const { coverage, attention, summary, requirements } = opts
  const hints: OverviewHint[] = []
  if (opts.isEmpty) {
    hints.push({
      id: 'hint:empty',
      kind: 'empty',
      severity: 'info',
      text: '当前项目暂无交付需求或本地执行记录',
      detail: '可从独立 Run 或新的项目会话开始；总览只读取本地事实，不调用模型。'
    })
  }
  if (opts.isLocalOnly) {
    hints.push({
      id: 'hint:local-mode',
      kind: 'local_mode',
      severity: 'info',
      text: '未关联 GitHub 仓库，按本地 Spec 与 Run 展示',
      detail: '没有母票和 GitHub 子票时，仍可查看本地 Run、任务、Token 与返工。'
    })
  }
  if (opts.offlineActive) {
    hints.push({
      id: 'hint:offline-cache',
      kind: 'offline_cache',
      severity: 'warning',
      text: 'GitHub 数据来自本地缓存',
      detail: `${opts.freshness.githubNote || '当前无法实时同步'}${opts.freshness.githubSyncedAt ? ` · 缓存同步于 ${opts.freshness.githubSyncedAt}` : ''}`
    })
  }
  if (coverage.state === 'no_logs') {
    hints.push({
      id: 'hint:coverage:no-logs',
      kind: 'coverage',
      severity: 'warning',
      text: `未找到本地 Token 日志（${coverage.dispatchTotal} 个派发）`,
      detail: '派发记录存在，但对应会话日志缺失；Token 显示未知，不按 0 消耗计入。'
    })
  } else if (coverage.state === 'partial') {
    hints.push({
      id: 'hint:coverage:partial',
      kind: 'coverage',
      severity: 'warning',
      text: `Token 仅部分覆盖（${coverage.tokenCoveragePct}%，已知小计 ${coverage.knownTokens}）`,
      detail: coverage.missingReasons.join('；') || '部分派发缺少日志或逐轮明细'
    })
  }
  const pendingItems = attention.filter((a) => a.pendingHuman)
  if (pendingItems.length > 0) {
    const first = pendingItems[0]
    hints.push({
      id: 'hint:pending-human',
      kind: 'pending_human',
      severity: 'critical',
      text: `待人工 ${pendingItems.length} 项：${first.summary}`,
      detail: pendingItems.map((a) => `${a.anchor} ${a.tooltip}`).join('；'),
      specKey: first.specKey,
      nodeId: first.nodeId
    })
  }
  if (attention.length > 0) {
    const p0 = attention.filter((a) => a.severity === 'P0').length
    const p1 = attention.filter((a) => a.severity === 'P1').length
    const p2 = attention.filter((a) => a.severity === 'P2').length
    hints.push({
      id: 'hint:anomaly',
      kind: 'anomaly',
      severity: p0 > 0 ? 'critical' : 'warning',
      text: `可查证异常 ${attention.length} 项（P0 ${p0} / P1 ${p1} / P2 ${p2}）`,
      detail: attention
        .slice(0, 3)
        .map((a) => `${a.anchor} ${a.summary}`)
        .join('；'),
      specKey: attention[0]?.specKey ?? null,
      nodeId: attention[0]?.nodeId ?? null
    })
  }
  if (summary.reworkSec > 0) {
    hints.push({
      id: 'hint:rework',
      kind: 'rework',
      severity: 'info',
      text: `确认返工 ${Math.round(summary.reworkSec / 60)} 分钟，占活跃执行 ${summary.reworkPct ?? 0}%`,
      detail: `返工 Token ${summary.reworkTokens}（占 Worker ${summary.reworkTokensPct ?? 0}%）；不含首次开发、复审与同步，重复调用不直接判为浪费。`
    })
  }
  if (summary.workerTokens > 0) {
    const top = requirements.reduce<OverviewRequirement | null>((best, req) => {
      if (req.workerTokens <= 0) return best
      if (!best || req.workerTokens > best.workerTokens) return req
      return best
    }, null)
    if (top) {
      const share = round1((top.workerTokens / summary.workerTokens) * 100)
      hints.push({
        id: `hint:token-top:${top.specKey}`,
        kind: 'token_top',
        severity: 'info',
        text: `Token 最高：${top.shortLabel}（${top.workerTokens}，占项目 ${share}%）`,
        detail: `窗口内 Worker Token 合计 ${summary.workerTokens}；协调者另计 ${summary.coordinatorTokens}。`,
        specKey: top.specKey
      })
    }
  }
  if (!opts.isEmpty && requirements.length > 0 && !opts.hasActivityInWindow) {
    hints.push({
      id: 'hint:no-activity',
      kind: 'no_activity',
      severity: 'info',
      text: '所选窗口内暂无派发或完成记录',
      detail: '可切换时间窗口查看更多本地记录；筛选与浏览不会触发模型请求。'
    })
  }
  return hints
}

function buildTrend(opts: {
  range: TimelineRange
  tz: string
  nowSec: number
  windowStart: number | null
  windowEnd: number | null
  dispatchIds: Iterable<string>
  dispatches: Iterable<LocalDispatchRecord>
  reworkDispatchIds: Set<string>
  tokenResult: TokenCollectionResult
  completions: number[]
}): OverviewTrendPoint[] {
  const { tz, windowStart, windowEnd, range } = opts
  const singleHour = range === '1h' && windowStart !== null && windowEnd !== null
  const bucketKeyFor = (ts: number): string => (singleHour ? '1h' : dayKey(ts, tz))

  const eventTotals = new Map<string, number>()
  const seenEvents = new Set<string>()
  for (const id of opts.dispatchIds) {
    const metric = opts.tokenResult.byDispatch.get(id)
    if (!metric || !metric.events) continue
    metric.events.forEach((ev, idx) => {
      const dedupeKey = `${metric.sessionId}:${ev.key ?? `idx:${idx}`}`
      if (seenEvents.has(dedupeKey)) return
      seenEvents.add(dedupeKey)
      if (ev.t === null || !inWindow(ev.t, windowStart, windowEnd)) return
      const key = bucketKeyFor(ev.t)
      const total = ev.input + ev.output + ev.cacheRead + ev.cacheWrite
      eventTotals.set(key, (eventTotals.get(key) ?? 0) + total)
    })
  }

  const completionCounts = new Map<string, number>()
  for (const ts of opts.completions) {
    if (!inWindow(ts, windowStart, windowEnd)) continue
    const key = bucketKeyFor(ts)
    completionCounts.set(key, (completionCounts.get(key) ?? 0) + 1)
  }

  const reworkIntervals: Array<{ start: number; end: number }> = []
  const seenDispatches = new Set<string>()
  for (const d of opts.dispatches) {
    if (!opts.reworkDispatchIds.has(d.dispatchId)) continue
    if (seenDispatches.has(d.dispatchId)) continue
    seenDispatches.add(d.dispatchId)
    const norm = normalizeDispatchTime(toTimedDispatchInput(d, true, 'rework'), opts.nowSec)
    if (norm.start === null || norm.end === null || norm.end <= norm.start) continue
    const start = windowStart !== null ? Math.max(norm.start, windowStart) : norm.start
    const end = windowEnd !== null ? Math.min(norm.end, windowEnd) : norm.end
    if (end > start) reworkIntervals.push({ start, end })
  }

  let keys: string[]
  if (singleHour) {
    keys = ['1h']
  } else if (windowStart !== null && windowEnd !== null) {
    keys = iterateDayKeys(dayKey(windowStart, tz), dayKey(windowEnd - 1, tz))
  } else {
    const keySet = new Set<string>([...eventTotals.keys(), ...completionCounts.keys()])
    for (const iv of reworkIntervals) {
      for (const k of dayKeysBetweenKeys(dayKey(iv.start, tz), dayKey(iv.end - 1, tz))) keySet.add(k)
    }
    keys = [...keySet].sort()
  }

  const buckets = new Map<string, OverviewTrendPoint>()
  for (const key of keys) {
    const startSec = singleHour ? (windowStart as number) : dayStartSec(key, tz)
    const endSec = singleHour
      ? (windowEnd as number)
      : dayStartSec(nextDayKey(key), tz)
    const clippedStart = windowStart !== null ? Math.max(startSec, windowStart) : startSec
    const clippedEnd = windowEnd !== null ? Math.min(endSec, windowEnd) : endSec
    buckets.set(key, {
      key,
      startSec: clippedStart,
      endSec: clippedEnd,
      label: singleHour ? '最近 1 小时' : key.slice(5),
      completed: completionCounts.get(key) ?? 0,
      tokens: eventTotals.get(key) ?? 0,
      reworkSec: 0
    })
  }

  const reworkRanges = new Map<string, Array<{ start: number; end: number }>>()
  for (const iv of reworkIntervals) {
    for (const b of buckets.values()) {
      const start = Math.max(iv.start, b.startSec)
      const end = Math.min(iv.end, b.endSec)
      if (end <= start) continue
      const arr = reworkRanges.get(b.key) ?? []
      arr.push({ start, end })
      reworkRanges.set(b.key, arr)
    }
  }
  for (const [key, ranges] of reworkRanges) {
    const b = buckets.get(key)
    if (!b) continue
    b.reworkSec = Math.round(unionSeconds(mergeRanges(ranges)))
  }

  return [...buckets.values()].sort((a, b) => a.startSec - b.startSec)
}
