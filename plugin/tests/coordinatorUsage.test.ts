import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import type { LocalDispatchRecord, LocalRunsBundle, LocalRunRecord, LocalTaskRecord } from '../src/localOrchestration.ts'
import { buildCoordinatorWindows, computeCoordinatorLedger } from '../src/coordinatorUsage.ts'
import { emptyTokenBucket, sumTokenEvents, type TokenCollectionResult } from '../src/tokenTailer.ts'

const at = (h: number, m: number) => Date.UTC(2026, 11, 25, h, m) / 1000
const iso = (s: number) => new Date(s * 1000).toISOString()

function makeRun(id: string, coordinatorSessionId: string | null, createdAt: string | null = iso(at(9, 10))): LocalRunRecord {
  return { id, objective: id, coordinatorSessionId, createdAt, updatedAt: iso(at(10, 15)) }
}

function makeTask(id: string, runId: string, status: string, completedAt: string | null): LocalTaskRecord {
  return {
    id,
    runId,
    parentId: null,
    title: id,
    status,
    deps: [],
    specHint: '',
    resultPrNumbers: [],
    createdAt: iso(at(9, 12)),
    completedAt
  }
}

function makeDisp(id: string, taskId: string, runId: string, s: number | null, e: number | null, status: string): LocalDispatchRecord {
  return {
    dispatchId: id,
    taskId,
    runId,
    assigneeSessionId: `s-${id}`,
    creatorSessionId: 's-coord',
    status,
    dispatchedAt: s === null ? null : iso(s),
    completedAt: e === null ? null : iso(e),
    startTs: s,
    endTs: e,
    retryOfDispatchId: null,
    followUpOfDispatchId: null,
    worktreeId: null,
    worktreeName: null,
    terminalHandle: null,
    dockModel: null,
    lastFailure: ''
  }
}

function makeBundle(opts: {
  run: LocalRunRecord
  tasks?: LocalTaskRecord[]
  dispatches?: LocalDispatchRecord[]
}): LocalRunsBundle {
  const tasks = opts.tasks ?? []
  const dispatches = opts.dispatches ?? []
  const dispatchesByTask = new Map<string, LocalDispatchRecord[]>()
  for (const d of dispatches) {
    const arr = dispatchesByTask.get(d.taskId) ?? []
    arr.push(d)
    dispatchesByTask.set(d.taskId, arr)
  }
  return {
    available: true,
    note: 'ok',
    runs: new Map([[opts.run.id, opts.run]]),
    tasksByRun: new Map([[opts.run.id, tasks]]),
    dispatchesByRun: new Map([[opts.run.id, dispatches]]),
    dispatchesByTask,
    allDispatches: dispatches,
    boundTerminalByDispatch: new Map()
  }
}

test('one finished task with another still active extends the coordinator window to the fixed cutoff', () => {
  const run = makeRun('r1', 's-coord')
  const bundle = makeBundle({
    run,
    tasks: [
      makeTask('tA', 'r1', 'completed', iso(at(9, 45))),
      makeTask('tB', 'r1', 'dispatched', null)
    ],
    dispatches: [
      makeDisp('dA', 'tA', 'r1', at(9, 15), at(9, 45), 'completed'),
      makeDisp('dB', 'tB', 'r1', at(9, 15), null, 'dispatched')
    ]
  })
  const [win] = buildCoordinatorWindows(bundle, at(10, 0))
  assert.ok(win)
  assert.equal(win.runId, 'r1')
  assert.equal(win.sessionId, 's-coord')
  assert.equal(win.startTs, at(9, 10))
  assert.equal(win.endTs, at(10, 0))
  assert.equal(win.extendedToAsOf, true)
  assert.equal(win.gapReason, null)
})

