// Windowed, deduplicated Worker token aggregation over the timeline's dispatch scope.
// Attribution happens once in tokenTailer.collect over the complete related dispatch set;
// this module only clips already-attributed events to `[windowStart, windowEnd)`.

import type {
  TimelineTokenUsage,
  TokenAttributionReason,
  TokenBucket,
  TokenPendingReason
} from './protocol.ts'
import {
  providerCoverageNote,
  sumTokenEvents,
  type TokenCollectionResult,
  type TokenEvent
} from './tokenTailer.ts'

const PROVIDER_ORDER = ['claude', 'codex', 'antigravity', 'omp', 'unknown']
const REASON_ORDER: TokenAttributionReason[] = [
  'overlapping_dispatches',
  'no_matching_dispatch',
  'missing_event_time',
  'missing_source',
  'summary_only'
]

export type TokenScopeInput = {
  dispatchIds: Iterable<string>
  windowStart: number | null
  windowEnd: number | null
}

export function computeTimelineTokenUsage(
  tokenResult: TokenCollectionResult,
  opts: TokenScopeInput
): TimelineTokenUsage {
  const bounded = opts.windowStart !== null || opts.windowEnd !== null
  const ids = new Set<string>()
  for (const id of opts.dispatchIds) {
    if (id) ids.add(id)
  }

  const attributedEvents: TokenEvent[] = []
  const untimedEvents: TokenEvent[] = []
  const summaryBuckets: TokenBucket[] = []
  const seenAttributed = new Set<string>()
  const providers = new Set<string>()
  const sessionsInScope = new Set<string>()
  let dispatchWithEvents = 0
  let dispatchSummaryOnly = 0
  let dispatchMissing = 0

  for (const id of ids) {
    const metric = tokenResult.byDispatch.get(id)
    if (!metric) {
      dispatchMissing++
      providers.add('unknown')
      continue
    }
    if (metric.sessionId) sessionsInScope.add(metric.sessionId)
    const provider = metric.provider || 'unknown'
    const detail = metric.detail ?? (metric.events ? 'events' : 'summary_only')
    if (detail === 'missing' || metric.provenance === 'unknown_missing') {
      dispatchMissing++
      providers.add(provider)
      continue
    }
    providers.add(provider)
    if (detail === 'summary_only' || !metric.events) {
      dispatchSummaryOnly++
      // Full-bill (unbounded) view can keep the session summary; any bounded window is unknown.
      if (!bounded) summaryBuckets.push(metric.usage)
      continue
    }
    dispatchWithEvents++
    metric.events.forEach((ev, idx) => {
      const key = `${metric.sessionId}:${ev.key ?? `idx:${idx}`}`
      if (seenAttributed.has(key)) return
      seenAttributed.add(key)
      if (ev.t === null) {
        untimedEvents.push(ev)
        if (!bounded) attributedEvents.push(ev)
        return
      }
      const inWindow =
        !bounded ||
        ((opts.windowStart === null || ev.t >= opts.windowStart) &&
          (opts.windowEnd === null || ev.t < opts.windowEnd))
      if (inWindow) attributedEvents.push(ev)
    })
  }

  const pendingIncluded: TokenEvent[] = []
  const pendingByReason = new Map<TokenAttributionReason, TokenEvent[]>()
  const seenPending = new Set<string>()
  for (const ev of tokenResult.pending ?? []) {
    if (!sessionsInScope.has(ev.sessionId)) continue
    const key = `${ev.sessionId}:${ev.key ?? ''}`
    if (seenPending.has(key)) continue
    seenPending.add(key)
    // Time-bearing pending events follow the window; time-missing ones stay listed as pending
    // (never placed into the attributed window bucket) because they cannot belong to another window.
    if (ev.t !== null && bounded) {
      const inWindow =
        (opts.windowStart === null || ev.t >= opts.windowStart) &&
        (opts.windowEnd === null || ev.t < opts.windowEnd)
      if (!inWindow) continue
    }
    pendingIncluded.push(ev)
    const arr = pendingByReason.get(ev.reason) ?? []
    arr.push(ev)
    pendingByReason.set(ev.reason, arr)
  }

  const eventBucket = sumTokenEvents(attributedEvents)
  let bucketInput = eventBucket.input
  let bucketOutput = eventBucket.output
  let bucketCacheRead = eventBucket.cacheRead
  let bucketCacheWrite = eventBucket.cacheWrite
  let bucketTotal = eventBucket.total
  let bucketNonCache = eventBucket.nonCache
  let bucketTurns = eventBucket.turns
  let bucketPrimaryModel = eventBucket.primaryModel
  let primaryModelWeight = eventBucket.primaryModel ? eventBucket.turns : 0
  for (const summary of summaryBuckets) {
    bucketInput += summary.input
    bucketOutput += summary.output
    bucketCacheRead += summary.cacheRead
    bucketCacheWrite += summary.cacheWrite
    bucketTotal += summary.total
    bucketNonCache += summary.nonCache
    bucketTurns += summary.turns
    if (summary.primaryModel && summary.turns > primaryModelWeight) {
      bucketPrimaryModel = summary.primaryModel
      primaryModelWeight = summary.turns
    }
  }
  const bucketDenom = bucketInput + bucketCacheRead
  const bucket: TokenBucket = {
    input: bucketInput,
    output: bucketOutput,
    cacheRead: bucketCacheRead,
    cacheWrite: bucketCacheWrite,
    total: bucketTotal,
    nonCache: bucketNonCache,
    turns: bucketTurns,
    cacheHitRate: bucketDenom > 0 ? Math.round((bucketCacheRead / bucketDenom) * 1000) / 10 : 0,
    primaryModel: bucketPrimaryModel
  }
  const pending = sumTokenEvents(pendingIncluded)
  const untimed = sumTokenEvents(untimedEvents)
  const pendingReasons: TokenPendingReason[] = []
  for (const reason of REASON_ORDER) {
    const events = pendingByReason.get(reason)
    if (!events || events.length === 0) continue
    pendingReasons.push({
      reason,
      events: events.length,
      tokens: sumTokenEvents(events).total
    })
  }

  const notes: string[] = []
  const seenNotes = new Set<string>()
  const orderedProviders = [
    ...PROVIDER_ORDER.filter((p) => providers.has(p)),
    ...[...providers].filter((p) => !PROVIDER_ORDER.includes(p)).sort()
  ]
  for (const p of orderedProviders) {
    const note = providerCoverageNote(p)
    if (!seenNotes.has(note)) {
      seenNotes.add(note)
      notes.push(note)
    }
  }
  if (dispatchSummaryOnly > 0) {
    notes.push(
      bounded
        ? `${dispatchSummaryOnly} 个派发仅有会话汇总（摘要不足），已尝试回源；时段用量显示未知`
        : `${dispatchSummaryOnly} 个派发仅有会话汇总（摘要不足），按全量账单计入`
    )
  }
  if (dispatchMissing > 0) {
    notes.push(`${dispatchMissing} 个派发缺少可用日志或会话记录，用量未知`)
  }
  if (pendingIncluded.length > 0) {
    notes.push(`${pendingIncluded.length} 条用量归属待定，未计入任何派发`)
  }
  if (untimedEvents.length > 0) {
    notes.push(
      bounded
        ? `${untimedEvents.length} 条已归属用量缺少时间戳，仅计入全量账单，未放入时段`
        : `${untimedEvents.length} 条已归属用量缺少时间戳，计入全量账单但无法放入时段`
    )
  }

  let status: 'ok' | 'partial' | 'unknown'
  if (ids.size === 0) {
    status = 'unknown'
  } else if (dispatchWithEvents === 0 && (bounded || bucket.total === 0)) {
    status = 'unknown'
  } else if (
    dispatchMissing > 0 ||
    dispatchSummaryOnly > 0 ||
    pendingIncluded.length > 0 ||
    (bounded && untimedEvents.length > 0)
  ) {
    status = 'partial'
  } else {
    status = 'ok'
  }

  return {
    windowStart: opts.windowStart,
    windowEnd: opts.windowEnd,
    bucket,
    pending,
    pendingEvents: pendingIncluded.length,
    pendingReasons,
    untimed,
    untimedEvents: untimedEvents.length,
    coverage: {
      dispatchTotal: ids.size,
      dispatchWithEvents,
      dispatchSummaryOnly,
      dispatchMissing,
      notes
    },
    status
  }
}
