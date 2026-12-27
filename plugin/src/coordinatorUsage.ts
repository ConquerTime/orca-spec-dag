import { parseTsSec, type LocalRunsBundle } from './localOrchestration.ts'
import type {
  CoordinatorGap,
  CoordinatorGapReason,
  CoordinatorRunUsage,
  CoordinatorUsageLedger,
  TokenBucket
} from './protocol.ts'
import {
  emptyTokenBucket,
  mergeTokenBuckets,
  sumTokenEvents,
  type CoordinatorWindowInput,
  type CoordinatorWindowInfo,
  type TokenCollectionResult,
  type TokenEvent
} from './tokenTailer.ts'
import { round1 } from './stats.mjs'

const TERMINAL_STATUSES: Record<string, true> = {
  completed: true,
  complete: true,
  done: true,
  failed: true,
  error: true,
  cancelled: true,
  canceled: true,
  aborted: true,
  stopped: true,
  circuit_broken: true,
  abandoned: true,
  timed_out: true,
  timeout: true,
  succeeded: true,
  success: true,
  closed: true
}

/**
 * Resolve one coordinator estimate window per Run that declares a coordinator session.
 * A run with any still-active task/dispatch extends to the caller's fixed `asOf`; a run whose
 * tasks are all terminal ends at the last confirmed completion event. Missing start/end stays
 * a gap — never a fixed lookback or wall-clock guess.
 */
export function buildCoordinatorWindows(bundle: LocalRunsBundle, asOf: number): CoordinatorWindowInput[] {
  const out: CoordinatorWindowInput[] = []
  for (const run of bundle.runs.values()) {
    if (!run.coordinatorSessionId) continue
    const tasks = bundle.tasksByRun.get(run.id) ?? []
    const dispatches = bundle.dispatchesByRun.get(run.id) ?? []
    const startTs = parseTsSec(run.createdAt)
    const active =
      (tasks.length === 0 && dispatches.length === 0) ||
      tasks.some((t) => !TERMINAL_STATUSES[t.status.trim().toLowerCase()]) ||
      dispatches.some((d) => !TERMINAL_STATUSES[d.status.trim().toLowerCase()])
    let endTs: number | null
    let extendedToAsOf = false
    if (active) {
      endTs = asOf
      extendedToAsOf = true
    } else {
      const candidates = [
        ...tasks.map((t) => parseTsSec(t.completedAt)),
        ...dispatches.map((d) => d.endTs ?? parseTsSec(d.completedAt))
      ].filter((x): x is number => x !== null && Number.isFinite(x))
      endTs = candidates.length > 0 ? Math.max(...candidates) : null
    }
    let gapReason: CoordinatorGapReason | null = null
    if (startTs === null) gapReason = 'missing_start'
    else if (endTs === null || endTs <= startTs) gapReason = 'missing_end'
    out.push({
      runId: run.id,
      sessionId: run.coordinatorSessionId,
      startTs,
      endTs,
      extendedToAsOf,
      gapReason
    })
  }
  return out
}

export type CoordinatorLedgerInput = {
  mixedRuns?: Set<string>
  runIds: Iterable<string>
  workerTotal: number
  /** Optional timeline analysis window `[windowStart, windowEnd)`; dashboard bills omit it. */
  windowStart?: number | null
  windowEnd?: number | null
  asOf?: number
}

function gapReasonOf(
  reason: CoordinatorGapReason,
  runId: string | null,
  sessionId: string | null,
  events: number,
  tokens: number
): CoordinatorGap {
  return {
    reason,
    runId,
    sessionId,
    events,
    tokens,
    amountKnown: reason !== 'missing_source'
  }
}

