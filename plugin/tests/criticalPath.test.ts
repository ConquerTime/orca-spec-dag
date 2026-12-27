import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import type { DiscoveredSpec } from '../src/discovery.ts'
import type { HostSnapshot, LocalDispatchRecord, LocalRunsBundle, LocalTaskRecord } from '../src/localOrchestration.ts'
import { computeCriticalPath, type CriticalPathInputNode } from '../src/criticalPath.ts'
import { projectSpecDashboard } from '../src/projection.ts'
import { DEFAULT_SETTINGS, type SyncFreshness } from '../src/protocol.ts'
import type { TokenCollectionResult } from '../src/tokenTailer.ts'

// Spec #3 sample: 09:15–09:45 A, 09:15–09:35 B, C waits A+B 09:45–10:00, D waits C 10:00–10:10.
// Durations and envelopes are derived from dispatched intervals, not from hard-coded clock values.
const A: CriticalPathInputNode = {
  id: 'A',
  label: 'A',
  title: 'A 后端',
  deps: [],
  durationSec: 1800,
  startSec: 0,
  endSec: 1800
}
const B: CriticalPathInputNode = {
  id: 'B',
  label: 'B',
  title: 'B 前端',
  deps: [],
  durationSec: 1200,
  startSec: 0,
  endSec: 1200
}
const C: CriticalPathInputNode = {
  id: 'C',
  label: 'C',
  title: 'C 审查',
  deps: ['A', 'B'],
  durationSec: 900,
  startSec: 1800,
  endSec: 2700
}
const D: CriticalPathInputNode = {
  id: 'D',
  label: 'D',
  title: 'D 修复',
  deps: ['C'],
  durationSec: 600,
  startSec: 2700,
  endSec: 3300
}

test('critical path identifies A → C → D as 55m and B slack 10m on the Spec #3 sample', () => {
  const result = computeCriticalPath({ nodes: [A, B, C, D] })

  assert.equal(result.status, 'complete')
  assert.equal(result.pathLengthSec, 3300)
  assert.equal(result.measuredElapsedSec, 3300)
  assert.equal(result.unexplainedGapSec, 0)
  assert.deepEqual(result.criticalNodeIds, ['A', 'C', 'D'])
  assert.deepEqual(result.criticalPaths, [['A', 'C', 'D']])
  assert.equal(result.slackByNode.A, 0)
  assert.equal(result.slackByNode.B, 600)
  assert.equal(result.slackByNode.C, 0)
  assert.equal(result.slackByNode.D, 0)
  assert.equal(result.nodes.find((n) => n.nodeId === 'B')?.critical, false)
  assert.equal(result.nodes.find((n) => n.nodeId === 'B')?.impactSec, 0)
  // Zeroing C saves 15m; zeroing A or D saves only 10m; zeroing B saves nothing.
  assert.equal(result.nodes.find((n) => n.nodeId === 'C')?.impactSec, 900)
  assert.equal(result.nodes.find((n) => n.nodeId === 'A')?.impactSec, 600)
  assert.equal(result.nodes.find((n) => n.nodeId === 'D')?.impactSec, 600)
  // Ranking puts critical tasks first, ordered by path impact then own duration.
  assert.deepEqual(
    result.nodes.map((n) => n.nodeId),
    ['C', 'A', 'D', 'B']
  )
  assert.deepEqual(result.parallelCandidates, [])
  assert.deepEqual(result.gaps, [])
})

test('shortening A by 15m only shortens the recomputed path by 10m because B becomes critical', () => {
  const shortenedA: CriticalPathInputNode = {
    ...A,
    durationSec: 900,
    endSec: 900
  }
  const result = computeCriticalPath({
    nodes: [
      shortenedA,
      B,
      { ...C, startSec: 1200, endSec: 2100 },
      { ...D, startSec: 2100, endSec: 2700 }
    ]
  })

  assert.equal(result.status, 'complete')
  assert.equal(result.pathLengthSec, 2700)
  assert.equal(3300 - (result.pathLengthSec ?? 0), 600)
  assert.equal(result.slackByNode.A, 300)
  assert.equal(result.slackByNode.B, 0)
  assert.deepEqual(result.criticalNodeIds, ['B', 'C', 'D'])
  assert.deepEqual(result.criticalPaths, [['B', 'C', 'D']])
})

