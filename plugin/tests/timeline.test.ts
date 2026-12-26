import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import type { DiscoveredSpec } from '../src/discovery.ts'
import type { GhRepoGraph } from '../src/githubSync.ts'
import type { HostSnapshot, LocalDispatchRecord, LocalRunsBundle, LocalTaskRecord } from '../src/localOrchestration.ts'
import { projectRunDashboard, projectSpecDashboard } from '../src/projection.ts'
import { projectTimeline } from '../src/timeline.ts'
import {
  clipRanges,
  clippedActiveSegments,
  computeTimeMetrics,
  peakOverlap,
  unionSeconds,
  type TimedDispatchInput
} from '../src/timeStats.ts'
import { DEFAULT_SETTINGS, type SyncFreshness } from '../src/protocol.ts'
import {
  emptyTokenBucket,
  sumTokenEvents,
  type PendingTokenEvent,
  type TokenCollectionResult,
  type TokenEvent
} from '../src/tokenTailer.ts'
import { computeTimelineTokenUsage } from '../src/tokenUsage.ts'

const DAY = 86400
// Use real epoch time so projection's Date.now()-based all-time metrics stay coherent;
// timeline metric assertions pass NOW explicitly for determinism.
const NOW = Math.floor(Date.now() / 1000)

function makeFreshness(): SyncFreshness {
  return {
    localAt: new Date(NOW * 1000).toISOString(),
    localAvailable: true,
    localNote: 'ok',
    tokensAt: new Date(NOW * 1000).toISOString(),
    tokenCoveragePct: 100,
    tokenCacheHits: 0,
    tokenTotalSessions: 1,
    githubStatus: 'live',
    githubSyncedAt: new Date(NOW * 1000).toISOString(),
    githubNote: 'live',
    watching: false,
    rev: 1
  }
}

function makeTask(partial: Partial<LocalTaskRecord> & { id: string; runId: string; title: string; status: string }): LocalTaskRecord {
  return {
    parentId: null,
    deps: [],
    specHint: '',
    resultPrNumbers: [],
    createdAt: new Date((NOW - 11 * DAY) * 1000).toISOString(),
    completedAt: null,
    ...partial
  }
}

function makeDisp(
  partial: Partial<LocalDispatchRecord> & { dispatchId: string; taskId: string; runId: string }
): LocalDispatchRecord {
  return {
    assigneeSessionId: `s-${partial.dispatchId}`,
    creatorSessionId: null,
    status: 'completed',
    dispatchedAt: '2026-12-01T00:00:00Z',
    completedAt: '2026-12-01T00:10:00Z',
    startTs: null,
    endTs: null,
    retryOfDispatchId: null,
    followUpOfDispatchId: null,
    worktreeId: null,
    worktreeName: null,
    terminalHandle: null,
    dockModel: 'test-model',
    lastFailure: '',
    ...partial
  }
}

function emptyTokenResult(byDispatch: TokenCollectionResult['byDispatch'] = new Map()): TokenCollectionResult {
  return {
    byDispatch,
    byCoordinatorSessionRun: new Map(),
    coveragePct: 100,
    cacheHits: 0,
    totalSessions: 1,
    collectedAt: new Date(NOW * 1000).toISOString()
  }
}