export function computeCoordinatorLedger(
  tokenResult: TokenCollectionResult,
  opts: CoordinatorLedgerInput
): CoordinatorUsageLedger {
  const scope = new Set<string>()
  for (const id of opts.runIds) if (id) scope.add(id)
  const mixed = [...scope].filter(id => opts.mixedRuns?.has(id))
  if (mixed.length) {
    const clean = computeCoordinatorLedger(tokenResult, {
      ...opts, runIds: [...scope].filter(id => !opts.mixedRuns?.has(id)), mixedRuns: undefined
    })
    clean.status = clean.runs.length && clean.status !== 'unknown' ? 'partial' : 'unknown'
    clean.sharePct = null
    clean.notes.unshift(`${mixed.length} 个 Run 含其他事项或归属待核实，协调者用量仅在整轮列示，未分摊到需求`)
    for (const id of mixed) clean.gaps.push({ ...gapReasonOf('mixed_items', id, null, 0, 0), amountKnown: false })
    return clean
  }
  const windowStart = opts.windowStart ?? null
  const windowEnd = opts.windowEnd ?? null
  const bounded = windowStart !== null || windowEnd !== null
  const asOf = opts.asOf ?? 0
  const emptyLedger = (): CoordinatorUsageLedger => {
    const bucket = emptyTokenBucket()
    return {
      workerTotal: opts.workerTotal,
      bucket,
      combinedTotal: opts.workerTotal,
      sharePct: null,
      estimated: false,
      windowStart: null,
      windowEnd: null,
      asOf,
      status: 'unassigned',
      runs: [],
      unidentifiable: emptyTokenBucket(),
      unidentifiableEvents: 0,
      gaps: [],
      notes: []
    }
  }
  if (scope.size === 0) return emptyLedger()

  // Legacy callers may only supply byCoordinatorSessionRun; derive windows from it when needed.
  let allWindows: CoordinatorWindowInfo[] = tokenResult.coordinatorWindows ?? []
  if (allWindows.length === 0) {
    const derived: CoordinatorWindowInfo[] = []
    for (const [key, m] of tokenResult.byCoordinatorSessionRun) {
      const idx = key.indexOf(':')
      const runId = m.runId ?? (idx > 0 ? key.slice(0, idx) : '')
      const sessionId = m.sessionId ?? (idx > 0 ? key.slice(idx + 1) : '')
      if (!runId) continue
      derived.push({
        runId,
        sessionId,
        startTs: m.startTs ?? null,
        endTs: m.endTs ?? null,
        extendedToAsOf: Boolean(m.extendedToAsOf),
        gapReason: m.gapReason ?? null
      })
    }
    allWindows = derived
  }
  const windows = allWindows.filter((w) => scope.has(w.runId))
  if (windows.length === 0) return emptyLedger()

  const gapByWindow = new Map<string, CoordinatorGapReason>()
  for (const g of tokenResult.coordinatorWindowGaps ?? []) {
    gapByWindow.set(`${g.runId}:${g.sessionId}`, g.reason)
  }

  const runBuckets: TokenBucket[] = []
  const runs: CoordinatorRunUsage[] = []
  const untimedAssigned = new Map<string, { events: number; tokens: number }>()
  for (const w of windows) {
    const key = `${w.runId}:${w.sessionId}`
    const metric = tokenResult.byCoordinatorSessionRun.get(key)
    let dEvents: TokenEvent[] = []
    if (metric?.events) {
      if (bounded) {
        const kept: TokenEvent[] = []
        for (const ev of metric.events) {
          if (ev.t === null) {
            // No reliable timer: keep it in the full bill only, never inside a bounded window.
            const acc = untimedAssigned.get(w.sessionId) ?? { events: 0, tokens: 0 }
            acc.events += 1
            acc.tokens += ev.input + ev.output + ev.cacheRead + ev.cacheWrite
            untimedAssigned.set(w.sessionId, acc)
            continue
          }
          if ((windowStart === null || ev.t >= windowStart) && (windowEnd === null || ev.t < windowEnd)) kept.push(ev)
        }
        dEvents = kept
      } else {
        dEvents = metric.events
      }
    }
    let bucket: TokenBucket
    if (metric?.events) {
      bucket = sumTokenEvents(dEvents)
    } else if (metric && !bounded) {
      bucket = metric.bucket
    } else {
      bucket = emptyTokenBucket()
    }
    const gapReason = (w.gapReason ?? gapByWindow.get(key) ?? null) as CoordinatorGapReason | null
    runBuckets.push(bucket)
    runs.push({
      runId: w.runId,
      sessionId: w.sessionId,
      startTs: w.startTs,
      endTs: w.endTs,
      extendedToAsOf: w.extendedToAsOf,
      estimated: true,
      bucket,
      events: metric?.events ? dEvents.length : bucket.turns,
      provider: metric?.provider ?? 'unknown',
      model: metric?.model ?? null,
      gapReason
    })
  }
  runs.sort((a, b) => {
    const sa = a.startTs ?? Number.POSITIVE_INFINITY
    const sb = b.startTs ?? Number.POSITIVE_INFINITY
    return sa - sb || a.runId.localeCompare(b.runId)
  })

  const gapMap = new Map<string, CoordinatorGap>()
  const addGap = (g: CoordinatorGap): void => {
    const key = `${g.reason}:${g.runId ?? ''}:${g.sessionId ?? ''}`
    const prev = gapMap.get(key)
    if (!prev) {
      gapMap.set(key, g)
      return
    }
    prev.events += g.events
    prev.tokens += g.tokens
    prev.amountKnown = prev.amountKnown || g.amountKnown
  }
  for (const r of runs) {
    if (!r.gapReason) continue
    addGap(gapReasonOf(r.gapReason, r.runId, r.sessionId, 0, 0))
  }
  for (const [sessionId, acc] of untimedAssigned) {
    addGap(gapReasonOf('missing_event_time', null, sessionId, acc.events, acc.tokens))
  }

  const pending = tokenResult.coordinatorPending ?? []
  const seenPending = new Set<string>()
  const unidentifiableEvents: TokenEvent[] = []
  const overlapEvents: TokenEvent[] = []
  for (let i = 0; i < pending.length; i++) {
    const ev = pending[i]
    const id = `${ev.sessionId}:${ev.key ?? `idx:${i}`}`
    if (seenPending.has(id)) continue
    seenPending.add(id)
    const inScope =
      ev.reason === 'missing_start' || ev.reason === 'missing_end'
        ? ev.runIds.some((rid) => scope.has(rid))
        : ev.runIds.length > 0 && ev.runIds.every((rid) => scope.has(rid))
    if (!inScope) continue
    if (bounded && ev.t !== null) {
      const inClip =
        (windowStart === null || ev.t >= windowStart) && (windowEnd === null || ev.t < windowEnd)
      if (!inClip) continue
    }
    unidentifiableEvents.push(ev)
    let reason: CoordinatorGapReason
    let runId: string | null = null
    if (ev.reason === 'overlapping_runs') {
      reason = 'overlapping_runs'
      overlapEvents.push(ev)
    } else if (ev.reason === 'missing_start') {
      reason = 'missing_start'
      runId = ev.runIds.find((rid) => scope.has(rid)) ?? null
    } else if (ev.reason === 'missing_end') {
      reason = 'missing_end'
      runId = ev.runIds.find((rid) => scope.has(rid)) ?? null
    } else if (ev.reason === 'missing_event_time') {
      reason = 'missing_event_time'
    } else {
      reason = 'outside_window'
    }
    const tokens = ev.input + ev.output + ev.cacheRead + ev.cacheWrite
    addGap(gapReasonOf(reason, runId, ev.sessionId, 1, tokens))
  }

  const overlapBucket = sumTokenEvents(overlapEvents)
  const bucket = mergeTokenBuckets([...runBuckets, overlapBucket])
  const unidentifiable = sumTokenEvents(unidentifiableEvents)
  const workerTotal = opts.workerTotal
  const combinedTotal = workerTotal + bucket.total

  let minStart: number | null = null
  let maxEnd: number | null = null
  for (const w of windows) {
    if (w.startTs !== null && (minStart === null || w.startTs < minStart)) minStart = w.startTs
    if (w.endTs !== null && (maxEnd === null || w.endTs > maxEnd)) maxEnd = w.endTs
  }
  const gaps = [...gapMap.values()]
  const hasAnyGap = gaps.length > 0 || unidentifiableEvents.length > 0
  const allUnknown =
    bucket.total === 0 &&
    gaps.some((g) => g.reason === 'missing_start' || g.reason === 'missing_source' || g.reason === 'missing_end')
  const status: CoordinatorUsageLedger['status'] = allUnknown ? 'unknown' : hasAnyGap ? 'partial' : 'ok'
  const sharePct =
    status === 'unknown' || combinedTotal <= 0
      ? null
      : round1((bucket.total / combinedTotal) * 100)

  const notes: string[] = []
  for (const g of gaps) {
    if (notes.length >= 8) break
    if (g.reason === 'missing_start') notes.push('协调者时段缺少起点，未估算回看窗口')
    else if (g.reason === 'missing_source') notes.push('协调者会话缺少本地日志或会话记录')
    else if (g.reason === 'missing_end') notes.push('协调者时段缺少可确认的结束事件')
    else if (g.reason === 'overlapping_runs') notes.push('同一协调会话跨 Run 交叠事件只计一次，无法归入单个 Run')
    else if (g.reason === 'missing_event_time') notes.push('协调者存在缺少时间戳的用量，未放入任何时段')
    else if (g.reason === 'outside_window') notes.push('协调者存在未命中任何 Run 时段的用量')
  }
  if (runs.some((r) => r.extendedToAsOf)) notes.push('仍有任务活跃，协调者窗口延伸至固定截止点')

  return {
    workerTotal,
    bucket,
    combinedTotal,
    sharePct,
    estimated: true,
    windowStart: minStart,
    windowEnd: maxEnd,
    asOf,
    status,
    runs,
    unidentifiable,
    unidentifiableEvents: unidentifiableEvents.length,
    gaps,
    notes
  }
}
