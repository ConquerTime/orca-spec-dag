// Mid-track 4-provider Token attribution tailer (Claude / Codex / Antigravity / OMP).
// Uses PK-only agent_session_records lookups (never scans journal_items),
// L1 byte-offset incremental JSONL tailing, L2 compact storage:own cache for settled sessions,
// and global cross-Run deduplication by dispatchId + sessionId.

import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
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
  /** Stable native identity within a session (provider-prefixed), used for cross-reference dedupe. */
  key?: string
  t: number | null
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

const PROVIDER_COVERAGE_NOTES: Record<string, string> = {
  claude: 'Claude：新增输入取 input_tokens，缓存读/写取 cache_read_input_tokens / cache_creation_input_tokens；忽略合成消息',
  codex: 'Codex：原始 input_tokens 扣除 cached_input_tokens 得新增输入；缓存写取 cache_write_input_tokens / cache_creation_input_tokens（缺省记 0）；重复 total_token_usage 签名已忽略',
  antigravity:
    'Antigravity：按 step_index 覆盖去重；输出含 thinking_tokens；缓存读/写取 cache_read_tokens / cache_creation_tokens；工具、压缩、委派仅在日志含对应记录时展示，缺少可靠请求边界不估算模型活动',
  omp: 'OMP：读取 message.usage 的新增输入、输出、缓存读写；随 message 记录模型；工具按 toolCallId 配对，缺少可靠边界时保留用量事件点',
  unknown: '未知来源：缺少会话记录或日志，无法核对分项（显示未知）'
}

/** Human-readable coverage explanation for one provider's four-part usage extraction. */
export function providerCoverageNote(provider: string): string {
  return PROVIDER_COVERAGE_NOTES[provider] ?? PROVIDER_COVERAGE_NOTES.unknown
}

export type PendingAttributionReason =
  | 'overlapping_dispatches'
  | 'no_matching_dispatch'
  | 'missing_event_time'
  | 'missing_source'
  | 'summary_only'

export type PendingTokenEvent = TokenEvent & {
  sessionId: string
  provider: string
  reason: PendingAttributionReason
}

export type TokenEventDetail = 'events' | 'summary_only' | 'missing'

export type DispatchTokenMetric = {
  dispatchId: string
  sessionId: string
  provider: string
  model: string
  provenance: TokenProvenance
  usage: TokenBucket
  /** Attributed events (deduped, native keys) used for window clipping. */
  events?: TokenEvent[]
  detail?: TokenEventDetail
  durationSec: number | null
}

export type CoordinatorGapReason = 'missing_start' | 'missing_end' | 'missing_source'

export type CoordinatorWindowInput = {
  runId: string
  sessionId: string
  startTs: number | null
  endTs: number | null
  extendedToAsOf?: boolean
  gapReason?: CoordinatorGapReason | null
}

export type CoordinatorWindowInfo = {
  runId: string
  sessionId: string
  startTs: number | null
  endTs: number | null
  extendedToAsOf: boolean
  gapReason: CoordinatorGapReason | null
}

export type CoordinatorPendingReason =
  | 'overlapping_runs'
  | 'no_matching_run'
  | 'missing_event_time'
  | 'missing_start'
  | 'missing_end'

export type PendingCoordinatorEvent = TokenEvent & {
  sessionId: string
  provider: string
  runIds: string[]
  reason: CoordinatorPendingReason
}

export type CoordinatorWindowGap = {
  runId: string
  sessionId: string
  reason: CoordinatorGapReason
}

export type CoordinatorTokenMetric = {
  sessionId: string
  provider: string
  model: string | null
  provenance: 'interval_approx'
  bucket: TokenBucket
  runId?: string
  startTs?: number | null
  endTs?: number | null
  extendedToAsOf?: boolean
  events?: TokenEvent[]
  gapReason?: CoordinatorGapReason | null
}

export type SessionTraceSourceFile = {
  /** Content fingerprint; raw text stays in memory only and is never written to the index. */
  version: string
  content: string
  /** Set for sidecar sub-agent transcripts so records inherit the child agent identity. */
  agentId?: string | null
  parentAgentId?: string | null
}