function makeTimelineFixture() {
  const specs: DiscoveredSpec[] = [
    {
      specKey: 'acme/alpha#100',
      parentIssueNumber: 100,
      repo: 'acme/alpha',
      itemNumber: 10,
      itemTitle: 'Spec Alpha',
      itemStatus: 'in_progress',
      itemWaitText: null,
      itemQuestion: null,
      itemUpdatedAt: null,
      ownerName: 'alpha-bot',
      chatId: 'c1',
      currentRunId: 'run_cur',
      historicalRunIds: ['run_hist'],
      source: 'github_parent'
    }
  ]

  const ghGraph: GhRepoGraph = {
    repo: 'acme/alpha',
    syncedAt: new Date(NOW * 1000).toISOString(),
    parents: {
      '100': {
        number: 100,
        title: 'Spec Alpha',
        state: 'OPEN',
        url: 'https://github.com/acme/alpha/issues/100',
        updatedAt: new Date(NOW * 1000).toISOString(),
        subIssues: [
          { number: 101, title: 'Build API', state: 'CLOSED', url: '', labels: [], blockedBy: [], linkedPrs: [] },
          { number: 102, title: 'Review API', state: 'OPEN', url: '', labels: [], blockedBy: [], linkedPrs: [] },
          { number: 103, title: 'Pending work', state: 'OPEN', url: '', labels: [], blockedBy: [], linkedPrs: [] }
        ]
      }
    },
    openPrs: []
  }

  const tHist = makeTask({ id: 't_hist', runId: 'run_hist', title: '#101@dev Build API', status: 'completed', completedAt: 'old' })
  const tCur = makeTask({ id: 't_cur', runId: 'run_cur', title: '#101@fix Repair API', status: 'completed', completedAt: 'recent' })
  const t102 = makeTask({ id: 't_102', runId: 'run_cur', title: '#102@dev Review API', status: 'completed' })
  const t102b = makeTask({ id: 't_102b', runId: 'run_cur', title: '#102@accept Wait for accept', status: 'dispatched' })
  const tSlot = makeTask({ id: 't_slot', runId: 'run_cur', title: '集成验证', status: 'completed' })

  const dHist = makeDisp({
    dispatchId: 'd_hist',
    taskId: 't_hist',
    runId: 'run_hist',
    startTs: NOW - 10 * DAY,
    endTs: NOW - 10 * DAY + 600
  })
  const dCur = makeDisp({
    dispatchId: 'd_cur',
    taskId: 't_cur',
    runId: 'run_cur',
    startTs: NOW - 2 * DAY,
    endTs: NOW - 2 * DAY + 1200
  })
  const d102a = makeDisp({
    dispatchId: 'd_102a',
    taskId: 't_102',
    runId: 'run_cur',
    startTs: NOW - 3600,
    endTs: NOW - 1800
  })
  const d102b = makeDisp({
    dispatchId: 'd_102b',
    taskId: 't_102b',
    runId: 'run_cur',
    status: 'dispatched',
    dispatchedAt: '2026-12-01T00:00:00Z',
    completedAt: null,
    startTs: NOW - 600,
    endTs: null
  })
  const dSlot = makeDisp({
    dispatchId: 'd_slot',
    taskId: 't_slot',
    runId: 'run_cur',
    startTs: NOW - 3000,
    endTs: NOW - 2700
  })

  // d_slot overlaps d_102a, so global peak concurrency is 2.
  const runCurTasks = [tCur, t102, t102b, tSlot]
  const runHistTasks = [tHist]
  const bundle: LocalRunsBundle = {
    available: true,
    note: 'ok',
    runs: new Map([
      ['run_cur', { id: 'run_cur', objective: 'Active', coordinatorSessionId: null, createdAt: 'recent', updatedAt: 'recent' }],
      ['run_hist', { id: 'run_hist', objective: 'Old', coordinatorSessionId: null, createdAt: 'old', updatedAt: 'old' }]
    ]),
    tasksByRun: new Map([
      ['run_cur', runCurTasks],
      ['run_hist', runHistTasks]
    ]),
    dispatchesByRun: new Map([
      ['run_cur', [dCur, d102a, d102b, dSlot]],
      ['run_hist', [dHist]]
    ]),
    dispatchesByTask: new Map([
      ['t_hist', [dHist]],
      ['t_cur', [dCur]],
      ['t_102', [d102a]],
      ['t_102b', [d102b]],
      ['t_slot', [dSlot]]
    ]),
    allDispatches: [dHist, dCur, d102a, d102b, dSlot],
    boundTerminalByDispatch: new Map()
  }

  const host: HostSnapshot = {
    workspaces: [],
    agents: [],
    workspaceAvailable: true,
    agentAvailable: true,
    note: ''
  }

  const byDispatch = new Map([
    [
      'd_cur',
      {
        dispatchId: 'd_cur',
        sessionId: 's-d_cur',
        provider: 'claude',
        model: 'm1',
        provenance: 'exact_exclusive' as const,
        usage: { ...emptyTokenBucket(), total: 500, turns: 3, primaryModel: 'm1' },
        durationSec: 1200
      }
    ]
  ])
  const tokenResult = emptyTokenResult(byDispatch)

  const dashboard = projectSpecDashboard({
    botName: 'alpha-bot',
    repo: 'acme/alpha',
    specs,
    coordinationItems: [],
    ghGraph,
    bundle,
    tokenResult,
    host,
    localHeadShas: new Map(),
    availableRuns: [],
    settings: DEFAULT_SETTINGS,
    freshness: makeFreshness()
  })

  return { specs, ghGraph, bundle, tokenResult, host, dashboard }
}

