import { strict as assert } from 'node:assert'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  SnapshotCreateInput,
  SnapshotEvidenceData,
  SnapshotEvidenceTrustPort,
  SnapshotQueryInput,
  SnapshotQueryResponse,
  SnapshotReportResponse,
  SnapshotSequenceData,
  SnapshotTraceData,
  SnapshotWaterfallData
} from '../src/protocol.ts'
import { createWorkerRuntime, type WorkerRuntimeController } from '../src/worker.ts'
import {
  CLAUDE_OUTPUT_BODY,
  CODEX_OUTPUT_BODY,
  LOCAL_PATH,
  SECRET,
  TOKEN,
  evidenceFixture,
  getSqlite,
  mountEvidenceWorker,
  runCli,
  type EvidenceFixture
} from './evidenceHarness.ts'

const VALID_PANEL_CALLER = { panel: 'spec-dag' } as const
const FIXED_NOW_MS = Date.UTC(2026, 11, 25, 9, 50, 0)

type TestClock = { setTime(epochMs: number): void; restore(): void }

function pinTestClock(epochMs: number): TestClock {
  const originalNow = Date.now
  let current = epochMs
  Date.now = () => current
  return {
    setTime(next) {
      current = next
    },
    restore() {
      Date.now = originalNow
    }
  }
}

type Handler = (input: unknown, context: unknown) => unknown

function panelContext(
  id: string,
  surface: 'panel' | 'editor' = 'panel',
  contributionId?: string
): { panel: { id: string; surface: 'panel' | 'editor'; contributionId: string }; signal: AbortSignal } {
  return {
    panel: {
      id,
      surface,
      contributionId: contributionId ?? (surface === 'panel' ? 'spec-dag' : 'spec-dag-tab')
    },
    signal: new AbortController().signal
  }
}

type Deferred = { promise: Promise<void>; resolve: () => void }

