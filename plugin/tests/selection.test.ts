import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import type {
  SnapshotResolvedScope,
  SnapshotTraceEvent,
  SnapshotTurnItem
} from '../src/protocol.ts'
import { buildSelectionData, selectionReportProjection } from '../src/selection.mjs'
import { lookupModelPrice } from '../src/modelPricing.mjs'

function scope(partial: Partial<SnapshotResolvedScope> = {}): SnapshotResolvedScope {
  return {
    kind: 'selection',
    label: '时间选区 1000–1300',
    entityKind: null,
    botName: null,
    projectKey: null,
    specKey: null,
    runId: null,
    taskId: null,
    dispatchId: null,
    runIds: ['r1'],
    taskIds: ['t1'],
    dispatchIds: ['d1'],
    windowStart: null,
    windowEnd: null,
    range: 'all',
    selection: { start: 1000, end: 1300 },
    ...partial
  }
}

function workerTurn(
  turnId: string,
  at: number | null,
  tokens: { input: number; output?: number; cacheRead?: number; cacheWrite?: number },
  model = 'claude-sonnet-4-5',
  dispatchId = 'd1'
): SnapshotTurnItem {
  const output = tokens.output ?? 0
  const cacheRead = tokens.cacheRead ?? 0
  const cacheWrite = tokens.cacheWrite ?? 0
  return {
    turnId,
    kind: 'worker',
    dispatchId,
    taskId: 't1',
    runId: 'r1',
    provider: 'claude',
    model,
    at,
    input: tokens.input,
    output,
    cacheRead,
    cacheWrite,
    total: tokens.input + output + cacheRead + cacheWrite,
    provenance: 'exact_exclusive',
    attribution: 'exact_exclusive',
    reason: null,
    missing: false
  }
}

function traceEvent(partial: Partial<SnapshotTraceEvent> & Pick<SnapshotTraceEvent, 'eventId' | 'kind'>): SnapshotTraceEvent {
  return {
    evidenceRef: `ev-${partial.eventId}`,
    provider: 'claude',
    sessionId: 'sid-d1',
    dispatchId: 'd1',
    turnId: null,
    callId: null,
    toolFamily: null,
    toolName: null,
    state: 'point',
    outcome: null,
    confidence: 'observed',
    basis: '',
    at: null,
    start: null,
    end: null,
    durationSec: null,
    usageTurnId: null,
    errorClass: null,
    compaction: null,
    missing: false,
    reason: null,
    sourceVersion: 'v1',
    agentId: null,
    parentAgentId: null,
    ...partial
  }
}

function fixtureTurns(): SnapshotTurnItem[] {
  return [
    // before window: baseline cumulative start
    workerTurn('t-before', 900, { input: 700 }),
    // boundary start is included (left-closed)
    workerTurn('t-start', 1000, { input: 100, output: 50, cacheRead: 100 }),
    // peak inside window
    workerTurn('t-peak', 1100, { input: 200, output: 50, cacheRead: 800 }),
    // boundary end is excluded (right-open)
    workerTurn('t-end', 1300, { input: 999 }),
    // after window: background only
    workerTurn('t-after', 1400, { input: 300 })
  ]
}

