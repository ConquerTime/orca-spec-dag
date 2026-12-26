import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import { buildOverview } from '../src/overview.ts'
import { sampleFixture, at } from './snapshotFixture.ts'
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
