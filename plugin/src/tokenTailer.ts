// Mid-track 4-provider Token attribution tailer (Claude / Codex / Antigravity / OMP).
// Uses PK-only agent_session_records lookups (never scans journal_items),
// L1 byte-offset incremental JSONL tailing, L2 compact storage:own cache for settled sessions,
// and global cross-Run deduplication by dispatchId + sessionId.

import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import type { StoragePort } from './githubSync.ts'
import { openReadOnlyDb, parseTsSec, resolveOrcaAppDir, type LocalDispatchRecord } from './localOrchestration.ts'
import type { TokenBucket, TokenProvenance } from './protocol.ts'

export type TailerEnv = {
  orcaAppDir?: string
  claudeRoot?: string
  codexBase?: string
  agyCliRoot?: string
  ompBase?: string
  settledQuietMs?: number
  nowMs?: () => number
}

export type TokenEvent = {
  t: number | null
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type DispatchTokenMetric = {
  dispatchId: string
  sessionId: string
  provider: string
  model: string
  provenance: TokenProvenance
  usage: TokenBucket
  durationSec: number | null
}

export type CoordinatorTokenMetric = {
  sessionId: string
  provider: string
  model: string | null
  provenance: 'interval_approx'
  bucket: TokenBucket
}

export type TokenCollectionResult = {
  byDispatch: Map<string, DispatchTokenMetric>
  byCoordinatorSessionRun: Map<string, CoordinatorTokenMetric> // key: `${runId}:${sessionId}`
  coveragePct: number
  cacheHits: number
  totalSessions: number
  collectedAt: string
}

type FileTailState = {
  provider: string
  size: number
  mtimeMs: number
  byteOffset: number
  lineIdx: number
  model: string
  prevTotalSig: string
  dedupMap: Map<string, TokenEvent>
  events: TokenEvent[]
}

type CompactEventTuple = [number | null, number, number, number, number]

type L2CacheEntry = {
  sig: string
  provider: string
  model: string | null
  bucket: TokenBucket
  compactEvents?: CompactEventTuple[]
  lastAccessedAt: number
}

type L2CacheBlob = {
  version: 1
  entries: Record<string, L2CacheEntry>
}

const L2_CACHE_KEY = 'tokenCache.v1'
const L2_MAX_BYTES = 1_800_000
const DEFAULT_SETTLED_QUIET_MS = 120_000
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'circuit_broken', 'abandoned', 'stopped'])

export function emptyTokenBucket(): TokenBucket {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    nonCache: 0,
    turns: 0,
    cacheHitRate: 0,
    primaryModel: null
  }
}

export function sumTokenEvents(events: TokenEvent[]): TokenBucket {
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  const modelCounts = new Map<string, number>()
  for (const e of events) {
    input += e.input
    output += e.output
    cacheRead += e.cacheRead
    cacheWrite += e.cacheWrite
    if (e.model) modelCounts.set(e.model, (modelCounts.get(e.model) ?? 0) + 1)
  }
  let primaryModel: string | null = null
  let maxCount = 0
  for (const [m, c] of modelCounts) {
    if (c > maxCount) {
      maxCount = c
      primaryModel = m
    }
  }
  const denom = input + cacheRead
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
    nonCache: input + output + cacheWrite,
    turns: events.length,
    cacheHitRate: denom > 0 ? Math.round((cacheRead / denom) * 1000) / 10 : 0,
    primaryModel
  }
}

export function mergeTokenBuckets(buckets: TokenBucket[]): TokenBucket {
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let turns = 0
  const modelWeight = new Map<string, number>()
  for (const b of buckets) {
    input += b.input
    output += b.output
    cacheRead += b.cacheRead
    cacheWrite += b.cacheWrite
    turns += b.turns
    if (b.primaryModel && b.turns > 0) {
      modelWeight.set(b.primaryModel, (modelWeight.get(b.primaryModel) ?? 0) + b.turns)
    }
  }
  let primaryModel: string | null = null
  let maxW = 0
  for (const [m, w] of modelWeight) {
    if (w > maxW) {
      maxW = w
      primaryModel = m
    }
  }
  const denom = input + cacheRead
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
    nonCache: input + output + cacheWrite,
    turns,
    cacheHitRate: denom > 0 ? Math.round((cacheRead / denom) * 1000) / 10 : 0,
    primaryModel
  }
}

