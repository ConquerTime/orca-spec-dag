import { strict as assert } from 'node:assert'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'orca/testing'
import type { StoragePort } from '../src/githubSync.ts'
import type { LocalDispatchRecord } from '../src/localOrchestration.ts'
import { parseProviderText, TokenFileTailer, TokenTailer } from '../src/tokenTailer.ts'

type SqliteDb = { exec(sql: string): void; prepare(sql: string): { run(...args: unknown[]): void }; close(): void }
type SqliteMod = { DatabaseSync: new (path: string) => SqliteDb }

function getSqlite(): SqliteMod | null {
  const get = process.getBuiltinModule
  if (typeof get !== 'function') return null
  return (get('node:sqlite') as SqliteMod | undefined) ?? null
}

function makeMemoryStorage(): { store: Map<string, unknown>; port: StoragePort } {
  const store = new Map<string, unknown>()
  return {
    store,
    port: {
      get: async (k) => store.get(k) ?? null,
      set: async (k, v) => { store.set(k, v) }
    }
  }
}

test('parseProviderText deduplicates all 4 providers accurately', () => {
  // Claude: duplicate message.id:requestId keeps max usage, skips <synthetic>
  const claude = [
    JSON.stringify({ type: 'assistant', requestId: 'r1', timestamp: '2026-12-25T10:00:00Z', message: { id: 'm1', model: 'claude-a', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 } } }),
    JSON.stringify({ type: 'assistant', requestId: 'r1', timestamp: '2026-12-25T10:00:01Z', message: { id: 'm1', model: 'claude-a', usage: { input_tokens: 10, output_tokens: 25, cache_read_input_tokens: 100, cache_creation_input_tokens: 4 } } }),
    JSON.stringify({ type: 'assistant', requestId: 'r2', message: { id: 'm2', model: '<synthetic>', usage: { input_tokens: 999, output_tokens: 999 } } })
  ].join('\n')
  const cEvs = parseProviderText('claude', claude)
  assert.equal(cEvs.length, 1)
  assert.equal(cEvs[0].output, 25)
  assert.equal(cEvs[0].cacheRead, 100)
  assert.equal(cEvs[0].cacheWrite, 4)

  // Codex: deduplicates total_token_usage signature & subtracts cached from input
  const codex = [
    JSON.stringify({ type: 'turn_context', payload: { model: 'codex-x' } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-25T10:00:00Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 150, cached_input_tokens: 100, output_tokens: 20 }, total_token_usage: { input_tokens: 150, cached_input_tokens: 100, output_tokens: 20 } } } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-25T10:00:01Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 150, cached_input_tokens: 100, output_tokens: 20 }, total_token_usage: { input_tokens: 150, cached_input_tokens: 100, output_tokens: 20 } } } })
  ].join('\n')
  const xEvs = parseProviderText('codex', codex)
  assert.equal(xEvs.length, 1)
  assert.equal(xEvs[0].input, 50)
  assert.equal(xEvs[0].cacheRead, 100)
  assert.equal(xEvs[0].output, 20)

  // Antigravity: overwrites by step_index & sums output + thinking_tokens
  const agy = [
    JSON.stringify({ model: 'agy-1', step_index: 3, input_tokens: 20, output_tokens: 10, thinking_tokens: 5, cache_read_tokens: 80 }),
    JSON.stringify({ model: 'agy-1', step_index: 3, input_tokens: 20, output_tokens: 12, thinking_tokens: 8, cache_read_tokens: 90 })
  ].join('\n')
  const aEvs = parseProviderText('antigravity', agy)
  assert.equal(aEvs.length, 1)
  assert.equal(aEvs[0].output, 20)
  assert.equal(aEvs[0].cacheRead, 90)

  // OMP: tracks model_change & reads message.usage
  const omp = [
    JSON.stringify({ type: 'model_change', model: 'omp-m' }),
    JSON.stringify({ timestamp: '2026-12-25T10:00:00Z', message: { usage: { input: 40, output: 15, cacheRead: 200, cacheWrite: 10 } } })
  ].join('\n')
  const oEvs = parseProviderText('omp', omp)
  assert.equal(oEvs.length, 1)
  assert.equal(oEvs[0].model, 'omp-m')
  assert.equal(oEvs[0].cacheRead, 200)
})