test('computeTimeMetrics unions overlaps, splits wait, isolates rework and clips windows', () => {
  const inputs: TimedDispatchInput[] = [
    { dispatchId: 'a', startTs: 1000, endTs: 1600, rework: false },
    { dispatchId: 'b', startTs: 1300, endTs: 1900, rework: false },
    { dispatchId: 'c', startTs: 2500, endTs: 2800, rework: true }
  ]
  const all = computeTimeMetrics(inputs, { nowSec: 10000 })
  assert.equal(all.totalSec, 1800)
  assert.equal(all.activeSec, 1200)
  assert.equal(all.waitSec, 600)
  assert.equal(all.reworkSec, 300)
  assert.equal(all.reworkPct, 25)
  assert.equal(all.dispatchCount, 3)
  assert.equal(all.firstStart, 1000)
  assert.equal(all.lastEnd, 2800)
  assert.equal(all.ongoing, false)
  assert.equal(all.unknown, false)

  const clipped = computeTimeMetrics(inputs, { nowSec: 10000, windowStart: 1200, windowEnd: 2600 })
  assert.equal(clipped.totalSec, 1400)
  assert.equal(clipped.activeSec, 800)
  assert.equal(clipped.waitSec, 600)
  assert.equal(clipped.reworkSec, 100)
  assert.equal(clipped.reworkPct, 12.5)
  // Raw envelope timestamps stay absolute for card display.
  assert.equal(clipped.firstStart, 1000)
  assert.equal(clipped.lastEnd, 2800)

  // Duplicate dispatch rows are deduplicated before union.
  const dup = computeTimeMetrics([...inputs, inputs[0], inputs[1]], { nowSec: 10000 })
  assert.equal(dup.activeSec, 1200)
})

test('computeTimeMetrics handles ongoing, missing, partial and inverted timestamps honestly', () => {
  const ongoing = computeTimeMetrics(
    [{ dispatchId: 'on', startTs: 9000, endTs: null, dispatchedAt: 'x', completedAt: null }],
    { nowSec: 10000 }
  )
  assert.equal(ongoing.totalSec, 1000)
  assert.equal(ongoing.activeSec, 1000)
  assert.equal(ongoing.ongoing, true)
  assert.equal(ongoing.lastEnd, 10000)

  const missing = computeTimeMetrics(
    [{ dispatchId: 'm', startTs: null, endTs: null, dispatchedAt: null, completedAt: null }],
    { nowSec: 10000 }
  )
  assert.equal(missing.unknown, true)
  assert.equal(missing.totalSec, null)
  assert.equal(missing.activeSec, null)
  assert.equal(missing.dispatchCount, 1)

  const partial = computeTimeMetrics(
    [{ dispatchId: 'p', startTs: 100, endTs: null, dispatchedAt: 'x', completedAt: 'bad' }],
    { nowSec: 10000 }
  )
  assert.equal(partial.unknown, false)
  assert.equal(partial.firstStart, 100)
  assert.equal(partial.totalSec, null)
  assert.equal(partial.activeSec, 0)

  const inverted = computeTimeMetrics(
    [{ dispatchId: 'inv', startTs: 500, endTs: 400, dispatchedAt: 'x', completedAt: 'y' }],
    { nowSec: 10000 }
  )
  assert.equal(inverted.activeSec, 0)
  assert.equal(inverted.totalSec, 0)
  assert.equal(inverted.reworkPct, null)
})

