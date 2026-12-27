import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import { buildOverview } from '../src/overview.ts'
import { sampleFixture, at, iso, makeTask, makeDisp, event } from './snapshotFixture.ts'
import { sumTokenEvents } from '../src/tokenTailer.ts'
import { qualityFixture } from './requirementDetailFixture.ts'

test('overview summarizes project delivery, duration, tokens and rework for a window', () => {
  const fx = sampleFixture()
  const ov = buildOverview({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    range: 'all',
    timezone: 'UTC',
    entityKind: 'bot',
    nowSec: fx.nowSec
  })

  assert.equal(ov.entityKind, 'bot')
  assert.equal(ov.botName, 'alpha-bot')
  assert.equal(ov.githubMode, 'repo')
  assert.equal(ov.range, 'all')
  assert.equal(ov.timezone, 'UTC')

  const s = ov.summary
  assert.equal(s.specCount, 1)
  assert.equal(s.requirementsCompleted, 1)
  assert.equal(s.deliveredInWindow, 1)
  assert.equal(s.subtasksTotal, 2)
  assert.equal(s.subtasksCompleted, 2)
  assert.equal(s.progressPct, 100)
  assert.equal(s.completedSubtasksInWindow, 2)
  assert.equal(s.activeSec, 55 * 60)
  assert.equal(s.dispatchSumSec, 75 * 60)
  assert.equal(s.windowDispatchCount, 4)
  assert.equal(s.reworkSec, 10 * 60)
  assert.equal(s.reworkPct, 18.2)
  assert.equal(s.avgDeliverySec, 90 * 60)
  assert.equal(s.workerTokens, 170000)
  assert.equal(s.coordinatorTokens, 30000)
  assert.equal(s.workerNonCacheTokens, 170000)
  assert.equal(s.reworkTokens, 10000)
  assert.equal(s.reworkTokensPct, 5.9)
  assert.equal(s.turns, 4)
  assert.equal(s.coverage.state, 'complete')
  assert.equal(s.coverage.dispatchTotal, 4)
  assert.equal(s.coverage.dispatchWithEvents, 4)
  assert.equal(s.coverage.dispatchMissing, 0)

  assert.equal(ov.requirements.length, 1)
  const req = ov.requirements[0]
  assert.equal(req.specKey, 'acme/alpha#100')
  assert.equal(req.deliverySec, 90 * 60)
  assert.equal(req.deliveryState, 'complete')
  assert.equal(req.executionSec, 55 * 60)
  assert.equal(req.activeSec, 55 * 60)
  assert.equal(req.reworkSec, 10 * 60)
  assert.equal(req.reworkPct, 18.2)
  assert.equal(req.workerTokens, 170000)
  assert.equal(req.coordinatorTokens, 30000)
  assert.equal(req.reworkTokens, 10000)
  assert.equal(req.reworkTokensPct, 5.9)
  assert.equal(req.windowDispatchCount, 4)
  assert.equal(req.coverageState, 'complete')
  assert.equal(req.pendingHuman, false)
  assert.equal(req.deliveredInWindow, true)

  assert.equal(ov.trend.length, 1)
  assert.equal(ov.trend[0].key, '2026-12-25')
  assert.equal(ov.trend[0].completed, 2)
  assert.equal(ov.trend[0].tokens, 170000)
  assert.equal(ov.trend[0].reworkSec, 10 * 60)
})