test('equal-length branches are both reported as critical paths with zero slack', () => {
  const result = computeCriticalPath({
    nodes: [
      { ...A },
      { ...B, durationSec: 1800, endSec: 1800 },
      { ...C },
      { ...D }
    ]
  })

  assert.equal(result.pathLengthSec, 3300)
  assert.deepEqual(result.criticalNodeIds, ['A', 'B', 'C', 'D'])
  assert.deepEqual(result.criticalPaths, [
    ['A', 'C', 'D'],
    ['B', 'C', 'D']
  ])
  assert.equal(result.slackByNode.A, 0)
  assert.equal(result.slackByNode.B, 0)
})

test('serial work without a dependency edge is only a parallel candidate and an unexplained gap', () => {
  const result = computeCriticalPath({
    nodes: [
      { id: 'X', label: 'X', title: 'X', durationSec: 600, startSec: 0, endSec: 600 },
      { id: 'Y', label: 'Y', title: 'Y', durationSec: 600, startSec: 900, endSec: 1500 }
    ]
  })

  assert.equal(result.status, 'complete')
  assert.equal(result.pathLengthSec, 600)
  assert.equal(result.measuredElapsedSec, 1500)
  assert.equal(result.unexplainedGapSec, 900)
  assert.deepEqual(result.criticalNodeIds, ['X', 'Y'])
  assert.equal(result.parallelCandidates.length, 1)
  assert.equal(result.parallelCandidates[0].beforeNodeId, 'X')
  assert.equal(result.parallelCandidates[0].afterNodeId, 'Y')
  assert.equal(result.parallelCandidates[0].gapSec, 300)
  assert.match(result.parallelCandidates[0].reason, /无.*依赖/)

  const dependent = computeCriticalPath({
    nodes: [
      { id: 'X', label: 'X', title: 'X', durationSec: 600, startSec: 0, endSec: 600 },
      { id: 'Y', label: 'Y', title: 'Y', deps: ['X'], durationSec: 600, startSec: 1200, endSec: 1800 }
    ]
  })
  assert.equal(dependent.pathLengthSec, 1200)
  assert.equal(dependent.measuredElapsedSec, 1800)
  assert.equal(dependent.unexplainedGapSec, 600)
  assert.deepEqual(dependent.parallelCandidates, [])
})