test('peakOverlap, unionSeconds and range clipping treat touching intervals correctly', () => {
  const ranges = [
    { start: 0, end: 10 },
    { start: 5, end: 15 },
    { start: 10, end: 20 }
  ]
  assert.equal(peakOverlap(ranges), 2)
  assert.equal(unionSeconds(ranges), 20)
  assert.deepEqual(clipRanges(ranges, 8, 12), [
    { start: 8, end: 10 },
    { start: 8, end: 12 },
    { start: 10, end: 12 }
  ])
  assert.deepEqual(
    clippedActiveSegments(
      [
        { dispatchId: 'a', startTs: 0, endTs: 10 },
        { dispatchId: 'b', startTs: 5, endTs: 15 }
      ],
      { nowSec: 100, windowStart: 3, windowEnd: 12 }
    ),
    [{ s: 3, e: 12 }]
  )
})

test('projectSpecDashboard attaches all-time execution metrics to lanes and nodes', () => {
  const fx = makeTimelineFixture()
  const lane = fx.dashboard.specs[0]
  assert.ok(lane.time)
  // Ongoing dispatch ends at real Date.now(), within a couple seconds of NOW.
  assert.ok(Math.abs((lane.time?.activeSec ?? 0) - 4200) < 5)
  assert.equal(lane.time?.reworkSec, 1200)
  assert.ok(Math.abs((lane.time?.reworkPct ?? 0) - 28.6) < 0.1)
  const n101 = lane.nodes.find((n) => n.id === 'gh-101')
  assert.ok(n101?.time)
  assert.equal(n101?.time?.activeSec, 1800)
  assert.equal(n101?.time?.reworkSec, 1200)
})

test('projectTimeline builds Spec groups, clips to range, and aggregates project metrics', () => {
  const fx = makeTimelineFixture()
  const all = projectTimeline({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: fx.ghGraph,
    settings: DEFAULT_SETTINGS,
    range: 'all',
    nowSec: NOW
  })

  assert.equal(all.range, 'all')
  assert.equal(all.runId, null)
  assert.equal(all.lanes.length, 1)
  const lane = all.lanes[0]
  assert.equal(lane.specKey, 'acme/alpha#100')
  assert.equal(lane.nodes.length, 4)
  assert.deepEqual(
    lane.nodes.map((n) => n.label),
    ['#101', '#102', '#103', '集成']
  )

  // Project summary: 4200s active, peak 2, rework 1200s -> 28.6%, two completed subtasks.
  assert.equal(all.summary.activeSec, 4200)
  assert.equal(all.summary.peakConcurrency, 2)
  assert.equal(all.summary.reworkSec, 1200)
  assert.equal(all.summary.reworkPct, 28.6)
  assert.equal(all.summary.completedCount, 2)
  assert.equal(all.summary.dispatchCount, 5)
  assert.equal(all.summary.nodeCount, 4)
  assert.equal(all.summary.ongoingCount, 1)
  assert.deepEqual(all.completions, [NOW - 2 * DAY + 1200, NOW - 2700])
  assert.equal(all.summary.avgCycleSec, 346350)
  assert.equal(all.startSec, NOW - 10 * DAY)
  assert.equal(all.endSec, NOW)

  // Node 101: completed, rework share 66.7%, tasks mapped from GitHub sub-issue title.
  const n101 = lane.nodes.find((n) => n.id === 'gh-101')!
  assert.equal(n101.status, 'completed')
  assert.equal(n101.metrics.activeSec, 1800)
  assert.equal(n101.metrics.reworkSec, 1200)
  assert.equal(n101.metrics.reworkPct, 66.7)
  assert.equal(n101.taskKeys.length, 2)
  const curTask = all.tasks['run_cur::t_cur']
  assert.ok(curTask)
  assert.equal(curTask.category, 'rework_fix')
  assert.equal(curTask.isRework, true)
  assert.equal(curTask.isCurrentRun, true)
  assert.equal(curTask.dispatches[0].tokensTotal, 500)
  assert.equal(curTask.dispatches[0].turns, 3)

  // Node 102: in_progress, two tasks, wait gap 1200s, ongoing dispatch ends at now.
  const n102 = lane.nodes.find((n) => n.id === 'gh-102')!
  assert.equal(n102.status, 'in_progress')
  assert.equal(n102.metrics.activeSec, 2400)
  assert.equal(n102.metrics.waitSec, 1200)
  assert.equal(n102.metrics.ongoing, true)
  assert.equal(n102.metrics.lastEnd, NOW)
  const ongoingDisp = n102.taskKeys.flatMap((k) => all.tasks[k].dispatches).find((d) => d.id === 'd_102b')!
  assert.equal(ongoingDisp.ongoing, true)
  assert.equal(ongoingDisp.end, NOW)

  // Node 103: no local execution, still listed as unknown.
  const n103 = lane.nodes.find((n) => n.id === 'gh-103')!
  assert.equal(n103.metrics.unknown, true)
  assert.equal(n103.taskKeys.length, 0)

  // Spec-level slot catches unmapped task.
  const slot = lane.nodes.find((n) => n.isSpecLevelSlot)!
  assert.equal(slot.metrics.activeSec, 300)
})

