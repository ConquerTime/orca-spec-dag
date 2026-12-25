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

test('classifyStep handles structural rework, configurable regex, and invalid regex fallback', () => {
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

  const both = classifyStep({
    title: '#10@fix2 Repair review comments',
    status: 'failed',
    dispatches: [makeDisp({ dispatchId: 'd3', taskId: 't2', runId: 'r1' })],
    turns: 90,
    reworkRegex: re,
    highTurnsThreshold: 80
  })
  assert.equal(both.isRework, true)
  assert.equal(both.reworkReason, 'both')
  assert.equal(both.category, 'rework_fix')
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
