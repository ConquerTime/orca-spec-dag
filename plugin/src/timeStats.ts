// Deterministic execution-time metric helpers shared by projection (all-time)
// and timeline (window-clipped). No estimates: missing/illegal timestamps stay unknown.

import type { LocalDispatchRecord } from './localOrchestration.ts'
import type {
  DispatchWorkload,
  DurationKey,
  DurationState,
  NamedDuration,
  RequirementTimeMetrics,
  SpecTimeEvidence,
  TimeBoundary,
  TimeMetrics,
  TimelineRange
} from './protocol.ts'
import { round1 } from './stats.mjs'

export type TimedDispatchInput = {
  dispatchId?: string
  startTs: number | null
  endTs: number | null
  dispatchedAt?: string | null
  completedAt?: string | null
  /** 终态派发缺少结束时间时不得延长到统计截止时刻；缺省按进行中处理以兼容旧调用。 */
  status?: string | null
  rework?: boolean
  workload?: DispatchWorkload
}

export type TimeWindow = {
  windowStart?: number | null
  windowEnd?: number | null
  nowSec?: number
}

export type TimeRange = { start: number; end: number }

export type NormalizedDispatchTime = {
  dispatchId?: string
  start: number | null
  end: number | null
  rawStart: number | null
  rawEnd: number | null
  ongoing: boolean
  anomalous: boolean
  invalid: boolean
  rework: boolean
  workload: DispatchWorkload
}

export function windowForRange(range: TimelineRange, nowSec: number): { start: number | null; end: number | null } {
  if (range === '1h') return { start: nowSec - 3600, end: nowSec }
  if (range === '7d') return { start: nowSec - 7 * 86400, end: nowSec }
  if (range === '30d') return { start: nowSec - 30 * 86400, end: nowSec }
  return { start: null, end: null }
}

export function inWindow(t: number, ws: number | null, we: number | null): boolean {
  return (ws === null || t >= ws) && (we === null || t < we)
}

