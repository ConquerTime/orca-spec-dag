// Execution waterfall projection over fixed-scope trace events, turns and dispatch windows.
// Pure, deterministic helpers: no I/O, no raw text, no pixel-dependent usage math.

import type {
  SnapshotProviderCoverage,
  SnapshotResolvedScope,
  SnapshotTraceEvent,
  SnapshotTraceGap,
  SnapshotTraceSessionRecord,
  SnapshotTraceUsageRecord,
  SnapshotTurnItem,
  SnapshotWaterfallAgent,
  SnapshotWaterfallFocus,
  SnapshotWaterfallRow,
  SnapshotWaterfallRowKind,
  SnapshotWaterfallRowState,
  SnapshotWaterfallSummary,
  SnapshotWaterfallTokens,
  TokenBucket
} from './protocol.ts'
import { emptyTokenBucket } from './tokenTailer.ts'
import { unionSeconds, type TimeRange } from './timeStats.ts'
import { sanitizeEvidenceText } from './traceEvidence.ts'

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'circuit_broken', 'abandoned', 'stopped'])

export type WaterfallDispatchInput = {
  dispatchId: string
  taskId?: string | null
  runId?: string | null
  startTs: number | null
  endTs: number | null
  status?: string | null
  sessionId?: string | null
  provider?: string | null
  model?: string | null
}

export type WaterfallBuildInput = {
  scope: SnapshotResolvedScope
  dispatches: WaterfallDispatchInput[]
  turns: SnapshotTurnItem[]
  traceEvents: SnapshotTraceEvent[]
  traceUsage?: SnapshotTraceUsageRecord[]
  traceGaps?: SnapshotTraceGap[]
  traceSessions?: SnapshotTraceSessionRecord[]
  traceCoverage?: SnapshotProviderCoverage[]
  nowSec?: number
}

export type WaterfallBuildResult = {
  agents: SnapshotWaterfallAgent[]
  rows: SnapshotWaterfallRow[]
  summary: SnapshotWaterfallSummary
  dispatchSummaries: Record<string, SnapshotWaterfallSummary>
  gaps: SnapshotTraceGap[]
  coverage: SnapshotProviderCoverage[]
}

type MutableAgent = {
  agentId: string
  parentAgentId: string | null
  depth: number
  kind: 'root' | 'subagent'
  label: string
  provider: string
  sessionId: string
  dispatchId: string | null
  model: string | null
  rawAgentId: string | null
}

type UsageEvent = {
  key: string
  agentId: string
  turnId: string | null
  at: number | null
  model: string | null
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

const round3 = (v: number): number => Math.round(v * 1000) / 1000

function emptyWaterfallTokens(): SnapshotWaterfallTokens {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, turns: 0 }
}

function tokensFromEvent(ev: { input: number; output: number; cacheRead: number; cacheWrite: number }): SnapshotWaterfallTokens {
  return {
    input: ev.input,
    output: ev.output,
    cacheRead: ev.cacheRead,
    cacheWrite: ev.cacheWrite,
    total: ev.input + ev.output + ev.cacheRead + ev.cacheWrite,
    turns: 1
  }
}

function sumUsageEvents(events: UsageEvent[]): TokenBucket {
  const base = emptyTokenBucket()
  const modelCounts = new Map<string, number>()
  for (const ev of events) {
    base.input += ev.input
    base.output += ev.output
    base.cacheRead += ev.cacheRead
    base.cacheWrite += ev.cacheWrite
    base.turns += 1
    if (ev.model) modelCounts.set(ev.model, (modelCounts.get(ev.model) ?? 0) + 1)
  }
  base.total = base.input + base.output + base.cacheRead + base.cacheWrite
  base.nonCache = base.input + base.output + base.cacheWrite
  const denom = base.input + base.cacheRead
  base.cacheHitRate = denom > 0 ? Math.round((base.cacheRead / denom) * 1000) / 10 : 0
  let primaryModel: string | null = null
  let maxCount = 0
  for (const [m, c] of modelCounts) {
    if (c > maxCount) {
      maxCount = c
      primaryModel = m
    }
  }
  base.primaryModel = primaryModel
  return base
}

function rangeUnion(rows: SnapshotWaterfallRow[], kinds: SnapshotWaterfallRowKind[]): number {
  const ranges: TimeRange[] = []
  for (const row of rows) {
    if (row.state !== 'interval') continue
    if (!kinds.includes(row.kind)) continue
    if (row.start === null || row.end === null || row.end < row.start) continue
    ranges.push({ start: row.start, end: row.end })
  }
  return unionSeconds(ranges)
}

function activeIntervals(rows: SnapshotWaterfallRow[], kind?: SnapshotWaterfallRowKind): TimeRange[] {
  const out: TimeRange[] = []
  for (const row of rows) {
    if (row.state !== 'interval') continue
    if (kind && row.kind !== kind) continue
    if (!kind && (row.kind === 'session' || row.kind === 'agent' || row.kind === 'wait' || row.kind === 'delegation')) continue
    if (row.start === null || row.end === null || row.end < row.start) continue
    out.push({ start: row.start, end: row.end })
  }
  return out
}

