import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { collectResponse } from './responseHarness.ts'
import { createWorkerRuntime, type WorkerRuntimeController } from '../src/worker.ts'

type SqliteDb = {
  exec(sql: string): void
  prepare(sql: string): { run(...args: unknown[]): void }
  close(): void
}
type SqliteMod = { DatabaseSync: new (path: string) => SqliteDb }

function getSqlite(): SqliteMod | null {
  const get = process.getBuiltinModule
  if (typeof get !== 'function') return null
  return (get('node:sqlite') as SqliteMod | undefined) ?? null
}

function fileHash(path: string): string {
  return createHash('sha256').update(readFileSync(path, 'utf8')).digest('hex')
}

function seedOverviewEnv(root: string) {
  const sqlite = getSqlite()
  if (!sqlite) return null
  const orcaDir = join(root, 'orca')
  const claudeDir = join(root, 'claude', 'p')
  mkdirSync(orcaDir, { recursive: true })
  mkdirSync(claudeDir, { recursive: true })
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
  insRun.run('run_r1', 'Alpha R1 delivery', 'sess-coord', iso(at(9, 10)), iso(at(9, 50)))
  insRun.run('run_r2', 'Alpha R2 review', 'sess-coord', iso(at(9, 45)), iso(at(10, 15)))
  insRun.run('run_local', 'Local-only delivery', null, iso(at(10, 20)), iso(at(10, 40)))
  const insTask = oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  insTask.run('task_a', 'run_r1', null, 'A 后端', null, 'Spec #100', 'completed', '[]', 'ok', iso(at(9, 12)), iso(at(9, 45)))
  insTask.run('task_b', 'run_r1', null, 'B 前端', null, 'Spec #100', 'completed', '[]', 'ok', iso(at(9, 12)), iso(at(9, 35)))
  insTask.run('task_c', 'run_r2', null, 'C 审查', null, 'Spec #100', 'completed', '["task_a","task_b"]', 'ok', iso(at(9, 44)), iso(at(10, 0)))
  insTask.run('task_d', 'run_r2', null, 'D 权限修复', null, 'Spec #100', 'completed', '["task_c"]', 'ok', iso(at(9, 58)), iso(at(10, 10)))
  insTask.run('task_l1', 'run_local', null, 'Local task', null, 'Local work', 'completed', '[]', 'ok', iso(at(10, 22)), iso(at(10, 38)))
  const insDisp = oconn.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  insDisp.run('ctx_a', 'run_r1', 'task_a', 'sid-worker-a', null, 'completed', iso(at(9, 15)), iso(at(9, 45)), null, null, null)
  insDisp.run('ctx_b', 'run_r1', 'task_b', 'sid-worker-b', null, 'completed', iso(at(9, 15)), iso(at(9, 35)), null, null, null)
  insDisp.run('ctx_c', 'run_r2', 'task_c', 'sid-worker-c', null, 'completed', iso(at(9, 45)), iso(at(10, 0)), null, null, null)
  insDisp.run('ctx_d', 'run_r2', 'task_d', 'sid-worker-d', null, 'completed', iso(at(10, 0)), iso(at(10, 10)), null, null, null)
  insDisp.run('ctx_l1', 'run_local', 'task_l1', 'sid-local', null, 'completed', iso(at(10, 22)), iso(at(10, 38)), null, null, null)
  const insWd = oconn.prepare('INSERT INTO worker_dispatches VALUES (?,?,?,?,?)')
  for (const id of ['ctx_a', 'ctx_b', 'ctx_c', 'ctx_d']) {
    insWd.run(id, `repo1::/masked/wt-${id}`, `term-${id}`, null, iso(at(9, 10)))
    oconn.prepare('INSERT INTO worker_dock_facts VALUES (?,?)').run(id, 'claude-m')
  }
  insWd.run('ctx_l1', 'repo2::/masked/wt-local', 'term-l1', null, iso(at(10, 20)))
  oconn.prepare('INSERT INTO worker_dock_facts VALUES (?,?)').run('ctx_l1', 'claude-m')
  oconn.close()

  const sconn = new sqlite.DatabaseSync(join(orcaDir, 'agent-session-domain.db'))
  sconn.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
  const insSession = sconn.prepare('INSERT INTO agent_session_records VALUES (?,?)')
  for (const sid of ['sid-worker-a', 'sid-worker-b', 'sid-worker-c', 'sid-worker-d', 'sess-coord', 'sid-local']) {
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
  writeFileSync(join(claudeDir, 'csid-sid-local.jsonl'), claudeRows([{ id: 'wl', at: at(10, 30), input: 5000 }]), 'utf8')
  writeFileSync(
    join(claudeDir, 'csid-sess-coord.jsonl'),
    claudeRows([
      { id: 'coord-1', at: at(9, 20), input: 12000 },
      { id: 'coord-2', at: at(9, 55), input: 10000 },
      { id: 'coord-3', at: at(10, 5), input: 8000 }
    ]),
    'utf8'
  )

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
              chat: { id: 'sess-coord', kind: 'chat' },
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
        return {
          agents: [
            {
              orcaSessionId: 'sess-coord',
              worktreeId: 'repo1::/work/alpha',
              workspace: 'alpha-bot',
              repo: 'alpha',
              state: 'working',
              title: 'Spec 协调会话',
              agent: 'claude',
              updatedAt: iso(at(10, 15))
            }
          ]
        } as T
      }
      if (args[0] === 'repo' && args[1] === 'list') {
        return {
          repos: [
            { id: 'repo1', displayName: 'alpha', gitRemoteIdentity: { canonicalKey: 'github.com/acme/alpha' } },
            { id: 'repo2', displayName: 'local-only', gitRemoteIdentity: null }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          worktrees: [
            { id: 'repo1::/work/alpha', repoId: 'repo1', displayName: 'alpha', branch: 'refs/heads/spec/100' },
            { id: 'repo2::/masked/wt-local', repoId: 'repo2', displayName: 'local', branch: 'refs/heads/main' }
          ]
        } as T
      }
      return null
    }
  }

  const ghState = { fail: false }
  const fakeGh = {
    async graphql(): Promise<unknown> {
      if (ghState.fail) throw new Error('network unreachable')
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

  return { root, orcaDir, claudeDir, cli: fakeCli, gh: fakeGh, ghState, at, iso }
}

test('worker overview.load exposes project facts for bot and local-only project without invoking a model', async () => {
  const root = mkdtempSync(join(tmpdir(), 'specdag-overview-worker-'))
  const env = seedOverviewEnv(root)
  if (!env) {
    rmSync(root, { recursive: true, force: true })
    return
  }
  const analysisCalls: string[][] = []
  const runtimeHolder: { current: WorkerRuntimeController | null } = { current: null }
  try {
    const host = mockHost({
      capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write', 'agent:read'],
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'agents.list': { agents: [] }
      }
    })
    const customModule = {
      default(orca: OrcaWorkerApi) {
        runtimeHolder.current = createWorkerRuntime(orca, {
          orcaAppDir: env.orcaDir,
          cli: env.cli,
          gh: env.gh,
          analysisCli: {
            available: true,
            discovery: 'spy',
            run: async (args: string[]) => {
              analysisCalls.push(args)
              return { exitCode: 0, stdout: '', stderr: '' }
            }
          },
          tailerEnv: {
            orcaAppDir: env.orcaDir,
            claudeRoot: join(root, 'claude'),
            codexBase: join(root, 'codex'),
            agyCliRoot: join(root, 'agy'),
            ompBase: join(root, 'omp')
          },
          gitRunner: async () => 'abc1234',
          watchDebounceMs: 40,
          idleTeardownMs: 40
        })
        return runtimeHolder.current
      },
      deactivate() {
        runtimeHolder.current?.dispose()
      }
    }
    const worker = await mountWorker(customModule, { host })
    try {
      const orchDb = join(env.orcaDir, 'orchestration.db')
      const sessionDb = join(env.orcaDir, 'agent-session-domain.db')
      const orchHashBefore = fileHash(orchDb)
      const sessionHashBefore = fileHash(sessionDb)

      const projects = await worker.request('projects.list', undefined)
      assert.equal(projects.bots[0].name, 'alpha-bot')
      assert.ok((projects.projects || []).some((p) => p.projectKey === 'repo2' && p.githubMode === 'none'))

      const botOverview = await worker.request('overview.load', {
        entityKind: 'bot',
        botName: 'alpha-bot',
        range: 'all',
        timezone: 'UTC'
      })
      assert.equal(botOverview.entityKind, 'bot')
      assert.equal(botOverview.botName, 'alpha-bot')
      assert.equal(botOverview.githubMode, 'repo')
      assert.equal(botOverview.timezone, 'UTC')
      assert.equal(botOverview.range, 'all')
      assert.equal(botOverview.summary.specCount, 1)
      assert.equal(botOverview.summary.workerTokens, 170000)
      assert.equal(botOverview.summary.coordinatorTokens, 30000)
      assert.equal(botOverview.summary.reworkTokens, 10000)
      assert.equal(botOverview.summary.reworkSec, 10 * 60)
      assert.equal(botOverview.summary.reworkPct, 18.2)
      assert.equal(botOverview.summary.activeSec, 55 * 60)
      assert.equal(botOverview.summary.dispatchSumSec, 75 * 60)
      assert.equal(botOverview.summary.coverage.state, 'complete')
      assert.equal(botOverview.requirements.length, 1)
      const req = botOverview.requirements[0]
      assert.equal(req.specKey, 'acme/alpha#100')
      assert.equal(req.currentRunId, 'run_r2')
      assert.deepEqual(req.historicalRunIds, ['run_r1'])
      assert.equal(req.workerTokens, 170000)
      assert.equal(req.coordinatorTokens, 30000)
      assert.equal(req.reworkTokens, 10000)
      assert.equal(req.deliveryState, 'missing')
      assert.ok(botOverview.hints.some((h) => h.kind === 'rework'))
      assert.ok(botOverview.hints.some((h) => h.kind === 'token_top' && h.specKey === 'acme/alpha#100'))
      assert.ok(botOverview.trend.some((p) => p.key === '2026-12-25' && p.tokens === 170000))
      assert.equal(botOverview.rankings.tokens.items[0].specKey, 'acme/alpha#100')
      assert.equal(botOverview.rankings.tokens.items[0].value, 170000)
      assert.equal(botOverview.rankings.repeated.items[0].specKey, 'acme/alpha#100')
      assert.ok(botOverview.rankings.repeated.note.includes('不直接判为浪费'))
      assert.ok(botOverview.rankings.duration.scopeLabel.includes('1 个需求'))

      const pb = botOverview.peerBenchmarks
      assert.ok(pb)
      assert.equal(pb.absolute.metric, 'peer_absolute')
      assert.equal(pb.deviation.metric, 'peer_deviation')
      assert.ok(pb.statsVersion.includes('peer-baseline'))
      assert.ok(pb.scopeLabel.includes('alpha-bot'))
      assert.ok(pb.scopeLabel.includes('全部'))
      assert.ok(pb.filterRules.some((r) => r.includes('统计版本')))
      assert.ok(pb.filterRules.some((r) => r.includes('待定')))
      assert.equal(pb.pendingEvents, 0)
      assert.equal(pb.absolute.items[0].taskId, 'task_a')
      assert.equal(pb.absolute.items[0].tokens, 90000)
      assert.equal(pb.absolute.items[0].rank, 1)
      assert.equal(pb.absolute.items[0].value, 90000)
      const unclassified = pb.groups.find((g) => g.taskType === 'unclassified')
      assert.ok(unclassified)
      assert.equal(unclassified!.sampleCount, 3)
      assert.equal(unclassified!.missingCount, 0)
      assert.equal(unclassified!.median, 50000)
      assert.equal(unclassified!.p90, 90000)
      assert.equal(unclassified!.sufficient, true)
      assert.equal(unclassified!.samples.length, 3)
      assert.ok(unclassified!.samples.some((s) => s.taskId === 'task_c' && s.tokens === 20000 && s.included))
      const reworkFix = pb.groups.find((g) => g.taskType === 'rework_fix')
      assert.ok(reworkFix)
      assert.equal(reworkFix!.sampleCount, 1)
      assert.ok(reworkFix!.limitKinds.includes('insufficient_samples'))
      const dItem = pb.deviation.items.find((i) => i.taskId === 'task_d')
      assert.equal(dItem?.tokens, 10000)
      assert.equal(dItem?.deviationPct, null)
      assert.equal(dItem?.limited, true)
      assert.ok(pb.deviation.items.every((i) => i.deviationPct === null || i.value === i.deviationPct))
      assert.ok(Buffer.byteLength(JSON.stringify(botOverview), 'utf8') < 500 * 1024)

      const projectOverview = await worker.request('overview.load', {
        entityKind: 'project',
        projectKey: 'repo2',
        range: 'all',
        timezone: 'UTC'
      })
      assert.equal(projectOverview.entityKind, 'project')
      assert.equal(projectOverview.projectKey, 'repo2')
      assert.equal(projectOverview.githubMode, 'none')
      assert.equal(projectOverview.summary.specCount, 1)
      assert.equal(projectOverview.summary.workerTokens, 5000)
      assert.equal(projectOverview.requirements.length, 1)
      assert.equal(projectOverview.requirements[0].specKey, 'run-run_local')
      assert.equal(projectOverview.requirements[0].currentRunId, 'run_local')
      assert.equal(projectOverview.requirements[0].workerTokens, 5000)
      assert.ok(projectOverview.hints.some((h) => h.kind === 'local_mode'))
      assert.ok(projectOverview.states.includes('ready'))
      const localPb = projectOverview.peerBenchmarks
      assert.equal(localPb.absolute.items[0].taskId, 'task_l1')
      assert.equal(localPb.absolute.items[0].tokens, 5000)
      const localGroup = localPb.groups.find((g) => g.taskType === 'unclassified')
      assert.ok(localGroup)
      assert.equal(localGroup!.sampleCount, 1)
      assert.ok(localGroup!.limitKinds.includes('insufficient_samples'))
      assert.equal(localPb.deviation.items[0].deviationPct, null)
      const localRun = projectOverview.runs.find((r) => r.id === 'run_local')
      assert.ok(localRun)
      assert.deepEqual(localRun!.linkedSpecKeys, ['run-run_local'])

      // When GitHub is unreachable, previously cached graph data stays available and is marked offline cache.
      env.ghState.fail = true
      const offlineOverview = await worker.request('overview.load', {
        entityKind: 'bot',
        botName: 'alpha-bot',
        range: 'all',
        timezone: 'UTC',
        forceRefresh: true
      })
      assert.ok(offlineOverview.states.includes('offline_cache'))
      assert.equal(offlineOverview.offlineCache.active, true)
      assert.equal(offlineOverview.summary.workerTokens, 170000)
      assert.equal(offlineOverview.requirements.length, 1)
      assert.ok(offlineOverview.hints.some((h) => h.kind === 'offline_cache'))
      env.ghState.fail = false

      // Refresh keeps the same local-only path and never launches an analysis chat.
      await worker.request('sync.refresh', {
        scope: 'all',
        entityKind: 'bot',
        botName: 'alpha-bot',
        mode: 'spec'
      })
      const refreshed = await worker.request('overview.load', {
        entityKind: 'bot',
        botName: 'alpha-bot',
        range: '7d',
        timezone: 'UTC'
      })
      assert.equal(refreshed.summary.workerTokens, 170000)
      assert.equal(analysisCalls.length, 0)
      assert.equal(fileHash(orchDb), orchHashBefore)
      assert.equal(fileHash(sessionDb), sessionHashBefore)
      assert.ok(worker.posts.every((p) => Buffer.byteLength(JSON.stringify(p.payload ?? null), 'utf8') <= 200 * 1024))
    } finally {
      await worker.deactivate()
    }
  } finally {
    runtimeHolder.current?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('大项目的总览按响应预算传输，保留所有排行和样本', async () => {
  const root = mkdtempSync(join(tmpdir(), 'specdag-large-overview-'))
  const env = seedOverviewEnv(root)
  if (!env) {
    rmSync(root, { recursive: true, force: true })
    return
  }
  const db = new (getSqlite()!.DatabaseSync)(join(env.orcaDir, 'orchestration.db'))
  db.exec('BEGIN')
  const task = db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  const dispatch = db.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  for (let i = 0; i < 540; i++) {
    const start = env.iso(env.at(9, 15) + i)
    const end = env.iso(env.at(9, 15) + i + 1)
    task.run('task_large_' + i, 'run_r1', null, '多字节标题 🚀 ' + i, null, 'Spec #100', 'completed', '[]', 'ok', start, end)
    dispatch.run('dispatch_large_' + i, 'run_r1', 'task_large_' + i, 'session_' + i, null, 'completed', start, end, null, null, null)
  }
  db.exec('COMMIT')
  db.close()
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write', 'agent:read'],
    results: { 'workspace.list': { workspaces: [], truncated: false }, 'agents.list': { agents: [] } }
  })
  const worker = await mountWorker({
    default(orca: OrcaWorkerApi) {
      return createWorkerRuntime(orca, {
        orcaAppDir: env.orcaDir, cli: env.cli, gh: env.gh, gitRunner: async () => 'abc1234',
        tailerEnv: { orcaAppDir: env.orcaDir, claudeRoot: join(root, 'claude'), codexBase: join(root, 'codex'), agyCliRoot: join(root, 'agy'), ompBase: join(root, 'omp') }
      })
    }
  }, { host })
  try {
    const value = await worker.request('overview.load', { entityKind: 'bot', botName: 'alpha-bot', range: 'all' }, { panel: 'spec-dag' })
    const overview = await collectResponse(worker, value)
    assert.ok(Buffer.byteLength(JSON.stringify(overview)) > 1024 * 1024)
    assert.equal(overview.summary.workerTokens, 170000)
    const peers = overview.peerBenchmarks
    assert.equal(peers.groups.flatMap(g => g.samples).length, 544)
    for (const ranking of [peers.absolute, peers.deviation]) {
      assert.equal(new Set(ranking.items.map(row => row.taskId)).size, 544)
      assert.equal(ranking.items.find(row => row.taskId === 'task_large_539')?.title, '多字节标题 🚀 539')
    }
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})