test('selection clips left-closed right-open, keeps cumulative start, and matches event vs bucket totals', () => {
  const turns = fixtureTurns()
  const events = buildSelectionData({
    scope: scope(),
    asOf: 2000,
    asOfIso: new Date(2000 * 1000).toISOString(),
    turns,
    filters: { granularity: 'events' },
    markersAccess: 'unverified'
  })
  assert.equal(events.window.start, 1000)
  assert.equal(events.window.end, 1300)
  assert.equal(events.window.asOf, 2000)
  assert.equal(events.window.clippedByAsOf, false)
  assert.equal(events.granularity, 'events')
  assert.deepEqual(events.cumulativeStart, { total: 700, input: 700, output: 0, cacheRead: 0, cacheWrite: 0 })
  // [1000,1300): t-start + t-peak = 100+50+100 + 200+50+800 = 1300
  assert.equal(events.usage.total, 1300)
  assert.equal(events.usage.input, 300)
  assert.equal(events.usage.output, 100)
  assert.equal(events.usage.cacheRead, 900)
  assert.equal(events.usage.cacheWrite, 0)
  assert.equal(events.usage.nonCache, 400)
  assert.equal(events.usage.turns, 2)
  // ΣR / (ΣI + ΣR) = 900 / (300 + 900) = 75%
  assert.equal(events.usage.cacheHitRate, 75)
  assert.deepEqual(events.cumulativeEnd, { total: 2000, input: 1000, output: 100, cacheRead: 900, cacheWrite: 0 })
  assert.deepEqual(events.points.map((p) => p.turnId), ['t-start', 't-peak'])
  // cumulative starts at baseline 700: 700 + 250 = 950, then 950 + 1050 = 2000
  assert.deepEqual(events.points.map((p) => p.cumulative.total), [950, 2000])
  assert.equal(events.points[1].isPeak, true)
  assert.equal(events.points[0].isPeak, false)
  assert.equal(events.peak?.turnId, 't-peak')
  assert.equal(events.peak?.total, 1050)
  assert.equal(events.peak?.causal, false)
  assert.equal(events.status, 'ok')

  const buckets = buildSelectionData({
    scope: scope(),
    asOf: 2000,
    asOfIso: new Date(2000 * 1000).toISOString(),
    turns,
    filters: { granularity: 'buckets', bucketSec: 150 },
    markersAccess: 'unverified'
  })
  assert.equal(buckets.granularity, 'buckets')
  assert.equal(buckets.bucketSec, 150)
  assert.equal(buckets.bucketCount, 2)
  assert.equal(buckets.buckets.length, 2)
  assert.deepEqual(
    buckets.buckets.map((b) => [b.bucketStart, b.bucketEnd]),
    [
      [1000, 1150],
      [1150, 1300]
    ]
  )
  assert.equal(buckets.usage.total, events.usage.total)
  assert.equal(buckets.usage.input, events.usage.input)
  assert.equal(buckets.usage.cacheRead, events.usage.cacheRead)
  const bucketTotal = buckets.buckets.reduce((sum, b) => sum + b.usage.total, 0)
  assert.equal(bucketTotal, events.usage.total)
  assert.equal(buckets.buckets[0].turns, 2)
  assert.equal(buckets.buckets[1].turns, 0)
  assert.equal(buckets.buckets[0].peakTurnId, 't-peak')
  assert.equal(buckets.buckets[1].hasEvents, false)
  assert.deepEqual(buckets.buckets[0].cumulativeStart, events.cumulativeStart)
  assert.equal(buckets.buckets[0].cumulativeEnd.total, 2000)
  assert.equal(buckets.buckets[1].cumulativeEnd.total, 2000)
  // Zooming (events vs buckets) never changes the peak or totals.
  assert.equal(buckets.peak?.turnId, events.peak?.turnId)
  assert.equal(buckets.peak?.total, events.peak?.total)
})

test('selection lists out-of-window background separately and never counts it', () => {
  const data = buildSelectionData({
    scope: scope(),
    asOf: 2000,
    asOfIso: new Date(2000 * 1000).toISOString(),
    turns: fixtureTurns(),
    filters: { granularity: 'events' },
    markersAccess: 'unverified'
  })
  // The right-open boundary event at 1300 is excluded from the window and listed after it as background.
  assert.equal(data.background.usage.length, 3)
  const before = data.background.usage.find((b) => b.turnId === 't-before')!
  const boundary = data.background.usage.find((b) => b.turnId === 't-end')!
  const after = data.background.usage.find((b) => b.turnId === 't-after')!
  assert.equal(before.position, 'before')
  assert.equal(before.counted, false)
  assert.equal(before.total, 700)
  assert.equal(before.deltaSec, 100)
  assert.equal(boundary.position, 'after')
  assert.equal(boundary.counted, false)
  assert.equal(boundary.deltaSec, 0)
  assert.equal(after.position, 'after')
  assert.equal(after.counted, false)
  assert.equal(after.total, 300)
  assert.equal(after.deltaSec, 100)
  assert.ok(data.background.note.includes('不计入'))
  // Window usage and peak ignore the 999-token boundary event and both background events.
  assert.equal(data.usage.total, 1300)
  assert.equal(data.peak?.turnId, 't-peak')
})

