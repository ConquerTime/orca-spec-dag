import { strict as assert } from 'node:assert'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'orca/testing'
import type { StoragePort } from '../src/githubSync.ts'
import type { LocalDispatchRecord } from '../src/localOrchestration.ts'
import {
  parseProviderText,
  providerCoverageNote,
  sumTokenEvents,
  TokenFileTailer,
  TokenTailer
} from '../src/tokenTailer.ts'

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

test('four-provider parsing preserves new input, output, cache read/write and coverage notes', () => {
  // Codex raw input 1,000 includes cached 800; output 100; no cache write.
  const codex = [
    JSON.stringify({ type: 'turn_context', payload: { model: 'codex-x' } }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-25T10:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100 },
          total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100 }
        }
      }
    })
  ].join('\n')
  const xEvs = parseProviderText('codex', codex)
  assert.equal(xEvs.length, 1)
  assert.equal(xEvs[0].input, 200)
  assert.equal(xEvs[0].cacheRead, 800)
  assert.equal(xEvs[0].output, 100)
  assert.equal(xEvs[0].cacheWrite, 0)
  const xBucket = sumTokenEvents(xEvs)
  assert.equal(xBucket.total, 1100)
  assert.equal(xBucket.nonCache, 300)
  assert.equal(xBucket.cacheHitRate, 80)

  // Claude keeps cache creation (write) separate from new input.
  const claude = [
    JSON.stringify({
      type: 'assistant',
      requestId: 'r1',
      timestamp: '2026-12-25T10:00:00Z',
      message: {
        id: 'm1',
        model: 'claude-a',
        usage: { input_tokens: 200, output_tokens: 100, cache_read_input_tokens: 800, cache_creation_input_tokens: 50 }
      }
    })
  ].join('\n')
  const cEvs = parseProviderText('claude', claude)
  assert.equal(cEvs.length, 1)
  assert.equal(cEvs[0].input, 200)
  assert.equal(cEvs[0].cacheRead, 800)
  assert.equal(cEvs[0].cacheWrite, 50)

  // Antigravity keeps cache read/write and merges thinking into output.
  const agy = [
    JSON.stringify({
      model: 'agy-1',
      step_index: 1,
      created_at: '2026-12-25T10:00:00Z',
      input_tokens: 200,
      output_tokens: 80,
      thinking_tokens: 20,
      cache_read_tokens: 800,
      cache_creation_tokens: 40
    })
  ].join('\n')
  const aEvs = parseProviderText('antigravity', agy)
  assert.equal(aEvs.length, 1)
  assert.equal(aEvs[0].input, 200)
  assert.equal(aEvs[0].output, 100)
  assert.equal(aEvs[0].cacheRead, 800)
  assert.equal(aEvs[0].cacheWrite, 40)

  // OMP keeps cache write and model change.
  const omp = [
    JSON.stringify({ type: 'model_change', model: 'omp-m' }),
    JSON.stringify({
      timestamp: '2026-12-25T10:00:00Z',
      message: { usage: { input: 200, output: 100, cacheRead: 800, cacheWrite: 25 } }
    })
  ].join('\n')
  const oEvs = parseProviderText('omp', omp)
  assert.equal(oEvs.length, 1)
  assert.equal(oEvs[0].input, 200)
  assert.equal(oEvs[0].output, 100)
  assert.equal(oEvs[0].cacheRead, 800)
  assert.equal(oEvs[0].cacheWrite, 25)

  // Coverage explanation exists for all four providers and unknown fallback.
  for (const p of ['claude', 'codex', 'antigravity', 'omp']) {
    const note = providerCoverageNote(p)
    assert.ok(note && note.length > 10, `missing coverage note for ${p}`)
  }
  assert.ok(providerCoverageNote('unknown').length > 0)
})