export function dispatchOverlapsWindow(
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

export function toTimedDispatchInput(
  d: LocalDispatchRecord,
  rework: boolean,
  workload?: DispatchWorkload
): TimedDispatchInput {
  return {
    dispatchId: d.dispatchId,
    startTs: d.startTs,
    endTs: d.endTs,
    dispatchedAt: d.dispatchedAt,
    completedAt: d.completedAt,
    status: d.status,
    rework,
    workload: workload ?? (rework ? 'rework' : 'normal')
  }
}

const TERMINAL_DISPATCH_STATUSES: Record<string, true> = {
  completed: true,
  complete: true,
  done: true,
  failed: true,
  error: true,
  cancelled: true,
  canceled: true,
  aborted: true,
  timed_out: true,
  timeout: true,
  succeeded: true,
  success: true,
  closed: true
}

export function normalizeDispatchTime(d: TimedDispatchInput, nowSec: number): NormalizedDispatchTime {
  const startValid = typeof d.startTs === 'number' && Number.isFinite(d.startTs)
  const hasRawStart = d.dispatchedAt === undefined ? startValid : Boolean(d.dispatchedAt && d.dispatchedAt.trim())
  const hasRawEnd = d.completedAt === undefined ? d.endTs !== null : Boolean(d.completedAt && d.completedAt.trim())
  const endValid = typeof d.endTs === 'number' && Number.isFinite(d.endTs)
  const workload: DispatchWorkload = d.workload ?? (d.rework ? 'rework' : 'normal')
  const rework = workload === 'rework'

  if (!startValid) {
    // Missing/illegal start cannot be placed on the axis; keep a known end for display only.
    return {
      dispatchId: d.dispatchId,
      start: null,
      end: endValid ? (d.endTs as number) : null,
      rawStart: null,
      rawEnd: endValid ? (d.endTs as number) : null,
      ongoing: false,
      anomalous: hasRawStart || hasRawEnd,
      invalid: true,
      rework,
      workload
    }
  }

  const start = d.startTs as number
  if (!hasRawEnd) {
    if (d.status && TERMINAL_DISPATCH_STATUSES[d.status.trim().toLowerCase()]) {
      // Terminal status but no completion timestamp: keep the known start only.
      // Never extend a finished dispatch to the cutoff and treat its end as unknown.
      return {
        dispatchId: d.dispatchId,
        start,
        end: null,
        rawStart: start,
        rawEnd: null,
        ongoing: false,
        anomalous: true,
        invalid: true,
        rework,
        workload
      }
    }
    // Dispatch has no completion marker => ongoing, end at the fixed cutoff.
    return {
      dispatchId: d.dispatchId,
      start,
      end: nowSec,
      rawStart: start,
      rawEnd: null,
      ongoing: true,
      anomalous: false,
      invalid: false,
      rework,
      workload
    }
  }

  if (!endValid) {
    // Completion marker exists but timestamp is missing/illegal: expose known start only,
    // never estimate the end and never count it into active time.
    return {
      dispatchId: d.dispatchId,
      start,
      end: null,
      rawStart: start,
      rawEnd: null,
      ongoing: false,
      anomalous: true,
      invalid: true,
      rework,
      workload
    }
  }

  let end = d.endTs as number
  let anomalous = false
  if (end < start) {
    anomalous = true
    end = start
  }
  return {
    dispatchId: d.dispatchId,
    start,
    end,
    rawStart: start,
    rawEnd: end,
    ongoing: false,
    anomalous,
    invalid: false,
    rework,
    workload
  }
}

export function clipRanges(ranges: TimeRange[], windowStart: number | null, windowEnd: number | null): TimeRange[] {
  const out: TimeRange[] = []
  for (const r of ranges) {
    if (!Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end <= r.start) continue
    const start = windowStart !== null ? Math.max(r.start, windowStart) : r.start
    const end = windowEnd !== null ? Math.min(r.end, windowEnd) : r.end
    if (end > start) out.push({ start, end })
  }
  return out
}

export function mergeRanges(ranges: TimeRange[]): TimeRange[] {
  const sorted = ranges
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end >= r.start)
    .slice()
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const out: TimeRange[] = []
  for (const r of sorted) {
    const last = out[out.length - 1]
    if (last && r.start <= last.end) {
      if (r.end > last.end) last.end = r.end
    } else {
      out.push({ start: r.start, end: r.end })
    }
  }
  return out
}

export function unionSeconds(ranges: TimeRange[]): number {
  return mergeRanges(ranges).reduce((sum, r) => sum + Math.max(0, r.end - r.start), 0)
}

export function peakOverlap(ranges: TimeRange[]): number {
  const events: Array<{ t: number; d: number }> = []
  for (const r of ranges) {
    if (!Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end <= r.start) continue
    events.push({ t: r.start, d: 1 })
    events.push({ t: r.end, d: -1 })
  }
  // Ends (-1) sort before starts (+1) at the same timestamp so touching ranges do not overlap.
  events.sort((a, b) => a.t - b.t || a.d - b.d)
  let cur = 0
  let peak = 0
  for (const ev of events) {
    cur += ev.d
    if (cur > peak) peak = cur
  }
  return peak
}

function dedupeRecords(records: TimedDispatchInput[]): TimedDispatchInput[] {
  const seen = new Set<string>()
  const out: TimedDispatchInput[] = []
  for (const r of records) {
    if (r.dispatchId) {
      if (seen.has(r.dispatchId)) continue
      seen.add(r.dispatchId)
    }
    out.push(r)
  }
  return out
}

