import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import type { DiscoveredSpec } from '../src/discovery.ts'
import type { GhRepoGraph } from '../src/githubSync.ts'
import type { HostSnapshot, LocalDispatchRecord, LocalRunsBundle, LocalTaskRecord } from '../src/localOrchestration.ts'
import { computeSyncPatch, projectRunDashboard, projectSpecDashboard } from '../src/projection.ts'
import { projectTimeline } from '../src/timeline.ts'
import {
  clipRanges,
  clippedActiveSegments,
  computeRequirementDurations,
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
    ['#101', '#102', '#103', '未归子票']
  )

  // Project summary: 4200s active, peak 2, rework 1200s -> 28.6%, two completed subtasks.
  assert.equal(all.summary.activeSec, 4200)
  assert.equal(all.summary.peakConcurrency, 2)
  assert.equal(all.summary.reworkSec, 1200)
  assert.equal(all.summary.reworkPct, 28.6)
  assert.equal(all.summary.reviewSec, 600)
  assert.equal(all.summary.syncSec, 0)
  assert.equal(all.summary.unknownSec, 300)
  assert.equal(all.summary.normalSec, 2400)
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
  assert.equal(curTask.workload, 'rework')
  assert.ok(curTask.classificationBasis.includes('明确修复'))
  assert.equal(curTask.isCurrentRun, true)
  assert.equal(curTask.dispatches[0].tokensTotal, 500)
  assert.equal(curTask.dispatches[0].turns, 3)
  assert.equal(curTask.dispatches[0].workload, 'rework')
  assert.equal(curTask.dispatches[0].isRework, true)
  assert.ok(curTask.dispatches[0].classificationReason.includes('明确修复'))
  const acceptTask = all.tasks['run_cur::t_102b']
  assert.ok(acceptTask)
  assert.equal(acceptTask.isRework, false)
  assert.equal(acceptTask.dispatches[0].workload, 'quality')
  assert.equal(acceptTask.dispatches[0].isRework, false)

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

