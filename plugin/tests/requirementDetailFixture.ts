import type { DiscoveredSpec } from '../src/discovery.ts'
import type { GhParentIssueGraph, GhRepoGraph, GhSubIssueNode } from '../src/githubSync.ts'
import type { HostSnapshot, LocalDispatchRecord, LocalRunsBundle, LocalTaskRecord } from '../src/localOrchestration.ts'
import { projectSpecDashboard } from '../src/projection.ts'
import { DEFAULT_SETTINGS, type SyncFreshness } from '../src/protocol.ts'
import { sumTokenEvents, type TokenCollectionResult, type TokenEvent } from '../src/tokenTailer.ts'

export const qAt = (h: number, m: number) => Date.UTC(2026, 11, 25, h, m) / 1000
export const qIso = (s: number) => new Date(s * 1000).toISOString()

export function qTask(partial: Partial<LocalTaskRecord> & { id: string; runId: string; title: string; status: string }): LocalTaskRecord {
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

export function qDisp(
  partial: Partial<LocalDispatchRecord> & { dispatchId: string; taskId: string; runId: string; startTs: number; endTs: number | null }
): LocalDispatchRecord {
  return {
    assigneeSessionId: `sid-${partial.dispatchId}`,
    creatorSessionId: null,
    status: 'completed',
    dispatchedAt: qIso(partial.startTs),
    completedAt: partial.endTs !== null ? qIso(partial.endTs) : null,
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

export function qEvent(key: string, t: number, input: number, model = 'claude-m'): TokenEvent {
  return { key, t, model, input, output: 0, cacheRead: 0, cacheWrite: 0 }
}

function subIssue(number: number, title: string, state: 'OPEN' | 'CLOSED'): GhSubIssueNode {
  return {
    number,
    title,
    state,
    url: `https://github.com/acme/alpha/issues/${number}`,
    labels: [],
    blockedBy: [],
    linkedPrs: []
  }
}

/**
 * Requirement #100 with five sub-issue delivery units:
 *  - #101: 首轮验收直接通过（含 1 次审查、1 次测试）
 *  - #102: 首轮验收通过，但验收前已有确认修复
 *  - #103: 首轮验收失败；GitHub 最终关闭不能改写首次结果
 *  - #104: 尚未验收（进行中）
 *  - #105: 已完成但缺少验收记录（历史缺失）
 */
export type QualityFixtureOptions = {
  closeD?: boolean
  itemStatus?: string | null
  itemWaitText?: string | null
  itemQuestion?: string | null
  dueAt?: string | null
}

export function qualityFixture(options?: QualityFixtureOptions) {
  const nowSec = qAt(11, 0)
  const opts = options ?? {}
  const spec: DiscoveredSpec = {
    specKey: 'acme/alpha#100',
    parentIssueNumber: 100,
    repo: 'acme/alpha',
    itemNumber: 10,
    itemTitle: 'Spec Alpha',
    itemStatus: opts.itemStatus === undefined ? 'in_progress' : opts.itemStatus,
    itemWaitText: opts.itemWaitText ?? null,
    itemQuestion: opts.itemQuestion ?? null,
    itemDueAt: opts.dueAt ?? null,
    itemUpdatedAt: null,
    ownerName: 'alpha-bot',
    chatId: 'sess-coord',
    currentRunId: 'run_r1',
    historicalRunIds: [],
    source: 'github_parent',
    timeEvidence: {
      proposedAt: qIso(qAt(9, 0)),
      processingStartedAt: qIso(qAt(9, 2)),
      acceptedAt: qIso(qAt(10, 30))
    }
  }
  const run = {
    id: 'run_r1',
    objective: 'Alpha delivery',
    coordinatorSessionId: 'sess-coord',
    createdAt: qIso(qAt(9, 5)),
    updatedAt: qIso(qAt(10, 10))
  }
  const tasks: LocalTaskRecord[] = [
    qTask({ id: 'a_dev', runId: 'run_r1', title: '#101@dev 后端实现', status: 'completed', createdAt: qIso(qAt(9, 5)), completedAt: qIso(qAt(9, 20)) }),
    qTask({ id: 'a_review', runId: 'run_r1', title: '#101@review 审查', status: 'completed', deps: ['a_dev'], createdAt: qIso(qAt(9, 20)), completedAt: qIso(qAt(9, 26)) }),
    qTask({ id: 'a_test', runId: 'run_r1', title: '#101@test 单元测试', status: 'completed', deps: ['a_review'], createdAt: qIso(qAt(9, 26)), completedAt: qIso(qAt(9, 30)) }),
    qTask({ id: 'a_acc', runId: 'run_r1', title: '#101@accept 验收', status: 'completed', deps: ['a_test'], createdAt: qIso(qAt(9, 30)), completedAt: qIso(qAt(9, 40)) }),

    qTask({ id: 'b_dev', runId: 'run_r1', title: '#102@dev 权限实现', status: 'completed', createdAt: qIso(qAt(9, 5)), completedAt: qIso(qAt(9, 20)) }),
    qTask({ id: 'b_fix', runId: 'run_r1', title: '#102 权限修复', status: 'completed', deps: ['b_dev'], createdAt: qIso(qAt(9, 20)), completedAt: qIso(qAt(9, 28)) }),
    qTask({ id: 'b_acc', runId: 'run_r1', title: '#102@accept 验收', status: 'completed', deps: ['b_fix'], createdAt: qIso(qAt(9, 28)), completedAt: qIso(qAt(9, 38)) }),

    qTask({ id: 'c_dev', runId: 'run_r1', title: '#103@dev 前端实现', status: 'completed', createdAt: qIso(qAt(9, 5)), completedAt: qIso(qAt(9, 25)) }),
    qTask({ id: 'c_acc', runId: 'run_r1', title: '#103@accept 验收', status: 'failed', deps: ['c_dev'], createdAt: qIso(qAt(9, 25)), completedAt: qIso(qAt(9, 30)) }),

    qTask({ id: 'd_dev', runId: 'run_r1', title: '#104@dev 样式调整', status: 'in_progress', createdAt: qIso(qAt(9, 5)), completedAt: null }),
    qTask({ id: 'e_dev', runId: 'run_r1', title: '#105@dev 文档整理', status: 'completed', createdAt: qIso(qAt(9, 5)), completedAt: qIso(qAt(9, 15)) })
  ]
  const dispatches: LocalDispatchRecord[] = [
    qDisp({ dispatchId: 'ctx_a_dev', taskId: 'a_dev', runId: 'run_r1', startTs: qAt(9, 5), endTs: qAt(9, 20) }),
    qDisp({ dispatchId: 'ctx_a_review', taskId: 'a_review', runId: 'run_r1', startTs: qAt(9, 20), endTs: qAt(9, 26) }),
    qDisp({ dispatchId: 'ctx_a_test', taskId: 'a_test', runId: 'run_r1', startTs: qAt(9, 26), endTs: qAt(9, 30) }),
    qDisp({ dispatchId: 'ctx_a_acc', taskId: 'a_acc', runId: 'run_r1', startTs: qAt(9, 30), endTs: qAt(9, 40) }),
    qDisp({ dispatchId: 'ctx_b_dev', taskId: 'b_dev', runId: 'run_r1', startTs: qAt(9, 5), endTs: qAt(9, 20) }),
    qDisp({ dispatchId: 'ctx_b_fix', taskId: 'b_fix', runId: 'run_r1', startTs: qAt(9, 20), endTs: qAt(9, 28) }),
    qDisp({ dispatchId: 'ctx_b_acc', taskId: 'b_acc', runId: 'run_r1', startTs: qAt(9, 28), endTs: qAt(9, 38) }),
    qDisp({ dispatchId: 'ctx_c_dev', taskId: 'c_dev', runId: 'run_r1', startTs: qAt(9, 5), endTs: qAt(9, 25) }),
    qDisp({ dispatchId: 'ctx_c_acc', taskId: 'c_acc', runId: 'run_r1', startTs: qAt(9, 25), endTs: qAt(9, 30), status: 'failed' }),
    qDisp({ dispatchId: 'ctx_d_dev', taskId: 'd_dev', runId: 'run_r1', startTs: qAt(9, 5), endTs: null, status: 'in_progress' }),
    qDisp({ dispatchId: 'ctx_e_dev', taskId: 'e_dev', runId: 'run_r1', startTs: qAt(9, 5), endTs: qAt(9, 15) })
  ]
  const tasksByRun = new Map<string, LocalTaskRecord[]>([['run_r1', tasks]])
  const dispatchesByRun = new Map<string, LocalDispatchRecord[]>([['run_r1', dispatches]])
  const dispatchesByTask = new Map<string, LocalDispatchRecord[]>()
  for (const d of dispatches) {
    const arr = dispatchesByTask.get(d.taskId) ?? []
    arr.push(d)
    dispatchesByTask.set(d.taskId, arr)
  }
  const bundle: LocalRunsBundle = {
    available: true,
    note: 'ok',
    runs: new Map([['run_r1', run]]),
    tasksByRun,
    dispatchesByRun,
    dispatchesByTask,
    allDispatches: dispatches,
    boundTerminalByDispatch: new Map()
  }
  const byDispatch = new Map<string, TokenCollectionResult['byDispatch'] extends Map<string, infer V> ? V : never>()
  const tokenDefs: Array<[string, number, number]> = [
    ['ctx_a_dev', 90000, qAt(9, 10)],
    ['ctx_a_review', 10000, qAt(9, 21)],
    ['ctx_a_test', 5000, qAt(9, 27)],
    ['ctx_a_acc', 5000, qAt(9, 31)],
    ['ctx_b_dev', 40000, qAt(9, 10)],
    ['ctx_b_fix', 10000, qAt(9, 21)],
    ['ctx_b_acc', 5000, qAt(9, 29)],
    ['ctx_c_dev', 30000, qAt(9, 10)],
    ['ctx_c_acc', 2000, qAt(9, 26)],
    ['ctx_d_dev', 12000, qAt(9, 10)],
    ['ctx_e_dev', 8000, qAt(9, 10)]
  ]
  for (const [dispatchId, input, t] of tokenDefs) {
    const events = [qEvent(`ev-${dispatchId}`, t, input)]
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
  const coordEvents = [qEvent('coord-1', qAt(9, 30), 12000), qEvent('coord-2', qAt(9, 50), 8000)]
  const tokenResult: TokenCollectionResult = {
    byDispatch,
    byCoordinatorSessionRun: new Map([
      [
        'run_r1:sess-coord',
        {
          sessionId: 'sess-coord',
          provider: 'claude',
          model: 'claude-m',
          provenance: 'interval_approx',
          bucket: sumTokenEvents(coordEvents),
          runId: 'run_r1',
          startTs: qAt(9, 5),
          endTs: qAt(10, 10),
          extendedToAsOf: false,
          events: coordEvents
        }
      ]
    ]),
    pending: [],
    coordinatorWindows: [
      { runId: 'run_r1', sessionId: 'sess-coord', startTs: qAt(9, 5), endTs: qAt(10, 10), extendedToAsOf: false, gapReason: null }
    ],
    coordinatorPending: [],
    coordinatorWindowGaps: [],
    coveragePct: 100,
    cacheHits: 0,
    totalSessions: tokenDefs.length + 1,
    collectedAt: qIso(nowSec)
  }
  const parent: GhParentIssueGraph = {
    number: 100,
    title: 'Spec Alpha',
    state: 'OPEN',
    url: 'https://github.com/acme/alpha/issues/100',
    updatedAt: qIso(qAt(10, 10)),
    subIssues: [
      subIssue(101, '后端', 'CLOSED'),
      subIssue(102, '权限', 'CLOSED'),
      subIssue(103, '前端', 'CLOSED'),
      subIssue(104, '样式', opts.closeD ? 'CLOSED' : 'OPEN'),
      subIssue(105, '文档', 'CLOSED')
    ]
  }
  const ghGraph: GhRepoGraph = {
    repo: 'acme/alpha',
    syncedAt: qIso(nowSec),
    parents: { '100': parent },
    openPrs: []
  }
  const freshness: SyncFreshness = {
    localAt: qIso(nowSec),
    localAvailable: true,
    localNote: 'ok',
    tokensAt: qIso(nowSec),
    tokenCoveragePct: 100,
    tokenCacheHits: 0,
    tokenTotalSessions: tokenDefs.length + 1,
    githubStatus: 'live',
    githubSyncedAt: qIso(nowSec),
    githubNote: 'ok',
    watching: false,
    rev: 1
  }
  const host: HostSnapshot = { workspaces: [], agents: [], workspaceAvailable: true, agentAvailable: true, note: '' }
  const dashboard = projectSpecDashboard({
    botName: 'alpha-bot',
    repo: 'acme/alpha',
    specs: [spec],
    coordinationItems: [],
    ghGraph,
    bundle,
    tokenResult,
    host,
    localHeadShas: new Map(),
    availableRuns: [],
    settings: DEFAULT_SETTINGS,
    freshness,
    nowSec
  })
  const lane = dashboard.specs[0]
  return { nowSec, spec, run, tasks, dispatches, bundle, tokenResult, ghGraph, dashboard, lane }
}
