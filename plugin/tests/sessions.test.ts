import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import {
  buildBotFolderMap,
  classifyCoordinatorSession,
  extractIssueCandidatesFromText,
  type DiscoveredSpec,
  type RawAgent,
  type RawRepo,
  type RawWorktree
} from '../src/discovery.ts'
import type { ResolvedIssueCandidate } from '../src/githubSync.ts'
import type { RunSpecSignals } from '../src/localOrchestration.ts'
import {
  augmentBotSpecsWithSessions,
  buildProjectEntries,
  discoverProjectView,
  type IssueResolver
} from '../src/sessions.ts'
import type { RunOption } from '../src/protocol.ts'

function candidate(
  repo: string,
  number: number,
  parentNumber: number | null = null,
  title = `Issue ${number}`
): ResolvedIssueCandidate {
  return {
    repo,
    number,
    exists: true,
    title,
    state: 'OPEN',
    url: `https://github.com/${repo}/issues/${number}`,
    parentNumber,
    parentRepo: parentNumber !== null ? repo : null
  }
}

test('extractIssueCandidatesFromText follows marker > slug > bare priority and ignores PR/URL refs', () => {
  const text = [
    '母票 acme/proj#100',
    'Spec #101',
    'PR #50 fix and pull request #51',
    'see #102 and acme/other#7',
    'https://github.com/acme/proj/issues/999'
  ].join('\n')
  const cands = extractIssueCandidatesFromText(text, {
    defaultRepo: 'acme/proj',
    source: 'objective',
    startOrder: 0
  })
  const byNum = new Map(cands.map((c) => [c.number, c]))
  assert.ok(byNum.has(100))
  assert.equal(byNum.get(100)!.marker, true)
  assert.ok(byNum.has(101))
  assert.equal(byNum.get(101)!.marker, true)
  assert.ok(byNum.has(102))
  assert.equal(byNum.get(102)!.repo, 'acme/proj')
  assert.ok(byNum.has(7))
  assert.equal(byNum.get(7)!.repo, 'acme/other')
  assert.equal(byNum.has(50), false)
  assert.equal(byNum.has(51), false)
  assert.equal(byNum.has(999), false)
})

test('classifyCoordinatorSession applies Bot priority then project worktree then unassigned', () => {
  const repos: RawRepo[] = [
    { id: 'r1', displayName: 'proj', gitRemoteIdentity: { canonicalKey: 'github.com/acme/proj' } }
  ]
  const reposById = new Map(repos.map((r) => [r.id, r]))
  const agents: RawAgent[] = [
    { orcaSessionId: 's-bot', worktreeId: 'folder:f1', workspace: 'alpha-bot', state: 'working' },
    { orcaSessionId: 's-proj', worktreeId: 'r1::/work/proj', workspace: 'main', state: 'done' },
    { orcaSessionId: 's-folder', worktreeId: 'folder:f2', workspace: 'misc', state: 'done' }
  ]
  const agentsBySession = new Map(agents.map((a) => [a.orcaSessionId, a]))
  const botNames = new Set(['alpha-bot'])
  const botFolderMap = buildBotFolderMap(agents, botNames)
  const common = {
    botItemChats: new Map([['s-item', 'alpha-bot']]),
    botNames,
    botFolderMap,
    agentsBySession,
    reposById
  }
  assert.deepEqual(
    [classifyCoordinatorSession({ ...common, sessionId: 's-item' }).kind, classifyCoordinatorSession({ ...common, sessionId: 's-item' }).botName],
    ['bot', 'alpha-bot']
  )
  const proj = classifyCoordinatorSession({ ...common, sessionId: 's-proj' })
  assert.equal(proj.kind, 'project')
  assert.equal(proj.repoId, 'r1')
  assert.equal(proj.repoSlug, 'acme/proj')
  assert.equal(classifyCoordinatorSession({ ...common, sessionId: 's-bot' }).kind, 'bot')
  assert.equal(classifyCoordinatorSession({ ...common, sessionId: 's-folder' }).kind, 'unassigned')
  const fromLoc = classifyCoordinatorSession({
    ...common,
    sessionId: 's-old',
    location: { workspaceId: 'r1::/old', workspaceKind: 'git-worktree', launchDirectory: null, provider: 'claude' }
  })
  assert.equal(fromLoc.kind, 'project')
  assert.equal(fromLoc.repoSlug, 'acme/proj')
  assert.equal(classifyCoordinatorSession({ ...common, sessionId: 's-none' }).kind, 'unknown')
})