test('集成分组新增任务、单独增加派发和移除分组时，不能只刷新卡片角标', () => {
  const {dashboard} = makeTimelineFixture()
  const next = structuredClone(dashboard)
  const slot = next.specs[0].nodes.find(n => n.isSpecLevelSlot)!
  slot.taskIds!.push('extra')
  slot.currentStepCount++
  slot.title = '当前 2 项 · 累计 2 项'
  slot.time!.dispatchCount++
  slot.tokens.dispatchCountCurrent++
  slot.tokens.dispatchCountTotal++
  const patch = computeSyncPatch(dashboard, next, 2)
  const update = patch.changedNodes?.find(n => n.nodeId === slot.id)
  assert.equal(update?.title, slot.title)
  assert.deepEqual(update?.time, slot.time)
  assert.deepEqual(update?.taskIds, slot.taskIds)
  assert.equal(update?.currentStepCount, 2)
  const again = structuredClone(next)
  const same = again.specs[0].nodes.find(n => n.isSpecLevelSlot)!
  same.tokens.dispatchCountTotal++
  same.time!.dispatchCount++
  const dispatch = computeSyncPatch(next, again, 3)
  assert.deepEqual(dispatch.changedNodes?.find(n => n.nodeId === same.id)?.time, same.time)
  again.specs[0].nodes = again.specs[0].nodes.filter(n => !n.isSpecLevelSlot)
  assert.equal(computeSyncPatch(next, again, 4).reloadRequired, true)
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

test('computeTimeMetrics reports cumulative dispatch time, dispatch peak and average parallelism', () => {
  const inputs: TimedDispatchInput[] = [
    { dispatchId: 'a', startTs: 1000, endTs: 1600, rework: false },
    { dispatchId: 'b', startTs: 1300, endTs: 1900, rework: false },
    { dispatchId: 'c', startTs: 2500, endTs: 2800, rework: true }
  ]
  const all = computeTimeMetrics(inputs, { nowSec: 10000 })
  // Execution span 1000..2800; union 1200; cumulative 600+600+300 = 1500 (parallel overlap counted twice).
  assert.equal(all.totalSec, 1800)
  assert.equal(all.activeSec, 1200)
  assert.equal(all.waitSec, 600)
  assert.equal(all.dispatchSumSec, 1500)
  assert.equal(all.dispatchPeak, 2)
  assert.equal(all.avgParallelism, 0.83)
  assert.equal(all.asOf, 10000)

  const clipped = computeTimeMetrics(inputs, { nowSec: 10000, windowStart: 1200, windowEnd: 2600 })
  // Clipped intervals: 400 + 600 + 100 = 1100 cumulative over a 1400 execution span.
  assert.equal(clipped.totalSec, 1400)
  assert.equal(clipped.activeSec, 800)
  assert.equal(clipped.dispatchSumSec, 1100)
  assert.equal(clipped.dispatchPeak, 2)
  assert.equal(clipped.avgParallelism, 0.79)

  // Duplicate dispatch IDs never inflate cumulative time or peak.
  const dup = computeTimeMetrics([...inputs, inputs[0], inputs[1]], { nowSec: 10000 })
  assert.equal(dup.dispatchSumSec, 1500)
  assert.equal(dup.dispatchPeak, 2)
  assert.equal(dup.dispatchCount, 3)
})

test('dispatch ranges: intersecting, adjacent, reversed and cross-day clipping stay exact', () => {
  const adjacent = computeTimeMetrics(
    [
      { dispatchId: 'a', startTs: 0, endTs: 10 },
      { dispatchId: 'b', startTs: 10, endTs: 20 }
    ],
    { nowSec: 100 }
  )
  assert.equal(adjacent.activeSec, 20)
  assert.equal(adjacent.waitSec, 0)
  assert.equal(adjacent.dispatchSumSec, 20)
  assert.equal(adjacent.dispatchPeak, 1)

  const intersecting = computeTimeMetrics(
    [
      { dispatchId: 'x', startTs: 0, endTs: 10 },
      { dispatchId: 'y', startTs: 5, endTs: 15 },
      { dispatchId: 'x', startTs: 0, endTs: 10 }
    ],
    { nowSec: 100 }
  )
  assert.equal(intersecting.activeSec, 15)
  assert.equal(intersecting.totalSec, 15)
  assert.equal(intersecting.waitSec, 0)
  assert.equal(intersecting.dispatchSumSec, 20)
  assert.equal(intersecting.dispatchPeak, 2)
  assert.equal(intersecting.dispatchCount, 2)

  const reversed = computeTimeMetrics([{ dispatchId: 'r', startTs: 500, endTs: 400 }], { nowSec: 100 })
  assert.equal(reversed.totalSec, 0)
  assert.equal(reversed.activeSec, 0)
  assert.equal(reversed.dispatchSumSec, 0)
  assert.equal(reversed.dispatchPeak, 0)

  // A dispatch crossing local midnight is clipped to each day without double counting.
  const day1Start = Date.UTC(2026, 11, 25, 0, 0) / 1000
  const day2Start = day1Start + DAY
  const day3Start = day2Start + DAY
  const crossDay = [{ dispatchId: 'night', startTs: day2Start - 600, endTs: day2Start + 600 }]
  const d1 = computeTimeMetrics(crossDay, { nowSec: day3Start, windowStart: day1Start, windowEnd: day2Start })
  const d2 = computeTimeMetrics(crossDay, { nowSec: day3Start, windowStart: day2Start, windowEnd: day3Start })
  assert.equal(d1.dispatchSumSec, 600)
  assert.equal(d1.activeSec, 600)
  assert.equal(d1.dispatchPeak, 1)
  assert.equal(d2.dispatchSumSec, 600)
  assert.equal(d2.activeSec, 600)
  assert.equal(d2.dispatchPeak, 1)
  assert.equal((d1.dispatchSumSec ?? 0) + (d2.dispatchSumSec ?? 0), 1200)
})

test('ongoing dispatches end at the fixed cutoff while terminal missing timestamps never extend to now', () => {
  const ongoing = computeTimeMetrics(
    [{ dispatchId: 'on', status: 'dispatched', startTs: 9000, endTs: null, dispatchedAt: 'x', completedAt: null }],
    { nowSec: 10000 }
  )
  assert.equal(ongoing.ongoing, true)
  assert.equal(ongoing.lastEnd, 10000)
  assert.equal(ongoing.totalSec, 1000)
  assert.equal(ongoing.dispatchSumSec, 1000)
  assert.equal(ongoing.asOf, 10000)

  const terminalMissing = computeTimeMetrics(
    [{ dispatchId: 'term', status: 'completed', startTs: 9000, endTs: null, dispatchedAt: 'x', completedAt: null }],
    { nowSec: 20000 }
  )
  assert.equal(terminalMissing.ongoing, false)
  assert.equal(terminalMissing.firstStart, 9000)
  assert.equal(terminalMissing.lastEnd, null)
  assert.equal(terminalMissing.totalSec, null)
  assert.equal(terminalMissing.activeSec, 0)
  assert.equal(terminalMissing.dispatchSumSec, null)

  const mixed = computeTimeMetrics(
    [
      { dispatchId: 'term', status: 'completed', startTs: 9000, endTs: null, dispatchedAt: 'x', completedAt: null },
      { dispatchId: 'ok', status: 'completed', startTs: 9500, endTs: 10000, dispatchedAt: 'x', completedAt: 'y' }
    ],
    { nowSec: 20000 }
  )
  assert.equal(mixed.ongoing, false)
  assert.equal(mixed.lastEnd, 10000)
  assert.equal(mixed.totalSec, 500)
  assert.equal(mixed.dispatchSumSec, 500)
})

function makeRequirementFixture(opts: {
  evidence?: { proposedAt?: string | number | null; processingStartedAt?: string | number | null; acceptedAt?: string | number | null } | null
  nowSec: number
}) {
  const at = (h: number, m: number) => Date.UTC(2026, 11, 25, h, m) / 1000
  const iso = (s: number) => new Date(s * 1000).toISOString()
  const runR1 = { id: 'run_r1', objective: 'R1 dev', coordinatorSessionId: null, createdAt: iso(at(9, 10)), updatedAt: iso(at(9, 50)) }
  const runR2 = { id: 'run_r2', objective: 'R2 review', coordinatorSessionId: null, createdAt: iso(at(9, 40)), updatedAt: iso(at(10, 15)) }

  const tA = makeTask({ id: 'tA', runId: 'run_r1', title: 'A 后端', status: 'completed', createdAt: iso(at(9, 12)), completedAt: iso(at(9, 45)) })
  const tB = makeTask({ id: 'tB', runId: 'run_r1', title: 'B 前端', status: 'completed', createdAt: iso(at(9, 12)), completedAt: iso(at(9, 35)) })
  const tC = makeTask({ id: 'tC', runId: 'run_r2', title: 'C 审查', status: 'completed', createdAt: iso(at(9, 42)), completedAt: iso(at(10, 0)) })
  const tD = makeTask({ id: 'tD', runId: 'run_r2', title: 'D 修复', status: 'completed', createdAt: iso(at(9, 58)), completedAt: iso(at(10, 10)) })

  const mkDisp = (id: string, taskId: string, runId: string, s: number, e: number) =>
    makeDisp({
      dispatchId: id,
      taskId,
      runId,
      status: 'completed',
      dispatchedAt: iso(s),
      completedAt: iso(e),
      startTs: s,
      endTs: e
    })
  const dA = mkDisp('dA', 'tA', 'run_r1', at(9, 15), at(9, 45))
  const dB = mkDisp('dB', 'tB', 'run_r1', at(9, 15), at(9, 35))
  const dC = mkDisp('dC', 'tC', 'run_r2', at(9, 45), at(10, 0))
  const dD = mkDisp('dD', 'tD', 'run_r2', at(10, 0), at(10, 10))

  const bundle: LocalRunsBundle = {
    available: true,
    note: 'ok',
    runs: new Map([
      ['run_r1', runR1],
      ['run_r2', runR2]
    ]),
    tasksByRun: new Map([
      ['run_r1', [tA, tB]],
      ['run_r2', [tC, tD]]
    ]),
    dispatchesByRun: new Map([
      ['run_r1', [dA, dB]],
      ['run_r2', [dC, dD]]
    ]),
    dispatchesByTask: new Map([
      ['tA', [dA]],
      ['tB', [dB]],
      ['tC', [dC]],
      ['tD', [dD]]
    ]),
    allDispatches: [dA, dB, dC, dD],
    boundTerminalByDispatch: new Map()
  }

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
      currentRunId: 'run_r2',
      historicalRunIds: ['run_r1'],
      source: 'github_parent',
      ...(opts.evidence ? { timeEvidence: opts.evidence } : {})
    }
  ]

  const host: HostSnapshot = { workspaces: [], agents: [], workspaceAvailable: true, agentAvailable: true, note: '' }
  const settings = DEFAULT_SETTINGS
  const dashboard = projectSpecDashboard({
    botName: 'alpha-bot',
    repo: 'acme/alpha',
    specs,
    coordinationItems: [],
    ghGraph: null,
    bundle,
    tokenResult: emptyTokenResult(),
    host,
    localHeadShas: new Map(),
    availableRuns: [],
    settings,
    freshness: makeFreshness(),
    nowSec: opts.nowSec
  })
  return { at, iso, specs, bundle, dashboard, settings, host, nowSec: opts.nowSec }
}

