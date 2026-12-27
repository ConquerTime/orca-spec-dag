import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import type { SnapshotResolvedScope } from '../src/protocol.ts'
import type { LocalTaskRecord } from '../src/localOrchestration.ts'
import { makeDisp, makeTask } from './snapshotFixture.ts'
import { buildCommunicationSequence } from '../src/communicationSequence.ts'

const at = (h: number, m: number, s = 0) => Date.UTC(2026, 11, 25, h, m, s) / 1000
const iso = (sec: number) => new Date(sec * 1000).toISOString()

function claudeSource(sessionId: string, lines: unknown[]) {
  const content = lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
  return {
    sessionId,
    provider: 'claude',
    available: true,
    reason: null,
    version: 'v1',
    files: [{ version: 'f1', content }]
  }
}

function codexSource(sessionId: string, lines: unknown[]) {
  const content = lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
  return {
    sessionId,
    provider: 'codex',
    available: true,
    reason: null,
    version: 'v1',
    files: [{ version: 'f1', content }]
  }
}

function baseScope(dispatchIds: string[], runIds: string[] = ['run_r1']): SnapshotResolvedScope {
  return {
    kind: 'run',
    label: 'Run run_r1',
    entityKind: 'bot',
    botName: null,
    projectKey: null,
    specKey: null,
    runId: runIds[0],
    taskId: null,
    dispatchId: null,
    runIds,
    taskIds: dispatchIds.map((id) => `task_${id}`),
    dispatchIds,
    windowStart: null,
    windowEnd: null,
    range: 'all'
  }
}

function baseTasks(): LocalTaskRecord[] {
  return [
    makeTask({ id: 'task_ctx_a', runId: 'run_r1', title: 'A 后端', status: 'completed' }),
    makeTask({ id: 'task_ctx_b', runId: 'run_r1', title: 'B 前端', status: 'completed' })
  ]
}