export function computeTimeMetrics(records: TimedDispatchInput[], opts: TimeWindow = {}): TimeMetrics {
  const nowSec = opts.nowSec ?? Date.now() / 1000
  const windowStart = opts.windowStart ?? null
  const windowEnd = opts.windowEnd ?? null
  const uniq = dedupeRecords(records)
  const normalized = uniq.map((r) => normalizeDispatchTime(r, nowSec))

  const knownStarts = normalized
    .map((n) => n.start)
    .filter((x): x is number => x !== null && Number.isFinite(x))
  const knownEnds = normalized
    .map((n) => n.end)
    .filter((x): x is number => x !== null && Number.isFinite(x))
  const firstStart = knownStarts.length > 0 ? Math.min(...knownStarts) : null
  const lastEnd = knownEnds.length > 0 ? Math.max(...knownEnds) : null
  const ongoing = normalized.some((n) => n.ongoing)
  const anomalous = normalized.some((n) => n.anomalous)

  const valid = normalized.filter(
    (n): n is NormalizedDispatchTime & { start: number; end: number } =>
      !n.invalid && n.start !== null && n.end !== null
  )

  const workloadSec = (workload: DispatchWorkload): number => {
    const ranges = clipRanges(
      valid
        .filter((n) => n.workload === workload)
        .map((n) => ({ start: n.start, end: n.end })),
      windowStart,
      windowEnd
    )
    return unionSeconds(ranges)
  }

  if (valid.length === 0) {
    if (firstStart === null && lastEnd === null) {
      return {
        totalSec: null,
        activeSec: null,
        waitSec: null,
        dispatchSumSec: null,
        dispatchPeak: 0,
        avgParallelism: null,
        reworkSec: null,
        reworkPct: null,
        normalSec: null,
        reviewSec: null,
        syncSec: null,
        unknownSec: null,
        dispatchCount: uniq.length,
        firstStart: null,
        lastEnd: null,
        asOf: nowSec,
        ongoing: false,
        unknown: true,
        anomalous
      }
    }
    return {
      totalSec: null,
      activeSec: 0,
      waitSec: null,
      dispatchSumSec: null,
      dispatchPeak: 0,
      avgParallelism: null,
      reworkSec: 0,
      reworkPct: null,
      normalSec: 0,
      reviewSec: 0,
      syncSec: 0,
      unknownSec: 0,
      dispatchCount: uniq.length,
      firstStart,
      lastEnd,
      asOf: nowSec,
      ongoing,
      unknown: false,
      anomalous
    }
  }

  const clipped = clipRanges(
    valid.map((n) => ({ start: n.start, end: n.end })),
    windowStart,
    windowEnd
  )
  if (clipped.length === 0) {
    return {
      totalSec: 0,
      activeSec: 0,
      waitSec: 0,
      dispatchSumSec: 0,
      dispatchPeak: 0,
      avgParallelism: null,
      reworkSec: 0,
      reworkPct: null,
      normalSec: 0,
      reviewSec: 0,
      syncSec: 0,
      unknownSec: 0,
      dispatchCount: uniq.length,
      firstStart,
      lastEnd,
      asOf: nowSec,
      ongoing,
      unknown: false,
      anomalous
    }
  }

  const envStart = Math.min(...clipped.map((r) => r.start))
  const envEnd = Math.max(...clipped.map((r) => r.end))
  const totalSec = Math.max(0, envEnd - envStart)
  const activeSec = unionSeconds(clipped)
  const waitSec = Math.max(0, totalSec - activeSec)
  const dispatchSumSec = clipped.reduce((sum, r) => sum + Math.max(0, r.end - r.start), 0)
  const dispatchPeak = peakOverlap(clipped)
  const avgParallelism = totalSec > 0 ? Math.round((dispatchSumSec / totalSec) * 100) / 100 : null

  const reworkSec = workloadSec('rework')
  const reworkPct = activeSec > 0 ? round1((reworkSec / activeSec) * 100) : null

  return {
    totalSec: round1(totalSec),
    activeSec: round1(activeSec),
    waitSec: round1(waitSec),
    dispatchSumSec: round1(dispatchSumSec),
    dispatchPeak,
    avgParallelism,
    reworkSec: round1(reworkSec),
    reworkPct,
    normalSec: round1(workloadSec('normal')),
    reviewSec: round1(workloadSec('quality')),
    syncSec: round1(workloadSec('sync')),
    unknownSec: round1(workloadSec('unknown')),
    dispatchCount: uniq.length,
    firstStart,
    lastEnd,
    asOf: nowSec,
    ongoing,
    unknown: false,
    anomalous
  }
}

