import { strict as assert } from 'node:assert'
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'orca/testing'
import type {
  SnapshotCreateInput,
  SnapshotQueryInput,
  SnapshotQueryResponse,
  SnapshotSequenceData,
  SnapshotSummaryData,
  SnapshotTasksData,
  SnapshotTraceData,
  SnapshotTurnsData,
  SnapshotWaterfallData
} from '../src/protocol.ts'
import {
  SECRET,
  LOCAL_PATH,
  evidenceFixture,
  getSqlite,
  mountEvidenceWorker,
  simulatedHostTrust,
  type EvidenceFixture
} from './evidenceHarness.ts'

const AGY_BODY = 'AGY_TOOL_OUTPUT_MUST_NOT_BE_INDEXED'
const OMP_BODY = 'OMP_TOOL_OUTPUT_MUST_NOT_BE_INDEXED'

function agyLogPath(env: EvidenceFixture): string {
  const dir = join(env.agyRoot, 'brain', 'agy-native-1', '.system_generated', 'logs')
  mkdirSync(dir, { recursive: true })
  return join(dir, 'transcript.jsonl')
}

function ompLogPath(env: EvidenceFixture): string {
  const dir = join(env.ompBase, 's1')
  mkdirSync(dir, { recursive: true })
  return join(dir, 'session_omp-native-1.jsonl')
}

function agyDeepLines(env: EvidenceFixture): unknown[] {
  return [
    // Declared log version header (non-usage metadata line).
    { type: 'meta', schema_version: 2, created_at: env.iso(env.at(9, 15, 0)) },
    // Existing basic usage record (420 tokens) must stay available.
    { created_at: env.iso(env.at(9, 20, 0)), model: 'agy-1', step_index: 1, input_tokens: 400, output_tokens: 20, cache_read_tokens: 0 },
    // Paired tool round trip [09:16:00, 09:16:20].
    {
      type: 'tool_call',
      created_at: env.iso(env.at(9, 16, 0)),
      step_index: 2,
      tool_call_id: 'agy_call_run',
      tool_name: 'run_command',
      arguments: { command: 'ls', api_key: SECRET, path: LOCAL_PATH }
    },
    {
      type: 'tool_result',
      created_at: env.iso(env.at(9, 16, 20)),
      step_index: 3,
      tool_call_id: 'agy_call_run',
      status: 'success',
      output: `${AGY_BODY} ${LOCAL_PATH}`
    },
    // Failing tool round trip [09:16:30, 09:16:35].
    {
      type: 'tool_call',
      created_at: env.iso(env.at(9, 16, 30)),
      step_index: 4,
      tool_call_id: 'agy_call_read',
      tool_name: 'read_file'
    },
    {
      type: 'tool_result',
      created_at: env.iso(env.at(9, 16, 35)),
      step_index: 5,
      tool_call_id: 'agy_call_read',
      status: 'error',
      error_code: 'EACCES'
    },
    // Delegation to a sub-agent [09:17:00, 09:17:30] plus sub-agent tool [09:17:05, 09:17:10].
    {
      type: 'tool_call',
      created_at: env.iso(env.at(9, 17, 0)),
      step_index: 6,
      tool_call_id: 'agy_call_task',
      tool_name: 'spawn_agent',
      delegate_type: 'agy-sub-1'
    },
    {
      type: 'tool_call',
      created_at: env.iso(env.at(9, 17, 5)),
      step_index: 7,
      agent_id: 'agy-sub-1',
      tool_call_id: 'agy_sub_read',
      tool_name: 'grep'
    },
    {
      type: 'tool_result',
      created_at: env.iso(env.at(9, 17, 10)),
      step_index: 8,
      agent_id: 'agy-sub-1',
      tool_call_id: 'agy_sub_read',
      status: 'success'
    },
    {
      type: 'tool_result',
      created_at: env.iso(env.at(9, 17, 30)),
      step_index: 9,
      tool_call_id: 'agy_call_task',
      status: 'success'
    },
    // Compaction point and explicit error point.
    {
      type: 'context_compaction',
      created_at: env.iso(env.at(9, 25, 0)),
      step_index: 10,
      pre_tokens: 40000,
      post_tokens: 9000,
      trigger: 'auto'
    },
    {
      type: 'error',
      created_at: env.iso(env.at(9, 26, 0)),
      step_index: 11,
      code: 'rate_limit',
      message: `secret ${SECRET}`
    },
    // Tool round trip without timestamps: boundaries are unknown, event must not be dropped or given a fake duration.
    { type: 'tool_call', step_index: 12, tool_call_id: 'agy_call_untimed', tool_name: 'grep' },
    { type: 'tool_result', step_index: 13, tool_call_id: 'agy_call_untimed', status: 'success' }
  ]
}

