// Collaboration sequence projection: participants, dispatch, ask/reply, delegation/return
// and tool records derived from orchestration records and restricted session traces.
// Structural metadata only: message bodies and tool outputs never enter the index.

import { createHash } from 'node:crypto'
import { sanitizeText, type LocalDispatchRecord, type LocalTaskRecord } from './localOrchestration.ts'
import type {
  SnapshotProviderCoverage,
  SnapshotResolvedScope,
  SnapshotSequenceAnchor,
  SnapshotSequenceEndpoint,
  SnapshotSequenceEvent,
  SnapshotSequenceEventKind,
  SnapshotSequenceEventStatus,
  SnapshotSequenceFilters,
  SnapshotSequenceParallelWindow,
  SnapshotSequenceParticipant,
  SnapshotSequenceParticipantKind,
  SnapshotSequenceToolGroup,
  SnapshotTraceGap
} from './protocol.ts'
import { classifyToolFamily, parseSessionTraceRecords, recordDedupeKey, type ParsedRecord } from './traceEvidence.ts'
import { isSupportedTraceProvider } from './providerTrace.ts'
import type { SessionTraceSource } from './tokenTailer.ts'

const TERMINAL_OK = new Set(['completed', 'done', 'success'])
const TERMINAL_ERROR = new Set(['failed', 'cancelled', 'circuit_broken', 'abandoned', 'stopped'])

function hashId(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 24)
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

export type SequenceRunRef = { id: string; coordinatorSessionId: string | null }

export type SequenceBuildContext = {
  scope: SnapshotResolvedScope
  dispatches: LocalDispatchRecord[]
  tasks: LocalTaskRecord[]
  runs: SequenceRunRef[]
  traceSources: Map<string, SessionTraceSource>
  traceGaps?: SnapshotTraceGap[]
  traceCoverage?: SnapshotProviderCoverage[]
  windowStart: number | null
  windowEnd: number | null
  nowSec: number
}

export type SequenceBuildResult = {
  participants: SnapshotSequenceParticipant[]
  events: SnapshotSequenceEvent[]
  toolGroups: SnapshotSequenceToolGroup[]
  parallelWindows: SnapshotSequenceParallelWindow[]
  gaps: SnapshotTraceGap[]
  notes: string[]
  coverage: SnapshotProviderCoverage[]
}

function unknownEndpoint(): SnapshotSequenceEndpoint {
  return {
    participantId: 'unknown',
    kind: 'unknown',
    label: '未知',
    confirmed: false,
    sessionId: null,
    dispatchId: null
  }
}

function shortId(id: string): string {
  return id.length > 10 ? `${id.slice(0, 6)}…${id.slice(-2)}` : id
}

function isTerminal(status: string): boolean {
  return TERMINAL_OK.has(status) || TERMINAL_ERROR.has(status)
}

function isDelegateTool(name: string | null | undefined): boolean {
  if (!name) return false
  return /^(task|agent|subagent|delegate|spawn_agent|spawn|dispatch_agent)$/i.test(name) || /^delegate[_-]/i.test(name)
}

function toolCategoryOf(toolName: string | null, family: string): string {
  if (!toolName) return family
  const lower = toolName.toLowerCase()
  if (lower.startsWith('mcp__') || lower.startsWith('mcp.')) {
    const parts = toolName.split(/__|\./)
    return `mcp:${parts[1] || 'unknown'}`
  }
  return family
}

function anchorOf(
  event: {
    at: number | null
    start: number | null
    end: number | null
    from: SnapshotSequenceEndpoint
    to: SnapshotSequenceEndpoint
    dispatchId: string | null
    runId: string | null
  },
  extra?: { participantIds?: string[]; dispatchIds?: string[]; sessionIds?: string[]; runIds?: string[] }
): SnapshotSequenceAnchor {
  const start = event.start ?? event.at
  const end = event.end ?? event.at ?? event.start
  const participantIds = new Set<string>(extra?.participantIds ?? [])
  for (const ep of [event.from, event.to]) {
    if (ep.kind !== 'unknown' && ep.participantId !== 'unknown') participantIds.add(ep.participantId)
  }
  const sessionIds = new Set<string>(extra?.sessionIds ?? [])
  for (const ep of [event.from, event.to]) if (ep.sessionId) sessionIds.add(ep.sessionId)
  const dispatchIds = new Set<string>(extra?.dispatchIds ?? [])
  for (const ep of [event.from, event.to]) if (ep.dispatchId) dispatchIds.add(ep.dispatchId)
  if (event.dispatchId) dispatchIds.add(event.dispatchId)
  const runIds = new Set<string>(extra?.runIds ?? [])
  if (event.runId) runIds.add(event.runId)
  return {
    start,
    end,
    participantIds: [...participantIds],
    sessionIds: [...sessionIds],
    dispatchIds: [...dispatchIds],
    runIds: [...runIds]
  }
}

