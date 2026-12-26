import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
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

const SECRET = 'sk-1234567890abcdefghij'
const RAW_BODY = 'RAW_TASK_BODY_SHOULD_NOT_APPEAR'
const LOCAL_PATH = '/Users/alice/private/repo/config.env'

function seedDetailEnv(root: string) {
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
  oconn.prepare('INSERT INTO runs VALUES (?,?,?,?,?)').run(
    'run_r1',
    'Alpha delivery Spec #100',
    'sess-coord',
    iso(at(9, 5)),
    iso(at(10, 10))
  )
  const insTask = oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  const taskDefs: Array<[string, string, string, string | null, string | null]> = [
    ['a_dev', '#101@dev 后端实现', 'completed', iso(at(9, 5)), iso(at(9, 20))],
    ['a_review', '#101@review 审查', 'completed', iso(at(9, 20)), iso(at(9, 26))],
    ['a_test', '#101@test 单元测试', 'completed', iso(at(9, 26)), iso(at(9, 30))],
    ['a_acc', '#101@accept 验收', 'completed', iso(at(9, 30)), iso(at(9, 40))],
    ['b_dev', '#102@dev 权限实现', 'completed', iso(at(9, 5)), iso(at(9, 20))],
    ['b_fix', `#102 权限修复 ${SECRET} ${LOCAL_PATH}`, 'completed', iso(at(9, 20)), iso(at(9, 28))],
    ['b_acc', '#102@accept 验收', 'completed', iso(at(9, 28)), iso(at(9, 38))],
    ['c_dev', '#103@dev 前端实现', 'completed', iso(at(9, 5)), iso(at(9, 25))],
    ['c_acc', '#103@accept 验收', 'failed', iso(at(9, 25)), iso(at(9, 30))],
    ['d_dev', '#104@dev 样式调整', 'in_progress', iso(at(9, 5)), null],
    ['e_dev', '#105@dev 文档整理', 'completed', iso(at(9, 5)), iso(at(9, 15))]
  ]
  for (const [id, title, status, created, completed] of taskDefs) {
    insTask.run(id, 'run_r1', null, title, null, 'Spec #100', status, '[]', `${RAW_BODY} ${SECRET}`, created, completed)
  }
  const insDisp = oconn.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  const dispDefs: Array<[string, string, number, number | null, string]> = [
    ['ctx_a_dev', 'a_dev', at(9, 5), at(9, 20), 'completed'],
    ['ctx_a_review', 'a_review', at(9, 20), at(9, 26), 'completed'],
    ['ctx_a_test', 'a_test', at(9, 26), at(9, 30), 'completed'],
    ['ctx_a_acc', 'a_acc', at(9, 30), at(9, 40), 'completed'],
    ['ctx_b_dev', 'b_dev', at(9, 5), at(9, 20), 'completed'],
    ['ctx_b_fix', 'b_fix', at(9, 20), at(9, 28), 'completed'],
    ['ctx_b_acc', 'b_acc', at(9, 28), at(9, 38), 'completed'],
    ['ctx_c_dev', 'c_dev', at(9, 5), at(9, 25), 'completed'],
    ['ctx_c_acc', 'c_acc', at(9, 25), at(9, 30), 'failed'],
    ['ctx_d_dev', 'd_dev', at(9, 5), null, 'in_progress'],
    ['ctx_e_dev', 'e_dev', at(9, 5), at(9, 15), 'completed']
  ]
  for (const [id, taskId, start, end, status] of dispDefs) {
    insDisp.run(
      id,
      'run_r1',
      taskId,
      `sid-${id}`,
      null,
      status,
      iso(start),
      end !== null ? iso(end) : null,
      null,
      null,
      null
    )
  }
  const insWd = oconn.prepare('INSERT INTO worker_dispatches VALUES (?,?,?,?,?)')
  for (const [id, , start] of dispDefs) {
    insWd.run(id, `repo1::/masked/wt-${id}`, `term-${id}`, null, iso(start))
    oconn.prepare('INSERT INTO worker_dock_facts VALUES (?,?)').run(id, 'claude-m')
  }
  oconn.close()

  const sconn = new sqlite.DatabaseSync(join(orcaDir, 'agent-session-domain.db'))
  sconn.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
  const insSession = sconn.prepare('INSERT INTO agent_session_records VALUES (?,?)')
  const sessionIds = ['sess-coord', ...dispDefs.map(([id]) => `sid-${id}`), 'sid-chat-linked']
  for (const sid of sessionIds) {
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
  const tokenDefs: Array<[string, number, number]> = [
    ['ctx_a_dev', 90000, at(9, 10)],
    ['ctx_a_review', 10000, at(9, 21)],
    ['ctx_a_test', 5000, at(9, 27)],
    ['ctx_a_acc', 5000, at(9, 31)],
    ['ctx_b_dev', 40000, at(9, 10)],
    ['ctx_b_fix', 10000, at(9, 21)],
    ['ctx_b_acc', 5000, at(9, 29)],
    ['ctx_c_dev', 30000, at(9, 10)],
    ['ctx_c_acc', 2000, at(9, 26)],
    ['ctx_d_dev', 12000, at(9, 10)],
    ['ctx_e_dev', 8000, at(9, 10)]
  ]
  for (const [id, input, t] of tokenDefs) {
    writeFileSync(
      join(claudeDir, `csid-sid-${id}.jsonl`),
      claudeRows([{ id: `w-${id}`, at: t, input }]),
      'utf8'
    )
  }
  writeFileSync(
    join(claudeDir, 'csid-sess-coord.jsonl'),
    claudeRows([
      { id: 'coord-1', at: at(9, 30), input: 12000 },
      { id: 'coord-2', at: at(9, 50), input: 8000 }
    ]),
    'utf8'
  )
  // 分析会话日志：独立 4,000 Token，不得改写原任务用量。
  writeFileSync(
    join(claudeDir, 'csid-sid-chat-linked.jsonl'),
    claudeRows([{ id: 'analysis-1', at: at(10, 5), input: 4000 }]),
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
              number: 10,
              title: 'Alpha delivery（母票 #100）',
              status: 'waiting',
              question: `需要确认权限策略 ${SECRET}`,
              dueAt: iso(at(12, 0)),
              chat: { id: 'sess-coord', kind: 'chat' },
              links: [
                { kind: 'url', ref: 'https://github.com/acme/alpha/issues/100' },
                { kind: 'dispatch', ref: 'ctx_a_dev' }
              ]
            }
          ]
        } as T
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return { agents: [] } as T
      }
      if (args[0] === 'repo' && args[1] === 'list') {
        return {
          repos: [
            { id: 'repo1', displayName: 'alpha', gitRemoteIdentity: { canonicalKey: 'github.com/acme/alpha' } }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          worktrees: [
            { id: 'repo1::/work/alpha', repoId: 'repo1', displayName: 'alpha', branch: 'refs/heads/spec/100' }
          ]
        } as T
      }
      return null
    }
  }

  const sub = (number: number, title: string, state: 'OPEN' | 'CLOSED') => ({
    number,
    title,
    state,
    url: `https://github.com/acme/alpha/issues/${number}`,
    labels: { nodes: [] },
    blockedBy: { nodes: [] },
    closedByPullRequestsReferences: { nodes: [] }
  })
  const fakeGh = {
    async graphql(): Promise<unknown> {
      return {
        repository: {
          i_100: {
            number: 100,
            title: 'Spec Alpha',
            state: 'OPEN',
            url: 'https://github.com/acme/alpha/issues/100',
            updatedAt: iso(at(10, 10)),
            subIssues: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                sub(101, '后端', 'CLOSED'),
                sub(102, '权限', 'CLOSED'),
                sub(103, '前端', 'CLOSED'),
                sub(104, '样式', 'OPEN'),
                sub(105, '文档', 'CLOSED')
              ]
            }
          },
          pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
        }
      }
    }
  }

  const linkedRecord = {
    analysisId: 'analysis-linked',
    createdAt: iso(at(10, 2)),
    updatedAt: iso(at(10, 6)),
    status: 'accepted',
    statusLabel: '已接收（尚未证明完成）',
    accepted: true,
    outcomeConfirmed: false,
    succeeded: false,
    target: {
      agent: 'omp',
      model: 'mock/model',
      workspaceId: 'wt-safe',
      workspaceName: 'safe-wt',
      worktreeSelector: 'id:wt-safe',
      scopeLabel: '需求 #100 · 异常：需要确认权限策略',
      questionType: '自定义问题',
      question: '围绕「需要确认权限策略」说明发生了什么',
      focusRequested: true
    },
    scope: {
      kind: 'requirement',
      label: '需求 #100 · 异常：需要确认权限策略',
      specKey: 'acme/alpha#100',
      runId: null,
      taskId: null,
      dispatchId: null,
      snapshotId: 'snap-1',
      revision: 1,
      dataVersion: 'data-v1',
      rulesVersion: 'metrics-2026-12.v1',
      asOfIso: iso(at(10, 2))
    },
    snapshotStatus: { state: 'not_bound', hint: null },
    analysisUsage: {
      status: 'unavailable',
      total: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      turns: 0,
      model: null,
      provider: null,
      collectedAt: null,
      note: ''
    },
    sessionId: 'sid-chat-linked',
    sessionAddress: 'orca_session_id:chat-linked',
    requestId: 'req-linked',
    operationId: 'op-linked',
    retrySafe: false,
    retryKind: 'none',
    identity: null,
    usage: { note: '' },
    error: null,
    result: { outcome: 'timed_out', turn: null, stage: 'turn_running' },
    steps: [],
    copyText: '脱敏摘要',
    fallback: {
      available: true,
      reason: '已接收',
      hint: '可继续回看',
      copyText: '脱敏摘要',
      sessionAddress: 'orca_session_id:chat-linked',
      requestId: 'req-linked',
      operationId: 'op-linked'
    },
    limitations: []
  }
  const otherRecord = {
    ...linkedRecord,
    analysisId: 'analysis-other',
    scope: { ...linkedRecord.scope, specKey: 'acme/alpha#999' },
    sessionAddress: 'orca_session_id:chat-other',
    fallback: { ...linkedRecord.fallback, sessionAddress: 'orca_session_id:chat-other' }
  }

  return {
    root,
    orcaDir,
    claudeDir,
    cli: fakeCli,
    gh: fakeGh,
    at,
    iso,
    seedRecords: { records: [linkedRecord, otherRecord] }
  }
}

