import type { DiscoveredSpec } from '../src/discovery.ts'
import type { HostSnapshot, LocalDispatchRecord, LocalRunsBundle, LocalTaskRecord } from '../src/localOrchestration.ts'
import { projectSpecDashboard } from '../src/projection.ts'
import { DEFAULT_SETTINGS, type SyncFreshness } from '../src/protocol.ts'
import { sumTokenEvents, type TokenCollectionResult, type TokenEvent } from '../src/tokenTailer.ts'

export const at = (h: number, m: number) => Date.UTC(2026, 11, 25, h, m) / 1000
export const iso = (s: number) => new Date(s * 1000).toISOString()

export function makeTask(partial: Partial<LocalTaskRecord> & { id: string; runId: string; title: string; status: string }): LocalTaskRecord {
  return {
    parentId: null,
    deps: [],
    specHint: '',
    resultPrNumbers: [],
    createdAt: null,
    completedAt: null,
    ...partial
  }
}

export function makeDisp(
  partial: Partial<LocalDispatchRecord> & { dispatchId: string; taskId: string; runId: string; startTs: number; endTs: number }
): LocalDispatchRecord {
  return {
    assigneeSessionId: `sid-${partial.dispatchId}`,
    creatorSessionId: null,
    status: 'completed',
    dispatchedAt: iso(partial.startTs),
    completedAt: iso(partial.endTs),
    retryOfDispatchId: null,
    followUpOfDispatchId: null,
    worktreeId: null,
    worktreeName: null,
    terminalHandle: null,
    dockModel: 'claude-m',
    lastFailure: '',
    ...partial
  }
}

export function event(key: string, t: number, input: number, model = 'claude-m'): TokenEvent {
  return { key, t, model, input, output: 0, cacheRead: 0, cacheWrite: 0 }
}