function makeSessionEnv(nowMs = 20_000 * 1000) {
  const sqlite = getSqlite()
  if (!sqlite) return null
  const root = mkdtempSync(join(tmpdir(), 'specdag-attr-'))
  const orcaDir = join(root, 'orca')
  const claudeDir = join(root, 'claude', 'p')
  mkdirSync(orcaDir, { recursive: true })
  mkdirSync(claudeDir, { recursive: true })
  const dbPath = join(orcaDir, 'agent-session-domain.db')
  const db = new sqlite.DatabaseSync(dbPath)
  db.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
  const ins = db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
  ins.run(
    'sid-shared',
    JSON.stringify({ provider: 'claude', options: { model: 'claude-s' }, providerHandleChain: [{ handle: { sessionId: 'csid-shared' } }] })
  )
  ins.run(
    'sid-excl',
    JSON.stringify({ provider: 'claude', options: { model: 'claude-e' }, providerHandleChain: [{ handle: { sessionId: 'csid-excl' } }] })
  )
  ins.run(
    'sid-coord',
    JSON.stringify({ provider: 'claude', options: { model: 'claude-c' }, providerHandleChain: [{ handle: { sessionId: 'csid-coord' } }] })
  )
  db.close()
  const writeClaude = (
    csid: string,
    rows: Array<{ id: string; reqId: string; timestamp?: string; input: number; output?: number }>
  ) => {
    const lines = rows.map((row) =>
      JSON.stringify({
        type: 'assistant',
        requestId: row.reqId,
        ...(row.timestamp ? { timestamp: row.timestamp } : {}),
        message: {
          id: row.id,
          model: 'claude-m',
          usage: { input_tokens: row.input, output_tokens: row.output ?? 0, cache_read_input_tokens: 0 }
        }
      })
    )
    writeFileSync(join(claudeDir, `${csid}.jsonl`), lines.join('\n') + '\n', 'utf8')
  }
  const mkDispatch = (
    dispatchId: string,
    sid: string,
    startTs: number,
    endTs: number,
    status = 'completed'
  ): LocalDispatchRecord => ({
    dispatchId,
    taskId: `task-${dispatchId}`,
    runId: 'run1',
    assigneeSessionId: sid,
    creatorSessionId: null,
    status,
    dispatchedAt: new Date(startTs * 1000).toISOString(),
    completedAt: new Date(endTs * 1000).toISOString(),
    startTs,
    endTs,
    retryOfDispatchId: null,
    followUpOfDispatchId: null,
    worktreeId: null,
    worktreeName: null,
    terminalHandle: null,
    dockModel: null,
    lastFailure: ''
  })
  const tailerEnv = {
    orcaAppDir: orcaDir,
    claudeRoot: join(root, 'claude'),
    codexBase: join(root, 'codex'),
    agyCliRoot: join(root, 'agy'),
    ompBase: join(root, 'omp'),
    nowMs: () => nowMs
  }
  return { root, claudeDir, writeClaude, mkDispatch, tailerEnv }
}