test('worker requirement.detail matches overview first-pass quality, shows analysis history and keeps raw bodies out', async () => {
  const root = mkdtempSync(join(tmpdir(), 'specdag-detail-worker-'))
  const env = seedDetailEnv(root)
  if (!env) {
    rmSync(root, { recursive: true, force: true })
    return
  }
  const analysisCalls: string[][] = []
  const runtimeHolder: { current: WorkerRuntimeController | null } = { current: null }
  try {
    const host = mockHost({
      capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write', 'agent:read'],
      storage: {
        'analysisChatRecords.v1': env.seedRecords as never
      },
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

      const overview = await worker.request('overview.load', {
        entityKind: 'bot',
        botName: 'alpha-bot',
        range: 'all',
        timezone: 'UTC'
      })
      assert.equal(overview.requirements.length, 1)
      assert.equal(overview.requirements[0].quality.denominator, 3)
      assert.equal(overview.requirements[0].quality.numerator, 1)
      assert.equal(overview.requirements[0].quality.firstPassPct, 33.3)
      assert.equal(overview.summary.quality.denominator, 3)
      // 总览与详情首屏均不得暴露原始等待文本中的密钥。
      assert.equal(JSON.stringify(overview).includes(SECRET), false)

      const detail = await worker.request('requirement.detail', {
        specKey: 'acme/alpha#100',
        entityKind: 'bot',
        botName: 'alpha-bot',
        timezone: 'UTC'
      })
      assert.equal(detail.specKey, 'acme/alpha#100')
      assert.equal(detail.entityKind, 'bot')
      assert.equal(detail.botName, 'alpha-bot')
      assert.equal(detail.timezone, 'UTC')
      assert.equal(detail.itemNumber, 10)
      assert.equal(detail.itemDueAt, env.iso(env.at(12, 0)))
      assert.deepEqual(detail.quality.summary, overview.requirements[0].quality)
      assert.equal(detail.quality.units.length, 5)

      // 运行中：首屏通俗解释 + 阻塞 + 截止时间，无复盘。
      const interp = detail.interpretation
      assert.equal(interp.phase, 'running')
      assert.ok(interp.blockers.some((b) => b.kind === 'item_waiting' && b.summary.includes('权限策略')))
      assert.equal(interp.deadline.state, 'known')
      assert.equal(interp.deadline.at, env.at(12, 0))
      assert.equal(interp.retrospective, null)
      assert.ok(interp.plainLines.some((l) => l.includes('一次通过')))

      // Worker / 协调者 / 已知 / 未知用量；分析会话独立 4,000 不改写原任务。
      assert.equal(detail.usage.known.workerTotal, 217000)
      assert.equal(detail.usage.known.coordinatorTotal, 20000)
      assert.equal(detail.usage.known.combinedTotal, 237000)
      assert.equal(detail.usage.unknown.dispatchMissing, 0)
      assert.equal(detail.usage.coordinator?.estimated, true)

      // 任务与派发展开。
      assert.equal(detail.tasks.length, 11)
      const bFix = detail.tasks.find((t) => t.taskId === 'b_fix')!
      assert.equal(bFix.isRework, true)
      assert.equal(bFix.nodeId, 'gh-102')
      assert.equal(bFix.dispatches[0].dispatchId, 'ctx_b_fix')
      assert.equal(bFix.dispatches[0].tokensTotal, 10000)
      const dDev = detail.tasks.find((t) => t.taskId === 'd_dev')!
      assert.equal(dDev.dispatches[0].ongoing, true)
      assert.equal(dDev.dispatches[0].endTs, null)

      // 分析历史仅关联当前需求，可复制会话标识，分析用量独立。
      assert.equal(detail.analyses.length, 1)
      assert.equal(detail.analyses[0].analysisId, 'analysis-linked')
      assert.equal(detail.analyses[0].copyId, 'orca_session_id:chat-linked')
      assert.equal(detail.analyses[0].analysisUsage.status, 'known')
      assert.equal(detail.analyses[0].analysisUsage.total, 4000)
      assert.equal(detail.analyses[0].questionType, '自定义问题')
      assert.ok(detail.attention.some((a) => a.analyzeQuestion.includes('权限策略')))

      const serialized = JSON.stringify(detail)
      assert.equal(serialized.includes(SECRET), false)
      assert.equal(serialized.includes('sk-123456'), false)
      assert.equal(serialized.includes(RAW_BODY), false)
      assert.equal(serialized.includes(LOCAL_PATH), false)
      assert.ok(Buffer.byteLength(serialized, 'utf8') < 500 * 1024)
      assert.equal(analysisCalls.length, 0)
      assert.equal(fileHash(orchDb), orchHashBefore)
      assert.equal(fileHash(sessionDb), sessionHashBefore)

      await assert.rejects(
        () =>
          worker.request('requirement.detail', {
            specKey: 'acme/alpha#404',
            entityKind: 'bot',
            botName: 'alpha-bot',
            timezone: 'UTC'
          }),
        /未找到需求/
      )
    } finally {
      await worker.deactivate()
    }
  } finally {
    runtimeHolder.current?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