test('selection pricing exposes source, priced subtotal only, and unpriced coverage', () => {
  const turns = [
    // Sonnet 4.5 official standard price: $3 input, $15 output, $0.30 cache read per 1M tokens.
    // 1M input + 0.1M output + 0.2M cache read = 3 + 1.5 + 0.06 = $4.56 fixed expected amount.
    workerTurn('t-priced', 1050, { input: 1_000_000, output: 100_000, cacheRead: 200_000 }, 'claude-sonnet-4-5'),
    workerTurn('t-missing', 1100, { input: 500_000, output: 10_000 }, 'mystery-model-x')
  ]
  const data = buildSelectionData({
    scope: scope(),
    asOf: 2000,
    asOfIso: new Date(2000 * 1000).toISOString(),
    turns,
    filters: { granularity: 'events' },
    markersAccess: 'unverified'
  })
  const pricing = data.pricing
  assert.equal(pricing.currency, 'USD')
  assert.equal(pricing.unit, 'per_1M_tokens')
  assert.ok(pricing.source.length > 0)
  assert.equal(pricing.sourceUrl, 'https://platform.claude.com/docs/en/about-claude/pricing')
  assert.equal(pricing.effectiveFrom, null)
  assert.equal(pricing.verifiedAt, '2026-12-26')
  assert.equal(pricing.referenceEstimate, true)
  assert.ok(pricing.basis.includes('标准'))
  assert.ok(pricing.catalogVersion.length > 0)
  const priced = pricing.models.find((m) => m.model === 'claude-sonnet-4-5')!
  const missing = pricing.models.find((m) => m.model === 'mystery-model-x')!
  assert.equal(priced.priced, true)
  assert.equal(priced.cost, 4.56)
  assert.equal(missing.priced, false)
  assert.equal(missing.cost, null)
  assert.equal(missing.reason, 'price_missing')
  assert.ok(priced.unitPrices)
  assert.ok(priced.source && priced.basis && priced.verifiedAt === '2026-12-26')
  assert.equal(priced.effectiveFrom, null)
  assert.equal(pricing.pricedSubtotal, 4.56)
  assert.deepEqual(pricing.pricedModels, ['claude-sonnet-4-5'])
  assert.deepEqual(pricing.unpricedModels, ['mystery-model-x'])
  assert.equal(pricing.uncoveredTokens, 510_000)
  assert.equal(pricing.uncoveredTurns, 1)
  assert.ok(pricing.note.includes('已定价'))
  // Unknown models are never priced as zero silently.
  const unknown = lookupModelPrice('mystery-model-x')
  assert.equal(unknown.priced, false)
  assert.equal(unknown.reason, 'price_missing')
})

test('peak call linkage marks time-adjacent tool returns as non-causal clues', () => {
  const traceEvents: SnapshotTraceEvent[] = [
    traceEvent({
      eventId: 'tool-near',
      kind: 'tool',
      callId: 'call-near',
      toolName: 'Bash',
      toolFamily: 'shell',
      state: 'paired',
      outcome: 'ok',
      start: 1080,
      end: 1095,
      at: 1095,
      durationSec: 15
    }),
    traceEvent({
      eventId: 'compact-near',
      kind: 'compaction',
      at: 1120,
      compaction: { trigger: 'auto', preTokens: 1000, postTokens: 200 }
    }),
    traceEvent({
      eventId: 'error-far',
      kind: 'error',
      at: 1600,
      outcome: 'error',
      errorClass: 'tool_error'
    })
  ]
  const data = buildSelectionData({
    scope: scope(),
    asOf: 2000,
    asOfIso: new Date(2000 * 1000).toISOString(),
    turns: fixtureTurns(),
    traceEvents,
    filters: { granularity: 'events' },
    markersAccess: 'verified'
  })
  assert.equal(data.markers.access, 'verified')
  assert.deepEqual(data.markers.events.map((m) => m.kind), ['tool', 'compaction'])
  // Out-of-window trace event is background only.
  assert.equal(data.background.trace.length, 1)
  assert.equal(data.background.trace[0].eventId, 'error-far')
  assert.equal(data.background.trace[0].position, 'after')
  assert.equal(data.background.trace[0].counted, false)

  const peak = data.peak!
  assert.equal(peak.turnId, 't-peak')
  assert.equal(peak.locate.dispatchId, 'd1')
  assert.ok(peak.locate.waterfallRowId.startsWith('event:') || peak.locate.waterfallRowId.startsWith('usage:'))
  // The tool return is only adjacent in time, not a proven cause of the input increase.
  assert.equal(peak.call?.relation, 'same_dispatch_nearby')
  assert.equal(peak.call?.causal, false)
  assert.ok(peak.call?.note.includes('不能直接认定'))
  const adjacent = peak.adjacentToolReturns.find((a) => a.eventId === 'tool-near')
  assert.ok(adjacent)
  assert.equal(adjacent!.relation, 'time_adjacent')
  assert.equal(adjacent!.causal, false)
  assert.equal(adjacent!.deltaSec, 5)
  assert.ok(adjacent!.note.includes('不直接认定'))
  assert.ok(peak.note.includes('不直接认定'))
  assert.equal(data.peak?.causal, false)

  // Projection used by the report keeps the same usage/cutoff and non-causal flags.
  const projection = selectionReportProjection(data)
  assert.deepEqual(projection.window, data.window)
  assert.deepEqual(projection.usage, data.usage)
  assert.deepEqual(projection.pricing, data.pricing)
  assert.equal(projection.peak?.adjacentToolReturns[0].causal, false)
  assert.equal(projection.background.usage.length, 3)
})

