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
import type { ComparisonLoadInput, ComparisonPayload, SnapshotCreateResponse } from '../src/protocol.ts'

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

type SeedDef = {
  runId: string
  taskId: string
  dispatchId?: string
  title: string
  status: string
  start: number
  end: number
  tokens?: number | null
  model?: string
  events?: Array<{ at: number; input: number }>
  noLog?: boolean
  deps?: string[]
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
  insRun.run('run_r2', 'Alpha R2 candidate', 'sess-coord', iso(at(10, 0)), iso(at(10, 30)))

  const defs: SeedDef[] = [
    {
      runId: 'run_r1',
      taskId: 'task_a1',
      dispatchId: 'ctx_a1',
      title:
        '#101@dev 基线任务一 https://github.com/acme/alpha/issues/100 /Users/张三/我的 项目/secret.txt D:\\work\\客户 数据\\app.env ~/repo sk-1234567890abcdefghij',
      status: 'completed',
      start: at(9, 15),
      end: at(9, 25),
      tokens: 1000
    },
    { runId: 'run_r1', taskId: 'task_a2', dispatchId: 'ctx_a2', title: '#101@dev 基线任务二', status: 'completed', start: at(9, 15), end: at(9, 35), tokens: 2000 },
    { runId: 'run_r1', taskId: 'task_a3', dispatchId: 'ctx_a3', title: '#101@dev 基线任务三', status: 'completed', start: at(9, 15), end: at(9, 45), tokens: 3000 },
    { runId: 'run_r1', taskId: 'task_a_acc', title: '#101@accept 验收', status: 'completed', start: at(9, 46), end: at(9, 49), tokens: null },
    {
      runId: 'run_r1',
      taskId: 'task_cross',
      dispatchId: 'ctx_cross',
      title: '#103@dev 跨窗任务',
      status: 'completed',
      start: at(9, 20),
      end: at(9, 40),
      tokens: 1000,
      model: 'window-m',
      events: [
        { at: at(9, 25), input: 600 },
        { at: at(9, 35), input: 400 }
      ]
    },
    { runId: 'run_r2', taskId: 'task_b1', dispatchId: 'ctx_b1', title: '#102@dev 优化任务一', status: 'failed', start: at(10, 0), end: at(10, 2), tokens: 300, deps: ['dep_x', 'dep_y'] },
    { runId: 'run_r2', taskId: 'task_b2', dispatchId: 'ctx_b2', title: '#102@dev 优化任务二', status: 'failed', start: at(10, 0), end: at(10, 3), tokens: 400, deps: ['dep_x', 'dep_y'] },
    { runId: 'run_r2', taskId: 'task_b3', dispatchId: 'ctx_b3', title: '#102@dev 优化任务三（缺日志）', status: 'failed', start: at(10, 0), end: at(10, 4), tokens: null, noLog: true, deps: ['dep_x', 'dep_y'] },
    { runId: 'run_r2', taskId: 'task_unacc', dispatchId: 'ctx_unacc', title: '#105@dev 完成未确认任务', status: 'completed', start: at(10, 10), end: at(10, 12), tokens: 500, model: 'other-m' }
  ]

  const insTask = oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  const insDisp = oconn.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  const insWd = oconn.prepare('INSERT INTO worker_dispatches VALUES (?,?,?,?,?)')
  const insDock = oconn.prepare('INSERT INTO worker_dock_facts VALUES (?,?)')
  for (const def of defs) {
    insTask.run(
      def.taskId,
      def.runId,
      null,
      def.title,
      null,
      'Spec #100',
      def.status,
      JSON.stringify(def.deps ?? []),
      'ok',
      iso(def.start - 120),
      iso(def.end)
    )
    if (!def.dispatchId) continue
    insDisp.run(def.dispatchId, def.runId, def.taskId, `sid-${def.taskId}`, null, def.status, iso(def.start), iso(def.end), null, null, null)
    insWd.run(def.dispatchId, `repo1::/work/alpha-${def.dispatchId}`, `term-${def.dispatchId}`, null, iso(def.start - 60))
    insDock.run(def.dispatchId, def.model || 'claude-m')
  }
  oconn.close()

  const sconn = new sqlite.DatabaseSync(join(orcaDir, 'agent-session-domain.db'))
  sconn.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
  const insSession = sconn.prepare('INSERT INTO agent_session_records VALUES (?,?)')
  for (const def of defs) {
    if (def.taskId === 'task_a_acc') continue
    insSession.run(
      `sid-${def.taskId}`,
      JSON.stringify({
        provider: 'claude',
        options: { model: def.model || 'claude-m' },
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
    if (def.taskId === 'task_a_acc' || def.noLog || !def.dispatchId) continue
    const model = def.model || 'claude-m'
    const rows = (def.events ?? [{ at: Math.round((def.start + def.end) / 2), input: def.tokens ?? 0 }])
      .map((ev, idx) =>
        JSON.stringify({
          type: 'assistant',
          requestId: `req-${def.dispatchId}-${idx}`,
          timestamp: iso(ev.at),
          message: {
            id: `msg-${def.dispatchId}-${idx}`,
            model,
            usage: { input_tokens: ev.input, output_tokens: 0, cache_read_input_tokens: 0 }
          }
        })
      )
      .join('\n')
    writeFileSync(join(claudeDir, `csid-sid-${def.taskId}.jsonl`), rows + '\n', 'utf8')
  }
  // 缺日志任务保留会话记录但没有 JSONL 文件，确保 provider/model 已知而用量为缺失。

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

  const subIssue = (number: number, title: string) => ({
    number,
    title,
    state: 'OPEN',
    url: `https://github.com/acme/alpha/issues/${number}`,
    labels: [],
    blockedBy: [],
    linkedPrs: []
  })
  const fakeGh = {
    async graphql(): Promise<unknown> {
      return {
        repository: {
          i_100: {
            number: 100,
            title: '[Epic] Alpha delivery',
            state: 'OPEN',
            url: 'https://github.com/acme/alpha/issues/100',
            updatedAt: iso(at(10, 25)),
            subIssues: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [subIssue(101, 'Build baseline'), subIssue(102, 'Build candidate'), subIssue(103, 'Cross window'), subIssue(105, 'Unaccepted')]
            }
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

function compareNumbers(p: ComparisonPayload) {
  const pickGroup = (g: ComparisonPayload['groups']['A']) => ({
    sampleCount: g.sampleCount,
    includedCount: g.includedCount,
    incompleteCount: g.incompleteCount,
    durationSec: g.durationSec,
    dispatchSumSec: g.dispatchSumSec,
    tokens: g.tokens,
    firstPass: g.firstPass,
    firstPassUnknownUnits: g.firstPassUnknownUnits,
    qualityTaskCount: g.qualityTaskCount,
    failed: g.failed,
    rework: g.rework,
    reopen: g.reopen,
    samples: g.samples.map((s) => [
      s.taskKey,
      s.durationSec,
      s.dispatchSumSec,
      s.tokens,
      s.tokensPartial,
      s.included,
      s.exclusionReasons,
      s.completionCondition,
      s.qualityCounted,
      s.firstPass,
      s.qualityFirstResult,
      s.rework,
      s.failed
    ])
  })
  return {
    A: pickGroup(p.groups.A),
    B: pickGroup(p.groups.B),
    deltas: p.deltas,
    qualityGuard: p.qualityGuard,
    confounders: p.confounders.map((c) => [c.code, c.detected]),
    report: p.report.markdown,
    ai: p.ai
  }
}

test('worker comparison.load and CLI compare agree on window clipping, unaccepted completion, missing-usage failure and insufficient baseline', async () => {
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

    const mainInput: ComparisonLoadInput = {
      entityKind: 'bot',
      botName: 'alpha-bot',
      timezone: 'UTC',
      groupA: {
        label: '优化前',
        filter: { ...EMPTY_FILTER, windowStart: env.at(9, 0), windowEnd: env.at(10, 0), models: ['claude-m'] }
      },
      groupB: {
        label: '优化后',
        filter: { ...EMPTY_FILTER, windowStart: env.at(10, 0), windowEnd: env.at(11, 0), models: ['claude-m'] }
      }
    }
    const payload = await worker.request('comparison.load', mainInput)
    assert.equal(payload.statsVersion, 'comparison-2026-12.v2')
    // 组 A 只含 3 个基线开发任务；验收任务无派发不进入样本，但复用业务单元口径确认首轮通过。
    assert.equal(payload.groups.A.sampleCount, 3)
    assert.equal(payload.groups.A.includedCount, 3)
    assert.deepEqual(payload.groups.A.samples.map((s) => s.taskId).sort(), ['task_a1', 'task_a2', 'task_a3'])
    assert.equal(payload.groups.A.durationSec.median, 1200)
    assert.equal(payload.groups.A.durationSec.p90, 1800)
    assert.equal(payload.groups.A.dispatchSumSec.median, 1200)
    assert.equal(payload.groups.A.tokens.median, 2000)
    assert.equal(payload.groups.A.tokens.p90, 3000)
    assert.equal(payload.groups.A.firstPass.numerator, 1)
    assert.equal(payload.groups.A.firstPass.denominator, 1)
    assert.equal(payload.groups.A.firstPass.pct, 100)
    assert.ok(payload.groups.A.samples.every((s) => s.taskType === 'core_dev' && s.agents.includes('claude')))
    assert.ok(payload.groups.A.samples.every((s) => s.qualityUnitKey === payload.groups.A.samples[0].qualityUnitKey))
    assert.equal(payload.groups.A.reopen.recorded, 0)
    assert.equal(payload.groups.A.reopen.reopened, null)
    assert.ok(payload.groups.A.reopen.note.includes('缺少重开事件记录'))

    // 组 B：3 个失败任务，其中一个缺日志；缺日志不隐藏已确认失败，也不进入 Token 分布。
    assert.equal(payload.groups.B.sampleCount, 3)
    assert.equal(payload.groups.B.includedCount, 2)
    assert.equal(payload.groups.B.qualityTaskCount, 3)
    assert.equal(payload.groups.B.firstPass.denominator, 0)
    assert.equal(payload.groups.B.firstPass.pct, null)
    assert.ok(payload.groups.B.firstPass.note?.includes('首轮验收结果不可确认'))
    assert.equal(payload.groups.B.failed.count, 3)
    assert.equal(payload.groups.B.failed.rate.numerator, 3)
    assert.equal(payload.groups.B.failed.rate.denominator, 3)
    assert.equal(payload.groups.B.failed.rate.pct, 100)
    assert.equal(payload.groups.B.rework.count, 0)
    assert.equal(payload.groups.B.rework.rate.denominator, 3)
    assert.equal(payload.groups.B.tokens.count, 2)
    assert.equal(payload.groups.B.tokens.median, 350)
    assert.equal(payload.groups.B.tokens.p90, 400)
    const b3 = payload.groups.B.samples.find((s) => s.taskId === 'task_b3')!
    assert.equal(b3.tokens, null)
    assert.equal(b3.included, false)
    assert.equal(b3.qualityCounted, true)
    assert.equal(b3.failed, true)
    assert.ok(b3.exclusionReasons.includes('usage_missing'))

    const dur = payload.deltas.find((d) => d.metric === 'durationMedian')
    assert.equal(dur?.kind, 'pct_change')
    if (dur?.kind !== 'pct_change') return
    assert.equal(dur.baseline, 1200)
    assert.equal(dur.candidate, 150)
    assert.equal(dur.deltaPct, -87.5)
    const fp = payload.deltas.find((d) => d.metric === 'firstPass')
    assert.equal(fp?.kind, 'pp_diff')
    if (fp?.kind !== 'pp_diff') return
    assert.equal(fp.deltaPp, null)
    assert.ok(fp.note?.includes('首轮验收'))
    assert.equal(payload.qualityGuard.efficiencyClaimAllowed, false)
    assert.ok(payload.qualityGuard.reasons.some((r) => r.includes('全部失败') && r.includes('不能判定为高效')))
    assert.ok(payload.qualityGuard.reasons.some((r) => r.includes('样本不足') && r.includes('不能判定为高效')))
    assert.ok(payload.qualityGuard.reasons.some((r) => r.includes('首轮验收结果不可确认') && r.includes('不能判定为高效')))
    assert.ok(payload.confounders.find((c) => c.code === 'complexity')?.detected)
    assert.ok(payload.report.markdown.includes('数据不足'))
    assert.ok(payload.report.markdown.includes('累计派发'))
    assert.ok(payload.report.markdown.includes('不构成因果'))
    assert.ok(payload.ai.prompt.includes('首轮验收'))
    assert.ok(payload.available.models.includes('claude-m'))
    assert.ok(payload.available.tasks.some((t) => t.taskKey === 'run_r1::task_a1' && t.taskType === 'core_dev'))
    assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') < 500 * 1024)
    assert.equal(analysisCalls.length, 0)
    // 跨平台路径/中文空格路径与密钥在 Worker 对比结果中脱敏，普通 URL 与 taskKey 保持不变。
    const serialized = JSON.stringify(payload)
    for (const fragment of ['/Users/张三', '我的 项目/secret', 'D:\\work', '客户 数据', '~/repo', 'sk-1234567890abcdefghij']) {
      assert.equal(serialized.includes(fragment), false, `worker 对比不得泄露 ${fragment}`)
    }
    const sampleA1 = payload.groups.A.samples.find((s) => s.taskKey === 'run_r1::task_a1')!
    assert.ok(sampleA1.title.includes('[LOCAL_PATH]'))
    assert.ok(sampleA1.title.includes('https://github.com/acme/alpha/issues/100'))
    assert.equal(sampleA1.taskKey, 'run_r1::task_a1')

    // 跨窗同一派发两次用量：按事件裁剪到各自时段，不能在两边各计全量。
    const crossInput: ComparisonLoadInput = {
      entityKind: 'bot',
      botName: 'alpha-bot',
      timezone: 'UTC',
      groupA: {
        label: '前半窗',
        filter: { ...EMPTY_FILTER, windowStart: env.at(9, 20), windowEnd: env.at(9, 30), taskKeys: ['run_r1::task_cross'] }
      },
      groupB: {
        label: '后半窗',
        filter: { ...EMPTY_FILTER, windowStart: env.at(9, 30), windowEnd: env.at(9, 40), taskKeys: ['run_r1::task_cross'] }
      }
    }
    const crossPayload = await worker.request('comparison.load', crossInput)
    assert.equal(crossPayload.groups.A.sampleCount, 1)
    assert.equal(crossPayload.groups.B.sampleCount, 1)
    assert.equal(crossPayload.groups.A.tokens.median, 600)
    assert.equal(crossPayload.groups.B.tokens.median, 400)
    assert.equal(crossPayload.groups.A.durationSec.median, 600)
    assert.equal(crossPayload.groups.B.durationSec.median, 600)
    assert.equal(crossPayload.groups.A.samples[0].firstPass, null)
    assert.ok(['unaccepted', 'missing'].includes(crossPayload.groups.A.samples[0].qualityFirstResult || ''))

    // 完成后没有验收记录：一次通过为未知，不被当作通过。
    const unaccInput: ComparisonLoadInput = {
      entityKind: 'bot',
      botName: 'alpha-bot',
      timezone: 'UTC',
      groupA: { label: '未验收完成', filter: { ...EMPTY_FILTER, taskKeys: ['run_r2::task_unacc'] } },
      groupB: { label: '空组', filter: { ...EMPTY_FILTER, taskKeys: ['run_r2::task_none'] } }
    }
    const unaccPayload = await worker.request('comparison.load', unaccInput)
    assert.equal(unaccPayload.groups.A.samples.length, 1)
    assert.equal(unaccPayload.groups.A.samples[0].firstPass, null)
    assert.ok(['unaccepted', 'missing'].includes(unaccPayload.groups.A.samples[0].qualityFirstResult || ''))
    assert.equal(unaccPayload.groups.A.firstPass.denominator, 0)
    assert.equal(unaccPayload.groups.A.firstPass.pct, null)
    assert.ok(unaccPayload.groups.A.firstPass.note?.includes('首轮验收结果不可确认'))
    assert.ok(unaccPayload.report.markdown.includes('数据不足'))

    // 基线样本过少：任一组样本不足都不能判高效。
    const lowBaselineInput: ComparisonLoadInput = {
      entityKind: 'bot',
      botName: 'alpha-bot',
      timezone: 'UTC',
      groupA: { label: '基线少', filter: { ...EMPTY_FILTER, taskKeys: ['run_r1::task_a1', 'run_r1::task_a2'], models: ['claude-m'] } },
      groupB: {
        label: '基线全',
        filter: { ...EMPTY_FILTER, taskKeys: ['run_r1::task_a1', 'run_r1::task_a2', 'run_r1::task_a3'], models: ['claude-m'] }
      }
    }
    const lowBaseline = await worker.request('comparison.load', lowBaselineInput)
    assert.equal(lowBaseline.groups.A.includedCount, 2)
    assert.equal(lowBaseline.qualityGuard.efficiencyClaimAllowed, false)
    assert.ok(lowBaseline.qualityGuard.reasons.some((r) => r.includes('样本不足') && r.includes('不能判定为高效')))

    // 固定项目快照后，只读 CLI compare 对每个场景返回与 Worker 相同的样本、质量、差值与报告。
    const snapInput = { kind: 'project' as const, entityKind: 'bot' as const, botName: 'alpha-bot', range: 'all' as const, timezone: 'UTC' }
    const created = (await worker.request('snapshot.create', snapInput)) as SnapshotCreateResponse
    const cliBase = ['compare', '--index-dir', env.indexDir, '--snapshot', created.meta.snapshotId, '--revision', String(created.meta.versions.revision)]
    const runCompare = async (args: string[]): Promise<ComparisonPayload> => {
      const res = await runCli([...cliBase, ...args])
      assert.equal(res.code, 0, res.stderr || res.stdout)
      const parsed = JSON.parse(res.stdout) as { meta: { snapshotId: string }; kind: string; data: ComparisonPayload }
      assert.equal(parsed.kind, 'compare')
      assert.equal(parsed.meta.snapshotId, created.meta.snapshotId)
      return parsed.data
    }

    const cliMain = await runCompare([
      '--a-label', '优化前',
      '--a-window-start', String(env.at(9, 0)),
      '--a-window-end', String(env.at(10, 0)),
      '--a-model', 'claude-m',
      '--b-label', '优化后',
      '--b-window-start', String(env.at(10, 0)),
      '--b-window-end', String(env.at(11, 0)),
      '--b-model', 'claude-m'
    ])
    assert.deepEqual(compareNumbers(cliMain), compareNumbers(payload))
    const cliMainRaw = JSON.stringify(cliMain)
    for (const fragment of ['/Users/张三', '我的 项目/secret', 'D:\\work', '客户 数据', '~/repo', 'sk-1234567890abcdefghij']) {
      assert.equal(cliMainRaw.includes(fragment), false, `CLI compare 不得泄露 ${fragment}`)
    }

    const cliCross = await runCompare([
      '--a-label', '前半窗',
      '--a-window-start', String(env.at(9, 20)),
      '--a-window-end', String(env.at(9, 30)),
      '--a-task', 'run_r1::task_cross',
      '--b-label', '后半窗',
      '--b-window-start', String(env.at(9, 30)),
      '--b-window-end', String(env.at(9, 40)),
      '--b-task', 'run_r1::task_cross'
    ])
    assert.deepEqual(compareNumbers(cliCross), compareNumbers(crossPayload))
    assert.equal(cliCross.groups.A.tokens.median, 600)
    assert.equal(cliCross.groups.B.tokens.median, 400)

    const cliUnacc = await runCompare([
      '--a-label', '未验收完成',
      '--a-task', 'run_r2::task_unacc',
      '--b-label', '空组',
      '--b-task', 'run_r2::task_none'
    ])
    assert.deepEqual(compareNumbers(cliUnacc), compareNumbers(unaccPayload))

    const cliLow = await runCompare([
      '--a-label', '基线少',
      '--a-task', 'run_r1::task_a1,run_r1::task_a2',
      '--a-model', 'claude-m',
      '--b-label', '基线全',
      '--b-task', 'run_r1::task_a1,run_r1::task_a2,run_r1::task_a3',
      '--b-model', 'claude-m'
    ])
    assert.deepEqual(compareNumbers(cliLow), compareNumbers(lowBaseline))

    assert.equal(fileHash(orchDb), orchHashBefore)
    assert.equal(fileHash(sessionDb), sessionHashBefore)
  } finally {
    await worker.deactivate().catch(() => undefined)
    runtimeHolder.current?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