test('buildProjectEntries counts project sessions/runs and sorts by recent activity', () => {
  const now = Date.parse('2026-12-26T00:00:00.000Z')
  const repos: RawRepo[] = [
    { id: 'r1', displayName: 'proj', gitRemoteIdentity: { canonicalKey: 'github.com/acme/proj' } },
    { id: 'r2', displayName: 'local-only' }
  ]
  const agents: RawAgent[] = [
    { orcaSessionId: 's1', worktreeId: 'r1::/x', state: 'working', updatedAt: now - 1000 },
    { orcaSessionId: 's2', worktreeId: 'r1::/y', state: 'done', updatedAt: now - 3 * 86400_000 },
    { orcaSessionId: 's3', worktreeId: 'folder:f1', workspace: 'alpha-bot', state: 'working', updatedAt: now }
  ]
  const runs: RunOption[] = [
    {
      id: 'run_1',
      objective: 'x',
      taskCount: 1,
      dispatchCount: 0,
      updatedAt: '2026-12-25T10:00:00.000Z',
      createdAt: null,
      coordinatorSessionId: 's1'
    }
  ]
  const entries = buildProjectEntries({ repos, agents, runs, nowMs: now })
  assert.equal(entries.length, 2)
  assert.equal(entries[0].name, 'proj')
  assert.equal(entries[0].repo, 'acme/proj')
  assert.equal(entries[0].activeRunCount, 1)
  assert.equal(entries[0].activeSessionCount, 1)
  assert.equal(entries[1].name, 'local-only')
  assert.equal(entries[1].githubMode, 'none')
})