test('requirement detail names delivery, processing, orchestration and execution durations from the spec sample', () => {
  const at = (h: number, m: number) => Date.UTC(2026, 11, 25, h, m) / 1000
  const fx = makeRequirementFixture({
    nowSec: at(11, 0),
    evidence: {
      proposedAt: new Date(at(9, 0) * 1000).toISOString(),
      processingStartedAt: new Date(at(9, 5) * 1000).toISOString(),
      acceptedAt: new Date(at(10, 30) * 1000).toISOString()
    }
  })
  const lane = fx.dashboard.specs[0]
  const dm = lane.durationMetrics
  assert.ok(dm)
  assert.equal(dm!.scope, 'requirement')
  assert.equal(dm!.primaryKey, 'delivery')
  assert.equal(dm!.durations.delivery.durationSec, 90 * 60)
  assert.equal(dm!.durations.delivery.state, 'complete')
  assert.equal(dm!.durations.processing.durationSec, 65 * 60)
  assert.equal(dm!.durations.orchestration.durationSec, 60 * 60)
  assert.equal(dm!.durations.execution.durationSec, 55 * 60)
  assert.equal(dm!.durations.execution.start, at(9, 15))
  assert.equal(dm!.durations.execution.end, at(10, 10))
  assert.equal(dm!.dispatch.cumulativeSec, 75 * 60)
  assert.equal(dm!.dispatch.peak, 2)
  assert.equal(dm!.dispatch.activeSec, 55 * 60)
  assert.equal(dm!.dispatch.gapSec, 0)
  assert.equal(dm!.dispatch.avgParallelism, 1.36)
  assert.equal(dm!.dispatch.count, 4)
  // Named boundaries remain separately visible.
  const boundary = (k: string) => dm!.boundaries.find((b) => b.key === k)!
  assert.equal(boundary('proposed').at, at(9, 0))
  assert.equal(boundary('processingStart').at, at(9, 5))
  assert.equal(boundary('runCreated').at, at(9, 10))
  assert.equal(boundary('firstDispatch').at, at(9, 15))
  assert.equal(boundary('lastDispatchEnd').at, at(10, 10))
  assert.equal(boundary('accepted').at, at(10, 30))

  // Timeline (requirement scope) repeats the same numbers.
  const tl = projectTimeline({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: emptyTokenResult(),
    ghGraph: null,
    settings: fx.settings,
    range: 'all',
    nowSec: fx.nowSec
  })
  assert.equal(tl.lanes[0].durations?.durations.delivery.durationSec, 90 * 60)
  assert.equal(tl.lanes[0].durations?.durations.processing.durationSec, 65 * 60)
  assert.equal(tl.lanes[0].durations?.durations.orchestration.durationSec, 60 * 60)
  assert.equal(tl.lanes[0].durations?.durations.execution.durationSec, 55 * 60)
  assert.equal(tl.lanes[0].durations?.dispatch.cumulativeSec, 75 * 60)
  assert.equal(tl.lanes[0].durations?.dispatch.peak, 2)
  assert.equal(tl.summary.dispatchSumSec, 75 * 60)
  assert.equal(tl.summary.dispatchPeak, 2)
  assert.equal(tl.summary.avgParallelism, 1.36)
})