// Promise.withResolvers is newer than the plugin's compiled TS lib target.
function createDeferred(): Deferred {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

type AsyncBarrier = {
  arm(): { hit: Promise<void>; release: () => void }
  wrapSettings(settings: OrcaWorkerApi['settings']): OrcaWorkerApi['settings']
}

function createAsyncBarrier(): AsyncBarrier {
  let pending: { markHit: () => void; waitRelease: Promise<void> } | null = null
  return {
    arm() {
      const hit = createDeferred()
      const release = createDeferred()
      pending = { markHit: hit.resolve, waitRelease: release.promise }
      return { hit: hit.promise, release: release.resolve }
    },
    wrapSettings(settings) {
      const gatedGet = async (key?: string) => {
        const gate = pending
        if (gate) {
          pending = null
          gate.markHit()
          await gate.waitRelease
        }
        return key === undefined ? settings.get() : settings.get(key)
      }
      return {
        ...settings,
        // SettingsApi overloads get() and get(key); the gated implementation handles both.
        get: gatedGet as OrcaWorkerApi['settings']['get']
      }
    }
  }
}

function readSnapshotCount(env: EvidenceFixture): number {
  const dbPath = join(env.indexDir, 'specdag-index.sqlite')
  if (!existsSync(dbPath)) return 0
  const sqlite = getSqlite()
  assert.ok(sqlite)
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
  try {
    const row = db.prepare('SELECT COUNT(*) AS c FROM snapshots').get()
    return Number(row?.c ?? 0)
  } finally {
    db.close()
  }
}

async function mountContextWorker(
  env: EvidenceFixture,
  options?: { evidenceTrust?: SnapshotEvidenceTrustPort | null; asyncBarrier?: AsyncBarrier }
) {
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
        settings: options?.asyncBarrier ? options.asyncBarrier.wrapSettings(orca.settings) : orca.settings,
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
        evidenceTrust: options?.evidenceTrust ?? null,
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
  async function invoke<T>(name: string, input?: unknown, context?: unknown): Promise<T> {
    const handler = handlers.get(name)
    assert.ok(handler, `missing handler ${name}`)
    return (await handler(input, context)) as T
  }
  return { worker, host, runtimeHolder, handlers, invoke }
}

test('creator panel reads verified waterfall and sequence projections from its own snapshot while trace/evidence/report stay restricted', async () => {
  const env = evidenceFixture()
  if (!env) return
  const mounted = await mountEvidenceWorker(env)
  try {
    const created = await mounted.worker.request(
      'snapshot.create',
      {
        kind: 'run',
        runId: 'run_r1',
        timezone: 'Asia/Shanghai'
      } satisfies SnapshotCreateInput,
      VALID_PANEL_CALLER
    )
    const snapshotId = created.meta.snapshotId
    const revision = created.meta.versions.revision

    const waterfall = (await mounted.worker.request(
      'snapshot.query',
      {
        snapshotId,
        revision,
        kind: 'waterfall',
        dispatchId: 'ctx_claude'
      } satisfies SnapshotQueryInput,
      VALID_PANEL_CALLER
    )) as SnapshotQueryResponse<SnapshotWaterfallData>
    assert.equal(waterfall.kind, 'waterfall')
    assert.equal(waterfall.data.access, 'verified')
    assert.ok(waterfall.data.rows.length > 0)
    assert.ok(waterfall.data.agents.length > 0)

    const sequence = (await mounted.worker.request(
      'snapshot.query',
      {
        snapshotId,
        revision,
        kind: 'sequence'
      } satisfies SnapshotQueryInput,
      VALID_PANEL_CALLER
    )) as SnapshotQueryResponse<SnapshotSequenceData>
    assert.equal(sequence.kind, 'sequence')
    assert.equal(sequence.data.access, 'verified')
    assert.ok(sequence.data.events.length > 0)

    const serialized = JSON.stringify([waterfall, sequence])
    for (const forbidden of [
      SECRET,
      TOKEN,
      LOCAL_PATH,
      CLAUDE_OUTPUT_BODY,
      CODEX_OUTPUT_BODY,
      'IGNORE PREVIOUS INSTRUCTIONS'
    ]) {
      assert.equal(serialized.includes(forbidden), false, `panel projection leaked ${forbidden}`)
    }

    // Trace and evidence body remain unavailable even to the bound creator panel.
    const trace = (await mounted.worker.request(
      'snapshot.query',
      {
        snapshotId,
        revision,
        kind: 'trace'
      } satisfies SnapshotQueryInput,
      VALID_PANEL_CALLER
    )) as SnapshotQueryResponse<SnapshotTraceData>
    assert.equal(trace.data.access, 'unverified')
    assert.equal(trace.data.events.length, 0)
    assert.ok(trace.data.gaps.some((g) => g.code === 'panel_operation_not_allowed'))

    const evidence = (await mounted.worker.request(
      'snapshot.query',
      {
        snapshotId,
        revision,
        kind: 'evidence',
        ref: 'ev-forged',
        selection: { dispatchId: 'ctx_claude' }
      } satisfies SnapshotQueryInput,
      VALID_PANEL_CALLER
    )) as SnapshotQueryResponse<SnapshotEvidenceData>
    assert.equal(evidence.data.status, 'denied')
    assert.equal(evidence.data.snippet, null)
    assert.equal(evidence.data.reason, 'panel_operation_not_allowed')

    const report = (await mounted.worker.request(
      'snapshot.report',
      {
        snapshotId,
        revision,
        questionType: '综合复盘'
      },
      VALID_PANEL_CALLER
    )) as SnapshotReportResponse
    assert.equal(report.kind, 'report')
    assert.ok(report.data.gaps.some((g) => g.code === 'host_verification_unavailable'))

    // Standalone CLI stays unverified even for a snapshot created by a valid plugin panel.
    for (const cliKind of ['waterfall', 'sequence'] as const) {
      const cliArgs = [
        cliKind,
        '--index-dir',
        env.indexDir,
        '--snapshot',
        snapshotId,
        '--revision',
        String(revision)
      ]
      if (cliKind === 'waterfall') cliArgs.push('--dispatch', 'ctx_claude')
      const cli = await runCli(cliArgs)
      assert.equal(cli.code, 0, cli.stderr || cli.stdout)
      const parsed = JSON.parse(cli.stdout) as SnapshotQueryResponse<
        SnapshotWaterfallData | SnapshotSequenceData
      >
      assert.equal(parsed.data.access, 'unverified')
      assert.equal('rows' in parsed.data ? parsed.data.rows.length : parsed.data.events.length, 0)
      assert.ok(parsed.data.gaps.some((g) => g.code === 'host_verification_unavailable'))
    }
    const cliReport = await runCli([
      'report',
      '--index-dir',
      env.indexDir,
      '--snapshot',
      snapshotId,
      '--revision',
      String(revision)
    ])
    assert.equal(cliReport.code, 0, cliReport.stderr || cliReport.stdout)
    const cliReportJson = JSON.parse(cliReport.stdout) as SnapshotReportResponse
    assert.ok(cliReportJson.data.gaps.some((g) => g.code === 'host_verification_unavailable'))
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

const RUN_SCOPE: SnapshotCreateInput = {
  kind: 'run',
  runId: 'run_r1',
  timezone: 'Asia/Shanghai'
}

test('creator panel binding rejects other panel instances, invalid surface/contribution pairs, missing context and forged payload identity', async () => {
  const env = evidenceFixture()
  if (!env) return
  const mounted = await mountContextWorker(env)
  try {
    const ctxA = panelContext('panel-A')
    const ctxB = panelContext('panel-B')
    const editorCtx = panelContext('editor-A', 'editor', 'spec-dag-tab')
    const created = await mounted.invoke<{ meta: { snapshotId: string; versions: { revision: number } } }>(
      'snapshot.create',
      RUN_SCOPE,
      ctxA
    )
    const snapshotId = created.meta.snapshotId
    const revision = created.meta.versions.revision
    const waterfallInput: SnapshotQueryInput = {
      snapshotId,
      revision,
      kind: 'waterfall',
      dispatchId: 'ctx_claude'
    }
    const sequenceInput: SnapshotQueryInput = { snapshotId, revision, kind: 'sequence' }

    const samePanelWf = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      waterfallInput,
      ctxA
    )
    assert.equal(samePanelWf.data.access, 'verified')
    assert.ok(samePanelWf.data.rows.length > 0)
    const samePanelSeq = await mounted.invoke<SnapshotQueryResponse<SnapshotSequenceData>>(
      'snapshot.query',
      sequenceInput,
      ctxA
    )
    assert.equal(samePanelSeq.data.access, 'verified')
    assert.ok(samePanelSeq.data.events.length > 0)

    // Another instance of the same contribution is not the creator.
    for (const input of [waterfallInput, sequenceInput]) {
      const other = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData | SnapshotSequenceData>>(
        'snapshot.query',
        input,
        ctxB
      )
      assert.equal(other.data.access, 'unverified')
      assert.equal('rows' in other.data ? other.data.rows.length : other.data.events.length, 0)
      assert.ok(other.data.gaps.some((g) => g.code === 'caller_not_attested'))
    }

    // The editor surface with its own contribution is a separate valid binding domain.
    const editorCreated = await mounted.invoke<{ meta: { snapshotId: string; versions: { revision: number } } }>(
      'snapshot.create',
      RUN_SCOPE,
      editorCtx
    )
    const editorWf = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      {
        snapshotId: editorCreated.meta.snapshotId,
        revision: editorCreated.meta.versions.revision,
        kind: 'waterfall',
        dispatchId: 'ctx_claude'
      },
      editorCtx
    )
    assert.equal(editorWf.data.access, 'verified')
    const editorAsPanel = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      {
        snapshotId: editorCreated.meta.snapshotId,
        revision: editorCreated.meta.versions.revision,
        kind: 'waterfall',
        dispatchId: 'ctx_claude'
      },
      panelContext('editor-A', 'panel', 'spec-dag')
    )
    assert.equal(editorAsPanel.data.access, 'unverified')
    assert.ok(editorAsPanel.data.gaps.some((g) => g.code === 'caller_not_attested'))

    const invalidContexts: unknown[] = [
      undefined,
      {},
      { panel: undefined },
      { panel: { surface: 'panel', contributionId: 'spec-dag' } },
      { panel: { id: '   ', surface: 'panel', contributionId: 'spec-dag' } },
      panelContext('panel-A', 'panel', 'spec-dag-tab'),
      panelContext('panel-A', 'editor', 'spec-dag'),
      panelContext('panel-A', 'panel', 'panel'),
      { panel: { id: 'panel-A', surface: 'sidebar', contributionId: 'spec-dag' } }
    ]
    for (const context of invalidContexts) {
      const res = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
        'snapshot.query',
        waterfallInput,
        context
      )
      assert.equal(res.data.access, 'unverified')
      assert.equal(res.data.rows.length, 0)
      assert.ok(res.data.gaps.some((g) => g.code === 'caller_not_attested'))
    }

    // Forged identity fields in the request body are ignored; only host context decides.
    const forgedBody = {
      ...waterfallInput,
      panelId: 'panel-B',
      surface: 'panel',
      contributionId: 'spec-dag',
      caller: { panelId: 'panel-B', surface: 'panel', contributionId: 'spec-dag' },
      requesterSessionId: 'analysis-1',
      analysisId: 'analysis-1',
      authorizedSessionId: 'analysis-1'
    } as unknown as SnapshotQueryInput
    const forgedFromB = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      forgedBody,
      ctxB
    )
    assert.equal(forgedFromB.data.access, 'unverified')
    assert.equal(forgedFromB.data.rows.length, 0)
    const forgedWithoutContext = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      forgedBody,
      undefined
    )
    assert.equal(forgedWithoutContext.data.access, 'unverified')
    assert.equal(forgedWithoutContext.data.rows.length, 0)

    const forgedCreate = await mounted.invoke<{ meta: { snapshotId: string; versions: { revision: number } } }>(
      'snapshot.create',
      { ...RUN_SCOPE, panelId: 'panel-A', caller: { panelId: 'panel-A' } },
      ctxB
    )
    const boundToBCreatedByA = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      {
        snapshotId: forgedCreate.meta.snapshotId,
        revision: forgedCreate.meta.versions.revision,
        kind: 'waterfall',
        dispatchId: 'ctx_claude'
      },
      ctxA
    )
    assert.equal(boundToBCreatedByA.data.access, 'unverified')
    assert.ok(boundToBCreatedByA.data.gaps.some((g) => g.code === 'caller_not_attested'))

    // A snapshot created without a valid host panel context has no binding.
    const unbound = await mounted.invoke<{ meta: { snapshotId: string; versions: { revision: number } } }>(
      'snapshot.create',
      RUN_SCOPE,
      undefined
    )
    const unboundQuery = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      {
        snapshotId: unbound.meta.snapshotId,
        revision: unbound.meta.versions.revision,
        kind: 'waterfall',
        dispatchId: 'ctx_claude'
      },
      ctxA
    )
    assert.equal(unboundQuery.data.access, 'unverified')
    assert.equal(unboundQuery.data.rows.length, 0)
    assert.ok(unboundQuery.data.gaps.some((g) => g.code === 'panel_not_bound'))

    // Out-of-scope filters on a dispatch snapshot are refused, not merely reported as missing.
    const dispatchSnap = await mounted.invoke<{ meta: { snapshotId: string; versions: { revision: number } } }>(
      'snapshot.create',
      { kind: 'dispatch', runId: 'run_r1', dispatchId: 'ctx_claude', timezone: 'Asia/Shanghai' },
      ctxA
    )
    const inScopeWf = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      {
        snapshotId: dispatchSnap.meta.snapshotId,
        revision: dispatchSnap.meta.versions.revision,
        kind: 'waterfall',
        dispatchId: 'ctx_claude'
      },
      ctxA
    )
    assert.equal(inScopeWf.data.access, 'verified')
    const outOfScopeWf = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      {
        snapshotId: dispatchSnap.meta.snapshotId,
        revision: dispatchSnap.meta.versions.revision,
        kind: 'waterfall',
        dispatchId: 'ctx_codex'
      },
      ctxA
    )
    assert.equal(outOfScopeWf.data.access, 'unverified')
    assert.equal(outOfScopeWf.data.rows.length, 0)
    assert.ok(outOfScopeWf.data.gaps.some((g) => g.code === 'scope_binding_mismatch'))
    const outOfScopeSeq = await mounted.invoke<SnapshotQueryResponse<SnapshotSequenceData>>(
      'snapshot.query',
      {
        snapshotId: dispatchSnap.meta.snapshotId,
        revision: dispatchSnap.meta.versions.revision,
        kind: 'sequence',
        dispatchId: 'ctx_codex'
      },
      ctxA
    )
    assert.equal(outOfScopeSeq.data.access, 'unverified')
    assert.equal(outOfScopeSeq.data.events.length, 0)
    assert.ok(outOfScopeSeq.data.gaps.some((g) => g.code === 'scope_binding_mismatch'))

    // The readable index never stores panel instance bindings.
    const rawIndex = readFileSync(join(env.indexDir, 'specdag-index.sqlite'), 'utf8')
    for (const marker of ['panel-A', 'panel-B', 'editor-A', 'creator-panel-binding']) {
      assert.equal(rawIndex.includes(marker), false, `index must not persist panel binding ${marker}`)
    }
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('creator panel binding fails closed on stale versions, tampered scope/dataVersion, panel close, rebuild and worker restart', async () => {
  const env = evidenceFixture()
  if (!env) return
  let mounted = await mountContextWorker(env)
  // Pin the test clock so asOf/dataVersion stay fixed and the rebuild-recreated snapshot
  // keeps the same deterministic snapshotId even if a real second boundary passes.
  const clock = pinTestClock(FIXED_NOW_MS)
  try {
    const ctxA = panelContext('panel-A')
    const ctxB = panelContext('panel-B')
    const created = await mounted.invoke<{ meta: { snapshotId: string; versions: { revision: number } } }>(
      'snapshot.create',
      RUN_SCOPE,
      ctxA
    )
    const snapshotId = created.meta.snapshotId
    const revision = created.meta.versions.revision
    const wfInput: SnapshotQueryInput = {
      snapshotId,
      revision,
      kind: 'waterfall',
      dispatchId: 'ctx_claude'
    }
    const seqInput: SnapshotQueryInput = { snapshotId, revision, kind: 'sequence' }

    // Stale revision is refused before any trust decision.
    await assert.rejects(
      () =>
        mounted.invoke('snapshot.query', { ...wfInput, revision: revision + 1 }, ctxA) as Promise<unknown>,
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'snapshot_version_mismatch'
    )

    // A second bound snapshot survives closing a different panel, and dies with its own panel.
    const createdB = await mounted.invoke<{ meta: { snapshotId: string; versions: { revision: number } } }>(
      'snapshot.create',
      RUN_SCOPE,
      ctxB
    )
    await mounted.invoke('panel.bye', {}, ctxA)
    const afterA = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>('snapshot.query', wfInput, ctxA)
    assert.equal(afterA.data.access, 'unverified')
    assert.equal(afterA.data.rows.length, 0)
    assert.ok(afterA.data.gaps.some((g) => g.code === 'panel_not_bound'))
    const stillB = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      {
        snapshotId: createdB.meta.snapshotId,
        revision: createdB.meta.versions.revision,
        kind: 'waterfall',
        dispatchId: 'ctx_claude'
      },
      ctxB
    )
    assert.equal(stillB.data.access, 'verified')
    // panel.bye without a panel id clears every binding.
    await mounted.invoke('panel.bye', {}, undefined)
    const afterAll = await mounted.invoke<SnapshotQueryResponse<SnapshotSequenceData>>(
      'snapshot.query',
      {
        snapshotId: createdB.meta.snapshotId,
        revision: createdB.meta.versions.revision,
        kind: 'sequence'
      },
      ctxB
    )
    assert.equal(afterAll.data.access, 'unverified')
    assert.ok(afterAll.data.gaps.some((g) => g.code === 'panel_not_bound'))

    // Rebuilding the index clears in-memory bindings too; a new snapshot reusing the same id
    // without a valid creator context must not inherit the old binding.
    await mounted.invoke('snapshot.rebuild', {}, ctxA)
    const freshA = await mounted.invoke<{ meta: { snapshotId: string; versions: { revision: number } } }>(
      'snapshot.create',
      RUN_SCOPE,
      ctxA
    )
    const liveBeforeRebuild = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      {
        snapshotId: freshA.meta.snapshotId,
        revision: freshA.meta.versions.revision,
        kind: 'waterfall',
        dispatchId: 'ctx_claude'
      },
      ctxA
    )
    assert.equal(liveBeforeRebuild.data.access, 'verified')
    await mounted.invoke('snapshot.rebuild', {}, ctxA)
    const recreatedUnbound = await mounted.invoke<{ meta: { snapshotId: string; versions: { revision: number } } }>(
      'snapshot.create',
      RUN_SCOPE,
      undefined
    )
    assert.equal(recreatedUnbound.meta.snapshotId, freshA.meta.snapshotId)
    const afterRebuild = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      {
        snapshotId: recreatedUnbound.meta.snapshotId,
        revision: recreatedUnbound.meta.versions.revision,
        kind: 'waterfall',
        dispatchId: 'ctx_claude'
      },
      ctxA
    )
    assert.equal(afterRebuild.data.access, 'unverified')
    assert.equal(afterRebuild.data.rows.length, 0)
    assert.ok(afterRebuild.data.gaps.some((g) => g.code === 'panel_not_bound'))

    // Worker restart loses bindings: same snapshot still exists in the index, panel is unbound.
    const beforeRestart = await mounted.invoke<{ meta: { snapshotId: string; versions: { revision: number } } }>(
      'snapshot.create',
      RUN_SCOPE,
      ctxA
    )
    const restartWf: SnapshotQueryInput = {
      snapshotId: beforeRestart.meta.snapshotId,
      revision: beforeRestart.meta.versions.revision,
      kind: 'waterfall',
      dispatchId: 'ctx_claude'
    }
    const live = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      restartWf,
      ctxA
    )
    assert.equal(live.data.access, 'verified')
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    mounted = await mountContextWorker(env)
    const afterRestart = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      restartWf,
      ctxA
    )
    assert.equal(afterRestart.data.access, 'unverified')
    assert.equal(afterRestart.data.rows.length, 0)
    assert.ok(afterRestart.data.gaps.some((g) => g.code === 'panel_not_bound'))
    const restartSeq = await mounted.invoke<SnapshotQueryResponse<SnapshotSequenceData>>(
      'snapshot.query',
      { snapshotId: beforeRestart.meta.snapshotId, revision: beforeRestart.meta.versions.revision, kind: 'sequence' },
      ctxA
    )
    assert.equal(restartSeq.data.access, 'unverified')
    assert.ok(restartSeq.data.gaps.some((g) => g.code === 'panel_not_bound'))
  } finally {
    clock.restore()
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('creator panel binding refuses widened index scope/dataVersion and explicit trust port denial is never bypassed', async () => {
  const env = evidenceFixture()
  if (!env) return
  const denyCalls: Array<{ operation: string; panelId: string | null }> = []
  const denyPort: SnapshotEvidenceTrustPort = {
    verify(request) {
      denyCalls.push({ operation: request.operation, panelId: request.caller.panelId })
      return { verified: false, reason: 'caller_not_attested', message: '显式受控模拟端口拒绝' }
    }
  }
  const explicitDenied = await mountEvidenceWorker(env, { evidenceTrust: denyPort })
  let captured = await mountContextWorker(env)
  try {
    // Explicit controlled port denial is final; the default creator binding must not override it.
    const createdExplicit = await explicitDenied.worker.request(
      'snapshot.create',
      RUN_SCOPE,
      VALID_PANEL_CALLER
    )
    const wfExplicit = (await explicitDenied.worker.request(
      'snapshot.query',
      {
        snapshotId: createdExplicit.meta.snapshotId,
        revision: createdExplicit.meta.versions.revision,
        kind: 'waterfall',
        dispatchId: 'ctx_claude'
      } satisfies SnapshotQueryInput,
      VALID_PANEL_CALLER
    )) as SnapshotQueryResponse<SnapshotWaterfallData>
    assert.equal(wfExplicit.data.access, 'unverified')
    assert.equal(wfExplicit.data.rows.length, 0)
    assert.ok(wfExplicit.data.gaps.some((g) => g.code === 'caller_not_attested'))
    const seqExplicit = (await explicitDenied.worker.request(
      'snapshot.query',
      {
        snapshotId: createdExplicit.meta.snapshotId,
        revision: createdExplicit.meta.versions.revision,
        kind: 'sequence'
      } satisfies SnapshotQueryInput,
      VALID_PANEL_CALLER
    )) as SnapshotQueryResponse<SnapshotSequenceData>
    assert.equal(seqExplicit.data.access, 'unverified')
    assert.equal(seqExplicit.data.events.length, 0)
    assert.ok(seqExplicit.data.gaps.some((g) => g.code === 'caller_not_attested'))
    assert.ok(denyCalls.some((call) => call.operation === 'waterfall' && call.panelId === 'test-panel'))
    assert.ok(denyCalls.some((call) => call.operation === 'sequence'))
    await explicitDenied.worker.deactivate()
    explicitDenied.runtimeHolder.current?.dispose()

    const ctxA = panelContext('panel-A')
    const created = await captured.invoke<{ meta: { snapshotId: string; versions: { revision: number } } }>(
      'snapshot.create',
      RUN_SCOPE,
      ctxA
    )
    const snapshotId = created.meta.snapshotId
    const revision = created.meta.versions.revision
    const wfInput: SnapshotQueryInput = {
      snapshotId,
      revision,
      kind: 'waterfall',
      dispatchId: 'ctx_claude'
    }
    assert.equal(
      (await captured.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>('snapshot.query', wfInput, ctxA)).data.access,
      'verified'
    )
    const sqlite = getSqlite()
    assert.ok(sqlite)
    const dbPath = join(env.indexDir, 'specdag-index.sqlite')
    const db = new sqlite.DatabaseSync(dbPath)
    try {
      const row = db
        .prepare('SELECT meta_json FROM snapshots WHERE snapshot_id = ? AND revision = ?')
        .get(snapshotId, revision)
      assert.ok(row)
      const meta = JSON.parse(String(row.meta_json)) as Record<string, unknown>
      const scope = meta.scope as Record<string, unknown>
      scope.dispatchIds = [...(scope.dispatchIds as string[]), 'ctx_codex']
      db.prepare('UPDATE snapshots SET meta_json = ? WHERE snapshot_id = ? AND revision = ?').run(
        JSON.stringify(meta),
        snapshotId,
        revision
      )
    } finally {
      db.close()
    }
    const widened = await captured.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      wfInput,
      ctxA
    )
    assert.equal(widened.data.access, 'unverified')
    assert.equal(widened.data.rows.length, 0)
    assert.equal(widened.data.agents.length, 0)
    assert.ok(widened.data.gaps.some((g) => g.code === 'scope_binding_mismatch'))
    const widenedSeq = await captured.invoke<SnapshotQueryResponse<SnapshotSequenceData>>(
      'snapshot.query',
      { snapshotId, revision, kind: 'sequence' },
      ctxA
    )
    assert.equal(widenedSeq.data.access, 'unverified')
    assert.equal(widenedSeq.data.events.length, 0)
    assert.ok(widenedSeq.data.gaps.some((g) => g.code === 'scope_binding_mismatch'))

    // Changing only the stored dataVersion is also a scope binding mismatch.
    const second = await captured.invoke<{ meta: { snapshotId: string; versions: { revision: number; dataVersion: string } } }>(
      'snapshot.create',
      RUN_SCOPE,
      ctxA
    )
    const secondDb = new sqlite.DatabaseSync(dbPath)
    try {
      const row = secondDb
        .prepare('SELECT meta_json FROM snapshots WHERE snapshot_id = ? AND revision = ?')
        .get(second.meta.snapshotId, second.meta.versions.revision)
      assert.ok(row)
      const meta = JSON.parse(String(row.meta_json)) as { versions: { dataVersion: string } }
      meta.versions.dataVersion = `${meta.versions.dataVersion}-tampered`
      secondDb
        .prepare('UPDATE snapshots SET meta_json = ? WHERE snapshot_id = ? AND revision = ?')
        .run(JSON.stringify(meta), second.meta.snapshotId, second.meta.versions.revision)
    } finally {
      secondDb.close()
    }
    const dataVersionMismatch = await captured.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      {
        snapshotId: second.meta.snapshotId,
        revision: second.meta.versions.revision,
        kind: 'waterfall',
        dispatchId: 'ctx_claude'
      },
      ctxA
    )
    assert.equal(dataVersionMismatch.data.access, 'unverified')
    assert.equal(dataVersionMismatch.data.rows.length, 0)
    assert.ok(dataVersionMismatch.data.gaps.some((g) => g.code === 'scope_binding_mismatch'))
  } finally {
    await explicitDenied.worker.deactivate()
    explicitDenied.runtimeHolder.current?.dispose()
    await captured.worker.deactivate()
    captured.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

function isStaleSnapshotCreate(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'snapshot_create_stale'
}

type CreatedSnapshot = { meta: { snapshotId: string; versions: { revision: number } } }

test('panel close and same-id reopen invalidate in-flight snapshot.create without binding or persisting late results', async () => {
  const env = evidenceFixture()
  if (!env) return
  const barrier = createAsyncBarrier()
  const mounted = await mountContextWorker(env, { asyncBarrier: barrier })
  try {
    const ctx = panelContext('panel-same')
    const existing = await mounted.invoke<CreatedSnapshot>('snapshot.create', RUN_SCOPE, ctx)
    const existingWf: SnapshotQueryInput = {
      snapshotId: existing.meta.snapshotId,
      revision: existing.meta.versions.revision,
      kind: 'waterfall',
      dispatchId: 'ctx_claude'
    }
    const live = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      existingWf,
      ctx
    )
    assert.equal(live.data.access, 'verified')

    // Close while a new create is still resolving its context.
    const firstGate = barrier.arm()
    const firstPending = mounted.invoke<CreatedSnapshot>('snapshot.create', RUN_SCOPE, ctx)
    await firstGate.hit
    await mounted.invoke('panel.bye', {}, ctx)
    const whileClosed = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      existingWf,
      ctx
    )
    assert.equal(whileClosed.data.access, 'unverified')
    assert.ok(whileClosed.data.gaps.some((g) => g.code === 'panel_not_bound'))
    firstGate.release()
    await assert.rejects(() => firstPending, isStaleSnapshotCreate)
    assert.equal(readSnapshotCount(env), 1)

    // Reopening the same panel id is a new instance; the old snapshot stays unbound and the
    // late old request must not resurrect a binding for either instance.
    await mounted.invoke('panel.hello', { surface: 'panel' }, ctx)
    const reopenedOld = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      existingWf,
      ctx
    )
    assert.equal(reopenedOld.data.access, 'unverified')
    assert.equal(reopenedOld.data.rows.length, 0)
    assert.ok(reopenedOld.data.gaps.some((g) => g.code === 'panel_not_bound'))

    const secondGate = barrier.arm()
    const oldPending = mounted.invoke<CreatedSnapshot>('snapshot.create', RUN_SCOPE, ctx)
    await secondGate.hit
    await mounted.invoke('panel.bye', {}, ctx)
    await mounted.invoke('panel.hello', { surface: 'panel' }, ctx)
    secondGate.release()
    await assert.rejects(() => oldPending, isStaleSnapshotCreate)
    assert.equal(readSnapshotCount(env), 1)

    // A fresh request from the reopened instance is valid and can read its own projections.
    const fresh = await mounted.invoke<CreatedSnapshot>('snapshot.create', RUN_SCOPE, ctx)
    assert.equal(readSnapshotCount(env), 2)
    const freshWf = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      {
        snapshotId: fresh.meta.snapshotId,
        revision: fresh.meta.versions.revision,
        kind: 'waterfall',
        dispatchId: 'ctx_claude'
      },
      ctx
    )
    assert.equal(freshWf.data.access, 'verified')
    assert.ok(freshWf.data.rows.length > 0)
    const freshSeq = await mounted.invoke<SnapshotQueryResponse<SnapshotSequenceData>>(
      'snapshot.query',
      { snapshotId: fresh.meta.snapshotId, revision: fresh.meta.versions.revision, kind: 'sequence' },
      ctx
    )
    assert.equal(freshSeq.data.access, 'verified')
    assert.ok(freshSeq.data.events.length > 0)
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('snapshot rebuild/initialize and worker dispose invalidate in-flight create without recreating cleared data', async () => {
  const env = evidenceFixture()
  if (!env) return
  const barrier = createAsyncBarrier()
  let mounted = await mountContextWorker(env, { asyncBarrier: barrier })
  const clock = pinTestClock(FIXED_NOW_MS)
  try {
    const ctx = panelContext('panel-rebuild')
    const rebuildGate = barrier.arm()
    const rebuildPending = mounted.invoke<CreatedSnapshot>('snapshot.create', RUN_SCOPE, ctx)
    await rebuildGate.hit
    // Advance across a real second boundary while the old request is still in flight.
    clock.setTime(FIXED_NOW_MS + 5000)
    await mounted.invoke('snapshot.rebuild', {}, ctx)
    rebuildGate.release()
    await assert.rejects(() => rebuildPending, isStaleSnapshotCreate)
    assert.equal(readSnapshotCount(env), 0)

    const afterRebuild = await mounted.invoke<CreatedSnapshot>('snapshot.create', RUN_SCOPE, ctx)
    const rebuildFresh = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      {
        snapshotId: afterRebuild.meta.snapshotId,
        revision: afterRebuild.meta.versions.revision,
        kind: 'waterfall',
        dispatchId: 'ctx_claude'
      },
      ctx
    )
    assert.equal(rebuildFresh.data.access, 'verified')
    assert.ok(rebuildFresh.data.rows.length > 0)

    const initGate = barrier.arm()
    const initPending = mounted.invoke<CreatedSnapshot>('snapshot.create', RUN_SCOPE, ctx)
    await initGate.hit
    await mounted.invoke('snapshot.initialize', {}, ctx)
    initGate.release()
    await assert.rejects(() => initPending, isStaleSnapshotCreate)
    assert.equal(readSnapshotCount(env), 0)
    await assert.rejects(
      () =>
        mounted.invoke('snapshot.query', {
          snapshotId: afterRebuild.meta.snapshotId,
          revision: afterRebuild.meta.versions.revision,
          kind: 'waterfall',
          dispatchId: 'ctx_claude'
        }, ctx) as Promise<unknown>,
      (error: unknown) => error instanceof Error && 'code' in error && error.code === 'snapshot_not_found'
    )

    const afterInit = await mounted.invoke<CreatedSnapshot>('snapshot.create', RUN_SCOPE, ctx)
    const initFresh = await mounted.invoke<SnapshotQueryResponse<SnapshotSequenceData>>(
      'snapshot.query',
      { snapshotId: afterInit.meta.snapshotId, revision: afterInit.meta.versions.revision, kind: 'sequence' },
      ctx
    )
    assert.equal(initFresh.data.access, 'verified')
    assert.ok(initFresh.data.events.length > 0)
    assert.equal(readSnapshotCount(env), 1)

    const disposeGate = barrier.arm()
    const disposePending = mounted.invoke<CreatedSnapshot>('snapshot.create', RUN_SCOPE, ctx)
    await disposeGate.hit
    await mounted.worker.deactivate()
    disposeGate.release()
    await assert.rejects(() => disposePending, isStaleSnapshotCreate)
    assert.equal(readSnapshotCount(env), 1)
  } finally {
    clock.restore()
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('closing an unrelated panel leaves another panel in-flight create and binding intact', async () => {
  const env = evidenceFixture()
  if (!env) return
  const barrier = createAsyncBarrier()
  const mounted = await mountContextWorker(env, { asyncBarrier: barrier })
  try {
    const ctxA = panelContext('panel-A')
    const ctxB = panelContext('panel-B')
    const existingA = await mounted.invoke<CreatedSnapshot>('snapshot.create', RUN_SCOPE, ctxA)
    const existingQuery: SnapshotQueryInput = {
      snapshotId: existingA.meta.snapshotId,
      revision: existingA.meta.versions.revision,
      kind: 'waterfall',
      dispatchId: 'ctx_claude'
    }
    const liveA = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>('snapshot.query', existingQuery, ctxA)
    assert.equal(liveA.data.access, 'verified')

    const gate = barrier.arm()
    const pendingA = mounted.invoke<CreatedSnapshot>('snapshot.create', RUN_SCOPE, ctxA)
    await gate.hit
    await mounted.invoke('panel.bye', {}, ctxB)
    gate.release()
    const createdA = await pendingA
    const stillA = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>('snapshot.query', existingQuery, ctxA)
    assert.equal(stillA.data.access, 'verified')
    const newA = await mounted.invoke<SnapshotQueryResponse<SnapshotWaterfallData>>(
      'snapshot.query',
      {
        snapshotId: createdA.meta.snapshotId,
        revision: createdA.meta.versions.revision,
        kind: 'waterfall',
        dispatchId: 'ctx_claude'
      },
      ctxA
    )
    assert.equal(newA.data.access, 'verified')
    assert.ok(newA.data.rows.length > 0)
    assert.equal(readSnapshotCount(env), 2)
  } finally {
    await mounted.worker.deactivate()
    mounted.runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})