function consumeLineIntoState(state: FileTailState, line: string): void {
  const trimmed = line.trim()
  if (!trimmed) {
    state.lineIdx++
    return
  }
  let r: Record<string, unknown>
  try {
    r = JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    state.lineIdx++
    return
  }
  const idx = state.lineIdx++

  if (state.provider === 'claude') {
    if (r.type !== 'assistant') return
    const msg = r.message && typeof r.message === 'object' ? (r.message as Record<string, unknown>) : {}
    const uso = msg.usage && typeof msg.usage === 'object' ? (msg.usage as Record<string, unknown>) : null
    const model = typeof msg.model === 'string' ? msg.model : ''
    if (!uso || !model || model === '<synthetic>') return
    const mid = typeof msg.id === 'string' ? msg.id : ''
    const reqId = typeof r.requestId === 'string' ? r.requestId : ''
    const key = mid && reqId ? `${mid}:${reqId}` : mid || `line:${idx}`
    const ev: TokenEvent = {
      t: parseTsSec(r.timestamp),
      model,
      input: Number(uso.input_tokens ?? 0) || 0,
      output: Number(uso.output_tokens ?? 0) || 0,
      cacheRead: Number(uso.cache_read_input_tokens ?? 0) || 0,
      cacheWrite: Number(uso.cache_creation_input_tokens ?? 0) || 0
    }
    const prev = state.dedupMap.get(key)
    if (!prev || (ev.output >= prev.output && ev.input + ev.cacheRead >= prev.input + prev.cacheRead)) {
      state.dedupMap.set(key, ev)
    }
    return
  }

  if (state.provider === 'codex') {
    const p = r.payload && typeof r.payload === 'object' ? (r.payload as Record<string, unknown>) : {}
    if (r.type === 'turn_context' && typeof p.model === 'string' && p.model) state.model = p.model
    if (r.type === 'event_msg' && p.type === 'token_count') {
      const info = p.info && typeof p.info === 'object' ? (p.info as Record<string, unknown>) : {}
      const uso = info.last_token_usage && typeof info.last_token_usage === 'object'
        ? (info.last_token_usage as Record<string, unknown>)
        : null
      const tot = info.total_token_usage && typeof info.total_token_usage === 'object'
        ? (info.total_token_usage as Record<string, unknown>)
        : {}
      if (!uso) return
      const sig = `${tot.input_tokens ?? ''}|${tot.output_tokens ?? ''}|${tot.cached_input_tokens ?? ''}`
      if (sig !== '||' && sig === state.prevTotalSig) return
      state.prevTotalSig = sig
      const cached = Number(uso.cached_input_tokens ?? 0) || 0
      const rawIn = Number(uso.input_tokens ?? 0) || 0
      state.events.push({
        t: parseTsSec(r.timestamp),
        model: state.model,
        input: Math.max(0, rawIn - cached),
        output: Number(uso.output_tokens ?? 0) || 0,
        cacheRead: cached,
        cacheWrite: 0
      })
    }
    return
  }

  if (state.provider === 'antigravity') {
    if (typeof r.model === 'string' && r.model.trim()) state.model = r.model.trim()
    const hasTok =
      typeof r.input_tokens === 'number' ||
      typeof r.output_tokens === 'number' ||
      typeof r.cache_read_tokens === 'number'
    if (!hasTok) return
    const key = r.step_index !== undefined && r.step_index !== null ? String(r.step_index) : `l${idx}`
    state.dedupMap.set(key, {
      t: parseTsSec(r.created_at ?? r.timestamp),
      model: state.model,
      input: Number(r.input_tokens ?? 0) || 0,
      output: (Number(r.output_tokens ?? 0) || 0) + (Number(r.thinking_tokens ?? 0) || 0),
      cacheRead: Number(r.cache_read_tokens ?? 0) || 0,
      cacheWrite: Number(r.cache_creation_tokens ?? r.cache_write_tokens ?? 0) || 0
    })
    return
  }

  if (state.provider === 'omp') {
    if (r.type === 'model_change' && typeof r.model === 'string' && r.model) state.model = r.model
    const msg = r.message && typeof r.message === 'object' ? (r.message as Record<string, unknown>) : r
    const uso = msg.usage && typeof msg.usage === 'object' ? (msg.usage as Record<string, unknown>) : null
    if (!uso) return
    if (!uso.input && !uso.output && !uso.cacheRead && !uso.totalTokens) return
    state.events.push({
      t: parseTsSec(r.timestamp ?? msg.timestamp),
      model: typeof msg.model === 'string' && msg.model ? msg.model : state.model,
      input: Number(uso.input ?? 0) || 0,
      output: Number(uso.output ?? 0) || 0,
      cacheRead: Number(uso.cacheRead ?? 0) || 0,
      cacheWrite: Number(uso.cacheWrite ?? 0) || 0
    })
  }
}

