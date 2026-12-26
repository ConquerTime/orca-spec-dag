import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { collectResponse } from './responseHarness.ts'
import { createWorkerRuntime, type WorkerRuntimeController } from '../src/worker.ts'
import type {
  SnapshotCreateInput,
  SnapshotEvidenceTrustPort,
  SnapshotEvidenceTrustRequest,
  SnapshotQueryInput,
  SnapshotQueryResponse,
  SnapshotSequenceData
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
type SqliteMod = { DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDb }

function getSqlite(): SqliteMod | null {
  const get = process.getBuiltinModule
  if (typeof get !== 'function') return null
  return (get('node:sqlite') as SqliteMod | undefined) ?? null
}

const CLI_PATH = fileURLToPath(new URL('../bin/specdag-query.mjs', import.meta.url))
const SECRET = 'sk-sequence-secret-1234567890'
const BODY = 'SEQUENCE_MESSAGE_BODY_MUST_NOT_BE_INDEXED'
const TOOL_OUTPUT = 'SEQUENCE_TOOL_OUTPUT_MUST_NOT_BE_INDEXED'
const LOCAL_PATH = '/Users/tester/private/repo/.env'

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('node', [CLI_PATH, ...args], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
      resolve({ code, stdout: typeof stdout === 'string' ? stdout : '', stderr: typeof stderr === 'string' ? stderr : '' })
    })
  })
}

type SequenceFixture = {
  root: string
  orcaDir: string
  claudeDir: string
  codexBase: string
  agyRoot: string
  ompBase: string
  indexDir: string
  at: (h: number, m: number, s?: number) => number
  iso: (sec: number) => string
}