test('sequence keeps distinct messages apart, merges same native message ID, and shows unknown peers', () => {
  const t = (h: number, m: number, s = 0) => at(h, m, s)
  const dispatches = [
    makeDisp({
      dispatchId: 'ctx_a',
      taskId: 'task_ctx_a',
      runId: 'run_r1',
      startTs: t(9, 15),
      endTs: t(9, 45),
      assigneeSessionId: 'sid-a',
      creatorSessionId: 'sess-coord'
    }),
    makeDisp({
      dispatchId: 'ctx_b',
      taskId: 'task_ctx_b',
      runId: 'run_r1',
      startTs: t(9, 15),
      endTs: t(9, 35),
      assigneeSessionId: 'sid-b',
      creatorSessionId: null
    })
  ]
  const sources = new Map([
    [
      'sid-a',
      claudeSource('sid-a', [
        {
          type: 'user',
          uuid: 'u-ask-1',
          timestamp: iso(t(9, 15, 30)),
          message: { role: 'user', content: '请修复构建' }
        },
        {
          type: 'assistant',
          uuid: 'a-reply-1',
          parentUuid: 'u-ask-1',
          requestId: 'req-1',
          timestamp: iso(t(9, 16, 0)),
          message: {
            id: 'm-1',
            role: 'assistant',
            model: 'claude-m',
            usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0 },
            content: [{ type: 'text', text: '已修复' }]
          }
        },
        {
          type: 'user',
          uuid: 'u-ask-2',
          timestamp: iso(t(9, 16, 1)),
          message: { role: 'user', content: '再检查一下' }
        },
        {
          // Same native message ID repeated (delivery echo) must merge into one event.
          type: 'user',
          uuid: 'u-ask-2',
          timestamp: iso(t(9, 16, 1)),
          message: { role: 'user', content: '再检查一下' }
        },
        {
          // Assistant text with no explicit reply link: peer cannot be confirmed from time proximity.
          type: 'assistant',
          uuid: 'a-reply-2',
          requestId: 'req-2',
          timestamp: iso(t(9, 16, 2)),
          message: {
            id: 'm-2',
            role: 'assistant',
            model: 'claude-m',
            usage: { input_tokens: 12, output_tokens: 2, cache_read_input_tokens: 0 },
            content: [{ type: 'text', text: '补充说明' }]
          }
        }
      ])
    ],
    [
      'sid-b',
      codexSource('sid-b', [
        {
          timestamp: iso(t(9, 15, 20)),
          type: 'event_msg',
          payload: { type: 'user_message', message: '请实现前端' }
        }
      ])
    ]
  ])

  const built = buildCommunicationSequence({
    scope: baseScope(['ctx_a', 'ctx_b']),
    dispatches,
    tasks: baseTasks(),
    runs: [{ id: 'run_r1', coordinatorSessionId: 'sess-coord' }],
    traceSources: sources,
    windowStart: null,
    windowEnd: null,
    nowSec: t(9, 50)
  })

  // Dispatch participants come from orchestration records; missing creator stays unknown.
  const dispA = built.events.find((e) => e.kind === 'dispatch' && e.dispatchId === 'ctx_a')
  assert.ok(dispA)
  assert.equal(dispA.from.kind, 'coordinator')
  assert.equal(dispA.from.confirmed, true)
  assert.equal(dispA.from.sessionId, 'sess-coord')
  assert.equal(dispA.to.kind, 'worker')
  assert.equal(dispA.to.dispatchId, 'ctx_a')
  assert.equal(dispA.retry, false)
  assert.equal(dispA.timelineAnchor.start, t(9, 15))
  assert.equal(dispA.timelineAnchor.end, t(9, 45))

  const dispB = built.events.find((e) => e.kind === 'dispatch' && e.dispatchId === 'ctx_b')
  assert.ok(dispB)
  assert.equal(dispB.from.kind, 'unknown')
  assert.equal(dispB.from.confirmed, false)
  assert.equal(dispB.from.label, '未知')

  // Two distinct asks one second apart both stay; the repeated native ID merges.
  const asks = built.events.filter((e) => e.kind === 'ask' && e.messageId === 'u-ask-2')
  assert.equal(asks.length, 1)
  const ask1 = built.events.find((e) => e.kind === 'ask' && e.messageId === 'u-ask-1')
  assert.ok(ask1)
  assert.equal(ask1.from.sessionId, 'sess-coord')
  assert.equal(ask1.to.kind, 'worker')
  assert.equal(ask1.to.dispatchId, 'ctx_a')
  assert.equal(ask1.at, t(9, 15, 30))
  assert.notEqual(ask1.eventId, asks[0].eventId)

  // Linked reply points back to the explicit ask and exposes the measured interval only.
  const linked = built.events.find((e) => e.kind === 'reply' && e.messageId === 'a-reply-1')
  assert.ok(linked)
  assert.equal(linked.replyToEventId, ask1.eventId)
  assert.equal(linked.from.kind, 'worker')
  assert.equal(linked.to.kind, 'coordinator')
  assert.equal(linked.to.sessionId, 'sess-coord')
  assert.equal(linked.replyDelaySec, 30)
  assert.equal(linked.gapKind, 'reply_interval_only')
  assert.equal(linked.idleSec, null)

  // Unlinked reply still lists an unknown peer instead of guessing from timestamps.
  const unlinked = built.events.find((e) => e.kind === 'reply' && e.messageId === 'a-reply-2')
  assert.ok(unlinked)
  assert.equal(unlinked.replyToEventId, null)
  assert.equal(unlinked.from.kind, 'worker')
  assert.equal(unlinked.to.kind, 'unknown')
  assert.equal(unlinked.to.confirmed, false)
  assert.equal(unlinked.replyDelaySec, null)
  assert.equal(unlinked.gapKind, null)

  // Ask in a worker session with no confirmed creator is attributed to unknown source.
  const askB = built.events.find((e) => e.kind === 'ask' && e.to.dispatchId === 'ctx_b')
  assert.ok(askB)
  assert.equal(askB.from.kind, 'unknown')
  assert.equal(askB.from.confirmed, false)

  // No idle event is fabricated from a reply gap.
  assert.equal(built.events.some((e) => e.kind === 'idle' as never), false)
  assert.ok(built.notes.some((n) => n.includes('回复间隔')))

  // Participant roster distinguishes human / coordinator / worker / subagent / unknown kinds.
  assert.ok(built.participants.some((p) => p.kind === 'coordinator' && p.sessionId === 'sess-coord'))
  assert.ok(built.participants.some((p) => p.kind === 'worker' && p.dispatchId === 'ctx_a'))
  assert.ok(built.participants.some((p) => p.kind === 'unknown'))
})
test('sequence groups consecutive successful tools by category, splits failures and in-progress, and never infers retry from a failed test', () => {
  const t = (h: number, m: number, s = 0) => at(h, m, s)
  const dispatches = [
    makeDisp({
      dispatchId: 'ctx_a',
      taskId: 'task_ctx_a',
      runId: 'run_r1',
      startTs: t(9, 15),
      endTs: t(9, 45),
      assigneeSessionId: 'sid-a',
      creatorSessionId: 'sess-coord'
    }),
    makeDisp({
      dispatchId: 'ctx_b',
      taskId: 'task_ctx_b',
      runId: 'run_r1',
      startTs: t(9, 15),
      endTs: t(9, 35),
      assigneeSessionId: 'sid-b',
      creatorSessionId: 'sess-coord'
    }),
    makeDisp({
      dispatchId: 'ctx_c',
      taskId: 'task_ctx_c',
      runId: 'run_r1',
      startTs: t(9, 46),
      endTs: t(9, 55),
      status: 'running',
      assigneeSessionId: 'sid-c',
      creatorSessionId: 'sess-coord'
    })
  ]
  const tasks = [
    ...baseTasks(),
    makeTask({ id: 'task_ctx_c', runId: 'run_r1', title: 'C 审查', status: 'in_progress' })
  ]
  const shellUse = (callId: string, name = 'Bash', extra: Record<string, unknown> = {}) => ({
    type: 'assistant',
    requestId: `req-${callId}`,
    timestamp: iso(t(9, 20, 0) + (extra.offsetSec as number ?? 0)),
    message: {
      id: `m-${callId}`,
      role: 'assistant',
      model: 'claude-m',
      content: [{ type: 'tool_use', id: callId, name, input: {} }]
    }
  })
  const toolResult = (callId: string, atSec: number, isError = false) => ({
    type: 'user',
    timestamp: iso(atSec),
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: callId, is_error: isError, content: 'out' }]
    }
  })
  const sources = new Map([
    [
      'sid-a',
      claudeSource('sid-a', [
        // Three consecutive successful shell calls grouped together.
        shellUse('sh-1', 'Bash', { offsetSec: 0 }),
        toolResult('sh-1', t(9, 20, 2)),
        shellUse('sh-2', 'Bash', { offsetSec: 5 }),
        toolResult('sh-2', t(9, 20, 8)),
        shellUse('sh-3', 'Bash', { offsetSec: 10 }),
        toolResult('sh-3', t(9, 20, 12)),
        // A failing test run followed closely by another shell command: the second command is NOT a retry.
        shellUse('sh-test-fail', 'Bash', { offsetSec: 20 }),
        toolResult('sh-test-fail', t(9, 20, 25), true),
        shellUse('sh-status', 'Bash', { offsetSec: 26 }),
        toolResult('sh-status', t(9, 20, 30)),
        // Delegate tool call and its return create a subagent round trip.
        {
          type: 'assistant',
          requestId: 'req-delegate',
          timestamp: iso(t(9, 21, 0)),
          message: {
            id: 'm-delegate',
            role: 'assistant',
            model: 'claude-m',
            content: [
              {
                type: 'tool_use',
                id: 'task-1',
                name: 'Task',
                input: { subagent_type: 'Explore', prompt: 'search' }
              }
            ]
          }
        },
        toolResult('task-1', t(9, 21, 30)),
        // Another tool with no return at session end (dispatch completed): missing.
        shellUse('sh-missing', 'Read', { offsetSec: 90 })
      ])
    ],
    [
      'sid-b',
      codexSource('sid-b', [
        {
          timestamp: iso(t(9, 16, 0)),
          type: 'response_item',
          payload: { type: 'function_call', name: 'shell', call_id: 'cx-1', arguments: '{}' }
        },
        {
          timestamp: iso(t(9, 16, 1)),
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: 'cx-1', output: 'ok' }
        }
      ])
    ],
    [
      'sid-c',
      codexSource('sid-c', [
        // Ongoing dispatch: unreturned call is in_progress, not missing.
        {
          timestamp: iso(t(9, 50, 0)),
          type: 'response_item',
          payload: { type: 'function_call', name: 'shell', call_id: 'cx-open', arguments: '{}' }
        }
      ])
    ]
  ])

  const built = buildCommunicationSequence({
    scope: baseScope(['ctx_a', 'ctx_b', 'ctx_c']),
    dispatches,
    tasks,
    runs: [{ id: 'run_r1', coordinatorSessionId: 'sess-coord' }],
    traceSources: sources,
    windowStart: null,
    windowEnd: null,
    nowSec: t(9, 55)
  })

  const tools = built.events.filter((e) => e.kind === 'tool')
  const okShells = tools.filter((e) => e.toolName === 'Bash' && e.status === 'ok')
  assert.equal(okShells.length, 4)

  // Default-hidden tool detail model: consecutive successful shell calls share a collapsed group.
  const shellGroup = built.toolGroups.find((g) => g.toolCategory === 'shell' && g.count >= 3)
  assert.ok(shellGroup)
  assert.equal(shellGroup.defaultCollapsed, true)
  assert.equal(shellGroup.participantId, 'worker:ctx_a')
  assert.deepEqual(shellGroup.eventIds, okShells.filter((e) => ['sh-1', 'sh-2', 'sh-3'].includes(e.callId!)).map((e) => e.eventId))

  // Failure and in-progress/missing records stay out of groups and are standalone.
  const failed = tools.find((e) => e.callId === 'sh-test-fail')
  assert.ok(failed)
  assert.equal(failed.status, 'error')
  assert.equal(failed.standalone, true)
  assert.equal(built.toolGroups.some((g) => g.eventIds.includes(failed.eventId)), false)

  const afterFail = tools.find((e) => e.callId === 'sh-status')
  assert.ok(afterFail)
  assert.equal(afterFail.status, 'ok')
  assert.equal(afterFail.retry, false)
  assert.equal(afterFail.retryOf, null)
  assert.equal(afterFail.retryBasis, null)
  assert.equal(tools.some((e) => e.retry), false)

  const missing = tools.find((e) => e.callId === 'sh-missing')
  assert.ok(missing)
  assert.equal(missing.standalone, true)
  assert.equal(missing.status, 'missing')

  const ongoing = tools.find((e) => e.callId === 'cx-open')
  assert.ok(ongoing)
  assert.equal(ongoing.standalone, true)
  assert.equal(ongoing.status, 'in_progress')

  // Delegate/return pair between worker and subagent; the subagent is its own participant lane.
  const delegate = built.events.find((e) => e.kind === 'delegate' && e.callId === 'task-1')
  assert.ok(delegate)
  assert.equal(delegate.from.kind, 'worker')
  assert.equal(delegate.from.dispatchId, 'ctx_a')
  assert.equal(delegate.to.kind, 'subagent')
  assert.equal(delegate.to.confirmed, true)
  assert.equal(delegate.status, 'ok')
  const ret = built.events.find((e) => e.kind === 'return' && e.delegateEventId === delegate.eventId)
  assert.ok(ret)
  assert.equal(ret.from.kind, 'subagent')
  assert.equal(ret.to.kind, 'worker')
  assert.equal(ret.status, 'ok')
  assert.ok(built.participants.some((p) => p.kind === 'subagent'))
  // Delegate tool call is represented as delegate/return, not duplicated as generic tool.
  assert.equal(tools.some((e) => e.callId === 'task-1'), false)

  // Parallel basis is inspectable: overlapping dispatch windows produce a window with explicit basis.
  const parallel = built.parallelWindows.find((w) => w.basis === 'overlapping_dispatch_windows')
  assert.ok(parallel)
  assert.equal(parallel.start, t(9, 15))
  assert.equal(parallel.end, t(9, 35))
  assert.equal(parallel.durationSec, 20 * 60)
  assert.deepEqual(parallel.participantIds.slice().sort(), ['worker:ctx_a', 'worker:ctx_b'])
  assert.deepEqual(parallel.dispatchIds.slice().sort(), ['ctx_a', 'ctx_b'])
  assert.ok(parallel.detail.includes('ctx_a'))
  const dispA = built.events.find((e) => e.kind === 'dispatch' && e.dispatchId === 'ctx_a')
  assert.ok(dispA)
  assert.ok(dispA.parallelWith.includes('worker:ctx_b'))
  // Non-overlapping dispatch keeps no parallel claim.
  const dispC = built.events.find((e) => e.kind === 'dispatch' && e.dispatchId === 'ctx_c')
  assert.ok(dispC)
  assert.equal(dispC.parallelWith.includes('worker:ctx_a'), false)
})

