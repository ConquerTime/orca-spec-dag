import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import { makeDisp, makeTask, sampleFixture } from './snapshotFixture.ts'
import { buildCollaboration, activityOverlap } from '../src/collaboration.ts'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'

function fixture() {
  const f = sampleFixture()
  f.dashboard.specs = ['a', 'b'].map((specKey, i) => ({
    ...f.dashboard.specs[0],
    specKey,
    currentRunId: i ? 'r3' : 'r1',
    historicalRunIds: ['r2']
  }))
  const rows = Array.from({ length: 31 }, (_, i) =>
    makeDisp({
      dispatchId: 'd' + i,
      taskId: 't' + i,
      runId: 'r' + (i < 24 ? Math.floor(i / 8) + 1 : i === 30 ? 3 : i < 27 ? 4 : 5),
      worktreeId: i === 30 ? 'foreign::/tmp/x' : 'p::/tmp/x',
      startTs: 100 + i * 20,
      endTs: 110 + i * 20
    })
  )
  f.bundle.allDispatches = rows
  f.bundle.tasksByRun = new Map()
  for (const d of rows) {
    const list = f.bundle.tasksByRun.get(d.runId) ?? []
    list.push(makeTask({ id: d.taskId, runId: d.runId, title: d.taskId, status: 'completed' }))
    f.bundle.tasksByRun.set(d.runId, list)
  }
  return { ...f, settings: DEFAULT_SETTINGS, nowSec: 20000, scope: { projectKey: 'p', entityKind: 'project' as const } }
}

test('shared Runs, mixed project and unlinked dispatches have independent denominators', () => {
  const { summary: s } = buildCollaboration(fixture())
  assert.deepEqual([s.links, s.runs, s.included, s.denominator], [4, 3, 24, 30])
  assert.equal(s.omitted.length, 2)
  assert.ok(!JSON.stringify(s).includes('/tmp'))
})

test('failure burst tracks unique outcomes without inventing retry links', () => {
  const f = fixture()
  const ds = f.bundle.allDispatches
  for (const d of ds.slice(0, 5)) d.status = 'failed'
  f.bundle.tasksByRun
    .get('r1')!
    .slice(3, 5)
    .forEach((t) => (t.status = 'blocked'))
  ds[5].taskId = 't0'
  ds[5].retryOfDispatchId = 'd0'
  ds[6].taskId = 't1'
  const result = buildCollaboration(f)
  assert.equal(result.summary.top[0].title, '2 个任务仍标为阻塞')
  const batch = result.findings[0]
  assert.match(batch.fact, /5 次.*3 个.*完成/)
  assert.deepEqual(
    batch.rows.map((r) => r.relation).sort(),
    ['无重派记录', '无重派记录', '无重派记录', '显式重试', '同任务重派'].sort()
  )
  assert.deepEqual(buildCollaboration({ ...f, scope: { ...f.scope, windowStart: 200 } }).findings[0].count, 2)
})

test('a chain measures handoffs, never lost time, and formal threads use their own denominator', () => {
  const f = fixture()
  const rows = f.bundle.allDispatches.slice(0, 4)
  f.bundle.allDispatches = rows
  for (const [i, d] of rows.entries()) {
    d.startTs = 100 + [0, 15, 31, 131][i] * 60
    d.endTs = d.startTs + 600
    d.followUpOfDispatchId = i ? 'd' + (i - 1) : null
    f.bundle.tasksByRun.get('r1')![i].title = '修复 ' + i
  }
  const threads = [12, 25, 48].map((sec, i) => ({
    id: 'm' + i,
    run: 'r1',
    dispatch: 'd0',
    created: 120,
    answered: 120 + sec,
    closed: false
  }))
  const { summary: s, findings } = buildCollaboration({ ...f, threads: [...threads, threads[0]] })
  assert.equal(s.metrics.activeSec, 2400)
  assert.equal(s.metrics.totalSec, 8460)
  assert.equal(s.metrics.reworkPct, 100)
  const chain = findings.find((f) => f.kind === 'handoff')!
  assert.equal(chain.rows.length, 3)
  assert.match(chain.fact, /89%/)
  assert.match(s.keep!.fact, /25 秒.*48 秒/)
  assert.equal(s.questions?.answered, 3)
  rows[0].followUpOfDispatchId = 'd3'
  assert.ok(
    !buildCollaboration(f)
      .findings.find((f) => f.kind === 'handoff')!
      .fact.includes('%')
  )
})