test('overview clips tokens, active time, rework and completions to the selected window', () => {
  const fx = sampleFixture()
  const nowSec = at(10, 45)
  const ov = buildOverview({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    range: '1h',
    timezone: 'UTC',
    entityKind: 'bot',
    nowSec
  })

  assert.equal(ov.windowStart, nowSec - 3600)
  assert.equal(ov.windowEnd, nowSec)
  // ctx_a / ctx_b ended at 09:45; only ctx_c and ctx_d are inside [09:45, 10:45).
  assert.equal(ov.summary.windowDispatchCount, 2)
  assert.equal(ov.summary.activeSec, 25 * 60)
  assert.equal(ov.summary.reworkSec, 10 * 60)
  assert.equal(ov.summary.reworkPct, 40)
  assert.equal(ov.summary.workerTokens, 30000)
  assert.equal(ov.summary.coordinatorTokens, 18000)
  assert.equal(ov.summary.completedSubtasksInWindow, 2)
  assert.equal(ov.requirements[0].windowDispatchCount, 2)
  assert.equal(ov.requirements[0].workerTokens, 30000)
  assert.equal(ov.requirements[0].reworkTokens, 10000)
  assert.equal(ov.requirements[0].reworkTokensPct, 33.3)
  assert.equal(ov.trend.length, 1)
  assert.equal(ov.trend[0].key, '1h')
  assert.equal(ov.trend[0].tokens, 30000)
  assert.equal(ov.trend[0].completed, 2)
  assert.equal(ov.trend[0].reworkSec, 10 * 60)
})

test('overview distinguishes no logs, partial coverage, offline cache and empty project states', () => {
  const fx = sampleFixture()
  const base = {
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    range: 'all' as const,
    timezone: 'UTC',
    entityKind: 'bot' as const,
    nowSec: fx.nowSec
  }

  const noLogs = buildOverview({
    ...base,
    tokenResult: { ...fx.tokenResult, byDispatch: new Map() }
  })
  assert.deepEqual(noLogs.states, ['no_logs'])
  assert.equal(noLogs.primaryState, 'no_logs')
  assert.equal(noLogs.summary.coverage.state, 'no_logs')
  assert.equal(noLogs.summary.coverage.dispatchTotal, 4)
  assert.equal(noLogs.summary.coverage.dispatchWithEvents, 0)
  assert.equal(noLogs.summary.coverage.dispatchMissing, 4)
  assert.equal(noLogs.summary.coverage.tokenCoveragePct, 0)
  assert.equal(noLogs.summary.workerTokens, 0)
  assert.equal(noLogs.requirements[0].coverageState, 'no_logs')
  assert.equal(noLogs.rankings.tokens.unknownCount, 1)
  assert.equal(noLogs.rankings.tokens.items[0].unknown, true)
  assert.equal(noLogs.rankings.tokens.items[0].value, null)
  assert.ok(noLogs.hints.some((h) => h.kind === 'coverage' && h.severity === 'warning'))

  const partialMap = new Map(fx.tokenResult.byDispatch)
  partialMap.delete('ctx_d')
  const partial = buildOverview({
    ...base,
    tokenResult: { ...fx.tokenResult, byDispatch: partialMap }
  })
  assert.deepEqual(partial.states, ['partial_coverage'])
  assert.equal(partial.summary.coverage.state, 'partial')
  assert.equal(partial.summary.coverage.knownTokens, 160000)
  assert.equal(partial.summary.coverage.dispatchMissing, 1)
  assert.equal(partial.summary.coverage.tokenCoveragePct, 75)
  assert.equal(partial.summary.workerTokens, 160000)
  assert.equal(partial.requirements[0].coverageState, 'partial')
  assert.ok(partial.hints.some((h) => h.kind === 'coverage' && h.severity === 'warning'))

  const offlineDash = {
    ...fx.dashboard,
    freshness: {
      ...fx.dashboard.freshness,
      githubStatus: 'offline' as const,
      githubNote: 'GitHub 网络不可达（保留旧缓存）',
      githubSyncedAt: '2026-12-25T10:00:00.000Z'
    }
  }
  const offline = buildOverview({ ...base, dashboard: offlineDash, tokenResult: fx.tokenResult })
  assert.deepEqual(offline.states, ['offline_cache'])
  assert.equal(offline.primaryState, 'offline_cache')
  assert.equal(offline.offlineCache.active, true)
  assert.ok(offline.hints.some((h) => h.kind === 'offline_cache' && h.severity === 'warning'))

  const emptyDash = {
    ...fx.dashboard,
    specs: [],
    alerts: [],
    coordinationItems: [],
    availableRuns: [],
    communicationSessions: [],
    summary: {
      ...fx.dashboard.summary,
      totalTasks: 0,
      completed: 0,
      inProgress: 0,
      ready: 0,
      failed: 0,
      blocked: 0,
      pending: 0,
      progressPct: 0,
      specCount: 0,
      coordinationCount: 0
    }
  }
  const empty = buildOverview({ ...base, dashboard: emptyDash, tokenResult: fx.tokenResult })
  assert.deepEqual(empty.states, ['empty'])
  assert.equal(empty.primaryState, 'empty')
  assert.equal(empty.summary.specCount, 0)
  assert.equal(empty.requirements.length, 0)
  assert.equal(empty.trend.length, 0)
  assert.ok(empty.emptyMessage)
  assert.ok(empty.hints.some((h) => h.kind === 'empty'))
})