test('missing acceptance falls back to verifiable named durations and single-Run scope stays separate', () => {
  const at = (h: number, m: number) => Date.UTC(2026, 11, 25, h, m) / 1000
  const fx = makeRequirementFixture({
    nowSec: at(11, 0),
    evidence: {
      proposedAt: new Date(at(9, 0) * 1000).toISOString(),
      processingStartedAt: new Date(at(9, 5) * 1000).toISOString(),
      acceptedAt: null
    }
  })
  const dm = fx.dashboard.specs[0].durationMetrics!
  assert.equal(dm.durations.delivery.durationSec, null)
  assert.equal(dm.durations.delivery.state, 'missing')
  assert.equal(dm.durations.delivery.reason, '缺少验收记录')
  assert.equal(dm.primaryKey, 'processing')
  assert.equal(dm.durations.processing.durationSec, 65 * 60)
  assert.equal(dm.durations.orchestration.durationSec, 60 * 60)
  assert.equal(dm.durations.execution.durationSec, 55 * 60)
  // The missing acceptance boundary is shown as missing, never guessed.
  const accepted = dm.boundaries.find((b) => b.key === 'accepted')!
  assert.equal(accepted.at, null)
  assert.equal(accepted.missingReason, '缺少验收记录')

  // Single-Run scope: only that Run's executions and orchestration are in scope.
  const runBundle: LocalRunsBundle = {
    ...fx.bundle,
    runs: new Map([['run_r1', fx.bundle.runs.get('run_r1')!]]),
    tasksByRun: new Map([['run_r1', fx.bundle.tasksByRun.get('run_r1')!]]),
    dispatchesByRun: new Map([['run_r1', fx.bundle.dispatchesByRun.get('run_r1')!]]),
    allDispatches: fx.bundle.dispatchesByRun.get('run_r1')!,
    dispatchesByTask: new Map([
      ['tA', fx.bundle.dispatchesByTask.get('tA')!],
      ['tB', fx.bundle.dispatchesByTask.get('tB')!]
    ])
  }
  const runDash = projectRunDashboard({
    runId: 'run_r1',
    bundle: runBundle,
    tokenResult: emptyTokenResult(),
    host: fx.host,
    availableRuns: [],
    settings: fx.settings,
    freshness: makeFreshness(),
    nowSec: fx.nowSec
  })
  const runLane = runDash.specs[0]
  const runDm = runLane.durationMetrics!
  assert.equal(runDm.scope, 'run')
  assert.equal(runDm.durations.execution.durationSec, 30 * 60)
  assert.equal(runDm.durations.orchestration.durationSec, 35 * 60)
  assert.equal(runDm.durations.delivery.state, 'missing')
  assert.equal(runDm.dispatch.cumulativeSec, 50 * 60)
  assert.equal(runDm.dispatch.peak, 2)
  assert.equal(runDm.primaryKey, 'orchestration')

  const tl = projectTimeline({
    dashboard: runDash,
    bundle: runBundle,
    tokenResult: emptyTokenResult(),
    ghGraph: null,
    settings: fx.settings,
    range: 'all',
    runId: 'run_r1',
    nowSec: fx.nowSec
  })
  assert.equal(tl.lanes[0].durations?.scope, 'run')
  assert.equal(tl.lanes[0].durations?.durations.execution.durationSec, 30 * 60)
  assert.equal(tl.summary.dispatchSumSec, 50 * 60)
  assert.equal(tl.summary.dispatchPeak, 2)
})