function mergeRangesLocal(ranges: TimeRange[]): TimeRange[] {
  const sorted = ranges.filter((r) => r.end >= r.start).sort((a, b) => a.start - b.start || a.end - b.end)
  const out: TimeRange[] = []
  for (const r of sorted) {
    const last = out[out.length - 1]
    if (last && r.start <= last.end) {
      if (r.end > last.end) last.end = r.end
    } else {
      out.push({ start: r.start, end: r.end })
    }
  }
  return out
}

function subtractRanges(base: TimeRange, cut: TimeRange[]): TimeRange[] {
  const merged = mergeRangesLocal(cut)
  if (merged.length === 0) return base.end > base.start ? [base] : []
  const out: TimeRange[] = []
  let cursor = base.start
  for (const c of merged) {
    if (c.end <= cursor) continue
    if (c.start >= base.end) break
    if (c.start > cursor) out.push({ start: cursor, end: Math.min(c.start, base.end) })
    cursor = Math.max(cursor, c.end)
    if (cursor >= base.end) break
  }
  if (cursor < base.end) out.push({ start: cursor, end: base.end })
  return out.filter((r) => r.end > r.start)
}

function summarize(rows: SnapshotWaterfallRow[], agentCount: number): SnapshotWaterfallSummary {
  const activeSec = rangeUnion(rows, ['model', 'tool', 'test'])
  // Cumulative Agent time: union each agent's own activity first, then sum across agents.
  const rangesByAgent = new Map<string, TimeRange[]>()
  for (const row of rows) {
    if (row.state !== 'interval') continue
    if (row.kind !== 'model' && row.kind !== 'tool' && row.kind !== 'test') continue
    if (row.start === null || row.end === null || row.end < row.start) continue
    const key = row.agentId ?? ''
    const list = rangesByAgent.get(key) ?? []
    list.push({ start: row.start, end: row.end })
    rangesByAgent.set(key, list)
  }
  let selfActiveSec = 0
  for (const list of rangesByAgent.values()) selfActiveSec += unionSeconds(list)
  const delegationWaitSec = rangeUnion(rows, ['delegation'])
  const idleWaitSec = rangeUnion(rows, ['wait'])
  const waitSec = rangeUnion(rows, ['delegation', 'wait'])
  // Usage sums are computed from distinct usage rows: each row carries exactly one deduped usage event.
  const usageEvents: UsageEvent[] = []
  for (const row of rows) {
    if (row.kind !== 'model' || !row.tokens || !row.usageTurnId) continue
    usageEvents.push({
      key: row.usageTurnId,
      agentId: row.agentId ?? '',
      turnId: row.usageTurnId,
      at: row.at,
      model: row.model,
      input: row.tokens.input,
      output: row.tokens.output,
      cacheRead: row.tokens.cacheRead,
      cacheWrite: row.tokens.cacheWrite
    })
  }
  const tokens = sumUsageEvents([...new Map(usageEvents.map((e) => [e.key, e])).values()])
  return {
    activeSec: round3(activeSec),
    selfActiveSec: round3(selfActiveSec),
    delegationWaitSec: round3(delegationWaitSec),
    idleWaitSec: round3(idleWaitSec),
    waitSec: round3(waitSec),
    tokens,
    agentCount,
    intervalCount: rows.filter((r) => r.state === 'interval').length,
    pointCount: rows.filter((r) => r.state === 'point').length,
    headerCount: rows.filter((r) => r.state === 'header').length,
    openCount: rows.filter((r) => r.state === 'open').length,
    unknownCount: rows.filter((r) => r.state === 'unknown').length,
    estimatedCount: rows.filter((r) => r.confidence === 'estimated').length,
    rowCount: rows.length
  }
}

function emptySummary(): SnapshotWaterfallSummary {
  return {
    activeSec: 0,
    selfActiveSec: 0,
    delegationWaitSec: 0,
    idleWaitSec: 0,
    waitSec: 0,
    tokens: emptyTokenBucket(),
    agentCount: 0,
    intervalCount: 0,
    pointCount: 0,
    headerCount: 0,
    openCount: 0,
    unknownCount: 0,
    estimatedCount: 0,
    rowCount: 0
  }
}

export function emptyWaterfallSummary(): SnapshotWaterfallSummary {
  return emptySummary()
}

function kindForTraceEvent(ev: SnapshotTraceEvent): SnapshotWaterfallRowKind {
  if (ev.kind === 'error') return 'error'
  if (ev.kind === 'compaction') return 'compaction'
  if (ev.kind === 'model_activity') return 'model'
  if (ev.kind === 'tool') {
    if (ev.toolFamily === 'delegate') return 'delegation'
    if (ev.toolFamily === 'test') return 'test'
    return 'tool'
  }
  return 'tool'
}

function labelForTraceEvent(ev: SnapshotTraceEvent, kind: SnapshotWaterfallRowKind): string {
  if (kind === 'model') return ev.confidence === 'estimated' ? '模型活动（估算）' : '模型活动'
  if (kind === 'error') return ev.errorClass ? `错误 · ${ev.errorClass}` : '错误'
  if (kind === 'compaction') return '上下文压缩'
  if (kind === 'delegation') return ev.toolName ? `委派等待 · ${ev.toolName}` : '委派等待'
  if (kind === 'test') return ev.toolName ? `测试 · ${ev.toolName}` : '测试'
  return ev.toolName || ev.toolFamily || '工具'
}

