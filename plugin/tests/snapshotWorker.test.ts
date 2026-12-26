import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { collectResponse } from './responseHarness.ts'
import { createWorkerRuntime, type WorkerRuntimeController } from '../src/worker.ts'
import type { SnapshotQueryResponse, SnapshotSummaryData, SnapshotTasksData, SnapshotTurnsData } from '../src/protocol.ts'

type SqliteDb = {
  exec(sql: string): void
  prepare(sql: string): { run(...args: unknown[]): unknown; get(...args: unknown[]): Record<string, unknown> | undefined; all(...args: unknown[]): Array<Record<string, unknown>> }
  close(): void
}
type SqliteMod = { DatabaseSync: new (path: string) => SqliteDb }

function getSqlite(): SqliteMod | null {
  const get = process.getBuiltinModule
  if (typeof get !== 'function') return null
  return (get('node:sqlite') as SqliteMod | undefined) ?? null
}

const CLI_PATH = fileURLToPath(new URL('../bin/specdag-query.mjs', import.meta.url))

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('node', [CLI_PATH, ...args], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
      resolve({ code, stdout: typeof stdout === 'string' ? stdout : '', stderr: typeof stderr === 'string' ? stderr : '' })
    })
  })
}

function fileHash(path: string): string {
  return createHash('sha256').update(readFileSync(path, 'utf8')).digest('hex')
}

const SECRET = 'sk-1234567890abcdefghij'
const LOCAL_PATH = '/Users/alice/private/repo/config.env'
const BODY = 'SOURCE_BODY_ONLY_SHOULD_NOT_BE_INDEXED'

async function mountSnapshotWorker(env: {
  root: string
  orcaDir: string
  claudeDir: string
  indexDir: string
  cli: { runJson<T>(args: string[]): Promise<T | null> }
  gh: { graphql(): Promise<unknown> }
}) {
  const runtimeHolder: { current: WorkerRuntimeController | null } = { current: null }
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
        queryIndexDir: env.indexDir,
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
      return runtimeHolder.current
    },
    deactivate() {
      runtimeHolder.current?.dispose()
    }
  }
  const worker = await mountWorker(customModule, { host })
  return { worker, host, runtimeHolder }
}