test('explicit retry_of_dispatch_id marks retry with its basis; follow_up alone stays a non-retry fact', () => {
  const t = (h: number, m: number, s = 0) => at(h, m, s)
  const dispatches = [
    makeDisp({
      dispatchId: 'ctx_first',
      taskId: 'task_ctx_first',
      runId: 'run_r1',
      startTs: t(9, 15),
      endTs: t(9, 45),
      assigneeSessionId: 'sid-first',
      creatorSessionId: 'sess-coord'
    }),
    makeDisp({
      dispatchId: 'ctx_retry',
      taskId: 'task_ctx_first',
      runId: 'run_r1',
      startTs: t(9, 45),
      endTs: t(9, 50),
      assigneeSessionId: 'sid-retry',
      creatorSessionId: 'sess-coord',
      retryOfDispatchId: 'ctx_first'
    }),
    makeDisp({
      dispatchId: 'ctx_follow',
      taskId: 'task_ctx_first',
      runId: 'run_r1',
      startTs: t(9, 50),
      endTs: t(9, 55),
      assigneeSessionId: 'sid-follow',
      creatorSessionId: 'sess-coord',
      followUpOfDispatchId: 'ctx_retry'
    })
  ]
  const built = buildCommunicationSequence({
    scope: baseScope(['ctx_first', 'ctx_retry', 'ctx_follow']),
    dispatches,
    tasks: [makeTask({ id: 'task_ctx_first', runId: 'run_r1', title: 'A 后端', status: 'completed' })],
    runs: [{ id: 'run_r1', coordinatorSessionId: 'sess-coord' }],
    traceSources: new Map(),
    windowStart: null,
    windowEnd: null,
    nowSec: t(10, 0)
  })
  const retry = built.events.find((e) => e.kind === 'dispatch' && e.dispatchId === 'ctx_retry')
  assert.ok(retry)
  assert.equal(retry.retry, true)
  assert.equal(retry.retryOf, 'ctx_first')
  assert.equal(retry.retryBasis, 'retry_of_dispatch_id')
  const follow = built.events.find((e) => e.kind === 'dispatch' && e.dispatchId === 'ctx_follow')
  assert.ok(follow)
  assert.equal(follow.retry, false)
  assert.equal(follow.retryOf, null)
  assert.equal(follow.followUpOf, 'ctx_retry')
  const first = built.events.find((e) => e.kind === 'dispatch' && e.dispatchId === 'ctx_first')
  assert.ok(first)
  assert.equal(first.retry, false)
})
