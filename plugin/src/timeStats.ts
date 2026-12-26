// Deterministic execution-time metric helpers shared by projection (all-time)
// and timeline (window-clipped). No estimates: missing/illegal timestamps stay unknown.

import type { LocalDispatchRecord } from './localOrchestration.ts'
import type { DispatchWorkload, TimeMetrics } from './protocol.ts'

export type TimedDispatchInput = {
  dispatchId?: string
  startTs: number | null
  endTs: number | null
  dispatchedAt?: string | null
  completedAt?: string | null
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

const round1 = (v: number): number => Math.round(v * 10) / 10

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
    rework,
    workload: workload ?? (rework ? 'rework' : 'normal')
  }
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
    // Dispatch has no completion marker => ongoing, end at now.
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
        reworkSec: null,
        reworkPct: null,
        normalSec: null,
        reviewSec: null,
        syncSec: null,
        unknownSec: null,
        dispatchCount: uniq.length,
        firstStart: null,
        lastEnd: null,
        ongoing: false,
        unknown: true
      }
    }
    return {
      totalSec: null,
      activeSec: 0,
      waitSec: null,
      reworkSec: 0,
      reworkPct: null,
      normalSec: 0,
      reviewSec: 0,
      syncSec: 0,
      unknownSec: 0,
      dispatchCount: uniq.length,
      firstStart,
      lastEnd,
      ongoing,
      unknown: false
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
      reworkSec: 0,
      reworkPct: null,
      normalSec: 0,
      reviewSec: 0,
      syncSec: 0,
      unknownSec: 0,
      dispatchCount: uniq.length,
      firstStart,
      lastEnd,
      ongoing,
      unknown: false
    }
  }

  const envStart = Math.min(...clipped.map((r) => r.start))
  const envEnd = Math.max(...clipped.map((r) => r.end))
  const totalSec = Math.max(0, envEnd - envStart)
  const activeSec = unionSeconds(clipped)
  const waitSec = Math.max(0, totalSec - activeSec)

  const reworkSec = workloadSec('rework')
  const reworkPct = activeSec > 0 ? round1((reworkSec / activeSec) * 100) : null

  return {
    totalSec: round1(totalSec),
    activeSec: round1(activeSec),
    waitSec: round1(waitSec),
    reworkSec: round1(reworkSec),
    reworkPct,
    normalSec: round1(workloadSec('normal')),
    reviewSec: round1(workloadSec('quality')),
    syncSec: round1(workloadSec('sync')),
    unknownSec: round1(workloadSec('unknown')),
    dispatchCount: uniq.length,
    firstStart,
    lastEnd,
    ongoing,
    unknown: false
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