function seedSamples(root: string) {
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
  insRun.run('run_r1', 'Alpha R1 delivery', 'sess-coord', iso(at(9, 10)), iso(at(9, 50)))
  insRun.run('run_r2', 'Alpha R2 review', 'sess-coord', iso(at(9, 45)), iso(at(10, 15)))
  const insTask = oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  insTask.run('task_a', 'run_r1', null, `A 后端 ${SECRET} ${LOCAL_PATH}`, null, `${BODY} Bearer tok-1234567890abcdef ${LOCAL_PATH}`, 'completed', '[]', JSON.stringify({ subject: 'ok', body: `${BODY} ${LOCAL_PATH}` }), iso(at(9, 12)), iso(at(9, 45)))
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
  for (const sid of ['sid-worker-a', 'sid-worker-b', 'sid-worker-c', 'sid-worker-d', 'sess-coord']) {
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

  const claudeRows = (prefix: string, events: Array<{ id: string; at: number; input: number }>) =>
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
  writeFileSync(join(claudeDir, 'csid-sid-worker-a.jsonl'), claudeRows('wa', [{ id: 'wa', at: at(9, 20), input: 90000 }]), 'utf8')
  writeFileSync(join(claudeDir, 'csid-sid-worker-b.jsonl'), claudeRows('wb', [{ id: 'wb', at: at(9, 20), input: 50000 }]), 'utf8')
  writeFileSync(join(claudeDir, 'csid-sid-worker-c.jsonl'), claudeRows('wc', [{ id: 'wc', at: at(9, 50), input: 20000 }]), 'utf8')
  writeFileSync(join(claudeDir, 'csid-sid-worker-d.jsonl'), claudeRows('wd', [{ id: 'wd', at: at(10, 5), input: 10000 }]), 'utf8')
  writeFileSync(
    join(claudeDir, 'csid-sess-coord.jsonl'),
    claudeRows('coord', [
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
        return { repos: [{ id: 'repo1', displayName: 'alpha', gitRemoteIdentity: { canonicalKey: 'github.com/acme/alpha' } }] } as T
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { worktrees: [{ id: 'repo1::/work/alpha', repoId: 'repo1', displayName: 'alpha', branch: 'refs/heads/spec/100' }] } as T
      }
      return null
    }
  }
  const fakeGh = {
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
  return { root, orcaDir, claudeDir, indexDir, cli: fakeCli, gh: fakeGh, at, iso }
}

test('panel RPC and read-only CLI return the same fixed-scope data, stay read-only, page under 500 KiB and keep old revisions immutable', async () => {
  const sqlite = getSqlite()
  if (!sqlite) return
  const root = mkdtempSync(join(tmpdir(), 'specdag-snapshot-worker-'))
  try {
    const env = seedSamples(root)
    if (!env) return
    const mounted = await mountSnapshotWorker(env)
    try {
      const orchDb = join(env.orcaDir, 'orchestration.db')
      const sessionDb = join(env.orcaDir, 'agent-session-domain.db')
      const orchHashBefore = fileHash(orchDb)
      const sessionHashBefore = fileHash(sessionDb)

      const created = await mounted.worker.request('snapshot.create', {
        kind: 'requirement',
        specKey: 'acme/alpha#100',
        timezone: 'Asia/Shanghai'
      })
      assert.equal(created.meta.versions.revision, 1)
      assert.equal(created.meta.versions.schemaVersion, 1)
      assert.equal(created.meta.versions.rulesVersion, 'metrics-2026-12.v1')
      assert.ok(created.meta.versions.dataVersion.length > 0)
      assert.equal(created.meta.tz, 'Asia/Shanghai')
      assert.equal(typeof created.meta.asOf, 'number')
      assert.equal(created.meta.asOfIso, new Date(created.meta.asOf * 1000).toISOString())
      assert.ok(created.meta.dataAt.length > 0)
      assert.deepEqual(created.meta.scope.runIds, ['run_r1', 'run_r2'])
      assert.equal(created.index.available, true)
      assert.equal(created.index.compatible, true)
      assert.equal(created.index.location.includes(root), false)

      const snapshotId = created.meta.snapshotId
      const summary = (await mounted.worker.request('snapshot.query', {
        snapshotId,
        revision: 1,
        kind: 'summary'
      })) as SnapshotQueryResponse<SnapshotSummaryData>
      const s = summary.data
      assert.equal(s.tokens.workerTotal, 170000)
      assert.equal(s.tokens.coordinatorTotal, 30000)
      assert.equal(s.tokens.combinedTotal, 200000)
      assert.equal(s.tokens.coordinatorSharePct, 15)
      assert.equal(s.tokens.workerByRun.find((r) => r.runId === 'run_r1')?.total, 140000)
      assert.equal(s.tokens.workerByRun.find((r) => r.runId === 'run_r2')?.total, 30000)
      assert.equal(s.tokens.reworkTokens, 10000)
      assert.equal(s.tokens.reworkTokensPct, 5.9)
      assert.equal(s.execution.activeSec, 55 * 60)
      assert.equal(s.execution.dispatchSumSec, 75 * 60)
      assert.equal(s.execution.dispatchPeak, 2)
      assert.equal(s.execution.avgParallelism, 1.36)
      assert.equal(s.execution.reworkPct, 18.2)
      assert.equal(s.durations.durations.orchestration.durationSec, 60 * 60)
      assert.equal(s.durations.durations.execution.durationSec, 55 * 60)
      // No local acceptance/processing evidence in the simulated business DB: missing reasons are explicit.
      assert.equal(s.durations.durations.delivery.state, 'missing')
      assert.ok(s.missingReasons.some((r) => r.code.includes('delivery')))
      assert.ok(mounted.worker.posts.every((p) => Buffer.byteLength(JSON.stringify(p.payload ?? null), 'utf8') <= 200 * 1024))

      const tasks = (await mounted.worker.request('snapshot.query', {
        snapshotId,
        revision: 1,
        kind: 'tasks'
      })) as SnapshotQueryResponse<SnapshotTasksData>
      assert.equal(tasks.data.tasks.length, 4)
      const taskC = tasks.data.tasks.find((t) => t.taskId === 'task_c')!
      assert.deepEqual(
        taskC.deps.map((d) => [d.ref, d.resolved, d.crossRun]),
        [['task_a', true, true], ['task_b', true, true]]
      )
      const taskD = tasks.data.tasks.find((t) => t.taskId === 'task_d')!
      assert.equal(taskD.isRework, true)
      assert.equal(taskD.dispatches[0].tokens.total, 10000)

      const turns = (await mounted.worker.request('snapshot.query', {
        snapshotId,
        revision: 1,
        kind: 'turns'
      })) as SnapshotQueryResponse<SnapshotTurnsData>
      assert.equal(turns.page.total, 7)
      assert.equal(turns.data.turns.filter((t) => t.kind === 'worker').length, 4)
      assert.equal(turns.data.turns.filter((t) => t.kind === 'coordinator').length, 3)
      const dispatchTurns = (await mounted.worker.request('snapshot.query', {
        snapshotId,
        revision: 1,
        kind: 'turns',
        dispatchId: 'ctx_d'
      })) as SnapshotQueryResponse<SnapshotTurnsData>
      assert.equal(dispatchTurns.data.turns.length, 1)
      assert.equal(dispatchTurns.data.turns[0].total, 10000)

      // CLI output is byte-for-byte the same JSON envelope as the panel RPC for the same snapshot + revision.
      for (const kind of ['summary', 'tasks', 'turns'] as const) {
        const cli = await runCli([kind, '--index-dir', env.indexDir, '--snapshot', snapshotId, '--revision', '1'])
        assert.equal(cli.code, 0, cli.stderr || cli.stdout)
        const panelResponse = await mounted.worker.request('snapshot.query', { snapshotId, revision: 1, kind })
        assert.deepEqual(JSON.parse(cli.stdout), panelResponse)
      }
      const cliTurnsFiltered = await runCli([
        'usage',
        '--index-dir',
        env.indexDir,
        '--snapshot',
        snapshotId,
        '--revision',
        '1',
        '--dispatch',
        'ctx_d'
      ])
      assert.equal(cliTurnsFiltered.code, 0)
      assert.deepEqual(JSON.parse(cliTurnsFiltered.stdout), dispatchTurns)

      // Run, task and dispatch scopes resolve through the worker and stay aligned with the CLI.
      const runSnap = await mounted.worker.request('snapshot.create', {
        kind: 'run',
        runId: 'run_r2',
        timezone: 'Asia/Shanghai'
      })
      const runPanel = (await mounted.worker.request('snapshot.query', {
        snapshotId: runSnap.meta.snapshotId,
        revision: runSnap.meta.versions.revision,
        kind: 'summary'
      })) as SnapshotQueryResponse<SnapshotSummaryData>
      assert.equal(runPanel.data.tokens.workerTotal, 30000)
      assert.equal(runPanel.data.tokens.coordinatorTotal, 18000)
      assert.equal(runPanel.data.scope.kind, 'run')
      const runCliRes = await runCli([
        'summary',
        '--index-dir',
        env.indexDir,
        '--snapshot',
        runSnap.meta.snapshotId,
        '--revision',
        String(runSnap.meta.versions.revision)
      ])
      assert.equal(runCliRes.code, 0)
      assert.deepEqual(JSON.parse(runCliRes.stdout), runPanel)

      const taskSnap = await mounted.worker.request('snapshot.create', {
        kind: 'task',
        runId: 'run_r2',
        taskId: 'task_d',
        timezone: 'Asia/Shanghai'
      })
      const taskTurns = (await mounted.worker.request('snapshot.query', {
        snapshotId: taskSnap.meta.snapshotId,
        revision: taskSnap.meta.versions.revision,
        kind: 'turns'
      })) as SnapshotQueryResponse<SnapshotTurnsData>
      assert.equal(taskTurns.page.total, 1)
      assert.equal(taskTurns.data.turns[0].total, 10000)
      const taskTurnsCli = await runCli([
        'turns',
        '--index-dir',
        env.indexDir,
        '--snapshot',
        taskSnap.meta.snapshotId,
        '--revision',
        String(taskSnap.meta.versions.revision)
      ])
      assert.equal(taskTurnsCli.code, 0)
      assert.deepEqual(JSON.parse(taskTurnsCli.stdout), taskTurns)

      const dispatchSnap = await mounted.worker.request('snapshot.create', {
        kind: 'dispatch',
        runId: 'run_r2',
        dispatchId: 'ctx_c',
        timezone: 'Asia/Shanghai'
      })
      const dispatchSummary = (await mounted.worker.request('snapshot.query', {
        snapshotId: dispatchSnap.meta.snapshotId,
        revision: dispatchSnap.meta.versions.revision,
        kind: 'summary'
      })) as SnapshotQueryResponse<SnapshotSummaryData>
      assert.equal(dispatchSummary.data.tokens.workerTotal, 20000)
      assert.equal(dispatchSummary.data.scope.kind, 'dispatch')
      assert.deepEqual(dispatchSummary.data.scope.dispatchIds, ['ctx_c'])

      // Stale revision fails explicitly on both sides; old snapshot still returns old values.
      await assert.rejects(
        () => mounted.worker.request('snapshot.query', { snapshotId, revision: 5, kind: 'summary' }),
        (err: unknown) => String((err as Error).message).includes('不会静默改用新数据') || (err as { code?: string }).code === 'snapshot_version_mismatch'
      )
      const cliStale = await runCli(['summary', '--index-dir', env.indexDir, '--snapshot', snapshotId, '--revision', '5'])
      assert.equal(cliStale.code, 1)
      const staleErr = JSON.parse(cliStale.stdout) as { ok: boolean; error: { code: string; message: string } }
      assert.equal(staleErr.ok, false)
      assert.equal(staleErr.error.code, 'snapshot_version_mismatch')
      assert.ok(staleErr.error.message.includes('不会静默改用新数据'))

      // Source log append: new snapshot sees the new value; the old snapshot keeps the old result.
      appendFileSync(
        join(env.claudeDir, 'csid-sid-worker-a.jsonl'),
        JSON.stringify({
          type: 'assistant',
          requestId: 'req-wa2',
          timestamp: env.iso(env.at(9, 25)),
          message: { id: 'wa2', model: 'claude-m', usage: { input_tokens: 5000, output_tokens: 0, cache_read_input_tokens: 0 } }
        }) + '\n',
        'utf8'
      )
      const created2 = await mounted.worker.request('snapshot.create', {
        kind: 'requirement',
        specKey: 'acme/alpha#100',
        timezone: 'Asia/Shanghai'
      })
      assert.equal(created2.meta.versions.revision, 5)
      const summary2 = (await mounted.worker.request('snapshot.query', {
        snapshotId: created2.meta.snapshotId,
        revision: created2.meta.versions.revision,
        kind: 'summary'
      })) as SnapshotQueryResponse<SnapshotSummaryData>
      assert.equal(summary2.data.tokens.workerTotal, 175000)
      const oldStill = (await mounted.worker.request('snapshot.query', {
        snapshotId,
        revision: 1,
        kind: 'summary'
      })) as SnapshotQueryResponse<SnapshotSummaryData>
      assert.equal(oldStill.data.tokens.workerTotal, 170000)
      assert.equal(oldStill.meta.asOf, created.meta.asOf)
      const cliOld = await runCli(['summary', '--index-dir', env.indexDir, '--snapshot', snapshotId, '--revision', '1'])
      assert.equal(cliOld.code, 0)
      assert.equal((JSON.parse(cliOld.stdout) as SnapshotQueryResponse<SnapshotSummaryData>).data.tokens.workerTotal, 170000)

      // Half-line is ignored until the newline arrives.
      const workerFile = join(env.claudeDir, 'csid-sid-worker-a.jsonl')
      const halfLine = JSON.stringify({
        type: 'assistant',
        requestId: 'req-wa3',
        timestamp: env.iso(env.at(9, 30)),
        message: { id: 'wa3', model: 'claude-m', usage: { input_tokens: 5000, output_tokens: 0, cache_read_input_tokens: 0 } }
      })
      appendFileSync(workerFile, halfLine, 'utf8')
      const created3 = await mounted.worker.request('snapshot.create', {
        kind: 'requirement',
        specKey: 'acme/alpha#100',
        timezone: 'Asia/Shanghai'
      })
      const summary3 = (await mounted.worker.request('snapshot.query', {
        snapshotId: created3.meta.snapshotId,
        revision: created3.meta.versions.revision,
        kind: 'summary'
      })) as SnapshotQueryResponse<SnapshotSummaryData>
      assert.equal(summary3.data.tokens.workerTotal, 175000)
      appendFileSync(workerFile, '\n', 'utf8')
      const created4 = await mounted.worker.request('snapshot.create', {
        kind: 'requirement',
        specKey: 'acme/alpha#100',
        timezone: 'Asia/Shanghai'
      })
      const summary4 = (await mounted.worker.request('snapshot.query', {
        snapshotId: created4.meta.snapshotId,
        revision: created4.meta.versions.revision,
        kind: 'summary'
      })) as SnapshotQueryResponse<SnapshotSummaryData>
      assert.equal(summary4.data.tokens.workerTotal, 180000)

      // Replaying the same log content does not double-count.
      const replayed = readFileSync(workerFile, 'utf8')
      writeFileSync(workerFile, replayed, 'utf8')
      const created5 = await mounted.worker.request('snapshot.create', {
        kind: 'requirement',
        specKey: 'acme/alpha#100',
        timezone: 'Asia/Shanghai'
      })
      const summary5 = (await mounted.worker.request('snapshot.query', {
        snapshotId: created5.meta.snapshotId,
        revision: created5.meta.versions.revision,
        kind: 'summary'
      })) as SnapshotQueryResponse<SnapshotSummaryData>
      assert.equal(summary5.data.tokens.workerTotal, 180000)

      // Truncation replaces the old events instead of keeping removed usage.
      writeFileSync(
        workerFile,
        JSON.stringify({
          type: 'assistant',
          requestId: 'req-wa',
          timestamp: env.iso(env.at(9, 20)),
          message: { id: 'wa', model: 'claude-m', usage: { input_tokens: 90000, output_tokens: 0, cache_read_input_tokens: 0 } }
        }) + '\n',
        'utf8'
      )
      const created6 = await mounted.worker.request('snapshot.create', {
        kind: 'requirement',
        specKey: 'acme/alpha#100',
        timezone: 'Asia/Shanghai'
      })
      const summary6 = (await mounted.worker.request('snapshot.query', {
        snapshotId: created6.meta.snapshotId,
        revision: created6.meta.versions.revision,
        kind: 'summary'
      })) as SnapshotQueryResponse<SnapshotSummaryData>
      assert.equal(summary6.data.tokens.workerTotal, 170000)

      // Explicit rebuild clears derived snapshots; old ids fail explicitly, new build matches values.
      const rebuilt = await mounted.worker.request('snapshot.rebuild', undefined)
      assert.equal(rebuilt.ok, true)
      assert.ok(rebuilt.clearedSnapshots >= 9)
      await assert.rejects(
        () => mounted.worker.request('snapshot.query', { snapshotId, revision: 1, kind: 'summary' }),
        (err: unknown) => String((err as Error).message).includes('不会静默改用新数据') || (err as { code?: string }).code === 'snapshot_not_found'
      )
      const cliGone = await runCli(['summary', '--index-dir', env.indexDir, '--snapshot', snapshotId, '--revision', '1'])
      assert.equal(cliGone.code, 1)
      assert.equal((JSON.parse(cliGone.stdout) as { error: { code: string } }).error.code, 'snapshot_not_found')
      const rebuiltSnap = await mounted.worker.request('snapshot.create', {
        kind: 'requirement',
        specKey: 'acme/alpha#100',
        timezone: 'Asia/Shanghai'
      })
      const rebuiltSummary = (await mounted.worker.request('snapshot.query', {
        snapshotId: rebuiltSnap.meta.snapshotId,
        revision: rebuiltSnap.meta.versions.revision,
        kind: 'summary'
      })) as SnapshotQueryResponse<SnapshotSummaryData>
      assert.equal(rebuiltSummary.data.tokens.workerTotal, 170000)
      assert.equal(rebuiltSummary.data.tokens.coordinatorTotal, 30000)

      // Index contents stay free of task bodies, secrets and absolute paths.
      const rawIndex = readFileSync(join(env.indexDir, 'specdag-index.sqlite'), 'utf8')
      assert.equal(rawIndex.includes(SECRET), false)
      assert.equal(rawIndex.includes(LOCAL_PATH), false)
      assert.equal(rawIndex.includes(BODY), false)
      assert.equal(rawIndex.includes('tok-1234567890abcdef'), false)
      // Business databases remain strictly read-only: identical content hash after all operations.
      assert.equal(fileHash(orchDb), orchHashBefore)
      assert.equal(fileHash(sessionDb), sessionHashBefore)

      // Large per-turn dataset paginates under the 500 KiB panel response budget; all pages reconcile.
      const bigLines: string[] = []
      for (let i = 0; i < 2400; i += 1) {
        bigLines.push(
          JSON.stringify({
            type: 'assistant',
            requestId: `req-big-${i}`,
            timestamp: env.iso(env.at(10, 0) + i),
            message: { id: `big-${i}`, model: 'claude-m', usage: { input_tokens: 1, output_tokens: 0, cache_read_input_tokens: 0 } }
          })
        )
      }
      appendFileSync(workerFile, bigLines.join('\n') + '\n', 'utf8')
      const bigSnap = await mounted.worker.request('snapshot.create', {
        kind: 'requirement',
        specKey: 'acme/alpha#100',
        timezone: 'Asia/Shanghai'
      })
      const panelFirst = (await mounted.worker.request('snapshot.query', {
        snapshotId: bigSnap.meta.snapshotId,
        revision: bigSnap.meta.versions.revision,
        kind: 'turns',
        limit: 5000
      })) as SnapshotQueryResponse<SnapshotTurnsData>
      assert.equal(panelFirst.page.total, 7 + 2400)
      assert.equal(panelFirst.page.hasMore, true)
      assert.equal(panelFirst.page.paged, true)
      assert.ok(panelFirst.page.bytes <= 500 * 1024)
      assert.ok(Buffer.byteLength(JSON.stringify(panelFirst), 'utf8') <= 500 * 1024)
      assert.ok(panelFirst.page.note?.includes('分页'))
      const cliFirst = await runCli([
        'turns',
        '--index-dir',
        env.indexDir,
        '--snapshot',
        bigSnap.meta.snapshotId,
        '--revision',
        String(bigSnap.meta.versions.revision),
        '--limit',
        '5000'
      ])
      assert.equal(cliFirst.code, 0)
      assert.deepEqual(JSON.parse(cliFirst.stdout), panelFirst)
      let seen = panelFirst.data.turns.length
      let cursor = panelFirst.page.nextCursor
      let pages = 1
      while (cursor) {
        const pageRes = (await mounted.worker.request('snapshot.query', {
          snapshotId: bigSnap.meta.snapshotId,
          revision: bigSnap.meta.versions.revision,
          kind: 'turns',
          limit: 5000,
          cursor
        })) as SnapshotQueryResponse<SnapshotTurnsData>
        assert.ok(pageRes.page.bytes <= 500 * 1024)
        seen += pageRes.data.turns.length
        cursor = pageRes.page.nextCursor
        pages += 1
        assert.ok(pages < 20)
      }
      assert.equal(seen, 7 + 2400)

      // Push budget: any panel push stays ≤ 200 KiB.
      await mounted.worker.request('panel.hello', { surface: 'panel' })
      await mounted.worker.request('sync.refresh', {
        scope: 'all',
        entityKind: 'bot',
        botName: 'alpha-bot',
        mode: 'spec'
      })
      assert.ok(mounted.worker.posts.length > 0)
      for (const post of mounted.worker.posts) {
        assert.ok(Buffer.byteLength(JSON.stringify(post.payload ?? null), 'utf8') <= 200 * 1024)
      }

      // Incompatible index version gives an initialization hint and refuses reads/writes explicitly.
      const db = new sqlite.DatabaseSync(join(env.indexDir, 'specdag-index.sqlite'))
      db.prepare("UPDATE meta SET value = '99' WHERE key = 'schema_version'").run()
      db.close()
      const badStatus = await mounted.worker.request('snapshot.status', undefined)
      assert.equal(badStatus.compatible, false)
      assert.equal(badStatus.schemaVersion, 99)
      assert.ok(badStatus.hint?.includes('不兼容'))
      assert.ok(badStatus.hint?.includes('初始化'))
      await assert.rejects(
        () =>
          mounted.worker.request('snapshot.create', {
            kind: 'requirement',
            specKey: 'acme/alpha#100'
          }),
        (err: unknown) =>
          String((err as Error).message).includes('索引版本不兼容') || (err as { code?: string }).code === 'index_version_incompatible'
      )
      const cliIncompatible = await runCli([
        'summary',
        '--index-dir',
        env.indexDir,
        '--snapshot',
        bigSnap.meta.snapshotId,
        '--revision',
        String(bigSnap.meta.versions.revision)
      ])
      assert.equal(cliIncompatible.code, 1)
      const incompatErr = JSON.parse(cliIncompatible.stdout) as { error: { code: string; hint?: string } }
      assert.equal(incompatErr.error.code, 'index_version_incompatible')
      assert.ok(incompatErr.error.hint?.includes('初始化'))
      const reinitialized = await mounted.worker.request('snapshot.initialize', undefined)
      assert.equal(reinitialized.compatible, true)
      assert.equal(reinitialized.schemaVersion, 1)
      assert.deepEqual(mounted.worker.refusals, [])
    } finally {
      await mounted.worker.deactivate()
      mounted.runtimeHolder.current?.dispose()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('单任务超过 500 KiB 时仍可复查用量并准备完整分析', async () => {
  if (!getSqlite()) return
  const root = mkdtempSync(join(tmpdir(), 'specdag-large-task-'))
  const env = seedSamples(root)!
  const rows = Array.from({ length: 5600 }, (_, i) => JSON.stringify({
    type: 'assistant', requestId: 'large-' + i, timestamp: env.iso(env.at(9, 20) + i / 10),
    message: { id: 'msg-' + i, model: 'claude-m', usage: { input_tokens: 1, output_tokens: 0 } }
  }))
  appendFileSync(join(env.claudeDir, 'csid-sid-worker-a.jsonl'), rows.join('\n') + '\n')
  const { worker } = await mountSnapshotWorker(env)
  try {
    const scope = { kind: 'requirement', specKey: 'acme/alpha#100' } as const
    const caller = { panel: 'spec-dag' }
    const { meta } = await worker.request('snapshot.create', scope, caller)
    const page = await worker.request('snapshot.query', { snapshotId: meta.snapshotId, revision: meta.versions.revision, kind: 'tasks' }, caller)
    const result = await collectResponse(worker, page) as SnapshotQueryResponse<SnapshotTasksData>
    assert.equal(result.data.tasks[0].dispatches[0].tokenEvents?.length, 5601)
    assert.equal(result.page.nextCursor, 'o:1')
    const prepared = await worker.request('analysis.prepare', { scope, questionType: '综合复盘' }, caller)
    assert.match(prepared.summary, /共 4 个/)
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})
