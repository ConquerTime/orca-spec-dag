import { strict as assert } from 'node:assert'
import { appendFileSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'orca/testing'
import type {
  SnapshotCreateInput,
  SnapshotQueryInput,
  SnapshotQueryResponse,
  SnapshotSummaryData,
  SnapshotTurnsData,
  SnapshotWaterfallData
} from '../src/protocol.ts'
import { evidenceFixture, mountEvidenceWorker, runCli, simulatedHostTrust, type EvidenceFixture } from './evidenceHarness.ts'

function appendClaudeScenario(env: EvidenceFixture): void {
  const lines = [
    // Root test tool [09:15:04, 09:15:18] overlaps the existing Bash pair [09:15:05, 09:15:20].
    {
      type: 'assistant',
      requestId: 'req-overlap-test',
      timestamp: env.iso(env.at(9, 15, 4)),
      message: {
        id: 'm-overlap-test',
        model: 'claude-m',
        role: 'assistant',
        usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0 },
        content: [{ type: 'tool_use', id: 'toolu_test', name: 'vitest', input: { command: 'vitest' } }]
      }
    },
    {
      type: 'user',
      timestamp: env.iso(env.at(9, 15, 18)),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_test', is_error: false, content: 'tests passed' }]
      }
    },
    // Root delegates to a sub-agent [09:16:00, 09:16:20].
    {
      type: 'assistant',
      requestId: 'req-delegate',
      timestamp: env.iso(env.at(9, 16, 0)),
      message: {
        id: 'm-delegate',
        model: 'claude-m',
        role: 'assistant',
        usage: { input_tokens: 400, output_tokens: 10, cache_read_input_tokens: 0 },
        content: [{ type: 'tool_use', id: 'toolu_delegate', name: 'Task', input: { description: 'inspect files' } }]
      }
    },
    // Sub-agent sidechain usage + direct tool [09:16:05, 09:16:10].
    {
      type: 'assistant',
      isSidechain: true,
      agentId: 'sub-1',
      requestId: 'req-sub-1',
      timestamp: env.iso(env.at(9, 16, 5)),
      message: {
        id: 'm-sub-1',
        model: 'claude-m',
        role: 'assistant',
        usage: { input_tokens: 200, output_tokens: 20, cache_read_input_tokens: 0 },
        content: [{ type: 'tool_use', id: 'toolu_sub_read', name: 'Read', input: { file_path: 'README.md' } }]
      }
    },
    {
      type: 'user',
      isSidechain: true,
      agentId: 'sub-1',
      timestamp: env.iso(env.at(9, 16, 10)),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_sub_read', is_error: false, content: 'ok' }]
      }
    },
    // Second sub-agent turn without a tool.
    {
      type: 'assistant',
      isSidechain: true,
      agentId: 'sub-1',
      requestId: 'req-sub-2',
      timestamp: env.iso(env.at(9, 16, 12)),
      message: {
        id: 'm-sub-2',
        model: 'claude-m',
        role: 'assistant',
        usage: { input_tokens: 300, output_tokens: 15, cache_read_input_tokens: 0 },
        content: []
      }
    },
    // Delegation returns at 09:16:20.
    {
      type: 'user',
      timestamp: env.iso(env.at(9, 16, 20)),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_delegate', is_error: false, content: 'done' }]
      }
    }
  ]
  appendFileSync(env.claudeFile, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')

  // Separate Claude sub-agent transcript file beside the main session (not part of main token turns).
  const subDir = join(env.claudeDir, 'csid-sid-claude', 'subagents')
  mkdirSync(subDir, { recursive: true })
  const sub2Lines = [
    {
      type: 'assistant',
      requestId: 'req-sub-file-1',
      timestamp: env.iso(env.at(9, 16, 14)),
      message: {
        id: 'm-sub-file-1',
        model: 'claude-m',
        role: 'assistant',
        usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0 },
        content: [{ type: 'tool_use', id: 'toolu_sub2_read', name: 'Read', input: {} }]
      }
    },
    {
      type: 'user',
      timestamp: env.iso(env.at(9, 16, 18)),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_sub2_read', is_error: false, content: 'ok' }]
      }
    }
  ]
  writeFileSync(join(subDir, 'agent-sub-2.jsonl'), sub2Lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')
}

function sumTurnTotals(turns: SnapshotTurnsData['turns']): number {
  return turns.reduce((sum, t) => sum + t.total, 0)
}