function traceRowGeometry(ev: SnapshotTraceEvent): {
  state: SnapshotWaterfallRowState
  start: number | null
  end: number | null
  at: number | null
  durationSec: number | null
} {
  const validNum = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v)
  if (ev.kind === 'error' || ev.kind === 'compaction') {
    if (validNum(ev.at)) return { state: 'point', start: null, end: null, at: ev.at, durationSec: null }
    return { state: 'unknown', start: null, end: null, at: null, durationSec: null }
  }
  if (ev.kind === 'model_activity') {
    if (validNum(ev.start) && validNum(ev.end) && ev.end >= ev.start) {
      return { state: 'interval', start: ev.start, end: ev.end, at: null, durationSec: round3(ev.end - ev.start) }
    }
    return { state: 'unknown', start: null, end: null, at: null, durationSec: null }
  }
  if (ev.state === 'paired') {
    if (validNum(ev.start) && validNum(ev.end) && ev.end >= ev.start) {
      return { state: 'interval', start: ev.start, end: ev.end, at: validNum(ev.at) ? ev.at : ev.end, durationSec: round3(ev.end - ev.start) }
    }
    if (validNum(ev.at)) return { state: 'point', start: null, end: null, at: ev.at, durationSec: null }
    if (validNum(ev.start)) return { state: 'open', start: ev.start, end: null, at: null, durationSec: null }
    return { state: 'unknown', start: null, end: null, at: null, durationSec: null }
  }
  if (ev.state === 'missing_return' || ev.state === 'open') {
    if (validNum(ev.start)) return { state: 'open', start: ev.start, end: null, at: null, durationSec: null }
    if (validNum(ev.at)) return { state: 'point', start: null, end: null, at: ev.at, durationSec: null }
    return { state: 'unknown', start: null, end: null, at: null, durationSec: null }
  }
  if (ev.state === 'orphan_return' || ev.state === 'point') {
    if (validNum(ev.at)) return { state: 'point', start: null, end: null, at: ev.at, durationSec: null }
    return { state: 'unknown', start: null, end: null, at: null, durationSec: null }
  }
  if (ev.state === 'interval') {
    if (validNum(ev.start) && validNum(ev.end) && ev.end >= ev.start) {
      return { state: 'interval', start: ev.start, end: ev.end, at: null, durationSec: round3(ev.end - ev.start) }
    }
  }
  return { state: 'unknown', start: null, end: null, at: null, durationSec: null }
}

function dispatchWindow(d: WaterfallDispatchInput, nowSec: number): { start: number | null; end: number | null } {
  if (typeof d.startTs !== 'number' || !Number.isFinite(d.startTs)) return { start: null, end: null }
  const start = d.startTs
  if (typeof d.endTs === 'number' && Number.isFinite(d.endTs)) return { start, end: d.endTs }
  const status = String(d.status ?? '').trim().toLowerCase()
  if (status && TERMINAL_STATUSES.has(status)) return { start, end: null }
  return { start, end: Math.max(start, nowSec) }
}

function compareRows(a: SnapshotWaterfallRow, b: SnapshotWaterfallRow): number {
  const dispatchRank = (d: string | null) => d ?? ''
  const da = dispatchRank(a.dispatchId)
  const db = dispatchRank(b.dispatchId)
  if (da !== db) return da.localeCompare(db)
  const kindRank: Record<SnapshotWaterfallRowKind, number> = {
    session: 0,
    agent: 1,
    delegation: 2,
    wait: 3,
    model: 4,
    tool: 5,
    test: 6,
    error: 7,
    compaction: 8
  }
  const timeKey = (r: SnapshotWaterfallRow): number => {
    if (r.state === 'header') return Number.NEGATIVE_INFINITY
    if (r.kind === 'session') return Number.NEGATIVE_INFINITY
    return r.start ?? r.at ?? Number.POSITIVE_INFINITY
  }
  const ta = timeKey(a)
  const tb = timeKey(b)
  if (ta !== tb) return ta - tb
  const ka = kindRank[a.kind] - kindRank[b.kind]
  if (ka !== 0) return ka
  if (a.lane !== b.lane) return a.lane - b.lane
  return a.rowId.localeCompare(b.rowId)
}

