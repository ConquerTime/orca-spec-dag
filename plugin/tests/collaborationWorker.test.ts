import { strict as assert } from 'node:assert'
import { rmSync, appendFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'orca/testing'
import { evidenceFixture, getSqlite, mountEvidenceWorker } from './evidenceHarness.ts'

test('collaboration freezes one panel, drills into one thread and prepares a bounded question', async () => {
  const env = evidenceFixture()
  if (!env) return
  const db = new (getSqlite()!.DatabaseSync)(join(env.orcaDir, 'orchestration.db'))
  db.exec(`ALTER TABLE tasks ADD COLUMN ready_at TEXT;
    UPDATE tasks SET ready_at='2026-12-25 09:14:00' WHERE id='task_a';
    CREATE TABLE question_threads(message_id,run_id,dispatch_id,created_at,answered_at,closed_at,status);
    INSERT INTO question_threads VALUES ('q','run_r1','ctx_claude','2026-12-25 09:17:00','2026-12-25 09:17:33',null,'answered');`)
  db.close()
  const { worker, runtimeHolder } = await mountEvidenceWorker(env)
  const panel = { panel: 'spec-dag' } as const
  try {
    const scope = { kind: 'run' as const, runId: 'run_r1' }
    const s = await worker.request('collaboration.load', scope, panel)
    assert.equal(s.questions?.answered, 1)
    assert.match(s.keep!.fact, /33 秒/)
    const ref = { version: s.version, finding: s.keep!.id }
    await assert.rejects(worker.request('collaboration.detail', { ...ref, version: 'wrong' }, panel))
    await assert.rejects(worker.request('collaboration.detail', { ...ref, finding: 'foreign' }, panel))
    const replay = await worker.request('collaboration.replay', { version: s.version }, panel)
    assert.equal(replay.tasks.length, 4)
    assert.ok(!JSON.stringify(replay).includes('sid-claude'))
    const first = replay.tasks.find((t) => t.attempts[0]?.id === 'ctx_claude')!
    assert.equal(first.attempts[0].questions[0].answered, env.at(9, 17, 33))
    await assert.rejects(worker.request('collaboration.replay', { version: 'stale' }, panel))
    const detail = await worker.request('collaboration.detail', ref, panel)
    assert.equal(detail.rows.length, 1)
    const group = {
      label: '固定范围',
      filter: {
        windowStart: null,
        windowEnd: null,
        taskKeys: [],
        taskTypes: [],
        strategies: [],
        models: [],
        agents: []
      }
    }
    const cmp = await worker.request('comparison.load', { collaboration: ref, groupA: group, groupB: group }, panel)
    assert.equal(cmp.groups.A.readyWait?.median, 60)
    assert.equal(cmp.groups.A.readyWait?.count, 1)
    const res = await worker.request('collaboration.evidence', { ...ref, row: 0 }, panel)
    assert.deepEqual(res.meta.scope.dispatchIds, ['ctx_claude'])
    const projection = await worker.request(
      'snapshot.query',
      { snapshotId: res.meta.snapshotId, revision: res.meta.versions.revision, kind: 'sequence' },
      panel
    )
    assert.ok('activity' in projection.data && projection.data.activity)
    assert.ok(!JSON.stringify(projection).includes('sid-codex'))
    await assert.rejects(
      worker.request('analysis.prepare', { scope: { ...scope, runId: 'run_elsewhere' }, collaboration: ref }, panel)
    )
    const prepared = await worker.request('analysis.prepare', { scope, collaboration: ref }, panel)
    assert.match(prepared.summary, /33 秒/)
    assert.ok(!prepared.summary.includes('ctx_codex'))
    assert.deepEqual(prepared.scope.dispatchIds, ['ctx_claude'])
    await worker.request('snapshot.rebuild', {}, panel)
    await assert.rejects(worker.request('analysis.prepare', { scope, collaboration: ref }, panel))
  } finally {
    await worker.deactivate()
    runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('large project has lightweight diagnosis and frozen, scoped pages', async () => {
  const env = evidenceFixture()
  if (!env) return
  const db = new (getSqlite()!.DatabaseSync)(join(env.orcaDir, 'orchestration.db'))
  const start = env.iso(env.at(9, 15))
  const end = env.iso(env.at(9, 16))
  db.exec('BEGIN')
  const addTask = db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  const addDispatch = db.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  for (let i = 0; i < 600; i++) {
    addTask.run('task' + i, 'run_r1', null, 'Task ' + i, null, '', 'blocked', '[]', '', start, null)
    addDispatch.run('id' + i, 'run_r1', 'task' + i, 'sid' + i, null, 'failed', start, end, null, null, null)
  }
  db.exec('COMMIT')
  db.close()
  const log = Array.from({ length: 30000 }, (_, i) =>
    JSON.stringify({ type: 'user', timestamp: start, message: { role: 'user', content: 'unrelated ' + i } })
  ).join('\n')
  appendFileSync(env.claudeFile, '\n' + log)
  const { worker, runtimeHolder } = await mountEvidenceWorker(env)
  const panel = { panel: 'spec-dag' } as const
  try {
    const scope = { runId: 'run_r1' }
    const t0 = Date.now()
    const summary = await worker.request('collaboration.load', scope, panel)
    const t1 = Date.now()
    const warm = await worker.request('collaboration.load', scope, panel)
    const warmMs = Date.now() - t1
    assert.equal(warm.included, summary.included)
    const pagingStart = Date.now()
    const ref = { version: summary.version, finding: summary.top[0].id }
    const seen = new Set<string>()
    let cursor: string | null = null
    let pages = 0,
      max = 0,
      first = 0
    do {
      const page: import('../src/protocol.ts').CollaborationDetail = await worker.request(
        'collaboration.detail',
        { ...ref, cursor },
        panel
      )
      if (pages === 0) first = Date.now() - pagingStart
      max = Math.max(max, Buffer.byteLength(JSON.stringify(page), 'utf8'))
      page.rows.forEach((r) => seen.add(r.ids[0]))
      cursor = page.next
      pages++
      if (pages === 1)
        await assert.rejects(worker.request('collaboration.detail', { version: ref.version, cursor }, panel))
    } while (cursor)
    assert.equal(seen.size, 600)
    const replay = await worker.request('collaboration.replay', { version: summary.version }, panel)
    assert.equal(replay.tasks.length, 604)
    assert.ok(Buffer.byteLength(JSON.stringify(replay)) < 500 * 1024)
    assert.equal(pages, 12)
    const total = Buffer.byteLength(JSON.stringify(summary), 'utf8')
    assert.ok(total < 500 * 1024 && max < 500 * 1024)
    const t2 = Date.now()
    const res = await worker.request('collaboration.evidence', { ...ref, row: 0 }, panel)
    assert.equal(res.meta.scope.dispatchIds.length, 1)
    assert.ok(!JSON.stringify(res).includes('unrelated'))
    console.log(
      JSON.stringify({
        sample: 'collaboration-600',
        diagnoseMs: t1 - t0,
        firstPageMs: first,
        warmMs,
        pagesMs: t2 - pagingStart,
        summaryBytes: total,
        maxPageBytes: max,
        unrelatedBytes: statSync(env.claudeFile).size,
        scopeMs: Date.now() - t2
      })
    )
    await worker.request('panel.bye', {}, panel)
    await assert.rejects(worker.request('collaboration.detail', ref, panel))
  } finally {
    await worker.deactivate()
    runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})
