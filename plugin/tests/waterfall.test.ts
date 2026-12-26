import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import type {
  SnapshotResolvedScope,
  SnapshotTraceEvent,
  SnapshotTurnItem
} from '../src/protocol.ts'
import { buildWaterfallView, focusFromAgent, layoutWaterfallRows } from '../src/waterfall.ts'

function rootScope(): SnapshotResolvedScope {
  return {
    kind: 'dispatch',
    label: '派发 d1',
    entityKind: null,
    botName: null,
    projectKey: null,
    specKey: null,
    runId: 'r1',
    taskId: 't1',
    dispatchId: 'd1',
    runIds: ['r1'],
    taskIds: ['t1'],
    dispatchIds: ['d1'],
    windowStart: null,
    windowEnd: null,
    range: 'all'
  }
}

function traceEvent(partial: Partial<SnapshotTraceEvent> & Pick<SnapshotTraceEvent, 'eventId' | 'kind'>): SnapshotTraceEvent {
  return {
    evidenceRef: `ev-${partial.eventId}`,
    provider: 'claude',
    sessionId: 'sid-1',
    dispatchId: 'd1',
    turnId: null,
    callId: null,
    toolFamily: null,
    toolName: null,
    state: 'point',
    outcome: null,
    confidence: 'observed',
    basis: '',
    at: null,
    start: null,
    end: null,
    durationSec: null,
    usageTurnId: null,
    errorClass: null,
    compaction: null,
    missing: false,
    reason: null,
    sourceVersion: 'v1',
    agentId: null,
    parentAgentId: null,
    ...partial
  }
}

function turn(
  turnId: string,
  at: number,
  total: number,
  model = 'claude-m'
): SnapshotTurnItem {
  return {
    turnId,
    kind: 'worker',
    dispatchId: 'd1',
    taskId: 't1',
    runId: 'r1',
    provider: 'claude',
    model,
    at,
    input: total,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total,
    provenance: 'exact_exclusive',
    attribution: 'exact_exclusive',
    reason: null,
    missing: false
  }
}