export type RequirementDurationInput = {
  scope: 'requirement' | 'run'
  evidence?: SpecTimeEvidence | null
  runCreatedAts?: Array<string | number | null | undefined>
  taskCompletedAts?: Array<string | number | null | undefined>
  dispatches: TimedDispatchInput[]
  nowSec: number
  windowStart?: number | null
  windowEnd?: number | null
}

function parseBoundaryTs(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null
    return v > 1e12 ? v / 1000 : v
  }
  let s = String(v).trim()
  if (!s) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += 'T00:00:00'
  s = s.replace('Z', '+00:00')
  if (s.includes(' ') && !s.includes('T')) s = s.replace(' ', 'T')
  if (!/[+-]\d{2}:?\d{2}$/.test(s)) s += '+00:00'
  const ms = Date.parse(s)
  return Number.isFinite(ms) ? ms / 1000 : null
}


const DURATION_LABELS: Record<DurationKey, string> = {
  delivery: '交付历时',
  processing: 'Agent 处理历时',
  orchestration: '编排历时',
  execution: '执行历时'
}

export function computeRequirementDurations(input: RequirementDurationInput): RequirementTimeMetrics {
  const nowSec = input.nowSec
  const windowStart = input.windowStart ?? null
  const windowEnd = input.windowEnd ?? null
  const uniq = dedupeRecords(input.dispatches)
  const normalized = uniq.map((r) => normalizeDispatchTime(r, nowSec))
  const metrics = computeTimeMetrics(uniq, { nowSec, windowStart, windowEnd })
  const hasOngoing = normalized.some((n) => n.ongoing)
  const hasInvalid = normalized.some((n) => n.invalid)
  const hasReversed = normalized.some(
    (n) => n.rawEnd !== null && n.start !== null && n.rawEnd < n.start
  )

  const proposed = parseBoundaryTs(input.evidence?.proposedAt)
  const processingStart = parseBoundaryTs(input.evidence?.processingStartedAt)
  const accepted = parseBoundaryTs(input.evidence?.acceptedAt)

  const runCreatedList = (input.runCreatedAts ?? [])
    .map(parseBoundaryTs)
    .filter((x): x is number => x !== null)
  const runCreated = runCreatedList.length > 0 ? Math.min(...runCreatedList) : null

  const taskCompletedList = (input.taskCompletedAts ?? [])
    .map(parseBoundaryTs)
    .filter((x): x is number => x !== null)
  const lastTaskCompleted = taskCompletedList.length > 0 ? Math.max(...taskCompletedList) : null

  const completionCandidates = [metrics.lastEnd, lastTaskCompleted].filter(
    (x): x is number => x !== null
  )
  let lastCompletion: number | null =
    completionCandidates.length > 0 ? Math.max(...completionCandidates) : null
  if (hasOngoing) {
    lastCompletion = lastCompletion === null ? nowSec : Math.max(lastCompletion, nowSec)
  }

  const completionState: DurationState = hasOngoing
    ? 'ongoing'
    : lastCompletion === null
      ? 'missing'
      : hasInvalid
        ? 'partial'
        : 'complete'

  const make = (
    key: DurationKey,
    start: number | null,
    end: number | null,
    startLabel: string,
    endLabel: string
  ): NamedDuration => {
    let state: DurationState
    let durationSec: number | null
    let reason: string | null = null
    let asOf: number | null = null

    if (start === null || end === null) {
      state = 'missing'
      durationSec = null
      if (start === null && end === null) reason = '缺少起止记录'
      else if (start === null) reason = `缺少${startLabel}`
      else reason = `缺少${endLabel}`
    } else if (end < start) {
      state = 'anomalous'
      durationSec = 0
      reason = '逆序时间，时长记 0'
    } else {
      // Delivery, processing and orchestration are full-cycle metrics (selected by completion
      // time where applicable); only window-investment execution durations are clipped.
      durationSec = Math.round((end - start) * 10) / 10
      state = completionState
      if (state === 'ongoing') asOf = nowSec
      if (state === 'partial') reason = '部分记录缺少时间戳'
    }

    return {
      key,
      label: DURATION_LABELS[key],
      start,
      end,
      startLabel,
      endLabel,
      durationSec,
      state,
      asOf,
      reason
    }
  }

  // Delivery: explicit proposal -> explicit acceptance only; never inferred from GitHub timestamps.
  const deliveryNoEvidence = input.scope === 'run'
    ? '单 Run 视角不包含需求提出与验收记录'
    : '缺少验收记录'
  let delivery: NamedDuration
  if (proposed === null && accepted === null) {
    delivery = {
      key: 'delivery',
      label: DURATION_LABELS.delivery,
      start: null,
      end: null,
      startLabel: '提出',
      endLabel: '验收',
      durationSec: null,
      state: 'missing',
      asOf: null,
      reason: deliveryNoEvidence
    }
  } else if (proposed === null) {
    delivery = {
      ...make('delivery', proposed, accepted, '提出记录', '验收记录'),
      reason: '缺少提出记录'
    }
  } else if (accepted === null) {
    delivery = {
      ...make('delivery', proposed, accepted, '提出记录', '验收记录'),
      reason: deliveryNoEvidence
    }
  } else {
    delivery = make('delivery', proposed, accepted, '提出记录', '验收记录')
  }

  // Processing: first reliable processing activity -> last confirmed completion.
  const processingMissingStart =
    input.scope === 'run' ? '单 Run 视角不包含处理起点' : '缺少开始处理记录'
  const processing =
    processingStart === null && lastCompletion === null
      ? {
          ...make('processing', null, null, '开始处理', '最后完成处理'),
          reason: processingMissingStart
        }
      : processingStart === null
        ? {
            ...make('processing', null, lastCompletion, '开始处理', '最后完成处理'),
            reason: processingMissingStart
          }
        : make('processing', processingStart, lastCompletion, '开始处理', '最后完成处理')

  const orchestration =
    runCreated === null
      ? {
          ...make('orchestration', null, lastCompletion, '首个 Run 创建', '所有任务确认完成'),
          reason: '缺少首个 Run 创建记录'
        }
      : make('orchestration', runCreated, lastCompletion, '首个 Run 创建', '所有任务确认完成')

  let execution: NamedDuration
  if (uniq.length === 0) {
    execution = {
      key: 'execution',
      label: DURATION_LABELS.execution,
      start: null,
      end: null,
      startLabel: '首次有效派发',
      endLabel: '最后一段有效派发结束',
      durationSec: null,
      state: 'missing',
      asOf: null,
      reason: '无执行记录'
    }
  } else if (metrics.unknown) {
    execution = {
      key: 'execution',
      label: DURATION_LABELS.execution,
      start: metrics.firstStart,
      end: metrics.lastEnd,
      startLabel: '首次有效派发',
      endLabel: '最后一段有效派发结束',
      durationSec: null,
      state: 'missing',
      asOf: null,
      reason: '缺少派发时间戳'
    }
  } else if (metrics.totalSec === null) {
    execution = {
      key: 'execution',
      label: DURATION_LABELS.execution,
      start: metrics.firstStart,
      end: metrics.lastEnd,
      startLabel: '首次有效派发',
      endLabel: '最后一段有效派发结束',
      durationSec: null,
      state: 'partial',
      asOf: null,
      reason: '终态派发缺少结束时间'
    }
  } else {
    const state: DurationState = hasOngoing
      ? 'ongoing'
      : hasInvalid
        ? 'partial'
        : hasReversed && metrics.totalSec === 0
          ? 'anomalous'
          : 'complete'
    execution = {
      key: 'execution',
      label: DURATION_LABELS.execution,
      start: metrics.firstStart,
      end: metrics.lastEnd,
      startLabel: '首次有效派发',
      endLabel: '最后一段有效派发结束',
      durationSec: metrics.totalSec,
      state,
      asOf: hasOngoing ? nowSec : null,
      reason:
        state === 'partial'
          ? '部分派发缺少时间戳'
          : state === 'anomalous'
            ? '逆序时间，时长记 0'
            : null
    }
  }

  const durations: Record<DurationKey, NamedDuration> = {
    delivery,
    processing,
    orchestration,
    execution
  }
  const order: DurationKey[] = ['delivery', 'processing', 'orchestration', 'execution']
  const primary = order.find(
    (k) => durations[k].durationSec !== null && durations[k].state !== 'missing'
  )

  const boundaries: TimeBoundary[] = [
    {
      key: 'proposed',
      label: '提出',
      at: proposed,
      missingReason:
        proposed === null
          ? input.scope === 'run'
            ? '单 Run 视角不包含需求提出记录'
            : '缺少提出记录'
          : null
    },
    {
      key: 'processingStart',
      label: '开始处理',
      at: processingStart,
      missingReason:
        processingStart === null
          ? input.scope === 'run'
            ? '单 Run 视角不包含处理起点'
            : '缺少开始处理记录'
          : null
    },
    {
      key: 'runCreated',
      label: '首个 Run 创建',
      at: runCreated,
      missingReason: runCreated === null ? '缺少 Run 创建时间' : null
    },
    {
      key: 'firstDispatch',
      label: '首次派发',
      at: metrics.firstStart,
      missingReason:
        metrics.firstStart === null
          ? uniq.length === 0
            ? '无执行记录'
            : '缺少派发开始时间'
          : null
    },
    {
      key: 'lastDispatchEnd',
      label: '最后派发结束',
      at: metrics.lastEnd,
      missingReason:
        metrics.lastEnd === null
          ? hasInvalid
            ? '终态派发缺少结束时间'
            : '缺少派发结束时间'
          : null
    },
    {
      key: 'accepted',
      label: '验收',
      at: accepted,
      missingReason: accepted === null ? deliveryNoEvidence : null
    }
  ]

  return {
    scope: input.scope,
    asOf: nowSec,
    primaryKey: primary ?? null,
    durations,
    boundaries,
    dispatch: {
      count: metrics.dispatchCount,
      activeSec: metrics.activeSec,
      totalSec: metrics.totalSec,
      gapSec: metrics.waitSec,
      cumulativeSec: metrics.dispatchSumSec,
      peak: metrics.dispatchPeak,
      avgParallelism: metrics.avgParallelism,
      firstStart: metrics.firstStart,
      lastEnd: metrics.lastEnd,
      ongoing: metrics.ongoing
    }
  }
}

export function clippedActiveSegments(records: TimedDispatchInput[], opts: TimeWindow = {}): Array<{ s: number; e: number }> {
  const nowSec = opts.nowSec ?? Date.now() / 1000
  const windowStart = opts.windowStart ?? null
  const windowEnd = opts.windowEnd ?? null
  const normalized = dedupeRecords(records)
    .map((r) => normalizeDispatchTime(r, nowSec))
    .filter((n): n is NormalizedDispatchTime & { start: number; end: number } => !n.invalid && n.start !== null && n.end !== null)
  const clipped = clipRanges(
    normalized.map((n) => ({ start: n.start, end: n.end })),
    windowStart,
    windowEnd
  )
  return mergeRanges(clipped).map((r) => ({ s: Math.round(r.start), e: Math.round(r.end) }))
}