test('coordinator windows end at the last confirmed completion, and missing start or end stays a gap', () => {
  const doneBundle = makeBundle({
    run: makeRun('r1', 's-coord'),
    tasks: [
      makeTask('tA', 'r1', 'completed', iso(at(9, 45))),
      makeTask('tB', 'r1', 'completed', iso(at(10, 10)))
    ],
    dispatches: [
      makeDisp('dA', 'tA', 'r1', at(9, 15), at(9, 45), 'completed'),
      makeDisp('dB', 'tB', 'r1', at(10, 0), at(10, 10), 'completed')
    ]
  })
  const [done] = buildCoordinatorWindows(doneBundle, at(11, 0))
  assert.equal(done.endTs, at(10, 10))
  assert.equal(done.extendedToAsOf, false)
  assert.equal(done.gapReason, null)

  const noStartBundle = makeBundle({
    run: makeRun('r2', 's-coord', null),
    tasks: [makeTask('tC', 'r2', 'completed', iso(at(9, 45)))]
  })
  const [noStart] = buildCoordinatorWindows(noStartBundle, at(11, 0))
  assert.equal(noStart.startTs, null)
  assert.equal(noStart.gapReason, 'missing_start')
  // Never guesses a fixed lookback window.
  assert.equal(noStart.endTs, at(9, 45))

  const noEndBundle = makeBundle({
    run: makeRun('r3', 's-coord'),
    tasks: [makeTask('tD', 'r3', 'completed', null)]
  })
  const [noEnd] = buildCoordinatorWindows(noEndBundle, at(11, 0))
  assert.equal(noEnd.endTs, null)
  assert.equal(noEnd.extendedToAsOf, false)
  assert.equal(noEnd.gapReason, 'missing_end')
})

function bucketOf(input: number) {
  return {
    ...emptyTokenBucket(),
    input,
    total: input,
    nonCache: input,
    turns: input > 0 ? 1 : 0
  }
}

test('coordinator ledger separates Worker and coordinator, dedupes cross-Run overlaps, and records gaps', () => {
  const runMetric = (
    runId: string,
    input: number,
    extra: { startTs?: number | null; endTs?: number | null; extendedToAsOf?: boolean; gapReason?: 'missing_start' | null }
  ) => ({
    sessionId: 's-coord',
    provider: 'claude',
    model: 'c1',
    provenance: 'interval_approx' as const,
    bucket: bucketOf(input),
    runId,
    startTs: extra.startTs ?? null,
    endTs: extra.endTs ?? null,
    extendedToAsOf: Boolean(extra.extendedToAsOf),
    ...(extra.gapReason ? { gapReason: extra.gapReason } : {})
  })
  const tokenResult: TokenCollectionResult = {
    byDispatch: new Map(),
    byCoordinatorSessionRun: new Map([
      ['r1:s-coord', runMetric('r1', 10000, { startTs: 1000, endTs: 3000 })],
      ['r2:s-coord', runMetric('r2', 15000, { startTs: 2000, endTs: 4000, extendedToAsOf: true })],
      ['r3:s-coord', runMetric('r3', 0, { gapReason: 'missing_start' })]
    ]),
    coordinatorWindows: [
      { runId: 'r1', sessionId: 's-coord', startTs: 1000, endTs: 3000, extendedToAsOf: false, gapReason: null },
      { runId: 'r2', sessionId: 's-coord', startTs: 2000, endTs: 4000, extendedToAsOf: true, gapReason: null },
      { runId: 'r3', sessionId: 's-coord', startTs: null, endTs: 4000, extendedToAsOf: false, gapReason: 'missing_start' }
    ],
    coordinatorPending: [
      {
        key: 'c-overlap',
        t: 2500,
        model: 'c1',
        input: 5000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        sessionId: 's-coord',
        provider: 'claude',
        runIds: ['r1', 'r2'],
        reason: 'overlapping_runs'
      },
      {
        key: 'c-nostart',
        t: 1500,
        model: 'c1',
        input: 2000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        sessionId: 's-coord',
        provider: 'claude',
        runIds: ['r3'],
        reason: 'missing_start'
      },
      {
        key: 'c-notime',
        t: null,
        model: 'c1',
        input: 1000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        sessionId: 's-coord',
        provider: 'claude',
        runIds: ['r1', 'r2', 'r3'],
        reason: 'missing_event_time'
      }
    ],
    coordinatorWindowGaps: [{ runId: 'r3', sessionId: 's-coord', reason: 'missing_start' }],
    coveragePct: 100,
    cacheHits: 0,
    totalSessions: 1,
    collectedAt: '2026-12-25T10:00:00Z'
  }

  const ledger = computeCoordinatorLedger(tokenResult, {
    runIds: ['r1', 'r2', 'r3'],
    workerTotal: 170000,
    asOf: 4000
  })
  assert.equal(ledger.workerTotal, 170000)
  assert.equal(ledger.bucket.total, 30000)
  assert.equal(ledger.combinedTotal, 200000)
  assert.equal(ledger.sharePct, 15)
  assert.equal(ledger.estimated, true)
  assert.equal(ledger.windowStart, 1000)
  assert.equal(ledger.windowEnd, 4000)
  assert.equal(ledger.runs.length, 3)
  assert.equal(ledger.runs.find((r) => r.runId === 'r1')?.bucket.total, 10000)
  const r2 = ledger.runs.find((r) => r.runId === 'r2')!
  assert.equal(r2.bucket.total, 15000)
  assert.equal(r2.extendedToAsOf, true)
  assert.equal(ledger.runs.find((r) => r.runId === 'r3')?.gapReason, 'missing_start')
  assert.equal(ledger.runs.find((r) => r.runId === 'r3')?.startTs, null)

  // Overlap is counted once in the coordinator total and listed as indistinguishable,
  // while missing start/time usage stays out of the attributed total.
  assert.equal(ledger.unidentifiable.total, 5000 + 2000 + 1000)
  assert.equal(ledger.unidentifiableEvents, 3)
  const gapTokens = (reason: string) => ledger.gaps.filter((g) => g.reason === reason).reduce((s, g) => s + g.tokens, 0)
  assert.equal(gapTokens('overlapping_runs'), 5000)
  assert.equal(gapTokens('missing_start'), 2000)
  assert.equal(gapTokens('missing_event_time'), 1000)
  assert.equal(ledger.status, 'partial')

  // Narrowing to one Run of a shared session never turns overlap/no-time usage into that Run's own.
  const r1Only = computeCoordinatorLedger(tokenResult, {
    runIds: ['r1'],
    workerTotal: 10000,
    asOf: 4000
  })
  assert.equal(r1Only.bucket.total, 10000)
  assert.equal(r1Only.runs.length, 1)
  assert.equal(r1Only.unidentifiable.total, 0)
  assert.equal(r1Only.sharePct, 50)
})

