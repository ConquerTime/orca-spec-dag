import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'orca/testing'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import { buildSnapshotData } from '../src/snapshotCore.ts'
import {
  initializeSnapshotIndex,
  persistSnapshot,
  querySnapshot,
  rebuildSnapshotIndex,
  snapshotIndexDbPath,
  snapshotIndexStatus
} from '../src/snapshotIndex.ts'
import { sampleFixture, iso, at } from './snapshotFixture.ts'

type SqliteDb = {
  exec(sql: string): void
  prepare(sql: string): { run(...args: unknown[]): unknown; get(...args: unknown[]): Record<string, unknown> | undefined; all(...args: unknown[]): Array<Record<string, unknown>> }
  close(): void
}
type SqliteMod = { DatabaseSync: new (path: string) => SqliteDb }

function getSqlite(): SqliteMod | null {
  const get = process.getBuiltinModule
  if (typeof get !== 'function') return null
  return (get('node:sqlite') as SqliteMod | undefined) ?? null
}

function buildRequirement() {
  const fx = sampleFixture()
  return buildSnapshotData({
    scope: { kind: 'requirement', specKey: 'acme/alpha#100', timezone: 'Asia/Shanghai' },
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    nowSec: fx.nowSec
  })
}

test('private SQLite index stores fixed snapshots, rejects stale revisions and incompatible schemas, and rebuilds explicitly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'specdag-index-'))
  const indexDir = join(root, 'plugins-data')
  try {
    const before = snapshotIndexStatus(indexDir)
    assert.equal(before.available, false)
    assert.ok(before.hint?.includes('初始化'))

    const initialized = initializeSnapshotIndex(indexDir)
    assert.equal(initialized.available, true)
    assert.equal(initialized.compatible, true)
    assert.equal(initialized.schemaVersion, 1)
    assert.ok(existsSync(snapshotIndexDbPath(indexDir)))
    assert.ok(initialized.location.includes('plugins-data'))
    assert.equal(initialized.location.includes(root), false)
    assert.equal(initialized.hint, null)

    const built = buildRequirement()
    const created = persistSnapshot(indexDir, built)
    assert.equal(created.meta.versions.revision, 1)
    assert.equal(created.meta.versions.schemaVersion, 1)
    assert.equal(created.meta.versions.dataVersion, built.dataVersion)
    assert.equal(created.meta.tz, 'Asia/Shanghai')
    assert.equal(created.meta.asOf, at(11, 0))
    assert.equal(created.meta.asOfIso, iso(at(11, 0)))
    assert.equal(created.meta.dataAt, iso(at(11, 0)))
    assert.equal(created.meta.scope.kind, 'requirement')
    assert.equal(created.index.compatible, true)

    const summary = await querySnapshot(indexDir, {
      snapshotId: created.meta.snapshotId,
      revision: 1,
      kind: 'summary'
    })
    assert.equal(summary.kind, 'summary')
    const s = summary.data as typeof built.summary
    assert.equal(s.versions.revision, 1)
    assert.equal(s.tokens.workerTotal, 170000)
    assert.equal(s.tokens.coordinatorTotal, 30000)
    assert.equal(s.tokens.combinedTotal, 200000)
    assert.equal(s.tokens.coordinatorSharePct, 15)
    assert.equal(s.durations.durations.delivery.durationSec, 90 * 60)
    assert.equal(s.tokens.workerByRun.find((r) => r.runId === 'run_r2')?.total, 30000)
    assert.equal(summary.page.bytes <= 500 * 1024, true)
    assert.equal(summary.page.paged, false)

    // Stale or wrong revision fails explicitly; never silently returns new data.
    await assert.rejects(
      () => querySnapshot(indexDir, { snapshotId: created.meta.snapshotId, revision: 2, kind: 'summary' }),
      (err: unknown) => (err as { code?: string }).code === 'snapshot_version_mismatch' && String((err as Error).message).includes('不会静默改用新数据')
    )
    await assert.rejects(
      () => querySnapshot(indexDir, { snapshotId: 'missing-snapshot', revision: 1, kind: 'summary' }),
      (err: unknown) => (err as { code?: string }).code === 'snapshot_not_found'
    )

    // Tasks paginate by limit and response budget; relations survive round-trip.
    const p1 = await querySnapshot(indexDir, {
      snapshotId: created.meta.snapshotId,
      revision: 1,
      kind: 'tasks',
      limit: 2
    })
    assert.equal(p1.page.total, 4)
    assert.equal(p1.page.returned, 2)
    assert.equal(p1.page.hasMore, true)
    assert.equal(typeof p1.page.nextCursor, 'string')
    assert.ok(p1.page.paged)
    assert.ok(p1.page.note?.includes('分页'))
    const p2 = await querySnapshot(indexDir, {
      snapshotId: created.meta.snapshotId,
      revision: 1,
      kind: 'tasks',
      limit: 2,
      cursor: p1.page.nextCursor
    })
    assert.equal(p2.page.returned, 2)
    assert.equal(p2.page.hasMore, false)
    assert.equal(p2.page.nextCursor, null)
    const allTasks = [
      ...(p1.data as { tasks: Array<{ taskId: string; deps: Array<{ taskKey: string | null }> }> }).tasks,
      ...(p2.data as { tasks: Array<{ taskId: string; deps: Array<{ taskKey: string | null }> }> }).tasks
    ]
    const taskIds = allTasks.map((t) => t.taskId)
    assert.deepEqual(taskIds, ['task_a', 'task_b', 'task_c', 'task_d'])
    const taskC = allTasks.find((t) => t.taskId === 'task_c')
    assert.equal(taskC?.deps[0].taskKey, 'run_r1::task_a')

    // Per-turn usage filters by dispatch and keeps worker/coordinator separation.
    const turns = await querySnapshot(indexDir, {
      snapshotId: created.meta.snapshotId,
      revision: 1,
      kind: 'turns'
    })
    assert.equal(turns.page.total, 7)
    assert.equal(turns.page.hasMore, false)
    const dispatchTurns = await querySnapshot(indexDir, {
      snapshotId: created.meta.snapshotId,
      revision: 1,
      kind: 'turns',
      dispatchId: 'ctx_d'
    })
    assert.equal(dispatchTurns.page.total, 1)
    assert.equal((dispatchTurns.data as { turns: Array<{ total: number }> }).turns[0].total, 10000)

    // A second fixed snapshot is immutable and independent; old revision still returns old numbers.
    const created2 = persistSnapshot(indexDir, built)
    assert.equal(created2.meta.versions.revision, 2)
    const stillOld = await querySnapshot(indexDir, {
      snapshotId: created.meta.snapshotId,
      revision: 1,
      kind: 'summary'
    })
    assert.equal((stillOld.data as typeof built.summary).tokens.workerTotal, 170000)

    // Incompatible schema gives an initialization hint and refuses to query/create until initialized.
    const sqlite = getSqlite()
    if (sqlite) {
      const db = new sqlite.DatabaseSync(snapshotIndexDbPath(indexDir))
      db.prepare("UPDATE meta SET value = '99' WHERE key = 'schema_version'").run()
      db.close()
      const badStatus = snapshotIndexStatus(indexDir)
      assert.equal(badStatus.compatible, false)
      assert.equal(badStatus.schemaVersion, 99)
      assert.ok(badStatus.hint?.includes('初始化'))
      assert.ok(badStatus.hint?.includes('不兼容'))
      await assert.rejects(
        () => querySnapshot(indexDir, { snapshotId: created.meta.snapshotId, revision: 1, kind: 'summary' }),
        (err: unknown) => (err as { code?: string }).code === 'index_version_incompatible'
      )
      let persistCode = ''
      try {
        persistSnapshot(indexDir, built)
      } catch (err) {
        persistCode = (err as { code?: string }).code ?? ''
      }
      assert.equal(persistCode, 'index_version_incompatible')
      const reinitialized = initializeSnapshotIndex(indexDir)
      assert.equal(reinitialized.compatible, true)
      assert.equal(reinitialized.schemaVersion, 1)
      await assert.rejects(
        () => querySnapshot(indexDir, { snapshotId: created.meta.snapshotId, revision: 1, kind: 'summary' }),
        (err: unknown) => (err as { code?: string }).code === 'snapshot_not_found'
      )
    }

    // Rebuild clears derived snapshots explicitly; old ids fail instead of silently returning new data.
    const fresh = persistSnapshot(indexDir, built)
    const rebuilt = rebuildSnapshotIndex(indexDir)
    assert.equal(rebuilt.ok, true)
    assert.ok(rebuilt.clearedSnapshots >= 1)
    await assert.rejects(
      () => querySnapshot(indexDir, { snapshotId: fresh.meta.snapshotId, revision: fresh.meta.versions.revision, kind: 'summary' }),
      (err: unknown) => (err as { code?: string }).code === 'snapshot_not_found'
    )
    const rebuiltSnap = persistSnapshot(indexDir, built)
    const rebuiltSummary = await querySnapshot(indexDir, {
      snapshotId: rebuiltSnap.meta.snapshotId,
      revision: rebuiltSnap.meta.versions.revision,
      kind: 'summary'
    })
    assert.equal((rebuiltSummary.data as typeof built.summary).tokens.workerTotal, 170000)
    assert.equal((rebuiltSummary.data as typeof built.summary).tokens.coordinatorTotal, 30000)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('private SQLite index stores no secrets, task bodies or absolute paths in its database bytes', () => {
  const root = mkdtempSync(join(tmpdir(), 'specdag-index-secret-'))
  const indexDir = join(root, 'plugins-data')
  mkdirSync(indexDir, { recursive: true })
  try {
    const fx = sampleFixture()
    const secret = 'sk-1234567890abcdefghij'
    const localPath = '/Users/alice/private/repo/config.env'
    const body = 'BODY_ONLY_TEXT_SHOULD_NOT_BE_INDEXED'
    fx.bundle.tasksByRun.get('run_r1')![0].title = `A 后端 ${secret} ${localPath}`
    fx.bundle.tasksByRun.get('run_r1')![0].specHint = `${body} Bearer token1234567890 ${localPath}`
    fx.bundle.tasksByRun.get('run_r1')![0].completedAt = fx.bundle.tasksByRun.get('run_r1')![0].completedAt
    // Also attach a path-like model string to ensure model fields are sanitized.
    const metric = fx.tokenResult.byDispatch.get('ctx_a')!
    metric.model = `model-${secret}`
    const built = buildSnapshotData({
      scope: { kind: 'requirement', specKey: 'acme/alpha#100' },
      dashboard: fx.dashboard,
      bundle: fx.bundle,
      tokenResult: fx.tokenResult,
      ghGraph: null,
      settings: DEFAULT_SETTINGS,
      nowSec: fx.nowSec
    })
    initializeSnapshotIndex(indexDir)
    persistSnapshot(indexDir, built)
    const raw = readFileSync(snapshotIndexDbPath(indexDir), 'utf8')
    assert.equal(raw.includes(secret), false)
    assert.equal(raw.includes(localPath), false)
    assert.equal(raw.includes('config.env'), false)
    assert.equal(raw.includes('token1234567890'), false)
    assert.equal(raw.includes(body), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