function finalizeStateEvents(state: FileTailState): TokenEvent[] {
  if (state.provider === 'claude' || state.provider === 'antigravity') {
    return [...state.dedupMap.values()]
  }
  return state.events
}

export class TokenFileTailer {
  private readonly states = new Map<string, FileTailState>()
  public parseCount = 0
  public tailReadBytes = 0
  public fullReparseCount = 0

  readFileEvents(provider: string, filePath: string): { events: TokenEvent[]; size: number; mtimeMs: number } | null {
    let st: { size: number; mtimeMs: number }
    try {
      st = statSync(filePath)
    } catch {
      this.states.delete(filePath)
      return null
    }

    const prev = this.states.get(filePath)
    // Exact cache hit — zero file I/O
    if (prev && prev.provider === provider && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
      return { events: finalizeStateEvents(prev), size: st.size, mtimeMs: st.mtimeMs }
    }

    // Truncation / rewrite reset
    let state: FileTailState
    if (!prev || prev.provider !== provider || st.size < prev.size || st.mtimeMs < prev.mtimeMs) {
      state = {
        provider,
        size: 0,
        mtimeMs: 0,
        byteOffset: 0,
        lineIdx: 0,
        model: provider,
        prevTotalSig: '',
        dedupMap: new Map(),
        events: []
      }
      this.fullReparseCount++
    } else {
      state = prev
    }

    const bytesToRead = st.size - state.byteOffset
    if (bytesToRead > 0) {
      const fd = openSync(filePath, 'r')
      try {
        const buf = Buffer.alloc(bytesToRead)
        let readTotal = 0
        while (readTotal < bytesToRead) {
          const n = readSync(fd, buf, readTotal, bytesToRead - readTotal, state.byteOffset + readTotal)
          if (n <= 0) break
          readTotal += n
        }
        this.tailReadBytes += readTotal
        this.parseCount++

        // Consume strictly up to the last newline byte to stay safe across multi-byte UTF-8 and partial writes
        let lastNewline = -1
        for (let i = readTotal - 1; i >= 0; i--) {
          if (buf[i] === 0x0a) {
            lastNewline = i
            break
          }
        }
        if (lastNewline >= 0) {
          const chunk = Buffer.from(buf.subarray(0, lastNewline)).toString('utf8')
          const lines = chunk.split('\n')
          for (const line of lines) consumeLineIntoState(state, line)
          state.byteOffset += lastNewline + 1
        }
      } finally {
        closeSync(fd)
      }
    }

    state.size = st.size
    state.mtimeMs = st.mtimeMs
    this.states.set(filePath, state)
    return { events: finalizeStateEvents(state), size: st.size, mtimeMs: st.mtimeMs }
  }

  hasCompleteTail(filePath: string): boolean {
    const st = this.states.get(filePath)
    return Boolean(st && st.byteOffset === st.size)
  }

  clear(): void {
    this.states.clear()
  }
}

export function parseProviderText(provider: string, content: string): TokenEvent[] {
  const state: FileTailState = {
    provider,
    size: 0,
    mtimeMs: 0,
    byteOffset: 0,
    lineIdx: 0,
    model: provider,
    prevTotalSig: '',
    dedupMap: new Map(),
    events: []
  }
  for (const line of content.split('\n')) {
    consumeLineIntoState(state, line)
  }
  return finalizeStateEvents(state)
}