test('projectTimeline clips spans and metrics to the selected window', () => {
  const fx = makeTimelineFixture()
  const week = projectTimeline({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: fx.ghGraph,
    settings: DEFAULT_SETTINGS,
    range: '7d',
    nowSec: NOW
  })

  assert.equal(week.startSec, NOW - 7 * DAY)
  assert.equal(week.endSec, NOW)
  assert.equal(week.summary.activeSec, 3600)
  assert.equal(week.summary.peakConcurrency, 2)
  assert.equal(week.summary.reworkSec, 1200)
  assert.equal(week.summary.reworkPct, 33.3)
  // Completion events inside window keep raw first start for cycle duration.
  assert.equal(week.summary.completedCount, 2)
  assert.equal(week.summary.avgCycleSec, 346350)
  assert.deepEqual(week.completions, [NOW - 2 * DAY + 1200, NOW - 2700])

  const lane = week.lanes[0]
  const n101 = lane.nodes.find((n) => n.id === 'gh-101')!
  assert.equal(n101.metrics.totalSec, 1200)
  assert.equal(n101.metrics.activeSec, 1200)
  assert.equal(n101.metrics.waitSec, 0)
  assert.equal(n101.metrics.reworkPct, 100)
  // Absolute envelope timestamps remain raw.
  assert.equal(n101.metrics.firstStart, NOW - 10 * DAY)
  assert.equal(n101.metrics.lastEnd, NOW - 2 * DAY + 1200)
  // Active spans outside the window are clipped away.
  assert.equal(lane.activeSegments.length, 3)
  assert.ok(lane.activeSegments.every((seg) => seg.s >= NOW - 7 * DAY))
})

test('projectTimeline supports single-Run scope via Run dashboard', () => {
  const fx = makeTimelineFixture()
  const runCurBundle: LocalRunsBundle = {
    ...fx.bundle,
    runs: new Map(fx.bundle.runs.has('run_cur') ? [['run_cur', fx.bundle.runs.get('run_cur')!]] : []),
    tasksByRun: new Map([['run_cur', fx.bundle.tasksByRun.get('run_cur')!]]),
    dispatchesByRun: new Map([['run_cur', fx.bundle.dispatchesByRun.get('run_cur')!]]),
    allDispatches: fx.bundle.dispatchesByRun.get('run_cur')!
  }
  const dashboard = projectRunDashboard({
    runId: 'run_cur',
    bundle: runCurBundle,
    tokenResult: fx.tokenResult,
    host: fx.host,
    availableRuns: [],
    settings: DEFAULT_SETTINGS,
    freshness: makeFreshness()
  })
  const tl = projectTimeline({
    dashboard,
    bundle: runCurBundle,
    tokenResult: fx.tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    range: 'all',
    runId: 'run_cur',
    nowSec: NOW
  })

  assert.equal(tl.runId, 'run_cur')
  assert.equal(tl.lanes.length, 1)
  assert.equal(tl.lanes[0].specKey, 'run:run_cur')
  assert.equal(tl.lanes[0].nodes.length, 4)
  const nCur = tl.lanes[0].nodes.find((n) => n.id === 't_cur')!
  assert.equal(tl.tasks[nCur.taskKeys[0]].taskId, 't_cur')
  assert.equal(nCur.metrics.reworkPct, 100)
  // Active union: d_cur 1200 + d_102a 1800 + d_102b 600 = 3600 (slot sits inside d_102a).
  assert.equal(tl.summary.activeSec, 3600)
  assert.equal(tl.summary.peakConcurrency, 2)
  assert.equal(tl.summary.reworkPct, 33.3)
  // Completed task nodes: t_cur (1200s), t_102 (1800s), t_slot (300s) => mean 1100s.
  assert.equal(tl.summary.completedCount, 3)
  assert.equal(tl.summary.avgCycleSec, 1100)
})

