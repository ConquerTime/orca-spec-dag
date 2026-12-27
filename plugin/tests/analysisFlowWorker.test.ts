import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createWorkerRuntime, type WorkerRuntimeController } from '../src/worker.ts'
import type { AnalysisCliResult, AnalysisCliRunner } from '../src/analysisChat.ts'
import type {
  AnalysisChatInput,
  AnalysisChatRecord,
  AnalysisPrepareResult,
  SnapshotQueryResponse,
  SnapshotSummaryData
} from '../src/protocol.ts'

type SqliteDb = {
  exec(sql: string): void
  prepare(sql: string): {
    run(...args: unknown[]): unknown
    get(...args: unknown[]): Record<string, unknown> | undefined
    all(...args: unknown[]): Array<Record<string, unknown>>
  }
  close(): void
}
type SqliteMod = { DatabaseSync: new (path: string) => SqliteDb }

function getSqlite(): SqliteMod | null {
  const get = process.getBuiltinModule
  if (typeof get !== 'function') return null
  return (get('node:sqlite') as SqliteMod | undefined) ?? null
}

const SECRET = 'sk-1234567890abcdefghij'
const LOCAL_PATH = '/Users/alice/private/repo/config.env'

type FlowCliHarness = { runner: AnalysisCliRunner; calls: Array<{ args: string[] }> }