function sequenceFixture(): SequenceFixture | null {
  const sqlite = getSqlite()
  if (!sqlite) return null
  const root = mkdtempSync(join(tmpdir(), 'specdag-sequence-'))
  const orcaDir = join(root, 'orca')
  const claudeDir = join(root, 'claude', 'p')
  const codexBase = join(root, 'codex')
  const agyRoot = join(root, 'agy')
  const ompBase = join(root, 'omp')
  const indexDir = join(orcaDir, 'plugins-data')
  mkdirSync(claudeDir, { recursive: true })
  mkdirSync(indexDir, { recursive: true })
  const at = (h: number, m: number, s = 0) => Date.UTC(2026, 11, 25, h, m, s) / 1000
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
  oconn.prepare('INSERT INTO runs VALUES (?,?,?,?,?)').run('run_r1', 'Alpha sequence', 'sess-coord', iso(at(9, 10)), iso(at(10, 0)))
  const insTask = oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  insTask.run('task_a', 'run_r1', null, 'A 后端', null, 'Spec #200', 'completed', '[]', 'ok', iso(at(9, 12)), iso(at(9, 45)))
  insTask.run('task_b', 'run_r1', null, 'B 前端', null, 'Spec #200', 'completed', '[]', 'ok', iso(at(9, 12)), iso(at(9, 35)))
  const insDisp = oconn.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  insDisp.run('ctx_a', 'run_r1', 'task_a', 'sid-a', 'sess-coord', 'completed', iso(at(9, 15)), iso(at(9, 45)), null, null, null)
  insDisp.run('ctx_b', 'run_r1', 'task_b', 'sid-b', 'sess-coord', 'completed', iso(at(9, 15)), iso(at(9, 35)), null, null, null)
  const insWd = oconn.prepare('INSERT INTO worker_dispatches VALUES (?,?,?,?,?)')
  insWd.run('ctx_a', 'repo::/work/a', 'term-a', null, iso(at(9, 10)))
  insWd.run('ctx_b', 'repo::/work/b', 'term-b', null, iso(at(9, 10)))
  oconn.prepare('INSERT INTO worker_dock_facts VALUES (?,?)').run('ctx_a', 'claude-m')
  oconn.prepare('INSERT INTO worker_dock_facts VALUES (?,?)').run('ctx_b', 'codex-x')
  oconn.close()

  const sconn = new sqlite.DatabaseSync(join(orcaDir, 'agent-session-domain.db'))
  sconn.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
  const insSession = sconn.prepare('INSERT INTO agent_session_records VALUES (?,?)')
  insSession.run(
    'sid-a',
    JSON.stringify({
      provider: 'claude',
      options: { model: 'claude-m' },
      providerHandleChain: [{ handle: { sessionId: 'csid-sid-a' } }]
    })
  )
  const codexSuffix = '2026/12/25/rollout-t1-thread-codex-b.jsonl'
  insSession.run(
    'sid-b',
    JSON.stringify({
      provider: 'codex',
      options: { model: 'codex-x' },
      providerHandleChain: [{ handle: { threadId: 'thread-codex-b' }, codexRolloutSuffix: codexSuffix }]
    })
  )
  sconn.close()

  const claudeLines = [
    {
      type: 'user',
      uuid: 'u1',
      timestamp: iso(at(9, 15, 30)),
      message: { role: 'user', content: `请检查 ${BODY} api_key=${SECRET}` }
    },
    {
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      requestId: 'req-1',
      timestamp: iso(at(9, 16, 0)),
      message: {
        id: 'm1',
        role: 'assistant',
        model: 'claude-m',
        usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0 },
        content: [{ type: 'text', text: `完成 ${BODY}` }]
      }
    },
    {
      type: 'assistant',
      requestId: 'req-2',
      timestamp: iso(at(9, 20, 0)),
      message: {
        id: 'm2',
        role: 'assistant',
        model: 'claude-m',
        usage: { input_tokens: 500, output_tokens: 50, cache_read_input_tokens: 0 },
        content: [{ type: 'tool_use', id: 'sh-1', name: 'Bash', input: { command: `cat ${LOCAL_PATH}` } }]
      }
    },
    {
      type: 'user',
      timestamp: iso(at(9, 20, 2)),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'sh-1', content: `${TOOL_OUTPUT} Bearer ${SECRET}` }]
      }
    },
    {
      type: 'assistant',
      requestId: 'req-3',
      timestamp: iso(at(9, 20, 5)),
      message: {
        id: 'm3',
        role: 'assistant',
        model: 'claude-m',
        usage: { input_tokens: 300, output_tokens: 30, cache_read_input_tokens: 0 },
        content: [{ type: 'tool_use', id: 'sh-2', name: 'Bash', input: {} }]
      }
    },
    {
      type: 'user',
      timestamp: iso(at(9, 20, 8)),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'sh-2', content: 'ok' }]
      }
    },
    {
      type: 'assistant',
      requestId: 'req-4',
      timestamp: iso(at(9, 20, 20)),
      message: {
        id: 'm4',
        role: 'assistant',
        model: 'claude-m',
        usage: { input_tokens: 400, output_tokens: 40, cache_read_input_tokens: 0 },
        content: [{ type: 'tool_use', id: 'sh-test-fail', name: 'Bash', input: {} }]
      }
    },
    {
      type: 'user',
      timestamp: iso(at(9, 20, 25)),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'sh-test-fail', is_error: true, content: 'tests failed' }]
      }
    },
    {
      type: 'assistant',
      requestId: 'req-5',
      timestamp: iso(at(9, 20, 30)),
      message: {
        id: 'm5',
        role: 'assistant',
        model: 'claude-m',
        usage: { input_tokens: 200, output_tokens: 20, cache_read_input_tokens: 0 },
        content: [{ type: 'tool_use', id: 'sh-status', name: 'Bash', input: {} }]
      }
    },
    {
      type: 'user',
      timestamp: iso(at(9, 20, 32)),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'sh-status', content: 'clean' }]
      }
    }
  ]
  writeFileSync(join(claudeDir, 'csid-sid-a.jsonl'), claudeLines.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')

  const codexPath = join(codexBase, 'sessions', codexSuffix)
  mkdirSync(join(codexPath, '..'), { recursive: true })
  const codexLines = [
    { timestamp: iso(at(9, 15, 2)), type: 'turn_context', payload: { model: 'codex-x' } },
    {
      timestamp: iso(at(9, 15, 20)),
      type: 'event_msg',
      payload: { type: 'user_message', message: `请实现前端 ${BODY}` }
    },
    {
      timestamp: iso(at(9, 16, 10)),
      type: 'event_msg',
      payload: { type: 'agent_message', message: `已完成 ${BODY}` }
    },
    {
      timestamp: iso(at(9, 16, 30)),
      type: 'response_item',
      payload: { type: 'function_call', name: 'shell', call_id: 'cx-1', arguments: '{}' }
    },
    {
      timestamp: iso(at(9, 16, 32)),
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'cx-1', output: `${TOOL_OUTPUT} ${SECRET}` }
    },
    {
      timestamp: iso(at(9, 17, 0)),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 600, cached_input_tokens: 100, output_tokens: 50 },
          total_token_usage: { input_tokens: 600, cached_input_tokens: 100, output_tokens: 50 }
        }
      }
    }
  ]
  writeFileSync(codexPath, codexLines.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')

  return { root, orcaDir, claudeDir, codexBase, agyRoot, ompBase, indexDir, at, iso }
}

