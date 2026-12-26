import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import { buildSnapshotData } from '../src/snapshotCore.ts'
import { iso, sampleFixture } from './snapshotFixture.ts'

test('snapshot requirement summary and turns align with the parent-ticket sample', () => {
  const fx = sampleFixture()
  const built = buildSnapshotData({
    scope: { kind: 'requirement', specKey: 'acme/alpha#100', timezone: 'Asia/Shanghai' },
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    nowSec: fx.nowSec
  })
  const s = built.summary
  assert.equal(built.tz, 'Asia/Shanghai')
  assert.equal(s.timezone, 'Asia/Shanghai')
  assert.equal(s.asOf, fx.nowSec)
  assert.equal(s.dataAt, iso(fx.nowSec))
  assert.equal(built.scope.kind, 'requirement')
  assert.deepEqual(built.scope.runIds, ['run_r1', 'run_r2'])
  assert.deepEqual(built.scope.dispatchIds, ['ctx_a', 'ctx_b', 'ctx_c', 'ctx_d'])

  // 90 / 65 / 60 / 55 minutes
  assert.equal(s.durations.durations.delivery.durationSec, 90 * 60)
  assert.equal(s.durations.durations.processing.durationSec, 65 * 60)
  assert.equal(s.durations.durations.orchestration.durationSec, 60 * 60)
  assert.equal(s.durations.durations.execution.durationSec, 55 * 60)
  // active 55m, cumulative dispatch 75m, avg parallelism ~1.36, peak 2
  assert.equal(s.execution.activeSec, 55 * 60)
  assert.equal(s.execution.dispatchSumSec, 75 * 60)
  assert.equal(s.execution.dispatchPeak, 2)
  assert.equal(s.execution.avgParallelism, 1.36)
  assert.equal(s.execution.reworkSec, 10 * 60)
  assert.equal(s.execution.reworkPct, 18.2)

  // Worker 170,000 (R2 30,000); coordinator 30,000; combined 200,000; share 15%
  assert.equal(s.tokens.workerTotal, 170000)
  assert.equal(s.tokens.coordinatorTotal, 30000)
  assert.equal(s.tokens.combinedTotal, 200000)
  assert.equal(s.tokens.coordinatorSharePct, 15)
  assert.equal(s.worker.bucket.total, 170000)
  assert.equal(s.coordinator?.bucket.total, 30000)
  assert.deepEqual(
    s.tokens.workerByRun.map((r) => [r.runId, r.total]),
    [['run_r1', 140000], ['run_r2', 30000]]
  )
  // D rework token share 10,000 / 170,000 = 5.9%
  assert.equal(s.tokens.reworkTokens, 10000)
  assert.equal(s.tokens.reworkTokensPct, 5.9)
  assert.deepEqual(s.missingReasons, [])

  // Tasks carry relationships and dispatch relations (C depends on A and B across Runs; D on C).
  assert.equal(built.tasks.length, 4)
  const taskC = built.tasks.find((t) => t.taskId === 'task_c')!
  assert.ok(taskC)
  assert.deepEqual(
    taskC.deps.map((d) => [d.ref, d.resolved, d.taskKey, d.crossRun]),
    [
      ['task_a', true, 'run_r1::task_a', true],
      ['task_b', true, 'run_r1::task_b', true]
    ]
  )
  const taskD = built.tasks.find((t) => t.taskId === 'task_d')!
  assert.equal(taskD.isRework, true)
  assert.equal(taskD.dispatches[0].tokens.total, 10000)
  assert.equal(taskD.deps[0].taskKey, 'run_r2::task_c')

  // Per-turn usage: 4 Worker events + 3 coordinator events, deduped.
  assert.equal(built.turns.length, 7)
  assert.equal(built.turns.filter((t) => t.kind === 'worker').length, 4)
  assert.equal(built.turns.filter((t) => t.kind === 'coordinator').length, 3)
  assert.equal(new Set(built.turns.map((t) => t.turnId)).size, 7)
  assert.equal(built.turns.filter((t) => t.kind === 'worker').reduce((a, t) => a + t.total, 0), 170000)
  assert.equal(built.turns.filter((t) => t.kind === 'coordinator').reduce((a, t) => a + t.total, 0), 30000)
  assert.equal(built.turns.find((t) => t.dispatchId === 'ctx_a')?.total, 90000)
  assert.equal(built.turns.find((t) => t.dispatchId === 'ctx_a')?.runId, 'run_r1')
})

test('snapshot task and dispatch scopes stay narrow, exclude coordinator, and record missing reasons', () => {
  const fx = sampleFixture()
  const task = buildSnapshotData({
    scope: { kind: 'task', runId: 'run_r2', taskId: 'task_d' },
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    nowSec: fx.nowSec
  })
  assert.deepEqual(task.scope.taskIds, ['task_d'])
  assert.deepEqual(task.scope.dispatchIds, ['ctx_d'])
  assert.equal(task.summary.tokens.workerTotal, 10000)
  assert.equal(task.summary.tokens.coordinatorTotal, 0)
  assert.equal(task.summary.coordinator, null)
  assert.equal(task.summary.durations.durations.execution.durationSec, 10 * 60)
  assert.equal(task.summary.durations.durations.delivery.state, 'missing')
  assert.ok(task.summary.durations.durations.delivery.reason?.includes('任务范围'))
  assert.equal(task.turns.length, 1)
  assert.equal(task.turns[0].dispatchId, 'ctx_d')
  assert.ok(task.summary.missingReasons.some((r) => r.code.includes('delivery')))

  const dispatch = buildSnapshotData({
    scope: { kind: 'dispatch', dispatchId: 'ctx_c' },
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    nowSec: fx.nowSec
  })
  assert.deepEqual(dispatch.scope.dispatchIds, ['ctx_c'])
  assert.equal(dispatch.summary.tokens.workerTotal, 20000)
  assert.equal(dispatch.summary.execution.activeSec, 15 * 60)
  assert.equal(dispatch.turns.length, 1)
  assert.equal(dispatch.turns[0].dispatchId, 'ctx_c')
  assert.equal(dispatch.tasks.length, 1)
  assert.equal(dispatch.tasks[0].dispatches.length, 1)
})