function makeAnalysisCli(): FlowCliHarness {
  const calls: Array<{ args: string[] }> = []
  const runner: AnalysisCliRunner = {
    available: true,
    discovery: '测试注入',
    async run(args: string[]): Promise<AnalysisCliResult> {
      calls.push({ args })
      const ok = (result: unknown, exitCode = 0): AnalysisCliResult => ({
        exitCode,
        stdout: JSON.stringify({ id: 'local', ok: true, result }),
        stderr: ''
      })
      if (args.length === 1 && args[0] === '--version') return { exitCode: 0, stdout: '1.4.323-mock\n', stderr: '' }
      if (args[0] === 'agent' && args[1] === 'launch' && args.includes('--help')) {
        return { exitCode: 0, stdout: 'Usage: orca agent launch ... --model <id> --surface chat\n', stderr: '' }
      }
      if (args[0] === 'worktree' && args[1] === 'show') {
        return ok({ worktreeId: 'wt-safe' })
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return ok({ agents: [] })
      }
      if (args[0] === 'agent' && args[1] === 'models') {
        return ok({ models: [{ id: 'mock/flow-model' }] })
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        return ok({
          outcome: { kind: 'structured', handle: 'term-chat-1', sessionId: 'chat-session-1' },
          receipt: { detail: 'started as chat' },
          worktreeId: 'wt-safe',
          operationId: 'op-load-1'
        })
      }
      if (args[0] === 'agent' && args[1] === 'show') {
        return ok({
          orcaSessionId: 'orca_session_id:chat-session-1',
          kind: 'chat',
          places: [{ kind: 'chat', worktreeId: 'wt-safe', workspace: 'safe-wt', hostId: 'local', orcaSessionId: 'orca_session_id:chat-session-1' }]
        })
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return ok({
          status: 'accepted',
          receipt: {
            v: 1,
            kind: 'chat',
            orcaSessionId: 'chat-session-1',
            requestId: 'req-load-1',
            delivery: 'admitted_submitted'
          }
        })
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return ok({ requestId: 'req-load-1', status: 'timed_out', stage: 'turn_running' }, 2)
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected CLI call: ' + args.join(' ') }
    }
  }
  return { runner, calls }
}

type FlowEnv = {
  root: string
  orcaDir: string
  claudeDir: string
  indexDir: string
  at: (h: number, m: number) => number
  iso: (sec: number) => string
  fakeCli: { runJson<T>(args: string[]): Promise<T | null> }
  agents: Array<Record<string, unknown>>
  gh: { graphql(): Promise<unknown> }
}

function seedFlowEnv(root: string): FlowEnv | null {
  const sqlite = getSqlite()
  if (!sqlite) return null
  const orcaDir = join(root, 'orca')
  const claudeDir = join(root, 'claude', 'p')
  const indexDir = join(orcaDir, 'plugins-data')
  mkdirSync(orcaDir, { recursive: true })
  mkdirSync(claudeDir, { recursive: true })
  mkdirSync(indexDir, { recursive: true })
  const at = (h: number, m: number) => Date.UTC(2026, 11, 25, h, m) / 1000
  const iso = (sec: number) => new Date(sec * 1000).toISOString()

  const oconn = new sqlite.DatabaseSync(join(orcaDir, 'orchestration.db'))
  oconn.exec(`
    CREATE TABLE runs (id TEXT PRIMARY KEY, objective TEXT NOT NULL, coordinator_orca_session_id TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, parent_id TEXT, task_title TEXT, display_name TEXT, spec TEXT NOT NULL, status TEXT NOT NULL, deps TEXT NOT NULL, result TEXT, created_at TEXT, completed_at TEXT);
    CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, task_id TEXT NOT NULL, assignee_orca_session_id TEXT, creator_orca_session_id TEXT, status TEXT, dispatched_at TEXT, completed_at TEXT, retry_of_dispatch_id TEXT, follow_up_of_dispatch_id TEXT, last_failure TEXT);
    CREATE TABLE worker_dispatches (dispatch_id TEXT PRIMARY KEY, worktree_id TEXT, agent_terminal_handle TEXT, last_error TEXT, updated_at TEXT);
    CREATE TABLE worker_dock_facts (dispatch_id TEXT PRIMARY KEY, model TEXT);
    CREATE TABLE worker_bound_terminals (terminal_handle TEXT PRIMARY KEY, dispatch_id TEXT NOT NULL, pane_key TEXT NOT NULL);
  `)
  const insRun = oconn.prepare('INSERT INTO runs VALUES (?,?,?,?,?)')
  insRun.run('run_r1', 'Alpha R1 delivery Spec #100', 'sess-coord', iso(at(9, 10)), iso(at(9, 50)))
  insRun.run('run_r2', 'Alpha R2 review Spec #100', 'sess-coord', iso(at(9, 45)), iso(at(10, 15)))
  const insTask = oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  insTask.run('task_a', 'run_r1', null, `A 后端 ${SECRET} ${LOCAL_PATH}`, null, 'Spec #100', 'completed', '[]', 'ok', iso(at(9, 12)), iso(at(9, 45)))
  insTask.run('task_b', 'run_r1', null, 'B 前端', null, 'Spec #100', 'completed', '[]', 'ok', iso(at(9, 12)), iso(at(9, 35)))
  insTask.run('task_c', 'run_r2', null, 'C 审查', null, 'Spec #100', 'completed', '["task_a","task_b"]', 'ok', iso(at(9, 44)), iso(at(10, 0)))
  insTask.run('task_d', 'run_r2', null, 'D 权限修复', null, 'Spec #100', 'completed', '["task_c"]', 'ok', iso(at(9, 58)), iso(at(10, 10)))
  const insDisp = oconn.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  insDisp.run('ctx_a', 'run_r1', 'task_a', 'sid-worker-a', null, 'completed', iso(at(9, 15)), iso(at(9, 45)), null, null, null)
  insDisp.run('ctx_b', 'run_r1', 'task_b', 'sid-worker-b', null, 'completed', iso(at(9, 15)), iso(at(9, 35)), null, null, null)
  insDisp.run('ctx_c', 'run_r2', 'task_c', 'sid-worker-c', null, 'completed', iso(at(9, 45)), iso(at(10, 0)), null, null, null)
  insDisp.run('ctx_d', 'run_r2', 'task_d', 'sid-worker-d', null, 'completed', iso(at(10, 0)), iso(at(10, 10)), null, null, null)
  const insWd = oconn.prepare('INSERT INTO worker_dispatches VALUES (?,?,?,?,?)')
  for (const id of ['ctx_a', 'ctx_b', 'ctx_c', 'ctx_d']) {
    insWd.run(id, `repo1::${LOCAL_PATH}-${id}`, `term-${id}`, null, iso(at(9, 10)))
    oconn.prepare('INSERT INTO worker_dock_facts VALUES (?,?)').run(id, 'claude-m')
  }
  oconn.close()

  const sconn = new sqlite.DatabaseSync(join(orcaDir, 'agent-session-domain.db'))
  sconn.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
  const insSession = sconn.prepare('INSERT INTO agent_session_records VALUES (?,?)')
  for (const sid of ['sid-worker-a', 'sid-worker-b', 'sid-worker-c', 'sid-worker-d', 'sess-coord', 'chat-session-1']) {
    insSession.run(
      sid,
      JSON.stringify({
        provider: 'claude',
        options: { model: 'claude-m' },
        providerHandleChain: [{ handle: { sessionId: `csid-${sid}` } }]
      })
    )
  }
  sconn.close()

  const claudeRows = (events: Array<{ id: string; at: number; input: number }>) =>
    events
      .map((e) =>
        JSON.stringify({
          type: 'assistant',
          requestId: `req-${e.id}`,
          timestamp: iso(e.at),
          message: {
            id: e.id,
            model: 'claude-m',
            usage: { input_tokens: e.input, output_tokens: 0, cache_read_input_tokens: 0 }
          }
        })
      )
      .join('\n') + '\n'
  writeFileSync(join(claudeDir, 'csid-sid-worker-a.jsonl'), claudeRows([{ id: 'wa', at: at(9, 20), input: 90000 }]), 'utf8')
  writeFileSync(join(claudeDir, 'csid-sid-worker-b.jsonl'), claudeRows([{ id: 'wb', at: at(9, 20), input: 50000 }]), 'utf8')
  writeFileSync(join(claudeDir, 'csid-sid-worker-c.jsonl'), claudeRows([{ id: 'wc', at: at(9, 50), input: 20000 }]), 'utf8')
  writeFileSync(join(claudeDir, 'csid-sid-worker-d.jsonl'), claudeRows([{ id: 'wd', at: at(10, 5), input: 10000 }]), 'utf8')
  writeFileSync(
    join(claudeDir, 'csid-sess-coord.jsonl'),
    claudeRows([
      { id: 'coord-1', at: at(9, 20), input: 12000 },
      { id: 'coord-2', at: at(9, 55), input: 10000 },
      { id: 'coord-3', at: at(10, 5), input: 8000 }
    ]),
    'utf8'
  )
  // The analysis chat's own log: exactly 4,000 new input tokens, reported separately from tasks.
  writeFileSync(join(claudeDir, 'csid-chat-session-1.jsonl'), claudeRows([{ id: 'analysis-1', at: at(10, 20), input: 4000 }]), 'utf8')

  const nowIso = new Date().toISOString()
  const agents: Array<Record<string, unknown>> = [
    {
      orcaSessionId: 'sess-coord',
      worktreeId: 'repo1::/work/alpha',
      workspace: 'alpha-project',
      repo: 'alpha',
      state: 'working',
      title: 'Spec 协调会话',
      agent: 'claude',
      updatedAt: nowIso
    },
    {
      orcaSessionId: 'chat-session-1',
      worktreeId: 'repo1::/work/alpha',
      workspace: 'alpha-project',
      repo: 'alpha',
      state: 'waiting',
      title: 'AI 分析：需求 acme/alpha#100',
      agent: 'omp',
      updatedAt: nowIso
    },
    {
      orcaSessionId: 'chat-other',
      worktreeId: 'repo1::/work/alpha',
      workspace: 'alpha-project',
      repo: 'alpha',
      state: 'waiting',
      title: '普通沟通会话',
      agent: 'omp',
      updatedAt: nowIso
    }
  ]

  const fakeCli = {
    async runJson<T>(args: string[]): Promise<T | null> {
      if (args[0] === 'bot' && args[1] === 'list') {
        return { bots: [{ id: 'b1', name: 'alpha-bot', specialty: 'Maintains acme/alpha' }] } as T
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return {
          items: [
            {
              number: 1,
              title: 'Alpha delivery（母票 #100）',
              status: 'in_progress',
              chat: { id: 'bot-coord', kind: 'chat' },
              links: [
                { kind: 'url', ref: 'https://github.com/acme/alpha/issues/100' },
                { kind: 'dispatch', ref: 'ctx_a' },
                { kind: 'dispatch', ref: 'ctx_c' }
              ]
            }
          ]
        } as T
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return { agents } as T
      }
      if (args[0] === 'repo' && args[1] === 'list') {
        return {
          repos: [{ id: 'repo1', displayName: 'alpha', gitRemoteIdentity: { canonicalKey: 'github.com/acme/alpha' } }]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          worktrees: [{ id: 'repo1::/work/alpha', repoId: 'repo1', displayName: 'alpha', branch: 'refs/heads/spec/100' }]
        } as T
      }
      return null
    }
  }
  const gh = {
    async graphql(): Promise<unknown> {
      return {
        repository: {
          i_100: {
            number: 100,
            title: '[Epic] Alpha delivery',
            state: 'OPEN',
            url: 'https://github.com/acme/alpha/issues/100',
            updatedAt: iso(at(10, 15)),
            subIssues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
          },
          pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
        }
      }
    }
  }
  return { root, orcaDir, claudeDir, indexDir, at, iso, fakeCli, agents, gh }
}

const SAFE_WORKSPACE = {
  id: 'wt-safe',
  kind: 'worktree',
  name: 'safe-wt',
  projectId: 'repo1',
  path: '/tmp/safe-wt',
  branch: 'refs/heads/main',
  hostId: 'local',
  status: { state: 'active', unread: false, terminalCount: 1, lastActivityAt: null }
}

async function mountFlowWorker(env: FlowEnv): Promise<{ worker: TestWorker; analysisCli: FlowCliHarness }> {
  const analysisCli = makeAnalysisCli()
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write', 'agent:read'],
    results: {
      'agents.list': { agents: [] },
      'workspace.list': { workspaces: [SAFE_WORKSPACE], truncated: false }
    }
  })
  const runtime: { current: WorkerRuntimeController | null } = { current: null }
  const customModule = {
    default(orca: OrcaWorkerApi) {
      runtime.current = createWorkerRuntime(orca, {
        orcaAppDir: env.orcaDir,
        cli: env.fakeCli,
        gh: env.gh,
        queryIndexDir: env.indexDir,
        analysisCli: analysisCli.runner,
        analysisHomeDir: join(env.root, 'home'),
        analysisIndexDir: env.indexDir,
        analysisShowAttempts: 1,
        analysisSleep: async () => undefined,
        tailerEnv: {
          orcaAppDir: env.orcaDir,
          claudeRoot: env.claudeDir,
          codexBase: join(env.root, 'codex'),
          agyCliRoot: join(env.root, 'agy'),
          ompBase: join(env.root, 'omp')
        },
        gitRunner: async () => 'abc1234',
        watchDebounceMs: 40,
        idleTeardownMs: 40
      })
      return runtime.current
    },
    deactivate() {
      runtime.current?.dispose()
    }
  }
  const worker = await mountWorker(customModule, { host })
  return { worker, analysisCli }
}