test('discoverProjectView builds parent specs, fallback/local specs, pending linkedIssue and communication sessions', async () => {
  const now = Date.parse('2026-12-26T00:00:00.000Z')
  const repo: RawRepo = {
    id: 'r1',
    displayName: 'proj',
    gitRemoteIdentity: { canonicalKey: 'github.com/acme/proj' }
  }
  const agents: RawAgent[] = [
    { orcaSessionId: 's-work', worktreeId: 'r1::/x', workspace: 'main', state: 'working', title: '讨论需求', agent: 'claude', updatedAt: now - 10 * 60_000 },
    { orcaSessionId: 's-old', worktreeId: 'r1::/y', workspace: 'old', state: 'done', title: '旧会话', updatedAt: now - 3 * 86400_000 },
    { orcaSessionId: 's-pending', worktreeId: 'r1::/z', workspace: '200', state: 'done', title: '已在 Spec 分支', updatedAt: now - 3600_000 },
    { orcaSessionId: 's-spec', worktreeId: 'r1::/s', workspace: 'spec', state: 'done', title: 'Spec 协调会话', updatedAt: now - 7200_000 },
    { orcaSessionId: 's-bot', worktreeId: 'folder:f1', workspace: 'alpha-bot', state: 'working', title: 'Bot', updatedAt: now - 1000 }
  ]
  const worktrees: RawWorktree[] = [
    { id: 'r1::/x', repoId: 'r1', displayName: 'main', branch: 'refs/heads/main' },
    { id: 'r1::/z', repoId: 'r1', displayName: '200', branch: 'refs/heads/spec/200', linkedIssue: 200 },
    { id: 'r1::/s', repoId: 'r1', displayName: 'spec', branch: 'refs/heads/spec/100' }
  ]
  const run = (id: string, objective: string, coord: string | null, updatedAt: string, taskCount = 1): RunOption => ({
    id,
    objective,
    taskCount,
    dispatchCount: 0,
    updatedAt,
    createdAt: updatedAt,
    coordinatorSessionId: coord
  })
  const runs: RunOption[] = [
    run('run_cur', 'Spec #100 delivery', 's-spec', '2026-12-25T10:00:00.000Z', 2),
    run('run_prev', 'Spec #100 earlier', 's-spec', '2026-12-24T10:00:00.000Z'),
    run('run_sub', '子票 #101 cleanup', 's-spec', '2026-12-23T10:00:00.000Z'),
    run('run_local', 'Ad-hoc local work', 's-spec', '2026-12-22T10:00:00.000Z'),
    run('run_fallback', 'Fallback #300', null, '2026-12-21T10:00:00.000Z'),
    run('run_bot', 'Spec #100 bot owned', 's-bot', '2026-12-25T11:00:00.000Z')
  ]
  const sig = (
    objective: string,
    statuses: string[],
    extra?: Partial<RunSpecSignals>
  ): RunSpecSignals => ({
    runId: 'x',
    objective,
    taskCount: statuses.length,
    taskTexts: ['task body'],
    taskStatuses: statuses,
    dispatchWorktreeIds: [],
    dispatchRepoIds: [],
    ...extra
  })
  const signals = new Map<string, RunSpecSignals>([
    ['run_cur', sig('Spec #100 delivery', ['completed', 'dispatched'], { dispatchWorktreeIds: ['r1::/x'], dispatchRepoIds: ['r1'] })],
    ['run_prev', sig('Spec #100 earlier', ['completed'])],
    ['run_sub', sig('子票 #101 cleanup', ['completed'])],
    ['run_local', sig('Ad-hoc local work', ['completed'])],
    ['run_fallback', sig('Fallback #300', ['completed'], { dispatchWorktreeIds: ['r1::/x'], dispatchRepoIds: ['r1'] })],
    ['run_bot', sig('Spec #100 bot owned', ['completed'])]
  ])
  const metas = new Map<string, ResolvedIssueCandidate>([
    ['acme/proj#100', candidate('acme/proj', 100, null, 'Epic 100')],
    ['acme/proj#101', candidate('acme/proj', 101, 100, 'Sub 101')],
    ['acme/proj#200', candidate('acme/proj', 200, null, 'Pending 200')],
    ['acme/proj#300', candidate('acme/proj', 300, null, 'Fallback 300')]
  ])
  const resolveIssues: IssueResolver = async (repoSlug, numbers) => {
    const out = new Map<number, ResolvedIssueCandidate>()
    for (const n of numbers) {
      const hit = metas.get(`${repoSlug.toLowerCase()}#${n}`)
      if (hit) out.set(n, hit)
    }
    return out
  }
  const reposById = new Map([[repo.id, repo]])
  const agentsBySession = new Map(agents.map((a) => [a.orcaSessionId, a]))
  const botNames = new Set(['alpha-bot'])
  const result = await discoverProjectView({
    repo,
    agents,
    worktrees,
    sessionLocations: new Map(),
    botItemChats: new Map(),
    botNames,
    botFolderMap: buildBotFolderMap(agents, botNames),
    agentsBySession,
    reposById,
    runs,
    signals,
    resolveIssues,
    nowMs: now
  })
  assert.equal(result.repoInfo.repo, 'acme/proj')
  const keys = result.specs.map((s) => s.specKey).sort()
  assert.deepEqual(keys, ['acme/proj#100', 'acme/proj#200', 'acme/proj#300', 'run-run_local'].sort())

  const epic = result.specs.find((s) => s.specKey === 'acme/proj#100')!
  assert.equal(epic.parentIssueNumber, 100)
  assert.equal(epic.currentRunId, 'run_cur')
  assert.deepEqual(epic.historicalRunIds.sort(), ['run_prev', 'run_sub'])
  assert.equal(epic.itemStatus, 'in_progress')
  assert.equal(epic.itemTitle, 'Epic 100')
  assert.equal(epic.origin, 'project_session')

  const pending = result.specs.find((s) => s.specKey === 'acme/proj#200')!
  assert.equal(pending.currentRunId, null)
  assert.equal(pending.itemStatus, 'pending')

  const fallback = result.specs.find((s) => s.specKey === 'acme/proj#300')!
  assert.equal(fallback.origin, 'project_fallback')

  const local = result.specs.find((s) => s.specKey === 'run-run_local')!
  assert.equal(local.source, 'local_run')
  assert.equal(local.itemTitle, 'Ad-hoc local work')

  assert.deepEqual(
    result.communicationSessions.map((s) => s.sessionId),
    ['s-work']
  )
  assert.equal(result.communicationSessions[0].state, 'working')
})

