import { forSpec } from './attribution.ts'
// Fixed-scope snapshot builder: resolves requirement / Run / task / dispatch scope from the
// already-computed dashboard, bundle and token result, then produces the sanitized, deterministic
// summary + task relations + per-turn usage that the panel RPC and the read-only CLI both read
// back from the private SQLite index.

import { createHash } from 'node:crypto'
import { round1 } from './stats.mjs'
import { hashId } from './traceUtils.mjs'
import type { GhRepoGraph } from './githubSync.ts'
import { parseTsSec, type LocalDispatchRecord, type LocalRunsBundle, type LocalTaskRecord } from './localOrchestration.ts'
import { sanitizeSingleLine } from './textSanitize.mjs'
import { classifyStep, compileReworkRegex, type StepClassification } from './projection.ts'
import {
  SNAPSHOT_RULES_VERSION,
  SNAPSHOT_SCHEMA_VERSION,
  type CoordinatorUsageLedger,
  type DispatchClassification,
  type DashboardPayload,
  type DispatchReasonCode,
  type DispatchWorkload,
  type DurationKey,
  type NamedDuration,
  type NodeStatus,
  type PluginSettings,
  type RequirementTimeMetrics,
  type SnapshotEvidenceBindingRow,
  type SnapshotMissingReason,
  type SnapshotResolvedScope,
  type SnapshotScopeRequest,
  type SnapshotSequenceCore,
  type SnapshotSummaryData,
  type SnapshotTaskDependency,
  type SnapshotTaskDispatch,
  type SnapshotProviderCoverage,
  type SnapshotTaskItem,
  type SnapshotTraceEvent,
  type SnapshotTraceGap,
  type SnapshotTraceSessionRecord,
  type SnapshotTurnItem,
  type SnapshotWorkerRunUsage,
  type TimeMetrics,
  type TimelineRange,
  type TimelineTokenUsage,
  type TokenProvenance
} from './protocol.ts'
import { computeCoordinatorLedger } from './coordinatorUsage.ts'
import { projectTimeline } from './timeline.ts'
import {
  computeRequirementDurations,
  computeTimeMetrics,
  normalizeDispatchTime,
  toTimedDispatchInput,
  windowForRange,
  type TimedDispatchInput
} from './timeStats.ts'
import {
  type DispatchTokenMetric,
  type SessionTraceSource,
  type TokenCollectionResult,
  type TokenEvent
} from './tokenTailer.ts'
import { computeTimelineTokenUsage } from './tokenUsage.ts'
import { buildTraceIndex } from './traceEvidence.ts'
import { buildWaterfallView, type WaterfallBuildResult } from './waterfall.ts'
import { buildCommunicationSequence } from './communicationSequence.ts'
import { projectTaskQuality, type TaskQualityProjection } from './quality.ts'

/** Redact secrets and local absolute paths from any string that could reach the private index. */
export function sanitizeSnapshotText(raw: unknown, maxLen = 120): string {
  return sanitizeSingleLine(raw, maxLen)
}

function safeId(raw: unknown, maxLen = 160): string {
  const text = sanitizeSnapshotText(raw, maxLen)
  return text || 'unknown'
}

function safeToken(raw: unknown, fallback: string, maxLen = 80): string {
  const text = sanitizeSnapshotText(raw, maxLen)
  return text || fallback
}

