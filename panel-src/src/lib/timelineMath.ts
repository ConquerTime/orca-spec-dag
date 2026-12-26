// Pure timeline math: interval union, window clipping, tick generation,
// daily completion buckets, and client-side metrics from task detail dispatches.

import type {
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

export function clientMetricsFromDispatches(
  dispatches: TimelineDispatch[] | undefined,
  pay: TimelineWindow,
  isRework: boolean
): TimeMetrics {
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
  for (const d of dispatches || []) {
    if (d.start === null || d.end === null || !Number.isFinite(d.start) || !Number.isFinite(d.end)) continue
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
  if (!timed) {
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
      dispatchCount: (dispatches || []).length,
      firstStart: null,
      lastEnd: null,
      ongoing: false,
      unknown: true
    }
  }
  const merged = mergeClientSpans(intervals)
  const active = merged.reduce((sum, r) => sum + (r.e - r.s), 0)
  const total = merged.length > 0 ? Math.max(0, merged[merged.length - 1].e - merged[0].s) : 0
  const unionOf = (spans: Span[]) => mergeClientSpans(spans).reduce((sum, r) => sum + (r.e - r.s), 0)
  const rework = unionOf(classIntervals.rework)
  return {
    totalSec: total,
    activeSec: active,
    waitSec: Math.max(0, total - active),
    reworkSec: rework,
    reworkPct: active > 0 ? Math.round((rework / active) * 1000) / 10 : null,
    normalSec: unionOf(classIntervals.normal),
    reviewSec: unionOf(classIntervals.quality),
    syncSec: unionOf(classIntervals.sync),
    unknownSec: unionOf(classIntervals.unknown),
    dispatchCount: (dispatches || []).length,
    firstStart,
    lastEnd,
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

export function timeMetricsFromDetail(det: TaskDetailPayload | null | undefined): TimeMetrics | null {
  if (!det || !Array.isArray(det.dispatches) || det.dispatches.length === 0) return null
  const nowMs = Date.now()
  const intervals: Span[] = []
  let ongoing = false
  let firstStart: number | null = null
  let lastEnd: number | null = null
  for (const d of det.dispatches) {
    const sMs = d.dispatchedAt ? Date.parse(d.dispatchedAt) : NaN
    if (!Number.isFinite(sMs)) continue
    const hasEnd = Boolean(d.completedAt)
    const parsedEnd = hasEnd && d.completedAt ? Date.parse(d.completedAt) : nowMs
    if (!hasEnd) ongoing = true
    const s = sMs / 1000
    let ee = (Number.isFinite(parsedEnd) ? parsedEnd : nowMs) / 1000
    if (ee < s) ee = s
    firstStart = firstStart === null ? s : Math.min(firstStart, s)
    lastEnd = lastEnd === null ? ee : Math.max(lastEnd, ee)
    if (ee > s) intervals.push({ s, e: ee })
  }
  if (firstStart === null) return { unknown: true, dispatchCount: det.dispatches.length, totalSec: null, activeSec: null, waitSec: null, reworkSec: null, reworkPct: null, firstStart: null, lastEnd: null, ongoing: false } as TimeMetrics
  const merged = mergeClientSpans(intervals)
  const active = merged.reduce((sum, r) => sum + (r.e - r.s), 0)
  const total = lastEnd !== null ? Math.max(0, lastEnd - firstStart) : null
  const classSeconds: Record<string, number> = { normal: 0, quality: 0, rework: 0, sync: 0, unknown: 0 }
  const classSpans: Record<string, Span[]> = { normal: [], quality: [], rework: [], sync: [], unknown: [] }
  for (const d of det.dispatches) {
    const sMs = d.dispatchedAt ? Date.parse(d.dispatchedAt) : NaN
    if (!Number.isFinite(sMs)) continue
    const hasEnd = Boolean(d.completedAt)
    const parsedEnd = hasEnd && d.completedAt ? Date.parse(d.completedAt) : nowMs
    const s = sMs / 1000
    let ee = (Number.isFinite(parsedEnd) ? parsedEnd : nowMs) / 1000
    if (ee < s) ee = s
    if (ee <= s) continue
    const w = d.workload || (d.isRework ? 'rework' : 'unknown')
    const bucket = classSpans[w] ?? classSpans.unknown
    bucket.push({ s, e: ee })
  }
  for (const k of Object.keys(classSpans)) {
    classSeconds[k] = mergeClientSpans(classSpans[k]).reduce((sum, r) => sum + (r.e - r.s), 0)
  }
  const rework = classSeconds.rework
  return {
    totalSec: total,
    activeSec: active,
    waitSec: total !== null ? Math.max(0, total - active) : null,
    reworkSec: rework,
    reworkPct: active > 0 ? Math.round((rework / active) * 1000) / 10 : null,
    normalSec: classSeconds.normal,
    reviewSec: classSeconds.quality,
    syncSec: classSeconds.sync,
    unknownSec: classSeconds.unknown,
    dispatchCount: det.dispatches.length,
    firstStart,
    lastEnd,
    ongoing,
    unknown: false
  }
}
