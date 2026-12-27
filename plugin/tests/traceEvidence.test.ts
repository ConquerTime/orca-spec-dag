import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { test } from 'orca/testing'
import { buildTraceIndex, extractEvidenceSnippet, sanitizeEvidenceText } from '../src/traceEvidence.ts'
import { parseProviderText, sumTokenEvents } from '../src/tokenTailer.ts'
import type { SnapshotResolvedScope } from '../src/protocol.ts'
import { makeDisp } from './snapshotFixture.ts'

function hashId(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 24)
}

test('model activity estimates stay flagged and never cross user idle or long gaps; tool usage links only from the same record', () => {
  const t0 = 1_700_000_000
  const iso = (sec: number) => new Date(sec * 1000).toISOString()
  const secret = 'sk-unit-test-secret-123456'
  const path = '/Users/tester/private/repo/.env'
  const lines = [
    { type: 'user', timestamp: iso(t0), message: { role: 'user', content: 'question' } },
    {
      type: 'assistant',
      requestId: 'req-1',
      timestamp: iso(t0 + 10),
      message: {
        id: 'm1',
        model: 'claude-m',
        role: 'assistant',
        usage: { input_tokens: 100, output_tokens: 5, cache_read_input_tokens: 0 },
        content: [{ type: 'tool_use', id: 'call_link', name: 'Read', input: { file_path: path, api_key: secret } }]
      }
    },
    {
      type: 'user',
      timestamp: iso(t0 + 20),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_link', content: `ok ${secret}` }] }
    },
    {
      type: 'assistant',
      requestId: 'req-2',
      timestamp: iso(t0 + 4000),
      message: {
        id: 'm2',
        model: 'claude-m',
        role: 'assistant',
        usage: { input_tokens: 200, output_tokens: 5, cache_read_input_tokens: 0 }
      }
    },
    { type: 'user', timestamp: iso(t0 + 7100), message: { role: 'user', content: 'another question' } },
    {
      type: 'assistant',
      requestId: 'req-3',
      timestamp: iso(t0 + 7110),
      message: {
        id: 'm3',
        model: 'claude-m',
        role: 'assistant',
        usage: { input_tokens: 300, output_tokens: 5, cache_read_input_tokens: 0 }
      }
    },
    {
      type: 'assistant',
      requestId: 'req-4',
      timestamp: iso(t0 + 7120),
      message: {
        id: 'm4',
        model: 'claude-m',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_no_usage', name: 'Grep', input: { pattern: 'x' } }]
      }
    }
  ]
  const content = lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
  const events = parseProviderText('claude', content)
  const dispatch = makeDisp({
    dispatchId: 'ctx_test',
    taskId: 'task_test',
    runId: 'run_test',
    startTs: t0,
    endTs: t0 + 9000,
    assigneeSessionId: 'sid-test'
  })
  const scope: SnapshotResolvedScope = {
    kind: 'dispatch',
    label: '派发 ctx_test',
    entityKind: 'bot',
    botName: null,
    projectKey: null,
    specKey: null,
    runId: 'run_test',
    taskId: 'task_test',
    dispatchId: 'ctx_test',
    runIds: ['run_test'],
    taskIds: ['task_test'],
    dispatchIds: ['ctx_test'],
    windowStart: null,
    windowEnd: null,
    range: 'all'
  }
  const built = buildTraceIndex({
    scope,
    dispatches: [dispatch],
    tokenResult: {
      byDispatch: new Map([
        [
          'ctx_test',
          {
            dispatchId: 'ctx_test',
            sessionId: 'sid-test',
            provider: 'claude',
            model: 'claude-m',
            provenance: 'exact_exclusive',
            usage: sumTokenEvents(events),
            events,
            detail: 'events',
            durationSec: 9000
          }
        ]
      ]),
      byCoordinatorSessionRun: new Map(),
      pending: [],
      coordinatorWindows: [],
      coordinatorPending: [],
      coordinatorWindowGaps: [],
      coveragePct: 100,
      cacheHits: 0,
      totalSessions: 1,
      collectedAt: iso(t0 + 9000)
    },
    traceSources: new Map([
      [
        'sid-test',
        {
          sessionId: 'sid-test',
          provider: 'claude',
          available: true,
          reason: null,
          version: 'src-v1',
          files: [{ version: 'file-v1', content }]
        }
      ]
    ]),
    windowStart: null,
    windowEnd: null,
    nowSec: t0 + 9000
  })

  const model = built.events.filter((e) => e.kind === 'model_activity')
  assert.ok(model.length > 0)
  assert.ok(model.every((e) => e.confidence === 'estimated' && e.basis.includes('adjacent')))
  assert.ok(model.some((e) => e.start === t0 && e.end === t0 + 10))
  assert.ok(model.some((e) => e.start === t0 + 7100 && e.end === t0 + 7110))
  // No estimate across tool idle/long gaps or across a user message boundary.
  assert.equal(model.some((e) => e.end === t0 + 4000), false)
  assert.equal(model.some((e) => e.start === t0 + 4000), false)

  const linked = built.events.find((e) => e.callId === 'call_link')
  assert.ok(linked)
  assert.equal(linked.usageTurnId, hashId('worker|ctx_test|sid-test|claude:m1:req-1'))
  const unpaired = built.events.find((e) => e.callId === 'call_no_usage')
  assert.ok(unpaired)
  assert.equal(unpaired.state, 'missing_return')
  assert.equal(unpaired.at, null)
  assert.equal(unpaired.usageTurnId, null)

  // Indexed metadata never contains the raw tool input/output secret or path.
  const serialized = JSON.stringify(built)
  assert.equal(serialized.includes(secret), false)
  assert.equal(serialized.includes(path), false)
  assert.equal(serialized.includes('file_path'), false)

  // Snippet extraction reads raw lines only on demand, redacts first and then clips.
  const full = extractEvidenceSnippet({
    files: [{ version: 'file-v1', content }],
    fileIndex: 0,
    fileVersion: 'file-v1',
    lineStart: 2,
    lineEnd: 3,
    maxChars: 2000
  })
  assert.equal(full.ok, true)
  if (full.ok) {
    assert.equal(full.snippet.redacted, true)
    assert.equal(JSON.stringify(full.snippet).includes(secret), false)
    assert.equal(JSON.stringify(full.snippet).includes(path), false)
    assert.ok(full.snippet.text.includes('[REDACTED]'))
    assert.ok(full.snippet.text.includes('[LOCAL_PATH]'))
  }
  const clipped = extractEvidenceSnippet({
    files: [{ version: 'file-v1', content }],
    fileIndex: 0,
    fileVersion: 'file-v1',
    lineStart: 2,
    lineEnd: 3,
    maxChars: 40
  })
  assert.equal(clipped.ok, true)
  if (clipped.ok) {
    assert.equal(clipped.snippet.truncated, true)
    assert.ok(clipped.snippet.chars <= 41)
  }
  assert.equal(sanitizeEvidenceText('Bearer abcdefghijklmnop', 40), '[REDACTED]')
})
