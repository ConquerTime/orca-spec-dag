// Pure timeline math: interval union, window clipping, tick generation,
// daily completion buckets, and client-side metrics from task detail dispatches.

import type {
  TaskDetailDispatch,
  TaskDetailPayload,
  TimeMetrics,
  TimelineDispatch,
  TimelineNode,
  TimelinePayload,
  TimelineTask
} from '../../../plugin/src/protocol'

export const TL_LABEL_W = 268
export const TL_BASE_W = 1100

export type Span = { s: number; e: number }

export type TimelineWindow = {
  startSec: number | null
  endSec: number | null
}

export function mergeClientSpans(list: Span[]): Span[] {
  const sorted = list.slice().sort((a, b) => a.s - b.s || a.e - b.e)
  const out: Span[] = []
  for (const r of sorted) {
    if (!(r.e > r.s)) continue
    const last = out[out.length - 1]
    if (last && r.s <= last.e) {
      if (r.e > last.e) last.e = r.e
    } else {
      out.push({ s: r.s, e: r.e })
    }
  }
  return out
}

function unionClientSpans(spans: Span[]): number {
  return mergeClientSpans(spans).reduce((sum, r) => sum + (r.e - r.s), 0)
}

export function gapsFromMerged(merged: Span[]): Span[] {
  const out: Span[] = []
  for (let i = 0; i < merged.length - 1; i++) {
    if (merged[i + 1].s > merged[i].e) out.push({ s: merged[i].e, e: merged[i + 1].s })
  }
  return out
}

export function clipSpanClient(
  start: number | null,
  end: number | null,
  pay: TimelineWindow
): Span | null {
  if (start === null || end === null || !Number.isFinite(start) || !Number.isFinite(end)) return null
  if (pay.startSec === null || pay.endSec === null) return null
  let e = end
  if (e < start) e = start
  if (e < pay.startSec || start > pay.endSec) return null
  const s2 = Math.max(start, pay.startSec)
  const e2 = Math.min(e, pay.endSec)
  if (e2 < s2) return null
  return { s: s2, e: e2 }
}

function peakClientSpans(intervals: Span[]): number {
  const events: Array<{ t: number; d: number }> = []
  for (const r of intervals) {
    if (!(r.e > r.s)) continue
    events.push({ t: r.s, d: 1 })
    events.push({ t: r.e, d: -1 })
  }
  events.sort((a, b) => a.t - b.t || a.d - b.d)
  let cur = 0
  let peak = 0
  for (const ev of events) {
    cur += ev.d
    if (cur > peak) peak = cur
  }
  return peak
}

export function clientMetricsFromDispatches(
  dispatches: TimelineDispatch[] | undefined,
  pay: TimelineWindow,
  isRework: boolean
): TimeMetrics {
  const seen = new Set<string>()
  const list: TimelineDispatch[] = []
  for (const d of dispatches || []) {
    if (d.id) {
      if (seen.has(d.id)) continue
      seen.add(d.id)
    }
    list.push(d)
  }
  const intervals: Span[] = []
  const classIntervals: Record<string, Span[]> = {
    normal: [],
    quality: [],
    rework: [],
    sync: [],
    unknown: []
  }
  let firstStart: number | null = null
  let lastEnd: number | null = null
  let ongoing = false
  let timed = false
  for (const d of list) {
    if (d.start === null || d.end === null || !Number.isFinite(d.start) || !Number.isFinite(d.end)) continue
    if (d.invalid) continue
    timed = true
    const end = Math.max(d.start, d.end)
    if (d.ongoing) ongoing = true
    firstStart = firstStart === null ? d.start : Math.min(firstStart, d.start)
    lastEnd = lastEnd === null ? end : Math.max(lastEnd, end)
    const sp = clipSpanClient(d.start, end, pay)
    if (sp && sp.e > sp.s) {
      intervals.push(sp)
      const w = d.workload || (d.isRework || isRework ? 'rework' : 'normal')
      const bucket = classIntervals[w] ?? classIntervals.unknown
      bucket.push(sp)
    }
  }
  const asOf = pay.endSec ?? Math.floor(Date.now() / 1000)
  if (!timed) {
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
      dispatchCount: list.length,
      firstStart: null,
      lastEnd: null,
      asOf,
      ongoing: false,
      unknown: true
    }
  }
  const merged = mergeClientSpans(intervals)
  const active = merged.reduce((sum, r) => sum + (r.e - r.s), 0)
  const total = merged.length > 0 ? Math.max(0, merged[merged.length - 1].e - merged[0].s) : 0
  const cumulative = intervals.reduce((sum, r) => sum + Math.max(0, r.e - r.s), 0)
  const rework = unionClientSpans(classIntervals.rework)
  return {
    totalSec: total,
    activeSec: active,
    waitSec: Math.max(0, total - active),
    dispatchSumSec: cumulative,
    dispatchPeak: peakClientSpans(intervals),
    avgParallelism: total > 0 ? Math.round((cumulative / total) * 100) / 100 : null,
    reworkSec: rework,
    reworkPct: active > 0 ? Math.round((rework / active) * 1000) / 10 : null,
    normalSec: unionClientSpans(classIntervals.normal),
    reviewSec: unionClientSpans(classIntervals.quality),
    syncSec: unionClientSpans(classIntervals.sync),
    unknownSec: unionClientSpans(classIntervals.unknown),
    dispatchCount: list.length,
    firstStart,
    lastEnd,
    asOf,
    ongoing,
    unknown: false
  }
}