test('bounded coordinator windows exclude untimed events and record a gap while full bills keep them', () => {
  const mk = (t: number | null, input: number) => ({
    key: `ev-${t ?? 'none'}-${input}`,
    t,
    model: 'c1',
    input,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0
  })
  const events = [mk(1500, 300), mk(2500, 200), mk(null, 700)]
  const tokenResult: TokenCollectionResult = {
    byDispatch: new Map(),
    byCoordinatorSessionRun: new Map([
      [
        'r1:s-coord',
        {
          sessionId: 's-coord',
          provider: 'claude',
          model: 'c1',
          provenance: 'interval_approx' as const,
          bucket: sumTokenEvents(events),
          events,
          runId: 'r1',
          startTs: 1000,
          endTs: 3000,
          extendedToAsOf: false
        }
      ]
    ]),
    coordinatorWindows: [
      { runId: 'r1', sessionId: 's-coord', startTs: 1000, endTs: 3000, extendedToAsOf: false, gapReason: null }
    ],
    coordinatorPending: [],
    coordinatorWindowGaps: [],
    coveragePct: 100,
    cacheHits: 0,
    totalSessions: 1,
    collectedAt: '2026-12-25T10:00:00Z'
  }

  const bounded = computeCoordinatorLedger(tokenResult, {
    runIds: ['r1'],
    workerTotal: 0,
    asOf: 4000,
    windowStart: 1000,
    windowEnd: 2000
  })
  assert.equal(bounded.bucket.total, 300)
  assert.equal(bounded.runs[0].bucket.total, 300)
  assert.equal(bounded.runs[0].events, 1)
  assert.equal(bounded.unidentifiable.total, 0)
  const untimedGap = bounded.gaps.find((g) => g.reason === 'missing_event_time')
  assert.ok(untimedGap)
  assert.equal(untimedGap?.events, 1)
  assert.equal(untimedGap?.tokens, 700)
  assert.equal(bounded.status, 'partial')

  const unbounded = computeCoordinatorLedger(tokenResult, {
    runIds: ['r1'],
    workerTotal: 0,
    asOf: 4000
  })
  assert.equal(unbounded.bucket.total, 1200)
  assert.equal(unbounded.runs[0].bucket.total, 1200)
  assert.equal(unbounded.status, 'ok')
})