test('overlap is measured across distinct dispatches, not two tools within one dispatch', () => {
  const windows = [
    { dispatchId: 'a', start: 0, end: 1200 },
    { dispatchId: 'b', start: 600, end: 1800 }
  ]
  const pair = { kind: 'tool', state: 'paired', dispatchId: 'a', start: 300, end: 1000 } as const
  assert.equal(activityOverlap(windows, [pair, pair]).overlap, null)
  assert.deepEqual(activityOverlap(windows, [pair, pair, { ...pair, dispatchId: 'b', start: 500, end: 800 }]), {
    covered: 2,
    total: 2,
    overlap: 200
  })
})

test('the upper bound is exclusive, multiple failures alone do not make a burst, and solo time uses a union', () => {
  const f = fixture()
  const rows = f.bundle.allDispatches.slice(0, 3)
  f.bundle.allDispatches = rows
  for (const [i, d] of rows.entries()) {
    d.startTs = 100 + 600 * i
    d.endTs = d.startTs + 1200
    d.status = 'failed'
  }
  const c = buildCollaboration({ ...f, scope: { ...f.scope, windowStart: 100, windowEnd: 1900 } })
  assert.equal(c.summary.totalSolo, 600)
  assert.equal(c.summary.metrics.activeSec, 1800)
  assert.equal(c.summary.metrics.dispatchPeak, 2)
  assert.equal(c.findings.length, 1)
  assert.equal(c.findings[0].count, 1)
  assert.equal(c.summary.questions, null)
  rows[1].taskId = rows[0].taskId
  rows.forEach((d, i) => {
    d.startTs = 50
    d.endTs = 100 + i * 5
  })
  assert.ok(buildCollaboration(f).findings.every((item) => item.count === 1))
})

test('measured blocking needs a linked interval, pending and closed threads stay outside response statistics', () => {
  const f = fixture()
  const q = {
    id: 'a',
    dispatch: 'd0',
    run: 'r1',
    created: 100,
    answered: 110,
    closed: false,
    blockedStart: 98,
    blockedEnd: 105
  }
  const model = buildCollaboration({
    ...f,
    threads: [q, { ...q, id: 'b', answered: null, closed: true }, { ...q, id: 'c', answered: null }]
  })
  assert.deepEqual(model.summary.questions, { pending: 1, closed: 1, answered: 1 })
  assert.match(model.findings[0].rows[0].note, /阻塞 5 秒/)
  assert.equal(model.summary.keep, null)
  assert.match(model.findings[0].fact, /中位数 10 秒/)
})

test('120 s boundary, stopped and cancelled are distinct and a missing dependency never implies readiness', () => {
  const f = fixture()
  f.bundle.allDispatches = f.bundle.allDispatches.slice(0, 4)
  for (const [i, d] of f.bundle.allDispatches.entries()) {
    d.status = ['failed', 'stopped', 'failed', 'cancelled'][i]
    d.startTs = 50
    d.endTs = [100, 219, 220, 140][i]
  }
  const before = buildCollaboration(f)
  assert.equal(before.summary.cancelled, 1)
  assert.ok(before.findings.every((item) => item.count === 1))
  f.bundle.allDispatches[2].endTs = 219
  assert.equal(buildCollaboration(f).findings[0].count, 3)
})

test('linked task dispatches distinguish success and failure and require positive dependency evidence', () => {
  const f = fixture()
  const rows = f.bundle.allDispatches.slice(0, 8)
  f.bundle.allDispatches = rows
  for (let i = 1; i <= 6; i++) rows[i].followUpOfDispatchId = rows[i - 1].dispatchId
  rows[7].taskId = rows[0].taskId
  rows[2].status = 'failed'
  for (const task of f.bundle.tasksByRun.get('r1')!.slice(1, 3)) task.deps = ['t0']
  const flow = buildCollaboration(f).findings.find((item) => item.kind === 'schedule')!
  assert.equal(flow.rows.length, 6)
  assert.match(flow.fact, /2\/7.*前序失败 1/)
  assert.match(flow.gap, /不能证明可并行/)
})

test('closed tasks and missing dates are not silently counted as active work or confirmed recovery', () => {
  const f = fixture()
  const d = f.bundle.allDispatches[0]
  f.bundle.allDispatches = [d]
  d.status = 'failed'
  d.endTs = null
  d.completedAt = null
  const result = buildCollaboration(f)
  assert.equal(result.summary.metrics.activeSec, null)
  assert.equal(result.summary.undated, 1)
  assert.ok(result.summary.top.length === 0)
})

test('blocked before first dispatch is actionable without inventing dispatch evidence', () => {
  const f = fixture()
  f.bundle.tasksByRun.get('r1')!.push(makeTask({ id: 'orphan', runId: 'r1', title: '等审批', status: 'blocked' }))
  const c = buildCollaboration(f)
  assert.equal(c.findings[0].rank, 0)
  assert.equal(c.findings[0].rows[0].relation, '尚未派发')
  assert.deepEqual(c.findings[0].rows[0].ids, [])
})