test('waterfall keeps intervals honest, separates parallel tools, and unions overlapping test/tool time', () => {
  const events: SnapshotTraceEvent[] = [
    // Root model activity estimate: [100, 110]
    traceEvent({
      eventId: 'ev-model-1',
      kind: 'model_activity',
      state: 'interval',
      confidence: 'estimated',
      basis: 'adjacent_records_estimate',
      start: 100,
      end: 110,
      durationSec: 10
    }),
    // Test tool [110, 150]
    traceEvent({
      eventId: 'ev-test',
      kind: 'tool',
      callId: 'c-test',
      toolName: 'vitest',
      toolFamily: 'test',
      state: 'paired',
      outcome: 'ok',
      start: 110,
      end: 150,
      at: 150,
      durationSec: 40
    }),
    // Parallel grep [120, 140], overlaps test
    traceEvent({
      eventId: 'ev-grep',
      kind: 'tool',
      callId: 'c-grep',
      toolName: 'Grep',
      toolFamily: 'file',
      state: 'paired',
      outcome: 'ok',
      start: 120,
      end: 140,
      at: 140,
      durationSec: 20
    }),
    // Shell [130, 170], overlaps both
    traceEvent({
      eventId: 'ev-shell',
      kind: 'tool',
      callId: 'c-shell',
      toolName: 'Bash',
      toolFamily: 'shell',
      state: 'paired',
      outcome: 'ok',
      start: 130,
      end: 170,
      at: 170,
      durationSec: 40
    }),
    // Delegation wait [135, 165], must not count as root self activity
    traceEvent({
      eventId: 'ev-delegate',
      kind: 'tool',
      callId: 'c-delegate',
      toolName: 'Task',
      toolFamily: 'delegate',
      state: 'paired',
      outcome: 'ok',
      start: 135,
      end: 165,
      at: 165,
      durationSec: 30,
      agentId: null
    }),
    // Subagent direct tool [140, 160]
    traceEvent({
      eventId: 'ev-sub-tool',
      kind: 'tool',
      callId: 'c-sub',
      toolName: 'Read',
      toolFamily: 'file',
      state: 'paired',
      outcome: 'ok',
      start: 140,
      end: 160,
      at: 160,
      durationSec: 20,
      agentId: 'sub-1',
      parentAgentId: null
    }),
    // Single point error must not carry a duration
    traceEvent({
      eventId: 'ev-error',
      kind: 'error',
      at: 160,
      outcome: 'error',
      errorClass: 'tool_error',
      callId: 'c-test'
    }),
    // Single point compaction
    traceEvent({
      eventId: 'ev-compact',
      kind: 'compaction',
      at: 180,
      compaction: { trigger: 'auto', preTokens: 1000, postTokens: 200 }
    }),
    // Open call without return: start only, duration unknown
    traceEvent({
      eventId: 'ev-open',
      kind: 'tool',
      callId: 'c-open',
      toolName: 'Bash',
      toolFamily: 'shell',
      state: 'missing_return',
      start: 170,
      end: null,
      durationSec: null,
      missing: true,
      reason: 'missing_return'
    }),
    // Deliberate duplicate reference to the same event: must count once
    traceEvent({
      eventId: 'ev-shell',
      kind: 'tool',
      callId: 'c-shell',
      toolName: 'Bash',
      toolFamily: 'shell',
      state: 'paired',
      outcome: 'ok',
      start: 130,
      end: 170,
      at: 170,
      durationSec: 40
    })
  ]
  const turns: SnapshotTurnItem[] = [
    turn('turn-root', 110, 100),
    turn('turn-sub', 145, 50),
    // Duplicate turn reference in multiple nodes must count once
    turn('turn-sub', 145, 50)
  ]
  const built = buildWaterfallView({
    scope: rootScope(),
    dispatches: [
      { dispatchId: 'd1', taskId: 't1', runId: 'r1', startTs: 100, endTs: 300, status: 'completed', sessionId: 'sid-1', provider: 'claude', model: 'claude-m' }
    ],
    turns,
    traceEvents: events,
    traceSessions: [
      { sessionId: 'sid-1', dispatchId: 'd1', runId: 'r1', provider: 'claude', sourceVersion: 'v1', status: 'indexed', reason: null }
    ],
    traceUsage: [
      {
        usageId: 'usage-sub',
        sessionId: 'sid-1',
        dispatchId: 'd1',
        agentId: 'sub-1',
        parentAgentId: null,
        turnId: 'turn-sub',
        at: 145,
        model: 'claude-m',
        input: 50,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0
      }
    ],
    traceGaps: [],
    nowSec: 300
  })

  assert.equal(built.agents.length, 2)
  const root = built.agents.find((a) => a.kind === 'root')!
  const sub = built.agents.find((a) => a.kind === 'subagent')!
  assert.ok(root)
  assert.ok(sub)
  assert.equal(sub.parentAgentId, root.agentId)

  const rows = built.rows
  const rowById = (eventId: string) => rows.find((r) => r.eventId === eventId)!
  // Duplicate eventId is indexed once.
  assert.equal(rows.filter((r) => r.eventId === 'ev-shell').length, 1)
  assert.equal(rows.filter((r) => r.eventId === 'ev-delegate').length, 1)

  // Point rows never fabricate duration or start/end.
  const err = rowById('ev-error')
  assert.equal(err.state, 'point')
  assert.equal(err.at, 160)
  assert.equal(err.start, null)
  assert.equal(err.end, null)
  assert.equal(err.durationSec, null)
  const comp = rowById('ev-compact')
  assert.equal(comp.state, 'point')
  assert.equal(comp.at, 180)
  assert.equal(comp.durationSec, null)
  // Open call keeps known start only.
  const open = rowById('ev-open')
  assert.equal(open.state, 'open')
  assert.equal(open.start, 170)
  assert.equal(open.end, null)
  assert.equal(open.durationSec, null)
  // Interval rows derive width from timestamps.
  const testRow = rowById('ev-test')
  assert.equal(testRow.kind, 'test')
  assert.equal(testRow.state, 'interval')
  assert.equal(testRow.start, 110)
  assert.equal(testRow.end, 150)
  assert.equal(testRow.durationSec, 40)
  assert.equal(testRow.dispatchId, 'd1')
  assert.equal(testRow.agentId, root.agentId)

  // Parallel tool/test intervals are on separate lanes; sequential ones may share.
  assert.notEqual(testRow.lane, rowById('ev-grep').lane)
  assert.notEqual(rowById('ev-grep').lane, rowById('ev-shell').lane)
  assert.notEqual(testRow.lane, rowById('ev-shell').lane)

  // Focus root: self vs delegation wait vs subtree aggregate, all de-duplicated.
  const focusRoot = focusFromAgent(root)
  assert.equal(focusRoot.selfTokens.total, 100)
  assert.equal(focusRoot.selfTokens.turns, 1)
  assert.equal(focusRoot.subtreeTokens.total, 150)
  assert.equal(focusRoot.subtreeTokens.turns, 2)
  // Root self activity is union([100,110] model, [110,150] test, [120,140] grep, [130,170] shell) = 70s.
  // Overlapping test+tool intervals are not double-counted; delegation wait is excluded.
  assert.equal(focusRoot.selfActiveSec, 70)
  assert.equal(focusRoot.delegationWaitSec, 30)
  // Subtree cumulative agent active = root 70 + sub [140,160] 20.
  assert.equal(focusRoot.subtreeActiveSec, 90)
  assert.equal(focusRoot.subtreeAgentCount, 2)

  // Focus subagent: self == subtree, no delegation wait.
  const focusSub = focusFromAgent(sub)
  assert.equal(focusSub.selfTokens.total, 50)
  assert.equal(focusSub.subtreeTokens.total, 50)
  assert.equal(focusSub.selfActiveSec, 20)
  assert.equal(focusSub.delegationWaitSec, 0)

  // Scope summary active union: model [100,110], test+shell+grep union [110,170], sub tool inside => [100,170] = 70s.
  assert.equal(built.summary.activeSec, 70)
  assert.equal(built.summary.tokens.total, 150)
  assert.equal(built.summary.tokens.turns, 2)
  assert.equal(built.summary.delegationWaitSec, 30)
  assert.equal(built.summary.estimatedCount, 1)

  // Zoom only changes pixel geometry; usage and summary stay identical.
  const before = JSON.stringify({ summary: built.summary, agents: built.agents })
  const zoom1 = layoutWaterfallRows(rows, { startSec: 100, endSec: 300, trackW: 400, zoom: 1 })
  const zoom4 = layoutWaterfallRows(rows, { startSec: 100, endSec: 300, trackW: 400, zoom: 4 })
  assert.equal(JSON.stringify({ summary: built.summary, agents: built.agents }), before)
  const z1 = zoom1.find((l) => l.rowId === testRow.rowId)!
  const z4 = zoom4.find((l) => l.rowId === testRow.rowId)!
  assert.equal(z1.widthPx, 80)
  assert.equal(z4.widthPx, 320)
  const point1 = zoom1.find((l) => l.rowId === err.rowId)!
  const point4 = zoom4.find((l) => l.rowId === err.rowId)!
  assert.equal(point1.widthPx, null)
  assert.equal(point4.widthPx, null)
  assert.equal(point1.leftPx, 120)
  assert.equal(point4.leftPx, 480)
  assert.equal(point1.durationSec, null)
  assert.equal(point4.durationSec, null)
  assert.equal(z1.durationSec, 40)
  assert.equal(z4.durationSec, 40)
})