function walkFiles(root: string, predicate: (dir: string, name: string) => void, maxDepth = 8): void {
  if (!existsSync(root)) return
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
  while (stack.length) {
    const cur = stack.pop()!
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
    try {
      entries = readdirSync(cur.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (cur.depth < maxDepth) stack.push({ dir: join(cur.dir, ent.name), depth: cur.depth + 1 })
      } else if (ent.isFile()) {
        predicate(cur.dir, ent.name)
      }
    }
  }
}

function computeFileSignature(fileStats: Array<{ path: string; size: number; mtimeMs: number }>): string {
  const raw = fileStats
    .slice()
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => `${f.path}|${f.size}|${Math.floor(f.mtimeMs)}`)
    .join('\n')
  return createHash('sha256').update(raw).digest('hex').slice(0, 16)
}

function partitionEventsAcrossDispatches(
  allEvents: TokenEvent[],
  dlist: LocalDispatchRecord[]
): Map<string, TokenEvent[]> {
  const sorted = dlist.slice().sort((a, b) => (a.startTs ?? 0) - (b.startTs ?? 0))
  const buckets = new Map<string, TokenEvent[]>()
  for (const d of sorted) buckets.set(d.dispatchId, [])

  for (const ev of allEvents) {
    const et = ev.t
    let chosen: string | null = null
    if (et !== null) {
      for (const d of sorted) {
        const start = (d.startTs ?? 0) - 5
        const end = (d.endTs ?? Number.POSITIVE_INFINITY) + 5
        if (et >= start && et <= end) {
          chosen = d.dispatchId
          break
        }
      }
      if (chosen === null) {
        let bestDist = Number.POSITIVE_INFINITY
        for (const d of sorted) {
          const mid = ((d.startTs ?? 0) + (d.endTs ?? d.startTs ?? 0)) / 2
          const dist = Math.abs(et - mid)
          if (dist < bestDist) {
            bestDist = dist
            chosen = d.dispatchId
          }
        }
      }
    }
    const targetId = chosen ?? sorted[0].dispatchId
    buckets.get(targetId)!.push(ev)
  }
  return buckets
}

function normalizeEnv(env?: TailerEnv) {
  return {
    orcaAppDir: resolveOrcaAppDir(env?.orcaAppDir),
    claudeRoot: env?.claudeRoot ?? join(homedir(), '.claude', 'projects'),
    codexBase: env?.codexBase ?? join(homedir(), '.codex'),
    agyCliRoot: env?.agyCliRoot ?? join(homedir(), '.gemini', 'antigravity-cli'),
    ompBase: env?.ompBase ?? join(homedir(), '.omp', 'agent', 'sessions'),
    settledQuietMs: env?.settledQuietMs ?? DEFAULT_SETTLED_QUIET_MS,
    nowMs: env?.nowMs ?? (() => Date.now())
  }
}

export class TokenTailer {
  private readonly env: ReturnType<typeof normalizeEnv>
  private readonly fileTailer = new TokenFileTailer()
  private readonly claudeIdx = new Map<string, string>()
  private readonly codexIdx = new Map<string, string>()
  private readonly agyIdx = new Map<string, string>()
  private readonly ompIdx = new Map<string, string>()
  private scanned = { claude: false, codex: false, agy: false, omp: false }
  private l2Cache: L2CacheBlob | null = null

  constructor(env?: TailerEnv) {
    this.env = normalizeEnv(env)
  }

  getStats() {
    return {
      parseCount: this.fileTailer.parseCount,
      tailReadBytes: this.fileTailer.tailReadBytes,
      fullReparseCount: this.fileTailer.fullReparseCount
    }
  }

  resetIndexes(): void {
    this.claudeIdx.clear()
    this.codexIdx.clear()
    this.agyIdx.clear()
    this.ompIdx.clear()
    this.scanned = { claude: false, codex: false, agy: false, omp: false }
    this.fileTailer.clear()
    this.l2Cache = null
  }