test('pre-first-dispatch wait stays out of dispatch gaps and ongoing or terminal-missing dispatches respect the cutoff', () => {
  const at = (h: number, m: number) => Date.UTC(2026, 11, 25, h, m) / 1000
  const iso = (s: number) => new Date(s * 1000).toISOString()
  const mkDisp = (id: string, taskId: string, s: number, e: number | null, status: string) => ({
    dispatchId: id,
    taskId,
    runId: 'r',
    assigneeSessionId: 's',
    creatorSessionId: null,
    status,
    dispatchedAt: iso(s),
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
  })
  // Proposed 09:00, processing starts 09:05; first dispatch only at 09:15.
  // Gap is 09:20–09:30 only (10m); pre-first 15m and post-last wait are excluded.
  const gapMetric = computeRequirementDurations({
    scope: 'requirement',
    evidence: { proposedAt: iso(at(9, 0)), processingStartedAt: iso(at(9, 5)), acceptedAt: null },
    runCreatedAts: [iso(at(9, 10))],
    dispatches: [
      { dispatchId: 'a', status: 'completed', startTs: at(9, 15), endTs: at(9, 20), dispatchedAt: 'x', completedAt: 'y' },
      { dispatchId: 'b', status: 'completed', startTs: at(9, 30), endTs: at(9, 40), dispatchedAt: 'x', completedAt: 'y' }
    ],
    nowSec: at(11, 0)
  })
  assert.equal(gapMetric.durations.execution.durationSec, 25 * 60)
  assert.equal(gapMetric.dispatch.activeSec, 15 * 60)
  assert.equal(gapMetric.dispatch.gapSec, 10 * 60)
  assert.equal(gapMetric.dispatch.cumulativeSec, 15 * 60)
  assert.equal(gapMetric.durations.execution.start, at(9, 15))

  // Ongoing dispatch ends at the fixed asOf passed by the caller (10:00), not the wall clock.
  const ongoingDisp = mkDisp('d1', 't1', at(9, 15), null, 'dispatched')
  const ongoingRun = {
    id: 'r',
    objective: 'ongoing',
    coordinatorSessionId: null,
    createdAt: iso(at(9, 10)),
    updatedAt: iso(at(10, 0))
  }
  const ongoingBundle: LocalRunsBundle = {
    available: true,
    note: 'ok',
    runs: new Map([['r', ongoingRun]]),
    tasksByRun: new Map([['r', [makeTask({ id: 't1', runId: 'r', title: 'A', status: 'dispatched', completedAt: null })]]]),
    dispatchesByRun: new Map([['r', [ongoingDisp]]]),
    dispatchesByTask: new Map([['t1', [ongoingDisp]]]),
    allDispatches: [ongoingDisp],
    boundTerminalByDispatch: new Map()
  }
  const ongoingDash = projectRunDashboard({
    runId: 'r',
    bundle: ongoingBundle,
    tokenResult: emptyTokenResult(),
    host: { workspaces: [], agents: [], workspaceAvailable: true, agentAvailable: true, note: '' },
    availableRuns: [],
    settings: DEFAULT_SETTINGS,
    freshness: makeFreshness(),
    nowSec: at(10, 0)
  })
  const od = ongoingDash.specs[0].durationMetrics!
  assert.equal(od.asOf, at(10, 0))
  assert.equal(od.durations.execution.state, 'ongoing')
  assert.equal(od.durations.execution.end, at(10, 0))
  assert.equal(od.durations.execution.durationSec, 45 * 60)
  assert.equal(od.durations.execution.asOf, at(10, 0))
  assert.equal(od.durations.orchestration.durationSec, 50 * 60)
  assert.equal(od.durations.orchestration.state, 'ongoing')
  assert.equal(od.dispatch.ongoing, true)

  // Terminal status with missing end must not extend to the cutoff (11:00).
  const missingDisp = mkDisp('d2', 't2', at(9, 30), null, 'completed')
  const missingBundle: LocalRunsBundle = {
    available: true,
    note: 'ok',
    runs: new Map([['r2', { ...ongoingRun, id: 'r2' }]]),
    tasksByRun: new Map([['r2', [makeTask({ id: 't2', runId: 'r2', title: 'B', status: 'completed', completedAt: null })]]]),
    dispatchesByRun: new Map([['r2', [missingDisp]]]),
    dispatchesByTask: new Map([['t2', [missingDisp]]]),
    allDispatches: [missingDisp],
    boundTerminalByDispatch: new Map()
  }
  const missingDash = projectRunDashboard({
    runId: 'r2',
    bundle: missingBundle,
    tokenResult: emptyTokenResult(),
    host: { workspaces: [], agents: [], workspaceAvailable: true, agentAvailable: true, note: '' },
    availableRuns: [],
    settings: DEFAULT_SETTINGS,
    freshness: makeFreshness(),
    nowSec: at(11, 0)
  })
  const md = missingDash.specs[0].durationMetrics!
  assert.equal(md.durations.execution.state, 'partial')
  assert.equal(md.durations.execution.durationSec, null)
  assert.equal(md.durations.execution.start, at(9, 30))
  assert.equal(md.durations.execution.end, null)
  assert.equal(md.dispatch.ongoing, false)
  assert.equal(md.dispatch.lastEnd, null)
  assert.equal(md.durations.orchestration.durationSec, null)
})

