import { strict as assert } from 'node:assert'
import { appendFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createWorkerRuntime, type WorkerRuntimeController } from '../src/worker.ts'
import { selectionReportProjection } from '../src/selection.mjs'
import type {
  SnapshotCreateInput,
  SnapshotQueryInput,
  SnapshotQueryResponse,
  SnapshotReportResponse,
  SnapshotSelectionData
} from '../src/protocol.ts'
import {
  SECRET,
  LOCAL_PATH,
  evidenceFixture,
  mountEvidenceWorker,
  runCli,
  simulatedHostTrust,
  type EvidenceFixture
} from './evidenceHarness.ts'

type Handler = (input: unknown, context: unknown) => unknown

async function mountPanelWorker(env: EvidenceFixture) {
  const runtimeHolder: { current: WorkerRuntimeController | null } = { current: null }
  const handlers = new Map<string, Handler>()
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write', 'agent:read'],
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'agents.list': { agents: [] }
    }
  })
  const customModule = {
    default(orca: OrcaWorkerApi) {
      const wrapped = {
        ...orca,
        panels: {
          ...orca.panels,
          handle(name: string, handler: Handler) {
            handlers.set(name, handler)
            const bridge = orca.panels.handle as unknown as (n: string, h: Handler) => { dispose(): void }
            return bridge(name, handler)
          }
        }
      } as OrcaWorkerApi
      runtimeHolder.current = createWorkerRuntime(wrapped, {
        orcaAppDir: env.orcaDir,
        gh: { async graphql() { return null } },
        queryIndexDir: env.indexDir,
        tailerEnv: {
          orcaAppDir: env.orcaDir,
          claudeRoot: env.claudeDir,
          codexBase: env.codexBase,
          agyCliRoot: env.agyRoot,
          ompBase: env.ompBase
        },
        gitRunner: async () => 'abc1234',
        evidenceTrust: null,
        watchDebounceMs: 40,
        idleTeardownMs: 40
      })
      return runtimeHolder.current
    },
    deactivate() {
      runtimeHolder.current?.dispose()
    }
  }
  const worker = await mountWorker(customModule, { host })
  const panelContext = {
    panel: { id: 'test-panel', surface: 'panel' as const, contributionId: 'spec-dag' },
    signal: new AbortController().signal
  }
  async function invoke<T>(name: string, input?: unknown): Promise<T> {
    const handler = handlers.get(name)
    assert.ok(handler, `missing handler ${name}`)
    return (await handler(input, panelContext)) as T
  }
  return { worker, runtimeHolder, invoke }
}

async function cliJson<T>(args: string[]): Promise<T> {
  const res = await runCli(args)
  assert.equal(res.code, 0, res.stderr || res.stdout)
  return JSON.parse(res.stdout) as T
}