function dispatchStatus(d: LocalDispatchRecord): SnapshotSequenceEventStatus {
  if (d.startTs === null || !Number.isFinite(d.startTs)) return 'missing'
  if (TERMINAL_OK.has(d.status)) return 'ok'
  if (TERMINAL_ERROR.has(d.status)) return 'error'
  return 'in_progress'
}

function dispatchEnd(d: LocalDispatchRecord, nowSec: number): number | null {
  if (d.startTs === null) return null
  if (d.endTs !== null && Number.isFinite(d.endTs)) return d.endTs
  if (!isTerminal(d.status)) return Math.max(d.startTs, nowSec)
  return null
}

function inWindow(anchor: number | null, windowStart: number | null, windowEnd: number | null): boolean {
  if (anchor === null) return windowStart === null && windowEnd === null
  if (windowStart !== null && anchor < windowStart) return false
  if (windowEnd !== null && anchor >= windowEnd) return false
  return true
}

function formatSec(sec: number): string {
  return new Date(sec * 1000).toISOString().slice(11, 19)
}

type SessionBinding = {
  dispatch: LocalDispatchRecord
  start: number | null
  end: number | null
}

type PendingTool = {
  record: ParsedRecord
  endpoint: SnapshotSequenceEndpoint
  dispatch: LocalDispatchRecord | null
  ambiguous: boolean
}

/**
 * Collapse consecutive successful tool calls of the same participant and category.
 * Failure, missing and in-progress records always remain standalone (never grouped).
 */
export function groupSuccessfulToolEvents(events: SnapshotSequenceEvent[]): SnapshotSequenceToolGroup[] {
  const groups: SnapshotSequenceToolGroup[] = []
  const currentByParticipant = new Map<string, SnapshotSequenceToolGroup | null>()

  const close = (participantId: string | null): void => {
    if (participantId && participantId !== 'unknown') currentByParticipant.set(participantId, null)
  }

  for (const event of events) {
    const selfParticipant =
      event.kind === 'tool' && event.from.participantId === event.to.participantId
        ? event.from.participantId
        : null
    if (selfParticipant === null) {
      close(event.from.participantId)
      close(event.to.participantId)
      if (event.kind === 'tool' || event.kind === 'error' || event.kind === 'compaction') {
        event.standalone = true
      }
      continue
    }
    if (event.status !== 'ok') {
      close(selfParticipant)
      event.standalone = true
      continue
    }
    const category = event.toolCategory || event.toolFamily || 'other'
    const current = currentByParticipant.get(selfParticipant) ?? null
    if (current && current.toolCategory === category) {
      current.eventIds.push(event.eventId)
      current.count = current.eventIds.length
      current.end = event.end ?? event.at ?? current.end
      event.standalone = false
      continue
    }
    const group: SnapshotSequenceToolGroup = {
      groupId: `tg-${hashId(`${selfParticipant}|${category}|${event.eventId}`)}`,
      participantId: selfParticipant,
      toolCategory: category,
      toolFamily: event.toolFamily || category,
      start: event.start ?? event.at,
      end: event.end ?? event.at,
      count: 1,
      eventIds: [event.eventId],
      defaultCollapsed: true
    }
    groups.push(group)
    currentByParticipant.set(selfParticipant, group)
    event.standalone = false
  }
  return groups
}