function ompDeepLines(env: EvidenceFixture): unknown[] {
  return [
    { type: 'session', version: 3, timestamp: env.iso(env.at(9, 15, 0)) },
    // Existing basic usage record (265 tokens) must stay available.
    {
      timestamp: env.iso(env.at(9, 20, 0)),
      message: { id: 'omp-1', model: 'omp-m', usage: { input: 250, output: 15, cacheRead: 0, cacheWrite: 0 } }
    },
    // Assistant message carrying usage and a tool call [09:16:05, 09:16:25].
    {
      timestamp: env.iso(env.at(9, 16, 5)),
      message: {
        id: 'omp-m2',
        role: 'assistant',
        model: 'omp-m',
        usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
        content: [
          {
            type: 'toolCall',
            toolCallId: 'omp_call_run',
            toolName: 'bash',
            args: { command: 'pwd', token: SECRET, path: LOCAL_PATH }
          }
        ]
      }
    },
    {
      timestamp: env.iso(env.at(9, 16, 25)),
      message: {
        id: 'omp-m3',
        role: 'toolResult',
        toolCallId: 'omp_call_run',
        content: [{ type: 'tool_result', tool_use_id: 'omp_call_run', content: `${OMP_BODY} ${LOCAL_PATH}` }]
      }
    },
    // Failing tool round trip [09:16:30, 09:16:40].
    {
      timestamp: env.iso(env.at(9, 16, 30)),
      message: {
        id: 'omp-m4',
        role: 'assistant',
        model: 'omp-m',
        content: [{ type: 'toolCall', toolCallId: 'omp_call_read', toolName: 'read', args: {} }]
      }
    },
    {
      timestamp: env.iso(env.at(9, 16, 40)),
      message: {
        id: 'omp-m5',
        role: 'toolResult',
        toolCallId: 'omp_call_read',
        isError: true,
        errorCode: 'ENOENT',
        content: [{ type: 'tool_result', tool_use_id: 'omp_call_read', is_error: true }]
      }
    },
    // Delegation [09:17:00, 09:17:30] and sub-agent tool [09:17:05, 09:17:10].
    {
      timestamp: env.iso(env.at(9, 17, 0)),
      message: {
        id: 'omp-m6',
        role: 'assistant',
        model: 'omp-m',
        content: [{ type: 'toolCall', toolCallId: 'omp_call_task', toolName: 'task', args: { agent_id: 'omp-sub-1' } }]
      }
    },
    {
      timestamp: env.iso(env.at(9, 17, 5)),
      agent_id: 'omp-sub-1',
      message: {
        id: 'omp-sub-1',
        role: 'assistant',
        model: 'omp-m',
        usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0 },
        content: [{ type: 'tool_use', id: 'omp_sub_read', name: 'grep', input: {} }]
      }
    },
    {
      timestamp: env.iso(env.at(9, 17, 10)),
      agent_id: 'omp-sub-1',
      message: {
        id: 'omp-sub-2',
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'omp_sub_read', content: 'ok' }]
      }
    },
    {
      timestamp: env.iso(env.at(9, 17, 30)),
      message: {
        id: 'omp-m7',
        role: 'toolResult',
        toolCallId: 'omp_call_task',
        content: [{ type: 'tool_result', tool_use_id: 'omp_call_task' }]
      }
    },
    // Compaction point and explicit error point.
    { type: 'compaction', timestamp: env.iso(env.at(9, 25, 0)), tokensBefore: 42000, tokensAfter: 8000, trigger: 'manual' },
    { type: 'error', timestamp: env.iso(env.at(9, 26, 0)), code: 'rate_limit', message: `secret ${SECRET}` },
    // Call without return (open) and return without call (orphan point).
    {
      timestamp: env.iso(env.at(9, 18, 0)),
      message: {
        id: 'omp-m8',
        role: 'assistant',
        model: 'omp-m',
        content: [{ type: 'tool_use', id: 'omp_call_open', name: 'bash', input: {} }]
      }
    },
    {
      timestamp: env.iso(env.at(9, 18, 10)),
      message: {
        id: 'omp-m9',
        role: 'toolResult',
        toolCallId: 'omp_call_orphan',
        content: [{ type: 'tool_result', tool_use_id: 'omp_call_orphan', content: 'orphan' }]
      }
    }
  ]
}

function writeDeepSamples(env: EvidenceFixture, duplicate = false): { agyFile: string; ompFile: string } {
  const agyFile = agyLogPath(env)
  const ompFile = ompLogPath(env)
  const emit = (lines: unknown[]) => {
    const rows = duplicate ? lines.flatMap((line) => [line, line]) : lines
    return rows.map((line) => JSON.stringify(line)).join('\n') + '\n'
  }
  writeFileSync(agyFile, emit(agyDeepLines(env)), 'utf8')
  writeFileSync(ompFile, emit(ompDeepLines(env)), 'utf8')
  return { agyFile, ompFile }
}

// Expected four-provider worker total with the deep samples:
// Claude 4800 + Codex 1070 + Antigravity 420 + OMP (265 + 110 + 25) = 6690.
const EXPECTED_WORKER_TOTAL = 4800 + 1070 + 420 + 400