test('selection snapshot query, read-only CLI and report agree on the same window usage, cutoff and background', async () => {
  const env = evidenceFixture()
  if (!env) return
  const mounted = await mountEvidenceWorker(env)
  try {
    const windowStart = env.at(9, 16, 0)
    const windowEnd = env.at(9, 45, 0)
    const created = await mounted.worker.request('snapshot.create', {
      kind: 'selection',
      runId: 'run_r1',
      windowStart,
      windowEnd,
      timezone: 'Asia/Shanghai'
    } satisfies SnapshotCreateInput)
    assert.equal(created.meta.scope.kind, 'selection')
    assert.deepEqual(created.meta.scope.selection, { start: windowStart, end: windowEnd })
    assert.equal(created.meta.scope.windowStart, null)
    const snapshotId = created.meta.snapshotId
    const revision = created.meta.versions.revision

    // Same snapshot, dispatch filter: exact hand-calculated selection usage.
    const baseInput: SnapshotQueryInput = {
      snapshotId,
      revision,
      kind: 'selection',
      dispatchId: 'ctx_claude',
      granularity: 'events'
    }
    const events = (await mounted.worker.request('snapshot.query', baseInput)) as SnapshotQueryResponse<SnapshotSelectionData>
    assert.equal(events.kind, 'selection')
    const data = events.data
    assert.equal(data.window.start, windowStart)
    assert.equal(data.window.end, windowEnd)
    assert.equal(data.window.asOf, created.meta.asOf)
    assert.equal(data.window.asOfIso, created.meta.asOfIso)
    assert.equal(data.window.clippedByAsOf, false)
    // ctx_claude in [09:16,09:45): 09:41 (2,000 in + 30 out) + 09:44 (800 in + 10 out)
    assert.equal(data.usage.total, 2840)
    assert.equal(data.usage.input, 2800)
    assert.equal(data.usage.output, 40)
    assert.equal(data.usage.cacheRead, 0)
    assert.equal(data.usage.turns, 2)
    // Baseline before 09:16 in the same dispatch: 1,100 + 540 + 320 = 1,960
    assert.equal(data.cumulativeStart.total, 1960)
    assert.equal(data.cumulativeStart.input, 1800)
    assert.equal(data.cumulativeStart.output, 160)
    assert.equal(data.cumulativeEnd.total, 1960 + 2840)
    assert.deepEqual(data.points.map((p) => p.turnId.length > 0), [true, true])
    assert.deepEqual(data.points.map((p) => p.cumulative.total), [1960 + 2030, 1960 + 2840])
    assert.equal(data.peak?.total, 2030)
    assert.equal(data.peak?.dispatchId, 'ctx_claude')
    assert.equal(data.peak?.causal, false)
    // Boundary at 09:16:00 excludes earlier events from usage but keeps them in background.
    assert.ok(data.background.usage.length >= 1)
    assert.ok(data.background.usage.every((b) => b.counted === false && b.position === 'before'))
    assert.equal(data.usage.total + data.background.usage.reduce((s, b) => s + b.total, 0) <= 10000, true)
    assert.equal(data.markers.access, 'unverified')

    // Zoom out buckets: same totals/peak, bucket sum equals events sum.
    const buckets = (await mounted.worker.request('snapshot.query', {
      ...baseInput,
      granularity: 'buckets',
      bucketSec: 600
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSelectionData>
    assert.equal(buckets.data.granularity, 'buckets')
    assert.equal(buckets.data.bucketSec, 600)
    assert.equal(buckets.data.usage.total, data.usage.total)
    assert.equal(
      buckets.data.buckets.reduce((s, b) => s + b.usage.total, 0),
      data.usage.total
    )
    assert.equal(buckets.data.peak?.turnId, data.peak?.turnId)
    assert.deepEqual(buckets.data.cumulativeStart, data.cumulativeStart)

    // Read-only CLI returns the exact same JSON envelope for the same selection (events + buckets).
    const cliEvents = await cliJson<SnapshotQueryResponse<SnapshotSelectionData>>([
      'selection',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      snapshotId,
      '--revision',
      String(revision),
      '--dispatch',
      'ctx_claude'
    ])
    assert.deepEqual(cliEvents, JSON.parse(JSON.stringify(events)))
    const cliBuckets = await cliJson<SnapshotQueryResponse<SnapshotSelectionData>>([
      'selection',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      snapshotId,
      '--revision',
      String(revision),
      '--dispatch',
      'ctx_claude',
      '--granularity',
      'buckets',
      '--bucket',
      '600'
    ])
    assert.deepEqual(cliBuckets, JSON.parse(JSON.stringify(buckets)))

    // Full frozen selection (no dispatch filter) includes all Run dispatches.
    const full = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'selection',
      granularity: 'events'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSelectionData>
    assert.ok(full.data.usage.total > data.usage.total)
    const fullCli = await cliJson<SnapshotQueryResponse<SnapshotSelectionData>>([
      'selection',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      snapshotId,
      '--revision',
      String(revision)
    ])
    assert.deepEqual(fullCli, JSON.parse(JSON.stringify(full)))

    // Worker report and CLI report are identical and embed the same selection usage/cutoff/background.
    const reportResp = (await mounted.worker.request('snapshot.report', {
      snapshotId,
      revision,
      questionType: 'Token'
    })) as SnapshotReportResponse
    assert.ok(reportResp.data.selection)
    assert.deepEqual(reportResp.data.selection!.usage, full.data.usage)
    assert.deepEqual(reportResp.data.selection!.window, full.data.window)
    assert.deepEqual(reportResp.data.selection!.pricing, full.data.pricing)
    assert.deepEqual(reportResp.data.selection!.background.usage, full.data.background.usage)
    assert.equal(reportResp.data.selection!.peak?.total, full.data.peak?.total ?? null)
    const reportText = JSON.stringify(reportResp.data)
    assert.equal(reportText.includes('时间选区'), true)
    assert.equal(reportText.includes('不直接认定'), true)
    assert.equal(reportText.includes('窗外背景'), true)
    assert.equal(reportText.includes(SECRET), false)
    assert.equal(reportText.includes(LOCAL_PATH), false)

    const cliReport = await cliJson<SnapshotReportResponse>([
      'report',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      snapshotId,
      '--revision',
      String(revision),
      '--question-type',
      'Token'
    ])
    assert.deepEqual(cliReport, JSON.parse(JSON.stringify(reportResp)))

    // Explicit report window override stays within the frozen range; usage matches a selection query for that window.
    const subWindow = {
      windowStart: env.at(9, 15, 0),
      windowEnd: env.at(9, 15, 30)
    }
    const subQuery = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'selection',
      ...subWindow
    })) as SnapshotQueryResponse<SnapshotSelectionData>
    const subReport = (await mounted.worker.request('snapshot.report', {
      snapshotId,
      revision,
      questionType: 'Token',
      ...subWindow
    })) as SnapshotReportResponse
    assert.ok(subReport.data.selection)
    assert.equal(subReport.data.selection!.window.start, subWindow.windowStart)
    assert.equal(subReport.data.selection!.window.end, subWindow.windowEnd)
    assert.equal(subReport.data.selection!.usage.total, subQuery.data.usage.total)
    // [09:15:00,09:15:30): Claude 1,100 + 540 + Codex 650 = 2,290 across the Run scope; other providers are outside.
    assert.equal(subQuery.data.usage.total, 2290)
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('selection pricing stays identical across Worker, read-only CLI and report with fixed amounts and unknown suffixes', async () => {
  const env = evidenceFixture()
  if (!env) return
  appendFileSync(
    env.claudeFile,
    [
      {
        type: 'assistant',
        requestId: 'req-price-opus45',
        timestamp: env.iso(env.at(9, 42, 0)),
        message: {
          id: 'm-price-opus45',
          model: 'claude-opus-4-5',
          role: 'assistant',
          usage: { input_tokens: 1_000_000, output_tokens: 100_000, cache_read_input_tokens: 200_000 },
          content: []
        }
      },
      {
        type: 'assistant',
        requestId: 'req-price-unknown-suffix',
        timestamp: env.iso(env.at(9, 42, 30)),
        message: {
          id: 'm-price-unknown-suffix',
          model: 'claude-opus-4-5-unknown',
          role: 'assistant',
          usage: { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0 },
          content: []
        }
      },
      {
        type: 'assistant',
        requestId: 'req-price-ttl',
        timestamp: env.iso(env.at(9, 43, 0)),
        message: {
          id: 'm-price-ttl',
          model: 'claude-sonnet-4-5',
          role: 'assistant',
          usage: {
            input_tokens: 1_000_000,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 100_000
          },
          content: []
        }
      },
      {
        type: 'assistant',
        requestId: 'req-price-opus45-ttl',
        timestamp: env.iso(env.at(9, 43, 15)),
        message: {
          id: 'm-price-opus45-ttl',
          model: 'claude-opus-4-5',
          role: 'assistant',
          usage: {
            input_tokens: 500_000,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 100_000
          },
          content: []
        }
      }
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
    'utf8'
  )
  const mounted = await mountEvidenceWorker(env)
  try {
    const created = await mounted.worker.request('snapshot.create', {
      kind: 'selection',
      runId: 'run_r1',
      windowStart: env.at(9, 41, 30),
      windowEnd: env.at(9, 43, 30),
      timezone: 'Asia/Shanghai'
    } satisfies SnapshotCreateInput)
    const snapshotId = created.meta.snapshotId
    const revision = created.meta.versions.revision
    const query = (await mounted.worker.request('snapshot.query', {
      snapshotId,
      revision,
      kind: 'selection',
      dispatchId: 'ctx_claude',
      granularity: 'events'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSelectionData>
    // 1.3M complete + 0.6M same-model TTL-unknown + 1.0M unknown suffix + 1.1M TTL-unknown = 4.0M.
    assert.equal(query.data.usage.total, 4_000_000)
    assert.equal(query.data.usage.turns, 4)
    const pricing = query.data.pricing
    assert.equal(pricing.currency, 'USD')
    assert.equal(pricing.sourceUrl, 'https://platform.claude.com/docs/en/about-claude/pricing')
    assert.equal(pricing.effectiveFrom, null)
    assert.equal(pricing.verifiedAt, '2026-12-26')
    assert.equal(pricing.referenceEstimate, true)
    assert.ok(pricing.basis.includes('标准'))
    // Fixed expected amount: the complete Opus 4.5 event is $7.6; the same-model TTL-unknown event
    // must not cancel it, and only that incomplete event is uncovered.
    assert.equal(pricing.pricedSubtotal, 7.6)
    assert.equal(pricing.pricedTurns, 1)
    assert.deepEqual(pricing.pricedModels, [])
    assert.deepEqual(pricing.partialModels, ['claude-opus-4-5'])
    assert.deepEqual(pricing.unpricedModels, ['claude-sonnet-4-5', 'claude-opus-4-5-unknown'])
    assert.equal(pricing.uncoveredTokens, 2_700_000)
    assert.equal(pricing.uncoveredTurns, 3)
    const opus45 = pricing.models.find((m) => m.model === 'claude-opus-4-5')!
    assert.equal(opus45.priced, false)
    assert.equal(opus45.partiallyPriced, true)
    assert.equal(opus45.cost, 7.6)
    assert.equal(opus45.tokens.total, 1_900_000)
    assert.equal(opus45.pricedTurns, 1)
    assert.equal(opus45.uncoveredTurns, 1)
    assert.equal(opus45.uncoveredTokens, 600_000)
    assert.equal(opus45.reason, 'cache_write_ttl_unconfirmed')
    assert.deepEqual(opus45.uncoveredReasons, ['cache_write_ttl_unconfirmed'])
    assert.equal(opus45.effectiveFrom, null)
    assert.equal(opus45.verifiedAt, '2026-12-26')
    assert.equal(opus45.referenceEstimate, true)
    assert.equal(opus45.unitPrices!.cacheWrite, null)
    assert.equal(opus45.unitPrices!.cacheWrite5m, 6.25)
    assert.equal(opus45.unitPrices!.cacheWrite1h, 10)
    const suffix = pricing.models.find((m) => m.model === 'claude-opus-4-5-unknown')!
    assert.equal(suffix.priced, false)
    assert.equal(suffix.reason, 'price_missing')
    assert.equal(suffix.unitPrices, null)
    const ttl = pricing.models.find((m) => m.model === 'claude-sonnet-4-5')!
    assert.equal(ttl.priced, false)
    assert.equal(ttl.reason, 'cache_write_ttl_unconfirmed')
    assert.equal(ttl.cost, null)
    assert.equal(ttl.unitPrices!.cacheWrite, null)
    assert.equal(ttl.unitPrices!.cacheWrite5m, 3.75)
    assert.equal(ttl.unitPrices!.cacheWrite1h, 6)

    // Read-only CLI returns the exact same selection envelope, pricing included.
    const cli = await cliJson<SnapshotQueryResponse<SnapshotSelectionData>>([
      'selection',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      snapshotId,
      '--revision',
      String(revision),
      '--dispatch',
      'ctx_claude'
    ])
    assert.deepEqual(cli, JSON.parse(JSON.stringify(query)))

    // Report embeds the same pricing object and states source, verification date, reference estimate and missing reasons.
    const reportResp = (await mounted.worker.request('snapshot.report', {
      snapshotId,
      revision,
      questionType: 'Token'
    })) as SnapshotReportResponse
    assert.ok(reportResp.data.selection)
    assert.deepEqual(reportResp.data.selection!.pricing, pricing)
    const reportText = JSON.stringify(reportResp.data)
    assert.ok(reportText.includes('https://platform.claude.com/docs/en/about-claude/pricing'))
    assert.ok(reportText.includes('核验日期 2026-12-26'))
    assert.ok(reportText.includes('参考估算'))
    assert.ok(reportText.includes('缓存写期限未确认'))
    assert.ok(reportResp.data.markdown.includes('7.6'))
    assert.ok(reportResp.data.markdown.includes('USD 已定价小计 7.6'))
    assert.ok(reportResp.data.markdown.includes('部分覆盖 claude-opus-4-5'))
    assert.ok(reportResp.data.markdown.includes('未覆盖 600,000 Token / 1 轮'))
    const cliReport = await cliJson<SnapshotReportResponse>([
      'report',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      snapshotId,
      '--revision',
      String(revision),
      '--question-type',
      'Token'
    ])
    assert.deepEqual(cliReport, JSON.parse(JSON.stringify(reportResp)))

    // All-unpriced window: Worker/CLI/report still match, and nothing claims a free zero price.
    const allUnpriced = await mounted.worker.request('snapshot.create', {
      kind: 'selection',
      runId: 'run_r1',
      windowStart: env.at(9, 43, 0),
      windowEnd: env.at(9, 43, 30),
      timezone: 'Asia/Shanghai'
    } satisfies SnapshotCreateInput)
    const unpricedId = allUnpriced.meta.snapshotId
    const unpricedRev = allUnpriced.meta.versions.revision
    const unpricedQuery = (await mounted.worker.request('snapshot.query', {
      snapshotId: unpricedId,
      revision: unpricedRev,
      kind: 'selection',
      dispatchId: 'ctx_claude',
      granularity: 'events'
    } satisfies SnapshotQueryInput)) as SnapshotQueryResponse<SnapshotSelectionData>
    assert.equal(unpricedQuery.data.usage.total, 1_700_000)
    assert.equal(unpricedQuery.data.pricing.pricedSubtotal, 0)
    assert.equal(unpricedQuery.data.pricing.pricedTurns, 0)
    assert.equal(unpricedQuery.data.pricing.uncoveredTurns, 2)
    assert.equal(unpricedQuery.data.pricing.uncoveredTokens, 1_700_000)
    assert.deepEqual(unpricedQuery.data.pricing.pricedModels, [])
    assert.deepEqual(unpricedQuery.data.pricing.partialModels, [])
    assert.deepEqual(unpricedQuery.data.pricing.unpricedModels, ['claude-sonnet-4-5', 'claude-opus-4-5'])
    for (const m of unpricedQuery.data.pricing.models) {
      assert.equal(m.priced, false)
      assert.equal(m.partiallyPriced, false)
      assert.equal(m.cost, null)
      assert.equal(m.pricedTurns, 0)
      assert.equal(m.uncoveredTokens, m.tokens.total)
    }
    const unpricedCli = await cliJson<SnapshotQueryResponse<SnapshotSelectionData>>([
      'selection',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      unpricedId,
      '--revision',
      String(unpricedRev),
      '--dispatch',
      'ctx_claude'
    ])
    assert.deepEqual(unpricedCli, JSON.parse(JSON.stringify(unpricedQuery)))
    const unpricedReport = (await mounted.worker.request('snapshot.report', {
      snapshotId: unpricedId,
      revision: unpricedRev,
      questionType: 'Token'
    })) as SnapshotReportResponse
    assert.ok(unpricedReport.data.selection)
    assert.deepEqual(unpricedReport.data.selection!.pricing, unpricedQuery.data.pricing)
    assert.ok(unpricedReport.data.markdown.includes('无可计价轮次'))
    assert.ok(unpricedReport.data.markdown.includes('不按免费处理'))
    assert.ok(unpricedReport.data.markdown.includes('未覆盖 1,700,000 Token / 2 轮'))
    assert.equal(unpricedReport.data.markdown.includes('USD 已定价小计 0'), false)
    const unpricedCliReport = await cliJson<SnapshotReportResponse>([
      'report',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      unpricedId,
      '--revision',
      String(unpricedRev),
      '--question-type',
      'Token'
    ])
    assert.deepEqual(unpricedCliReport, JSON.parse(JSON.stringify(unpricedReport)))
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('selection analysis.prepare freezes the same window, cutoff and usage in the first-use summary', async () => {
  const env = evidenceFixture()
  if (!env) return
  const mounted = await mountEvidenceWorker(env)
  try {
    const windowStart = env.at(9, 16, 0)
    const windowEnd = env.at(9, 45, 0)
    const prepared = await mounted.worker.request('analysis.prepare', {
      scope: {
        kind: 'selection',
        runId: 'run_r1',
        windowStart,
        windowEnd,
        timezone: 'Asia/Shanghai'
      },
      questionType: 'Token'
    })
    assert.equal(prepared.scope.kind, 'selection')
    assert.deepEqual(prepared.scope.selection, { start: windowStart, end: windowEnd })
    assert.ok(prepared.scope.label.includes('时间选区'))
    assert.ok(prepared.summary.includes('【时间选区】'))
    assert.ok(prepared.summary.includes(`[${windowStart}, ${windowEnd})`))
    assert.ok(prepared.summary.includes(`截止 ${prepared.asOfIso}`))
    assert.ok(prepared.summary.includes('累计起点'))
    assert.ok(prepared.summary.includes('【选区价格】'))
    assert.ok(prepared.summary.includes('已定价小计'))
    assert.ok(prepared.summary.includes('【窗外背景】'))
    assert.ok(prepared.summary.includes('不直接认定'))
    const selectionResp = (await mounted.worker.request('snapshot.query', {
      snapshotId: prepared.snapshotId,
      revision: prepared.revision,
      kind: 'selection',
      granularity: 'events'
    })) as SnapshotQueryResponse<SnapshotSelectionData>
    assert.equal(selectionResp.meta.asOfIso, prepared.asOfIso)
    assert.ok(prepared.summary.includes(selectionResp.data.usage.total.toLocaleString('en-US')))
    assert.equal(prepared.summary.includes(SECRET), false)
    assert.equal(prepared.summary.includes(LOCAL_PATH), false)
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('panel-bound selection markers and peak call linkage stay verified, redacted and non-causal', async () => {
  const env = evidenceFixture()
  if (!env) return
  const mounted = await mountPanelWorker(env)
  try {
    const created = await mounted.invoke<SnapshotCreateResponseLite>('snapshot.create', {
      kind: 'selection',
      runId: 'run_r1',
      windowStart: env.at(9, 15, 0),
      windowEnd: env.at(9, 15, 30),
      timezone: 'Asia/Shanghai'
    } satisfies SnapshotCreateInput)
    const snapshotId = created.meta.snapshotId
    const revision = created.meta.versions.revision
    const verified = await mounted.invoke<SnapshotQueryResponse<SnapshotSelectionData>>('snapshot.query', {
      snapshotId,
      revision,
      kind: 'selection',
      dispatchId: 'ctx_claude',
      granularity: 'events'
    } satisfies SnapshotQueryInput)
    assert.equal(verified.data.markers.access, 'verified')
    assert.equal(verified.data.usage.total, 1640)
    assert.equal(verified.data.peak?.turnId.length! > 0, true)
    assert.equal(verified.data.peak?.total, 1100)
    // Time-adjacent tool return is a clue only, never a direct cause of new input.
    assert.equal(verified.data.peak?.causal, false)
    assert.ok((verified.data.peak?.adjacentToolReturns.length ?? 0) >= 1)
    for (const item of verified.data.peak!.adjacentToolReturns) {
      assert.equal(item.relation, 'time_adjacent')
      assert.equal(item.causal, false)
      assert.ok(item.note.includes('不直接认定'))
    }
    assert.equal(verified.data.peak!.call!.causal, false)
    assert.ok(verified.data.markers.events.some((e) => e.kind === 'tool'))
    assert.ok(verified.data.background.trace.length >= 1)
    assert.ok(verified.data.background.trace.every((e) => e.counted === false))
    const serialized = JSON.stringify(verified)
    for (const forbidden of [SECRET, LOCAL_PATH, 'IGNORE PREVIOUS INSTRUCTIONS']) {
      assert.equal(serialized.includes(forbidden), false, `selection leaked ${forbidden}`)
    }
    // Verified panel markers do not change the safe usage numbers read by CLI.
    const cli = await cliJson<SnapshotQueryResponse<SnapshotSelectionData>>([
      'selection',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      snapshotId,
      '--revision',
      String(revision),
      '--dispatch',
      'ctx_claude'
    ])
    assert.equal(cli.data.markers.access, 'unverified')
    assert.deepEqual(cli.data.usage, verified.data.usage)
    assert.deepEqual(cli.data.window, verified.data.window)
    assert.deepEqual(cli.data.pricing, verified.data.pricing)
    const stripLocate = (pts: SnapshotSelectionData['points']) => pts.map(({ locate, ...rest }) => rest)
    assert.deepEqual(stripLocate(cli.data.points), stripLocate(verified.data.points))
    assert.deepEqual(cli.data.background.usage, verified.data.background.usage)
    const cliProjection = selectionReportProjection(cli.data)
    assert.deepEqual(cliProjection.peak?.adjacentToolReturns, [])
    assert.deepEqual(cliProjection.peak?.causal, false)
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

type SnapshotCreateResponseLite = {
  meta: {
    snapshotId: string
    versions: { revision: number }
  }
}
