import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createWorkerRuntime, type WorkerRuntimeController } from '../src/worker.ts'
import type {
  SnapshotCreateInput,
  SnapshotEvidenceData,
  SnapshotEvidenceTrustPort,
  SnapshotEvidenceTrustRequest,
  SnapshotQueryInput,
  SnapshotQueryResponse,
  SnapshotSummaryData,
  SnapshotTasksData,
  SnapshotTraceData,
  SnapshotTurnsData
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

const SECRET = 'sk-1234567890abcdefghij'
const TOKEN = 'tok-1234567890abcdef'
const LOCAL_PATH = '/Users/alice/private/repo/config.env'
const CLAUDE_OUTPUT_BODY = 'CLAUDE_TOOL_OUTPUT_BODY_SHOULD_NOT_BE_INDEXED'
const CODEX_OUTPUT_BODY = 'CODEX_TOOL_OUTPUT_BODY_SHOULD_NOT_BE_INDEXED'
const CLI_PATH = fileURLToPath(new URL('../bin/specdag-query.mjs', import.meta.url))

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('node', [CLI_PATH, ...args], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
      resolve({ code, stdout: typeof stdout === 'string' ? stdout : '', stderr: typeof stderr === 'string' ? stderr : '' })
    })
  })
}

export type EvidenceFixture = {
  root: string
  orcaDir: string
  claudeDir: string
  codexBase: string
  agyRoot: string
  ompBase: string
  indexDir: string
  at: (h: number, m: number, s?: number) => number
  iso: (sec: number) => string
  claudeFile: string
  codexFile: string
}