export function buildWaterfallView(input: WaterfallBuildInput): WaterfallBuildResult {
  const nowSec = input.nowSec ?? Math.round(Date.now() / 1000)
  const gaps: SnapshotTraceGap[] = [...(input.traceGaps ?? [])]

  const sessionByDispatch = new Map<string, { sessionId: string | null; provider: string | null }>()
  for (const s of input.traceSessions ?? []) {
    if (s.dispatchId && !sessionByDispatch.has(s.dispatchId)) {
      sessionByDispatch.set(s.dispatchId, { sessionId: s.sessionId, provider: s.provider })
    }
  }
  const dispatchBySession = new Map<string, WaterfallDispatchInput>()
  for (const d of input.dispatches) {
    if (!dispatchBySession.has(d.dispatchId)) dispatchBySession.set(d.dispatchId, d)
  }
  const singleDispatchId = input.dispatches.length === 1 ? input.dispatches[0].dispatchId : null

  const agents = new Map<string, MutableAgent>()
  const rootIdForDispatch = (dispatchId: string | null, sessionId: string | null): string =>
    dispatchId ? `root:${dispatchId}` : `root:session:${sessionId ?? 'unknown'}`
  const findDispatch = (dispatchId: string | null): WaterfallDispatchInput | null =>
    dispatchId ? input.dispatches.find((x) => x.dispatchId === dispatchId) ?? null : null
  const ensureRoot = (dispatchId: string | null, sessionId: string | null, provider: string | null, model: string | null): MutableAgent => {
    const agentId = rootIdForDispatch(dispatchId, sessionId)
    let agent = agents.get(agentId)
    if (!agent) {
      const d = findDispatch(dispatchId)
      const sid = sessionId ?? d?.sessionId ?? sessionByDispatch.get(dispatchId ?? '')?.sessionId ?? 'unknown'
      const prov = provider ?? d?.provider ?? sessionByDispatch.get(dispatchId ?? '')?.provider ?? 'unknown'
      const resolvedModel = model ?? d?.model ?? null
      agent = {
        agentId,
        parentAgentId: null,
        depth: 0,
        kind: 'root',
        label: `主 Agent${resolvedModel ? ` · ${resolvedModel}` : ''}`,
        provider: prov,
        sessionId: sid,
        dispatchId,
        model: resolvedModel,
        rawAgentId: null
      }
      agents.set(agentId, agent)
    } else if (!agent.model) {
      const resolvedModel = model ?? findDispatch(dispatchId)?.model ?? null
      if (resolvedModel) {
        agent.model = resolvedModel
        agent.label = `主 Agent · ${resolvedModel}`
      }
    }
    return agent
  }

  // Register root agents for every dispatch in scope.
  for (const d of input.dispatches) {
    const s = sessionByDispatch.get(d.dispatchId)
    ensureRoot(d.dispatchId, d.sessionId ?? s?.sessionId ?? null, d.provider ?? s?.provider ?? null, d.model ?? null)
  }

  const canonicalSubAgent = (dispatchId: string | null, sessionId: string | null, rawAgentId: string | null, rawParentId: string | null, provider: string | null, model: string | null): MutableAgent => {
    const root = ensureRoot(dispatchId, sessionId, provider, model)
    if (!rawAgentId || rawAgentId === 'root') return root
    const keyBase = dispatchId ?? sessionId ?? root.sessionId
    const ensureSub = (rawId: string, parentRawId: string | null): MutableAgent => {
      const subId = `sub:${keyBase}:${rawId}`
      const existing = agents.get(subId)
      if (existing) return existing
      const parent = parentRawId && parentRawId !== 'root' ? ensureSub(parentRawId, null) : root
      const created: MutableAgent = {
        agentId: subId,
        parentAgentId: parent.agentId,
        depth: parent.depth + 1,
        kind: 'subagent',
        label: `子 Agent · ${rawId}`,
        provider: provider ?? root.provider,
        sessionId: sessionId ?? root.sessionId,
        dispatchId: dispatchId ?? root.dispatchId,
        model: model ?? null,
        rawAgentId: rawId
      }
      agents.set(subId, created)
      return created
    }
    return ensureSub(rawAgentId, rawParentId)
  }

  // Dedupe trace events by eventId: the same event referenced by multiple nodes counts once.
  const uniqueEvents: SnapshotTraceEvent[] = []
  const seenEventIds = new Set<string>()
  for (const ev of input.traceEvents) {
    if (seenEventIds.has(ev.eventId)) continue
    seenEventIds.add(ev.eventId)
    uniqueEvents.push(ev)
  }

  // Resolve agents for events and register subagent nodes.
  const eventAgent = new Map<string, MutableAgent>()
  for (const ev of uniqueEvents) {
    const dispatchId = ev.dispatchId ?? dispatchBySession.get(ev.sessionId)?.dispatchId ?? singleDispatchId
    const d = dispatchId ? input.dispatches.find((x) => x.dispatchId === dispatchId) : undefined
    const agent = canonicalSubAgent(
      dispatchId,
      ev.sessionId,
      ev.agentId ?? null,
      ev.parentAgentId ?? null,
      ev.provider,
      d?.model ?? null
    )
    eventAgent.set(ev.eventId, agent)
  }

  // Dedupe turns by turnId; assign to subagent when trace usage records a matching agent identity.
  const traceUsage = input.traceUsage ?? []
  const subUsageByTurn = new Map<string, SnapshotTraceUsageRecord>()
  for (const u of traceUsage) {
    if (!u.agentId || u.agentId === 'root') continue
    if (u.turnId && !subUsageByTurn.has(u.turnId)) subUsageByTurn.set(u.turnId, u)
  }

  const usageByAgent = new Map<string, UsageEvent[]>()
  const allUsage = new Map<string, UsageEvent>()
  const addUsage = (agentId: string, ev: UsageEvent): void => {
    // Deduplicate globally: multiple nodes referencing the same usage event count once.
    if (allUsage.has(ev.key)) return
    allUsage.set(ev.key, ev)
    const list = usageByAgent.get(agentId) ?? []
    list.push(ev)
    usageByAgent.set(agentId, list)
  }

  const seenTurns = new Set<string>()
  const turnIds = new Set<string>()
  for (const t of input.turns) {
    if (seenTurns.has(t.turnId)) continue
    seenTurns.add(t.turnId)
    turnIds.add(t.turnId)
  }
  const seenTurnOrder: SnapshotTurnItem[] = []
  const seenTurnSeen = new Set<string>()
  for (const t of input.turns) {
    if (seenTurnSeen.has(t.turnId)) continue
    seenTurnSeen.add(t.turnId)
    seenTurnOrder.push(t)
  }
  for (const t of seenTurnOrder) {
    const dispatchId = t.dispatchId ?? singleDispatchId
    const d = dispatchId ? input.dispatches.find((x) => x.dispatchId === dispatchId) : undefined
    const mapped = subUsageByTurn.get(t.turnId)
    let agent: MutableAgent
    if (mapped) {
      agent = canonicalSubAgent(
        mapped.dispatchId ?? dispatchId,
        mapped.sessionId,
        mapped.agentId,
        mapped.parentAgentId,
        d?.provider ?? null,
        mapped.model ?? t.model
      )
    } else {
      agent = ensureRoot(dispatchId ?? null, d?.sessionId ?? null, d?.provider ?? t.provider ?? null, t.model ?? d?.model ?? null)
    }
    addUsage(agent.agentId, {
      key: t.turnId,
      agentId: agent.agentId,
      turnId: t.turnId,
      at: t.at,
      model: t.model ?? null,
      input: t.input,
      output: t.output,
      cacheRead: t.cacheRead,
      cacheWrite: t.cacheWrite
    })
  }
  // Subagent usage records not already represented by a snapshot turn (e.g. separate transcript files).
  for (const u of traceUsage) {
    if (!u.agentId || u.agentId === 'root') continue
    if (u.turnId && turnIds.has(u.turnId)) continue
    const dispatchId = u.dispatchId ?? singleDispatchId
    const d = dispatchId ? input.dispatches.find((x) => x.dispatchId === dispatchId) : undefined
    const agent = canonicalSubAgent(
      dispatchId,
      u.sessionId,
      u.agentId,
      u.parentAgentId,
      d?.provider ?? null,
      u.model
    )
    const key = u.turnId ? u.turnId : `usage:${u.usageId}`
    addUsage(agent.agentId, {
      key,
      agentId: agent.agentId,
      turnId: key,
      at: u.at,
      model: u.model,
      input: u.input,
      output: u.output,
      cacheRead: u.cacheRead,
      cacheWrite: u.cacheWrite
    })
  }

  // Ensure root agents exist for turns/events without dispatch metadata.
  for (const ev of uniqueEvents) {
    const agent = eventAgent.get(ev.eventId)
    if (agent && !agents.has(agent.agentId)) agents.set(agent.agentId, agent)
  }
  for (const agentId of usageByAgent.keys()) {
    if (!agents.has(agentId)) {
      ensureRoot(singleDispatchId, null, null, null)
    }
  }

  // Build rows: session headers/intervals, agent headers, trace events, usage points.
  const rows: SnapshotWaterfallRow[] = []
  const rowIds = new Set<string>()
  const pushRow = (row: SnapshotWaterfallRow): void => {
    if (rowIds.has(row.rowId)) return
    rowIds.add(row.rowId)
    rows.push(row)
  }

  for (const d of input.dispatches) {
    const rootId = rootIdForDispatch(d.dispatchId, d.sessionId ?? sessionByDispatch.get(d.dispatchId)?.sessionId ?? null)
    const root = agents.get(rootId)
    if (!root) continue
    const s = sessionByDispatch.get(d.dispatchId)
    const sessionId = d.sessionId ?? s?.sessionId ?? root.sessionId
    const provider = d.provider ?? s?.provider ?? root.provider
    const win = dispatchWindow(d, nowSec)
    let state: SnapshotWaterfallRowState = 'unknown'
    let durationSec: number | null = null
    if (win.start !== null && win.end !== null && win.end >= win.start) {
      state = 'interval'
      durationSec = round3(win.end - win.start)
    } else if (win.start !== null) {
      state = 'open'
    }
    pushRow({
      rowId: `session:${d.dispatchId}`,
      dispatchId: d.dispatchId,
      sessionId,
      agentId: rootId,
      parentAgentId: null,
      kind: 'session',
      label: `会话 ${sessionId} · ${provider}`,
      toolFamily: null,
      toolName: null,
      model: root.model,
      state,
      start: win.start,
      end: win.end,
      at: null,
      durationSec,
      lane: 0,
      confidence: 'observed',
      outcome: null,
      eventId: null,
      evidenceRef: null,
      usageTurnId: null,
      tokens: null,
      reason: null,
      missing: false
    })
  }

  for (const ev of uniqueEvents) {
    const kind = kindForTraceEvent(ev)
    const geom = traceRowGeometry(ev)
    const agent = eventAgent.get(ev.eventId)!
    const dispatchId = agent.dispatchId ?? ev.dispatchId ?? singleDispatchId
    pushRow({
      rowId: `event:${ev.eventId}`,
      dispatchId,
      sessionId: ev.sessionId,
      agentId: agent.agentId,
      parentAgentId: agent.parentAgentId,
      kind,
      label: labelForTraceEvent(ev, kind),
      toolFamily: ev.toolFamily,
      toolName: ev.toolName,
      model: ev.kind === 'model_activity' ? (agent.model ?? null) : null,
      state: geom.state,
      start: geom.start,
      end: geom.end,
      at: geom.at,
      durationSec: geom.durationSec,
      lane: 0,
      confidence: ev.confidence,
      outcome: ev.outcome,
      eventId: ev.eventId,
      evidenceRef: ev.evidenceRef,
      usageTurnId: ev.usageTurnId,
      tokens: null,
      reason: ev.reason,
      missing: ev.missing
    })
  }

  for (const [agentId, list] of usageByAgent) {
    const agent = agents.get(agentId)
    if (!agent) continue
    for (const u of list) {
      const tokens = tokensFromEvent(u)
      pushRow({
        rowId: `usage:${u.key}`,
        dispatchId: agent.dispatchId,
        sessionId: agent.sessionId,
        agentId: agent.agentId,
        parentAgentId: agent.parentAgentId,
        kind: 'model',
        label: `模型用量 · ${u.model ?? '未知模型'}`,
        toolFamily: null,
        toolName: null,
        model: u.model,
        state: u.at !== null && Number.isFinite(u.at) ? 'point' : 'unknown',
        start: null,
        end: null,
        at: u.at !== null && Number.isFinite(u.at) ? u.at : null,
        durationSec: null,
        lane: 0,
        confidence: 'observed',
        outcome: null,
        eventId: null,
        evidenceRef: null,
        usageTurnId: u.turnId ?? u.key,
        tokens,
        reason: null,
        missing: false
      })
    }
  }

  // Agent header rows (no geometry, never a fabricated duration).
  for (const agent of agents.values()) {
    pushRow({
      rowId: `agent:${agent.agentId}`,
      dispatchId: agent.dispatchId,
      sessionId: agent.sessionId,
      agentId: agent.agentId,
      parentAgentId: agent.parentAgentId,
      kind: 'agent',
      label: agent.label,
      toolFamily: null,
      toolName: null,
      model: agent.model,
      state: 'header',
      start: null,
      end: null,
      at: null,
      durationSec: null,
      lane: 0,
      confidence: 'observed',
      outcome: null,
      eventId: null,
      evidenceRef: null,
      usageTurnId: null,
      tokens: null,
      reason: null,
      missing: false
    })
  }

  // Observed activity gaps inside each dispatch window become explicit wait rows.
  for (const d of input.dispatches) {
    const rootId = rootIdForDispatch(d.dispatchId, d.sessionId ?? sessionByDispatch.get(d.dispatchId)?.sessionId ?? null)
    const win = dispatchWindow(d, nowSec)
    if (win.start === null || win.end === null || win.end <= win.start) continue
    const dispatchRows = rows.filter((r) => r.dispatchId === d.dispatchId)
    // Only infer wait gaps when at least one observed activity interval exists; point-only or
    // unknown-boundary sources must not look like a full-dispatch idle interval.
    const observed = dispatchRows.some(
      (r) =>
        r.state === 'interval' &&
        (r.kind === 'model' || r.kind === 'tool' || r.kind === 'test' || r.kind === 'delegation')
    )
    if (!observed) continue
    const busy: TimeRange[] = []
    for (const r of dispatchRows) {
      if (r.agentId !== rootId) continue
      if (r.kind !== 'model' && r.kind !== 'tool' && r.kind !== 'test' && r.kind !== 'delegation') continue
      if (r.state !== 'interval' || r.start === null || r.end === null || r.end < r.start) continue
      busy.push({ start: r.start, end: r.end })
    }
    const gapRanges = subtractRanges({ start: win.start, end: win.end }, busy)
    gapRanges.forEach((g, idx) => {
      pushRow({
        rowId: `wait:${d.dispatchId}:${idx}`,
        dispatchId: d.dispatchId,
        sessionId: agents.get(rootId)?.sessionId ?? null,
        agentId: rootId,
        parentAgentId: null,
        kind: 'wait',
        label: '无观测活动间隙',
        toolFamily: null,
        toolName: null,
        model: null,
        state: 'interval',
        start: round3(g.start),
        end: round3(g.end),
        at: null,
        durationSec: round3(g.end - g.start),
        lane: 0,
        confidence: 'observed',
        outcome: null,
        eventId: null,
        evidenceRef: null,
        usageTurnId: null,
        tokens: null,
        reason: 'observed_activity_gap',
        missing: false
      })
    })
  }

  // Lane packing per agent over tool/test intervals: half-open [start, end), overlaps never share a lane.
  const byAgent = new Map<string, SnapshotWaterfallRow[]>()
  for (const r of rows) {
    if (!r.agentId) continue
    const list = byAgent.get(r.agentId) ?? []
    list.push(r)
    byAgent.set(r.agentId, list)
  }
  for (const list of byAgent.values()) {
    const pool = list
      .filter((r) => r.kind === 'tool' || r.kind === 'test')
      .slice()
      .sort((a, b) => {
        const sa = a.start ?? Number.POSITIVE_INFINITY
        const sb = b.start ?? Number.POSITIVE_INFINITY
        if (sa !== sb) return sa - sb
        const ea = a.end ?? Number.POSITIVE_INFINITY
        const eb = b.end ?? Number.POSITIVE_INFINITY
        if (ea !== eb) return ea - eb
        return a.rowId.localeCompare(b.rowId)
      })
    const laneEnds: number[] = []
    for (const row of pool) {
      if (row.state !== 'interval' && row.state !== 'open') continue
      if (row.start === null) continue
      const start = row.start
      const end = row.end ?? Number.POSITIVE_INFINITY
      let lane = -1
      if (end === Number.POSITIVE_INFINITY) {
        lane = laneEnds.length
      } else {
        for (let i = 0; i < laneEnds.length; i++) {
          if (laneEnds[i] <= start) {
            lane = i
            break
          }
        }
        if (lane < 0) lane = laneEnds.length
      }
      laneEnds[lane] = end
      row.lane = lane
    }
  }

  // Never let raw model/tool/error strings or local paths enter the private index.
  for (const row of rows) {
    row.label = sanitizeEvidenceText(row.label, 140)
    row.toolName = row.toolName ? sanitizeEvidenceText(row.toolName, 80) : null
    row.toolFamily = row.toolFamily ? sanitizeEvidenceText(row.toolFamily, 40) : null
    row.model = row.model ? sanitizeEvidenceText(row.model, 80) : null
  }
  for (const a of agents.values()) {
    a.label = sanitizeEvidenceText(a.label, 140)
    a.model = a.model ? sanitizeEvidenceText(a.model, 80) : null
    a.provider = sanitizeEvidenceText(a.provider, 40)
    a.sessionId = sanitizeEvidenceText(a.sessionId, 120)
    a.rawAgentId = a.rawAgentId ? sanitizeEvidenceText(a.rawAgentId, 80) : null
  }

  // Sort rows deterministically for stable pagination.
  rows.sort(compareRows)

  // Build agents and their hierarchy aggregates.
  const mutableAgents = [...agents.values()].sort((a, b) => {
    const da = a.dispatchId ?? ''
    const db = b.dispatchId ?? ''
    if (da !== db) return da.localeCompare(db)
    if (a.depth !== b.depth) return a.depth - b.depth
    return a.agentId.localeCompare(b.agentId)
  })
  const childrenOf = new Map<string, string[]>()
  for (const a of mutableAgents) {
    if (!a.parentAgentId) continue
    const list = childrenOf.get(a.parentAgentId) ?? []
    list.push(a.agentId)
    childrenOf.set(a.parentAgentId, list)
  }
  const rowsByAgent = new Map<string, SnapshotWaterfallRow[]>()
  for (const r of rows) {
    if (!r.agentId) continue
    const list = rowsByAgent.get(r.agentId) ?? []
    list.push(r)
    rowsByAgent.set(r.agentId, list)
  }
  const selfMetrics = new Map<string, { tokens: TokenBucket; activeSec: number; delegationWaitSec: number; idleWaitSec: number; count: number; estimated: boolean }>()
  for (const a of mutableAgents) {
    const agentRows = rowsByAgent.get(a.agentId) ?? []
    const usage = usageByAgent.get(a.agentId) ?? []
    selfMetrics.set(a.agentId, {
      tokens: sumUsageEvents(usage),
      activeSec: round3(rangeUnion(agentRows, ['model', 'tool', 'test'])),
      delegationWaitSec: round3(rangeUnion(agentRows, ['delegation'])),
      idleWaitSec: round3(rangeUnion(agentRows, ['wait'])),
      count: usage.length,
      estimated: agentRows.some((r) => r.confidence === 'estimated')
    })
  }
  const descendantsOf = (agentId: string): string[] => {
    const out: string[] = []
    const stack = [...(childrenOf.get(agentId) ?? [])]
    while (stack.length) {
      const id = stack.shift()!
      if (out.includes(id)) continue
      out.push(id)
      stack.push(...(childrenOf.get(id) ?? []))
    }
    return out
  }

  const builtAgents: SnapshotWaterfallAgent[] = []
  for (const a of mutableAgents) {
    const descendants = descendantsOf(a.agentId)
    const own = selfMetrics.get(a.agentId)!
    const subtreeKeys = new Set<string>()
    const subtreeEvents: UsageEvent[] = []
    for (const id of [a.agentId, ...descendants]) {
      for (const u of usageByAgent.get(id) ?? []) {
        if (subtreeKeys.has(u.key)) continue
        subtreeKeys.add(u.key)
        subtreeEvents.push(u)
      }
    }
    let subtreeActiveSec = 0
    let hasEstimated = false
    for (const id of [a.agentId, ...descendants]) {
      const m = selfMetrics.get(id)
      if (!m) continue
      subtreeActiveSec += m.activeSec
      if (m.estimated) hasEstimated = true
    }
    builtAgents.push({
      agentId: a.agentId,
      parentAgentId: a.parentAgentId,
      depth: descendantsOf(a.parentAgentId ?? '').includes(a.agentId) ? 1 : a.parentAgentId ? 1 : 0,
      kind: a.kind,
      label: a.label,
      provider: a.provider,
      sessionId: a.sessionId,
      dispatchId: a.dispatchId,
      model: a.model,
      selfTokens: own.tokens,
      selfActiveSec: own.activeSec,
      selfEventCount: own.count,
      delegationWaitSec: own.delegationWaitSec,
      idleWaitSec: own.idleWaitSec,
      subtreeTokens: sumUsageEvents(subtreeEvents),
      subtreeActiveSec: round3(subtreeActiveSec),
      subtreeEventCount: subtreeKeys.size,
      subtreeAgentCount: descendants.length + 1,
      descendants,
      hasEstimatedActivity: hasEstimated
    })
  }
  // Compute accurate depth via parent chain.
  const byId = new Map(builtAgents.map((a) => [a.agentId, a]))
  const depthOf = (agentId: string): number => {
    let depth = 0
    let cur = byId.get(agentId)
    const seen = new Set<string>()
    while (cur?.parentAgentId && !seen.has(cur.agentId)) {
      seen.add(cur.agentId)
      depth++
      cur = byId.get(cur.parentAgentId)
    }
    return depth
  }
  for (const a of builtAgents) a.depth = depthOf(a.agentId)
  builtAgents.sort((a, b) => {
    const da = a.dispatchId ?? ''
    const db = b.dispatchId ?? ''
    if (da !== db) return da.localeCompare(db)
    if (a.depth !== b.depth) return a.depth - b.depth
    return a.agentId.localeCompare(b.agentId)
  })

  const summary = summarize(rows, builtAgents.length)
  const dispatchSummaries: Record<string, SnapshotWaterfallSummary> = {}
  for (const d of input.dispatches) {
    const dRows = rows.filter((r) => r.dispatchId === d.dispatchId)
    const dAgentIds = new Set(dRows.map((r) => r.agentId).filter((x): x is string => Boolean(x)))
    for (const a of builtAgents) if (a.dispatchId === d.dispatchId) dAgentIds.add(a.agentId)
    dispatchSummaries[d.dispatchId] = summarize(dRows, dAgentIds.size)
  }
  return {
    agents: builtAgents,
    rows,
    summary,
    dispatchSummaries,
    gaps,
    coverage: [...(input.traceCoverage ?? [])]
  }
}