function tokenEvent(
  key: string,
  t: number | null,
  input: number,
  output = 0,
  cacheRead = 0,
  cacheWrite = 0
): TokenEvent {
  return { key, t, model: 'm1', input, output, cacheRead, cacheWrite }
}

function dispatchTokenMetric(
  dispatchId: string,
  sessionId: string,
  events: TokenEvent[],
  extra?: { provenance?: 'exact_exclusive' | 'exact_window_split'; detail?: 'events' | 'summary_only' | 'missing' }
) {
  return {
    dispatchId,
    sessionId,
    provider: 'claude',
    model: 'm1',
    provenance: extra?.provenance ?? 'exact_exclusive',
    usage: sumTokenEvents(events),
    events,
    detail: extra?.detail ?? 'events',
    durationSec: 1200
  }
}

test('projectTimeline clips deduped token usage to the window with breakdown and boundary exclusion', () => {
  const fx = makeTimelineFixture()
  const curEvents: TokenEvent[] = [
    tokenEvent('c1', NOW - 90 * 60, 9000),
    tokenEvent('c3', NOW - 10 * 60, 110, 90, 800),
    tokenEvent('c4', null, 777)
  ]
  const byDispatch = new Map([['d_cur', dispatchTokenMetric('d_cur', 's-d_cur', curEvents)]])
  const tokenResult: TokenCollectionResult = { ...fx.tokenResult, byDispatch }

  const boundary = NOW - 3600
  const hour = projectTimeline({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult,
    ghGraph: fx.ghGraph,
    settings: DEFAULT_SETTINGS,
    range: '1h',
    nowSec: NOW
  })
  // [NOW-3600, NOW): only the recent 1,000-token event; 90-minute-old usage stays in the earlier window.
  assert.equal(hour.tokens?.bucket.total, 1000)
  assert.equal(hour.tokens?.bucket.input, 110)
  assert.equal(hour.tokens?.bucket.output, 90)
  assert.equal(hour.tokens?.bucket.cacheRead, 800)
  assert.equal(hour.tokens?.bucket.cacheWrite, 0)
  assert.equal(hour.tokens?.bucket.cacheHitRate, 87.9)
  assert.equal(hour.tokens?.windowStart, boundary)
  assert.equal(hour.tokens?.windowEnd, NOW)
  assert.equal(hour.tokens?.untimed.input, 777)
  assert.equal(hour.tokens?.untimedEvents, 1)

  const dCur = hour.tasks['run_cur::t_cur'].dispatches[0]
  assert.equal(dCur.tokensTotal, 1000)
  assert.equal(hour.tasks['run_cur::t_cur'].tokens?.bucket.total, 1000)
  const n101 = hour.lanes[0].nodes.find((n) => n.id === 'gh-101')!
  assert.equal(n101.tokens?.bucket.total, 1000)

  const week = projectTimeline({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult,
    ghGraph: fx.ghGraph,
    settings: DEFAULT_SETTINGS,
    range: '7d',
    nowSec: NOW
  })
  assert.equal(week.tokens?.bucket.total, 10000)
  assert.equal(week.tokens?.untimed.input, 777)
  assert.equal(week.tokens?.status, 'partial')
  assert.equal(week.tokens?.coverage.dispatchWithEvents, 1)
  assert.equal(week.tokens?.coverage.dispatchMissing, 4)
  assert.ok(week.tokens?.coverage.notes.some((n) => n.includes('Claude')))
  assert.ok(week.tokens?.coverage.notes.some((n) => n.includes('缺少时间戳')))

  const all = projectTimeline({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult,
    ghGraph: fx.ghGraph,
    settings: DEFAULT_SETTINGS,
    range: 'all',
    nowSec: NOW
  })
  assert.equal(all.tokens?.bucket.total, 10777)
  assert.equal(all.tokens?.untimed.input, 777)
})