test('missing predecessor, cycle and time conflict degrade to the explainable local chain', () => {
  const missing = computeCriticalPath({
    nodes: [
      { ...A },
      { id: 'C', label: 'C', title: 'C', deps: ['A', 'MISSING'], durationSec: 900, startSec: 4500, endSec: 5400 },
      { id: 'D', label: 'D', title: 'D', deps: ['C'], durationSec: 600, startSec: 5400, endSec: 6000 }
    ]
  })
  assert.equal(missing.status, 'partial')
  assert.equal(missing.pathLengthSec, 1800)
  assert.deepEqual(missing.criticalNodeIds, ['A'])
  assert.deepEqual(missing.excludedNodeIds, ['C', 'D'])
  assert.equal(missing.slackByNode.C, null)
  assert.ok(missing.gaps.some((g) => g.kind === 'missing_dependency' && g.nodeIds.includes('C')))

  const cyclic = computeCriticalPath({
    nodes: [
      { ...A },
      { id: 'B', label: 'B', title: 'B', deps: ['C'], durationSec: 600, startSec: 1800, endSec: 2400 },
      { id: 'C', label: 'C', title: 'C', deps: ['B'], durationSec: 600, startSec: 2400, endSec: 3000 },
      { id: 'D', label: 'D', title: 'D', deps: ['C'], durationSec: 600, startSec: 3000, endSec: 3600 }
    ]
  })
  assert.equal(cyclic.status, 'partial')
  assert.equal(cyclic.pathLengthSec, 1800)
  assert.deepEqual(cyclic.criticalNodeIds, ['A'])
  assert.deepEqual(cyclic.excludedNodeIds, ['B', 'C', 'D'])
  assert.ok(cyclic.gaps.some((g) => g.kind === 'cycle' && g.nodeIds.includes('B') && g.nodeIds.includes('C')))

  const conflict = computeCriticalPath({
    nodes: [
      { ...A },
      { id: 'C', label: 'C', title: 'C', deps: ['A'], durationSec: 900, startSec: 900, endSec: 1800 },
      { id: 'D', label: 'D', title: 'D', deps: ['C'], durationSec: 600, startSec: 1800, endSec: 2400 }
    ]
  })
  assert.equal(conflict.status, 'partial')
  assert.equal(conflict.pathLengthSec, 1800)
  assert.deepEqual(conflict.criticalNodeIds, ['A'])
  assert.deepEqual(conflict.excludedNodeIds, ['C', 'D'])
  assert.ok(conflict.gaps.some((g) => g.kind === 'time_conflict' && g.nodeIds.includes('A') && g.nodeIds.includes('C')))

  const anomalous = computeCriticalPath({
    nodes: [
      { ...A },
      { id: 'X', label: 'X', title: 'X', durationSec: 0, startSec: 500, endSec: 500, anomalous: true }
    ]
  })
  assert.equal(anomalous.status, 'partial')
  assert.deepEqual(anomalous.excludedNodeIds, ['X'])
  assert.ok(anomalous.gaps.some((g) => g.kind === 'anomalous_time' && g.nodeIds.includes('X')))
  assert.equal(anomalous.slackByNode.X, null)
})

test('ongoing work is marked provisional and known external dependencies stay a local-chain gap', () => {
  const ongoing = computeCriticalPath({
    nodes: [
      { ...A, durationSec: 900, startSec: 0, endSec: 900, ongoing: true },
      { id: 'C', label: 'C', title: 'C', deps: ['A'], durationSec: 600, startSec: 900, endSec: 1500 }
    ]
  })
  assert.equal(ongoing.provisional, true)
  assert.equal(ongoing.status, 'complete')
  assert.equal(ongoing.pathLengthSec, 1500)
  assert.deepEqual(ongoing.criticalNodeIds, ['A', 'C'])

  const external = computeCriticalPath({
    nodes: [
      { ...A },
      { id: 'C', label: 'C', title: 'C', deps: ['A'], externalDeps: ['#999'], durationSec: 900, startSec: 1800, endSec: 2700 }
    ]
  })
  assert.equal(external.status, 'partial')
  assert.equal(external.pathLengthSec, 2700)
  assert.deepEqual(external.criticalNodeIds, ['A', 'C'])
  assert.ok(
    external.gaps.some((g) => g.kind === 'external_dependency' && g.nodeIds.includes('C'))
  )
})

function localTask(id: string, title: string, deps: string[] = []): LocalTaskRecord {
  return {
    id,
    runId: 'run_local',
    parentId: null,
    title,
    status: 'completed',
    deps,
    specHint: '',
    resultPrNumbers: [],
    createdAt: new Date(0).toISOString(),
    completedAt: new Date(0).toISOString()
  }
}

function localDispatch(id: string, taskId: string, startSec: number, endSec: number): LocalDispatchRecord {
  return {
    dispatchId: id,
    taskId,
    runId: 'run_local',
    assigneeSessionId: `s-${id}`,
    creatorSessionId: null,
    status: 'completed',
    dispatchedAt: new Date(startSec * 1000).toISOString(),
    completedAt: new Date(endSec * 1000).toISOString(),
    startTs: startSec,
    endTs: endSec,
    retryOfDispatchId: null,
    followUpOfDispatchId: null,
    worktreeId: null,
    worktreeName: null,
    terminalHandle: null,
    dockModel: null,
    lastFailure: ''
  }
}