test('TokenFileTailer incrementally tails appends, ignores partial lines, and resets on truncation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'specdag-tail-'))
  try {
    const file = join(dir, 'session.jsonl')
    const line1 = JSON.stringify({ type: 'assistant', requestId: 'r1', message: { id: 'm1', model: 'claude-1', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0 } } })
    writeFileSync(file, `${line1}\n{"type":"assist`, 'utf8')

    const tailer = new TokenFileTailer()
    const first = tailer.readFileEvents('claude', file)!
    assert.equal(first.events.length, 1)
    assert.equal(first.events[0].input, 10)
    assert.equal(tailer.fullReparseCount, 1)

    // Complete partial line + add line2 (append only — must NOT full reparse!)
    const line2 = JSON.stringify({ type: 'assistant', requestId: 'r2', message: { id: 'm2', model: 'claude-1', usage: { input_tokens: 30, output_tokens: 15, cache_read_input_tokens: 50 } } })
    const restOfLine1 = `ant","requestId":"r3","message":{"id":"m3","model":"claude-1","usage":{"input_tokens":5,"output_tokens":2}}}\n`
    appendFileSync(file, restOfLine1 + line2 + '\n', 'utf8')

    const second = tailer.readFileEvents('claude', file)!
    assert.equal(second.events.length, 3)
    assert.equal(tailer.fullReparseCount, 1)
    assert.equal(second.events.reduce((s, e) => s + e.input, 0), 45)

    // Truncate file -> must reset & reparse from byte 0
    writeFileSync(file, `${line2}\n`, 'utf8')
    const third = tailer.readFileEvents('claude', file)!
    assert.equal(third.events.length, 1)
    assert.equal(third.events[0].input, 30)
    assert.equal(tailer.fullReparseCount, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('TokenTailer writes compact L2 cache for settled sessions without paths/text and invalidates on change', async () => {
  const sqlite = getSqlite()
  if (!sqlite) return

  const root = mkdtempSync(join(tmpdir(), 'specdag-l2-'))
  try {
    const orcaDir = join(root, 'orca')
    const claudeDir = join(root, 'claude', 'proj')
    mkdirSync(orcaDir, { recursive: true })
    mkdirSync(claudeDir, { recursive: true })

    const sessId = 'sess-settled-1'
    const csid = 'claude-uuid-1234'
    const logFile = join(claudeDir, `${csid}.jsonl`)
    const l1 = JSON.stringify({ type: 'assistant', requestId: 'r1', message: { id: 'm1', model: 'claude-z', usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 300 } } })
    writeFileSync(logFile, `${l1}\n`, 'utf8')

    const dbPath = join(orcaDir, 'agent-session-domain.db')
    const db = new sqlite.DatabaseSync(dbPath)
    db.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
    db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(
      sessId,
      JSON.stringify({ provider: 'claude', options: { model: 'claude-z' }, providerHandleChain: [{ handle: { sessionId: csid } }] })
    )
    db.close()

    const { store, port } = makeMemoryStorage()
    const farFuture = Date.now() + 600_000
    const dispatch: LocalDispatchRecord = {
      dispatchId: 'd1',
      taskId: 't1',
      runId: 'r1',
      assigneeSessionId: sessId,
      creatorSessionId: null,
      status: 'completed',
      dispatchedAt: '2026-12-25 00:00:00',
      completedAt: '2026-12-25 00:05:00',
      startTs: 1000,
      endTs: 1300,
      retryOfDispatchId: null,
      followUpOfDispatchId: null,
      worktreeId: null,
      worktreeName: null,
      terminalHandle: null,
      dockModel: null,
      lastFailure: ''
    }

    // First run populates L2 cache
    const t1 = new TokenTailer({ orcaAppDir: orcaDir, claudeRoot: join(root, 'claude'), codexBase: join(root, 'codex'), agyCliRoot: join(root, 'agy'), ompBase: join(root, 'omp'), nowMs: () => farFuture })
    const res1 = await t1.collect({ dispatches: [dispatch], coordinatorWindows: [], storage: port })
    assert.equal(res1.byDispatch.get('d1')?.usage.total, 450)
    assert.equal(res1.cacheHits, 0)
    const serialized = JSON.stringify(store.get('tokenCache.v1'))
    assert.ok(serialized.length > 0)
    // Must NEVER store absolute file paths or log text
    assert.equal(serialized.includes(claudeDir), false)
    assert.equal(serialized.includes(csid), false)

    // Second instance hits L2 cache cleanly
    const t2 = new TokenTailer({ orcaAppDir: orcaDir, claudeRoot: join(root, 'claude'), codexBase: join(root, 'codex'), agyCliRoot: join(root, 'agy'), ompBase: join(root, 'omp'), nowMs: () => farFuture })
    const res2 = await t2.collect({ dispatches: [dispatch], coordinatorWindows: [], storage: port })
    assert.equal(res2.cacheHits, 1)
    assert.equal(res2.byDispatch.get('d1')?.usage.total, 450)

    // Append to file -> signature changes -> L2 invalidated & reparsed
    const l2 = JSON.stringify({ type: 'assistant', requestId: 'r2', message: { id: 'm2', model: 'claude-z', usage: { input_tokens: 50, output_tokens: 25, cache_read_input_tokens: 0 } } })
    appendFileSync(logFile, `${l2}\n`, 'utf8')
    const t3 = new TokenTailer({ orcaAppDir: orcaDir, claudeRoot: join(root, 'claude'), codexBase: join(root, 'codex'), agyCliRoot: join(root, 'agy'), ompBase: join(root, 'omp'), nowMs: () => farFuture })
    const res3 = await t3.collect({ dispatches: [dispatch], coordinatorWindows: [], storage: port })
    assert.equal(res3.cacheHits, 0)
    assert.equal(res3.byDispatch.get('d1')?.usage.total, 525)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