test('overview prioritizes pending human items and verifiable anomalies from local facts only', () => {
  const fx = sampleFixture()
  const alerts = [
    {
      id: 'p2:rework:acme/alpha#100:task_c',
      severity: 'P2' as const,
      kind: 'high_rework' as const,
      anchor: '#100',
      summary: '返工 3 次',
      tooltip: '任务确认返工 3 次派发',
      specKey: 'acme/alpha#100',
      nodeId: 'task_c'
    },
    {
      id: 'p1:item:10',
      severity: 'P1' as const,
      kind: 'item_waiting' as const,
      anchor: 'Item#10',
      summary: '等待授权',
      tooltip: '等待人工：等待授权',
      specKey: 'acme/alpha#100',
      itemNumber: 10
    },
    {
      id: 'p0:fail:run_r2:task_d',
      severity: 'P0' as const,
      kind: 'task_failed' as const,
      anchor: '#100',
      summary: 'D 权限修复',
      tooltip: '执行失败：D 权限修复',
      specKey: 'acme/alpha#100',
      runId: 'run_r2',
      taskId: 'task_d'
    }
  ]
  const dashboard = { ...fx.dashboard, alerts }
  const ov = buildOverview({
    dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    range: 'all',
    timezone: 'UTC',
    entityKind: 'bot',
    nowSec: fx.nowSec
  })

  assert.deepEqual(
    ov.attention.map((a) => a.id),
    ['p0:fail:run_r2:task_d', 'p1:item:10', 'p2:rework:acme/alpha#100:task_c']
  )
  assert.equal(ov.attention[1].pendingHuman, true)
  assert.equal(ov.attention[0].pendingHuman, false)
  assert.equal(ov.summary.anomalyCount, 3)

  const req = ov.requirements[0]
  assert.equal(req.pendingHuman, true)
  assert.ok(req.pendingHumanReasons.some((r) => r.includes('等待授权')))
  assert.equal(req.anomalyCount, 3)
  assert.deepEqual(
    req.anomalies.map((a) => a.id),
    alerts.map((a) => a.id)
  )

  assert.equal(ov.attention[0].specLabel, '#100 Spec Alpha')
  assert.ok(ov.attention[0].analyzeQuestion.includes('D 权限修复'))
  assert.ok(ov.hints.some((h) => h.kind === 'pending_human' && h.specKey === 'acme/alpha#100'))
  assert.ok(ov.hints.some((h) => h.kind === 'anomaly' && h.severity !== 'info'))
  assert.ok(ov.hints.some((h) => h.kind === 'rework' && h.text.includes('返工')))
  assert.ok(ov.hints.some((h) => h.kind === 'token_top' && h.specKey === 'acme/alpha#100'))
})

