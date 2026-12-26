import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockHost, mountWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createWorkerRuntime, type WorkerRuntimeController } from '../src/worker.ts'
import type {
  SnapshotEvidenceTrustPort,
  SnapshotEvidenceTrustRequest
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

export function getSqlite(): SqliteMod | null {
  const get = process.getBuiltinModule
  if (typeof get !== 'function') return null
  return (get('node:sqlite') as SqliteMod | undefined) ?? null
}

export const SECRET = 'sk-1234567890abcdefghij'
export const TOKEN = 'tok-1234567890abcdef'
export const LOCAL_PATH = '/Users/alice/private/repo/config.env'
export const CLAUDE_OUTPUT_BODY = 'CLAUDE_TOOL_OUTPUT_BODY_SHOULD_NOT_BE_INDEXED'
export const CODEX_OUTPUT_BODY = 'CODEX_TOOL_OUTPUT_BODY_SHOULD_NOT_BE_INDEXED'
const CLI_PATH = fileURLToPath(new URL('../bin/specdag-query.mjs', import.meta.url))

export function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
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