test('snapshot data is sanitized: secrets, task bodies and absolute paths never enter the built payload', () => {
  const fx = sampleFixture()
  const secret = 'sk-1234567890abcdefghij'
  const localPath = '/Users/alice/private/repo/config.env'
  const taskA = fx.bundle.tasksByRun.get('run_r1')![0]
  taskA.title = `A 后端 ${secret} ${localPath}`
  taskA.specHint = `Bearer super-secret-token ${localPath}`
  const built = buildSnapshotData({
    scope: { kind: 'requirement', specKey: 'acme/alpha#100' },
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    nowSec: fx.nowSec
  })
  const serialized = JSON.stringify(built)
  assert.equal(serialized.includes(secret), false)
  assert.equal(serialized.includes(localPath), false)
  assert.equal(serialized.includes('super-secret-token'), false)
  assert.equal(serialized.includes('config.env'), false)
  assert.ok(built.tasks.find((t) => t.taskId === 'task_a')?.label.includes('[REDACTED]') || built.tasks.find((t) => t.taskId === 'task_a')?.label.includes('[LOCAL_PATH]'))
})

test('snapshot sanitization covers cross-platform paths and Chinese/space paths without breaking URLs or model IDs', () => {
  const fx = sampleFixture()
  const url = 'https://github.com/acme/alpha/issues/100'
  const taskA = fx.bundle.tasksByRun.get('run_r1')![0]
  taskA.title = url + ' 实现 /Users/张三/我的 项目/密钥.txt D:\\work\\客户 数据\\app.env ~/repo file:///srv/我的 项目/x.txt'
  fx.tokenResult.byDispatch.get('ctx_a')!.model = 'deepseek/provider-model-1'
  const built = buildSnapshotData({
    scope: { kind: 'requirement', specKey: 'acme/alpha#100' },
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    nowSec: fx.nowSec
  })
  const serialized = JSON.stringify(built)
  for (const fragment of ['/Users/张三', '我的 项目/密钥', 'D:\\work', '客户 数据', '~/repo', 'file:///srv']) {
    assert.equal(serialized.includes(fragment), false, `不得泄露 ${fragment}`)
  }
  const label = built.tasks.find((t) => t.taskId === 'task_a')!.label
  assert.ok(label.includes('[LOCAL_PATH]'))
  assert.ok(label.includes(url))
  assert.equal(built.tasks.find((t) => t.taskId === 'task_a')!.dispatches[0].model, 'deepseek/provider-model-1')
})

test('snapshot Run scope keeps only that Run and its coordinator window', () => {
  const fx = sampleFixture()
  const built = buildSnapshotData({
    scope: { kind: 'run', runId: 'run_r1' },
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    nowSec: fx.nowSec
  })
  assert.deepEqual(built.scope.runIds, ['run_r1'])
  assert.deepEqual(built.scope.taskIds, ['task_a', 'task_b'])
  assert.deepEqual(built.scope.dispatchIds, ['ctx_a', 'ctx_b'])
  assert.equal(built.summary.tokens.workerTotal, 140000)
  assert.equal(built.summary.tokens.coordinatorTotal, 12000)
  assert.equal(built.summary.tokens.combinedTotal, 152000)
  assert.equal(built.summary.execution.activeSec, 30 * 60)
  assert.equal(built.summary.execution.dispatchSumSec, 50 * 60)
  assert.equal(built.summary.execution.dispatchPeak, 2)
  assert.equal(built.summary.durations.durations.execution.durationSec, 30 * 60)
  assert.equal(built.summary.durations.durations.orchestration.durationSec, 35 * 60)
  assert.equal(built.summary.durations.durations.delivery.state, 'missing')
  assert.equal(built.turns.length, 3)
  assert.equal(built.turns.filter((t) => t.kind === 'worker').length, 2)
  assert.equal(built.turns.filter((t) => t.kind === 'coordinator').length, 1)
})

test('需求快照仅请求范围内的 Worker 与协调者日志，跨 Run 共用会话只读一次', () => {
  const fx = sampleFixture()
  fx.tokenResult.byDispatch.set('outside', {
    ...fx.tokenResult.byDispatch.get('ctx_a')!, dispatchId: 'outside', sessionId: 'sid-outside'
  })
  fx.tokenResult.coordinatorWindows!.push({
    ...fx.tokenResult.coordinatorWindows![0], runId: 'outside', sessionId: 'coord-outside'
  })
  const reads: string[][] = []
  const snapshot = buildSnapshotData({
    ...fx, settings: DEFAULT_SETTINGS, ghGraph: null,
    scope: { kind: 'requirement', specKey: 'acme/alpha#100' },
    readTraceSources(ids) {
      reads.push(ids.sort())
      return new Map()
    }
  })
  assert.deepEqual(reads, [['sess-coord', 'sid-ctx_a', 'sid-ctx_b', 'sid-ctx_c', 'sid-ctx_d']])
  assert.equal(snapshot.summary.tokens.combinedTotal, 200000)
})