export type SessionTraceSource = {
  sessionId: string
  provider: string
  available: boolean
  reason: 'missing_session_record' | 'missing_source_file' | 'read_error' | 'unsupported_provider' | null
  /** Session-level source version over the ordered file fingerprints. */
  version: string | null
  files: SessionTraceSourceFile[]
}

/** Independent usage for a standalone session (e.g. an AI analysis chat), never attributed to tasks. */
export type SessionUsageSummary = {
  sessionId: string
  status: 'known' | 'missing'
  provider: string
  model: string | null
  bucket: TokenBucket
  turns: number
  reason: 'missing_session_record' | 'missing_source_file' | 'read_error' | null
}

export type TokenCollectionResult = {
  byDispatch: Map<string, DispatchTokenMetric>
  byCoordinatorSessionRun: Map<string, CoordinatorTokenMetric> // key: `${runId}:${sessionId}`
  /** Deduped usage events that could not be attributed to a single dispatch (listed as pending). */
  pending?: PendingTokenEvent[]
  coordinatorWindows?: CoordinatorWindowInfo[]
  coordinatorPending?: PendingCoordinatorEvent[]
  coordinatorWindowGaps?: CoordinatorWindowGap[]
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

type CompactEventTuple = [number | null, number, number, number, number, string?]

type L2CacheEntry = {
  sig: string
  provider: string
  model: string | null
  bucket: TokenBucket
  compactEvents?: CompactEventTuple[]
  lastAccessedAt: number
}

type L2CacheBlob = {
  version: 1 | 2
  entries: Record<string, L2CacheEntry>
}

const L2_CACHE_KEY = 'tokenCache.v1'
const L2_MAX_BYTES = 1_800_000
const L2_MAX_COMPACT_EVENTS = 250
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
      key: `claude:${key}`,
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
        key: `codex:${idx}`,
        t: parseTsSec(r.timestamp),
        model: state.model,
        input: Math.max(0, rawIn - cached),
        output: Number(uso.output_tokens ?? 0) || 0,
        cacheRead: cached,
        cacheWrite:
          Number(uso.cache_write_input_tokens ?? uso.cache_creation_input_tokens ?? 0) || 0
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
      key: `agy:${key}`,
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
    const nativeKey =
      typeof msg.id === 'string' && msg.id
        ? msg.id
        : typeof r.id === 'string' && r.id
          ? r.id
          : `l${idx}`
    const ev: TokenEvent = {
      key: `omp:${nativeKey}`,
      t: parseTsSec(r.timestamp ?? msg.timestamp),
      model: typeof msg.model === 'string' && msg.model ? msg.model : state.model,
      input: Number(uso.input ?? 0) || 0,
      output: Number(uso.output ?? 0) || 0,
      cacheRead: Number(uso.cacheRead ?? 0) || 0,
      cacheWrite: Number(uso.cacheWrite ?? 0) || 0
    }
    const prevOmp = state.dedupMap.get(nativeKey)
    const newTotal = ev.input + ev.output + ev.cacheRead + ev.cacheWrite
    const prevTotal = prevOmp ? prevOmp.input + prevOmp.output + prevOmp.cacheRead + prevOmp.cacheWrite : -1
    if (!prevOmp || newTotal >= prevTotal) state.dedupMap.set(nativeKey, ev)
  }
}