test('overview exposes the same first-pass quality definition as requirement detail', () => {
  const fx = qualityFixture()
  const ov = buildOverview({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: fx.ghGraph,
    settings: DEFAULT_SETTINGS,
    range: 'all',
    timezone: 'UTC',
    entityKind: 'bot',
    nowSec: fx.nowSec
  })
  assert.equal(ov.requirements.length, 1)
  const q = ov.requirements[0].quality
  assert.equal(q.denominator, 3)
  assert.equal(q.numerator, 1)
  assert.equal(q.firstPassPct, 33.3)
  assert.equal(q.unacceptedCount, 1)
  assert.equal(q.missingAcceptanceCount, 1)
  assert.equal(ov.summary.quality.denominator, 3)
  assert.equal(ov.summary.quality.numerator, 1)
  assert.equal(ov.summary.quality.firstPassPct, 33.3)

  const base = sampleFixture()
  const sample = buildOverview({
    dashboard: base.dashboard,
    bundle: base.bundle,
    tokenResult: base.tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    range: 'all',
    timezone: 'UTC',
    entityKind: 'bot',
    nowSec: base.nowSec
  })
  assert.equal(sample.requirements[0].quality.denominator, 0)
  assert.equal(sample.requirements[0].quality.firstPassPct, null)
  assert.equal(sample.requirements[0].quality.missingAcceptanceCount, 1)
  assert.equal(sample.summary.quality.denominator, 0)
})