test('Antigravity and OMP sanitized samples expose tool, compaction and delegation trace events with per-provider coverage', async () => {
  const env = evidenceFixture()
  if (!env) return
  writeDeepSamples(env)
  const trust = simulatedHostTrust()
  const mounted = await mountEvidenceWorker(env, { evidenceTrust: trust.port })
  try {
    const created = await mounted.worker.request('snapshot.create', {
      kind: 'run',
      runId: 'run_r1',
      timezone: 'Asia/Shanghai'
    } satisfies SnapshotCreateInput)
    const snapshotId = created.meta.snapshotId
    const revision = created.meta.versions.revision

    const trace = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'trace'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotTraceData>
    assert.equal(trace.data.access, 'verified')
    const events = trace.data.events
    const byCall = (provider: string, callId: string) =>
      events.find((e) => e.provider === provider && e.callId === callId)!

    // Antigravity: paired tool [09:16:00, 09:16:20], error tool, delegation, sub-agent tool, compaction, error.
    const agyTool = byCall('antigravity', 'agy_call_run')
    assert.ok(agyTool, 'missing Antigravity paired tool')
    assert.equal(agyTool.kind, 'tool')
    assert.equal(agyTool.state, 'paired')
    assert.equal(agyTool.start, env.at(9, 16, 0))
    assert.equal(agyTool.end, env.at(9, 16, 20))
    assert.equal(agyTool.durationSec, 20)
    assert.equal(agyTool.toolName, 'run_command')
    assert.equal(agyTool.toolFamily, 'shell')
    assert.equal(agyTool.outcome, 'ok')

    const agyErrTool = byCall('antigravity', 'agy_call_read')
    assert.equal(agyErrTool.outcome, 'error')
    assert.equal(agyErrTool.end, env.at(9, 16, 35))
    assert.ok(events.some((e) => e.provider === 'antigravity' && e.kind === 'error' && e.callId === 'agy_call_read'))

    const agyDelegate = byCall('antigravity', 'agy_call_task')
    assert.equal(agyDelegate.kind, 'tool')
    assert.equal(agyDelegate.toolFamily, 'delegate')
    assert.equal(agyDelegate.toolName, 'spawn_agent')
    assert.equal(agyDelegate.start, env.at(9, 17, 0))
    assert.equal(agyDelegate.end, env.at(9, 17, 30))
    assert.equal(agyDelegate.durationSec, 30)

    const agySub = byCall('antigravity', 'agy_sub_read')
    assert.equal(agySub.agentId, 'agy-sub-1')
    assert.equal(agySub.durationSec, 5)

    const agyComp = events.find((e) => e.provider === 'antigravity' && e.kind === 'compaction')
    assert.ok(agyComp)
    assert.equal(agyComp.at, env.at(9, 25, 0))
    assert.equal(agyComp.state, 'point')
    assert.equal(agyComp.durationSec, null)
    assert.ok(agyComp.compaction)
    assert.equal(agyComp.compaction.preTokens, 40000)
    assert.equal(agyComp.compaction.postTokens, 9000)
    assert.equal(agyComp.compaction.trigger, 'auto')

    const agyError = events.find((e) => e.provider === 'antigravity' && e.kind === 'error' && e.callId === null)
    assert.ok(agyError)
    assert.equal(agyError.at, env.at(9, 26, 0))
    assert.equal(agyError.errorClass, 'rate_limit')

    // Untimed round trip is preserved with unknown boundaries, never fabricated duration.
    const agyUntimed = byCall('antigravity', 'agy_call_untimed')
    assert.ok(agyUntimed)
    assert.equal(agyUntimed.state, 'paired')
    assert.equal(agyUntimed.start, null)
    assert.equal(agyUntimed.end, null)
    assert.equal(agyUntimed.at, null)
    assert.equal(agyUntimed.durationSec, null)
    assert.equal(agyUntimed.missing, true)

    // OMP: paired tool, delegation, sub-agent tool, compaction, error, open call and orphan return point.
    const ompTool = byCall('omp', 'omp_call_run')
    assert.ok(ompTool, 'missing OMP paired tool')
    assert.equal(ompTool.start, env.at(9, 16, 5))
    assert.equal(ompTool.end, env.at(9, 16, 25))
    assert.equal(ompTool.durationSec, 20)
    assert.equal(ompTool.toolName, 'bash')
    assert.equal(ompTool.toolFamily, 'shell')
    assert.ok(ompTool.usageTurnId, 'same-record OMP usage should link the tool to its turn')

    const ompErrTool = byCall('omp', 'omp_call_read')
    assert.equal(ompErrTool.outcome, 'error')
    assert.ok(events.some((e) => e.provider === 'omp' && e.kind === 'error' && e.callId === 'omp_call_read'))

    const ompDelegate = byCall('omp', 'omp_call_task')
    assert.equal(ompDelegate.toolFamily, 'delegate')
    assert.equal(ompDelegate.toolName, 'task')
    assert.equal(ompDelegate.durationSec, 30)

    const ompSub = byCall('omp', 'omp_sub_read')
    assert.equal(ompSub.agentId, 'omp-sub-1')
    assert.equal(ompSub.durationSec, 5)

    const ompComp = events.find((e) => e.provider === 'omp' && e.kind === 'compaction')
    assert.ok(ompComp)
    assert.equal(ompComp.at, env.at(9, 25, 0))
    assert.ok(ompComp.compaction)
    assert.equal(ompComp.compaction.preTokens, 42000)
    assert.equal(ompComp.compaction.postTokens, 8000)
    assert.equal(ompComp.compaction.trigger, 'manual')

    const ompOpen = byCall('omp', 'omp_call_open')
    assert.equal(ompOpen.state, 'missing_return')
    assert.equal(ompOpen.start, env.at(9, 18, 0))
    assert.equal(ompOpen.end, null)
    assert.equal(ompOpen.at, null)
    assert.equal(ompOpen.durationSec, null)
    assert.equal(ompOpen.missing, true)

    const ompOrphan = byCall('omp', 'omp_call_orphan')
    assert.equal(ompOrphan.state, 'orphan_return')
    assert.equal(ompOrphan.at, env.at(9, 18, 10))
    assert.equal(ompOrphan.start, null)
    assert.equal(ompOrphan.durationSec, null)
    assert.equal(ompOrphan.missing, true)

    // No reliable request boundary => no estimated model_activity intervals for Antigravity / OMP.
    assert.equal(events.some((e) => e.provider === 'antigravity' && e.kind === 'model_activity'), false)
    assert.equal(events.some((e) => e.provider === 'omp' && e.kind === 'model_activity'), false)

    // Per-provider coverage records version, recognized/observed fields, scope and missing capabilities.
    const coverage = trace.data.coverage ?? []
    const agyCov = coverage.find((c) => c.provider === 'antigravity')
    assert.ok(agyCov, 'missing Antigravity coverage')
    assert.equal(agyCov.logVersion, 'antigravity-transcript/v2')
    assert.equal(agyCov.versionBasis, 'declared')
    assert.ok(agyCov.recognizedFields.includes('step_index'))
    assert.ok(agyCov.recognizedFields.includes('tool_call_id'))
    assert.ok(agyCov.observedFields.includes('tool_call_id'))
    assert.ok(agyCov.scope.sessions >= 1)
    assert.ok(agyCov.scope.files >= 1)
    const agyCap = (name: string) => agyCov.capabilities.find((c) => c.capability === name)!
    for (const cap of ['usage', 'tool', 'error', 'compaction', 'delegation', 'subagent']) {
      assert.equal(agyCap(cap).status, 'covered', `Antigravity ${cap} should be covered`)
      assert.ok(agyCap(cap).count > 0)
    }
    assert.equal(agyCap('model_activity').status, 'unsupported')
    assert.equal(agyCap('model_activity').reason, 'no_reliable_request_boundary')
    assert.ok(agyCov.missing.some((m) => m.capability === 'model_activity'))

    const ompCov = coverage.find((c) => c.provider === 'omp')
    assert.ok(ompCov, 'missing OMP coverage')
    assert.equal(ompCov.logVersion, 'omp-session/v3')
    assert.equal(ompCov.versionBasis, 'declared')
    assert.ok(ompCov.recognizedFields.includes('toolCallId'))
    assert.ok(ompCov.observedFields.includes('toolCallId'))
    const ompCap = (name: string) => ompCov.capabilities.find((c) => c.capability === name)!
    for (const cap of ['usage', 'tool', 'error', 'compaction', 'delegation', 'subagent']) {
      assert.equal(ompCap(cap).status, 'covered', `OMP ${cap} should be covered`)
      assert.ok(ompCap(cap).count > 0)
    }
    assert.equal(ompCap('model_activity').status, 'unsupported')
    assert.equal(ompCap('model_activity').reason, 'no_reliable_request_boundary')

    // Raw tool args/outputs, secrets and local paths never enter the private index.
    const rawIndex = readFileSync(join(env.indexDir, 'specdag-index.sqlite'), 'utf8')
    for (const forbidden of [SECRET, LOCAL_PATH, AGY_BODY, OMP_BODY]) {
      assert.equal(rawIndex.includes(forbidden), false, `index leaked ${forbidden}`)
    }
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('waterfall and sequence show Antigravity/OMP tools, delegation and compaction with honest missing boundaries', async () => {
  const env = evidenceFixture()
  if (!env) return
  writeDeepSamples(env)
  const trust = simulatedHostTrust()
  const mounted = await mountEvidenceWorker(env, { evidenceTrust: trust.port })
  try {
    const created = await mounted.worker.request('snapshot.create', {
      kind: 'run',
      runId: 'run_r1',
      timezone: 'Asia/Shanghai'
    } satisfies SnapshotCreateInput)
    const snapshotId = created.meta.snapshotId
    const revision = created.meta.versions.revision

    // Antigravity waterfall.
    const agyWf = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'waterfall',
      dispatchId: 'ctx_agy'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotWaterfallData>
    assert.equal(agyWf.data.access, 'verified')
    const agyRows = agyWf.data.rows
    const findRow = (rows: typeof agyRows, pred: (r: (typeof agyRows)[number]) => boolean) => {
      const row = rows.find(pred)
      assert.ok(row, 'expected waterfall row not found')
      return row
    }
    assert.ok(agyRows.some((r) => r.kind === 'session' && r.label.includes('antigravity')))
    const agyRun = findRow(agyRows, (r) => r.kind === 'tool' && r.toolName === 'run_command')
    assert.equal(agyRun.state, 'interval')
    assert.equal(agyRun.durationSec, 20)
    assert.equal(agyRun.dispatchId, 'ctx_agy')
    const agyFail = findRow(agyRows, (r) => r.kind === 'tool' && r.toolName === 'read_file')
    assert.equal(agyFail.outcome, 'error')
    assert.equal(agyFail.durationSec, 5)
    const agyDelegate = findRow(agyRows, (r) => r.kind === 'delegation' && r.toolName === 'spawn_agent')
    assert.equal(agyDelegate.state, 'interval')
    assert.equal(agyDelegate.durationSec, 30)
    const agyComp = findRow(agyRows, (r) => r.kind === 'compaction')
    assert.equal(agyComp.state, 'point')
    assert.equal(agyComp.at, env.at(9, 25, 0))
    assert.equal(agyComp.durationSec, null)
    const agyError = findRow(agyRows, (r) => r.kind === 'error' && r.label.includes('rate_limit'))
    assert.equal(agyError.state, 'point')
    assert.equal(agyError.at, env.at(9, 26, 0))
    const agyUntimed = findRow(agyRows, (r) => r.kind === 'tool' && r.toolName === 'grep' && r.toolName !== null && r.state === 'unknown')
    assert.equal(agyUntimed.start, null)
    assert.equal(agyUntimed.end, null)
    assert.equal(agyUntimed.at, null)
    assert.equal(agyUntimed.durationSec, null)
    assert.equal(agyUntimed.missing, true)
    // Usage stays as a point; no estimated model activity intervals are fabricated.
    const agyUsagePoint = findRow(agyRows, (r) => r.kind === 'model' && r.tokens?.total === 420)
    assert.equal(agyUsagePoint.state, 'point')
    assert.equal(agyRows.some((r) => r.kind === 'model' && r.state === 'interval'), false)
    assert.equal(agyWf.data.summary.tokens.total, 420)
    assert.equal(agyWf.data.summary.estimatedCount, 0)
    assert.equal(agyWf.data.summary.rowCount, agyRows.length)
    assert.equal(agyWf.data.gaps.some((g) => g.code === 'provider_trace_partial'), false)
    assert.ok((agyWf.data.coverage ?? []).some((c) => c.provider === 'antigravity' && c.logVersion === 'antigravity-transcript/v2'))

    // OMP waterfall.
    const ompWf = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'waterfall',
      dispatchId: 'ctx_omp'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotWaterfallData>
    const ompRows = ompWf.data.rows
    assert.ok(ompRows.some((r) => r.kind === 'session' && r.label.includes('omp')))
    const ompRun = findRow(ompRows, (r) => r.kind === 'tool' && r.toolName === 'bash' && r.start === env.at(9, 16, 5))
    assert.equal(ompRun.state, 'interval')
    assert.equal(ompRun.durationSec, 20)
    const ompDelegate = findRow(ompRows, (r) => r.kind === 'delegation' && r.toolName === 'task')
    assert.equal(ompDelegate.state, 'interval')
    assert.equal(ompDelegate.durationSec, 30)
    const ompComp = findRow(ompRows, (r) => r.kind === 'compaction')
    assert.equal(ompComp.state, 'point')
    assert.equal(ompComp.at, env.at(9, 25, 0))
    const ompOpen = findRow(ompRows, (r) => r.kind === 'tool' && r.state === 'open')
    assert.equal(ompOpen.start, env.at(9, 18, 0))
    assert.equal(ompOpen.end, null)
    assert.equal(ompOpen.durationSec, null)
    assert.equal(ompOpen.missing, true)
    const ompOrphan = findRow(ompRows, (r) => r.kind === 'tool' && r.state === 'point' && r.missing === true && r.at === env.at(9, 18, 10))
    assert.equal(ompOrphan.start, null)
    assert.equal(ompOrphan.durationSec, null)
    assert.equal(ompRows.some((r) => r.kind === 'model' && r.state === 'interval'), false)
    assert.equal(ompWf.data.summary.tokens.total, 400)
    assert.equal(ompWf.data.summary.tokens.turns, 3)
    assert.equal(ompWf.data.summary.estimatedCount, 0)
    assert.ok(ompWf.data.gaps.some((g) => g.code === 'tool_return_missing'))
    assert.ok(ompWf.data.gaps.some((g) => g.code === 'tool_call_missing'))
    assert.ok((ompWf.data.coverage ?? []).some((c) => c.provider === 'omp' && c.logVersion === 'omp-session/v3'))

    // Sequence view: same tools, delegation/return, compaction and errors; unknown boundaries stay unknown.
    const seq = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'sequence'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSequenceData>
    assert.equal(seq.data.access, 'verified')
    const seqEvents = seq.data.events
    assert.ok(seq.data.coverage && seq.data.coverage.length > 0)
    const agySeqTools = seqEvents.filter((e) => e.source === 'antigravity' && e.kind === 'tool')
    assert.equal(agySeqTools.filter((e) => e.callId === 'agy_call_run').length, 1)
    assert.equal(agySeqTools.find((e) => e.callId === 'agy_call_run')!.durationSec, 20)
    assert.equal(agySeqTools.find((e) => e.callId === 'agy_call_read')!.status, 'error')
    const agyUntimedSeq = agySeqTools.find((e) => e.callId === 'agy_call_untimed')!
    assert.equal(agyUntimedSeq.status, 'missing')
    assert.equal(agyUntimedSeq.confidence, 'unknown')
    assert.equal(agyUntimedSeq.at, null)
    assert.equal(agyUntimedSeq.start, null)
    assert.equal(agyUntimedSeq.end, null)
    assert.equal(agyUntimedSeq.durationSec, null)
    const agyDelegateSeq = seqEvents.find((e) => e.source === 'antigravity' && e.kind === 'delegate' && e.callId === 'agy_call_task')!
    assert.equal(agyDelegateSeq.status, 'ok')
    assert.equal(agyDelegateSeq.durationSec, 30)
    assert.equal(agyDelegateSeq.to.kind, 'subagent')
    assert.ok(seqEvents.some((e) => e.source === 'antigravity' && e.kind === 'return' && e.callId === 'agy_call_task'))
    assert.equal(seqEvents.filter((e) => e.source === 'antigravity' && e.kind === 'compaction').length, 1)
    assert.equal(seqEvents.filter((e) => e.source === 'antigravity' && e.kind === 'error').length, 2)
    assert.ok(seq.data.participants.some((p) => p.kind === 'subagent' && p.agentName === 'agy-sub-1'))

    const ompSeqTools = seqEvents.filter((e) => e.source === 'omp' && e.kind === 'tool')
    assert.equal(ompSeqTools.find((e) => e.callId === 'omp_call_run')!.durationSec, 20)
    assert.equal(ompSeqTools.find((e) => e.callId === 'omp_call_open')!.status, 'missing')
    assert.equal(ompSeqTools.find((e) => e.callId === 'omp_call_orphan')!.status, 'missing')
    const ompDelegateSeq = seqEvents.find((e) => e.source === 'omp' && e.kind === 'delegate' && e.callId === 'omp_call_task')!
    assert.equal(ompDelegateSeq.to.kind, 'subagent')
    assert.equal(ompDelegateSeq.durationSec, 30)
    assert.ok(seqEvents.some((e) => e.source === 'omp' && e.kind === 'return' && e.callId === 'omp_call_task'))
    assert.equal(seqEvents.filter((e) => e.source === 'omp' && e.kind === 'compaction').length, 1)
    assert.equal(seqEvents.filter((e) => e.source === 'omp' && e.kind === 'error').length, 2)
    assert.equal(seqEvents.some((e) => (e.source === 'antigravity' || e.source === 'omp') && e.kind === 'delegate' && e.callId === 'agy_call_task' && e.status !== 'ok'), false)

    // Switching views (re-reading trace after waterfall/sequence) leaves event counts unchanged.
    const traceAgain = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'trace',
      dispatchId: 'ctx_agy'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotTraceData>
    const traceAgyCount = traceAgain.data.events.filter((e) => e.provider === 'antigravity').length
    assert.equal(traceAgyCount, 8)
    assert.equal(traceAgain.data.events.filter((e) => e.provider === 'antigravity' && e.kind === 'tool').length, 5)
    // Sequence has 4 tool rows + delegate/return (2) + compaction (1) + 2 errors = 9 rows for Antigravity.
    assert.equal(seqEvents.filter((e) => e.source === 'antigravity').length, 9)
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('duplicate imports, repeated snapshots and view switching keep the same counts; four-provider tokens regress cleanly', async () => {
  const env = evidenceFixture()
  if (!env) return
  writeDeepSamples(env)
  const trust = simulatedHostTrust()
  const mounted = await mountEvidenceWorker(env, { evidenceTrust: trust.port })
  try {
    const first = await mounted.worker.request('snapshot.create', {
      kind: 'run',
      runId: 'run_r1',
      timezone: 'Asia/Shanghai'
    } satisfies SnapshotCreateInput)
    const firstId = first.meta.snapshotId
    const firstRev = first.meta.versions.revision

    // Re-import the exact same lines into both source files (duplicate append).
    writeDeepSamples(env, true)
    const second = await mounted.worker.request('snapshot.create', {
      kind: 'run',
      runId: 'run_r1',
      timezone: 'Asia/Shanghai'
    } satisfies SnapshotCreateInput)
    const secondId = second.meta.snapshotId
    const secondRev = second.meta.versions.revision
    assert.notEqual(firstId, secondId)

    for (const [snapshotId, revision, label] of [
      [firstId, firstRev, 'single import'],
      [secondId, secondRev, 'duplicate import']
    ] as const) {
      const summary = (await mounted.worker.request('snapshot.query', {
        snapshotId,
        revision,
        kind: 'summary'
      } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSummaryData>
      assert.equal(summary.data.tokens.workerTotal, EXPECTED_WORKER_TOTAL, `${label}: summary total changed`)

      const turns = (await mounted.worker.request('snapshot.query', {
        snapshotId,
        revision,
        kind: 'turns'
      } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotTurnsData>
      const agyTurns = turns.data.turns.filter((t) => t.provider === 'antigravity' && !t.missing)
      const ompTurns = turns.data.turns.filter((t) => t.provider === 'omp' && !t.missing)
      assert.equal(agyTurns.length, 1, `${label}: antigravity usage turns duplicated`)
      assert.equal(agyTurns[0].total, 420)
      assert.equal(ompTurns.length, 3, `${label}: OMP usage turns duplicated`)
      assert.equal(ompTurns.reduce((sum, t) => sum + t.total, 0), 400)
      const claudeTotal = turns.data.turns.filter((t) => t.provider === 'claude').reduce((sum, t) => sum + t.total, 0)
      const codexTotal = turns.data.turns.filter((t) => t.provider === 'codex').reduce((sum, t) => sum + t.total, 0)
      assert.equal(claudeTotal, 4800, `${label}: Claude base token regression`)
      assert.equal(codexTotal, 1070, `${label}: Codex base token regression`)

      const tasks = (await mounted.worker.request('snapshot.query', {
        snapshotId,
        revision,
        kind: 'tasks'
      } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotTasksData>
      assert.equal(tasks.data.tasks.length, 4)
      assert.ok(tasks.data.tasks.every((t) => t.status === 'completed'))

      const trace = (await mounted.worker.request('snapshot.query', {
        snapshotId,
        revision,
        kind: 'trace'
      } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotTraceData>
      const agyTrace = trace.data.events.filter((e) => e.provider === 'antigravity')
      const ompTrace = trace.data.events.filter((e) => e.provider === 'omp')
      assert.equal(agyTrace.length, 8, `${label}: antigravity trace events duplicated`)
      assert.equal(ompTrace.length, 10, `${label}: OMP trace events duplicated`)
      assert.equal(agyTrace.filter((e) => e.kind === 'compaction').length, 1)
      assert.equal(ompTrace.filter((e) => e.kind === 'compaction').length, 1)
      assert.equal(agyTrace.filter((e) => e.callId === 'agy_call_run').length, 1)
      assert.equal(ompTrace.filter((e) => e.callId === 'omp_call_run').length, 1)
      if (label === 'duplicate import') {
        assert.ok(trace.data.gaps.some((g) => g.code === 'duplicate_records_ignored' && g.provider === 'antigravity'))
        assert.ok(trace.data.gaps.some((g) => g.code === 'duplicate_records_ignored' && g.provider === 'omp'))
      } else {
        assert.equal(trace.data.gaps.some((g) => g.code === 'duplicate_records_ignored'), false)
      }
      const coverageFor = (provider: string) => {
        const cov = (trace.data.coverage ?? []).find((c) => c.provider === provider)
        assert.ok(cov, `${label}: missing ${provider} coverage`)
        return cov
      }
      const capCount = (provider: string, cap: string) =>
        coverageFor(provider).capabilities.find((c) => c.capability === cap)?.count ?? 0
      assert.equal(capCount('antigravity', 'usage'), 1, `${label}: antigravity coverage usage duplicated`)
      assert.equal(capCount('antigravity', 'tool'), 4, `${label}: antigravity coverage tool duplicated`)
      assert.equal(capCount('antigravity', 'delegation'), 1)
      assert.equal(capCount('antigravity', 'error'), 2)
      assert.equal(capCount('antigravity', 'compaction'), 1)
      assert.equal(capCount('antigravity', 'subagent'), 1)
      assert.equal(capCount('omp', 'usage'), 3, `${label}: OMP coverage usage duplicated`)
      assert.equal(capCount('omp', 'tool'), 5, `${label}: OMP coverage tool duplicated`)
      assert.equal(capCount('omp', 'delegation'), 1)
      assert.equal(capCount('omp', 'error'), 3)
      assert.equal(capCount('omp', 'compaction'), 1)
      assert.equal(capCount('omp', 'subagent'), 1)

      const agyWf = (await mounted.worker.request('snapshot.query', {
        snapshotId,
        revision,
        kind: 'waterfall',
        dispatchId: 'ctx_agy'
      } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotWaterfallData>
      const ompWf = (await mounted.worker.request('snapshot.query', {
        snapshotId,
        revision,
        kind: 'waterfall',
        dispatchId: 'ctx_omp'
      } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotWaterfallData>
      assert.equal(agyWf.data.summary.tokens.total, 420, `${label}: antigravity waterfall usage duplicated`)
      assert.equal(agyWf.data.summary.tokens.turns, 1)
      assert.equal(ompWf.data.summary.tokens.total, 400, `${label}: OMP waterfall usage duplicated`)
      assert.equal(ompWf.data.summary.tokens.turns, 3)
      assert.equal(agyWf.data.rows.filter((r) => r.kind === 'tool' && r.toolName === 'run_command').length, 1)
      assert.equal(ompWf.data.rows.filter((r) => r.kind === 'delegation' && r.toolName === 'task').length, 1)
      assert.equal(agyWf.data.rows.filter((r) => r.kind === 'compaction').length, 1)
      assert.equal(ompWf.data.rows.filter((r) => r.kind === 'compaction').length, 1)

      const seq = (await mounted.worker.request('snapshot.query', {
        snapshotId,
        revision,
        kind: 'sequence'
      } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSequenceData>
      assert.equal(seq.data.events.filter((e) => e.source === 'antigravity' && e.kind === 'tool' && e.callId === 'agy_call_run').length, 1)
      assert.equal(seq.data.events.filter((e) => e.source === 'omp' && e.kind === 'tool' && e.callId === 'omp_call_run').length, 1)
      assert.equal(seq.data.events.filter((e) => e.source === 'antigravity' && e.kind === 'compaction').length, 1)
      assert.equal(seq.data.events.filter((e) => e.source === 'omp' && e.kind === 'compaction').length, 1)
      assert.equal(seq.data.events.filter((e) => e.source === 'antigravity').length, 9, `${label}: antigravity sequence duplicated`)
      assert.equal(seq.data.events.filter((e) => e.source === 'omp').length, 10, `${label}: OMP sequence duplicated`)

      // Querying the same snapshot again after switching views returns identical data.
      const traceAgain = (await mounted.worker.request('snapshot.query', {
        snapshotId,
        revision,
        kind: 'trace'
      } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotTraceData>
      assert.deepEqual(
        traceAgain.data.events.map((e) => e.eventId).sort(),
        trace.data.events.map((e) => e.eventId).sort()
      )
      assert.equal(traceAgain.data.gaps.length, trace.data.gaps.length)
    }
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('unsupported and usage-only sources keep tasks, status and usage and explain missing deep trace instead of an empty chart', async () => {
  const env = evidenceFixture()
  if (!env) return
  const sqlite = getSqlite()
  if (!sqlite) return

  // Add a fifth dispatch whose session provider is not one of the four supported log formats.
  const oconn = new sqlite.DatabaseSync(join(env.orcaDir, 'orchestration.db'))
  oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
    'task_e',
    'run_r1',
    null,
    'E Mystery',
    null,
    'Spec #100',
    'completed',
    '[]',
    'ok',
    env.iso(env.at(9, 12)),
    env.iso(env.at(9, 45))
  )
  oconn.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
    'ctx_mystery',
    'run_r1',
    'task_e',
    'sid-mystery',
    null,
    'completed',
    env.iso(env.at(9, 15)),
    env.iso(env.at(9, 45)),
    null,
    null,
    null
  )
  oconn.prepare('INSERT INTO worker_dispatches VALUES (?,?,?,?,?)').run(
    'ctx_mystery',
    'repo1::/work/alpha-mystery',
    'term-mystery',
    null,
    env.iso(env.at(9, 10))
  )
  oconn.prepare('INSERT INTO worker_dock_facts VALUES (?,?)').run('ctx_mystery', 'mystery-m')
  oconn.close()
  const sconn = new sqlite.DatabaseSync(join(env.orcaDir, 'agent-session-domain.db'))
  sconn.prepare('INSERT INTO agent_session_records VALUES (?,?)').run(
    'sid-mystery',
    JSON.stringify({ provider: 'mystery', options: { model: 'mystery-m' }, providerHandleChain: [] })
  )
  sconn.close()

  const trust = simulatedHostTrust()
  const mounted = await mountEvidenceWorker(env, { evidenceTrust: trust.port })
  try {
    const created = await mounted.worker.request('snapshot.create', {
      kind: 'run',
      runId: 'run_r1',
      timezone: 'Asia/Shanghai'
    } satisfies SnapshotCreateInput)
    const snapshotId = created.meta.snapshotId
    const revision = created.meta.versions.revision

    // Baseline evidenceFixture has usage-only Antigravity/OMP logs plus the unknown provider.
    const summary = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'summary'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSummaryData>
    assert.equal(summary.data.tokens.workerTotal, 4800 + 1070 + 420 + 265)

    const tasks = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'tasks'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotTasksData>
    assert.equal(tasks.data.tasks.length, 5)
    const mysteryTask = tasks.data.tasks.find((t) => t.taskId === 'task_e')!
    assert.ok(mysteryTask)
    assert.equal(mysteryTask.status, 'completed')
    assert.equal(mysteryTask.nodeStatus, 'completed')
    const mysteryDisp = mysteryTask.dispatches[0]
    assert.equal(mysteryDisp.dispatchId, 'ctx_mystery')
    assert.equal(mysteryDisp.status, 'completed')
    assert.equal(mysteryDisp.provider, 'mystery')
    assert.equal(mysteryDisp.provenance, 'unknown_missing')
    assert.ok(mysteryDisp.missingReason)

    const turns = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'turns'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotTurnsData>
    const mysteryTurn = turns.data.turns.find((t) => t.dispatchId === 'ctx_mystery')!
    assert.ok(mysteryTurn)
    assert.equal(mysteryTurn.missing, true)
    assert.equal(mysteryTurn.reason, 'missing_source')

    // Trace: explicit unsupported/partial gaps and coverage; not silently empty.
    const trace = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'trace'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotTraceData>
    assert.ok(trace.data.gaps.some((g) => g.code === 'provider_trace_unsupported' && g.provider === 'mystery' && g.sessionId === 'sid-mystery'))
    assert.ok(trace.data.gaps.some((g) => g.code === 'provider_trace_partial' && g.provider === 'antigravity' && g.knownTokens === 420))
    assert.ok(trace.data.gaps.some((g) => g.code === 'provider_trace_partial' && g.provider === 'omp' && g.knownTokens === 265))
    const mysteryCov = (trace.data.coverage ?? []).find((c) => c.provider === 'mystery')!
    assert.ok(mysteryCov)
    assert.equal(mysteryCov.logVersion, 'unknown/unknown')
    assert.equal(mysteryCov.versionBasis, 'unknown')
    assert.ok(mysteryCov.capabilities.every((c) => c.status === 'unsupported'))
    assert.ok(mysteryCov.capabilities.every((c) => c.reason === 'provider_trace_unsupported'))

    // Waterfall for the unsupported dispatch: session row + gap instead of an empty chart.
    const mysteryWf = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'waterfall',
      dispatchId: 'ctx_mystery'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotWaterfallData>
    assert.equal(mysteryWf.data.access, 'verified')
    assert.ok(mysteryWf.data.rows.length > 0)
    assert.ok(mysteryWf.data.rows.some((r) => r.kind === 'session' && r.dispatchId === 'ctx_mystery'))
    assert.ok(mysteryWf.data.gaps.some((g) => g.code === 'provider_trace_unsupported' && g.provider === 'mystery'))
    assert.equal(mysteryWf.data.gaps.some((g) => g.code === 'wait'), false)

    // Waterfall for usage-only Antigravity: usage point kept, no fabricated idle interval.
    const agyWf = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'waterfall',
      dispatchId: 'ctx_agy'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotWaterfallData>
    assert.ok(agyWf.data.rows.some((r) => r.kind === 'session'))
    assert.ok(agyWf.data.rows.some((r) => r.kind === 'model' && r.state === 'point' && r.tokens?.total === 420))
    assert.equal(agyWf.data.rows.some((r) => r.kind === 'wait'), false)
    assert.ok(agyWf.data.gaps.some((g) => g.code === 'provider_trace_partial' && g.provider === 'antigravity'))

    // Sequence keeps dispatch events for all sources and carries explicit coverage gaps.
    const seq = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'sequence'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSequenceData>
    assert.equal(seq.data.access, 'verified')
    assert.ok(seq.data.events.some((e) => e.kind === 'dispatch' && e.dispatchId === 'ctx_mystery'))
    assert.ok(seq.data.events.some((e) => e.kind === 'dispatch' && e.dispatchId === 'ctx_agy'))
    assert.ok(seq.data.events.some((e) => e.kind === 'dispatch' && e.dispatchId === 'ctx_omp'))
    assert.ok(seq.data.gaps.some((g) => g.code === 'provider_trace_unsupported' && g.provider === 'mystery'))
    assert.ok(seq.data.gaps.some((g) => g.code === 'provider_trace_partial' && g.provider === 'antigravity'))
    assert.ok(seq.data.gaps.some((g) => g.code === 'provider_trace_partial' && g.provider === 'omp'))
    assert.ok((seq.data.coverage ?? []).some((c) => c.provider === 'mystery'))
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})