export function timelineTasksForNode(node: TimelineNode, pay: TimelinePayload | null): TimelineTask[] {
  return (node.taskKeys || []).map((k) => pay?.tasks?.[k]).filter((t): t is TimelineTask => Boolean(t))
}

export type ClippedDispatchItem = { t: TimelineTask; d: TimelineDispatch; sp: Span }

export function nodeClippedDispatchList(node: TimelineNode, pay: TimelinePayload | null): ClippedDispatchItem[] {
  const items: ClippedDispatchItem[] = []
  for (const t of timelineTasksForNode(node, pay)) {
    for (const d of t.dispatches || []) {
      const sp = pay ? clipSpanClient(d.start, d.end, pay) : null
      if (sp) items.push({ t, d, sp })
    }
  }
  return items
}

export type TimelineTick = { t: number; label: string; x: number; showLabel: boolean }

export function buildTimelineTicks(startSec: number, endSec: number, trackW: number): TimelineTick[] {
  const span = endSec - startSec
  const pad = (n: number) => String(n).padStart(2, '0')
  const ticks: Array<{ t: number; label: string }> = []
  if (span <= 2 * 86400) {
    const stepHours = span <= 6 * 3600 ? 1 : span <= 24 * 3600 ? 2 : 4
    const step = stepHours * 3600
    let t = Math.ceil(startSec / step) * step
    for (; t <= endSec; t += step) {
      const d = new Date(t * 1000)
      const label =
        d.getHours() === 0 && d.getMinutes() === 0
          ? `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
          : `${pad(d.getHours())}:${pad(d.getMinutes())}`
      ticks.push({ t, label })
    }
  } else if (span <= 45 * 86400) {
    const d = new Date(startSec * 1000)
    d.setHours(0, 0, 0, 0)
    if (d.getTime() / 1000 < startSec) d.setDate(d.getDate() + 1)
    let cur = d.getTime() / 1000
    while (cur <= endSec) {
      const dd = new Date(cur * 1000)
      ticks.push({ t: cur, label: `${pad(dd.getMonth() + 1)}-${pad(dd.getDate())}` })
      dd.setDate(dd.getDate() + 1)
      cur = dd.getTime() / 1000
    }
  } else {
    const d = new Date(startSec * 1000)
    d.setHours(0, 0, 0, 0)
    const diff = (d.getDay() + 6) % 7
    d.setDate(d.getDate() - diff)
    let cur = d.getTime() / 1000
    while (cur <= endSec) {
      if (cur >= startSec) {
        const dd = new Date(cur * 1000)
        ticks.push({ t: cur, label: `${pad(dd.getMonth() + 1)}-${pad(dd.getDate())}` })
      }
      d.setDate(d.getDate() + 7)
      cur = d.getTime() / 1000
    }
  }
  let lastLabelX = -1e9
  return ticks.map((tk) => {
    const x = ((tk.t - startSec) / span) * trackW
    const showLabel = x - lastLabelX >= 56
    if (showLabel) lastLabelX = x
    return { ...tk, x, showLabel }
  })
}

export type DailyCompletionBar = {
  dayStart: number
  count: number
  left: number
  width: number
  height: number
  label: string
}

function fmtShortDay(dayStartSec: number): string {
  const d = new Date(dayStartSec * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function buildDailyBars(
  completions: number[] | undefined,
  startSec: number,
  endSec: number,
  trackW: number
): DailyCompletionBar[] {
  const span = endSec - startSec
  const x = (ts: number) => ((ts - startSec) / span) * trackW
  const counts = new Map<number, number>()
  for (const ts of completions || []) {
    if (ts < startSec || ts > endSec) continue
    const d = new Date(ts * 1000)
    d.setHours(0, 0, 0, 0)
    const key = Math.round(d.getTime() / 1000)
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  const items = [...counts.entries()].sort((a, b) => a[0] - b[0])
  const max = Math.max(1, ...items.map(([, c]) => c))
  return items.map(([dayStart, count]) => {
    const dayEnd = dayStart + 86400
    const dayLeft = x(Math.max(dayStart, startSec))
    const dayRight = x(Math.min(dayEnd, endSec))
    const width = Math.min(42, Math.max(2, dayRight - dayLeft - 1))
    const left = (dayLeft + dayRight) / 2 - width / 2
    const height = Math.max(3, Math.round((count / max) * 24))
    return { dayStart, count, left, width, height, label: fmtShortDay(dayStart) }
  })
}

const ACTIVE_DISPATCH_STATUSES: Record<string, true> = {
  dispatched: true,
  in_progress: true,
  running: true,
  active: true,
  working: true,
  started: true,
  queued: true,
  pending: true
}

export function timeMetricsFromDetail(det: TaskDetailPayload | null | undefined): TimeMetrics | null {
  if (!det || !Array.isArray(det.dispatches) || det.dispatches.length === 0) return null
  const asOf = det.asOf ?? Math.floor(Date.now() / 1000)
  const intervals: Span[] = []
  const classSpans: Record<string, Span[]> = { normal: [], quality: [], rework: [], sync: [], unknown: [] }
  const pushInterval = (d: TaskDetailDispatch, s: number, e: number) => {
    const sp = { s, e }
    intervals.push(sp)
    const w = d.workload || (d.isRework ? 'rework' : 'unknown')
    const bucket = classSpans[w] ?? classSpans.unknown
    bucket.push(sp)
  }
  let ongoing = false
  let firstStart: number | null = null
  let lastEnd: number | null = null
  const seen = new Set<string>()
  const unique = det.dispatches.filter((d) => {
    if (!d.dispatchId) return true
    if (seen.has(d.dispatchId)) return false
    seen.add(d.dispatchId)
    return true
  })
  for (const d of unique) {
    const sMs = d.dispatchedAt ? Date.parse(d.dispatchedAt) : NaN
    if (!Number.isFinite(sMs)) continue
    const s = sMs / 1000
    firstStart = firstStart === null ? s : Math.min(firstStart, s)
    const hasEnd = Boolean(d.completedAt)
    const parsedEndMs = hasEnd && d.completedAt ? Date.parse(d.completedAt) : NaN
    const activeStatus = !d.status || Boolean(ACTIVE_DISPATCH_STATUSES[d.status.trim().toLowerCase()])
    if (!hasEnd && activeStatus) {
      ongoing = true
      const ee = asOf >= s ? asOf : s
      lastEnd = lastEnd === null ? ee : Math.max(lastEnd, ee)
      if (ee > s) pushInterval(d, s, ee)
      continue
    }
    if (hasEnd && Number.isFinite(parsedEndMs)) {
      let ee = parsedEndMs / 1000
      if (ee < s) ee = s
      lastEnd = lastEnd === null ? ee : Math.max(lastEnd, ee)
      if (ee > s) pushInterval(d, s, ee)
    }
    // Terminal status with missing/illegal completion time: keep the known start only.
  }
  if (firstStart === null) {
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
      dispatchCount: unique.length,
      firstStart: null,
      lastEnd: null,
      asOf,
      ongoing: false,
      unknown: true
    }
  }
  if (intervals.length === 0) {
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
      dispatchCount: unique.length,
      firstStart,
      lastEnd,
      asOf,
      ongoing,
      unknown: false
    }
  }
  const merged = mergeClientSpans(intervals)
  const active = merged.reduce((sum, r) => sum + (r.e - r.s), 0)
  const total = merged.length > 0 ? Math.max(0, merged[merged.length - 1].e - merged[0].s) : null
  const cumulative = intervals.reduce((sum, r) => sum + Math.max(0, r.e - r.s), 0)
  const rework = unionClientSpans(classSpans.rework)
  return {
    totalSec: total,
    activeSec: active,
    waitSec: total !== null ? Math.max(0, total - active) : null,
    dispatchSumSec: cumulative,
    dispatchPeak: peakClientSpans(intervals),
    avgParallelism: total !== null && total > 0 ? Math.round((cumulative / total) * 100) / 100 : null,
    reworkSec: rework,
    reworkPct: active > 0 ? Math.round((rework / active) * 1000) / 10 : null,
    normalSec: unionClientSpans(classSpans.normal),
    reviewSec: unionClientSpans(classSpans.quality),
    syncSec: unionClientSpans(classSpans.sync),
    unknownSec: unionClientSpans(classSpans.unknown),
    dispatchCount: unique.length,
    firstStart,
    lastEnd,
    asOf,
    ongoing,
    unknown: false
  }
}