function rankingFixture() {
  const fx = sampleFixture()
  const baseSpec = fx.dashboard.specs[0]
  const baseNode = baseSpec.nodes[0]

  const runR3 = {
    id: 'run_r3',
    objective: 'Beta R3 review',
    coordinatorSessionId: 'sess-coord-beta',
    createdAt: iso(at(10, 0)),
    updatedAt: iso(at(10, 40))
  }
  const taskE = makeTask({
    id: 'task_e',
    runId: 'run_r3',
    title: 'E 修复',
    status: 'completed',
    createdAt: iso(at(10, 15)),
    completedAt: iso(at(10, 35))
  })
  const ctxE1 = makeDisp({
    dispatchId: 'ctx_e1',
    taskId: 'task_e',
    runId: 'run_r3',
    startTs: at(10, 20),
    endTs: at(10, 25)
  })
  const ctxE2 = makeDisp({
    dispatchId: 'ctx_e2',
    taskId: 'task_e',
    runId: 'run_r3',
    startTs: at(10, 32),
    endTs: at(10, 35),
    retryOfDispatchId: 'ctx_e1'
  })
  fx.bundle.runs.set('run_r3', runR3)
  fx.bundle.tasksByRun.set('run_r3', [taskE])
  fx.bundle.dispatchesByRun.set('run_r3', [ctxE1, ctxE2])
  fx.bundle.dispatchesByTask.set('task_e', [ctxE1, ctxE2])
  fx.bundle.allDispatches.push(ctxE1, ctxE2)

  const e1Events = [event('ev-ctx_e1', at(10, 21), 5000)]
  const e2Events = [event('ev-ctx_e2', at(10, 33), 1000)]
  fx.tokenResult.byDispatch.set('ctx_e1', {
    dispatchId: 'ctx_e1',
    sessionId: 'sid-ctx_e1',
    provider: 'claude',
    model: 'claude-m',
    provenance: 'exact_exclusive',
    usage: sumTokenEvents(e1Events),
    events: e1Events,
    detail: 'events',
    durationSec: 0
  })
  fx.tokenResult.byDispatch.set('ctx_e2', {
    dispatchId: 'ctx_e2',
    sessionId: 'sid-ctx_e2',
    provider: 'claude',
    model: 'claude-m',
    provenance: 'exact_exclusive',
    usage: sumTokenEvents(e2Events),
    events: e2Events,
    detail: 'events',
    durationSec: 0
  })
  const coordBetaEvents = [event('coord-beta-1', at(10, 25), 2000)]
  fx.tokenResult.byCoordinatorSessionRun.set('run_r3:sess-coord-beta', {
    sessionId: 'sess-coord-beta',
    provider: 'claude',
    model: 'claude-m',
    provenance: 'interval_approx',
    bucket: sumTokenEvents(coordBetaEvents),
    runId: 'run_r3',
    startTs: at(10, 0),
    endTs: at(10, 40),
    extendedToAsOf: false,
    events: coordBetaEvents
  })
  fx.tokenResult.coordinatorWindows!.push({
    runId: 'run_r3',
    sessionId: 'sess-coord-beta',
    startTs: at(10, 0),
    endTs: at(10, 40),
    extendedToAsOf: false,
    gapReason: null
  })

  const spec2 = {
    ...baseSpec,
    specKey: 'acme/alpha#200',
    title: 'Spec Beta',
    shortLabel: '#200 Beta',
    parentIssueNumber: 200,
    parentIssueUrl: 'https://github.com/acme/alpha/issues/200',
    itemNumber: 11,
    itemStatus: 'completed',
    currentRunId: 'run_r3',
    historicalRunIds: [],
    counts: { ...baseSpec.counts, total: 1, completed: 1, inProgress: 0, ready: 0, failed: 0, blocked: 0, pending: 0, progressPct: 100 },
    nodes: [
      {
        ...baseNode,
        id: 'task_e',
        specKey: 'acme/alpha#200',
        title: 'E 修复',
        status: 'completed' as const,
        deps: [],
        timeEvidence: undefined
      }
    ],
    intraEdges: [],
    timeEvidence: {
      proposedAt: iso(at(8, 0)),
      processingStartedAt: iso(at(8, 5)),
      acceptedAt: iso(at(10, 40))
    }
  }
  const spec3 = {
    ...baseSpec,
    specKey: 'acme/alpha#300',
    title: 'Spec Gamma',
    shortLabel: '#300 Gamma',
    parentIssueNumber: 300,
    parentIssueUrl: 'https://github.com/acme/alpha/issues/300',
    itemNumber: 12,
    itemStatus: 'pending',
    currentRunId: null,
    historicalRunIds: [],
    counts: { ...baseSpec.counts, total: 0, completed: 0, inProgress: 0, ready: 0, failed: 0, blocked: 0, pending: 0, progressPct: 0 },
    nodes: [],
    intraEdges: [],
    timeEvidence: {
      proposedAt: iso(at(10, 50)),
      processingStartedAt: null,
      acceptedAt: null
    }
  }
  fx.dashboard.specs.push(spec2 as never, spec3 as never)
  return fx
}