export function sampleFixture() {
  const nowSec = at(11, 0)
  const spec: DiscoveredSpec = {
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
    timeEvidence: {
      proposedAt: iso(at(9, 0)),
      processingStartedAt: iso(at(9, 5)),
      acceptedAt: iso(at(10, 30))
    }
  }
  const runR1 = { id: 'run_r1', objective: 'Alpha R1 delivery', coordinatorSessionId: 'sess-coord', createdAt: iso(at(9, 10)), updatedAt: iso(at(9, 50)) }
  const runR2 = { id: 'run_r2', objective: 'Alpha R2 review', coordinatorSessionId: 'sess-coord', createdAt: iso(at(9, 45)), updatedAt: iso(at(10, 15)) }
  const tasks: LocalTaskRecord[] = [
    makeTask({ id: 'task_a', runId: 'run_r1', title: 'A 后端', status: 'completed', deps: [], createdAt: iso(at(9, 12)), completedAt: iso(at(9, 45)) }),
    makeTask({ id: 'task_b', runId: 'run_r1', title: 'B 前端', status: 'completed', deps: [], createdAt: iso(at(9, 12)), completedAt: iso(at(9, 35)) }),
    makeTask({ id: 'task_c', runId: 'run_r2', title: 'C 审查', status: 'completed', deps: ['task_a', 'task_b'], createdAt: iso(at(9, 44)), completedAt: iso(at(10, 0)) }),
    makeTask({ id: 'task_d', runId: 'run_r2', title: 'D 权限修复', status: 'completed', deps: ['task_c'], createdAt: iso(at(9, 58)), completedAt: iso(at(10, 10)) })
  ]
  const dispatches: LocalDispatchRecord[] = [
    makeDisp({ dispatchId: 'ctx_a', taskId: 'task_a', runId: 'run_r1', startTs: at(9, 15), endTs: at(9, 45) }),
    makeDisp({ dispatchId: 'ctx_b', taskId: 'task_b', runId: 'run_r1', startTs: at(9, 15), endTs: at(9, 35) }),
    makeDisp({ dispatchId: 'ctx_c', taskId: 'task_c', runId: 'run_r2', startTs: at(9, 45), endTs: at(10, 0) }),
    makeDisp({ dispatchId: 'ctx_d', taskId: 'task_d', runId: 'run_r2', startTs: at(10, 0), endTs: at(10, 10) })
  ]
  const tasksByRun = new Map<string, LocalTaskRecord[]>([
    ['run_r1', tasks.filter((t) => t.runId === 'run_r1')],
    ['run_r2', tasks.filter((t) => t.runId === 'run_r2')]
  ])
  const dispatchesByRun = new Map<string, LocalDispatchRecord[]>([
    ['run_r1', dispatches.filter((d) => d.runId === 'run_r1')],
    ['run_r2', dispatches.filter((d) => d.runId === 'run_r2')]
  ])
  const dispatchesByTask = new Map<string, LocalDispatchRecord[]>()
  for (const d of dispatches) dispatchesByTask.set(d.taskId, [d])
  const bundle: LocalRunsBundle = {
    available: true,
    note: 'ok',
    runs: new Map([
      ['run_r1', runR1],
      ['run_r2', runR2]
    ]),
    tasksByRun,
    dispatchesByRun,
    dispatchesByTask,
    allDispatches: dispatches,
    boundTerminalByDispatch: new Map()
  }
  const byDispatch = new Map<string, TokenCollectionResult['byDispatch'] extends Map<string, infer V> ? V : never>()
  const workerDefs: Array<[string, string, string, number, number]> = [
    ['ctx_a', 'task_a', 'run_r1', 90000, at(9, 20)],
    ['ctx_b', 'task_b', 'run_r1', 50000, at(9, 20)],
    ['ctx_c', 'task_c', 'run_r2', 20000, at(9, 50)],
    ['ctx_d', 'task_d', 'run_r2', 10000, at(10, 5)]
  ]
  for (const [dispatchId, taskId, runId, input, t] of workerDefs) {
    const events = [event(`ev-${dispatchId}`, t, input)]
    byDispatch.set(dispatchId, {
      dispatchId,
      sessionId: `sid-${dispatchId}`,
      provider: 'claude',
      model: 'claude-m',
      provenance: 'exact_exclusive',
      usage: sumTokenEvents(events),
      events,
      detail: 'events',
      durationSec: 0
    })
  }
  const coordR1Events = [event('coord-1', at(9, 20), 12000)]
  const coordR2Events = [event('coord-2', at(9, 55), 10000), event('coord-3', at(10, 5), 8000)]
  const tokenResult: TokenCollectionResult = {
    byDispatch,
    byCoordinatorSessionRun: new Map([
      ['run_r1:sess-coord', {
        sessionId: 'sess-coord',
        provider: 'claude',
        model: 'claude-m',
        provenance: 'interval_approx',
        bucket: sumTokenEvents(coordR1Events),
        runId: 'run_r1',
        startTs: at(9, 10),
        endTs: at(9, 45),
        extendedToAsOf: false,
        events: coordR1Events
      }],
      ['run_r2:sess-coord', {
        sessionId: 'sess-coord',
        provider: 'claude',
        model: 'claude-m',
        provenance: 'interval_approx',
        bucket: sumTokenEvents(coordR2Events),
        runId: 'run_r2',
        startTs: at(9, 45),
        endTs: at(10, 10),
        extendedToAsOf: false,
        events: coordR2Events
      }]
    ]),
    pending: [],
    coordinatorWindows: [
      { runId: 'run_r1', sessionId: 'sess-coord', startTs: at(9, 10), endTs: at(9, 45), extendedToAsOf: false, gapReason: null },
      { runId: 'run_r2', sessionId: 'sess-coord', startTs: at(9, 45), endTs: at(10, 10), extendedToAsOf: false, gapReason: null }
    ],
    coordinatorPending: [],
    coordinatorWindowGaps: [],
    coveragePct: 100,
    cacheHits: 0,
    totalSessions: 5,
    collectedAt: iso(nowSec)
  }
  const freshness: SyncFreshness = {
    localAt: iso(nowSec),
    localAvailable: true,
    localNote: 'ok',
    tokensAt: iso(nowSec),
    tokenCoveragePct: 100,
    tokenCacheHits: 0,
    tokenTotalSessions: 5,
    githubStatus: 'none',
    githubSyncedAt: null,
    githubNote: 'none',
    watching: false,
    rev: 1
  }
  const host: HostSnapshot = { workspaces: [], agents: [], workspaceAvailable: true, agentAvailable: true, note: '' }
  const dashboard = projectSpecDashboard({
    botName: 'alpha-bot',
    repo: 'acme/alpha',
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
  return { nowSec, dashboard, bundle, tokenResult }
}