test('coordinator windows count cross-run overlapping events once and leave gaps when start or attribution is missing', async () => {
  const env = makeSessionEnv()
  if (!env) return
  try {
    env.writeClaude('csid-coord', [
      { id: 'c1', reqId: 'r1', timestamp: new Date(1100 * 1000).toISOString(), input: 100 },
      { id: 'c2', reqId: 'r2', timestamp: new Date(2500 * 1000).toISOString(), input: 200 },
      { id: 'c3', reqId: 'r3', timestamp: new Date(3500 * 1000).toISOString(), input: 300 },
      { id: 'c4', reqId: 'r4', timestamp: new Date(5000 * 1000).toISOString(), input: 400 },
      { id: 'c5', reqId: 'r5', input: 500 }
    ])
    const tailer = new TokenTailer(env.tailerEnv)
    const res = await tailer.collect({
      dispatches: [],
      coordinatorWindows: [
        { runId: 'run1', sessionId: 'sid-coord', startTs: 1000, endTs: 3000 },
        { runId: 'run2', sessionId: 'sid-coord', startTs: 2000, endTs: 4000 }
      ],
      allowRescan: false
    })
    // [1000,3000) and [2000,4000) overlap at [2000,3000): c2 is counted once, never in either Run.
    assert.equal(res.byCoordinatorSessionRun.get('run1:sid-coord')?.bucket.total, 100)
    assert.equal(res.byCoordinatorSessionRun.get('run2:sid-coord')?.bucket.total, 300)
    const pending = res.coordinatorPending ?? []
    const sumByReason = new Map<string, number>()
    for (const ev of pending) {
      sumByReason.set(ev.reason, (sumByReason.get(ev.reason) ?? 0) + ev.input + ev.output + ev.cacheRead + ev.cacheWrite)
    }
    assert.equal(sumByReason.get('overlapping_runs'), 200)
    assert.equal(sumByReason.get('no_matching_run'), 400)
    assert.equal(sumByReason.get('missing_event_time'), 500)

    // A window without a start is never guessed: it stays a gap and cannot claim events.
    const noStart = await tailer.collect({
      dispatches: [],
      coordinatorWindows: [{ runId: 'run3', sessionId: 'sid-coord', startTs: null, endTs: 6000 }],
      allowRescan: false
    })
    assert.equal(noStart.byCoordinatorSessionRun.get('run3:sid-coord')?.bucket.total, 0)
    assert.ok(noStart.coordinatorWindowGaps?.some((g) => g.runId === 'run3' && g.reason === 'missing_start'))
    const noStartPending = noStart.coordinatorPending ?? []
    assert.ok(noStartPending.some((e) => e.reason === 'missing_start'))
    assert.ok(noStartPending.filter((e) => e.reason !== 'missing_event_time').every((e) => e.reason === 'missing_start'))
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('shared-session attribution keeps unique-window events, leaves overlap/no-match/missing-time pending, and dedupes references', async () => {
  const env = makeSessionEnv()
  if (!env) return
  try {
    env.writeClaude('csid-shared', [
      { id: 'm1', reqId: 'r1', timestamp: new Date(2000 * 1000).toISOString(), input: 10 },
      { id: 'm2', reqId: 'r2', timestamp: new Date(3000 * 1000).toISOString(), input: 20 },
      { id: 'm3', reqId: 'r3', timestamp: new Date(4100 * 1000).toISOString(), input: 40 },
      { id: 'm4', reqId: 'r4', timestamp: new Date(6000 * 1000).toISOString(), input: 30 },
      { id: 'm5', reqId: 'r5', timestamp: new Date(9000 * 1000).toISOString(), input: 50 },
      { id: 'm6', reqId: 'r6', input: 60 }
    ])
    env.writeClaude('csid-excl', [
      { id: 'e1', reqId: 're1', timestamp: new Date(1500 * 1000).toISOString(), input: 7 },
      { id: 'e2', reqId: 're2', timestamp: new Date(9000 * 1000).toISOString(), input: 8 },
      { id: 'e3', reqId: 're3', input: 9 }
    ])

    const d1 = env.mkDispatch('d1', 'sid-shared', 1000, 3000)
    const d2 = env.mkDispatch('d2', 'sid-shared', 3000, 5000)
    const d3 = env.mkDispatch('d3', 'sid-shared', 4000, 6000)
    const d4 = env.mkDispatch('d4', 'sid-shared', 6000, 7000)
    const dExcl = env.mkDispatch('d-excl', 'sid-excl', 1000, 2000)

    const tailer = new TokenTailer(env.tailerEnv)
    const res = await tailer.collect({
      dispatches: [d1, d2, d3, d4, dExcl, d1, d2],
      coordinatorWindows: [],
      allowRescan: false
    })

    // Unique-window hits only; touching boundary event at 3000 belongs to d2, at 6000 to d4.
    assert.equal(res.byDispatch.get('d1')?.usage.total, 10)
    assert.equal(res.byDispatch.get('d2')?.usage.total, 20)
    assert.equal(res.byDispatch.get('d3')?.usage.total, 0)
    assert.equal(res.byDispatch.get('d4')?.usage.total, 30)
    assert.equal(res.byDispatch.get('d1')?.provenance, 'exact_window_split')
    assert.equal(res.byDispatch.get('d1')?.events?.length, 1)

    // Exclusive session keeps all usage (including untimed/outside-window events) with exact_exclusive.
    assert.equal(res.byDispatch.get('d-excl')?.usage.total, 7 + 8 + 9)
    assert.equal(res.byDispatch.get('d-excl')?.provenance, 'exact_exclusive')

    // Overlap / no-match / missing-time events stay pending and are never pushed to nearest dispatch.
    const pending = res.pending ?? []
    const byReason = new Map<string, number>()
    for (const ev of pending) byReason.set(ev.reason, (byReason.get(ev.reason) ?? 0) + ev.input)
    assert.equal(byReason.get('overlapping_dispatches'), 40)
    assert.equal(byReason.get('no_matching_dispatch'), 50)
    assert.equal(byReason.get('missing_event_time'), 60)
    assert.equal(sumTokenEvents(pending).total, 150)
    const dispatchTotal = [...res.byDispatch.values()].reduce((s, m) => s + m.usage.total, 0)
    assert.equal(dispatchTotal, 10 + 20 + 30 + 24)
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('L2 summary without event detail re-reads source, otherwise reports summary_only or unknown', async () => {
  const env = makeSessionEnv(Date.now() + 600_000)
  if (!env) return
  try {
    env.writeClaude('csid-excl', [
      { id: 'e1', reqId: 'r1', timestamp: new Date(1500 * 1000).toISOString(), input: 100, output: 20 }
    ])
    const { store, port } = makeMemoryStorage()
    const dispatch = env.mkDispatch('d1', 'sid-excl', 1000, 2000)
    const t1 = new TokenTailer(env.tailerEnv)
    const r1 = await t1.collect({ dispatches: [dispatch], coordinatorWindows: [], storage: port })
    assert.equal(r1.byDispatch.get('d1')?.detail, 'events')
    const blob = store.get('tokenCache.v1') as { entries: Record<string, { compactEvents?: unknown[] }> }
    assert.ok(blob.entries['sid-excl'].compactEvents)

    // Strip event detail to simulate an insufficient summary; source is re-read (回源).
    delete blob.entries['sid-excl'].compactEvents
    store.set('tokenCache.v1', blob)
    const t2 = new TokenTailer(env.tailerEnv)
    const r2 = await t2.collect({ dispatches: [dispatch], coordinatorWindows: [], storage: port })
    assert.equal(r2.cacheHits, 0)
    const m2 = r2.byDispatch.get('d1')!
    assert.equal(m2.detail, 'events')
    assert.equal(m2.events?.length, 1)
    assert.equal(m2.usage.total, 120)

    // Summary-only cache + missing source => explicit summary_only (windowed usage unknown, full bill kept).
    const blob2 = store.get('tokenCache.v1') as { entries: Record<string, { compactEvents?: unknown[] }> }
    delete blob2.entries['sid-excl'].compactEvents
    store.set('tokenCache.v1', blob2)
    rmSync(join(env.claudeDir, 'csid-excl.jsonl'))
    const t3 = new TokenTailer(env.tailerEnv)
    const r3 = await t3.collect({ dispatches: [dispatch], coordinatorWindows: [], storage: port })
    const m3 = r3.byDispatch.get('d1')!
    assert.equal(m3.detail, 'summary_only')
    assert.equal(m3.usage.total, 120)
    assert.deepEqual(m3.events, [])

    // Shared session with summary-only cache cannot be split: listed as pending summary_only, dispatches unknown.
    env.writeClaude('csid-shared', [
      { id: 'x', reqId: 'rx', timestamp: new Date(1500 * 1000).toISOString(), input: 60 }
    ])
    const shared = [env.mkDispatch('s1', 'sid-shared', 1000, 2000), env.mkDispatch('s2', 'sid-shared', 2000, 3000)]
    const t4 = new TokenTailer(env.tailerEnv)
    await t4.collect({ dispatches: [shared[0]], coordinatorWindows: [], storage: port })
    const blob3 = store.get('tokenCache.v1') as { entries: Record<string, { compactEvents?: unknown[] }> }
    delete blob3.entries['sid-shared'].compactEvents
    store.set('tokenCache.v1', blob3)
    rmSync(join(env.claudeDir, 'csid-shared.jsonl'))
    const t5 = new TokenTailer(env.tailerEnv)
    const r5 = await t5.collect({ dispatches: shared, coordinatorWindows: [], storage: port })
    assert.equal(r5.byDispatch.get('s1')?.provenance, 'unknown_missing')
    assert.equal(r5.byDispatch.get('s1')?.detail, 'summary_only')
    assert.ok((r5.pending ?? []).some((e) => e.reason === 'summary_only' && e.input === 60))
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})
