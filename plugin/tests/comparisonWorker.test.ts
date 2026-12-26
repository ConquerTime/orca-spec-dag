import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createWorkerRuntime, type WorkerRuntimeController } from '../src/worker.ts'
import type { ComparisonPayload, SnapshotCreateResponse } from '../src/protocol.ts'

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

function seedComparisonEnv(root: string) {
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
  insRun.run('run_r1', 'Alpha R1 baseline', 'sess-coord', iso(at(9, 0)), iso(at(9, 50)))
  insRun.run('run_r2', 'Alpha R2 optimized', 'sess-coord', iso(at(9, 50)), iso(at(10, 20)))
  const insTask = oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  const insDisp = oconn.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  const insWd = oconn.prepare('INSERT INTO worker_dispatches VALUES (?,?,?,?,?)')
  const insDock = oconn.prepare('INSERT INTO worker_dock_facts VALUES (?,?)')
  const defs: Array<{
    runId: string
    taskId: string
    dispatchId: string
    title: string
    status: string
    start: number
    end: number
    tokens: number
  }> = [
    { runId: 'run_r1', taskId: 'task_a1', dispatchId: 'ctx_a1', title: '#1@dev 基线任务一', status: 'completed', start: at(9, 15), end: at(9, 25), tokens: 1000 },
    { runId: 'run_r1', taskId: 'task_a2', dispatchId: 'ctx_a2', title: '#2@dev 基线任务二', status: 'completed', start: at(9, 15), end: at(9, 35), tokens: 2000 },
    { runId: 'run_r1', taskId: 'task_a3', dispatchId: 'ctx_a3', title: '#3@dev 基线任务三', status: 'completed', start: at(9, 15), end: at(9, 45), tokens: 3000 },
    { runId: 'run_r2', taskId: 'task_b1', dispatchId: 'ctx_b1', title: '#4@review 优化任务一', status: 'failed', start: at(10, 0), end: at(10, 2), tokens: 300 },
    { runId: 'run_r2', taskId: 'task_b2', dispatchId: 'ctx_b2', title: '#5@review 优化任务二', status: 'failed', start: at(10, 0), end: at(10, 3), tokens: 400 },
    { runId: 'run_r2', taskId: 'task_b3', dispatchId: 'ctx_b3', title: '#6@review 优化任务三', status: 'failed', start: at(10, 0), end: at(10, 4), tokens: 500 }
  ]
  for (const def of defs) {
    insTask.run(
      def.taskId,
      def.runId,
      null,
      def.title,
      null,
      'Spec #100',
      def.status,
      '["task_missing_dep"]',
      'ok',
      iso(def.start - 120),
      iso(def.end)
    )
    insDisp.run(def.dispatchId, def.runId, def.taskId, `sid-${def.taskId}`, null, def.status, iso(def.start), iso(def.end), null, null, null)
    insWd.run(def.dispatchId, `repo1::/work/alpha-${def.dispatchId}`, `term-${def.dispatchId}`, null, iso(def.start - 60))
    insDock.run(def.dispatchId, 'claude-m')
  }
  oconn.close()

  const sconn = new sqlite.DatabaseSync(join(orcaDir, 'agent-session-domain.db'))
  sconn.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
  const insSession = sconn.prepare('INSERT INTO agent_session_records VALUES (?,?)')
  for (const def of defs) {
    insSession.run(
      `sid-${def.taskId}`,
      JSON.stringify({
        provider: 'claude',
        options: { model: 'claude-m' },
        providerHandleChain: [{ handle: { sessionId: `csid-sid-${def.taskId}` } }]
      })
    )
  }
  insSession.run(
    'sess-coord',
    JSON.stringify({
      provider: 'claude',
      options: { model: 'claude-m' },
      providerHandleChain: [{ handle: { sessionId: 'csid-sess-coord' } }]
    })
  )
  sconn.close()

  for (const def of defs) {
    const mid = Math.round((def.start + def.end) / 2)
    const row = JSON.stringify({
      type: 'assistant',
      requestId: `req-${def.dispatchId}`,
      timestamp: iso(mid),
      message: {
        id: `msg-${def.dispatchId}`,
        model: 'claude-m',
        usage: { input_tokens: def.tokens, output_tokens: 0, cache_read_input_tokens: 0 }
      }
    })
    writeFileSync(join(claudeDir, `csid-sid-${def.taskId}.jsonl`), row + '\n', 'utf8')
  }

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
                { kind: 'dispatch', ref: 'ctx_a1' },
                { kind: 'dispatch', ref: 'ctx_b1' }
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

async function mountComparisonWorker(env: NonNullable<ReturnType<typeof seedComparisonEnv>>) {
  const analysisCalls: string[][] = []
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
          claudeRoot: join(env.root, 'claude'),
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
  return { worker, analysisCalls, runtimeHolder }
}

const EMPTY_FILTER = {
  windowStart: null,
  windowEnd: null,
  models: [],
  agents: [],
  strategies: [],
  taskKeys: [],
  taskTypes: []
}

test('worker comparison.load compares two time windows and CLI compare reproduces the same groups read-only', async () => {
  const root = mkdtempSync(join(tmpdir(), 'specdag-comparison-worker-'))
  const env = seedComparisonEnv(root)
  if (!env) {
    rmSync(root, { recursive: true, force: true })
    return
  }
  const { worker, analysisCalls, runtimeHolder } = await mountComparisonWorker(env)
  try {
    const orchDb = join(env.orcaDir, 'orchestration.db')
    const sessionDb = join(env.orcaDir, 'agent-session-domain.db')
    const orchHashBefore = fileHash(orchDb)
    const sessionHashBefore = fileHash(sessionDb)

    const input = {
      entityKind: 'bot' as const,
      botName: 'alpha-bot',
      timezone: 'UTC',
      groupA: {
        label: '优化前',
        filter: { ...EMPTY_FILTER, windowStart: env.at(9, 0), windowEnd: env.at(10, 0) }
      },
      groupB: {
        label: '优化后',
        filter: { ...EMPTY_FILTER, windowStart: env.at(10, 0), windowEnd: env.at(11, 0) }
      }
    }
    const payload = await worker.request('comparison.load', input)
    assert.equal(payload.groups.A.sampleCount, 3)
    assert.equal(payload.groups.A.includedCount, 3)
    assert.deepEqual(payload.groups.A.samples.map((s) => s.taskId).sort(), ['task_a1', 'task_a2', 'task_a3'])
    assert.equal(payload.groups.A.durationSec.median, 1200)
    assert.equal(payload.groups.A.durationSec.p90, 1800)
    assert.equal(payload.groups.A.tokens.median, 2000)
    assert.equal(payload.groups.A.tokens.p90, 3000)
    assert.equal(payload.groups.A.firstPass.pct, 100)
    assert.equal(payload.groups.A.failed.rate.pct, 0)
    assert.equal(payload.groups.A.reopen.reopened, null)
    assert.ok(payload.groups.A.samples.every((s) => s.taskType === 'core_dev' && s.agents.includes('claude')))

    assert.equal(payload.groups.B.sampleCount, 3)
    assert.equal(payload.groups.B.durationSec.median, 180)
    assert.equal(payload.groups.B.durationSec.p90, 240)
    assert.equal(payload.groups.B.tokens.median, 400)
    assert.equal(payload.groups.B.tokens.p90, 500)
    assert.equal(payload.groups.B.firstPass.pct, 0)
    assert.equal(payload.groups.B.failed.rate.pct, 100)
    assert.ok(payload.groups.B.samples.every((s) => s.taskType === 'core_review' && s.strategy === 'retry_rework'))

    const dur = payload.deltas.find((d) => d.metric === 'durationMedian')
    assert.equal(dur?.kind, 'pct_change')
    if (dur?.kind !== 'pct_change') return
    assert.equal(dur.deltaPct, -85)
    const fp = payload.deltas.find((d) => d.metric === 'firstPass')
    assert.equal(fp?.kind, 'pp_diff')
    if (fp?.kind !== 'pp_diff') return
    assert.equal(fp.deltaPp, -100)
    const failedRate = payload.deltas.find((d) => d.metric === 'failedRate')
    assert.equal(failedRate?.kind, 'pp_diff')
    if (failedRate?.kind !== 'pp_diff') return
    assert.equal(failedRate.deltaPp, 100)
    assert.equal(payload.qualityGuard.efficiencyClaimAllowed, false)
    assert.ok(payload.qualityGuard.reasons.some((r) => r.includes('不能判定为高效')))
    assert.ok(payload.confounders.find((c) => c.code === 'complexity')?.detected)
    assert.ok(payload.confounders.find((c) => c.code === 'strategy_change')?.detected)
    assert.ok(payload.report.markdown.includes('干扰因素'))
    assert.ok(payload.report.markdown.includes('不构成因果'))
    assert.ok(payload.ai.prompt.includes('$analyze-task'))
    assert.ok(payload.available.models.includes('claude-m'))
    assert.ok(payload.available.agents.includes('claude'))
    assert.ok(payload.available.tasks.some((t) => t.taskKey === 'run_r1::task_a1' && t.taskType === 'core_dev'))
    assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') < 500 * 1024)
    assert.equal(analysisCalls.length, 0)
    assert.equal(fileHash(orchDb), orchHashBefore)
    assert.equal(fileHash(sessionDb), sessionHashBefore)

    // 不可命中筛选明确返回空样本与限制，不伪造样本。
    const empty = await worker.request('comparison.load', {
      ...input,
      groupA: { label: '空组', filter: { ...EMPTY_FILTER, models: ['no-such-model'] } }
    })
    assert.equal(empty.groups.A.sampleCount, 0)
    assert.equal(empty.groups.A.durationSec.median, null)
    assert.ok(empty.groups.A.limits.some((l) => l.includes('无可比样本')))

    // 固定项目快照后，只读 CLI compare 与面板 Worker 使用同一统计内核复核数值。
    const snapInput = { kind: 'project' as const, entityKind: 'bot' as const, botName: 'alpha-bot', range: 'all' as const, timezone: 'UTC' }
    const created = (await worker.request('snapshot.create', snapInput)) as SnapshotCreateResponse
    const cliRes = await runCli([
      'compare',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      created.meta.snapshotId,
      '--revision',
      String(created.meta.versions.revision),
      '--a-label',
      '优化前',
      '--a-window-start',
      String(env.at(9, 0)),
      '--a-window-end',
      String(env.at(10, 0)),
      '--b-label',
      '优化后',
      '--b-window-start',
      String(env.at(10, 0)),
      '--b-window-end',
      String(env.at(11, 0))
    ])
    assert.equal(cliRes.code, 0, cliRes.stderr || cliRes.stdout)
    const cli = JSON.parse(cliRes.stdout) as { meta: { snapshotId: string }; kind: string; data: ComparisonPayload }
    assert.equal(cli.kind, 'compare')
    assert.equal(cli.meta.snapshotId, created.meta.snapshotId)
    const compareNumbers = (p: ComparisonPayload) => ({
      A: {
        sampleCount: p.groups.A.sampleCount,
        includedCount: p.groups.A.includedCount,
        durationSec: p.groups.A.durationSec,
        tokens: p.groups.A.tokens,
        firstPass: p.groups.A.firstPass,
        failed: p.groups.A.failed,
        rework: p.groups.A.rework,
        reopen: p.groups.A.reopen,
        samples: p.groups.A.samples.map((s) => [s.taskKey, s.durationSec, s.tokens, s.taskType, s.strategy, s.completionCondition, s.included])
      },
      B: {
        sampleCount: p.groups.B.sampleCount,
        includedCount: p.groups.B.includedCount,
        durationSec: p.groups.B.durationSec,
        tokens: p.groups.B.tokens,
        firstPass: p.groups.B.firstPass,
        failed: p.groups.B.failed,
        rework: p.groups.B.rework,
        reopen: p.groups.B.reopen,
        samples: p.groups.B.samples.map((s) => [s.taskKey, s.durationSec, s.tokens, s.taskType, s.strategy, s.completionCondition, s.included])
      },
      deltas: p.deltas,
      qualityGuard: p.qualityGuard,
      confounders: p.confounders.map((c) => [c.code, c.detected])
    })
    assert.deepEqual(compareNumbers(cli.data), compareNumbers(payload))
    assert.equal(fileHash(orchDb), orchHashBefore)
    assert.equal(fileHash(sessionDb), sessionHashBefore)
  } finally {
    await worker.deactivate().catch(() => undefined)
    runtimeHolder.current?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