test('waterfall query expands dispatch agents, dedupes shared events and keeps pagination/usage independent', async () => {
  const env = evidenceFixture()
  if (!env) return
  appendClaudeScenario(env)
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

    const full = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'waterfall',
      dispatchId: 'ctx_claude'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotWaterfallData>
    assert.equal(full.kind, 'waterfall')
    assert.equal(full.data.access, 'verified')
    assert.ok(full.data.rows.length > 0)
    assert.ok(trust.calls.some((c) => c.target.kind === 'waterfall'))

    const agents = full.data.agents
    const root = agents.find((a) => a.kind === 'root' && a.dispatchId === 'ctx_claude')!
    const subs = agents.filter((a) => a.kind === 'subagent' && a.dispatchId === 'ctx_claude')
    const sub = subs.find((a) => a.selfTokens.total === 535)!
    const subFile = subs.find((a) => a.selfTokens.total === 110)!
    assert.ok(root)
    assert.ok(sub)
    assert.ok(subFile)
    assert.equal(sub.parentAgentId, root.agentId)
    assert.equal(subFile.parentAgentId, root.agentId)
    assert.equal(sub.subtreeAgentCount, 1)
    assert.equal(subFile.subtreeAgentCount, 1)
    assert.equal(subFile.selfTokens.total, 110)

    // Root self usage excludes sub-agent turns; subtree includes them exactly once.
    const turns = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'turns',
      dispatchId: 'ctx_claude'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotTurnsData>
    const allTurnTotal = sumTurnTotals(turns.data.turns)
    const subTurnTotals = turns.data.turns.filter((t) => t.at === env.at(9, 16, 5) || t.at === env.at(9, 16, 12))
    assert.equal(subTurnTotals.length, 2)
    const subTotal = sumTurnTotals(subTurnTotals)
    assert.equal(subTotal, 535)
    assert.equal(sub.selfTokens.total, 535)
    assert.equal(sub.subtreeTokens.total, 535)
    assert.equal(root.selfTokens.total, allTurnTotal - subTotal)
    // Subtree includes the sidecar sub-agent transcript usage outside main-session turns, counted once.
    assert.equal(root.subtreeTokens.total, allTurnTotal + 110)
    assert.equal(root.subtreeTokens.turns, turns.data.turns.length + 1)
    assert.equal(root.subtreeAgentCount, 3)
    assert.ok(root.subtreeTokens.total > root.selfTokens.total)

    // Delegation wait is separated from root self activity.
    assert.equal(root.delegationWaitSec, 20)
    assert.ok(root.selfActiveSec > 0)
    assert.ok(root.subtreeActiveSec >= root.selfActiveSec)

    // Focus on the sub agent returns self == subtree and filters rows to its subtree.
    const focusSub = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'waterfall',
      dispatchId: 'ctx_claude',
      agentId: sub.agentId
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotWaterfallData>
    assert.ok(focusSub.data.focus)
    assert.equal(focusSub.data.focus!.agentId, sub.agentId)
    assert.equal(focusSub.data.focus!.selfTokens.total, 535)
    assert.equal(focusSub.data.focus!.subtreeTokens.total, 535)
    assert.ok(focusSub.data.rows.length > 0)
    assert.ok(focusSub.data.rows.every((r) => r.agentId === sub.agentId))

    const focusSubFile = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'waterfall',
      dispatchId: 'ctx_claude',
      agentId: subFile.agentId
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotWaterfallData>
    assert.equal(focusSubFile.data.focus!.selfTokens.total, 110)
    assert.equal(focusSubFile.data.focus!.subtreeTokens.total, 110)
    assert.ok(focusSubFile.data.rows.some((r) => r.label === 'Read' && r.agentId === subFile.agentId))

    // Focus on root reports self, delegation wait and subtree aggregate distinctly.
    const focusRoot = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'waterfall',
      dispatchId: 'ctx_claude',
      agentId: root.agentId
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotWaterfallData>
    assert.ok(focusRoot.data.focus)
    assert.equal(focusRoot.data.focus!.selfTokens.total, allTurnTotal - subTotal)
    assert.equal(focusRoot.data.focus!.subtreeTokens.total, allTurnTotal + 110)
    assert.equal(focusRoot.data.focus!.delegationWaitSec, 20)
    assert.equal(focusRoot.data.focus!.subtreeAgentCount, 3)

    // Geometry: point events never get duration; overlapping test/tool rows get separate lanes.
    const rows = full.data.rows
    const pointRow = rows.find((r) => r.kind === 'error')!
    assert.equal(pointRow.state, 'point')
    assert.equal(pointRow.durationSec, null)
    assert.equal(pointRow.start, null)
    assert.equal(pointRow.end, null)
    assert.ok(pointRow.at !== null)
    const compactionRow = rows.find((r) => r.kind === 'compaction')!
    assert.equal(compactionRow.state, 'point')
    assert.equal(compactionRow.durationSec, null)
    const testRow = rows.find((r) => r.kind === 'test' && r.toolName === 'vitest')!
    const bashRow = rows.find((r) => r.kind === 'tool' && r.toolName === 'Bash' && r.start === env.at(9, 15, 5))!
    const readRow = rows.find((r) => r.kind === 'tool' && r.toolName === 'Read' && r.start === env.at(9, 16, 5))!
    const readFileRow = rows.find((r) => r.kind === 'tool' && r.toolName === 'Read' && r.start === env.at(9, 16, 14))!
    assert.equal(testRow.dispatchId, 'ctx_claude')
    assert.equal(testRow.durationSec, 14)
    assert.equal(bashRow.durationSec, 15)
    assert.notEqual(testRow.lane, bashRow.lane)
    assert.equal(readRow.agentId, sub.agentId)
    assert.equal(readRow.durationSec, 5)
    assert.equal(readFileRow.agentId, subFile.agentId)
    assert.equal(readFileRow.durationSec, 4)
    const delegationRow = rows.find((r) => r.kind === 'delegation')!
    assert.equal(delegationRow.state, 'interval')
    assert.equal(delegationRow.durationSec, 20)
    assert.equal(delegationRow.agentId, root.agentId)

    // Active time unions overlapping test+tool intervals instead of summing durations.
    const activeRanges = rows
      .filter((r) => r.state === 'interval' && (r.kind === 'model' || r.kind === 'tool' || r.kind === 'test'))
      .map((r) => ({ start: r.start as number, end: r.end as number }))
      .sort((a, b) => a.start - b.start)
    const merged: Array<{ start: number; end: number }> = []
    for (const r of activeRanges) {
      const last = merged[merged.length - 1]
      if (last && r.start <= last.end) last.end = Math.max(last.end, r.end)
      else merged.push({ ...r })
    }
    const expectedActive = merged.reduce((sum, r) => sum + (r.end - r.start), 0)
    const summedActive = activeRanges.reduce((sum, r) => sum + (r.end - r.start), 0)
    assert.equal(full.data.summary.activeSec, round3(expectedActive))
    assert.ok(summedActive > expectedActive)
    assert.equal(full.data.summary.delegationWaitSec, 20)

    // Paged traversal never drops or repeats rows, and summary usage stays identical on every page.
    const pageSize = 3
    const collected: string[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const page = (await mounted.worker.request('snapshot.query', {
        snapshotId,
        revision,
        kind: 'waterfall',
        dispatchId: 'ctx_claude',
        limit: pageSize,
        cursor
      } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotWaterfallData>
      assert.deepEqual(page.data.summary, full.data.summary)
      assert.deepEqual(page.data.focus, full.data.focus)
      assert.ok(page.data.rows.length <= pageSize)
      assert.equal(page.page.total, rows.length)
      assert.ok(page.page.bytes <= page.page.budgetBytes)
      collected.push(...page.data.rows.map((r) => r.rowId))
      cursor = page.page.nextCursor
      pages++
    } while (cursor !== null && pages < 200)
    assert.ok(pages > 1)
    assert.equal(collected.length, rows.length)
    assert.equal(new Set(collected).size, rows.length)
    assert.deepEqual(collected.slice().sort(), rows.map((r) => r.rowId).sort())
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

function round3(v: number): number {
  return Math.round(v * 1000) / 1000
}

test('unverified client and read-only CLI refuse waterfall while safe numeric queries keep working', async () => {
  const env = evidenceFixture()
  if (!env) return
  appendClaudeScenario(env)
  const mounted = await mountEvidenceWorker(env)
  try {
    const created = await mounted.worker.request('snapshot.create', {
      kind: 'run',
      runId: 'run_r1',
      timezone: 'Asia/Shanghai'
    } satisfies SnapshotCreateInput)
    const snapshotId = created.meta.snapshotId
    const revision = created.meta.versions.revision
    const waterfall = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'waterfall',
      dispatchId: 'ctx_claude'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotWaterfallData>
    assert.equal(waterfall.data.access, 'unverified')
    assert.equal(waterfall.data.rows.length, 0)
    assert.equal(waterfall.data.agents.length, 0)
    assert.equal(waterfall.data.focus, null)
    assert.ok(waterfall.data.gaps.some((g) => g.code === 'caller_not_attested'))

    // Read-only CLI stays unverified (no host trust in a standalone process) and never reads trace body.
    const cli = await runCli([
      'waterfall',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      snapshotId,
      '--revision',
      String(revision),
      '--dispatch',
      'ctx_claude'
    ])
    assert.equal(cli.code, 0, cli.stderr || cli.stdout)
    const cliJson = JSON.parse(cli.stdout) as SnapshotQueryResponse<SnapshotWaterfallData>
    assert.equal(cliJson.data.access, 'unverified')
    assert.equal(cliJson.data.rows.length, 0)
    assert.ok(cliJson.data.gaps.some((g) => g.code === 'host_verification_unavailable'))

    // Safe numeric summary remains available and unchanged by the denied waterfall query.
    const summary = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'summary'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSummaryData>
    assert.ok(summary.data.tokens.workerTotal > 0)
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})


function appendLongSession(env: EvidenceFixture, pairs: number): void {
  const lines: unknown[] = []
  for (let i = 0; i < pairs; i++) {
    const start = env.at(9, 20, i * 2)
    const end = start + 1
    const toolName = i % 3 === 0 ? 'vitest' : i % 2 === 0 ? 'Read' : 'Grep'
    lines.push({
      type: 'assistant',
      requestId: `req-long-${i}`,
      timestamp: env.iso(start),
      message: {
        id: `m-long-${i}`,
        model: 'claude-m',
        role: 'assistant',
        usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0 },
        content: [{ type: 'tool_use', id: `toolu_long_${i}`, name: toolName, input: {} }]
      }
    })
    lines.push({
      type: 'user',
      timestamp: env.iso(end),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: `toolu_long_${i}`, is_error: false, content: 'ok' }]
      }
    })
  }
  appendFileSync(env.claudeFile, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')
}

test('long session waterfall paginates without gaps or duplicates and records sample performance metrics', async () => {
  const env = evidenceFixture()
  if (!env) return
  const pairs = 120
  appendLongSession(env, pairs)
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
    const indexBytes = statSync(`${env.indexDir}/specdag-index.sqlite`).size

    const first = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'waterfall',
      dispatchId: 'ctx_claude',
      limit: 20
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotWaterfallData>
    const total = first.page.total
    assert.ok(total >= pairs * 2)
    assert.equal(first.data.summary.agentCount >= 1, true)

    const heapOf = (): number =>
      (process as unknown as { memoryUsage?: () => { heapUsed: number } }).memoryUsage?.().heapUsed ?? 0
    const gc = (globalThis as unknown as { gc?: () => void }).gc
    gc?.()
    const heapBefore = heapOf()
    const started = Date.now()
    const collected: string[] = []
    let cursor: string | null = null
    let pages = 0
    let transferBytes = 0
    let maxPageBytes = 0
    do {
      const page = (await mounted.worker.request('snapshot.query', {
        snapshotId,
        revision,
        kind: 'waterfall',
        dispatchId: 'ctx_claude',
        limit: 20,
        cursor
      } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotWaterfallData>
      assert.deepEqual(page.data.summary, first.data.summary)
      assert.ok(page.page.bytes <= page.page.budgetBytes)
      transferBytes += page.page.bytes
      maxPageBytes = Math.max(maxPageBytes, page.page.bytes)
      collected.push(...page.data.rows.map((r) => r.rowId))
      cursor = page.page.nextCursor
      pages++
      assert.ok(pages <= Math.ceil(total / 20) + 2)
    } while (cursor !== null)
    gc?.()
    const elapsedMs = Math.round((Date.now() - started) * 10) / 10
    const heapDeltaBytes = heapOf() - heapBefore

    assert.equal(collected.length, total)
    assert.equal(new Set(collected).size, total)
    assert.ok(pages >= 5)
    assert.ok(elapsedMs < 5000, `paged traversal too slow: ${elapsedMs}ms`)

    // Different page sizes never alter summary/usage or the complete row set.
    const small = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'waterfall',
      dispatchId: 'ctx_claude',
      limit: 7
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotWaterfallData>
    assert.deepEqual(small.data.summary, first.data.summary)
    assert.equal(small.page.total, total)

    // Recorded metrics for the typical long-session sample (documented in plugin/README.md).
    console.log(
      JSON.stringify({
        sample: 'waterfall-long-session',
        toolPairs: pairs,
        rows: total,
        pages,
        indexBytes,
        transferBytes,
        maxPageBytes,
        elapsedMs,
        heapDeltaBytes
      })
    )
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})