export function resolveSnapshotTimezone(input?: string | null): string {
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


function nodeStatusOf(raw: string): NodeStatus {
  if (raw === 'completed') return 'completed'
  if (raw === 'failed') return 'failed'
  if (raw === 'dispatched' || raw === 'in_progress') return 'in_progress'
  if (raw === 'ready') return 'ready'
  if (raw === 'blocked') return 'blocked'
  return 'pending'
}

function durationLabels(): Record<DurationKey, string> {
  return {
    delivery: '交付历时',
    processing: 'Agent 处理历时',
    orchestration: '编排历时',
    execution: '执行历时'
  }
}

function missingDuration(key: DurationKey, reason: string, startLabel: string, endLabel: string): NamedDuration {
  return {
    key,
    label: durationLabels()[key],
    start: null,
    end: null,
    startLabel,
    endLabel,
    durationSec: null,
    state: 'missing',
    asOf: null,
    reason
  }
}

function overrideNonExecutionDurations(
  durations: RequirementTimeMetrics,
  reason: string
): RequirementTimeMetrics {
  const delivery = missingDuration('delivery', reason, '提出', '验收')
  const processing = missingDuration('processing', reason, '开始处理', '最后完成处理')
  const orchestration = missingDuration('orchestration', reason, '首个 Run 创建', '所有任务确认完成')
  return {
    ...durations,
    primaryKey: durations.durations.execution.durationSec !== null ? 'execution' : null,
    durations: {
      ...durations.durations,
      delivery,
      processing,
      orchestration
    },
    boundaries: durations.boundaries.map((b) => {
      if (b.key === 'proposed' || b.key === 'processingStart' || b.key === 'runCreated') {
        return { ...b, at: null, missingReason: reason }
      }
      return b
    })
  }
}


function turnEventTotal(ev: TokenEvent): number {
  return ev.input + ev.output + ev.cacheRead + ev.cacheWrite
}

type ScopeEntities = {
  scope: SnapshotResolvedScope
  tasks: LocalTaskRecord[]
  dispatches: LocalDispatchRecord[]
}

function allTasksById(bundle: LocalRunsBundle): Map<string, LocalTaskRecord> {
  const byId = new Map<string, LocalTaskRecord>()
  for (const tasks of bundle.tasksByRun.values()) {
    for (const t of tasks) if (!byId.has(t.id)) byId.set(t.id, t)
  }
  return byId
}

function resolveScopeEntities(opts: {
  request: SnapshotScopeRequest
  dashboard: DashboardPayload
  bundle: LocalRunsBundle
  range: TimelineRange
  windowStart: number | null
  windowEnd: number | null
}): ScopeEntities {
  const { request, dashboard, bundle, range, windowStart, windowEnd } = opts
  const base = {
    entityKind: request.entityKind ?? dashboard.entityKind ?? null,
    botName: request.botName ?? dashboard.botName ?? null,
    projectKey: request.projectKey ?? dashboard.projectKey ?? null,
    range,
    windowStart,
    windowEnd
  }
  const dedupeDispatches = (list: LocalDispatchRecord[]): LocalDispatchRecord[] => {
    const seen = new Set<string>()
    const out: LocalDispatchRecord[] = []
    for (const d of list) {
      if (!d.dispatchId || seen.has(d.dispatchId)) continue
      seen.add(d.dispatchId)
      out.push(d)
    }
    return out
  }
  const sortTasks = (list: LocalTaskRecord[]): LocalTaskRecord[] =>
    list.slice().sort((a, b) => {
      const ra = a.runId.localeCompare(b.runId)
      if (ra !== 0) return ra
      const ta = parseTsSec(a.createdAt) ?? Number.POSITIVE_INFINITY
      const tb = parseTsSec(b.createdAt) ?? Number.POSITIVE_INFINITY
      if (ta !== tb) return ta - tb
      return a.id.localeCompare(b.id)
    })
  const sortedUnique = (list: string[]): string[] => [...new Set(list.filter(Boolean))].sort()

  if (request.kind === 'project') {
    const specs = dashboard.specs
    const runIds = sortedUnique(
      specs.flatMap((s) => [s.currentRunId ?? '', ...s.historicalRunIds])
    )
    const tasks = sortTasks(runIds.flatMap((rid) => bundle.tasksByRun.get(rid) ?? []))
    const dispatches = dedupeDispatches(runIds.flatMap((rid) => bundle.dispatchesByRun.get(rid) ?? []))
      .sort((a, b) => a.dispatchId.localeCompare(b.dispatchId))
    const includedRequirements = specs.map((s) => ({
      kind: 'requirement' as const,
      id: safeId(s.specKey),
      label: safeId(s.shortLabel || s.title || s.specKey, 80)
    }))
    const includedRuns = runIds.map((rid) => {
      const run = bundle.runs.get(rid)
      return {
        kind: 'run' as const,
        id: safeId(rid),
        label: safeId(run?.objective || `Run ${rid}`, 80)
      }
    })
    const entityKind = base.entityKind ?? dashboard.entityKind ?? 'bot'
    const entityName = entityKind === 'project' ? base.projectKey || '当前项目' : base.botName || '当前 Bot'
    const labels = includedRequirements.slice(0, 3).map((r) => r.label).join('、')
    const suffix = includedRequirements.length > 0 ? `：${labels}${includedRequirements.length > 3 ? ' 等' : ''}` : ''
    return {
      scope: {
        ...base,
        kind: 'project',
        label: safeId(`项目 ${entityName} · 纳入 ${includedRequirements.length} 个需求${suffix}`, 80),
        specKey: null,
        runId: null,
        taskId: null,
        dispatchId: null,
        runIds,
        taskIds: sortedUnique(tasks.map((t) => t.id)),
        dispatchIds: sortedUnique(dispatches.map((d) => d.dispatchId)),
        included: [...includedRequirements, ...includedRuns]
      },
      tasks,
      dispatches
    }
  }

  if (request.kind === 'requirement') {
    // Never substitute another requirement when the caller has no valid specKey:
    // an explicit stale specKey below fails with scope_not_found, and an absent
    // specKey must fail instead of silently selecting the only spec on the board.
    const specKey = request.specKey || null
    if (!specKey) {
      const err = new Error('选定需求范围需要 specKey') as Error & { code: string }
      err.code = 'invalid_params'
      throw err
    }
    const spec = dashboard.specs.find((s) => s.specKey === specKey)
    if (!spec) {
      const err = new Error(`未找到需求 Spec：${safeId(specKey)}`) as Error & { code: string }
      err.code = 'scope_not_found'
      throw err
    }
    const runIds = sortedUnique([spec.currentRunId ?? '', ...spec.historicalRunIds])
    const tasks = sortTasks(runIds.flatMap((rid) => bundle.tasksByRun.get(rid) ?? []))
    const dispatches = dedupeDispatches(runIds.flatMap((rid) => bundle.dispatchesByRun.get(rid) ?? []))
      .sort((a, b) => a.dispatchId.localeCompare(b.dispatchId))
    return {
      scope: {
        ...base,
        kind: 'requirement',
        label: safeId(spec.shortLabel || spec.title || specKey, 80),
        specKey: safeId(specKey),
        runId: null,
        taskId: null,
        dispatchId: null,
        runIds,
        taskIds: sortedUnique(tasks.map((t) => t.id)),
        dispatchIds: sortedUnique(dispatches.map((d) => d.dispatchId))
      },
      tasks,
      dispatches
    }
  }

  if (request.kind === 'run') {
    const runId = request.runId || dashboard.selectedRunId || null
    if (!runId) {
      const err = new Error('选定 Run 范围需要 runId') as Error & { code: string }
      err.code = 'invalid_params'
      throw err
    }
    const run = bundle.runs.get(runId)
    if (!run && !dashboard.specs.some((s) => s.currentRunId === runId || s.historicalRunIds.includes(runId) || s.specKey === `run:${runId}`)) {
      const err = new Error(`未找到 Run：${safeId(runId)}`) as Error & { code: string }
      err.code = 'scope_not_found'
      throw err
    }
    const tasks = sortTasks(bundle.tasksByRun.get(runId) ?? [])
    const dispatches = dedupeDispatches(bundle.dispatchesByRun.get(runId) ?? []).sort((a, b) => a.dispatchId.localeCompare(b.dispatchId))
    return {
      scope: {
        ...base,
        kind: 'run',
        label: safeId(`Run ${runId}`, 80),
        specKey: null,
        runId: safeId(runId),
        taskId: null,
        dispatchId: null,
        runIds: [safeId(runId)],
        taskIds: sortedUnique(tasks.map((t) => t.id)),
        dispatchIds: sortedUnique(dispatches.map((d) => d.dispatchId))
      },
      tasks,
      dispatches
    }
  }

  if (request.kind === 'task') {
    const taskId = request.taskId || null
    if (!taskId) {
      const err = new Error('选定任务范围需要 taskId') as Error & { code: string }
      err.code = 'invalid_params'
      throw err
    }
    let task: LocalTaskRecord | null = null
    if (request.runId) {
      task = (bundle.tasksByRun.get(request.runId) ?? []).find((t) => t.id === taskId) ?? null
    }
    if (!task && !request.runId) {
      for (const tasks of bundle.tasksByRun.values()) {
        const hit = tasks.find((t) => t.id === taskId)
        if (hit) {
          task = hit
          break
        }
      }
    }
    if (!task) {
      const err = new Error(`未找到任务：${safeId(taskId)}`) as Error & { code: string }
      err.code = 'scope_not_found'
      throw err
    }
    const runId = task.runId
    const dispatches = dedupeDispatches(
      bundle.dispatchesByTask.get(task.id) ?? (bundle.dispatchesByRun.get(runId) ?? []).filter((d) => d.taskId === task!.id)
    ).sort((a, b) => a.dispatchId.localeCompare(b.dispatchId))
    return {
      scope: {
        ...base,
        kind: 'task',
        label: safeId(task.title || task.id, 80),
        specKey: request.specKey ? safeId(request.specKey) : null,
        runId: safeId(runId),
        taskId: safeId(task.id),
        dispatchId: null,
        runIds: [safeId(runId)],
        taskIds: [safeId(task.id)],
        dispatchIds: sortedUnique(dispatches.map((d) => d.dispatchId))
      },
      tasks: [task],
      dispatches
    }
  }

  if (request.kind === 'selection') {
    const start = typeof request.windowStart === 'number' && Number.isFinite(request.windowStart) ? request.windowStart : null
    const end = typeof request.windowEnd === 'number' && Number.isFinite(request.windowEnd) ? request.windowEnd : null
    if (start === null || end === null || start >= end) {
      const err = new Error('时间选区需要有效的 windowStart 与 windowEnd，且起点必须早于终点') as Error & { code: string }
      err.code = 'invalid_params'
      throw err
    }
    let runIds: string[] = []
    if (request.runId && request.runId.trim()) {
      runIds = [request.runId.trim()]
    } else if (request.specKey && request.specKey.trim()) {
      const spec = dashboard.specs.find((s) => s.specKey === request.specKey)
      if (!spec) {
        const err = new Error(`未找到需求 Spec：${safeId(request.specKey)}`) as Error & { code: string }
        err.code = 'scope_not_found'
        throw err
      }
      runIds = [spec.currentRunId ?? '', ...spec.historicalRunIds]
    } else {
      for (const spec of dashboard.specs) {
        if (spec.currentRunId) runIds.push(spec.currentRunId)
        runIds.push(...spec.historicalRunIds)
      }
      if (runIds.length === 0) runIds = [...bundle.runs.keys()]
    }
    runIds = sortedUnique(runIds)
    const tasks = sortTasks(runIds.flatMap((rid) => bundle.tasksByRun.get(rid) ?? []))
    const dispatches = dedupeDispatches(runIds.flatMap((rid) => bundle.dispatchesByRun.get(rid) ?? []))
      .sort((a, b) => a.dispatchId.localeCompare(b.dispatchId))
    const liteIso = (sec: number): string => new Date(sec * 1000).toISOString().slice(0, 19).replace('T', ' ')
    return {
      scope: {
        ...base,
        kind: 'selection',
        label: safeId(`时间选区 ${liteIso(start)}–${liteIso(end)}Z`, 80),
        specKey: request.specKey ? safeId(request.specKey) : null,
        runId: request.runId ? safeId(request.runId) : null,
        taskId: null,
        dispatchId: null,
        runIds,
        taskIds: sortedUnique(tasks.map((t) => t.id)),
        dispatchIds: sortedUnique(dispatches.map((d) => d.dispatchId)),
        selection: { start, end }
      },
      tasks,
      dispatches
    }
  }

  const dispatchId = request.dispatchId || null
  if (!dispatchId) {
    const err = new Error('选定派发范围需要 dispatchId') as Error & { code: string }
    err.code = 'invalid_params'
    throw err
  }
  const dispatch =
    bundle.allDispatches.find((d) => d.dispatchId === dispatchId) ??
    [...bundle.dispatchesByRun.values()].flat().find((d) => d.dispatchId === dispatchId) ??
    null
  if (!dispatch || (request.runId && request.runId !== dispatch.runId) || (request.taskId && request.taskId !== dispatch.taskId)) {
    const err = new Error(`未找到派发：${safeId(dispatchId)}`) as Error & { code: string }
    err.code = 'scope_not_found'
    throw err
  }
  const runId = dispatch.runId ?? request.runId ?? null
  const allById = allTasksById(bundle)
  const task = dispatch.taskId ? allById.get(dispatch.taskId) ?? null : null
  const dispatches = [dispatch]
  return {
    scope: {
      ...base,
      kind: 'dispatch',
      label: safeId(`派发 ${dispatchId}`, 80),
      specKey: request.specKey ? safeId(request.specKey) : null,
      runId: runId ? safeId(runId) : null,
      taskId: task ? safeId(task.id) : null,
      dispatchId: safeId(dispatchId),
      runIds: runId ? [safeId(runId)] : [],
      taskIds: task ? [safeId(task.id)] : [],
      dispatchIds: [safeId(dispatch.dispatchId)]
    },
    tasks: task ? [task] : [],
    dispatches
  }
}

function buildWorkerByRun(opts: {
  scope: SnapshotResolvedScope
  dispatches: LocalDispatchRecord[]
  tokenResult: TokenCollectionResult
  windowStart: number | null
  windowEnd: number | null
}): SnapshotWorkerRunUsage[] {
  const out: SnapshotWorkerRunUsage[] = []
  for (const runId of opts.scope.runIds) {
    const ids = opts.dispatches.filter((d) => d.runId === runId).map((d) => d.dispatchId)
    const usage = computeTimelineTokenUsage(opts.tokenResult, {
      dispatchIds: ids,
      windowStart: opts.windowStart,
      windowEnd: opts.windowEnd
    })
    out.push({
      runId,
      input: usage.bucket.input,
      output: usage.bucket.output,
      cacheRead: usage.bucket.cacheRead,
      cacheWrite: usage.bucket.cacheWrite,
      total: usage.bucket.total,
      turns: usage.bucket.turns,
      status: usage.status,
      dispatchMissing: usage.coverage.dispatchMissing,
      dispatchSummaryOnly: usage.coverage.dispatchSummaryOnly
    })
  }
  return out
}

type BuildContext = {
  /** Worker-selected subset of a frozen diagnosis. Never accepted from panel input. */
  collaborationWindow?: { start: number | null; end: number; label: string }
  scope: SnapshotScopeRequest
  dashboard: DashboardPayload
  bundle: LocalRunsBundle
  tokenResult: TokenCollectionResult
  ghGraph: GhRepoGraph | null
  settings: PluginSettings
  nowSec: number
  timezone?: string | null
  /** 解析范围后才读取关联的会话，避免把整个项目混入单个需求的时序。 */
  readTraceSources?: (sessionIds: string[]) => Map<string, SessionTraceSource>
}

/** Build the complete fixed-scope snapshot payload without touching SQLite. */
export function buildSnapshotData(opts: BuildContext): {
  scope: SnapshotResolvedScope
  tz: string
  asOf: number
  asOfIso: string
  dataAt: string
  dataVersion: string
  summary: SnapshotSummaryData
  tasks: SnapshotTaskItem[]
  turns: SnapshotTurnItem[]
  trace: SnapshotTraceEvent[]
  traceGaps: SnapshotTraceGap[]
  evidence: SnapshotEvidenceBindingRow[]
  traceSessions: SnapshotTraceSessionRecord[]
  traceCoverage: SnapshotProviderCoverage[]
  waterfall: WaterfallBuildResult
  sequence: SnapshotSequenceCore
} {
  const request = opts.scope
  const nowSec = opts.collaborationWindow ? opts.nowSec : Math.round(opts.nowSec)
  const range: TimelineRange =
    request.range === '1h' || request.range === '7d' || request.range === '30d' ? request.range : 'all'
  const { start: windowStart, end: windowEnd } = opts.collaborationWindow ?? windowForRange(range, nowSec)
  const tz = resolveSnapshotTimezone(request.timezone)
  const asOfIso = new Date(nowSec * 1000).toISOString()
  const dataAt = opts.tokenResult.collectedAt || opts.dashboard.freshness?.tokensAt || opts.dashboard.freshness?.localAt || asOfIso

  if (request.specKey && request.kind !== 'project' && request.kind !== 'run') {
    const spec = opts.dashboard.specs.find(s => s.specKey === request.specKey)
    if (!spec || (request.runId && ![spec.currentRunId, ...spec.historicalRunIds].includes(request.runId))) {
      throw Object.assign(new Error('未找到需求或指定的 Run 不属于该需求'), { code: 'scope_not_found' })
    }
    opts = {
      ...opts,
      bundle: forSpec(opts.bundle, request.specKey),
      dashboard: { ...opts.dashboard, specs: [spec] }
    }
  }
  const entities = resolveScopeEntities({
    request,
    dashboard: opts.dashboard,
    bundle: opts.bundle,
    range,
    windowStart,
    windowEnd
  })
  const { scope, tasks, dispatches } = entities
  if (opts.collaborationWindow) {
    scope.label = opts.collaborationWindow.label
    scope.windowStart = windowStart
    scope.windowEnd = windowEnd
  }
  const runIds = scope.runIds
  const dispatchIds = dispatches.map((d) => d.dispatchId)

  const reworkRegex = compileReworkRegex(opts.settings.reworkPattern)
  const taskClassByKey = new Map<string, StepClassification>()
  const dispatchClassById = new Map<string, DispatchClassification>()
  const classifyTask = (task: LocalTaskRecord, list: LocalDispatchRecord[]): StepClassification => {
    const key = `${task.runId}::${task.id}`
    const cached = taskClassByKey.get(key)
    if (cached) return cached
    const ds = list.length > 0 ? list : opts.bundle.dispatchesByTask.get(task.id) ?? []
    const turnsByDispatch = new Map<string, number>()
    let turns = 0
    for (const d of ds) {
      const metric = opts.tokenResult.byDispatch.get(d.dispatchId)
      if (metric) {
        turnsByDispatch.set(d.dispatchId, metric.usage.turns)
        turns += metric.usage.turns
      }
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
    taskClassByKey.set(key, cls)
    for (const c of cls.dispatchClasses) {
      if (c.dispatchId) dispatchClassById.set(c.dispatchId, c)
    }
    return cls
  }
  for (const task of tasks) classifyTask(task, dispatches.filter((d) => d.taskId === task.id))
  // Any dispatch in scope without a task still gets a deterministic fallback class.
  for (const d of dispatches) {
    if (!dispatchClassById.has(d.dispatchId)) {
      dispatchClassById.set(d.dispatchId, {
        dispatchId: d.dispatchId,
        workload: 'unknown',
        category: 'unclassified',
        isRework: false,
        reasonCode: 'unclassified',
        reason: '缺少对应任务记录，无法分类',
        signals: []
      })
    }
  }

  const timedInputs: TimedDispatchInput[] = dispatches.map((d) => {
    const cls = dispatchClassById.get(d.dispatchId)
    const workload = cls?.workload ?? 'unknown'
    return toTimedDispatchInput(d, Boolean(cls?.isRework), workload)
  })

  const timeline =
    scope.kind === 'requirement'
      ? projectTimeline({
          dashboard: opts.dashboard,
          bundle: opts.bundle,
          tokenResult: opts.tokenResult,
          ghGraph: opts.ghGraph,
          settings: opts.settings,
          range,
          nowSec
        })
      : null
  const lane = timeline && scope.specKey ? timeline.lanes.find((l) => l.specKey === scope.specKey) ?? null : null

  let durations: RequirementTimeMetrics
  if (scope.kind === 'requirement' && lane?.durations) {
    durations = lane.durations
  } else if (scope.kind === 'requirement') {
    const spec = opts.dashboard.specs.find((s) => s.specKey === scope.specKey)
    durations = computeRequirementDurations({
      scope: 'requirement',
      evidence: spec?.timeEvidence,
      runCreatedAts: runIds.map((rid) => opts.bundle.runs.get(rid)?.createdAt ?? null),
      taskCompletedAts: tasks.map((t) => t.completedAt),
      dispatches: timedInputs,
      nowSec,
      windowStart,
      windowEnd
    })
  } else if (scope.kind === 'run') {
    durations = computeRequirementDurations({
      scope: 'run',
      runCreatedAts: runIds.map((rid) => opts.bundle.runs.get(rid)?.createdAt ?? null),
      taskCompletedAts: tasks.map((t) => t.completedAt),
      dispatches: timedInputs,
      nowSec,
      windowStart,
      windowEnd
    })
  } else if (scope.kind === 'selection' || scope.kind === 'project') {
    const base = computeRequirementDurations({
      scope: 'run',
      runCreatedAts: runIds.map((rid) => opts.bundle.runs.get(rid)?.createdAt ?? null),
      taskCompletedAts: tasks.map((t) => t.completedAt),
      dispatches: timedInputs,
      nowSec,
      windowStart,
      windowEnd
    })
    durations = overrideNonExecutionDurations(
      base,
      scope.kind === 'selection'
        ? '时间选区范围不包含需求提出、验收与编排起点记录'
        : '项目范围不包含单一需求的提出、验收与处理起点记录'
    )
  } else {
    const base = computeRequirementDurations({
      scope: 'run',
      runCreatedAts: [],
      taskCompletedAts: scope.kind === 'task' ? tasks.map((t) => t.completedAt) : [],
      dispatches: timedInputs,
      nowSec,
      windowStart,
      windowEnd
    })
    durations = overrideNonExecutionDurations(
      base,
      scope.kind === 'task'
        ? '任务范围不包含需求提出、验收与编排起点记录'
        : '派发范围不包含需求提出、验收与编排起点记录'
    )
  }

  const execution: TimeMetrics =
    scope.kind === 'requirement' && lane
      ? lane.metrics
      : computeTimeMetrics(timedInputs, { nowSec, windowStart, windowEnd })

  const worker: TimelineTokenUsage =
    scope.kind === 'requirement' && lane?.tokens
      ? lane.tokens
      : computeTimelineTokenUsage(opts.tokenResult, {
          dispatchIds,
          windowStart,
          windowEnd
        })

  const coordinator: CoordinatorUsageLedger | null =
    !opts.collaborationWindow && (scope.kind === 'requirement' || scope.kind === 'run' || scope.kind === 'project')
      ? scope.kind === 'requirement' && lane?.coordinator
        ? lane.coordinator
        : computeCoordinatorLedger(opts.tokenResult, {
            runIds,
            workerTotal: worker.bucket.total,
            windowStart,
            windowEnd,
            asOf: nowSec
          })
      : null

  const workerByRun = buildWorkerByRun({
    scope,
    dispatches,
    tokenResult: opts.tokenResult,
    windowStart,
    windowEnd
  })

  let reworkTokens = 0
  for (const d of dispatches) {
    const cls = dispatchClassById.get(d.dispatchId)
    if (!cls?.isRework) continue
    reworkTokens += computeTimelineTokenUsage(opts.tokenResult, {
      dispatchIds: [d.dispatchId],
      windowStart,
      windowEnd
    }).bucket.total
  }
  const workerTotal = worker.bucket.total
  const coordinatorTotal = coordinator?.bucket.total ?? 0
  const combinedTotal = workerTotal + coordinatorTotal
  const reworkTokensPct = workerTotal > 0 ? round1((reworkTokens / workerTotal) * 100) : null

  const allById = allTasksById(opts.bundle)
  const qualityByTaskKey = new Map<string, TaskQualityProjection>()
  for (const spec of opts.dashboard.specs) {
    const specRunIds = [spec.currentRunId, ...spec.historicalRunIds].filter((x): x is string => Boolean(x))
    const bundle = forSpec(opts.bundle, spec.specKey)
    const specTasks = specRunIds.flatMap((rid) => bundle.tasksByRun.get(rid) ?? [])
    const projected = projectTaskQuality({
      lane: spec,
      tasks: specTasks,
      bundle,
      tokenResult: opts.tokenResult,
      ghGraph: opts.ghGraph,
      settings: opts.settings
    })
    for (const [key, value] of projected) {
      if (!qualityByTaskKey.has(key)) qualityByTaskKey.set(key, value)
    }
  }
  const taskItems: SnapshotTaskItem[] = tasks.map((task) => {
    const cls = classifyTask(task, dispatches.filter((d) => d.taskId === task.id))
    const taskDispatches = dispatches
      .filter((d) => d.taskId === task.id)
      .slice()
      .sort((a, b) => (a.startTs ?? Number.POSITIVE_INFINITY) - (b.startTs ?? Number.POSITIVE_INFINITY) || a.dispatchId.localeCompare(b.dispatchId))
    const dispatchItems: SnapshotTaskDispatch[] = taskDispatches.map((d) => {
      const metric = opts.tokenResult.byDispatch.get(d.dispatchId)
      const dc = dispatchClassById.get(d.dispatchId)
      const workload = dc?.workload ?? 'unknown'
      const norm = normalizeDispatchTime(toTimedDispatchInput(d, Boolean(dc?.isRework), workload), nowSec)
      const usage = computeTimelineTokenUsage(opts.tokenResult, {
        dispatchIds: [d.dispatchId],
        windowStart,
        windowEnd
      })
      const tokenDetail: 'events' | 'summary_only' | 'missing' =
        !metric || metric.detail === 'missing' || metric.provenance === 'unknown_missing'
          ? 'missing'
          : metric.detail === 'summary_only' || !Array.isArray(metric.events)
            ? 'summary_only'
            : 'events'
      const sessionId = metric?.sessionId ?? d.assigneeSessionId ?? ''
      const tokenEvents =
        tokenDetail === 'events'
          ? (metric?.events ?? []).map((ev, idx) => ({
              key: hashId(`event|${sessionId}|${ev.key ?? `idx:${idx}`}`),
              t: ev.t,
              input: ev.input,
              output: ev.output,
              cacheRead: ev.cacheRead,
              cacheWrite: ev.cacheWrite
            }))
          : []
      let missingReason: string | null = null
      if (!metric) missingReason = '缺少可用日志或会话记录，用量未知'
      else if (metric.detail === 'missing' || metric.provenance === 'unknown_missing') missingReason = '缺少可用日志或会话记录，用量未知'
      else if (metric.detail === 'summary_only') missingReason = '会话仅有汇总用量，缺少逐轮明细'
      else if (!metric.events || metric.events.length === 0) missingReason = usage.bucket.turns === 0 ? '缺少逐轮用量事件' : null
      return {
        dispatchId: safeId(d.dispatchId),
        ...(d.attribution ? { attribution: d.attribution } : {}),
        status: safeToken(d.status, 'unknown', 40),
        provider: safeToken(metric?.provider, 'unknown', 40),
        model: safeToken(metric?.model ?? d.dockModel, 'unknown', 80),
        provenance: metric?.provenance ?? 'unknown_missing',
        startTs: norm.start !== null ? Math.round(norm.start) : null,
        endTs: norm.end !== null ? Math.round(norm.end) : null,
        durationSec: metric?.durationSec ?? null,
        retryOf: d.retryOfDispatchId ? safeId(d.retryOfDispatchId) : null,
        followUpOf: d.followUpOfDispatchId ? safeId(d.followUpOfDispatchId) : null,
        workload,
        isRework: Boolean(dc?.isRework),
        reasonCode: (dc?.reasonCode ?? 'unclassified') as DispatchReasonCode,
        reason: safeToken(dc?.reason, '无法分类', 200),
        tokens: usage.bucket,
        turns: usage.bucket.turns,
        missingReason,
        sessionKey: sessionId ? hashId(`session|${sessionId}`) : null,
        tokenDetail,
        tokenEvents
      }
    })
    const taskKeyRaw = `${task.runId}::${task.id}`
    const taskQuality = qualityByTaskKey.get(taskKeyRaw) ?? null
    const deps: SnapshotTaskDependency[] = task.deps.map((ref) => {
      const hit = allById.get(ref)
      return {
        ref: safeId(ref),
        resolved: Boolean(hit),
        taskKey: hit ? `${safeId(hit.runId)}::${safeId(hit.id)}` : null,
        runId: hit ? safeId(hit.runId) : null,
        crossRun: Boolean(hit && hit.runId !== task.runId)
      }
    })
    return {
      taskKey: `${safeId(task.runId)}::${safeId(task.id)}`,
      runId: safeId(task.runId),
      taskId: safeId(task.id),
      label: safeId(task.title || task.id, 80),
      status: safeToken(task.status, 'unknown', 40),
      nodeStatus: nodeStatusOf(task.status),
      taskType: cls.category,
      qualityUnitKey: taskQuality?.unitKey ?? null,
      qualityFirstResult: taskQuality?.firstResult ?? null,
      qualityFirstPass: taskQuality?.firstPass ?? null,
      qualityReopened: taskQuality?.reopened ?? null,
      qualityReopenNote: taskQuality?.reopenNote ?? null,
      deps,
      parentId: task.parentId ? safeId(task.parentId) : null,
      createdAt: parseTsSec(task.createdAt),
      completedAt: parseTsSec(task.completedAt),
      isRework: cls.isRework,
      workload: cls.workload,
      classificationBasis: safeToken(cls.basis, '无法分类', 240),
      tokens: computeTimelineTokenUsage(opts.tokenResult, {
        dispatchIds: taskDispatches.map((d) => d.dispatchId),
        windowStart,
        windowEnd
      }),
      dispatches: dispatchItems
    }
  })

  const turns: SnapshotTurnItem[] = []
  const seenTurnIds = new Set<string>()
  const pushTurn = (turn: SnapshotTurnItem): void => {
    if (seenTurnIds.has(turn.turnId)) return
    seenTurnIds.add(turn.turnId)
    turns.push(turn)
  }
  const inWindow = (t: number | null, keepUntimed: boolean): boolean => {
    if (windowStart === null && windowEnd === null) return true
    if (t === null) return keepUntimed
    return (windowStart === null || t >= windowStart) && (windowEnd === null || t < windowEnd)
  }
  const buildWorkerTurns = (metric: DispatchTokenMetric, d: LocalDispatchRecord): void => {
    const base = {
      dispatchId: safeId(d.dispatchId),
      taskId: safeId(d.taskId),
      runId: safeId(d.runId),
      provider: safeToken(metric.provider, 'unknown', 40),
      provenance: metric.provenance
    }
    if ((metric.detail === 'events' || metric.events) && metric.events && metric.events.length > 0) {
      metric.events.forEach((ev, idx) => {
        if (!inWindow(ev.t, true)) return
        pushTurn({
          turnId: hashId(`worker|${d.dispatchId}|${metric.sessionId}|${ev.key ?? `idx:${idx}`}`),
          kind: 'worker',
          ...base,
          model: safeToken(ev.model || metric.model, 'unknown', 80),
          at: ev.t,
          input: ev.input,
          output: ev.output,
          cacheRead: ev.cacheRead,
          cacheWrite: ev.cacheWrite,
          total: turnEventTotal(ev),
          attribution: metric.provenance,
          reason: null,
          missing: false
        })
      })
      return
    }
    if (metric.detail === 'summary_only') {
      pushTurn({
        turnId: hashId(`worker-summary|${d.dispatchId}|${metric.sessionId}`),
        kind: 'worker',
        ...base,
        model: safeToken(metric.model, 'unknown', 80),
        at: null,
        input: metric.usage.input,
        output: metric.usage.output,
        cacheRead: metric.usage.cacheRead,
        cacheWrite: metric.usage.cacheWrite,
        total: metric.usage.total,
        attribution: metric.provenance,
        reason: 'summary_only',
        missing: true
      })
      return
    }
    pushTurn({
      turnId: hashId(`worker-missing|${d.dispatchId}|${metric.sessionId}`),
      kind: 'worker',
      ...base,
      model: safeToken(metric.model, 'unknown', 80),
      at: null,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
      attribution: metric.provenance,
      reason: metric.detail === 'missing' ? 'missing_source' : 'missing_turns',
      missing: true
    })
  }
  for (const d of dispatches) {
    const metric = opts.tokenResult.byDispatch.get(d.dispatchId)
    if (!metric) {
      pushTurn({
        turnId: hashId(`worker-missing|${d.dispatchId}|unknown`),
        kind: 'worker',
        dispatchId: safeId(d.dispatchId),
        taskId: safeId(d.taskId),
        runId: safeId(d.runId),
        provider: 'unknown',
        model: 'unknown',
        at: null,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
        provenance: 'unknown_missing',
        attribution: 'unknown_missing',
        reason: 'missing_source',
        missing: true
      })
      continue
    }
    buildWorkerTurns(metric, d)
  }

  const sessionsInScope = new Set<string>()
  for (const d of dispatches) {
    const metric = opts.tokenResult.byDispatch.get(d.dispatchId)
    if (metric?.sessionId) sessionsInScope.add(metric.sessionId)
  }
  for (const [idx, ev] of (opts.tokenResult.pending ?? []).entries()) {
    if (!sessionsInScope.has(ev.sessionId)) continue
    if (!inWindow(ev.t, true)) continue
    pushTurn({
      turnId: hashId(`pending|${ev.sessionId}|${ev.key ?? `idx:${idx}`}`),
      kind: 'pending',
      dispatchId: null,
      taskId: null,
      runId: null,
      provider: safeToken(ev.provider, 'unknown', 40),
      model: safeToken(ev.model, 'unknown', 80),
      at: ev.t,
      input: ev.input,
      output: ev.output,
      cacheRead: ev.cacheRead,
      cacheWrite: ev.cacheWrite,
      total: turnEventTotal(ev),
      provenance: null,
      attribution: `pending:${ev.reason}`,
      reason: ev.reason,
      missing: true
    })
  }

  const coordRuns = runIds.filter(id => !scope.specKey || !opts.bundle.mixedRuns?.has(id))
  if (coordinator) {
    const scopeRuns = new Set(coordRuns)
    for (const w of opts.tokenResult.coordinatorWindows ?? []) {
      if (!scopeRuns.has(w.runId)) continue
      const metric = opts.tokenResult.byCoordinatorSessionRun.get(`${w.runId}:${w.sessionId}`)
      if (!metric) continue
      const base = {
        kind: 'coordinator' as const,
        dispatchId: null,
        taskId: null,
        runId: safeId(w.runId),
        provider: safeToken(metric.provider, 'unknown', 40),
        provenance: metric.provenance
      }
      if (metric.events && metric.events.length > 0) {
        metric.events.forEach((ev, idx) => {
          if (!inWindow(ev.t, true)) return
          pushTurn({
            turnId: hashId(`coord|${w.runId}|${w.sessionId}|${ev.key ?? `idx:${idx}`}`),
            ...base,
            model: safeToken(ev.model || metric.model, 'unknown', 80),
            at: ev.t,
            input: ev.input,
            output: ev.output,
            cacheRead: ev.cacheRead,
            cacheWrite: ev.cacheWrite,
            total: turnEventTotal(ev),
            attribution: 'interval_approx',
            reason: w.gapReason ?? null,
            missing: false
          })
        })
      } else if (w.gapReason === 'missing_source') {
        pushTurn({
          turnId: hashId(`coord-missing|${w.runId}|${w.sessionId}`),
          ...base,
          model: safeToken(metric.model, 'unknown', 80),
          at: null,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0,
          attribution: 'interval_approx',
          reason: 'missing_source',
          missing: true
        })
      }
    }
    for (const [idx, ev] of (opts.tokenResult.coordinatorPending ?? []).entries()) {
      if (!ev.runIds.length || !ev.runIds.every((rid) => scopeRuns.has(rid))) continue
      if (!inWindow(ev.t, true)) continue
      pushTurn({
        turnId: hashId(`coord-pending|${ev.sessionId}|${ev.key ?? `idx:${idx}`}`),
        kind: 'coordinator',
        dispatchId: null,
        taskId: null,
        runId: ev.runIds.length === 1 && scopeRuns.has(ev.runIds[0]) ? safeId(ev.runIds[0]) : null,
        provider: safeToken(ev.provider, 'unknown', 40),
        model: safeToken(ev.model, 'unknown', 80),
        at: ev.t,
        input: ev.input,
        output: ev.output,
        cacheRead: ev.cacheRead,
        cacheWrite: ev.cacheWrite,
        total: turnEventTotal(ev),
        provenance: 'interval_approx',
        attribution: `coordinator_pending:${ev.reason}`,
        reason: ev.reason,
        missing: true
      })
    }
  }

  const kindRank: Record<SnapshotTurnItem['kind'], number> = { worker: 0, coordinator: 1, pending: 2 }
  turns.sort((a, b) => {
    const ta = a.at ?? Number.POSITIVE_INFINITY
    const tb = b.at ?? Number.POSITIVE_INFINITY
    if (ta !== tb) return ta - tb
    const kr = kindRank[a.kind] - kindRank[b.kind]
    if (kr !== 0) return kr
    return a.turnId.localeCompare(b.turnId)
  })

  const missingReasons: SnapshotMissingReason[] = []
  const addReason = (code: string, message: string, tokens?: number): void => {
    if (missingReasons.some((r) => r.code === code)) return
    missingReasons.push({ code, message, ...(tokens !== undefined ? { tokens } : {}) })
  }
  for (const key of ['delivery', 'processing', 'orchestration', 'execution'] as DurationKey[]) {
    const d = durations.durations[key]
    if (d.reason && (d.state === 'missing' || d.state === 'partial' || d.state === 'anomalous')) {
      addReason(`duration_${key}_${d.state}`, `${d.label}：${d.reason}`)
    }
  }
  if (dispatches.length === 0) addReason('no_dispatch', '无执行记录')
  if (worker.coverage.dispatchMissing > 0) {
    addReason('worker_missing_source', `${worker.coverage.dispatchMissing} 个派发缺少可用日志或会话记录，用量未知`)
  }
  if (worker.coverage.dispatchSummaryOnly > 0) {
    addReason(
      'worker_summary_only',
      windowStart !== null || windowEnd !== null
        ? `${worker.coverage.dispatchSummaryOnly} 个派发仅有会话汇总，时段用量显示未知`
        : `${worker.coverage.dispatchSummaryOnly} 个派发仅有会话汇总，按全量账单计入但缺少逐轮明细`
    )
  }
  for (const p of worker.pendingReasons) {
    addReason(`worker_pending_${p.reason}`, `归属待定（${p.reason}）：${p.events} 条事件，未计入派发`, p.tokens)
  }
  if (worker.untimedEvents > 0) {
    addReason('worker_untimed', `${worker.untimedEvents} 条已归属用量缺少时间戳，未放入时段`, worker.untimed.total)
  }
  if (coordinator) {
    for (const g of coordinator.gaps) {
      addReason(
        `coordinator_gap_${g.reason}`,
        g.reason === 'mixed_items' ? '混合 Run 的协调者用量未分摊到需求' : `协调者缺口（${g.reason}）：${g.events} 条事件${g.amountKnown ? '' : '，金额未知'}`,
        g.tokens
      )
    }
    if (coordinator.status === 'unknown' && coordinator.gaps.length === 0) {
      addReason('coordinator_unknown', '协调者用量无法估算')
    }
  } else {
    addReason('coordinator_scope_excluded', '协调者按 Run 估算，当前任务/派发范围不单独计入')
  }
  const missingTurns = dispatches.filter((d) => {
    const m = opts.tokenResult.byDispatch.get(d.dispatchId)
    return !m || m.detail === 'missing' || m.provenance === 'unknown_missing' || m.detail === 'summary_only'
  }).length
  if (missingTurns > 0) {
    addReason('turns_incomplete', `${missingTurns} 个派发缺少逐轮用量或仅有会话汇总`)
  }

  const versionsBase = {
    revision: 0,
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    rulesVersion: SNAPSHOT_RULES_VERSION,
    dataVersion: ''
  }
  const itemAttribution = scope.kind === 'requirement' && opts.bundle.coverage
    ? { ...opts.bundle.coverage, version: 'item-v1' as const } : undefined
  const summaryCore = {
    itemAttribution,
    scope,
    timezone: tz,
    asOf: nowSec,
    asOfIso,
    dataAt,
    versions: versionsBase,
    durations,
    execution,
    worker,
    coordinator,
    tokens: {
      workerTotal,
      coordinatorTotal,
      combinedTotal,
      coordinatorSharePct: coordinator ? coordinator.sharePct : null,
      workerByRun,
      reworkTokens,
      reworkTokensPct,
      input: worker.bucket.input,
      output: worker.bucket.output,
      cacheRead: worker.bucket.cacheRead,
      cacheWrite: worker.bucket.cacheWrite,
      nonCache: worker.bucket.nonCache,
      turns: worker.bucket.turns,
      cacheHitRate: worker.bucket.cacheHitRate,
      primaryModel: worker.bucket.primaryModel
    },
    missingReasons
  }
  const dataVersion = createHash('sha256')
    .update(
      JSON.stringify({
        scope,
        asOf: nowSec,
        summary: {
          itemAttribution,
          durations: summaryCore.durations,
          execution: summaryCore.execution,
          tokens: summaryCore.tokens,
          missingReasons: summaryCore.missingReasons
        },
        tasks: taskItems,
        turns
      })
    )
    .digest('hex')
    .slice(0, 16)
  const versions = { ...versionsBase, dataVersion }
  const summary: SnapshotSummaryData = {
    ...summaryCore,
    versions
  }
  const traceSessionIds = new Set(sessionsInScope)
  const scopedRuns = new Set(coordRuns)
  for (const window of opts.tokenResult.coordinatorWindows ?? []) {
    if (scopedRuns.has(window.runId) && window.sessionId) traceSessionIds.add(window.sessionId)
  }
  const traceSources = opts.readTraceSources?.([...traceSessionIds])
  const traceBuilt = traceSources
    ? buildTraceIndex({
        scope,
        dispatches,
        tokenResult: opts.tokenResult,
        traceSources,
        windowStart,
        windowEnd,
        nowSec
      })
    : { events: [], gaps: [], evidence: [], sessions: [], usage: [], coverage: [] }
  const waterfall = buildWaterfallView({
    scope,
    dispatches: dispatches.map((d) => {
      const metric = opts.tokenResult.byDispatch.get(d.dispatchId)
      return {
        dispatchId: d.dispatchId,
        taskId: d.taskId ?? null,
        runId: d.runId ?? null,
        startTs: d.startTs,
        endTs: d.endTs,
        status: d.status,
        sessionId: metric?.sessionId ?? d.assigneeSessionId ?? null,
        provider: metric?.provider ?? null,
        model: metric?.model ?? d.dockModel ?? null
      }
    }),
    turns,
    traceEvents: traceBuilt.events,
    traceUsage: traceBuilt.usage,
    traceGaps: traceBuilt.gaps,
    traceSessions: traceBuilt.sessions,
    traceCoverage: traceBuilt.coverage,
    nowSec
  })
  const sequenceBuilt = buildCommunicationSequence({
    scope,
    dispatches: opts.collaborationWindow && !traceSources ? [] : dispatches,
    tasks,
    runs: runIds.map((id) => ({
      id,
      coordinatorSessionId: opts.bundle.runs.get(id)?.coordinatorSessionId ?? null
    })),
    traceSources: traceSources ?? new Map(),
    traceGaps: traceBuilt.gaps,
    traceCoverage: traceBuilt.coverage,
    windowStart,
    windowEnd,
    nowSec
  })
  return {
    scope,
    tz,
    asOf: nowSec,
    asOfIso,
    dataAt,
    dataVersion,
    summary,
    tasks: taskItems,
    turns,
    trace: traceBuilt.events,
    traceGaps: traceBuilt.gaps,
    evidence: traceBuilt.evidence,
    traceSessions: traceBuilt.sessions,
    traceCoverage: traceBuilt.coverage,
    waterfall,
    sequence: {
      participants: sequenceBuilt.participants,
      events: sequenceBuilt.events,
      parallelWindows: sequenceBuilt.parallelWindows,
      gaps: sequenceBuilt.gaps,
      notes: sequenceBuilt.notes,
      coverage: sequenceBuilt.coverage
    }
  }
}