export function buildCommunicationSequence(opts: SequenceBuildContext): SequenceBuildResult {
  const participants = new Map<string, SnapshotSequenceParticipant>()
  const taskTitle = new Map<string, string>()
  for (const t of opts.tasks) taskTitle.set(`${t.runId}::${t.id}`, sanitizeText(t.title, 160))

  const addParticipant = (p: SnapshotSequenceParticipant): SnapshotSequenceParticipant => {
    const existing = participants.get(p.participantId)
    if (existing) return existing
    participants.set(p.participantId, p)
    return p
  }

  const unknownPeer = (): SnapshotSequenceEndpoint => {
    addParticipant({
      participantId: 'unknown',
      kind: 'unknown',
      label: '未知',
      sessionId: null,
      dispatchId: null,
      runId: null,
      parentParticipantId: null,
      agentName: null,
      basis: 'peer_unconfirmed'
    })
    return unknownEndpoint()
  }

  const coordinatorEndpoint = (sessionId: string, basis: string): SnapshotSequenceEndpoint => {
    const participantId = `coordinator:${sessionId}`
    const label = `协调者 · ${shortId(sessionId)}`
    addParticipant({
      participantId,
      kind: 'coordinator',
      label,
      sessionId,
      dispatchId: null,
      runId: null,
      parentParticipantId: null,
      agentName: null,
      basis
    })
    return { participantId, kind: 'coordinator', label, confirmed: true, sessionId, dispatchId: null }
  }

  const workerEndpoint = (dispatch: LocalDispatchRecord): SnapshotSequenceEndpoint => {
    const participantId = `worker:${dispatch.dispatchId}`
    const title = taskTitle.get(`${dispatch.runId}::${dispatch.taskId}`) || shortId(dispatch.dispatchId)
    const label = `Worker · ${title}`
    addParticipant({
      participantId,
      kind: 'worker',
      label,
      sessionId: dispatch.assigneeSessionId || null,
      dispatchId: dispatch.dispatchId,
      runId: dispatch.runId,
      parentParticipantId: dispatch.creatorSessionId ? `coordinator:${dispatch.creatorSessionId}` : null,
      agentName: dispatch.dockModel ? sanitizeText(dispatch.dockModel, 80) : null,
      basis: 'dispatch_assignee'
    })
    return {
      participantId,
      kind: 'worker',
      label,
      confirmed: true,
      sessionId: dispatch.assigneeSessionId || null,
      dispatchId: dispatch.dispatchId
    }
  }

  const humanEndpoint = (): SnapshotSequenceEndpoint => {
    addParticipant({
      participantId: 'human',
      kind: 'human',
      label: '人工',
      sessionId: null,
      dispatchId: null,
      runId: null,
      parentParticipantId: null,
      agentName: null,
      basis: 'human_session_input'
    })
    return { participantId: 'human', kind: 'human', label: '人工', confirmed: true, sessionId: null, dispatchId: null }
  }

  const subagentEndpoints = new Map<string, SnapshotSequenceEndpoint>()
  const subagentFor = (
    sessionId: string,
    agentId: string,
    parent: SnapshotSequenceEndpoint | null
  ): SnapshotSequenceEndpoint => {
    const key = `${sessionId}::${agentId}`
    const existing = subagentEndpoints.get(key)
    if (existing) return existing
    const participantId = `subagent:${sessionId}:${agentId}`
    const label = `子 Agent · ${agentId}`
    addParticipant({
      participantId,
      kind: 'subagent',
      label,
      sessionId,
      dispatchId: null,
      runId: null,
      parentParticipantId: parent && parent.kind !== 'unknown' ? parent.participantId : null,
      agentName: agentId,
      basis: 'delegate_or_agent_id'
    })
    const ep: SnapshotSequenceEndpoint = {
      participantId,
      kind: 'subagent',
      label,
      confirmed: true,
      sessionId,
      dispatchId: null
    }
    subagentEndpoints.set(key, ep)
    return ep
  }

  const dispatchById = new Map<string, LocalDispatchRecord>()
  const sessionBindings = new Map<string, SessionBinding[]>()
  for (const d of opts.dispatches) {
    dispatchById.set(d.dispatchId, d)
    if (d.creatorSessionId) coordinatorEndpoint(d.creatorSessionId, 'dispatch_creator')
    if (d.assigneeSessionId) {
      const list = sessionBindings.get(d.assigneeSessionId) ?? []
      list.push({ dispatch: d, start: d.startTs, end: dispatchEnd(d, opts.nowSec) })
      sessionBindings.set(d.assigneeSessionId, list)
    }
  }
  const coordinatorSessions = new Set<string>()
  for (const r of opts.runs) {
    if (r.coordinatorSessionId) {
      coordinatorSessions.add(r.coordinatorSessionId)
      coordinatorEndpoint(r.coordinatorSessionId, 'run_coordinator')
    }
  }
  for (const d of opts.dispatches) if (d.creatorSessionId) coordinatorSessions.add(d.creatorSessionId)

  const chooseBinding = (
    sessionId: string,
    at: number | null
  ): { binding: SessionBinding | null; ambiguous: boolean } => {
    const list = sessionBindings.get(sessionId)
    if (!list || list.length === 0) return { binding: null, ambiguous: false }
    if (list.length === 1) return { binding: list[0], ambiguous: false }
    if (at === null) return { binding: null, ambiguous: true }
    const matches = list.filter((b) => {
      if (b.start === null) return false
      if (at < b.start) return false
      if (b.end !== null && at >= b.end) return false
      return true
    })
    if (matches.length === 1) return { binding: matches[0], ambiguous: false }
    return { binding: null, ambiguous: matches.length > 1 }
  }

  const sessionEndpointAt = (
    sessionId: string,
    at: number | null
  ): { endpoint: SnapshotSequenceEndpoint; dispatch: LocalDispatchRecord | null; ambiguous: boolean } => {
    const binding = chooseBinding(sessionId, at)
    if (binding.binding) {
      return { endpoint: workerEndpoint(binding.binding.dispatch), dispatch: binding.binding.dispatch, ambiguous: false }
    }
    if (binding.ambiguous) return { endpoint: unknownPeer(), dispatch: null, ambiguous: true }
    if (coordinatorSessions.has(sessionId)) {
      return { endpoint: coordinatorEndpoint(sessionId, 'run_coordinator'), dispatch: null, ambiguous: false }
    }
    return { endpoint: unknownPeer(), dispatch: null, ambiguous: false }
  }

  const events: SnapshotSequenceEvent[] = []
  // Provider-level coverage gaps (unsupported/partial/unreadable/duplicate-import) carry over from
  // the trace index so an empty sequence chart never implies there was no activity.
  const carryGapCodes: Record<string, true> = {
    provider_trace_unsupported: true,
    provider_trace_partial: true,
    trace_source_unreadable: true,
    duplicate_records_ignored: true
  }
  const gaps: SnapshotTraceGap[] = (opts.traceGaps ?? [])
    .filter((g) => carryGapCodes[g.code] === true)
    .map((g) => ({ ...g }))
  const makeBase = (
    kind: SnapshotSequenceEventKind,
    from: SnapshotSequenceEndpoint,
    to: SnapshotSequenceEndpoint,
    fields: Partial<SnapshotSequenceEvent> & { eventKey: string }
  ): SnapshotSequenceEvent => {
    const eventId = `seq-${hashId(fields.eventKey)}`
    const base: SnapshotSequenceEvent = {
      eventId,
      kind,
      from,
      to,
      at: null,
      start: null,
      end: null,
      durationSec: null,
      status: 'ok',
      basis: '',
      source: 'unknown',
      sessionId: null,
      dispatchId: null,
      runId: null,
      taskId: null,
      callId: null,
      messageId: null,
      replyToEventId: null,
      retry: false,
      retryOf: null,
      retryBasis: null,
      followUpOf: null,
      toolFamily: null,
      toolCategory: null,
      toolName: null,
      standalone: false,
      replyDelaySec: null,
      gapKind: null,
      idleSec: null,
      parallelWith: [],
      delegateEventId: null,
      confidence: 'observed',
      timelineAnchor: { start: null, end: null, participantIds: [], sessionIds: [], dispatchIds: [], runIds: [] },
      ...fields
    }
    base.timelineAnchor = fields.timelineAnchor ?? anchorOf(base)
    return base
  }

  const dispatchEventById = new Map<string, SnapshotSequenceEvent>()
  for (const d of opts.dispatches) {
    if (!inWindow(d.startTs, opts.windowStart, opts.windowEnd)) continue
    const from = d.creatorSessionId ? coordinatorEndpoint(d.creatorSessionId, 'dispatch_creator') : unknownPeer()
    const to = workerEndpoint(d)
    const end = dispatchEnd(d, opts.nowSec)
    const retry = Boolean(d.retryOfDispatchId)
    const event = makeBase('dispatch', from, to, {
      eventKey: `dispatch|${d.dispatchId}`,
      at: d.startTs,
      start: d.startTs,
      end,
      durationSec: d.startTs !== null && end !== null ? round3(Math.max(0, end - d.startTs)) : null,
      status: dispatchStatus(d),
      basis: d.creatorSessionId ? 'dispatch_context' : 'dispatch_context_creator_unknown',
      source: 'orchestration',
      dispatchId: d.dispatchId,
      runId: d.runId,
      taskId: d.taskId,
      retry,
      retryOf: retry ? d.retryOfDispatchId : null,
      retryBasis: retry ? 'retry_of_dispatch_id' : null,
      followUpOf: d.followUpOfDispatchId,
      timelineAnchor: anchorOf(
        { at: d.startTs, start: d.startTs, end, from, to, dispatchId: d.dispatchId, runId: d.runId },
        { dispatchIds: [d.dispatchId] }
      )
    })
    dispatchEventById.set(d.dispatchId, event)
    events.push(event)
  }

  const messageEventById = new Map<string, SnapshotSequenceEvent[]>()
  const seenMessages = new Set<string>()

  const sortedSessions = [...opts.traceSources.keys()].sort()
  for (const sessionId of sortedSessions) {
    const source = opts.traceSources.get(sessionId)
    if (!source || !source.available || source.files.length === 0) continue
    if (!isSupportedTraceProvider(source.provider)) continue
    const files = source.files.map((f, idx) => ({ fileIndex: idx, fileVersion: f.version, content: f.content }))
    const records = parseSessionTraceRecords(source.provider, files).slice().sort((a, b) => {
      const ta = a.t ?? Number.POSITIVE_INFINITY
      const tb = b.t ?? Number.POSITIVE_INFINITY
      if (ta !== tb) return ta - tb
      if (a.fileIndex !== b.fileIndex) return a.fileIndex - b.fileIndex
      return a.line - b.line
    })

    const emitMessage = (rec: ParsedRecord): void => {
      const msg = rec.message
      if (!msg) return
      const dedupeKey = `${sessionId}::${msg.role}::${msg.messageId}`
      if (seenMessages.has(dedupeKey)) return
      seenMessages.add(dedupeKey)
      const at = rec.t
      if (!inWindow(at, opts.windowStart, opts.windowEnd)) return
      const ctx = sessionEndpointAt(sessionId, at)
      let selfEndpoint = ctx.endpoint
      if (rec.agentId) {
        const parent = ctx.endpoint.kind === 'unknown' ? null : ctx.endpoint
        selfEndpoint = subagentFor(sessionId, rec.agentId, parent)
      }
      const isAsk = msg.role === 'user'
      let from: SnapshotSequenceEndpoint
      let to: SnapshotSequenceEndpoint
      let replyToEventId: string | null = null
      let replyDelaySec: number | null = null
      let gapKind: 'reply_interval_only' | null = null
      let basis = isAsk ? 'user_message_record' : 'assistant_message_record'

      if (isAsk) {
        to = selfEndpoint
        if (msg.explicitFrom) {
          from = coordinatorEndpoint(msg.explicitFrom, 'message_explicit_from')
          basis = 'message_explicit_peer'
        } else if (rec.agentId && ctx.endpoint.kind !== 'unknown') {
          from = ctx.endpoint
          basis = 'subagent_parent_session'
        } else if (ctx.dispatch) {
          from = ctx.dispatch.creatorSessionId
            ? coordinatorEndpoint(ctx.dispatch.creatorSessionId, 'dispatch_creator')
            : unknownPeer()
        } else if (ctx.endpoint.kind === 'coordinator') {
          from = humanEndpoint()
          basis = 'coordinator_session_human_input'
        } else {
          from = unknownPeer()
        }
      } else {
        from = selfEndpoint
        if (msg.explicitTo) {
          const targetCtx = sessionEndpointAt(msg.explicitTo, at)
          to = targetCtx.endpoint
          basis = 'message_explicit_peer'
        } else if (msg.replyTo) {
          const candidates = messageEventById.get(msg.replyTo) ?? []
          const scoped = candidates.filter(
            (c) =>
              c.kind === 'ask' &&
              (c.to.participantId === from.participantId || c.to.sessionId === sessionId)
          )
          const match = scoped.length === 1 ? scoped[0] : candidates.length === 1 ? candidates[0] : null
          if (match) {
            replyToEventId = match.eventId
            to = match.from
            replyDelaySec = at !== null && match.at !== null ? round3(Math.max(0, at - match.at)) : null
            gapKind = replyDelaySec !== null ? 'reply_interval_only' : null
            basis = 'reply_to_message_id'
          } else {
            to = unknownPeer()
            basis = 'reply_link_unresolved'
          }
        } else if (rec.agentId && ctx.endpoint.kind !== 'unknown') {
          to = ctx.endpoint
          basis = 'subagent_parent_session'
        } else {
          to = unknownPeer()
        }
      }

      const dispatchId = ctx.dispatch?.dispatchId ?? null
      let runId = ctx.dispatch?.runId ?? null
      if (!runId && ctx.endpoint.kind === 'coordinator' && ctx.endpoint.sessionId) {
        const run = opts.runs.find((r) => r.coordinatorSessionId === ctx.endpoint.sessionId)
        runId = run?.id ?? null
      }
      const event = makeBase(isAsk ? 'ask' : 'reply', from, to, {
        eventKey: `${isAsk ? 'ask' : 'reply'}|${sessionId}|${msg.messageId}|${at ?? ''}`,
        at,
        basis,
        source: source.provider,
        sessionId,
        dispatchId,
        runId,
        taskId: ctx.dispatch?.taskId ?? null,
        messageId: msg.messageId,
        replyToEventId,
        replyDelaySec,
        gapKind,
        confidence: from.confirmed && to.confirmed ? 'observed' : 'unknown'
      })
      events.push(event)
      const list = messageEventById.get(msg.messageId) ?? []
      list.push(event)
      messageEventById.set(msg.messageId, list)
      if (ctx.ambiguous) {
        gaps.push({
          code: 'sequence_attribution_ambiguous',
          message: '同一会话命中多个派发窗口，消息归属无法确认，保留未知对端',
          provider: source.provider,
          sessionId
        })
      }
    }

    const pending = new Map<string, PendingTool>()
    const completedCalls = new Set<string>()
    const seenOrphanReturns = new Set<string>()
    const seenRecordKeys = new Set<string>()

    const endpointForRecord = (
      rec: ParsedRecord
    ): { endpoint: SnapshotSequenceEndpoint; dispatch: LocalDispatchRecord | null; ambiguous: boolean } => {
      const ctx = sessionEndpointAt(sessionId, rec.t)
      if (!rec.agentId) return ctx
      const parent = ctx.endpoint.kind === 'unknown' ? null : ctx.endpoint
      return { endpoint: subagentFor(sessionId, rec.agentId, parent), dispatch: ctx.dispatch, ambiguous: ctx.ambiguous }
    }

    const emitToolResult = (callId: string, rec: ParsedRecord, open: PendingTool): void => {
      const start = open.record.t
      const end = rec.t
      const durationSec = start !== null && end !== null ? round3(Math.max(0, end - start)) : null
      const boundsMissing = start === null || end === null
      const status: SnapshotSequenceEventStatus = rec.isError ? 'error' : boundsMissing ? 'missing' : 'ok'
      const confidence: SnapshotSequenceEvent['confidence'] = boundsMissing ? 'unknown' : 'observed'
      const parent = open.endpoint
      if (isDelegateTool(open.record.toolName)) {
        const target = open.record.delegateType || open.record.agentId || callId
        const subagent = subagentFor(sessionId, target, parent)
        const delegate = makeBase('delegate', parent, subagent, {
          eventKey: `delegate|${sessionId}|${callId}`,
          at: start,
          start,
          end,
          durationSec,
          status,
          basis: open.record.delegateType ? 'delegate_tool_call' : 'delegate_call_id',
          source: source.provider,
          sessionId,
          dispatchId: open.dispatch?.dispatchId ?? null,
          runId: open.dispatch?.runId ?? null,
          taskId: open.dispatch?.taskId ?? null,
          callId,
          toolName: open.record.toolName ?? null,
          confidence
        })
        events.push(delegate)
        events.push(
          makeBase('return', subagent, parent, {
            eventKey: `return|${sessionId}|${callId}`,
            at: end,
            start: null,
            end,
            durationSec,
            status,
            basis: rec.isError ? 'delegate_return_error' : 'delegate_return',
            source: source.provider,
            sessionId,
            dispatchId: open.dispatch?.dispatchId ?? null,
            runId: open.dispatch?.runId ?? null,
            taskId: open.dispatch?.taskId ?? null,
            callId,
            delegateEventId: delegate.eventId,
            confidence
          })
        )
        return
      }
      const toolName = open.record.toolName ?? null
      const family = classifyToolFamily(toolName)
      events.push(
        makeBase('tool', parent, parent, {
          eventKey: `tool|${sessionId}|${callId}`,
          at: end,
          start,
          end,
          durationSec,
          status,
          basis: 'call_id_roundtrip',
          source: source.provider,
          sessionId,
          dispatchId: open.dispatch?.dispatchId ?? null,
          runId: open.dispatch?.runId ?? null,
          taskId: open.dispatch?.taskId ?? null,
          callId,
          toolFamily: family,
          toolCategory: toolCategoryOf(toolName, family),
          toolName,
          standalone: status !== 'ok',
          confidence
        })
      )
      if (rec.isError && end !== null) {
        events.push(
          makeBase('error', parent, parent, {
            eventKey: `error|${sessionId}|${callId}`,
            at: end,
            start: null,
            end,
            status: 'error',
            basis: 'tool_result_error',
            source: source.provider,
            sessionId,
            dispatchId: open.dispatch?.dispatchId ?? null,
            runId: open.dispatch?.runId ?? null,
            taskId: open.dispatch?.taskId ?? null,
            callId,
            standalone: true,
            confidence: 'observed'
          })
        )
      }
    }

    for (const rec of records) {
      if (rec.kind === 'message') {
        emitMessage(rec)
        continue
      }
      if (rec.kind === 'tool_use') {
        const callId = rec.callId ?? ''
        if (!callId || pending.has(callId) || completedCalls.has(callId)) continue
        pending.set(callId, { record: rec, ...endpointForRecord(rec) })
        continue
      }
      if (rec.kind === 'tool_result') {
        const callId = rec.callId ?? ''
        if (!callId) continue
        if (completedCalls.has(callId)) continue
        const open = pending.get(callId)
        if (open) {
          pending.delete(callId)
          completedCalls.add(callId)
          emitToolResult(callId, rec, open)
        } else {
          if (seenOrphanReturns.has(callId)) continue
          seenOrphanReturns.add(callId)
          const ep = endpointForRecord(rec)
          const family = classifyToolFamily(null)
          events.push(
            makeBase('tool', ep.endpoint, ep.endpoint, {
              eventKey: `tool-orphan|${sessionId}|${callId}|${rec.t ?? ''}`,
              at: rec.t,
              start: null,
              end: rec.t,
              status: 'missing',
              basis: 'return_without_call',
              source: source.provider,
              sessionId,
              dispatchId: ep.dispatch?.dispatchId ?? null,
              runId: ep.dispatch?.runId ?? null,
              taskId: ep.dispatch?.taskId ?? null,
              callId,
              toolFamily: family,
              toolCategory: family,
              toolName: null,
              standalone: true,
              confidence: 'observed'
            })
          )
        }
        continue
      }
      if (rec.kind === 'error') {
        const dedupeKey = recordDedupeKey(source.provider, rec)
        if (seenRecordKeys.has(dedupeKey)) continue
        seenRecordKeys.add(dedupeKey)
        const ep = endpointForRecord(rec)
        events.push(
          makeBase('error', ep.endpoint, ep.endpoint, {
            eventKey: dedupeKey,
            at: rec.t,
            start: null,
            end: rec.t,
            status: 'error',
            basis: 'raw_error_record',
            source: source.provider,
            sessionId,
            dispatchId: ep.dispatch?.dispatchId ?? null,
            runId: ep.dispatch?.runId ?? null,
            taskId: ep.dispatch?.taskId ?? null,
            standalone: true,
            confidence: 'observed'
          })
        )
        continue
      }
      if (rec.kind === 'compaction') {
        const dedupeKey = recordDedupeKey(source.provider, rec)
        if (seenRecordKeys.has(dedupeKey)) continue
        seenRecordKeys.add(dedupeKey)
        const ep = endpointForRecord(rec)
        events.push(
          makeBase('compaction', ep.endpoint, ep.endpoint, {
            eventKey: dedupeKey,
            at: rec.t,
            start: null,
            end: rec.t,
            status: 'ok',
            basis: 'raw_compaction_record',
            source: source.provider,
            sessionId,
            dispatchId: ep.dispatch?.dispatchId ?? null,
            runId: ep.dispatch?.runId ?? null,
            taskId: ep.dispatch?.taskId ?? null,
            standalone: true,
            confidence: 'observed'
          })
        )
      }
    }

    const pendingEntries = [...pending.entries()].sort((a, b) => {
      const ta = a[1].record.t ?? Number.POSITIVE_INFINITY
      const tb = b[1].record.t ?? Number.POSITIVE_INFINITY
      return ta - tb || a[0].localeCompare(b[0])
    })
    for (const [callId, open] of pendingEntries) {
      const start = open.record.t
      const status: SnapshotSequenceEventStatus = open.dispatch && !isTerminal(open.dispatch.status) ? 'in_progress' : 'missing'
      if (isDelegateTool(open.record.toolName)) {
        const target = open.record.delegateType || open.record.agentId || callId
        const subagent = subagentFor(sessionId, target, open.endpoint)
        events.push(
          makeBase('delegate', open.endpoint, subagent, {
            eventKey: `delegate|${sessionId}|${callId}`,
            at: start,
            start,
            end: null,
            status,
            basis: open.record.delegateType ? 'delegate_tool_call' : 'delegate_call_id',
            source: source.provider,
            sessionId,
            dispatchId: open.dispatch?.dispatchId ?? null,
            runId: open.dispatch?.runId ?? null,
            taskId: open.dispatch?.taskId ?? null,
            callId,
            toolName: open.record.toolName ?? null,
            confidence: 'observed'
          })
        )
        continue
      }
      const toolName = open.record.toolName ?? null
      const family = classifyToolFamily(toolName)
      events.push(
        makeBase('tool', open.endpoint, open.endpoint, {
          eventKey: `tool-open|${sessionId}|${callId}`,
          at: null,
          start,
          end: null,
          status,
          basis: 'call_without_return',
          source: source.provider,
          sessionId,
          dispatchId: open.dispatch?.dispatchId ?? null,
          runId: open.dispatch?.runId ?? null,
          taskId: open.dispatch?.taskId ?? null,
          callId,
          toolFamily: family,
          toolCategory: toolCategoryOf(toolName, family),
          toolName,
          standalone: true,
          confidence: 'observed'
        })
      )
    }
  }

  // Parallel basis comes from explicit overlapping dispatch windows.
  const parallelWindows: SnapshotSequenceParallelWindow[] = []
  const dispatchWindows = opts.dispatches
    .map((d) => ({ d, start: d.startTs, end: dispatchEnd(d, opts.nowSec) }))
    .filter((w): w is { d: LocalDispatchRecord; start: number; end: number } =>
      w.start !== null && w.end !== null && w.end > w.start
    )
  for (let i = 0; i < dispatchWindows.length; i++) {
    for (let j = i + 1; j < dispatchWindows.length; j++) {
      const a = dispatchWindows[i]
      const b = dispatchWindows[j]
      if (a.d.dispatchId === b.d.dispatchId) continue
      const start = Math.max(a.start, b.start)
      const end = Math.min(a.end, b.end)
      if (end <= start) continue
      const aEndpoint = workerEndpoint(a.d)
      const bEndpoint = workerEndpoint(b.d)
      if (aEndpoint.participantId === bEndpoint.participantId) continue
      const dispatchIds = [a.d.dispatchId, b.d.dispatchId]
      const participantIds = [aEndpoint.participantId, bEndpoint.participantId]
      const sessionIds = [aEndpoint.sessionId, bEndpoint.sessionId].filter((s): s is string => Boolean(s))
      const runIds = [...new Set([a.d.runId, b.d.runId])]
      parallelWindows.push({
        parallelId: `par-${hashId(`${dispatchIds.join('|')}|${start}|${end}`)}`,
        start,
        end,
        durationSec: round3(end - start),
        participantIds,
        dispatchIds,
        basis: 'overlapping_dispatch_windows',
        detail: `派发窗口交叠：${a.d.dispatchId}（${formatSec(a.start)}–${formatSec(a.end)}）∩ ${b.d.dispatchId}（${formatSec(b.start)}–${formatSec(b.end)}）`,
        timelineAnchor: {
          start,
          end,
          participantIds,
          sessionIds,
          dispatchIds,
          runIds
        }
      })
      const eventA = dispatchEventById.get(a.d.dispatchId)
      if (eventA && !eventA.parallelWith.includes(bEndpoint.participantId)) {
        eventA.parallelWith.push(bEndpoint.participantId)
      }
      const eventB = dispatchEventById.get(b.d.dispatchId)
      if (eventB && !eventB.parallelWith.includes(aEndpoint.participantId)) {
        eventB.parallelWith.push(aEndpoint.participantId)
      }
    }
  }
  parallelWindows.sort((a, b) => a.start - b.start || a.parallelId.localeCompare(b.parallelId))

  const sortedEvents = events.slice().sort((a, b) => {
    const ta = a.at ?? a.start ?? a.end ?? Number.POSITIVE_INFINITY
    const tb = b.at ?? b.start ?? b.end ?? Number.POSITIVE_INFINITY
    if (ta !== tb) return ta - tb
    return a.eventId.localeCompare(b.eventId)
  })
  const toolGroups = groupSuccessfulToolEvents(sortedEvents)

  const kindRank: Record<SnapshotSequenceParticipantKind, number> = {
    human: 0,
    coordinator: 1,
    worker: 2,
    subagent: 3,
    unknown: 4
  }
  const sortedParticipants = [...participants.values()].sort((a, b) => {
    const kr = kindRank[a.kind] - kindRank[b.kind]
    if (kr !== 0) return kr
    return a.participantId.localeCompare(b.participantId)
  })

  return {
    participants: sortedParticipants,
    events: sortedEvents,
    toolGroups,
    parallelWindows,
    gaps,
    notes: ['回复间隔仅显示实测间隔，不直接计为 Agent 停工'],
    coverage: [...(opts.traceCoverage ?? [])]
  }
}

