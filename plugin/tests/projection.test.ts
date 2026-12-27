import { attributeItems } from '../src/attribution.ts'
import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import type { DiscoveredSpec } from '../src/discovery.ts'
import type { GhRepoGraph } from '../src/githubSync.ts'
import type { HostSnapshot, LocalDispatchRecord, LocalRunsBundle, LocalTaskRecord } from '../src/localOrchestration.ts'
import {
  adjudicateNodeStatus,
  classifyStep,
  compileReworkRegex,
  computeFoldMeta,
  computeSyncPatch,
  layoutTopoDag,
  matchTaskToSubIssues,
  projectRunDashboard,
  projectSpecDashboard
} from '../src/projection.ts'
import { DEFAULT_SETTINGS, type SubTaskNode, type SyncFreshness } from '../src/protocol.ts'
import { emptyTokenBucket, type TokenCollectionResult } from '../src/tokenTailer.ts'

function makeFreshness(): SyncFreshness {
  return {
    localAt: '2026-12-25T10:00:00Z',
    localAvailable: true,
    localNote: 'ok',
    tokensAt: '2026-12-25T10:00:00Z',
    tokenCoveragePct: 100,
    tokenCacheHits: 0,
    tokenTotalSessions: 1,
    githubStatus: 'live',
    githubSyncedAt: '2026-12-25T10:00:00Z',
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
    createdAt: '2026-12-25 08:00:00',
    completedAt: null,
    ...partial
  }
}