test('projectTimeline unions overlapping rework, separates review/sync/unknown and keeps per-dispatch classes', () => {
  const base = NOW - 10000
  const tDev = makeTask({ id: 't_dev', runId: 'r1', title: '#101@dev Build API', status: 'completed' })
  const tFix = makeTask({ id: 't_fix', runId: 'r1', title: '#101@fix Repair API', status: 'completed' })
  const tReview = makeTask({ id: 't_review', runId: 'r1', title: '#102@review Review API', status: 'completed' })
  const tSync = makeTask({ id: 't_sync', runId: 'r1', title: '#103@sync Sync main', status: 'completed' })
  const tUnknown = makeTask({ id: 't_unknown', runId: 'r1', title: 'Misc checks', status: 'completed' })
  const dDev = makeDisp({ dispatchId: 'd_dev', taskId: 't_dev', runId: 'r1', startTs: base, endTs: base + 3000 })
  const dFix = makeDisp({ dispatchId: 'd_fix', taskId: 't_fix', runId: 'r1', startTs: base + 3000, endTs: base + 3300 })
  const dRetry = makeDisp({
    dispatchId: 'd_retry',
    taskId: 't_fix',
    runId: 'r1',
    retryOfDispatchId: 'd_fix',
    startTs: base + 3200,
    endTs: base + 3600
  })
  const dReview = makeDisp({ dispatchId: 'd_review', taskId: 't_review', runId: 'r1', startTs: base + 3600, endTs: base + 3900 })
  const dSync = makeDisp({ dispatchId: 'd_sync', taskId: 't_sync', runId: 'r1', startTs: base + 3900, endTs: base + 4200 })
  const dUnknown = makeDisp({ dispatchId: 'd_unknown', taskId: 't_unknown', runId: 'r1', startTs: base + 4200, endTs: base + 4500 })
  const all = [dDev, dFix, dRetry, dReview, dSync, dUnknown]
  const bundle: LocalRunsBundle = {
    available: true,
    note: 'ok',
    runs: new Map([['r1', { id: 'r1', objective: 'Run', coordinatorSessionId: null, createdAt: 'recent', updatedAt: 'recent' }]]),
    tasksByRun: new Map([['r1', [tDev, tFix, tReview, tSync, tUnknown]]]),
    dispatchesByRun: new Map([['r1', all]]),
    dispatchesByTask: new Map([
      ['t_dev', [dDev]],
      ['t_fix', [dFix, dRetry]],
      ['t_review', [dReview]],
      ['t_sync', [dSync]],
      ['t_unknown', [dUnknown]]
    ]),
    allDispatches: [...all, dFix],
    boundTerminalByDispatch: new Map()
  }
  const bucket = (id: string, total: number) => ({
    dispatchId: id,
    sessionId: `s-${id}`,
    provider: 'codex',
    model: 'm1',
    provenance: 'exact_exclusive' as const,
    usage: { ...emptyTokenBucket(), total, turns: 1, primaryModel: 'm1' },
    durationSec: 300
  })
  const tokenResult = emptyTokenResult(
    new Map([
      ['d_dev', bucket('d_dev', 90000)],
      ['d_fix', bucket('d_fix', 10000)],
      ['d_retry', bucket('d_retry', 2000)],
      ['d_review', bucket('d_review', 5000)],
      ['d_sync', bucket('d_sync', 4000)],
      ['d_unknown', bucket('d_unknown', 3000)]
    ])
  )
  const host: HostSnapshot = { workspaces: [], agents: [], workspaceAvailable: true, agentAvailable: true, note: '' }
  const dashboard = projectRunDashboard({
    runId: 'r1',
    bundle,
    tokenResult,
    host,
    availableRuns: [],
    settings: DEFAULT_SETTINGS,
    freshness: makeFreshness()
  })
  const tl = projectTimeline({
    dashboard,
    bundle,
    tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    range: 'all',
    runId: 'r1',
    nowSec: NOW
  })
  assert.equal(tl.summary.reworkSec, 600)
  assert.equal(tl.summary.reviewSec, 300)
  assert.equal(tl.summary.syncSec, 300)
  assert.equal(tl.summary.unknownSec, 300)
  assert.equal(tl.summary.normalSec, 3000)
  assert.equal(tl.summary.activeSec, 4500)
  assert.equal(tl.summary.reworkPct, 13.3)
  const devTask = tl.tasks['r1::t_dev']
  assert.ok(devTask)
  assert.equal(devTask.isRework, false)
  assert.equal(devTask.dispatches[0].workload, 'normal')
  assert.equal(devTask.dispatches[0].isRework, false)
  const fixTask = tl.tasks['r1::t_fix']
  assert.ok(fixTask)
  assert.equal(fixTask.isRework, true)
  assert.equal(fixTask.dispatches[0].isRework, true)
  assert.ok(fixTask.dispatches[0].classificationReason.includes('明确修复'))
  assert.equal(fixTask.dispatches[1].isRework, true)
  assert.ok(fixTask.dispatches[1].classificationReason.includes('retry_of=d_fix'))
  const reviewTask = tl.tasks['r1::t_review']
  assert.ok(reviewTask)
  assert.equal(reviewTask.isRework, false)
  assert.equal(reviewTask.dispatches[0].workload, 'quality')
  assert.equal(tl.tasks['r1::t_sync'].dispatches[0].workload, 'sync')
  assert.equal(tl.tasks['r1::t_unknown'].dispatches[0].workload, 'unknown')
  // Rework node union: d_fix 300 + d_retry 400 overlapping 100 => 600.
  const fixNode = tl.lanes[0].nodes.find((n) => n.id === 't_fix')!
  assert.equal(fixNode.metrics.reworkSec, 600)
  assert.equal(fixNode.metrics.reviewSec, 0)
})