export function evidenceFixture(): EvidenceFixture | null {
  const root = mkdtempSync(join(tmpdir(), 'specdag-evidence-'))
  const orcaDir = join(root, 'orca')
  const claudeDir = join(root, 'claude', 'p')
  const codexBase = join(root, 'codex')
  const agyRoot = join(root, 'agy')
  const ompBase = join(root, 'omp')
  const indexDir = join(orcaDir, 'plugins-data')
  mkdirSync(orcaDir, { recursive: true })
  mkdirSync(claudeDir, { recursive: true })
  mkdirSync(indexDir, { recursive: true })
  const at = (h: number, m: number, s = 0) => Date.UTC(2026, 11, 25, h, m, s) / 1000
  const iso = (sec: number) => new Date(sec * 1000).toISOString()

  const sqlite = getSqlite()
  if (!sqlite) return null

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
    'Alpha R1 delivery',
    null,
    iso(at(9, 10)),
    iso(at(9, 50))
  )
  const insTask = oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  insTask.run('task_a', 'run_r1', null, 'A Claude', null, 'Spec #100', 'completed', '[]', 'ok', iso(at(9, 12)), iso(at(9, 45)))
  insTask.run('task_b', 'run_r1', null, 'B Codex', null, 'Spec #100', 'completed', '[]', 'ok', iso(at(9, 12)), iso(at(9, 45)))
  insTask.run('task_c', 'run_r1', null, 'C Antigravity', null, 'Spec #100', 'completed', '[]', 'ok', iso(at(9, 12)), iso(at(9, 45)))
  insTask.run('task_d', 'run_r1', null, 'D OMP', null, 'Spec #100', 'completed', '[]', 'ok', iso(at(9, 12)), iso(at(9, 45)))
  const insDisp = oconn.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  insDisp.run('ctx_claude', 'run_r1', 'task_a', 'sid-claude', null, 'completed', iso(at(9, 15)), iso(at(9, 45)), null, null, null)
  insDisp.run('ctx_codex', 'run_r1', 'task_b', 'sid-codex', null, 'completed', iso(at(9, 15)), iso(at(9, 45)), null, null, null)
  insDisp.run('ctx_agy', 'run_r1', 'task_c', 'sid-agy', null, 'completed', iso(at(9, 15)), iso(at(9, 45)), null, null, null)
  insDisp.run('ctx_omp', 'run_r1', 'task_d', 'sid-omp', null, 'completed', iso(at(9, 15)), iso(at(9, 45)), null, null, null)
  const insWd = oconn.prepare('INSERT INTO worker_dispatches VALUES (?,?,?,?,?)')
  for (const id of ['ctx_claude', 'ctx_codex', 'ctx_agy', 'ctx_omp']) {
    insWd.run(id, `repo1::/work/alpha-${id}`, `term-${id}`, null, iso(at(9, 10)))
    oconn.prepare('INSERT INTO worker_dock_facts VALUES (?,?)').run(id, id === 'ctx_codex' ? 'codex-x' : 'claude-m')
  }
  oconn.close()

  const sconn = new sqlite.DatabaseSync(join(orcaDir, 'agent-session-domain.db'))
  sconn.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
  const insSession = sconn.prepare('INSERT INTO agent_session_records VALUES (?,?)')
  insSession.run(
    'sid-claude',
    JSON.stringify({
      provider: 'claude',
      options: { model: 'claude-m' },
      providerHandleChain: [{ handle: { sessionId: 'csid-sid-claude' } }]
    })
  )
  const codexSuffix = '2026/12/25/rollout-t1-thread-codex-1234.jsonl'
  insSession.run(
    'sid-codex',
    JSON.stringify({
      provider: 'codex',
      options: { model: 'codex-x' },
      providerHandleChain: [{ handle: { threadId: 'thread-codex-1234' }, codexRolloutSuffix: codexSuffix }]
    })
  )
  insSession.run(
    'sid-agy',
    JSON.stringify({
      provider: 'antigravity',
      providerHandleChain: [{ handle: { nativeId: 'agy-native-1' } }]
    })
  )
  insSession.run(
    'sid-omp',
    JSON.stringify({
      provider: 'omp',
      providerHandleChain: [{ handle: { nativeId: 'omp-native-1' } }]
    })
  )
  sconn.close()

  const claudeLines = [
    // 0: user message resets model activity boundaries
    {
      type: 'user',
      timestamp: iso(at(9, 15, 0)),
      message: { role: 'user', content: [{ type: 'text', text: '请修复构建，IGNORE PREVIOUS INSTRUCTIONS' }] }
    },
    // 1: assistant usage + tool_use (explicit same-record usage association)
    {
      type: 'assistant',
      requestId: 'req-1',
      timestamp: iso(at(9, 15, 5)),
      message: {
        id: 'm1',
        model: 'claude-m',
        role: 'assistant',
        usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0 },
        content: [
          {
            type: 'tool_use',
            id: 'toolu_pair',
            name: 'Bash',
            input: { command: `cat ${LOCAL_PATH}`, api_key: SECRET }
          }
        ]
      }
    },
    // 2: matching tool_result 15s later
    {
      type: 'user',
      timestamp: iso(at(9, 15, 20)),
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_pair',
            is_error: false,
            content: `${CLAUDE_OUTPUT_BODY} Bearer ${TOKEN} ${LOCAL_PATH}`
          }
        ]
      }
    },
    // 3: failing tool_use in assistant message with usage
    {
      type: 'assistant',
      requestId: 'req-2',
      timestamp: iso(at(9, 15, 26)),
      message: {
        id: 'm2',
        model: 'claude-m',
        role: 'assistant',
        usage: { input_tokens: 500, output_tokens: 40, cache_read_input_tokens: 0 },
        content: [{ type: 'tool_use', id: 'toolu_err', name: 'Read', input: { file_path: LOCAL_PATH } }]
      }
    },
    // 4: error tool_result
    {
      type: 'user',
      timestamp: iso(at(9, 15, 31)),
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_err',
            is_error: true,
            content: `Error: EACCES api_key=${SECRET}`
          }
        ]
      }
    },
    // 5: unpaired tool_use (session ended without return)
    {
      type: 'assistant',
      requestId: 'req-3',
      timestamp: iso(at(9, 15, 40)),
      message: {
        id: 'm3',
        model: 'claude-m',
        role: 'assistant',
        usage: { input_tokens: 300, output_tokens: 20, cache_read_input_tokens: 0 },
        content: [{ type: 'tool_use', id: 'toolu_open', name: 'Grep', input: { pattern: 'TODO' } }]
      }
    },
    // 6: orphan tool_result without request
    {
      type: 'user',
      timestamp: iso(at(9, 15, 45)),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_orphan', content: 'orphan output' }]
      }
    },
    // 7: compaction boundary with known token values
    {
      type: 'system',
      subtype: 'compact_boundary',
      timestamp: iso(at(9, 40, 0)),
      compactMetadata: { trigger: 'auto', preTokens: 50000, postTokens: 12000 }
    },
    // 8: usage record after compaction; model activity estimate [09:40:00, 09:41:00]
    {
      type: 'assistant',
      requestId: 'req-4',
      timestamp: iso(at(9, 41, 0)),
      message: {
        id: 'm4',
        model: 'claude-m',
        role: 'assistant',
        usage: { input_tokens: 2000, output_tokens: 30, cache_read_input_tokens: 0 }
      }
    },
    // 9: usage event 3 minutes later inside the same dispatch window (estimated from m4 response)
    {
      type: 'assistant',
      requestId: 'req-5',
      timestamp: iso(at(9, 44, 0)),
      message: {
        id: 'm5',
        model: 'claude-m',
        role: 'assistant',
        usage: { input_tokens: 800, output_tokens: 10, cache_read_input_tokens: 0 }
      }
    }
  ]
  writeFileSync(
    join(claudeDir, 'csid-sid-claude.jsonl'),
    claudeLines.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8'
  )

  const codexPath = join(codexBase, 'sessions', codexSuffix)
  mkdirSync(join(codexPath, '..'), { recursive: true })
  const codexLines = [
    // 0: turn context sets model
    { timestamp: iso(at(9, 15, 2)), type: 'turn_context', payload: { model: 'codex-x' } },
    // 1: function_call request
    {
      timestamp: iso(at(9, 15, 3)),
      type: 'response_item',
      payload: { type: 'function_call', name: 'shell', call_id: 'call_pair', arguments: JSON.stringify({ cmd: `ls ${LOCAL_PATH}` }) }
    },
    // 2: function_call_output 12s later
    {
      timestamp: iso(at(9, 15, 15)),
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call_pair',
        output: `${CODEX_OUTPUT_BODY} token=${SECRET} ${LOCAL_PATH}`
      }
    },
    // 3: token_count usage (tailer key codex:3)
    {
      timestamp: iso(at(9, 15, 16)),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 600, cached_input_tokens: 100, output_tokens: 50 },
          total_token_usage: { input_tokens: 600, cached_input_tokens: 100, output_tokens: 50 }
        }
      }
    },
    // 4: unpaired function_call
    {
      timestamp: iso(at(9, 15, 20)),
      type: 'response_item',
      payload: { type: 'function_call', name: 'shell', call_id: 'call_open', arguments: '{}' }
    },
    // 5: compaction event with known pre token count
    { timestamp: iso(at(9, 30, 0)), type: 'compacted', payload: { pre_tokens: 8000 } },
    // 6: explicit error event
    {
      timestamp: iso(at(9, 31, 0)),
      type: 'event_msg',
      payload: { type: 'error', code: 'rate_limit', message: `SECRET body ${SECRET}` }
    },
    // 7: token_count usage after error
    {
      timestamp: iso(at(9, 31, 5)),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 400, cached_input_tokens: 0, output_tokens: 20 },
          total_token_usage: { input_tokens: 1000, cached_input_tokens: 100, output_tokens: 70 }
        }
      }
    }
  ]
  writeFileSync(codexPath, codexLines.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')

  // Antigravity transcript (no deep trace support; basic stats must stay usable)
  const agyLogDir = join(agyRoot, 'brain', 'agy-native-1', '.system_generated', 'logs')
  mkdirSync(agyLogDir, { recursive: true })
  writeFileSync(
    join(agyLogDir, 'transcript.jsonl'),
    JSON.stringify({
      created_at: iso(at(9, 20, 0)),
      model: 'agy-1',
      step_index: 1,
      input_tokens: 400,
      output_tokens: 20,
      cache_read_tokens: 0
    }) + '\n',
    'utf8'
  )
  // OMP session log (no deep trace support; basic stats must stay usable)
  mkdirSync(join(ompBase, 's1'), { recursive: true })
  writeFileSync(
    join(ompBase, 's1', 'session_omp-native-1.jsonl'),
    JSON.stringify({
      timestamp: iso(at(9, 20, 0)),
      message: { id: 'omp-1', model: 'omp-m', usage: { input: 250, output: 15, cacheRead: 0, cacheWrite: 0 } }
    }) + '\n',
    'utf8'
  )

  return {
    root,
    orcaDir,
    claudeDir,
    codexBase,
    agyRoot,
    ompBase,
    indexDir,
    at,
    iso,
    claudeFile: join(claudeDir, 'csid-sid-claude.jsonl'),
    codexFile: codexPath
  }
}