test('analysis entry freezes a click-time snapshot version, passes selected model/agent/workspace, and survives rebuild with independent analysis usage', async () => {
  const sqlite = getSqlite()
  if (!sqlite) return
  const root = mkdtempSync(join(tmpdir(), 'specdag-analysis-flow-'))
  const env = seedFlowEnv(root)
  if (!env) {
    rmSync(root, { recursive: true, force: true })
    return
  }
  // Skill installed for the selected agent.
  const skillDir = join(root, 'home', '.agents', 'skills', 'analyze-task')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: analyze-task\nversion: 1.0.0\n---\n# test\n', 'utf8')

  const mounted = await mountFlowWorker(env)
  try {
    const prepared = await mounted.worker.request('analysis.prepare' as never, {
      scope: {
        kind: 'requirement',
        specKey: 'acme/alpha#100',
        entityKind: 'bot',
        botName: 'alpha-bot',
        timezone: 'Asia/Shanghai'
      },
      questionType: 'Token'
    } as never) as unknown as AnalysisPrepareResult
    assert.equal(prepared.scope.kind, 'requirement')
    assert.deepEqual(prepared.scope.runIds, ['run_r1', 'run_r2'])
    assert.equal(prepared.revision, 1)
    assert.equal(prepared.questionType, 'Token')
    assert.ok(prepared.prompt.includes('$analyze-task'))
    assert.ok(prepared.prompt.includes('Token'))
    assert.ok(prepared.summary.includes('170,000'))
    assert.ok(prepared.summary.includes('30,000'))
    assert.ok(prepared.summary.includes(prepared.snapshotId))
    assert.ok(prepared.summary.includes('rev 1'))
    assert.equal(prepared.summary.includes(SECRET), false)
    assert.equal(prepared.summary.includes(LOCAL_PATH), false)

    const startInput: AnalysisChatInput = {
      analysisId: prepared.analysisId,
      agent: 'omp',
      model: 'mock/flow-model',
      workspaceId: 'wt-safe',
      prompt: prepared.prompt,
      summary: prepared.summary,
      questionType: prepared.questionType,
      scope: { kind: 'requirement', specKey: 'acme/alpha#100', label: prepared.scopeLabel },
      snapshotId: prepared.snapshotId,
      revision: prepared.revision
    }
    const started = await mounted.worker.request('analysis.chat.start', startInput)
    assert.equal(started.status, 'accepted')
    assert.equal(started.target.agent, 'omp')
    assert.equal(started.target.model, 'mock/flow-model')
    assert.equal(started.target.workspaceId, 'wt-safe')
    assert.equal(started.target.questionType, 'Token')
    assert.equal(started.scope.snapshotId, prepared.snapshotId)
    assert.equal(started.scope.revision, 1)
    assert.equal(started.scope.kind, 'requirement')
    assert.equal(started.scope.dataVersion, prepared.versions.dataVersion)
    assert.equal(started.scope.rulesVersion, prepared.versions.rulesVersion)
    assert.equal(started.snapshotStatus.state, 'available')
    assert.equal(started.analysisUsage.status, 'known')
    assert.equal(started.analysisUsage.total, 4000)
    assert.equal(started.analysisUsage.input, 4000)
    assert.equal(started.analysisUsage.turns, 1)
    assert.ok(started.analysisUsage.note.includes('不计入原任务'))

    const launch = mounted.analysisCli.calls.find((c) => c.args[0] === 'agent' && c.args[1] === 'launch' && !c.args.includes('--help'))
    assert.ok(launch)
    assert.equal(launch!.args[launch!.args.indexOf('--agent') + 1], 'omp')
    assert.equal(launch!.args[launch!.args.indexOf('--model') + 1], 'mock/flow-model')
    assert.equal(launch!.args[launch!.args.indexOf('--worktree') + 1], 'id:wt-safe')
    assert.equal(launch!.args[launch!.args.indexOf('--surface') + 1], 'chat')
    const send = mounted.analysisCli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send')
    assert.equal(send.length, 1)
    assert.ok(send[0].args[3].includes(`【固定版本】${prepared.snapshotId} rev 1`))
    assert.ok(send[0].args[3].includes('170,000'))
    assert.equal(send[0].args[3].includes(SECRET), false)

    // A newer snapshot (rev 2) appears while the report is running; waiting/list keep the click-time rev 1.
    const newer = await mounted.worker.request('analysis.prepare' as never, {
      scope: { kind: 'requirement', specKey: 'acme/alpha#100', entityKind: 'bot', botName: 'alpha-bot' },
      questionType: '综合复盘'
    } as never) as unknown as AnalysisPrepareResult
    assert.equal(newer.revision, 2)
    const waited = await mounted.worker.request('analysis.chat.wait', { analysisId: prepared.analysisId, timeoutSec: 3 })
    assert.equal(waited.status, 'running')
    assert.equal(waited.scope.snapshotId, prepared.snapshotId)
    assert.equal(waited.scope.revision, 1)
    assert.equal(waited.snapshotStatus.state, 'available')
    assert.equal(waited.analysisUsage.total, 4000)

    // The fixed summary (rev 1) and project overview keep original bills; the 4,000 analysis tokens stay separate.
    const fixedSummaryResp = (await mounted.worker.request('snapshot.query', {
      snapshotId: prepared.snapshotId,
      revision: 1,
      kind: 'summary'
    })) as SnapshotQueryResponse<SnapshotSummaryData>
    assert.equal(fixedSummaryResp.data.tokens.workerTotal, 170000)
    assert.equal(fixedSummaryResp.data.tokens.coordinatorTotal, 30000)
    assert.equal(fixedSummaryResp.data.tokens.combinedTotal, 200000)

    const projectDashboard = await mounted.worker.request('dashboard.load', {
      mode: 'spec',
      entityKind: 'project',
      projectKey: 'repo1',
      forceRefresh: true
    })
    const commIds = (projectDashboard.communicationSessions || []).map((s) => s.sessionId)
    assert.ok(commIds.includes('chat-other'), '普通沟通会话仍应展示')
    assert.equal(commIds.includes('chat-session-1'), false, '分析会话不进入沟通列表')
    assert.equal(projectDashboard.summary.historicalTotalTokens, 170000)
    const projectOverview = await mounted.worker.request('overview.load', {
      entityKind: 'project',
      projectKey: 'repo1',
      range: 'all',
      timezone: 'UTC'
    })
    assert.equal(projectOverview.summary.workerTokens, 170000)
    assert.equal(projectOverview.summary.coordinatorTokens, 30000)
    assert.equal(projectOverview.trend.reduce((sum, p) => sum + p.tokens, 0), 170000)

    // Rebuild private snapshot index: association, session ID and independent usage stay; old version is marked unavailable.
    const rebuilt = await mounted.worker.request('snapshot.rebuild', undefined)
    assert.equal(rebuilt.ok, true)
    assert.ok(rebuilt.clearedSnapshots >= 2)
    const listed = await mounted.worker.request('analysis.chat.list', undefined)
    const kept = listed.records.find((r) => r.analysisId === prepared.analysisId)
    assert.ok(kept)
    assert.equal(kept!.sessionId, 'chat-session-1')
    assert.equal(kept!.sessionAddress, 'orca_session_id:chat-session-1')
    assert.equal(kept!.requestId, 'req-load-1')
    assert.equal(kept!.scope.snapshotId, prepared.snapshotId)
    assert.equal(kept!.scope.revision, 1)
    assert.equal(kept!.snapshotStatus.state, 'unavailable')
    assert.ok((kept!.snapshotStatus.hint || '').length > 0)
    assert.equal(kept!.analysisUsage.total, 4000)

    // Closed/removed session keeps usable identifier; repeated or unconfirmed state never resends.
    env.agents.splice(
      env.agents.findIndex((a) => a.orcaSessionId === 'chat-session-1'),
      1
    )
    const afterClose = await mounted.worker.request('analysis.chat.list', undefined)
    const closed = afterClose.records.find((r) => r.analysisId === prepared.analysisId)!
    assert.equal(closed.sessionAddress, 'orca_session_id:chat-session-1')
    assert.equal(closed.sessionId, 'chat-session-1')
    assert.equal(closed.analysisUsage.total, 4000)

    const launchesBefore = mounted.analysisCli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'launch' && !c.args.includes('--help')).length
    const sendsBefore = mounted.analysisCli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length
    const again = await mounted.worker.request('analysis.chat.start', startInput)
    assert.equal(again.analysisId, prepared.analysisId)
    assert.equal(again.requestId, 'req-load-1')
    assert.equal(again.snapshotStatus.state, 'unavailable')
    assert.equal(mounted.analysisCli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'launch' && !c.args.includes('--help')).length, launchesBefore)
    assert.equal(mounted.analysisCli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length, sendsBefore)

    // A new analysis referencing an expired snapshot stops before launch and can copy the redacted prompt/summary.
    const expired = await mounted.worker.request('analysis.chat.start', {
      ...startInput,
      analysisId: 'analysis-expired-snapshot'
    })
    assert.equal(expired.status, 'blocked')
    assert.ok((expired.error?.message || '').includes('固定快照版本不可用'))
    assert.equal(expired.sessionId, null)
    assert.equal(expired.fallback.available, true)
    assert.ok(expired.fallback.copyText.includes('【固定版本】' + prepared.snapshotId))
    assert.ok(expired.fallback.copyText.includes('$analyze-task'))
    assert.equal(expired.fallback.copyText.includes(SECRET), false)
    assert.equal(mounted.analysisCli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'launch' && !c.args.includes('--help')).length, launchesBefore)
    assert.equal(mounted.analysisCli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length, sendsBefore)

    // Failure of an existing accepted record still exposes copyable redacted prompt; usage is read from its own session only.
    const failedCopy: AnalysisChatRecord = kept!
    assert.ok(failedCopy.fallback.copyText.includes(prepared.summary) || failedCopy.fallback.copyText.includes('170,000'))
    assert.equal(failedCopy.fallback.copyText.includes(SECRET), false)
  } finally {
    await mounted.worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('project analysis fixes all project requirements and runs as included objects independent of any UI search', async () => {
  const sqlite = getSqlite()
  if (!sqlite) return
  const root = mkdtempSync(join(tmpdir(), 'specdag-project-analysis-'))
  const env = seedFlowEnv(root)
  if (!env) {
    rmSync(root, { recursive: true, force: true })
    return
  }
  const skillDir = join(root, 'home', '.agents', 'skills', 'analyze-task')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: analyze-task\nversion: 1.0.0\n---\n# test\n', 'utf8')

  const mounted = await mountFlowWorker(env)
  try {
    const prepared = (await mounted.worker.request('analysis.prepare' as never, {
      scope: {
        kind: 'project',
        entityKind: 'bot',
        botName: 'alpha-bot',
        range: 'all',
        timezone: 'UTC'
      },
      questionType: '综合复盘'
    } as never)) as unknown as AnalysisPrepareResult
    assert.equal(prepared.scope.kind, 'project')
    assert.deepEqual(prepared.scope.runIds, ['run_r1', 'run_r2'])
    assert.deepEqual(prepared.scope.dispatchIds, ['ctx_a', 'ctx_b', 'ctx_c', 'ctx_d'])
    assert.ok(prepared.scope.label.includes('项目'))
    assert.ok(prepared.scope.label.includes('1 个需求'))
    assert.ok(prepared.scope.label.includes('Alpha delivery'))
    const included = prepared.scope.included || []
    assert.ok(included.some((o) => o.kind === 'requirement' && o.id === 'acme/alpha#100'))
    assert.ok(included.some((o) => o.kind === 'run' && o.id === 'run_r1'))
    assert.ok(included.some((o) => o.kind === 'run' && o.id === 'run_r2'))
    assert.ok(prepared.summary.includes('【纳入对象】'))
    assert.ok(prepared.summary.includes('Alpha delivery'))
    assert.ok(prepared.summary.includes('run_r1'))
    assert.ok(prepared.summary.includes('run_r2'))
    assert.ok(prepared.summary.includes('170,000'))
    assert.ok(prepared.summary.includes('30,000'))
    assert.equal(prepared.summary.includes(SECRET), false)
    assert.equal(prepared.summary.includes(LOCAL_PATH), false)

    const summaryResp = (await mounted.worker.request('snapshot.query', {
      snapshotId: prepared.snapshotId,
      revision: prepared.revision,
      kind: 'summary'
    })) as SnapshotQueryResponse<SnapshotSummaryData>
    assert.equal(summaryResp.data.scope.kind, 'project')
    assert.equal(summaryResp.data.tokens.workerTotal, 170000)
    assert.equal(summaryResp.data.tokens.coordinatorTotal, 30000)
    assert.equal(summaryResp.data.tokens.combinedTotal, 200000)

    // A second project prepare with a different question type still includes every requirement/run,
    // even when a caller had previously searched/filtered the overview list on the panel side.
    const searched = (await mounted.worker.request('analysis.prepare' as never, {
      scope: {
        kind: 'project',
        entityKind: 'bot',
        botName: 'alpha-bot',
        range: 'all',
        timezone: 'UTC'
      },
      questionType: '耗时'
    } as never)) as unknown as AnalysisPrepareResult
    assert.deepEqual(searched.scope.runIds, prepared.scope.runIds)
    assert.deepEqual(searched.scope.dispatchIds, prepared.scope.dispatchIds)
    assert.equal(searched.questionType, '耗时')

    const started = await mounted.worker.request('analysis.chat.start', {
      analysisId: prepared.analysisId,
      agent: 'omp',
      model: 'mock/flow-model',
      workspaceId: 'wt-safe',
      prompt: prepared.prompt,
      summary: prepared.summary,
      questionType: prepared.questionType,
      scope: { kind: 'project', entityKind: 'bot', botName: 'alpha-bot', label: prepared.scopeLabel },
      snapshotId: prepared.snapshotId,
      revision: prepared.revision
    })
    assert.equal(started.status, 'accepted')
    assert.equal(started.scope.kind, 'project')
    assert.equal(started.scope.snapshotId, prepared.snapshotId)
    assert.equal(started.snapshotStatus.state, 'available')
    const sends = mounted.analysisCli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send')
    assert.equal(sends.length, 1)
    assert.ok(sends[0].args[3].includes('【纳入对象】'))
    assert.ok(sends[0].args[3].includes('run_r2'))
    assert.equal(sends[0].args[3].includes(SECRET), false)
  } finally {
    await mounted.worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('explicit run scope never substitutes a task or dispatch from another run and rejects a missing requirement target', async () => {
  const sqlite = getSqlite()
  if (!sqlite) return
  const root = mkdtempSync(join(tmpdir(), 'specdag-target-scope-'))
  const env = seedFlowEnv(root)
  if (!env) {
    rmSync(root, { recursive: true, force: true })
    return
  }
  const mounted = await mountFlowWorker(env)
  try {
    await mounted.worker.request('dashboard.load', { mode: 'spec', botName: 'alpha-bot', forceRefresh: true })

    // task_c belongs to run_r2; a stale runId=run_r1 must fail instead of scanning other runs.
    await assert.rejects(
      () =>
        mounted.worker.request('snapshot.create', {
          kind: 'task',
          runId: 'run_r1',
          taskId: 'task_c',
          entityKind: 'bot',
          botName: 'alpha-bot'
        }),
      (err: unknown) => {
        const e = err as Error & { code?: string }
        return e.code === 'scope_not_found' || String(e.message).includes('未找到任务')
      }
    )

    // dispatch ctx_c belongs to run_r2; a stale runId=run_r1 must not resolve it from the global list.
    await assert.rejects(
      () =>
        mounted.worker.request('snapshot.create', {
          kind: 'dispatch',
          runId: 'run_r1',
          dispatchId: 'ctx_c',
          entityKind: 'bot',
          botName: 'alpha-bot'
        }),
      (err: unknown) => {
        const e = err as Error & { code?: string }
        return e.code === 'scope_not_found' || String(e.message).includes('未找到派发')
      }
    )

    // A stale requirement scope without specKey must not silently pick the only spec on the board.
    await assert.rejects(
      () =>
        mounted.worker.request('analysis.prepare' as never, {
          scope: { kind: 'requirement', entityKind: 'bot', botName: 'alpha-bot' },
          questionType: '综合复盘'
        } as never),
      (err: unknown) => {
        const e = err as Error & { code?: string }
        return e.code === 'invalid_params' || String(e.message).includes('需要 specKey')
      }
    )

    // A stale requirement id must not fall back to another or the only spec on the board.
    await assert.rejects(
      () =>
        mounted.worker.request('analysis.prepare' as never, {
          scope: { kind: 'requirement', specKey: 'acme/alpha#999', entityKind: 'bot', botName: 'alpha-bot' },
          questionType: '综合复盘'
        } as never),
      (err: unknown) => {
        const e = err as Error & { code?: string }
        return e.code === 'scope_not_found' || String(e.message).includes('未找到需求')
      }
    )
    const listed = await mounted.worker.request('analysis.chat.list', undefined)
    assert.equal(listed.records.length, 0)

    // The correct explicit scope still opens and freezes the intended target.
    const taskSnap = await mounted.worker.request('snapshot.create', {
      kind: 'task',
      runId: 'run_r2',
      taskId: 'task_c',
      entityKind: 'bot',
      botName: 'alpha-bot'
    })
    assert.equal(taskSnap.meta.scope.taskId, 'task_c')
    assert.equal(taskSnap.meta.scope.runId, 'run_r2')
    const dispatchSnap = await mounted.worker.request('snapshot.create', {
      kind: 'dispatch',
      runId: 'run_r2',
      dispatchId: 'ctx_c',
      entityKind: 'bot',
      botName: 'alpha-bot'
    })
    assert.equal(dispatchSnap.meta.scope.dispatchId, 'ctx_c')
    assert.deepEqual(dispatchSnap.meta.scope.dispatchIds, ['ctx_c'])
  } finally {
    await mounted.worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})