test('overview rankings switch between duration, tokens, rework, wait, coordinator and repeated calls with scope and unknown items', () => {
  const fx = rankingFixture()
  const ov = buildOverview({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    range: 'all',
    timezone: 'UTC',
    entityKind: 'bot',
    nowSec: fx.nowSec
  })

  assert.deepEqual(Object.keys(ov.rankings), ['duration', 'tokens', 'rework', 'wait', 'coordinator', 'repeated'])

  const duration = ov.rankings.duration
  assert.equal(duration.unit, 'sec')
  assert.equal(duration.items[0].specKey, 'acme/alpha#200')
  assert.equal(duration.items[0].rank, 1)
  assert.equal(duration.items[0].value, 160 * 60)
  assert.equal(duration.items[0].basis, '交付历时')
  assert.equal(duration.items[1].specKey, 'acme/alpha#100')
  assert.equal(duration.items[1].value, 90 * 60)
  assert.equal(duration.items[1].basis, '交付历时')
  assert.equal(duration.items[2].specKey, 'acme/alpha#300')
  assert.equal(duration.items[2].rank, null)
  assert.equal(duration.items[2].unknown, true)
  assert.equal(duration.unknownCount, 1)
  assert.ok(duration.scopeLabel.includes('3 个需求'))
  assert.ok(duration.scopeLabel.includes('当前与历史 Run'))
  assert.ok(duration.note.includes('交付历时'))

  const tokens = ov.rankings.tokens
  assert.equal(tokens.items[0].specKey, 'acme/alpha#100')
  assert.equal(tokens.items[0].value, 170000)
  assert.equal(tokens.items[1].specKey, 'acme/alpha#200')
  assert.equal(tokens.items[1].value, 6000)
  assert.equal(tokens.items[2].unknown, true)
  assert.equal(tokens.unknownCount, 1)
  assert.ok(tokens.note.includes('Worker Token'))

  const rework = ov.rankings.rework
  assert.equal(rework.items[0].specKey, 'acme/alpha#100')
  assert.equal(rework.items[0].value, 10 * 60)
  assert.equal(rework.items[1].specKey, 'acme/alpha#200')
  assert.equal(rework.items[1].value, 8 * 60)
  assert.equal(rework.items[2].unknown, true)
  assert.ok(rework.note.includes('确认返工'))

  const wait = ov.rankings.wait
  assert.equal(wait.items[0].specKey, 'acme/alpha#200')
  assert.equal(wait.items[0].value, 7 * 60)
  assert.equal(wait.items[1].specKey, 'acme/alpha#100')
  assert.equal(wait.items[1].value, 0)
  assert.equal(wait.unknownCount, 1)
  assert.ok(wait.note.includes('派发间空窗'))

  const coordinator = ov.rankings.coordinator
  assert.equal(coordinator.items[0].specKey, 'acme/alpha#100')
  assert.equal(coordinator.items[0].value, 30000)
  assert.equal(coordinator.items[1].specKey, 'acme/alpha#200')
  assert.equal(coordinator.items[1].value, 2000)
  assert.equal(coordinator.unknownCount, 1)
  assert.ok(coordinator.note.includes('估算'))

  const repeated = ov.rankings.repeated
  assert.equal(repeated.unit, 'count')
  assert.equal(repeated.items[0].specKey, 'acme/alpha#200')
  assert.equal(repeated.items[0].value, 1)
  assert.equal(repeated.items[0].partial, true)
  assert.equal(repeated.items[1].specKey, 'acme/alpha#100')
  assert.equal(repeated.items[1].value, 0)
  assert.equal(repeated.unknownCount, 1)
  assert.ok(repeated.note.includes('重复调用'))
  assert.ok(repeated.note.includes('不直接判为浪费'))
  assert.ok((repeated.items[0].note || '').includes('线索'))
})

test('overview keeps full delivery cycles and averages only deliveries completed inside the window', () => {
  const fx = sampleFixture()
  const inWindow = buildOverview({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    range: '1h',
    timezone: 'UTC',
    entityKind: 'bot',
    nowSec: at(10, 45)
  })
  // [09:45, 10:45): execution is clipped, delivery runs 09:00–10:30 in full.
  assert.equal(inWindow.summary.activeSec, 25 * 60)
  assert.equal(inWindow.requirements[0].deliverySec, 90 * 60)
  assert.equal(inWindow.requirements[0].deliveryState, 'complete')
  assert.equal(inWindow.requirements[0].deliveredInWindow, true)
  assert.equal(inWindow.summary.avgDeliverySec, 90 * 60)

  // [11:00, 12:00): acceptance at 10:30 is outside the window, so the requirement still shows
  // its full-cycle delivery but no completion sample enters the window average.
  const outside = buildOverview({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    range: '1h',
    timezone: 'UTC',
    entityKind: 'bot',
    nowSec: at(12, 0)
  })
  assert.equal(outside.requirements[0].deliverySec, 90 * 60)
  assert.equal(outside.requirements[0].deliveryState, 'complete')
  assert.equal(outside.requirements[0].deliveredInWindow, false)
  assert.equal(outside.summary.avgDeliverySec, null)
})