  private async loadL2(storage?: StoragePort): Promise<L2CacheBlob> {
    if (this.l2Cache) return this.l2Cache
    if (!storage) {
      this.l2Cache = { version: 1, entries: {} }
      return this.l2Cache
    }
    try {
      const raw = await storage.get(L2_CACHE_KEY)
      if (raw && typeof raw === 'object') {
        const obj = raw as Partial<L2CacheBlob>
        if (obj.version === 1 && obj.entries && typeof obj.entries === 'object') {
          this.l2Cache = { version: 1, entries: { ...obj.entries } }
          return this.l2Cache
        }
      }
    } catch {
      // ignore corrupted cache
    }
    this.l2Cache = { version: 1, entries: {} }
    return this.l2Cache
  }

  private async saveL2(storage: StoragePort | undefined, cache: L2CacheBlob): Promise<void> {
    if (!storage) return
    // LRU evict if exceeding budget
    let json = JSON.stringify(cache)
    if (Buffer.byteLength(json, 'utf8') > L2_MAX_BYTES) {
      const sortedKeys = Object.keys(cache.entries).sort(
        (a, b) => (cache.entries[a].lastAccessedAt ?? 0) - (cache.entries[b].lastAccessedAt ?? 0)
      )
      for (const k of sortedKeys) {
        delete cache.entries[k]
        json = JSON.stringify(cache)
        if (Buffer.byteLength(json, 'utf8') <= L2_MAX_BYTES * 0.9) break
      }
    }
    await storage.set(L2_CACHE_KEY, cache).catch(() => undefined)
  }

  private ensureProviderIndexed(provider: 'claude' | 'codex' | 'agy' | 'omp', forceRescan = false): void {
    if (this.scanned[provider] && !forceRescan) return
    if (provider === 'claude') {
      walkFiles(this.env.claudeRoot, (dir, name) => {
        if (!name.endsWith('.jsonl')) return
        this.claudeIdx.set(name.slice(0, -6), join(dir, name))
      })
    } else if (provider === 'codex') {
      for (const sub of ['sessions', 'archived_sessions']) {
        walkFiles(join(this.env.codexBase, sub), (dir, name) => {
          if (!name.endsWith('.jsonl')) return
          const stem = name.slice(0, -6)
          if (stem.length >= 36) this.codexIdx.set(stem.slice(-36), join(dir, name))
        })
      }
    } else if (provider === 'agy') {
      for (const base of [join(this.env.orcaAppDir, 'agy-sessions'), this.env.agyCliRoot]) {
        walkFiles(
          base,
          (dir, name) => {
            if (name !== 'transcript.jsonl') return
            if (!dir.endsWith(`${sep}.system_generated${sep}logs`)) return
            const parts = dir.split(sep)
            const bi = parts.indexOf('brain')
            if (bi >= 0 && bi + 1 < parts.length) {
              this.agyIdx.set(parts[bi + 1], join(dir, name))
            }
          },
          10
        )
      }
    } else if (provider === 'omp') {
      walkFiles(this.env.ompBase, (dir, name) => {
        if (!name.endsWith('.jsonl') || !name.includes('_')) return
        const idx = name.lastIndexOf('_')
        this.ompIdx.set(name.slice(idx + 1, -6), join(dir, name))
      })
    }
    this.scanned[provider] = true
  }