test('selection links same-record usage to its call without claiming causality, and rejects out-of-scope windows', () => {
  const traceEvents: SnapshotTraceEvent[] = [
    traceEvent({
      eventId: 'model-peak',
      kind: 'model_activity',
      state: 'interval',
      confidence: 'estimated',
      start: 1090,
      end: 1100,
      at: 1100,
      durationSec: 10,
      turnId: 't-peak',
      usageTurnId: 't-peak'
    }),
    traceEvent({
      eventId: 'tool-same',
      kind: 'tool',
      callId: 'call-same',
      toolName: 'Grep',
      toolFamily: 'file',
      state: 'paired',
      outcome: 'ok',
      start: 1099,
      end: 1101,
      at: 1101,
      durationSec: 2,
      usageTurnId: 't-peak'
    })
  ]
  const data = buildSelectionData({
    scope: scope(),
    asOf: 2000,
    asOfIso: new Date(2000 * 1000).toISOString(),
    turns: fixtureTurns(),
    traceEvents,
    filters: { granularity: 'events' },
    markersAccess: 'verified'
  })
  assert.equal(data.peak?.call?.relation, 'same_usage_record')
  assert.equal(data.peak?.call?.eventId, 'tool-same')
  assert.equal(data.peak?.call?.waterfallRowId, 'event:tool-same')
  assert.equal(data.peak?.call?.causal, false)
  assert.equal(
    data.peak?.adjacentToolReturns.some((a) => a.eventId === 'tool-same'),
    false
  )

  // Unverified clients (read-only CLI/report) still get identical usage but no trace markers or trace background.
  const unverified = buildSelectionData({
    scope: scope(),
    asOf: 2000,
    asOfIso: new Date(2000 * 1000).toISOString(),
    turns: fixtureTurns(),
    filters: { granularity: 'events' },
    markersAccess: 'unverified'
  })
  assert.deepEqual(unverified.usage, data.usage)
  assert.deepEqual(unverified.window, data.window)
  assert.deepEqual(unverified.pricing, data.pricing)
  assert.equal(unverified.markers.access, 'unverified')
  assert.equal(unverified.markers.events.length, 0)
  assert.equal(unverified.markers.gaps[0].code, 'host_verification_unavailable')
  assert.equal(unverified.background.trace.length, 0)

  // Querying outside the frozen scope never silently returns out-of-scope usage.
  const cross = buildSelectionData({
    scope: scope({ windowStart: 1000, windowEnd: 1300 }),
    asOf: 2000,
    asOfIso: new Date(2000 * 1000).toISOString(),
    turns: fixtureTurns(),
    filters: { granularity: 'events', windowStart: 800, windowEnd: 1200 },
    markersAccess: 'unverified'
  })
  assert.equal(cross.usage.total, 0)
  assert.equal(cross.status, 'unknown')
  assert.ok(cross.gaps.some((g) => g.code === 'cross_scope_window'))
  assert.equal(cross.background.usage.length, 0)
})