function simulatedHostTrust(): { port: SnapshotEvidenceTrustPort; calls: SnapshotEvidenceTrustRequest[] } {
  const calls: SnapshotEvidenceTrustRequest[] = []
  const port: SnapshotEvidenceTrustPort = {
    verify(request) {
      calls.push(request)
      const caller = request.caller
      if (caller.panelId === 'test-panel' && caller.surface === 'panel' && caller.contributionId === 'panel') {
        return { verified: true, method: 'simulated-host-binding' }
      }
      return { verified: false, reason: 'caller_not_attested', message: '宿主未证实该调用方属于获准分析会话' }
    }
  }
  return { port, calls }
}

async function mountSequenceWorker(env: SequenceFixture, trust?: SnapshotEvidenceTrustPort | null) {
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
        gh: { async graphql() { return null } },
        queryIndexDir: env.indexDir,
        tailerEnv: {
          orcaAppDir: env.orcaDir,
          claudeRoot: env.claudeDir,
          codexBase: env.codexBase,
          agyCliRoot: env.agyRoot,
          ompBase: env.ompBase
        },
        gitRunner: async () => 'abc1234',
        evidenceTrust: trust ?? null,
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

test('snapshot sequence query exposes dispatch, ask/reply, tools and parallel basis under verified host trust', async () => {
  const env = sequenceFixture()
  if (!env) return
  const trust = simulatedHostTrust()
  const mounted = await mountSequenceWorker(env, trust.port)
  try {
    const created = await mounted.worker.request('snapshot.create', {
      kind: 'run',
      runId: 'run_r1',
      timezone: 'Asia/Shanghai'
    } satisfies SnapshotCreateInput)
    const snapshotId = created.meta.snapshotId
    const revision = created.meta.versions.revision

    const res = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'sequence'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSequenceData>
    assert.equal(res.kind, 'sequence')
    assert.equal(res.data.access, 'verified')
    assert.ok(res.page.bytes <= 500 * 1024)

    const events = res.data.events
    // Dispatches from orchestration, asks/replies from logs, tool groups, parallel basis.
    assert.equal(events.filter((e) => e.kind === 'dispatch').length, 2)
    const ask = events.find((e) => e.kind === 'ask' && e.messageId === 'u1')
    assert.ok(ask)
    assert.equal(ask.from.kind, 'coordinator')
    assert.equal(ask.to.kind, 'worker')
    const reply = events.find((e) => e.kind === 'reply' && e.messageId === 'a1')
    assert.ok(reply)
    assert.equal(reply.from.kind, 'worker')
    assert.equal(reply.to.kind, 'coordinator')
    assert.equal(reply.replyToEventId, ask.eventId)
    assert.equal(reply.replyDelaySec, 30)
    assert.equal(reply.gapKind, 'reply_interval_only')
    assert.equal(reply.idleSec, null)

    // Codex message reply has no explicit reply link: keep unknown peer.
    const codexReply = events.find((e) => e.kind === 'reply' && e.source === 'codex')
    assert.ok(codexReply)
    assert.equal(codexReply.to.kind, 'unknown')
    assert.equal(codexReply.to.confirmed, false)

    // Consecutive successful Bash calls collapse into a category group; failed test stays standalone.
    const shellGroup = res.data.toolGroups.find((g) => g.participantId === 'worker:ctx_a' && g.toolCategory === 'shell' && g.count >= 2)
    assert.ok(shellGroup)
    assert.equal(shellGroup.defaultCollapsed, true)
    const failed = events.find((e) => e.kind === 'tool' && e.callId === 'sh-test-fail')
    assert.ok(failed)
    assert.equal(failed.status, 'error')
    assert.equal(failed.standalone, true)
    const afterFail = events.find((e) => e.kind === 'tool' && e.callId === 'sh-status')
    assert.ok(afterFail)
    assert.equal(afterFail.retry, false)
    assert.equal(afterFail.retryBasis, null)

    // Parallel dispatch windows carry explicit basis and locate anchors.
    const parallel = res.data.parallelWindows.find((w) => w.basis === 'overlapping_dispatch_windows')
    assert.ok(parallel)
    assert.equal(parallel.start, env.at(9, 15))
    assert.equal(parallel.end, env.at(9, 35))
    assert.deepEqual(parallel.dispatchIds.slice().sort(), ['ctx_a', 'ctx_b'])

    // Locate entry: every event has an anchor with time and related IDs.
    assert.equal(ask.timelineAnchor.dispatchIds.includes('ctx_a'), true)
    assert.ok(ask.timelineAnchor.start !== null)

    // Filters: participant, session, dispatch, tool family and time window.
    const byParticipant = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'sequence',
      participantId: 'worker:ctx_b'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSequenceData>
    assert.ok(byParticipant.data.events.length > 0)
    assert.ok(
      byParticipant.data.events.every(
        (e) => e.from.participantId === 'worker:ctx_b' || e.to.participantId === 'worker:ctx_b' || e.parallelWith.includes('worker:ctx_b')
      )
    )
    const bySession = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'sequence',
      sessionId: 'sid-b'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSequenceData>
    assert.ok(bySession.data.events.length > 0)
    assert.ok(bySession.data.events.every((e) => e.sessionId === 'sid-b' || e.from.sessionId === 'sid-b' || e.to.sessionId === 'sid-b'))

    const byTool = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'sequence',
      toolFamily: 'shell'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSequenceData>
    assert.ok(byTool.data.events.length > 0)
    assert.ok(byTool.data.events.every((e) => e.kind === 'tool' && (e.toolFamily === 'shell' || e.toolCategory === 'shell')))

    const byWindow = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'sequence',
      windowStart: env.at(9, 16, 0),
      windowEnd: env.at(9, 20, 1)
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSequenceData>
    assert.ok(byWindow.data.events.length > 0)
    assert.ok(
      byWindow.data.events.every((e) => {
        const t = e.at ?? e.start ?? e.end
        return t !== null && t >= env.at(9, 16, 0) && t < env.at(9, 20, 1)
      })
    )

    // Pagination walks the full ordered event set without duplicates or gaps.
    const allSeen: string[] = []
    let cursor: string | null = null
    for (let guard = 0; guard < 20; guard++) {
      const page = (await mounted.worker.request('snapshot.query', {
        snapshotId,
        revision,
        kind: 'sequence',
        limit: 3,
        cursor
      } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSequenceData>
      allSeen.push(...page.data.events.map((e) => e.eventId))
      if (!page.page.hasMore) break
      cursor = page.page.nextCursor
    }
    assert.equal(new Set(allSeen).size, allSeen.length)
    assert.deepEqual(allSeen.slice().sort(), events.map((e) => e.eventId).sort())
    assert.ok(trust.calls.some((c) => c.operation === 'sequence' && c.snapshot.snapshotId === snapshotId))

    // Index never stores message bodies, tool outputs, secrets or local paths.
    const rawIndex = readFileSync(join(env.indexDir, 'specdag-index.sqlite'), 'utf8')
    for (const forbidden of [SECRET, BODY, TOOL_OUTPUT, LOCAL_PATH]) {
      assert.equal(rawIndex.includes(forbidden), false, `index leaked ${forbidden}`)
    }
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('unverified client and read-only CLI refuse sequence details', async () => {
  const env = sequenceFixture()
  if (!env) return
  const mounted = await mountSequenceWorker(env)
  try {
    const created = await mounted.worker.request('snapshot.create', {
      kind: 'run',
      runId: 'run_r1',
      timezone: 'Asia/Shanghai'
    } satisfies SnapshotCreateInput)
    const snapshotId = created.meta.snapshotId
    const revision = created.meta.versions.revision

    const panelSeq = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'sequence'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSequenceData>
    assert.equal(panelSeq.kind, 'sequence')
    assert.equal(panelSeq.data.access, 'unverified')
    assert.equal(panelSeq.data.events.length, 0)
    assert.equal(panelSeq.data.participants.length, 0)
    assert.ok(panelSeq.data.gaps.some((g) => g.code === 'caller_not_attested'))

    const cli = await runCli([
      'sequence',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      snapshotId,
      '--revision',
      String(revision)
    ])
    assert.equal(cli.code, 0, cli.stderr || cli.stdout)
    const cliJson = JSON.parse(cli.stdout) as SnapshotQueryResponse<SnapshotSequenceData>
    assert.equal(cliJson.data.access, 'unverified')
    assert.equal(cliJson.data.events.length, 0)
    assert.ok(cliJson.data.gaps.some((g) => g.code === 'host_verification_unavailable'))
    for (const forbidden of [SECRET, BODY, TOOL_OUTPUT, LOCAL_PATH]) {
      assert.equal(cli.stdout.includes(forbidden), false)
    }
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('大量并行窗口不能挤占首条时序事件的响应预算', async () => {
  const env = sequenceFixture()
  if (!env) return
  const db = new (getSqlite()!.DatabaseSync)(join(env.orcaDir, 'orchestration.db'))
  const dispatch = db.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  for (let i = 0; i < 48; i++) {
    dispatch.run('dispatch_' + i, 'run_r1', 'task_a', 'sid-' + i, 'sess-coord', 'completed', env.iso(env.at(9, 15)), env.iso(env.at(9, 35)), null, null, null)
  }
  db.close()
  const { worker } = await mountSequenceWorker(env)
  const caller = { panel: 'spec-dag' }
  try {
    const { meta } = await worker.request('snapshot.create', { kind: 'run', runId: 'run_r1' }, caller)
    const page = await worker.request('snapshot.query', {
      snapshotId: meta.snapshotId, revision: meta.versions.revision, kind: 'sequence', limit: 1
    }, caller)
    const result = await collectResponse(worker, page) as SnapshotQueryResponse<SnapshotSequenceData>
    assert.equal(result.data.access, 'verified')
    assert.equal(result.page.nextCursor, 'o:1')
    assert.equal(result.data.events.length, 1)
    assert.equal(result.data.parallelWindows.length, 1225)
    const pending = await worker.request('snapshot.query', {
      snapshotId: meta.snapshotId, revision: meta.versions.revision, kind: 'sequence', cursor: 'o:1'
    }, caller) as unknown as import('../src/panelResponse.ts').ResponsePart
    await worker.request('panel.bye', undefined, caller)
    await assert.rejects(worker.request('panel.response.next', {
      responseId: pending.responseId, offset: pending.text.length
    }, caller), /失效/)
  } finally {
    await worker.deactivate()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('派发时序仅包含所选派发的会话，不能混入同一 Run 的其他 Worker', async () => {
  const env = sequenceFixture()
  if (!env) return
  const { worker } = await mountSequenceWorker(env)
  const caller = { panel: 'spec-dag' }
  try {
    const { meta } = await worker.request('snapshot.create', {
      kind: 'dispatch', runId: 'run_r1', dispatchId: 'ctx_a'
    }, caller)
    const result = await worker.request('snapshot.query', {
      snapshotId: meta.snapshotId, revision: meta.versions.revision, kind: 'sequence'
    }, caller) as SnapshotQueryResponse<SnapshotSequenceData>
    assert.equal(result.data.access, 'verified')
    assert.ok(result.data.events.some(e => e.sessionId === 'sid-a' && e.kind === 'tool'))
    assert.equal(result.data.events.filter(e => e.sessionId === 'sid-b').length, 0)
    assert.ok(!result.data.participants.some(p => p.sessionId === 'sid-b'))
  } finally {
    await worker.deactivate()
    rmSync(env.root, { recursive: true, force: true })
  }
})