function projectLocalSpec(tasks: LocalTaskRecord[], dispatches: LocalDispatchRecord[], nowSec = 10000) {
  const spec: DiscoveredSpec = {
    specKey: 'acme/local#1',
    parentIssueNumber: null,
    repo: 'acme/local',
    itemNumber: 1,
    itemTitle: 'Local Spec',
    itemStatus: 'in_progress',
    itemWaitText: null,
    itemQuestion: null,
    itemUpdatedAt: null,
    ownerName: 'local-bot',
    chatId: null,
    currentRunId: 'run_local',
    historicalRunIds: [],
    source: 'local_run'
  }
  const byTask = new Map<string, LocalDispatchRecord[]>()
  for (const d of dispatches) {
    const arr = byTask.get(d.taskId) ?? []
    arr.push(d)
    byTask.set(d.taskId, arr)
  }
  const bundle: LocalRunsBundle = {
    available: true,
    note: 'ok',
    runs: new Map([
      [
        'run_local',
        {
          id: 'run_local',
          objective: 'Local Spec',
          coordinatorSessionId: null,
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString()
        }
      ]
    ]),
    tasksByRun: new Map([['run_local', tasks]]),
    dispatchesByRun: new Map([['run_local', dispatches]]),
    dispatchesByTask: byTask,
    allDispatches: dispatches,
    boundTerminalByDispatch: new Map()
  }
  const tokenResult: TokenCollectionResult = {
    byDispatch: new Map(),
    byCoordinatorSessionRun: new Map(),
    coveragePct: 100,
    cacheHits: 0,
    totalSessions: 0,
    collectedAt: new Date(nowSec * 1000).toISOString()
  }
  const host: HostSnapshot = { workspaces: [], agents: [], workspaceAvailable: true, agentAvailable: true, note: '' }
  const freshness: SyncFreshness = {
    localAt: new Date(nowSec * 1000).toISOString(),
    localAvailable: true,
    localNote: 'ok',
    tokensAt: new Date(nowSec * 1000).toISOString(),
    tokenCoveragePct: 100,
    tokenCacheHits: 0,
    tokenTotalSessions: 0,
    githubStatus: 'none',
    githubSyncedAt: null,
    githubNote: 'none',
    watching: false,
    rev: 1
  }
  return projectSpecDashboard({
    botName: 'local-bot',
    repo: 'acme/local',
    specs: [spec],
    coordinationItems: [],
    ghGraph: null,
    bundle,
    tokenResult,
    host,
    localHeadShas: new Map(),
    availableRuns: [],
    settings: DEFAULT_SETTINGS,
    freshness,
    nowSec
  })
}