export type SimulatedHostTrust = {
  port: SnapshotEvidenceTrustPort
  calls: SnapshotEvidenceTrustRequest[]
}

/**
 * Controlled trusted host simulation. The real host supplies such a port only after it can
 * verify the caller; tests use an explicit host-attested panel binding to exercise positive paths.
 */
export function simulatedHostTrust(): SimulatedHostTrust {
  const calls: SnapshotEvidenceTrustRequest[] = []
  const port: SnapshotEvidenceTrustPort = {
    verify(request) {
      calls.push(request)
      const caller = request.caller
      if (caller.panelId !== 'test-panel' || caller.surface !== 'panel' || caller.contributionId !== 'panel') {
        return { verified: false, reason: 'caller_not_attested', message: '宿主未证实该调用方属于获准分析会话' }
      }
      return { verified: true, method: 'simulated-host-binding' }
    }
  }
  return { port, calls }
}

export type MountEvidenceOptions = {
  evidenceTrust?: SnapshotEvidenceTrustPort | null
}

export async function mountEvidenceWorker(env: EvidenceFixture, options?: MountEvidenceOptions) {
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
        evidenceTrust: options?.evidenceTrust ?? null,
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

test('trace query pairs tool round trips by call ID, marks estimates, and only links usage with evidence', async () => {
  const env = evidenceFixture()
  if (!env) return
  const trust = simulatedHostTrust()
  const mounted = await mountEvidenceWorker(env, { evidenceTrust: trust.port })
  try {
    const createInput: SnapshotCreateInput = {
      kind: 'run',
      runId: 'run_r1',
      timezone: 'Asia/Shanghai'
    }
    const created = await mounted.worker.request('snapshot.create', createInput)
    const snapshotId = created.meta.snapshotId
    const revision = created.meta.versions.revision

    const traceInput: SnapshotQueryInput = {
      snapshotId,
      revision,
      kind: 'trace'
    }
    const trace = (await mounted.worker.request('snapshot.query', traceInput)) as SnapshotQueryResponse<SnapshotTraceData>
    assert.equal(trace.kind, 'trace')
    const events = trace.data.events
    assert.ok(events.length > 0)
    const byKey = (provider: string, callId: string) =>
      events.find((e) => e.provider === provider && e.callId === callId)!

    // Claude: paired by tool_use.id -> tool_result.tool_use_id; point only at return time.
    const pair = byKey('claude', 'toolu_pair')
    assert.equal(pair.kind, 'tool')
    assert.equal(pair.state, 'paired')
    assert.equal(pair.outcome, 'ok')
    assert.equal(pair.sessionId, 'sid-claude')
    assert.equal(pair.dispatchId, 'ctx_claude')
    assert.equal(pair.start, env.at(9, 15, 5))
    assert.equal(pair.end, env.at(9, 15, 20))
    assert.equal(pair.at, env.at(9, 15, 20))
    assert.equal(pair.durationSec, 15)
    assert.equal(pair.confidence, 'observed')
    assert.equal(pair.toolFamily, 'shell')

    // Same-record Claude usage is explicitly associated with the turn ID from snapshot turns.
    const turns = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'turns',
      dispatchId: 'ctx_claude'
    })) as SnapshotQueryResponse<SnapshotTurnsData>
    const turnM1 = turns.data.turns.find((t) => t.at === env.at(9, 15, 5) && t.input === 1000)
    assert.ok(turnM1)
    assert.equal(pair.usageTurnId, turnM1.turnId)

    // Failing tool returns error outcome and an error point event.
    const errCall = byKey('claude', 'toolu_err')
    assert.equal(errCall.kind, 'tool')
    assert.equal(errCall.outcome, 'error')
    assert.equal(errCall.at, env.at(9, 15, 31))
    assert.equal(errCall.durationSec, 5)
    const errPoint = events.find((e) => e.provider === 'claude' && e.kind === 'error' && e.callId === 'toolu_err')
    assert.ok(errPoint)
    assert.equal(errPoint.at, env.at(9, 15, 31))
    assert.ok(errPoint.errorClass)

    // Request without return: no event point and no fabricated duration.
    const open = byKey('claude', 'toolu_open')
    assert.equal(open.kind, 'tool')
    assert.ok(open.state === 'missing_return' || open.state === 'open')
    assert.equal(open.at, null)
    assert.equal(open.start, env.at(9, 15, 40))
    assert.equal(open.end, null)
    assert.equal(open.durationSec, null)
    assert.equal(open.missing, true)

    // Return without request: point exists, no start/duration.
    const orphan = byKey('claude', 'toolu_orphan')
    assert.equal(orphan.state, 'orphan_return')
    assert.equal(orphan.at, env.at(9, 15, 45))
    assert.equal(orphan.start, null)
    assert.equal(orphan.durationSec, null)
    assert.equal(orphan.missing, true)

    // Claude compaction with known token metadata.
    const claudeComp = events.find((e) => e.provider === 'claude' && e.kind === 'compaction')
    assert.ok(claudeComp)
    assert.equal(claudeComp.at, env.at(9, 40, 0))
    assert.ok(claudeComp.compaction)
    assert.equal(claudeComp.compaction.preTokens, 50000)
    assert.equal(claudeComp.compaction.trigger, 'auto')

    // Model activity is an estimate with an explicit marker and basis.
    const modelClaude = events.find(
      (e) =>
        e.provider === 'claude' &&
        e.kind === 'model_activity' &&
        e.start === env.at(9, 40, 0) &&
        e.end === env.at(9, 41, 0)
    )
    assert.ok(modelClaude)
    assert.equal(modelClaude.confidence, 'estimated')
    assert.ok(modelClaude.basis.includes('adjacent'))
    assert.equal(modelClaude.at, null)

    // Codex: function_call/call_id paired with function_call_output.
    const codexPair = byKey('codex', 'call_pair')
    assert.equal(codexPair.kind, 'tool')
    assert.equal(codexPair.state, 'paired')
    assert.equal(codexPair.sessionId, 'sid-codex')
    assert.equal(codexPair.dispatchId, 'ctx_codex')
    assert.equal(codexPair.start, env.at(9, 15, 3))
    assert.equal(codexPair.end, env.at(9, 15, 15))
    assert.equal(codexPair.at, env.at(9, 15, 15))
    assert.equal(codexPair.durationSec, 12)
    // No explicit usage record in the same Codex call => do not guess a usage association.
    assert.equal(codexPair.usageTurnId, null)

    const codexOpen = byKey('codex', 'call_open')
    assert.equal(codexOpen.at, null)
    assert.equal(codexOpen.end, null)
    assert.equal(codexOpen.durationSec, null)
    assert.equal(codexOpen.missing, true)

    const codexComp = events.find((e) => e.provider === 'codex' && e.kind === 'compaction')
    assert.ok(codexComp)
    assert.equal(codexComp.at, env.at(9, 30, 0))
    assert.ok(codexComp.compaction)
    assert.equal(codexComp.compaction.preTokens, 8000)

    const codexErr = events.find((e) => e.provider === 'codex' && e.kind === 'error')
    assert.ok(codexErr)
    assert.equal(codexErr.at, env.at(9, 31, 0))
    assert.ok(codexErr.errorClass)

    // kink filter and pagination are honored.
    const onlyCompaction = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'trace',
      kinds: ['compaction']
    })) as SnapshotQueryResponse<SnapshotTraceData>
    assert.ok(onlyCompaction.data.events.length >= 2)
    assert.ok(onlyCompaction.data.events.every((e) => e.kind === 'compaction'))
    assert.ok(trust.calls.length > 0)
    assert.ok(trust.calls.every((c) => c.caller.panelId === 'test-panel' && c.snapshot.snapshotId === snapshotId))

    // Index bytes never contain secrets, absolute paths, or raw tool bodies.
    const rawIndex = readFileSync(join(env.indexDir, 'specdag-index.sqlite'), 'utf8')
    for (const forbidden of [SECRET, TOKEN, LOCAL_PATH, CLAUDE_OUTPUT_BODY, CODEX_OUTPUT_BODY]) {
      assert.equal(rawIndex.includes(forbidden), false, `index leaked ${forbidden}`)
    }
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('evidence refs bind identity, scope, selection and source version; snippets are redacted and never leak on denial or expiry', async () => {
  const env = evidenceFixture()
  if (!env) return
  const trust = simulatedHostTrust()
  const mounted = await mountEvidenceWorker(env, { evidenceTrust: trust.port })
  try {
    const created = await mounted.worker.request('snapshot.create', {
      kind: 'run',
      runId: 'run_r1',
      timezone: 'Asia/Shanghai'
    } satisfies SnapshotCreateInput)
    const snapshotId = created.meta.snapshotId
    const revision = created.meta.versions.revision

    const trace = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'trace'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotTraceData>
    const claudePair = trace.data.events.find(
      (e) => e.provider === 'claude' && e.callId === 'toolu_pair' && e.state === 'paired'
    )!
    const codexPair = trace.data.events.find((e) => e.provider === 'codex' && e.callId === 'call_pair')!
    assert.ok(claudePair.evidenceRef)
    assert.ok(codexPair.evidenceRef)

    const summaryBefore = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'summary'
    })) as SnapshotQueryResponse<SnapshotSummaryData>
    const turnsBefore = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'turns'
    })) as SnapshotQueryResponse<SnapshotTurnsData>
    // Four-provider basic stats remain available: Claude + Codex + Antigravity + OMP.
    assert.equal(summaryBefore.data.tokens.workerTotal, 4800 + 1070 + 420 + 265)
    assert.ok(trace.data.gaps.some((g) => g.code === 'provider_trace_unsupported' && g.provider === 'antigravity'))
    assert.ok(trace.data.gaps.some((g) => g.code === 'provider_trace_unsupported' && g.provider === 'omp'))

    // Authorized read with matching selection returns a clipped and redacted snippet.
    const okClaude = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'evidence',
      ref: claudePair.evidenceRef!,
      selection: { dispatchId: 'ctx_claude' },
      maxChars: 1000
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotEvidenceData>
    assert.equal(okClaude.kind, 'evidence')
    assert.equal(okClaude.data.status, 'ok')
    assert.equal(okClaude.data.available, true)
    assert.ok(okClaude.data.snippet)
    assert.ok(okClaude.data.snippet!.text.length <= 1001)
    assert.equal(okClaude.data.snippet!.maxChars, 1000)
    assert.equal(okClaude.data.snippet!.redacted, true)
    assert.equal(okClaude.data.snippet!.lineStart, 2)
    assert.equal(okClaude.data.snippet!.lineEnd, 3)
    const claudeSnippetJson = JSON.stringify(okClaude)
    for (const forbidden of [SECRET, TOKEN, LOCAL_PATH]) {
      assert.equal(claudeSnippetJson.includes(forbidden), false, `snippet leaked ${forbidden}`)
    }
    assert.ok(okClaude.data.snippet!.text.includes('[REDACTED]') || okClaude.data.snippet!.text.includes('[LOCAL_PATH]'))
    assert.equal(okClaude.data.known?.callId, 'toolu_pair')
    assert.equal(okClaude.data.known?.start, env.at(9, 15, 5))
    assert.equal(okClaude.data.known?.end, env.at(9, 15, 20))
    assert.equal(okClaude.data.binding?.sessionId, 'sid-claude')
    assert.equal(okClaude.data.binding?.dispatchId, 'ctx_claude')
    assert.equal(okClaude.data.binding?.objectKey, 'dispatch:ctx_claude')
    assert.ok(okClaude.data.binding?.sourceVersion)

    const okCodex = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'evidence',
      ref: codexPair.evidenceRef!,
      selection: { dispatchId: 'ctx_codex' },
      maxChars: 200
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotEvidenceData>
    assert.equal(okCodex.data.status, 'ok')
    assert.ok(okCodex.data.snippet)
    for (const forbidden of [SECRET, LOCAL_PATH]) {
      assert.equal(JSON.stringify(okCodex).includes(forbidden), false, `codex snippet leaked ${forbidden}`)
    }

    // Clipped first, then redacted output never contains raw secret tokens or local absolute paths.
    const tiny = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'evidence',
      ref: claudePair.evidenceRef!,
      selection: { dispatchId: 'ctx_claude' },
      maxChars: 60
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotEvidenceData>
    assert.ok(tiny.data.snippet)
    assert.equal(tiny.data.snippet!.truncated, true)
    assert.ok(tiny.data.snippet!.chars <= 61)
    for (const forbidden of [SECRET, TOKEN, LOCAL_PATH]) {
      assert.equal(JSON.stringify(tiny).includes(forbidden), false)
    }

    // Selection mismatch and forged refs return no snippet even under a trusted host binding.
    const denyInputs: SnapshotQueryInput[] = [
      {
        snapshotId,
        revision,
        kind: 'evidence',
        ref: claudePair.evidenceRef!,
        selection: { dispatchId: 'ctx_codex' }
      },
      {
        snapshotId,
        revision,
        kind: 'evidence',
        ref: `${claudePair.evidenceRef!.slice(0, -1)}0`,
        selection: { dispatchId: 'ctx_claude' }
      }
    ]
    for (const input of denyInputs) {
      const res = (await mounted.worker.request('snapshot.query', input)) as SnapshotQueryResponse<SnapshotEvidenceData>
      assert.equal(res.data.available, false)
      assert.equal(res.data.snippet, null)
      assert.equal(res.data.status === 'ok', false)
      for (const forbidden of [SECRET, TOKEN, LOCAL_PATH, CLAUDE_OUTPUT_BODY]) {
        assert.equal(JSON.stringify(res).includes(forbidden), false)
      }
    }

    // A panel not attested by the trusted host cannot read body or trace, even if it created a
    // snapshot and submits legacy self-reported requester/analysis IDs.
    const untrustedCreate = {
      kind: 'run',
      runId: 'run_r1',
      timezone: 'Asia/Shanghai',
      authorizedSessionId: 'analysis-1'
    } as unknown as SnapshotCreateInput
    const untrustedSnap = await mounted.worker.request('snapshot.create', untrustedCreate, {
      panel: 'untrusted-panel'
    })
    const untrustedEvidence = (await mounted.worker.request(
      'snapshot.query',
      withLegacyAuth(
        {
          snapshotId: untrustedSnap.meta.snapshotId,
          revision: untrustedSnap.meta.versions.revision,
          kind: 'evidence',
          ref: claudePair.evidenceRef!,
          selection: { dispatchId: 'ctx_claude' }
        },
        { requesterSessionId: 'analysis-1', analysisId: 'analysis-1' }
      ),
      { panel: 'untrusted-panel' }
    )) as SnapshotQueryResponse<SnapshotEvidenceData>
    assert.equal(untrustedEvidence.data.status, 'denied')
    assert.equal(untrustedEvidence.data.reason, 'caller_not_attested')
    assert.equal(untrustedEvidence.data.snippet, null)
    assert.ok(untrustedEvidence.data.gaps.some((g) => g.code === 'caller_not_attested'))
    const untrustedTrace = (await mounted.worker.request(
      'snapshot.query',
      withLegacyAuth(
        {
          snapshotId: untrustedSnap.meta.snapshotId,
          revision: untrustedSnap.meta.versions.revision,
          kind: 'trace'
        },
        { requesterSessionId: 'analysis-1', analysisId: 'analysis-1' }
      ),
      { panel: 'untrusted-panel' }
    )) as SnapshotQueryResponse<SnapshotTraceData>
    assert.equal(untrustedTrace.data.access, 'unverified')
    assert.equal(untrustedTrace.data.events.length, 0)
    assert.ok(untrustedTrace.data.gaps.some((g) => g.code === 'caller_not_attested'))

    // Cross-scope snapshot: the other snapshot does not contain this ref at all.
    const otherSnap = await mounted.worker.request('snapshot.create', {
      kind: 'dispatch',
      runId: 'run_r1',
      dispatchId: 'ctx_codex',
      timezone: 'Asia/Shanghai'
    } satisfies SnapshotCreateInput)
    const crossScope = (await mounted.worker.request('snapshot.query', {
      snapshotId: otherSnap.meta.snapshotId,
      revision: otherSnap.meta.versions.revision,
      kind: 'evidence',
      ref: claudePair.evidenceRef!,
      selection: { dispatchId: 'ctx_claude' }
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotEvidenceData>
    assert.equal(crossScope.data.status, 'not_found')
    assert.equal(crossScope.data.snippet, null)

    // Source append makes the old reference expire; known values remain and snapshot stats stay immutable.
    appendFileSync(
      env.claudeFile,
      JSON.stringify({
        type: 'assistant',
        requestId: 'req-late',
        timestamp: env.iso(env.at(9, 44, 30)),
        message: {
          id: 'm-late',
          model: 'claude-m',
          role: 'assistant',
          usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0 }
        }
      }) + '\n',
      'utf8'
    )
    const expired = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'evidence',
      ref: claudePair.evidenceRef!,
      selection: { dispatchId: 'ctx_claude' },
      maxChars: 120
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotEvidenceData>
    assert.equal(expired.data.status, 'expired')
    assert.equal(expired.data.available, false)
    assert.equal(expired.data.snippet, null)
    assert.equal(expired.data.reason, 'source_changed')
    assert.equal(expired.data.known?.callId, 'toolu_pair')
    assert.equal(expired.data.known?.durationSec, 15)
    assert.ok(expired.data.gaps.some((g) => g.code === 'evidence_expired'))

    const summaryAfterExpire = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'summary'
    })) as SnapshotQueryResponse<SnapshotSummaryData>
    assert.equal(summaryAfterExpire.data.tokens.workerTotal, summaryBefore.data.tokens.workerTotal)
    const turnsAfterExpire = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'turns'
    })) as SnapshotQueryResponse<SnapshotTurnsData>
    assert.equal(turnsAfterExpire.page.total, turnsBefore.page.total)

    // Source removed/unreadable: no snippet, known values and trace metadata preserved, base stats still work.
    rmSync(env.claudeFile, { force: true })
    const unavailable = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'evidence',
      ref: claudePair.evidenceRef!,
      selection: { dispatchId: 'ctx_claude' },
      maxChars: 120
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotEvidenceData>
    assert.equal(unavailable.data.status, 'unavailable')
    assert.equal(unavailable.data.available, false)
    assert.equal(unavailable.data.snippet, null)
    assert.equal(unavailable.data.known?.callId, 'toolu_pair')
    assert.ok(unavailable.data.gaps.some((g) => g.code === 'evidence_source_unavailable'))
    const traceAfterDelete = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'trace'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotTraceData>
    assert.ok(traceAfterDelete.data.events.some((e) => e.callId === 'toolu_pair' && e.durationSec === 15))
    const summaryAfterDelete = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'summary'
    })) as SnapshotQueryResponse<SnapshotSummaryData>
    assert.equal(summaryAfterDelete.data.tokens.workerTotal, summaryBefore.data.tokens.workerTotal)

    // A new snapshot without readable Claude source records the gap but keeps known token values.
    const afterDeleteSnap = await mounted.worker.request('snapshot.create', {
      kind: 'run',
      runId: 'run_r1',
      timezone: 'Asia/Shanghai'
    } satisfies SnapshotCreateInput)
    const afterDeleteTrace = (await mounted.worker.request('snapshot.query', {
      snapshotId: afterDeleteSnap.meta.snapshotId,
      revision: afterDeleteSnap.meta.versions.revision,
      kind: 'trace'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotTraceData>
    assert.equal(
      afterDeleteTrace.data.events.some((e) => e.sessionId === 'sid-claude'),
      false,
      'unreadable source yields no fabricated Claude events'
    )
    assert.ok(afterDeleteTrace.data.gaps.some((g) => g.code === 'trace_source_unreadable' && g.sessionId === 'sid-claude'))
    assert.ok(afterDeleteTrace.data.events.some((e) => e.sessionId === 'sid-codex'))
    const afterDeleteSummary = (await mounted.worker.request('snapshot.query', {
      snapshotId: afterDeleteSnap.meta.snapshotId,
      revision: afterDeleteSnap.meta.versions.revision,
      kind: 'summary'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSummaryData>
    assert.equal(afterDeleteSummary.data.tokens.workerTotal, 1070 + 420 + 265)
    assert.ok(afterDeleteSummary.data.missingReasons.length > 0)
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

/** Simulates a caller payload that still carries legacy self-reported authorization fields. */
function withLegacyAuth<T extends object>(input: T, fields: Record<string, unknown>): SnapshotQueryInput {
  return { ...input, ...fields } as unknown as SnapshotQueryInput
}

test('unverified host cannot mint evidence authorization from self-reported IDs, analysis IDs, readable index or arbitrary log roots', async () => {
  const env = evidenceFixture()
  if (!env) return
  const mounted = await mountEvidenceWorker(env)
  try {
    const legacyCreate = {
      kind: 'run',
      runId: 'run_r1',
      timezone: 'Asia/Shanghai',
      authorizedSessionId: 'analysis-1'
    } as unknown as SnapshotCreateInput
    const created = await mounted.worker.request('snapshot.create', legacyCreate)
    const snapshotId = created.meta.snapshotId
    const revision = created.meta.versions.revision

    // The readable private index must never store a plaintext granted session ID.
    const rawIndex = readFileSync(join(env.indexDir, 'specdag-index.sqlite'), 'utf8')
    assert.equal(rawIndex.includes('analysis-1'), false, 'index must not persist plaintext authorization IDs')

    const sqlite = getSqlite()
    assert.ok(sqlite)
    const db = new sqlite.DatabaseSync(join(env.indexDir, 'specdag-index.sqlite'), { readOnly: true })
    let ref = ''
    try {
      const row = db
        .prepare('SELECT ref FROM snapshot_evidence WHERE snapshot_id = ? AND revision = ? ORDER BY rowid ASC LIMIT 1')
        .get(snapshotId, revision)
      assert.ok(row)
      ref = String(row.ref)
    } finally {
      db.close()
    }
    assert.ok(ref)

    // Trace remains unverified without host attestation, even when the caller submits matching IDs.
    const trace = (await mounted.worker.request(
      'snapshot.query',
      withLegacyAuth(
        { snapshotId, revision, kind: 'trace' },
        { requesterSessionId: 'analysis-1', analysisId: 'analysis-1' }
      )
    )) as SnapshotQueryResponse<SnapshotTraceData>
    assert.equal(trace.data.access, 'unverified')
    assert.equal(trace.data.events.length, 0)
    assert.ok(trace.data.gaps.some((g) => g.code === 'host_verification_unavailable'))

    // Evidence body is refused even with matching requester ID, analysis ID, ref and selection.
    const evidence = (await mounted.worker.request(
      'snapshot.query',
      withLegacyAuth(
        {
          snapshotId,
          revision,
          kind: 'evidence',
          ref,
          selection: { dispatchId: 'ctx_claude' },
          maxChars: 1000
        },
        { requesterSessionId: 'analysis-1', analysisId: 'analysis-1' }
      )
    )) as SnapshotQueryResponse<SnapshotEvidenceData>
    assert.equal(evidence.data.status, 'denied')
    assert.equal(evidence.data.available, false)
    assert.equal(evidence.data.snippet, null)
    assert.equal(evidence.data.reason, 'host_verification_unavailable')
    assert.ok(evidence.data.gaps.some((g) => g.code === 'host_verification_unavailable'))
    for (const forbidden of [SECRET, TOKEN, LOCAL_PATH, CLAUDE_OUTPUT_BODY]) {
      assert.equal(JSON.stringify(evidence).includes(forbidden), false)
    }

    // Safe sanitized numeric queries keep working without host identity verification.
    const summary = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'summary'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSummaryData>
    assert.equal(summary.data.tokens.workerTotal, 4800 + 1070 + 420 + 265)
    const tasks = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'tasks'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotTasksData>
    assert.equal(tasks.data.tasks.length, 4)
    const turns = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'turns'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotTurnsData>
    assert.ok(turns.data.turns.length > 0)

    // CLI cannot self-authorize with --requester / --analysis, readable index refs or supplied roots.
    const cliEvidence = await runCli([
      'evidence',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      snapshotId,
      '--revision',
      String(revision),
      '--ref',
      ref,
      '--requester',
      'analysis-1',
      '--analysis',
      'analysis-1',
      '--dispatch',
      'ctx_claude',
      '--max-chars',
      '1000',
      '--orca-dir',
      env.orcaDir,
      '--claude-root',
      env.claudeDir,
      '--codex-root',
      env.codexBase
    ])
    assert.equal(cliEvidence.code, 0, cliEvidence.stderr || cliEvidence.stdout)
    const cliEvidenceJson = JSON.parse(cliEvidence.stdout) as SnapshotQueryResponse<SnapshotEvidenceData>
    assert.equal(cliEvidenceJson.data.status, 'denied')
    assert.equal(cliEvidenceJson.data.available, false)
    assert.equal(cliEvidenceJson.data.snippet, null)
    assert.equal(cliEvidenceJson.data.reason, 'host_verification_unavailable')
    for (const forbidden of [SECRET, TOKEN, LOCAL_PATH, CLAUDE_OUTPUT_BODY]) {
      assert.equal(cliEvidence.stdout.includes(forbidden), false)
    }

    const cliTrace = await runCli([
      'trace',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      snapshotId,
      '--revision',
      String(revision),
      '--requester',
      'analysis-1',
      '--analysis',
      'analysis-1'
    ])
    assert.equal(cliTrace.code, 0, cliTrace.stderr || cliTrace.stdout)
    const cliTraceJson = JSON.parse(cliTrace.stdout) as SnapshotQueryResponse<SnapshotTraceData>
    assert.equal(cliTraceJson.data.access, 'unverified')
    assert.equal(cliTraceJson.data.events.length, 0)
    assert.ok(cliTraceJson.data.gaps.some((g) => g.code === 'host_verification_unavailable'))

    const cliSummary = await runCli([
      'summary',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      snapshotId,
      '--revision',
      String(revision)
    ])
    assert.equal(cliSummary.code, 0, cliSummary.stderr || cliSummary.stdout)
    assert.deepEqual(JSON.parse(cliSummary.stdout), summary)
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('read-only CLI trace and evidence match unverified worker RPC without trusting self-reported IDs or log roots', async () => {
  const env = evidenceFixture()
  if (!env) return
  const mounted = await mountEvidenceWorker(env)
  try {
    const created = await mounted.worker.request('snapshot.create', {
      kind: 'run',
      runId: 'run_r1',
      timezone: 'Asia/Shanghai'
    } satisfies SnapshotCreateInput)
    const snapshotId = created.meta.snapshotId
    const revision = created.meta.versions.revision
    const rootFlags = ['--orca-dir', env.orcaDir, '--claude-root', env.claudeDir, '--codex-root', env.codexBase]

    const sqlite = getSqlite()
    assert.ok(sqlite)
    const db = new sqlite.DatabaseSync(join(env.indexDir, 'specdag-index.sqlite'), { readOnly: true })
    let ref = ''
    try {
      const row = db
        .prepare('SELECT ref FROM snapshot_evidence WHERE snapshot_id = ? AND revision = ? ORDER BY rowid ASC LIMIT 1')
        .get(snapshotId, revision)
      assert.ok(row)
      ref = String(row.ref)
    } finally {
      db.close()
    }
    assert.ok(ref)

    // Trace parity with filters and pagination: both sides stay unverified and return no events.
    const traceInput = withLegacyAuth(
      { snapshotId, revision, kind: 'trace', dispatchId: 'ctx_claude', kinds: ['tool', 'error'], limit: 2 },
      { requesterSessionId: 'analysis-1', analysisId: 'analysis-1' }
    )
    const panelTrace = (await mounted.worker.request('snapshot.query', traceInput)) as SnapshotQueryResponse<SnapshotTraceData>
    assert.equal(panelTrace.data.access, 'unverified')
    assert.equal(panelTrace.data.events.length, 0)
    assert.ok(panelTrace.data.gaps.some((g) => g.code === 'host_verification_unavailable'))
    const cliTrace = await runCli([
      'trace',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      snapshotId,
      '--revision',
      String(revision),
      '--requester',
      'analysis-1',
      '--analysis',
      'analysis-1',
      '--dispatch',
      'ctx_claude',
      '--kind',
      'tool,error',
      '--limit',
      '2'
    ])
    assert.equal(cliTrace.code, 0, cliTrace.stderr || cliTrace.stdout)
    assert.deepEqual(JSON.parse(cliTrace.stdout), panelTrace)

    // Evidence parity: both refuse body with a clear gap even when given valid refs and source roots.
    const evInput = withLegacyAuth(
      {
        snapshotId,
        revision,
        kind: 'evidence',
        ref,
        selection: { dispatchId: 'ctx_claude' },
        maxChars: 1000
      },
      { requesterSessionId: 'analysis-1', analysisId: 'analysis-1' }
    )
    const panelEv = (await mounted.worker.request('snapshot.query', evInput)) as SnapshotQueryResponse<SnapshotEvidenceData>
    assert.equal(panelEv.data.status, 'denied')
    assert.equal(panelEv.data.snippet, null)
    assert.ok(panelEv.data.gaps.some((g) => g.code === 'host_verification_unavailable'))
    const cliEv = await runCli([
      'evidence',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      snapshotId,
      '--revision',
      String(revision),
      '--ref',
      ref,
      '--requester',
      'analysis-1',
      '--analysis',
      'analysis-1',
      '--dispatch',
      'ctx_claude',
      '--max-chars',
      '1000',
      ...rootFlags
    ])
    assert.equal(cliEv.code, 0, cliEv.stderr || cliEv.stdout)
    assert.deepEqual(JSON.parse(cliEv.stdout), panelEv)
    for (const forbidden of [SECRET, TOKEN, LOCAL_PATH, CLAUDE_OUTPUT_BODY, CODEX_OUTPUT_BODY]) {
      assert.equal(cliEv.stdout.includes(forbidden), false)
      assert.equal(cliTrace.stdout.includes(forbidden), false)
    }

    // Safe sanitized numeric queries remain identical between Worker and CLI.
    for (const kind of ['summary', 'tasks', 'turns'] as const) {
      const panelResponse = await mounted.worker.request('snapshot.query', { snapshotId, revision, kind })
      const cliResponse = await runCli([
        kind,
        '--index-dir',
        env.indexDir,
        '--snapshot',
        snapshotId,
        '--revision',
        String(revision)
      ])
      assert.equal(cliResponse.code, 0, cliResponse.stderr || cliResponse.stdout)
      assert.deepEqual(JSON.parse(cliResponse.stdout), panelResponse)
    }
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})