test('timeline token usage dedupes repeated references and keeps overlap/unmatched usage pending', () => {
  const fx = makeTimelineFixture()
  // d_102a [NOW-3600, NOW-1800) and d_slot [NOW-3000, NOW-2700) share one session.
  const sharedEvents: TokenEvent[] = [
    tokenEvent('x1', NOW - 3500, 300),
    tokenEvent('x2', NOW - 2900, 400),
    tokenEvent('x3', NOW - 1000, 500)
  ]
  const byDispatch = new Map([
    ['d_102a', dispatchTokenMetric('d_102a', 's-shared', sharedEvents.slice(0, 1), { provenance: 'exact_window_split' })],
    ['d_slot', dispatchTokenMetric('d_slot', 's-shared', [], { provenance: 'exact_window_split' })]
  ])
  const pending: PendingTokenEvent[] = [
    { ...sharedEvents[1], sessionId: 's-shared', provider: 'claude', reason: 'overlapping_dispatches' },
    { ...sharedEvents[2], sessionId: 's-shared', provider: 'claude', reason: 'no_matching_dispatch' }
  ]
  const tokenResult: TokenCollectionResult = { ...fx.tokenResult, byDispatch, pending }

  const tl = projectTimeline({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult,
    ghGraph: fx.ghGraph,
    settings: DEFAULT_SETTINGS,
    range: 'all',
    nowSec: NOW
  })
  assert.equal(tl.tokens?.bucket.input, 300)
  assert.equal(tl.tokens?.pending.input, 900)
  assert.equal(tl.tokens?.pendingEvents, 2)
  const overlap = tl.tokens?.pendingReasons.find((r) => r.reason === 'overlapping_dispatches')
  assert.equal(overlap?.events, 1)
  assert.equal(overlap?.tokens, 400)
  const noMatch = tl.tokens?.pendingReasons.find((r) => r.reason === 'no_matching_dispatch')
  assert.equal(noMatch?.tokens, 500)
  assert.equal(tl.tokens?.status, 'partial')

  const n102 = tl.lanes[0].nodes.find((n) => n.id === 'gh-102')!
  assert.equal(n102.tokens?.bucket.input, 300)
  assert.equal(n102.tokens?.pending.input, 900)
  const d102a = tl.tasks['run_cur::t_102'].dispatches[0]
  assert.equal(d102a.tokensTotal, 300)

  // Repeated dispatch references at node/lane/summary level count once.
  const dup = computeTimelineTokenUsage(tokenResult, {
    dispatchIds: ['d_102a', 'd_102a', 'd_slot', 'd_slot'],
    windowStart: null,
    windowEnd: null
  })
  assert.equal(dup.bucket.input, 300)
  assert.equal(dup.pending.input, 900)
})

test('timeline marks summary-only metrics unknown for a bounded window but keeps full-bill summary', () => {
  const fx = makeTimelineFixture()
  const week = projectTimeline({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: fx.ghGraph,
    settings: DEFAULT_SETTINGS,
    range: '7d',
    nowSec: NOW
  })
  assert.equal(week.tokens?.coverage.dispatchSummaryOnly, 1)
  assert.equal(week.tokens?.bucket.total, 0)
  assert.equal(week.tokens?.status, 'unknown')
  assert.ok(week.tokens?.coverage.notes.some((n) => n.includes('摘要不足')))

  const all = projectTimeline({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: fx.ghGraph,
    settings: DEFAULT_SETTINGS,
    range: 'all',
    nowSec: NOW
  })
  assert.equal(all.tokens?.bucket.total, 500)
  assert.equal(all.tokens?.status, 'partial')
})

test('window clipping is left-closed right-open so boundary events enter exactly one window', () => {
  const fx = makeTimelineFixture()
  const events = [tokenEvent('b1', 100, 50), tokenEvent('b2', 200, 60)]
  const tokenResult: TokenCollectionResult = {
    ...fx.tokenResult,
    byDispatch: new Map([['d_cur', dispatchTokenMetric('d_cur', 's-d_cur', events)]])
  }
  const at = (start: number | null, end: number | null) =>
    computeTimelineTokenUsage(tokenResult, { dispatchIds: ['d_cur'], windowStart: start, windowEnd: end })
  assert.equal(at(0, 100).bucket.total, 0)
  assert.equal(at(100, 200).bucket.total, 50)
  assert.equal(at(200, 300).bucket.total, 60)
  assert.equal(at(100, 300).bucket.total, 110)
})