test('projectSpecDashboard keeps full critical path while foldMeta folds nodes, and degrades on missing edges', () => {
  const tasks = [
    localTask('tA', 'A 后端'),
    localTask('tB', 'B 前端'),
    localTask('tC', 'C 审查', ['tA', 'tB']),
    localTask('tD', 'D 修复', ['tC']),
    localTask('tBroken', '缺失前置任务', ['ghost-task'])
  ]
  const dispatches = [
    localDispatch('dA', 'tA', 0, 1800),
    localDispatch('dB', 'tB', 0, 1200),
    localDispatch('dC', 'tC', 1800, 2700),
    localDispatch('dD', 'tD', 2700, 3300),
    localDispatch('dBroken', 'tBroken', 3300, 3600)
  ]
  // Push the spec past the >12 auto-fold threshold with extra completed baseline tasks.
  for (let i = 0; i < 9; i++) {
    const id = `tExtra${i}`
    tasks.push(localTask(id, `额外基线 ${i}`))
    dispatches.push(localDispatch(`dExtra${i}`, id, 1200 + i * 200, 1400 + i * 200))
  }
  const dash = projectLocalSpec(tasks, dispatches)
  const lane = dash.specs[0]
  assert.equal(lane.foldMeta.autoFold, true)
  assert.ok(lane.foldMeta.completedBaselineIds.includes('tA'))
  assert.ok(lane.foldMeta.completedBaselineIds.includes('tC'))

  const cp = lane.criticalPath
  assert.ok(cp)
  assert.equal(cp.status, 'partial')
  assert.equal(cp.pathLengthSec, 3300)
  assert.equal(cp.measuredElapsedSec, 3600)
  assert.equal(cp.unexplainedGapSec, 300)
  assert.deepEqual(cp.criticalPaths, [['tA', 'tC', 'tD']])
  assert.equal(cp.slackByNode.tB, 600)
  assert.equal(cp.slackByNode.tBroken, null)
  assert.ok(cp.excludedNodeIds.includes('tBroken'))
  assert.ok(cp.gaps.some((g) => g.kind === 'missing_dependency' && g.nodeIds.includes('tBroken')))
  // Serial independent tasks without dependency edges are only parallel candidates.
  const candidate = cp.parallelCandidates.find(
    (c) => c.beforeNodeId === 'tB' && c.afterNodeId === 'tExtra0'
  )
  assert.ok(candidate)
  assert.equal(candidate?.gapSec, 0)
})

test('projectSpecDashboard exposes cycle and time-conflict gaps with only explainable chains', () => {
  const cyclic = projectLocalSpec(
    [
      localTask('tP', 'P', ['tQ']),
      localTask('tQ', 'Q', ['tP']),
      localTask('tR', 'R', ['tP']),
      localTask('tS', 'S')
    ],
    [
      localDispatch('dP', 'tP', 0, 600),
      localDispatch('dQ', 'tQ', 600, 1200),
      localDispatch('dR', 'tR', 1200, 1800),
      localDispatch('dS', 'tS', 0, 600)
    ]
  )
  const cyc = cyclic.specs[0].criticalPath
  assert.ok(cyc)
  assert.equal(cyc.status, 'partial')
  assert.equal(cyc.pathLengthSec, 600)
  assert.deepEqual(cyc.criticalPaths, [['tS']])
  assert.deepEqual(cyc.excludedNodeIds, ['tP', 'tQ', 'tR'])
  assert.ok(cyc.gaps.some((g) => g.kind === 'cycle' && g.nodeIds.includes('tP') && g.nodeIds.includes('tQ')))

  const conflict = projectLocalSpec(
    [localTask('tU', 'U'), localTask('tV', 'V', ['tU']), localTask('tW', 'W', ['tV'])],
    [
      localDispatch('dU', 'tU', 0, 1800),
      localDispatch('dV', 'tV', 1200, 2400),
      localDispatch('dW', 'tW', 2400, 3000)
    ]
  )
  const conf = conflict.specs[0].criticalPath
  assert.ok(conf)
  assert.equal(conf.status, 'partial')
  assert.equal(conf.pathLengthSec, 1800)
  assert.deepEqual(conf.criticalPaths, [['tU']])
  assert.deepEqual(conf.excludedNodeIds, ['tV', 'tW'])
  assert.ok(conf.gaps.some((g) => g.kind === 'time_conflict' && g.nodeIds.includes('tU') && g.nodeIds.includes('tV')))

  const reversed = projectLocalSpec(
    [localTask('tOk', '正常'), localTask('tBad', '逆序')],
    [localDispatch('dOk', 'tOk', 0, 600), localDispatch('dBad', 'tBad', 1000, 500)]
  )
  const rev = reversed.specs[0].criticalPath
  assert.ok(rev)
  assert.equal(rev.status, 'partial')
  assert.deepEqual(rev.excludedNodeIds, ['tBad'])
  assert.ok(rev.gaps.some((g) => g.kind === 'anomalous_time' && g.nodeIds.includes('tBad')))
  assert.equal(rev.slackByNode.tBad, null)
})