export function normalizeSequenceFilters(input: {
  participantId?: string | null
  sessionId?: string | null
  dispatchId?: string | null
  toolFamily?: string | null
  sequenceKinds?: unknown
  windowStart?: number | null
  windowEnd?: number | null
}): SnapshotSequenceFilters {
  const allowed: SnapshotSequenceEventKind[] = [
    'dispatch',
    'ask',
    'reply',
    'delegate',
    'return',
    'tool',
    'error',
    'compaction'
  ]
  const rawKinds = Array.isArray(input.sequenceKinds)
    ? input.sequenceKinds
    : typeof input.sequenceKinds === 'string'
      ? input.sequenceKinds.split(',')
      : []
  const kinds: SnapshotSequenceEventKind[] = []
  for (const item of rawKinds) {
    const k = String(item).trim() as SnapshotSequenceEventKind
    if (allowed.includes(k) && !kinds.includes(k)) kinds.push(k)
  }
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
  return {
    participantId: str(input.participantId),
    sessionId: str(input.sessionId),
    dispatchId: str(input.dispatchId),
    toolFamily: str(input.toolFamily),
    kinds,
    windowStart: num(input.windowStart),
    windowEnd: num(input.windowEnd)
  }
}

export function filterSequenceEvents(
  events: SnapshotSequenceEvent[],
  filters: SnapshotSequenceFilters
): SnapshotSequenceEvent[] {
  return events.filter((e) => {
    if (filters.kinds.length > 0 && !filters.kinds.includes(e.kind)) return false
    if (filters.participantId !== null) {
      const ids = new Set([e.from.participantId, e.to.participantId, ...e.parallelWith])
      if (!ids.has(filters.participantId)) return false
    }
    if (filters.sessionId !== null) {
      const sessions = new Set(
        [e.sessionId, e.from.sessionId, e.to.sessionId, ...e.timelineAnchor.sessionIds].filter(Boolean)
      )
      if (!sessions.has(filters.sessionId)) return false
    }
    if (filters.dispatchId !== null) {
      const dispatches = new Set(
        [e.dispatchId, e.from.dispatchId, e.to.dispatchId, ...e.timelineAnchor.dispatchIds].filter(Boolean)
      )
      if (!dispatches.has(filters.dispatchId)) return false
    }
    if (filters.toolFamily !== null) {
      if (e.kind !== 'tool') return false
      if (e.toolFamily !== filters.toolFamily && e.toolCategory !== filters.toolFamily) return false
    }
    const t = e.at ?? e.start ?? e.end
    if (filters.windowStart !== null || filters.windowEnd !== null) {
      if (t === null) return false
      if (filters.windowStart !== null && t < filters.windowStart) return false
      if (filters.windowEnd !== null && t >= filters.windowEnd) return false
    }
    return true
  })
}