test('window clipping keeps full delivery, processing and orchestration cycles while clipping window investment', () => {
  const at = (h: number, m: number) => Date.UTC(2026, 11, 25, h, m) / 1000
  const iso = (s: number) => new Date(s * 1000).toISOString()
  const base = {
    scope: 'requirement' as const,
    evidence: { proposedAt: iso(at(9, 0)), processingStartedAt: iso(at(9, 5)), acceptedAt: iso(at(10, 30)) },
    runCreatedAts: [iso(at(9, 10))],
    dispatches: [
      { dispatchId: 'a', status: 'completed', startTs: at(9, 15), endTs: at(9, 45), dispatchedAt: 'x', completedAt: 'y' },
      { dispatchId: 'b', status: 'completed', startTs: at(9, 15), endTs: at(9, 35), dispatchedAt: 'x', completedAt: 'y' },
      { dispatchId: 'c', status: 'completed', startTs: at(9, 45), endTs: at(10, 0), dispatchedAt: 'x', completedAt: 'y' },
      { dispatchId: 'd', status: 'completed', startTs: at(10, 0), endTs: at(10, 10), dispatchedAt: 'x', completedAt: 'y' }
    ],
    nowSec: at(10, 45)
  }
  // [09:45, 10:45): only C/D executions overlap the window.
  const clipped = computeRequirementDurations({ ...base, windowStart: at(9, 45), windowEnd: at(10, 45) })
  assert.equal(clipped.durations.delivery.durationSec, 90 * 60)
  assert.equal(clipped.durations.processing.durationSec, 65 * 60)
  assert.equal(clipped.durations.orchestration.durationSec, 60 * 60)
  assert.equal(clipped.durations.execution.durationSec, 25 * 60)
  assert.equal(clipped.dispatch.activeSec, 25 * 60)
  assert.equal(clipped.dispatch.cumulativeSec, 25 * 60)

  // [10:35, 11:00): no execution overlaps, yet the completed delivery keeps its full cycle.
  const afterWindow = computeRequirementDurations({
    ...base,
    nowSec: at(11, 0),
    windowStart: at(10, 35),
    windowEnd: at(11, 0)
  })
  assert.equal(afterWindow.durations.delivery.durationSec, 90 * 60)
  assert.equal(afterWindow.durations.delivery.state, 'complete')
  assert.equal(afterWindow.durations.processing.durationSec, 65 * 60)
  assert.equal(afterWindow.durations.orchestration.durationSec, 60 * 60)
  assert.equal(afterWindow.durations.execution.durationSec, 0)
})