test('augmentBotSpecsWithSessions attaches runs to existing issue spec, adds verified new specs, ignores ad-hoc', async () => {
  const now = Date.parse('2026-12-26T00:00:00.000Z')
  const repo: RawRepo = {
    id: 'r1',
    displayName: 'proj',
    gitRemoteIdentity: { canonicalKey: 'github.com/acme/proj' }
  }
  const agents: RawAgent[] = [
    { orcaSessionId: 'b1', worktreeId: 'folder:f1', workspace: 'alpha-bot', state: 'working', title: 'alpha-bot' }
  ]
  const run = (id: string, objective: string, updatedAt: string): RunOption => ({
    id,
    objective,
    taskCount: 1,
    dispatchCount: 0,
    updatedAt,
    createdAt: updatedAt,
    coordinatorSessionId: 'b1'
  })
  const runs: RunOption[] = [
    run('run_item', 'Existing item run', '2026-12-20T10:00:00.000Z'),
    run('run_attach', 'Issue #100 follow-up', '2026-12-25T10:00:00.000Z'),
    run('run_new', 'Spec #101 new flow', '2026-12-24T10:00:00.000Z'),
    run('run_adhoc', 'random task without issue', '2026-12-23T10:00:00.000Z'),
    run('run_bad', 'Spec #555 missing issue', '2026-12-22T10:00:00.000Z')
  ]
  const mkSig = (objective: string, statuses: string[]): RunSpecSignals => ({
    runId: 'x',
    objective,
    taskCount: statuses.length,
    taskTexts: [],
    taskStatuses: statuses,
    dispatchWorktreeIds: [],
    dispatchRepoIds: []
  })
  const signals = new Map<string, RunSpecSignals>([
    ['run_item', mkSig('Existing item run', ['completed'])],
    ['run_attach', mkSig('Issue #100 follow-up', ['completed'])],
    ['run_new', mkSig('Spec #101 new flow', ['dispatched'])],
    ['run_adhoc', mkSig('random task without issue', ['completed'])],
    ['run_bad', mkSig('Spec #555 missing issue', ['completed'])]
  ])
  const metas = new Map<string, ResolvedIssueCandidate>([
    ['acme/proj#100', candidate('acme/proj', 100, null, 'Epic 100')],
    ['acme/proj#101', candidate('acme/proj', 101, null, 'Epic 101')]
  ])
  const resolveIssues: IssueResolver = async (repoSlug, numbers) => {
    const out = new Map<number, ResolvedIssueCandidate>()
    for (const n of numbers) {
      const hit = metas.get(`${repoSlug.toLowerCase()}#${n}`)
      if (hit) out.set(n, hit)
      else if (n === 555) {
        out.set(n, {
          repo: repoSlug,
          number: 555,
          exists: false,
          title: null,
          state: null,
          url: null,
          parentNumber: null,
          parentRepo: null
        })
      }
    }
    return out
  }
  const existing: DiscoveredSpec = {
    specKey: 'acme/proj#100',
    parentIssueNumber: 100,
    repo: 'acme/proj',
    itemNumber: 1,
    itemTitle: 'Item 1',
    itemStatus: 'in_progress',
    itemWaitText: null,
    itemQuestion: null,
    itemUpdatedAt: '2026-12-20T10:00:00.000Z',
    ownerName: 'alpha-bot',
    chatId: 'item-chat',
    currentRunId: 'run_item',
    historicalRunIds: [],
    source: 'github_parent',
    origin: 'bot_item'
  }
  const botNames = new Set(['alpha-bot'])
  const out = await augmentBotSpecsWithSessions({
    botName: 'alpha-bot',
    botRepo: 'acme/proj',
    specs: [existing],
    items: [],
    runs,
    agents,
    sessionLocations: new Map(),
    botItemChats: new Map(),
    botNames,
    botFolderMap: buildBotFolderMap(agents, botNames),
    agentsBySession: new Map(agents.map((a) => [a.orcaSessionId, a])),
    reposById: new Map([[repo.id, repo]]),
    signals,
    resolveIssues,
    nowMs: now
  })
  assert.equal(out.length, 2)
  const attached = out.find((s) => s.specKey === 'acme/proj#100')!
  assert.equal(attached.itemNumber, 1)
  assert.equal(attached.currentRunId, 'run_attach')
  assert.deepEqual(attached.historicalRunIds, ['run_item'])
  const created = out.find((s) => s.specKey === 'acme/proj#101')!
  assert.equal(created.origin, 'bot_session')
  assert.equal(created.currentRunId, 'run_new')
  assert.equal(created.itemStatus, 'in_progress')
  assert.equal(out.some((s) => s.specKey.includes('555')), false)
  assert.equal(out.some((s) => s.specKey.includes('adhoc')), false)
})