  private resolveSessionFiles(rec: Record<string, unknown>, allowRescan: boolean): { provider: string; optModel: string | null; paths: string[] } {
    const provider = typeof rec.provider === 'string' && rec.provider ? rec.provider : 'unknown'
    const options = rec.options && typeof rec.options === 'object' ? (rec.options as Record<string, unknown>) : {}
    const optModel = typeof options.model === 'string' && options.model ? options.model : null
    const chain = Array.isArray(rec.providerHandleChain)
      ? (rec.providerHandleChain as Array<Record<string, unknown>>)
      : []

    const paths: string[] = []
    const seen = new Set<string>()
    const addPath = (p: string | null | undefined) => {
      if (p && !seen.has(p) && existsSync(p)) {
        seen.add(p)
        paths.push(p)
      }
    }

    for (const link of chain) {
      const h = link.handle && typeof link.handle === 'object' ? (link.handle as Record<string, unknown>) : {}
      if (provider === 'claude') {
        const csid = typeof h.sessionId === 'string' ? h.sessionId : ''
        if (!csid) continue
        if (!this.claudeIdx.has(csid)) this.ensureProviderIndexed('claude', allowRescan && this.scanned.claude)
        addPath(this.claudeIdx.get(csid))
      } else if (provider === 'codex') {
        const suf = typeof link.codexRolloutSuffix === 'string' ? link.codexRolloutSuffix : ''
        const direct = suf ? join(this.env.codexBase, 'sessions', suf) : null
        if (direct && existsSync(direct)) {
          addPath(direct)
          continue
        }
        const tid = typeof h.threadId === 'string' ? h.threadId : ''
        if (!tid) continue
        if (!this.codexIdx.has(tid)) this.ensureProviderIndexed('codex', allowRescan && this.scanned.codex)
        addPath(this.codexIdx.get(tid))
      } else if (provider === 'antigravity') {
        const nid = typeof h.nativeId === 'string' ? h.nativeId : ''
        if (!nid) continue
        if (!this.agyIdx.has(nid)) this.ensureProviderIndexed('agy', allowRescan && this.scanned.agy)
        addPath(this.agyIdx.get(nid))
      } else if (provider === 'omp') {
        const nid = typeof h.nativeId === 'string' ? h.nativeId : ''
        if (!nid) continue
        if (!this.ompIdx.has(nid)) this.ensureProviderIndexed('omp', allowRescan && this.scanned.omp)
        addPath(this.ompIdx.get(nid))
      }
    }

    return { provider, optModel, paths }
  }

  private lookupSessionRecords(sessionIds: string[]): Map<string, Record<string, unknown>> {
    const out = new Map<string, Record<string, unknown>>()
    const unique = [...new Set(sessionIds.filter(Boolean))]
    if (unique.length === 0) return out
    const dbPath = join(this.env.orcaAppDir, 'agent-session-domain.db')
    const conn = openReadOnlyDb(dbPath)
    if (!conn) return out
    try {
      // Strictly PK lookup on agent_session_records; NEVER scan journal_items
      for (let i = 0; i < unique.length; i += 200) {
        const chunk = unique.slice(i, i + 200)
        const ph = chunk.map(() => '?').join(',')
        const rows = conn
          .prepare(`SELECT session_id, record_json FROM agent_session_records WHERE session_id IN (${ph})`)
          .all(...chunk)
        for (const r of rows) {
          const sid = String(r.session_id ?? '')
          if (!sid || typeof r.record_json !== 'string') continue
          try {
            const parsed = JSON.parse(r.record_json)
            if (parsed && typeof parsed === 'object') out.set(sid, parsed as Record<string, unknown>)
          } catch {
            // ignore bad record JSON
          }
        }
      }
    } catch {
      // return whatever was loaded
    } finally {
      conn.close()
    }
    return out
  }