export function focusFromAgent(agent: SnapshotWaterfallAgent): SnapshotWaterfallFocus {
  return {
    agentId: agent.agentId,
    label: agent.label,
    selfTokens: agent.selfTokens,
    selfActiveSec: agent.selfActiveSec,
    selfEventCount: agent.selfEventCount,
    delegationWaitSec: agent.delegationWaitSec,
    idleWaitSec: agent.idleWaitSec,
    subtreeTokens: agent.subtreeTokens,
    subtreeActiveSec: agent.subtreeActiveSec,
    subtreeEventCount: agent.subtreeEventCount,
    subtreeAgentCount: agent.subtreeAgentCount,
    descendants: agent.descendants,
    hasEstimatedActivity: agent.hasEstimatedActivity
  }
}

export type WaterfallLayoutOpts = {
  startSec: number
  endSec: number
  trackW: number
  zoom?: number
}

export type WaterfallRowLayout = {
  rowId: string
  leftPx: number | null
  widthPx: number | null
  pointPx: number | null
  durationSec: number | null
}

/**
 * Convert row timestamps to pixel geometry. Zoom stretches only pixels;
 * durations, tokens and summary values are returned untouched.
 */
export function layoutWaterfallRows(
  rows: SnapshotWaterfallRow[],
  opts: WaterfallLayoutOpts
): WaterfallRowLayout[] {
  const span = opts.endSec - opts.startSec
  const trackW = opts.trackW * (opts.zoom ?? 1)
  const x = (ts: number): number => ((ts - opts.startSec) / span) * trackW
  return rows.map((row) => {
    if (row.state === 'header' || row.state === 'unknown') {
      return { rowId: row.rowId, leftPx: null, widthPx: null, pointPx: null, durationSec: row.durationSec }
    }
    if (row.state === 'point') {
      return {
        rowId: row.rowId,
        leftPx: row.at !== null ? x(row.at) : null,
        widthPx: null,
        pointPx: row.at !== null ? x(row.at) : null,
        durationSec: null
      }
    }
    if (row.state === 'open') {
      return {
        rowId: row.rowId,
        leftPx: row.start !== null ? x(row.start) : null,
        widthPx: null,
        pointPx: null,
        durationSec: null
      }
    }
    if (row.start === null || row.end === null) {
      return { rowId: row.rowId, leftPx: null, widthPx: null, pointPx: null, durationSec: row.durationSec }
    }
    const left = x(row.start)
    const width = x(row.end) - left
    return { rowId: row.rowId, leftPx: left, widthPx: width, pointPx: null, durationSec: row.durationSec }
  })
}