function finalizeStateEvents(state: FileTailState): TokenEvent[] {
  if (state.provider === 'claude' || state.provider === 'antigravity' || state.provider === 'omp') {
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

function dedupeSessionEvents(events: TokenEvent[]): TokenEvent[] {
  const byKey = new Map<string, number>()
  const out: TokenEvent[] = []
  for (const ev of events) {
    const key = ev.key ?? `idx:${out.length}`
    const existingIdx = byKey.get(key)
    if (existingIdx === undefined) {
      byKey.set(key, out.length)
      out.push(ev.key ? ev : { ...ev, key })
      continue
    }
    const prev = out[existingIdx]
    const prevTotal = prev.input + prev.output + prev.cacheRead + prev.cacheWrite
    const curTotal = ev.input + ev.output + ev.cacheRead + ev.cacheWrite
    if (curTotal >= prevTotal) out[existingIdx] = ev.key ? ev : { ...ev, key }
  }
  return out
}

/** Half-open attribution window `[start, end)` for a dispatch; null when no reliable start exists. */
function dispatchAttributionWindow(d: LocalDispatchRecord, nowSec: number): { start: number; end: number } | null {
  if (d.startTs === null || !Number.isFinite(d.startTs)) return null
  let end: number
  if (d.endTs !== null && Number.isFinite(d.endTs)) {
    end = d.endTs
  } else if (!TERMINAL_STATUSES.has(d.status)) {
    end = Math.max(d.startTs, nowSec)
  } else {
    return null
  }
  if (end <= d.startTs) return null
  return { start: d.startTs, end }
}

function attributeSharedSessionEvents(
  allEvents: TokenEvent[],
  dlist: LocalDispatchRecord[],
  sessionId: string,
  provider: string,
  nowSec: number
): { byDispatch: Map<string, TokenEvent[]>; pending: PendingTokenEvent[] } {
  const sorted = dlist.slice().sort((a, b) => (a.startTs ?? 0) - (b.startTs ?? 0) || a.dispatchId.localeCompare(b.dispatchId))
  const buckets = new Map<string, TokenEvent[]>()
  for (const d of sorted) buckets.set(d.dispatchId, [])
  const windows = sorted.map((d) => ({ d, win: dispatchAttributionWindow(d, nowSec) }))
  const pending: PendingTokenEvent[] = []

  for (const ev of allEvents) {
    if (ev.t === null) {
      pending.push({ ...ev, sessionId, provider, reason: 'missing_event_time' })
      continue
    }
    const matches = windows.filter((w) => w.win && ev.t! >= w.win.start && ev.t! < w.win.end)
    if (matches.length === 1) {
      buckets.get(matches[0].d.dispatchId)!.push(ev)
    } else if (matches.length === 0) {
      pending.push({ ...ev, sessionId, provider, reason: 'no_matching_dispatch' })
    } else {
      pending.push({ ...ev, sessionId, provider, reason: 'overlapping_dispatches' })
    }
  }
  return { byDispatch: buckets, pending }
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

  /**
   * Resolve raw session logs for restricted evidence queries. Reads source content into memory and
   * returns content fingerprints only; callers must never persist paths or raw text into the index.
   */
  readTraceSources(sessionIds: string[], frozenAtMs?: number): Map<string, SessionTraceSource> {
    const out = new Map<string, SessionTraceSource>()
    const unique = [...new Set(sessionIds.filter(Boolean))]
    const records = this.lookupSessionRecords(unique)
    for (const sessionId of unique) {
      const rec = records.get(sessionId)
      if (!rec) {
        out.set(sessionId, {
          sessionId,
          provider: 'unknown',
          available: false,
          reason: 'missing_session_record',
          version: null,
          files: []
        })
        continue
      }
      const provider = typeof rec.provider === 'string' && rec.provider ? rec.provider : 'unknown'
      if (provider !== 'claude' && provider !== 'codex' && provider !== 'antigravity' && provider !== 'omp') {
        out.set(sessionId, {
          sessionId,
          provider,
          available: false,
          reason: 'unsupported_provider',
          version: null,
          files: []
        })
        continue
      }
      const resolved = this.resolveSessionFiles(rec, true)
      const sourcePaths: Array<{ path: string; agentId: string | null; parentAgentId: string | null }> = resolved.paths.map(
        (path) => ({ path, agentId: null, parentAgentId: null })
      )
      // Claude Code stores sub-agent transcripts beside the main session file:
      // <project>/<sessionId>/subagents/agent-<agentId>.jsonl. Read them for waterfall attribution only.
      if (provider === 'claude') {
        const seenPaths = new Set(sourcePaths.map((s) => s.path))
        for (const mainPath of resolved.paths) {
          const sessionDir = join(dirname(mainPath), basename(mainPath).slice(0, -6))
          for (const subDir of [join(sessionDir, 'subagents'), join(sessionDir, 'subagents', 'agents')]) {
            if (!existsSync(subDir)) continue
            let entries: Array<{ name: string; isFile(): boolean }> = []
            try {
              entries = readdirSync(subDir, { withFileTypes: true })
            } catch {
              continue
            }
            for (const ent of entries) {
              if (!ent.isFile() || !ent.name.endsWith('.jsonl')) continue
              const subPath = join(subDir, ent.name)
              if (seenPaths.has(subPath)) continue
              seenPaths.add(subPath)
              const rawId = ent.name.slice(0, -6).replace(/^agent-/, '')
              sourcePaths.push({ path: subPath, agentId: rawId || null, parentAgentId: null })
            }
          }
        }
      }
      sourcePaths.sort((a, b) => a.path.localeCompare(b.path))
      const paths = sourcePaths.map((s) => s.path)
      if (paths.length === 0) {
        out.set(sessionId, {
          sessionId,
          provider,
          available: false,
          reason: 'missing_source_file',
          version: null,
          files: []
        })
        continue
      }
      const files: SessionTraceSourceFile[] = []
      let readFailed = false
      for (const src of sourcePaths) {
        try {
          if (frozenAtMs !== undefined && statSync(src.path).mtimeMs > frozenAtMs) throw new Error('来源已更新')
          const content = readFileSync(src.path, 'utf8')
          if (frozenAtMs !== undefined && statSync(src.path).mtimeMs > frozenAtMs) throw new Error('来源已更新')
          const version = createHash('sha256').update(content).digest('hex').slice(0, 16)
          files.push({
            version,
            content,
            ...(src.agentId ? { agentId: src.agentId, parentAgentId: src.parentAgentId } : {})
          })
        } catch {
          readFailed = true
          break
        }
      }
      if (readFailed || files.length === 0) {
        out.set(sessionId, {
          sessionId,
          provider,
          available: false,
          reason: 'read_error',
          version: null,
          files: []
        })
        continue
      }
      const version = createHash('sha256')
        .update(files.map((f) => f.version).join('|'))
        .digest('hex')
        .slice(0, 16)
      out.set(sessionId, { sessionId, provider, available: true, reason: null, version, files })
    }
    return out
  }

  /**
   * Sum one session's own log usage without adding it to any dispatch, coordinator window or
   * project baseline. Used only for analysis-chat accounting; never writes the L2 cache.
   */
  collectSessionUsage(sessionIds: string[]): Map<string, SessionUsageSummary> {
    const out = new Map<string, SessionUsageSummary>()
    const unique = [...new Set(sessionIds.filter(Boolean))]
    if (unique.length === 0) return out
    const records = this.lookupSessionRecords(unique)
    for (const sessionId of unique) {
      const rec = records.get(sessionId)
      if (!rec) {
        out.set(sessionId, {
          sessionId,
          status: 'missing',
          provider: 'unknown',
          model: null,
          bucket: sumTokenEvents([]),
          turns: 0,
          reason: 'missing_session_record'
        })
        continue
      }
      const resolved = this.resolveSessionFiles(rec, true)
      if (resolved.paths.length === 0) {
        out.set(sessionId, {
          sessionId,
          status: 'missing',
          provider: resolved.provider,
          model: resolved.optModel,
          bucket: sumTokenEvents([]),
          turns: 0,
          reason: 'missing_source_file'
        })
        continue
      }
      const rawEvents: TokenEvent[] = []
      let readFailed = false
      for (const p of resolved.paths) {
        const read = this.fileTailer.readFileEvents(resolved.provider, p)
        if (read) rawEvents.push(...read.events)
        else readFailed = true
      }
      const events = dedupeSessionEvents(rawEvents)
      const bucket = sumTokenEvents(events)
      const known = !readFailed || events.length > 0
      out.set(sessionId, {
        sessionId,
        status: known ? 'known' : 'missing',
        provider: resolved.provider,
        model: bucket.primaryModel ?? resolved.optModel,
        bucket,
        turns: events.length,
        reason: known ? null : 'read_error'
      })
    }
    return out
  }

  private async loadL2(storage?: StoragePort): Promise<L2CacheBlob> {
    if (this.l2Cache) return this.l2Cache
    if (!storage) {
      this.l2Cache = { version: 2, entries: {} }
      return this.l2Cache
    }
    try {
      const raw = await storage.get(L2_CACHE_KEY)
      if (raw && typeof raw === 'object') {
        const obj = raw as Partial<L2CacheBlob>
        if ((obj.version === 1 || obj.version === 2) && obj.entries && typeof obj.entries === 'object') {
          this.l2Cache = { version: 2, entries: { ...obj.entries } }
          return this.l2Cache
        }
      }
    } catch {
      // ignore corrupted cache
    }
    this.l2Cache = { version: 2, entries: {} }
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
    coordinatorWindows: CoordinatorWindowInput[]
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
    const pending: PendingTokenEvent[] = []
    const nowSec = Math.round(now / 1000)
    const durationOf = (d: LocalDispatchRecord): number | null =>
      d.startTs !== null && d.endTs !== null ? Math.round((d.endTs - d.startTs) * 10) / 10 : null

    for (const [sid, dlist] of bySession) {
      totalDispatches += dlist.length
      const fillUnknown = (provider: string, model: string | null, detail: TokenEventDetail): void => {
        for (const d of dlist) {
          byDispatch.set(d.dispatchId, {
            dispatchId: d.dispatchId,
            sessionId: sid,
            provider,
            model: model || d.dockModel || provider || 'unknown',
            provenance: 'unknown_missing',
            usage: emptyTokenBucket(),
            events: [],
            detail,
            durationSec: durationOf(d)
          })
        }
      }

      if (!sid || !records.has(sid)) {
        fillUnknown('unknown', 'unknown', 'missing')
        continue
      }

      const rec = records.get(sid)!
      const allowRescan = Boolean(opts.allowRescan && !rescannedOnce)
      const resolved = this.resolveSessionFiles(rec, allowRescan)
      if (allowRescan && resolved.paths.length > 0) rescannedOnce = true
      const l2Hit = cache.entries[sid]

      let provider = resolved.provider
      let modelHint = resolved.optModel
      let events: TokenEvent[] | null = null
      let summaryBucket: TokenBucket | null = null

      if (resolved.paths.length > 0) {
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

        if (l2Hit && l2Hit.sig === sig && l2Hit.compactEvents) {
          cacheHits++
          l2Hit.lastAccessedAt = now
          events = (l2Hit.compactEvents ?? []).map(([t, input, output, cacheRead, cacheWrite, key], idx) => ({
            key: key || `idx:${idx}`,
            t,
            model: l2Hit.model || l2Hit.provider,
            input,
            output,
            cacheRead,
            cacheWrite
          }))
          provider = l2Hit.provider || provider
          modelHint = l2Hit.model || modelHint
        } else {
          // 摘要不足（无逐事件明细）或缓存失效时回源解析日志
          const rawEvents: TokenEvent[] = []
          for (const p of resolved.paths) {
            const read = this.fileTailer.readFileEvents(resolved.provider, p)
            if (read) rawEvents.push(...read.events)
          }
          events = dedupeSessionEvents(rawEvents)
          const fullBucket = sumTokenEvents(events)
          if (isSettled && fileStats.length > 0) {
            const compactEvents: CompactEventTuple[] | undefined =
              events.length <= L2_MAX_COMPACT_EVENTS
                ? events.map((e) => [
                    e.t !== null ? e.t : null,
                    e.input,
                    e.output,
                    e.cacheRead,
                    e.cacheWrite,
                    e.key ?? ''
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
        }
      } else if (l2Hit && l2Hit.compactEvents) {
        cacheHits++
        l2Hit.lastAccessedAt = now
        events = (l2Hit.compactEvents ?? []).map(([t, input, output, cacheRead, cacheWrite, key], idx) => ({
          key: key || `idx:${idx}`,
          t,
          model: l2Hit.model || l2Hit.provider,
          input,
          output,
          cacheRead,
          cacheWrite
        }))
        provider = l2Hit.provider || provider
        modelHint = l2Hit.model || modelHint
      } else if (l2Hit) {
        // 源日志不可用但有一份仅汇总的缓存：全量账单可用，逐事件明细标记为不足。
        summaryBucket = l2Hit.bucket
        provider = l2Hit.provider || provider
        modelHint = l2Hit.model || modelHint
      }

      if (events !== null) {
        const fullBucket = sumTokenEvents(events)
        if (dlist.length === 1) {
          const d = dlist[0]
          attributedDispatches++
          byDispatch.set(d.dispatchId, {
            dispatchId: d.dispatchId,
            sessionId: sid,
            provider,
            model: fullBucket.primaryModel || modelHint || d.dockModel || provider,
            provenance: 'exact_exclusive',
            usage: fullBucket,
            events,
            detail: 'events',
            durationSec: durationOf(d)
          })
        } else {
          const attr = attributeSharedSessionEvents(events, dlist, sid, provider, nowSec)
          for (const d of dlist) {
            attributedDispatches++
            const dEvents = attr.byDispatch.get(d.dispatchId) ?? []
            const usage = sumTokenEvents(dEvents)
            byDispatch.set(d.dispatchId, {
              dispatchId: d.dispatchId,
              sessionId: sid,
              provider,
              model: usage.primaryModel || fullBucket.primaryModel || modelHint || d.dockModel || provider,
              provenance: 'exact_window_split',
              usage,
              events: dEvents,
              detail: 'events',
              durationSec: durationOf(d)
            })
          }
          pending.push(...attr.pending)
        }
      } else if (summaryBucket) {
        if (dlist.length === 1) {
          const d = dlist[0]
          attributedDispatches++
          byDispatch.set(d.dispatchId, {
            dispatchId: d.dispatchId,
            sessionId: sid,
            provider,
            model: modelHint || summaryBucket.primaryModel || d.dockModel || provider,
            provenance: 'exact_exclusive',
            usage: summaryBucket,
            events: [],
            detail: 'summary_only',
            durationSec: durationOf(d)
          })
        } else {
          fillUnknown(provider, modelHint, 'summary_only')
          pending.push({
            key: `${sid}:summary`,
            t: null,
            model: modelHint || summaryBucket.primaryModel || '',
            input: summaryBucket.input,
            output: summaryBucket.output,
            cacheRead: summaryBucket.cacheRead,
            cacheWrite: summaryBucket.cacheWrite,
            sessionId: sid,
            provider,
            reason: 'summary_only'
          })
        }
      } else {
        fillUnknown(provider, modelHint, 'missing')
      }
    }

    // Coordinator sessions (approximate interval attribution — kept strictly separate from Worker totals).
    // Attribution happens once over every coordinator window in the complete related set:
    // a single event belongs to at most one Run window, overlapping runs leave it pending
    // (counted once at the parent scope), and a missing start never guesses a lookback window.
    const coordinatorWindows: CoordinatorWindowInfo[] = []
    const seenCoordWin = new Set<string>()
    for (const cw of opts.coordinatorWindows) {
      if (!cw.runId || !cw.sessionId) continue
      const key = `${cw.runId}:${cw.sessionId}`
      if (seenCoordWin.has(key)) continue
      seenCoordWin.add(key)
      const startTs = typeof cw.startTs === 'number' && Number.isFinite(cw.startTs) ? cw.startTs : null
      const endTs = typeof cw.endTs === 'number' && Number.isFinite(cw.endTs) ? cw.endTs : null
      let gapReason: CoordinatorGapReason | null = cw.gapReason ?? null
      if (!gapReason) {
        if (startTs === null) gapReason = 'missing_start'
        else if (endTs === null || endTs <= startTs) gapReason = 'missing_end'
      }
      coordinatorWindows.push({
        runId: cw.runId,
        sessionId: cw.sessionId,
        startTs,
        endTs,
        extendedToAsOf: Boolean(cw.extendedToAsOf),
        gapReason
      })
    }
    const byCoordinatorSessionRun = new Map<string, CoordinatorTokenMetric>()
    const coordinatorPending: PendingCoordinatorEvent[] = []
    const coordWindowGaps = new Map<string, CoordinatorWindowGap>()
    for (const w of coordinatorWindows) {
      if (w.gapReason) {
        coordWindowGaps.set(`${w.runId}:${w.sessionId}`, {
          runId: w.runId,
          sessionId: w.sessionId,
          reason: w.gapReason
        })
      }
    }
    const coordWindowsBySession = new Map<string, CoordinatorWindowInfo[]>()
    for (const w of coordinatorWindows) {
      const arr = coordWindowsBySession.get(w.sessionId) ?? []
      arr.push(w)
      coordWindowsBySession.set(w.sessionId, arr)
    }
    for (const [sessionId, windows] of coordWindowsBySession) {
      const rec = records.get(sessionId)
      const markMissingSource = (): void => {
        for (const w of windows) {
          coordWindowGaps.set(`${w.runId}:${w.sessionId}`, {
            runId: w.runId,
            sessionId,
            reason: 'missing_source'
          })
        }
      }
      if (!rec) {
        markMissingSource()
        continue
      }
      const resolved = this.resolveSessionFiles(rec, false)
      if (resolved.paths.length === 0) {
        markMissingSource()
        continue
      }
      const rawEvents: TokenEvent[] = []
      for (const p of resolved.paths) {
        const read = this.fileTailer.readFileEvents(resolved.provider, p)
        if (read) rawEvents.push(...read.events)
      }
      const events = dedupeSessionEvents(rawEvents)
      const validWindows = windows.filter(
        (w): w is CoordinatorWindowInfo & { startTs: number; endTs: number } =>
          !w.gapReason && w.startTs !== null && w.endTs !== null
      )
      const missingStartWindows = windows.filter((w) => w.gapReason === 'missing_start')
      const missingEndWindows = windows.filter((w) => w.gapReason === 'missing_end')
      const runEvents = new Map<string, TokenEvent[]>()
      for (const w of windows) runEvents.set(w.runId, [])

      for (const ev of events) {
        if (ev.t === null) {
          coordinatorPending.push({
            ...ev,
            sessionId,
            provider: resolved.provider,
            runIds: windows.map((w) => w.runId),
            reason: 'missing_event_time'
          })
          continue
        }
        const t = ev.t
        const matches = validWindows.filter((w) => t >= w.startTs && t < w.endTs)
        if (matches.length === 1) {
          runEvents.get(matches[0].runId)!.push(ev)
        } else if (matches.length > 1) {
          coordinatorPending.push({
            ...ev,
            sessionId,
            provider: resolved.provider,
            runIds: matches.map((w) => w.runId),
            reason: 'overlapping_runs'
          })
        } else if (missingStartWindows.length > 0) {
          coordinatorPending.push({
            ...ev,
            sessionId,
            provider: resolved.provider,
            runIds: missingStartWindows.map((w) => w.runId),
            reason: 'missing_start'
          })
        } else if (missingEndWindows.length > 0) {
          coordinatorPending.push({
            ...ev,
            sessionId,
            provider: resolved.provider,
            runIds: missingEndWindows.map((w) => w.runId),
            reason: 'missing_end'
          })
        } else {
          coordinatorPending.push({
            ...ev,
            sessionId,
            provider: resolved.provider,
            runIds: windows.map((w) => w.runId),
            reason: 'no_matching_run'
          })
        }
      }

      for (const w of windows) {
        const dEvents = runEvents.get(w.runId) ?? []
        const bucket = sumTokenEvents(dEvents)
        byCoordinatorSessionRun.set(`${w.runId}:${sessionId}`, {
          sessionId,
          provider: resolved.provider,
          model: bucket.primaryModel ?? resolved.optModel,
          provenance: 'interval_approx',
          bucket,
          runId: w.runId,
          startTs: w.startTs,
          endTs: w.endTs,
          extendedToAsOf: w.extendedToAsOf,
          events: dEvents,
          ...(w.gapReason ? { gapReason: w.gapReason } : {})
        })
      }
    }

    if (cacheDirty) {
      await this.saveL2(opts.storage, cache)
    }

    const totalSessions = [...bySession.keys()].filter(Boolean).length
    return {
      byDispatch,
      byCoordinatorSessionRun,
      pending,
      coordinatorWindows,
      coordinatorPending,
      coordinatorWindowGaps: [...coordWindowGaps.values()],
      coveragePct: totalDispatches > 0 ? Math.round((attributedDispatches / totalDispatches) * 1000) / 10 : 100,
      cacheHits,
      totalSessions,
      collectedAt: new Date(now).toISOString()
    }
  }
}