  async collect(opts: {
    dispatches: LocalDispatchRecord[]
    coordinatorWindows: Array<{ runId: string; sessionId: string; startTs: number; endTs: number }>
    storage?: StoragePort
    allowRescan?: boolean
  }): Promise<TokenCollectionResult> {
    const cache = await this.loadL2(opts.storage)
    const now = this.env.nowMs()
    let cacheDirty = false
    let cacheHits = 0

    // Deduplicate dispatches globally by dispatchId
    const seenDisp = new Set<string>()
    const bySession = new Map<string, LocalDispatchRecord[]>()
    for (const d of opts.dispatches) {
      if (!d.dispatchId || seenDisp.has(d.dispatchId)) continue
      seenDisp.add(d.dispatchId)
      const sid = d.assigneeSessionId || ''
      const arr = bySession.get(sid) ?? []
      arr.push(d)
      bySession.set(sid, arr)
    }

    const allSessionIds = [
      ...[...bySession.keys()].filter(Boolean),
      ...opts.coordinatorWindows.map((c) => c.sessionId).filter(Boolean)
    ]
    const records = this.lookupSessionRecords(allSessionIds)
    const byDispatch = new Map<string, DispatchTokenMetric>()

    let totalDispatches = 0
    let attributedDispatches = 0
    let rescannedOnce = false

    for (const [sid, dlist] of bySession) {
      totalDispatches += dlist.length
      if (!sid || !records.has(sid)) {
        for (const d of dlist) {
          byDispatch.set(d.dispatchId, {
            dispatchId: d.dispatchId,
            sessionId: sid,
            provider: 'unknown',
            model: d.dockModel || 'unknown',
            provenance: 'unknown_missing',
            usage: emptyTokenBucket(),
            durationSec: d.startTs !== null && d.endTs !== null ? Math.round((d.endTs - d.startTs) * 10) / 10 : null
          })
        }
        continue
      }

      const rec = records.get(sid)!
      const allowRescan = Boolean(opts.allowRescan && !rescannedOnce)
      const resolved = this.resolveSessionFiles(rec, allowRescan)
      if (allowRescan && resolved.paths.length > 0) rescannedOnce = true

      if (resolved.paths.length === 0) {
        for (const d of dlist) {
          byDispatch.set(d.dispatchId, {
            dispatchId: d.dispatchId,
            sessionId: sid,
            provider: resolved.provider,
            model: resolved.optModel || d.dockModel || resolved.provider,
            provenance: 'unknown_missing',
            usage: emptyTokenBucket(),
            durationSec: d.startTs !== null && d.endTs !== null ? Math.round((d.endTs - d.startTs) * 10) / 10 : null
          })
        }
        continue
      }

      const fileStats: Array<{ path: string; size: number; mtimeMs: number }> = []
      let maxMtime = 0
      for (const p of resolved.paths) {
        try {
          const st = statSync(p)
          fileStats.push({ path: p, size: st.size, mtimeMs: st.mtimeMs })
          if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs
        } catch {
          // ignore disappeared file
        }
      }
      const sig = computeFileSignature(fileStats)
      const isSettled =
        dlist.every((d) => TERMINAL_STATUSES.has(d.status)) &&
        maxMtime > 0 &&
        now - maxMtime >= this.env.settledQuietMs

      const l2Hit = cache.entries[sid]
      const canUseL2 =
        Boolean(l2Hit && l2Hit.sig === sig) &&
        (dlist.length === 1 || Boolean(l2Hit?.compactEvents))

      if (canUseL2 && l2Hit) {
        cacheHits++
        l2Hit.lastAccessedAt = now
        if (dlist.length === 1) {
          const d = dlist[0]
          attributedDispatches++
          byDispatch.set(d.dispatchId, {
            dispatchId: d.dispatchId,
            sessionId: sid,
            provider: l2Hit.provider,
            model: l2Hit.model || resolved.optModel || d.dockModel || l2Hit.provider,
            provenance: 'exact_exclusive',
            usage: l2Hit.bucket,
            durationSec: d.startTs !== null && d.endTs !== null ? Math.round((d.endTs - d.startTs) * 10) / 10 : null
          })
        } else {
          const events: TokenEvent[] = (l2Hit.compactEvents ?? []).map(([t, input, output, cacheRead, cacheWrite]) => ({
            t,
            model: l2Hit.model || l2Hit.provider,
            input,
            output,
            cacheRead,
            cacheWrite
          }))
          const split = partitionEventsAcrossDispatches(events, dlist)
          for (const d of dlist) {
            attributedDispatches++
            const usage = sumTokenEvents(split.get(d.dispatchId) ?? [])
            byDispatch.set(d.dispatchId, {
              dispatchId: d.dispatchId,
              sessionId: sid,
              provider: l2Hit.provider,
              model: usage.primaryModel || l2Hit.model || resolved.optModel || d.dockModel || l2Hit.provider,
              provenance: 'exact_window_split',
              usage,
              durationSec: d.startTs !== null && d.endTs !== null ? Math.round((d.endTs - d.startTs) * 10) / 10 : null
            })
          }
        }
        continue
      }

      // L1 incremental tail parse
      const allEvents: TokenEvent[] = []
      for (const p of resolved.paths) {
        const read = this.fileTailer.readFileEvents(resolved.provider, p)
        if (read) allEvents.push(...read.events)
      }

      const fullBucket = sumTokenEvents(allEvents)
      if (isSettled && fileStats.length > 0) {
        const compactEvents: CompactEventTuple[] | undefined =
          dlist.length > 1 && allEvents.length <= 250
            ? allEvents.map((e) => [
                e.t !== null ? Math.round(e.t) : null,
                e.input,
                e.output,
                e.cacheRead,
                e.cacheWrite
              ])
            : undefined
        cache.entries[sid] = {
          sig,
          provider: resolved.provider,
          model: fullBucket.primaryModel ?? resolved.optModel,
          bucket: fullBucket,
          ...(compactEvents ? { compactEvents } : {}),
          lastAccessedAt: now
        }
        cacheDirty = true
      }

      if (dlist.length === 1) {
        const d = dlist[0]
        attributedDispatches++
        byDispatch.set(d.dispatchId, {
          dispatchId: d.dispatchId,
          sessionId: sid,
          provider: resolved.provider,
          model: fullBucket.primaryModel || resolved.optModel || d.dockModel || resolved.provider,
          provenance: 'exact_exclusive',
          usage: fullBucket,
          durationSec: d.startTs !== null && d.endTs !== null ? Math.round((d.endTs - d.startTs) * 10) / 10 : null
        })
      } else {
        const split = partitionEventsAcrossDispatches(allEvents, dlist)
        for (const d of dlist) {
          attributedDispatches++
          const usage = sumTokenEvents(split.get(d.dispatchId) ?? [])
          byDispatch.set(d.dispatchId, {
            dispatchId: d.dispatchId,
            sessionId: sid,
            provider: resolved.provider,
            model: usage.primaryModel || fullBucket.primaryModel || resolved.optModel || d.dockModel || resolved.provider,
            provenance: 'exact_window_split',
            usage,
            durationSec: d.startTs !== null && d.endTs !== null ? Math.round((d.endTs - d.startTs) * 10) / 10 : null
          })
        }
      }
    }

    // Coordinator sessions (approximate interval attribution — kept strictly separate from Worker totals)
    const byCoordinatorSessionRun = new Map<string, CoordinatorTokenMetric>()
    const coordEventsCache = new Map<string, { provider: string; optModel: string | null; events: TokenEvent[] }>()
    for (const cw of opts.coordinatorWindows) {
      const rec = records.get(cw.sessionId)
      if (!rec) continue
      let loaded = coordEventsCache.get(cw.sessionId)
      if (!loaded) {
        const resolved = this.resolveSessionFiles(rec, false)
        if (resolved.paths.length === 0) continue
        const evs: TokenEvent[] = []
        for (const p of resolved.paths) {
          const read = this.fileTailer.readFileEvents(resolved.provider, p)
          if (read) evs.push(...read.events)
        }
        loaded = { provider: resolved.provider, optModel: resolved.optModel, events: evs }
        coordEventsCache.set(cw.sessionId, loaded)
      }
      const winStart = cw.startTs - 60
      const winEnd = cw.endTs + 300
      const windowEvents = loaded.events.filter((e) => e.t !== null && e.t >= winStart && e.t <= winEnd)
      const bucket = sumTokenEvents(windowEvents)
      byCoordinatorSessionRun.set(`${cw.runId}:${cw.sessionId}`, {
        sessionId: cw.sessionId,
        provider: loaded.provider,
        model: bucket.primaryModel ?? loaded.optModel,
        provenance: 'interval_approx',
        bucket
      })
    }

    if (cacheDirty) {
      await this.saveL2(opts.storage, cache)
    }

    const totalSessions = [...bySession.keys()].filter(Boolean).length
    return {
      byDispatch,
      byCoordinatorSessionRun,
      coveragePct: totalDispatches > 0 ? Math.round((attributedDispatches / totalDispatches) * 1000) / 10 : 100,
      cacheHits,
      totalSessions,
      collectedAt: new Date(now).toISOString()
    }
  }
}