function makeDisp(partial: Partial<LocalDispatchRecord> & { dispatchId: string; taskId: string; runId: string }): LocalDispatchRecord {
  return {
    assigneeSessionId: `s-${partial.dispatchId}`,
    creatorSessionId: null,
    status: 'completed',
    dispatchedAt: '2026-12-25 08:00:00',
    completedAt: '2026-12-25 08:10:00',
    startTs: 1000,
    endTs: 1600,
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

test('adjudicateNodeStatus follows strict sovereignty ordering', () => {
  // 1. completed beats failed/in_progress
  assert.equal(
    adjudicateNodeStatus({
      githubState: 'CLOSED',
      prs: [],
      currentTasks: [makeTask({ id: 't1', runId: 'r1', title: 'x', status: 'failed' })],
      agentState: 'working',
      hasUnclosedCrossSpecBlocker: true,
      hasFailedOrBlockedIntraUpstream: true,
      hasUnclosedIntraUpstream: true
    }),
    'completed'
  )
  // Merged PR also completes open issue
  assert.equal(
    adjudicateNodeStatus({
      githubState: 'OPEN',
      prs: [{ number: 1, title: 'p', state: 'MERGED', isDraft: false, mergeable: 'UNKNOWN', checkState: null, headRefName: 'b', baseRefName: 'main', remoteHeadSha: 'abc', localHeadSha: null, headDiff: false, url: '' }],
      currentTasks: [],
      agentState: null,
      hasUnclosedCrossSpecBlocker: false,
      hasFailedOrBlockedIntraUpstream: false,
      hasUnclosedIntraUpstream: false
    }),
    'completed'
  )
  // 2. failed
  assert.equal(
    adjudicateNodeStatus({
      githubState: 'OPEN',
      prs: [],
      currentTasks: [makeTask({ id: 't1', runId: 'r1', title: 'x', status: 'failed' })],
      agentState: 'working',
      hasUnclosedCrossSpecBlocker: false,
      hasFailedOrBlockedIntraUpstream: false,
      hasUnclosedIntraUpstream: false
    }),
    'failed'
  )
  // 3. in_progress beats blocked
  assert.equal(
    adjudicateNodeStatus({
      githubState: 'OPEN',
      prs: [],
      currentTasks: [makeTask({ id: 't1', runId: 'r1', title: 'x', status: 'dispatched' })],
      agentState: null,
      hasUnclosedCrossSpecBlocker: true,
      hasFailedOrBlockedIntraUpstream: false,
      hasUnclosedIntraUpstream: true
    }),
    'in_progress'
  )
  // 4. cross-Spec unclosed blocker -> blocked (red)
  assert.equal(
    adjudicateNodeStatus({
      githubState: 'OPEN',
      prs: [],
      currentTasks: [],
      agentState: null,
      hasUnclosedCrossSpecBlocker: true,
      hasFailedOrBlockedIntraUpstream: false,
      hasUnclosedIntraUpstream: false
    }),
    'blocked'
  )
  // 5. ready when prereqs satisfied and open PR exists
  assert.equal(
    adjudicateNodeStatus({
      githubState: 'OPEN',
      prs: [{ number: 2, title: 'draft', state: 'OPEN', isDraft: true, mergeable: 'MERGEABLE', checkState: null, headRefName: 'b', baseRefName: 'main', remoteHeadSha: 'abc', localHeadSha: null, headDiff: false, url: '' }],
      currentTasks: [],
      agentState: null,
      hasUnclosedCrossSpecBlocker: false,
      hasFailedOrBlockedIntraUpstream: false,
      hasUnclosedIntraUpstream: false
    }),
    'ready'
  )
  // 6. normal sequential waiting -> pending (slate)
  assert.equal(
    adjudicateNodeStatus({
      githubState: 'OPEN',
      prs: [],
      currentTasks: [],
      agentState: null,
      hasUnclosedCrossSpecBlocker: false,
      hasFailedOrBlockedIntraUpstream: false,
      hasUnclosedIntraUpstream: true
    }),
    'pending'
  )
})

test('layoutTopoDag terminates on cycles and records cycleEdges', () => {
  const topo = layoutTopoDag(['a', 'b', 'c', 'd'], [
    ['a', 'b'],
    ['b', 'c'],
    ['c', 'a'],
    ['c', 'd']
  ])
  assert.equal(topo.hasCycle, true)
  assert.ok(topo.cycleEdges.size >= 1)
  const flattened = topo.layers.flat()
  assert.equal(flattened.length, 4)
  assert.deepEqual([...flattened].sort(), ['a', 'b', 'c', 'd'])
})

test('classifyStep keeps signals as evidence and only marks confirmed retry or explicit fix as rework', () => {
  const re = compileReworkRegex('[unclosed-invalid-regex')
  const structural = classifyStep({
    title: '#10@dev Implement feature',
    status: 'completed',
    dispatches: [
      makeDisp({ dispatchId: 'd1', taskId: 't1', runId: 'r1' }),
      makeDisp({ dispatchId: 'd2', taskId: 't1', runId: 'r1', retryOfDispatchId: 'd1' })
    ],
    turns: 12,
    reworkRegex: re,
    highTurnsThreshold: 80
  })
  assert.equal(structural.isRework, true)
  assert.equal(structural.reworkReason, 'structural')

  const fixWithSignals = classifyStep({
    title: '#10@fix2 Repair review comments',
    status: 'failed',
    dispatches: [makeDisp({ dispatchId: 'd3', taskId: 't2', runId: 'r1', status: 'failed' })],
    turns: 90,
    reworkRegex: re,
    highTurnsThreshold: 80
  })
  assert.equal(fixWithSignals.isRework, true)
  assert.equal(fixWithSignals.reworkReason, 'rule')
  assert.equal(fixWithSignals.category, 'rework_fix')
  assert.equal(fixWithSignals.dispatchClasses[0].reasonCode, 'explicit_fix')
  assert.ok(fixWithSignals.dispatchClasses[0].signals.includes('failed'))
  assert.ok(fixWithSignals.dispatchClasses[0].signals.includes('high_turns'))
})

test('explicit fix first dispatch counts; follow_up, failed, high turns and wordlist show basis only', () => {
  const re = compileReworkRegex(DEFAULT_SETTINGS.reworkPattern)
  const fix = classifyStep({
    title: '#10@fix Repair API',
    status: 'completed',
    dispatches: [makeDisp({ dispatchId: 'df', taskId: 'tf', runId: 'r1' })],
    turns: 5,
    reworkRegex: re,
    highTurnsThreshold: 80
  })
  assert.equal(fix.isRework, true)
  assert.equal(fix.reworkReason, 'rule')
  assert.equal(fix.dispatchClasses[0].workload, 'rework')
  assert.equal(fix.dispatchClasses[0].reasonCode, 'explicit_fix')
  assert.ok(fix.dispatchClasses[0].reason.includes('明确修复'))
  assert.ok(fix.basis.includes('明确修复'))

  const d1 = makeDisp({ dispatchId: 'd1', taskId: 't2', runId: 'r1', startTs: 0, endTs: 100 })
  const d2 = makeDisp({
    dispatchId: 'd2',
    taskId: 't2',
    runId: 'r1',
    followUpOfDispatchId: 'd1',
    startTs: 100,
    endTs: 200
  })
  const follow = classifyStep({
    title: '#10@dev Build API',
    status: 'completed',
    dispatches: [d1, d2],
    turns: 10,
    reworkRegex: re,
    highTurnsThreshold: 80
  })
  assert.equal(follow.isRework, false)
  assert.equal(follow.reworkReason, 'none')
  assert.deepEqual(
    follow.dispatchClasses.map((c) => c.workload),
    ['normal', 'normal']
  )
  assert.equal(follow.dispatchClasses[1].reasonCode, 'follow_up')
  assert.ok(follow.dispatchClasses[1].signals.includes('follow_up'))
  assert.ok(follow.dispatchClasses[1].signals.includes('repeated_dispatch'))
  assert.ok(follow.dispatchClasses[1].reason.includes('不计返工'))

  const signalOnly = classifyStep({
    title: 'Misc work DONE',
    status: 'failed',
    dispatches: [makeDisp({ dispatchId: 'ds', taskId: 'ts', runId: 'r1', status: 'failed' })],
    turns: 90,
    reworkRegex: compileReworkRegex('DONE'),
    highTurnsThreshold: 80
  })
  assert.equal(signalOnly.isRework, false)
  assert.equal(signalOnly.dispatchClasses[0].workload, 'unknown')
  assert.equal(signalOnly.dispatchClasses[0].isRework, false)
  assert.ok(signalOnly.dispatchClasses[0].signals.includes('failed'))
  assert.ok(signalOnly.dispatchClasses[0].signals.includes('high_turns'))
  assert.ok(signalOnly.dispatchClasses[0].signals.includes('wordlist'))
  assert.ok(signalOnly.dispatchClasses[0].reason.includes('待判定'))
  assert.ok(signalOnly.basis.includes('待判定'))

  const devSignals = classifyStep({
    title: '#10@dev Implement API',
    status: 'failed',
    dispatches: [makeDisp({ dispatchId: 'dd', taskId: 'td', runId: 'r1', status: 'failed' })],
    turns: 90,
    reworkRegex: re,
    highTurnsThreshold: 80
  })
  assert.equal(devSignals.isRework, false)
  assert.equal(devSignals.dispatchClasses[0].workload, 'normal')
  assert.ok(devSignals.dispatchClasses[0].signals.includes('failed'))
  assert.ok(devSignals.dispatchClasses[0].signals.includes('high_turns'))
})

test('first dev 50m/90k plus confirmed retry 5m/10k counts only retry as rework', () => {
  const re = compileReworkRegex(DEFAULT_SETTINGS.reworkPattern)
  const dev = makeDisp({ dispatchId: 'd_dev', taskId: 't1', runId: 'r1', startTs: 1000, endTs: 4000 })
  const retry = makeDisp({
    dispatchId: 'd_retry',
    taskId: 't1',
    runId: 'r1',
    retryOfDispatchId: 'd_dev',
    startTs: 4000,
    endTs: 4300
  })
  const cls = classifyStep({
    title: '#101@dev Implement API',
    status: 'completed',
    dispatches: [dev, retry],
    turns: 12,
    reworkRegex: re,
    highTurnsThreshold: 80
  })
  assert.equal(cls.isRework, true)
  assert.equal(cls.reworkReason, 'structural')
  assert.equal(cls.dispatchClasses.length, 2)
  assert.equal(cls.dispatchClasses[0].workload, 'normal')
  assert.equal(cls.dispatchClasses[0].isRework, false)
  assert.equal(cls.dispatchClasses[1].workload, 'rework')
  assert.equal(cls.dispatchClasses[1].isRework, true)
  assert.equal(cls.dispatchClasses[1].reasonCode, 'retry_of')

  const task = makeTask({ id: 't1', runId: 'r1', title: '#101@dev Implement API', status: 'completed' })
  const bundle: LocalRunsBundle = {
    available: true,
    note: 'ok',
    runs: new Map([['r1', { id: 'r1', objective: 'Run', coordinatorSessionId: null, createdAt: '2026-12-25 08:00:00', updatedAt: '2026-12-25 09:00:00' }]]),
    tasksByRun: new Map([['r1', [task]]]),
    dispatchesByRun: new Map([['r1', [dev, retry]]]),
    dispatchesByTask: new Map([['t1', [dev, retry]]]),
    allDispatches: [dev, dev, retry],
    boundTerminalByDispatch: new Map()
  }
  const tokenResult: TokenCollectionResult = {
    byDispatch: new Map([
      ['d_dev', { dispatchId: 'd_dev', sessionId: 's1', provider: 'codex', model: 'm1', provenance: 'exact_exclusive', usage: { ...emptyTokenBucket(), total: 90000, turns: 9, primaryModel: 'm1' }, durationSec: 3000 }],
      ['d_retry', { dispatchId: 'd_retry', sessionId: 's2', provider: 'codex', model: 'm1', provenance: 'exact_exclusive', usage: { ...emptyTokenBucket(), total: 10000, turns: 3, primaryModel: 'm1' }, durationSec: 300 }]
    ]),
    byCoordinatorSessionRun: new Map(),
    coveragePct: 100,
    cacheHits: 0,
    totalSessions: 1,
    collectedAt: '2026-12-25T10:00:00Z'
  }
  const host: HostSnapshot = { workspaces: [], agents: [], workspaceAvailable: true, agentAvailable: true, note: '' }
  const dash = projectRunDashboard({
    runId: 'r1',
    bundle,
    tokenResult,
    host,
    availableRuns: [],
    settings: DEFAULT_SETTINGS,
    freshness: makeFreshness()
  })
  const lane = dash.specs[0]
  const node = lane.nodes[0]
  assert.equal(lane.time?.reworkSec, 300)
  assert.equal(lane.time?.reworkPct, 9.1)
  assert.equal(node.time?.reworkSec, 300)
  assert.equal(node.tokens.reworkTokensTotal, 10000)
  assert.equal(dash.summary.reworkTokens, 10000)
  assert.equal(dash.summary.reworkTokensPct, 10)
})

test('review, sync and unknown stay separate; rework unions overlap and dedupes tokens', () => {
  const makeRunTask = (id: string, title: string, status = 'completed') =>
    makeTask({ id, runId: 'r1', title, status })
  const tasks = [
    makeRunTask('t_dev', '#101@dev Build API'),
    makeRunTask('t_fix', '#101@fix Repair API'),
    makeRunTask('t_review', '#102@review Review API'),
    makeRunTask('t_sync', '#103@sync Sync main'),
    makeRunTask('t_unknown', 'Misc checks')
  ]
  const dDev = makeDisp({ dispatchId: 'd_dev', taskId: 't_dev', runId: 'r1', startTs: 0, endTs: 3000 })
  const dFix = makeDisp({ dispatchId: 'd_fix', taskId: 't_fix', runId: 'r1', startTs: 3000, endTs: 3300 })
  const dFixRetry = makeDisp({
    dispatchId: 'd_fix_retry',
    taskId: 't_fix',
    runId: 'r1',
    retryOfDispatchId: 'd_fix',
    startTs: 3200,
    endTs: 3600
  })
  const dReview = makeDisp({ dispatchId: 'd_review', taskId: 't_review', runId: 'r1', startTs: 3600, endTs: 3900 })
  const dSync = makeDisp({ dispatchId: 'd_sync', taskId: 't_sync', runId: 'r1', startTs: 3900, endTs: 4200 })
  const dUnknown = makeDisp({ dispatchId: 'd_unknown', taskId: 't_unknown', runId: 'r1', startTs: 4200, endTs: 4500 })
  const byTask = new Map<string, LocalDispatchRecord[]>([
    ['t_dev', [dDev]],
    ['t_fix', [dFix, dFixRetry]],
    ['t_review', [dReview]],
    ['t_sync', [dSync]],
    ['t_unknown', [dUnknown]]
  ])
  const allDs = [dDev, dFix, dFixRetry, dReview, dSync, dUnknown, dFix]
  const bundle: LocalRunsBundle = {
    available: true,
    note: 'ok',
    runs: new Map([['r1', { id: 'r1', objective: 'Run', coordinatorSessionId: null, createdAt: '2026-12-25 08:00:00', updatedAt: '2026-12-25 09:00:00' }]]),
    tasksByRun: new Map([['r1', tasks]]),
    dispatchesByRun: new Map([['r1', [dDev, dFix, dFixRetry, dReview, dSync, dUnknown]]]),
    dispatchesByTask: byTask,
    allDispatches: allDs,
    boundTerminalByDispatch: new Map()
  }
  const usage = (dispatchId: string, total: number) => ({
    dispatchId,
    sessionId: `s-${dispatchId}`,
    provider: 'codex',
    model: 'm1',
    provenance: 'exact_exclusive' as const,
    usage: { ...emptyTokenBucket(), total, turns: 1, primaryModel: 'm1' },
    durationSec: 300
  })
  const tokenResult: TokenCollectionResult = {
    byDispatch: new Map([
      ['d_dev', usage('d_dev', 90000)],
      ['d_fix', usage('d_fix', 10000)],
      ['d_fix_retry', usage('d_fix_retry', 2000)],
      ['d_review', usage('d_review', 5000)],
      ['d_sync', usage('d_sync', 4000)],
      ['d_unknown', usage('d_unknown', 3000)]
    ]),
    byCoordinatorSessionRun: new Map(),
    coveragePct: 100,
    cacheHits: 0,
    totalSessions: 1,
    collectedAt: '2026-12-25T10:00:00Z'
  }
  const host: HostSnapshot = { workspaces: [], agents: [], workspaceAvailable: true, agentAvailable: true, note: '' }
  const dash = projectRunDashboard({
    runId: 'r1',
    bundle,
    tokenResult,
    host,
    availableRuns: [],
    settings: DEFAULT_SETTINGS,
    freshness: makeFreshness()
  })
  const lane = dash.specs[0]
  assert.equal(lane.time?.reworkSec, 600)
  assert.equal(lane.time?.reviewSec, 300)
  assert.equal(lane.time?.syncSec, 300)
  assert.equal(lane.time?.unknownSec, 300)
  assert.equal(lane.time?.normalSec, 3000)
  assert.equal(lane.time?.activeSec, 4500)
  assert.equal(lane.time?.reworkPct, 13.3)
  assert.equal(dash.summary.reworkTokens, 12000)
  assert.equal(dash.summary.reviewTokens, 5000)
  assert.equal(dash.summary.syncTokens, 4000)
  assert.equal(dash.summary.unknownTokens, 3000)
  assert.equal(dash.summary.normalTokens, 90000)
  const fixNode = lane.nodes.find((n) => n.id === 't_fix')
  assert.equal(fixNode?.tokens.reworkTokensTotal, 12000)
  assert.equal(fixNode?.tokens.reworkStepsTotal, 2)
  const reviewNode = lane.nodes.find((n) => n.id === 't_review')
  assert.equal(reviewNode?.reworkCount, 0)
  assert.equal(reviewNode?.pendingCount, 0)
  assert.equal(reviewNode?.tokens.reviewTokensTotal, 5000)
  const unknownNode = lane.nodes.find((n) => n.id === 't_unknown')
  assert.equal(unknownNode?.tokens.unknownTokensTotal, 3000)
  assert.equal(unknownNode?.tokens.normalTokensTotal, 0)
})

test('computeFoldMeta folds completed baseline and pending queue on specs with >12 nodes', () => {
  const makeNode = (i: number, status: SubTaskNode['status']): SubTaskNode => ({
    id: `gh-${i}`,
    specKey: 'acme/alpha#100',
    issueNumber: i,
    title: `Task ${i}`,
    status,
    githubState: status === 'completed' ? 'CLOSED' : 'OPEN',
    localState: null,
    url: null,
    deps: [],
    crossDepsIn: [],
    crossDepsOut: [],
    prs: [],
    workspaceId: null,
    workspaceName: null,
    terminalId: null,
    branch: null,
    agentState: null,
    tokens: {
      currentRun: emptyTokenBucket(),
      historicalTotal: emptyTokenBucket(),
      provenance: 'unassigned',
      dispatchCountCurrent: 0,
      dispatchCountTotal: 0,
      reworkTokensTotal: 0,
      reworkStepsTotal: 0
    },
    currentStepCount: 0,
    historyStepCount: 0,
    flags: { prConflict: false, headDiff: false, highRework: false, waitingHuman: false, cycleWarning: false },
    reworkCount: 0,
    maxTurns: 0
  })

  const nodes: SubTaskNode[] = [
    makeNode(1, 'completed'),
    makeNode(2, 'completed'),
    makeNode(3, 'completed'),
    makeNode(4, 'in_progress'),
    makeNode(5, 'failed'),
    ...Array.from({ length: 10 }, (_, idx) => makeNode(6 + idx, 'pending'))
  ]
  const fold = computeFoldMeta(nodes, [{ from: 'gh-3', to: 'gh-5' }])
  assert.equal(fold.autoFold, true)
  // gh-3 feeds failed gh-5 so must NOT be folded away
  assert.deepEqual(fold.completedBaselineIds, ['gh-1', 'gh-2'])
  assert.equal(fold.pendingQueueIds.length, 10)
})

test('projectSpecDashboard deduplicates cross-Run tokens and isolates coordinator approx ledger', () => {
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
    syncedAt: '2026-12-25T10:00:00Z',
    parents: {
      '100': {
        number: 100,
        title: 'Spec Alpha',
        state: 'OPEN',
        url: 'https://github.com/acme/alpha/issues/100',
        updatedAt: '2026-12-25T10:00:00Z',
        subIssues: [
          {
            number: 101,
            title: 'Build API',
            state: 'OPEN',
            url: 'https://github.com/acme/alpha/issues/101',
            labels: [],
            blockedBy: [],
            linkedPrs: [
              {
                number: 50,
                title: 'feat: #101 api',
                state: 'OPEN',
                isDraft: true,
                mergeable: 'CONFLICTING',
                checkState: null,
                headRefOid: 'aaaa1111bbbb2222',
                headRefName: 'feat/101-api',
                baseRefName: 'main',
                url: 'https://github.com/acme/alpha/pull/50',
                closingIssueNumbers: [101]
              }
            ]
          }
        ]
      }
    },
    openPrs: []
  }

  const tCur = makeTask({ id: 't_cur', runId: 'run_cur', title: '#101@fix Repair API', status: 'dispatched' })
  const tHist = makeTask({ id: 't_hist', runId: 'run_hist', title: '#101@dev Initial API', status: 'completed' })
  const dCur = makeDisp({ dispatchId: 'd_cur', taskId: 't_cur', runId: 'run_cur', assigneeSessionId: 's_shared' })
  const dHist = makeDisp({ dispatchId: 'd_hist', taskId: 't_hist', runId: 'run_hist', assigneeSessionId: 's_shared' })

  const bundle: LocalRunsBundle = {
    available: true,
    note: 'ok',
    runs: new Map([
      ['run_cur', { id: 'run_cur', objective: 'Active', coordinatorSessionId: 's_coord', createdAt: '2026-12-25 00:00:00', updatedAt: '2026-12-25 01:00:00' }],
      ['run_hist', { id: 'run_hist', objective: 'Old', coordinatorSessionId: null, createdAt: '2026-12-20 00:00:00', updatedAt: '2026-12-21 00:00:00' }]
    ]),
    tasksByRun: new Map([
      ['run_cur', [tCur]],
      ['run_hist', [tHist]]
    ]),
    dispatchesByRun: new Map([
      ['run_cur', [dCur]],
      ['run_hist', [dHist]]
    ]),
    dispatchesByTask: new Map([
      ['t_cur', [dCur]],
      ['t_hist', [dHist]]
    ]),
    // Intentional duplicate dispatch row to verify deduplication
    allDispatches: [dCur, dCur, dHist],
    boundTerminalByDispatch: new Map()
  }

  const tokenResult: TokenCollectionResult = {
    byDispatch: new Map([
      ['d_cur', { dispatchId: 'd_cur', sessionId: 's_shared', provider: 'codex', model: 'm1', provenance: 'exact_window_split', usage: { input: 100, output: 50, cacheRead: 200, cacheWrite: 0, total: 350, nonCache: 150, turns: 2, cacheHitRate: 66.7, primaryModel: 'm1' }, durationSec: 60 }],
      ['d_hist', { dispatchId: 'd_hist', sessionId: 's_shared', provider: 'codex', model: 'm1', provenance: 'exact_window_split', usage: { input: 300, output: 100, cacheRead: 400, cacheWrite: 0, total: 800, nonCache: 400, turns: 4, cacheHitRate: 57.1, primaryModel: 'm1' }, durationSec: 120 }]
    ]),
    byCoordinatorSessionRun: new Map([
      ['run_cur:s_coord', { sessionId: 's_coord', provider: 'claude', model: 'c1', provenance: 'interval_approx', bucket: { input: 999, output: 1, cacheRead: 0, cacheWrite: 0, total: 1000, nonCache: 1000, turns: 3, cacheHitRate: 0, primaryModel: 'c1' } }]
    ]),
    coveragePct: 100,
    cacheHits: 0,
    totalSessions: 1,
    collectedAt: '2026-12-25T10:00:00Z'
  }

  const host: HostSnapshot = {
    workspaces: [{ id: 'w1', name: 'wt-101', kind: 'worktree', path: '/masked', branch: 'feat/101-api', state: 'active', terminalCount: 1 }],
    agents: [{ terminalId: 'term1', workspaceId: 'w1', title: 'dev', agent: 'codex', state: 'waiting', sessionId: 's_shared', taskTitle: 'Fix' }],
    workspaceAvailable: true,
    agentAvailable: true,
    note: 'ok'
  }

  const dash = projectSpecDashboard({
    botName: 'alpha-bot',
    repo: 'acme/alpha',
    specs,
    coordinationItems: [],
    ghGraph,
    bundle,
    tokenResult,
    host,
    localHeadShas: new Map([['feat/101-api', 'cccc3333dddd4444']]),
    availableRuns: [],
    settings: DEFAULT_SETTINGS,
    freshness: makeFreshness()
  })

  // Worker totals MUST NOT include duplicate dCur or coordinator 1000
  assert.equal(dash.summary.currentRunTokens, 350)
  assert.equal(dash.summary.historicalTotalTokens, 1150)
  assert.equal(dash.summary.coordinatorApproxTokens, 1000)

  const node = dash.specs[0].nodes[0]
  assert.equal(node.status, 'in_progress')
  assert.equal(node.flags.prConflict, true)
  assert.equal(node.flags.headDiff, true)
  assert.equal(node.flags.waitingHuman, true)
  assert.equal(node.tokens.currentRun.total, 350)
  assert.equal(node.tokens.historicalTotal.total, 1150)
  assert.equal(node.tokens.provenance, 'exact_window_split')

  // Verify incremental sync patch works and stays compact
  const next = structuredClone(dash)
  next.specs[0].nodes[0].status = 'ready'
  const patch = computeSyncPatch(dash, next, 2)
  assert.equal(patch.reloadRequired, undefined)
  assert.equal(patch.changedNodes?.length, 1)
  assert.equal(patch.changedNodes?.[0].status, 'ready')
})

test('task alerts carry the concrete requirement nodeId and nodes expose linked taskIds for narrow jump targets', () => {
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
      historicalRunIds: [],
      source: 'github_parent'
    }
  ]
  const ghGraph: GhRepoGraph = {
    repo: 'acme/alpha',
    syncedAt: '2026-12-25T10:00:00Z',
    parents: {
      '100': {
        number: 100,
        title: 'Spec Alpha',
        state: 'OPEN',
        url: 'https://github.com/acme/alpha/issues/100',
        updatedAt: '2026-12-25T10:00:00Z',
        subIssues: [
          {
            number: 101,
            title: 'Build API',
            state: 'OPEN',
            url: 'https://github.com/acme/alpha/issues/101',
            labels: [],
            blockedBy: [],
            linkedPrs: []
          }
        ]
      }
    },
    openPrs: []
  }
  const tFail = makeTask({ id: 't_fail', runId: 'run_cur', title: '#101@dev Build API', status: 'failed' })
  const bundle: LocalRunsBundle = {
    available: true,
    note: 'ok',
    runs: new Map([
      ['run_cur', { id: 'run_cur', objective: 'Active', coordinatorSessionId: null, createdAt: '2026-12-25 08:00:00', updatedAt: '2026-12-25 09:00:00' }]
    ]),
    tasksByRun: new Map([['run_cur', [tFail]]]),
    dispatchesByRun: new Map([['run_cur', []]]),
    dispatchesByTask: new Map([['t_fail', []]]),
    allDispatches: [],
    boundTerminalByDispatch: new Map()
  }
  const tokenResult: TokenCollectionResult = {
    byDispatch: new Map(),
    byCoordinatorSessionRun: new Map(),
    coveragePct: 100,
    cacheHits: 0,
    totalSessions: 0,
    collectedAt: '2026-12-25T10:00:00Z'
  }
  const host: HostSnapshot = { workspaces: [], agents: [], workspaceAvailable: true, agentAvailable: true, note: '' }
  const dash = projectSpecDashboard({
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
  const node = dash.specs[0].nodes.find((n) => n.id === 'gh-101')
  assert.ok(node)
  assert.deepEqual(node!.taskIds, ['t_fail'])
  const failed = dash.alerts.find((a) => a.kind === 'task_failed')
  assert.ok(failed)
  assert.equal(failed!.nodeId, 'gh-101')
  assert.equal(failed!.specKey, 'acme/alpha#100')
  assert.equal(failed!.taskId, 't_fail')
})

test('业务归属优先用工作区绑定，跨票引用、多目标和冲突均不重复记账', () => {
  const t = makeTask({ id: 't', runId: 'r', title: '涉及 #101', status: 'done' })
  const d = makeDisp({ dispatchId: 'd', taskId: 't', runId: 'r' })
  const match = () => matchTaskToSubIssues(t, [d], new Set([101, 102]), new Map([[7, [102]]]), 100)
  d.attribution = { item: 1, basis: 'origin', issue: 102, pr: null }
  assert.deepEqual(match(), [102])
  d.attribution.issue = null
  d.attribution.pr = 7
  assert.deepEqual(match(), [102])
  d.attribution.issue = 101
  assert.deepEqual(match(), [])
  d.attribution.pr = null
  d.attribution.issue = 407
  assert.deepEqual(match(), [])
  d.attribution.issue = null
  t.title = '核对 #101 和 #102'
  assert.deepEqual(match(), [])
  t.title = '407 · 退款'
  t.specHint = '参考 #101'
  d.worktreeName = 'fix-407-refund'
  assert.deepEqual(match(), [])
})

test('原生归属只沿可核对的同 Run 派发链继承，缺来源、循环、越界与冲突均待核实', () => {
  const ds = [
    { dispatchId: 'root', originRef: 'bot-item:a' },
    { dispatchId: 'follow', followUpOfDispatchId: 'root' },
    { dispatchId: 'retry', retryOfDispatchId: 'follow' },
    { dispatchId: 'bad', creatorDispatchId: 'root' },
    { dispatchId: 'cycle1', retryOfDispatchId: 'cycle2' },
    { dispatchId: 'cycle2', retryOfDispatchId: 'cycle1' },
    { dispatchId: 'lost', originRef: 'bot-item:missing' },
    { dispatchId: 'conflict', originRef: 'bot-item:a' },
    { dispatchId: 'unbound', runId: 'second' },
    { dispatchId: 'across', runId: 'second', followUpOfDispatchId: 'root' }
  ].map(o => makeDisp({ runId: 'first', taskId: o.dispatchId, ...o }))
  const runs = ['first', 'second']
  const raw: LocalRunsBundle = {
    available: true, note: '', runs: new Map(runs.map(id => [id, {
      id, objective: '', coordinatorSessionId: null, createdAt: null, updatedAt: null
    }])), allDispatches: ds, boundTerminalByDispatch: new Map(),
    dispatchesByRun: new Map(runs.map(r => [r, ds.filter(d => d.runId === r)])),
    dispatchesByTask: new Map(ds.map(d => [d.taskId, [d]])),
    tasksByRun: new Map(runs.map(r => [r, ds.filter(d => d.runId === r).map(d =>
      makeTask({ id: d.taskId, runId: r, title: '#101', status: 'done' }))]))
  }
  const spec = { specKey: 'a', itemNumber: 1, currentRunId: 'first', historicalRunIds: ['second'] } as DiscoveredSpec
  const out = attributeItems(raw, [{ uid: 'a', number: 1 },
    { uid: 'b', number: 2, links: [{ kind: 'dispatch', ref: 'conflict' }] }], [spec], [])
  assert.deepEqual(out.allDispatches.map(d => d.dispatchId), ['root', 'follow', 'retry'])
  assert.deepEqual(out.bySpec?.get('a')?.coverage, { origin: 1, inherited: 2, link: 0, pending: 7, other: 0, run: 0 })
})
