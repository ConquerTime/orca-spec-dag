import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import { buildReplay } from '../src/collaboration.ts'
import { replayView, taskDensity } from '../src/replayView.ts'
import { sampleFixture, makeDisp } from './snapshotFixture.ts'

function sample() {
  const { bundle } = sampleFixture()
  const dispatch = (id: string, taskId: string, startTs: number, endTs: number) =>
    makeDisp({ dispatchId: id, taskId, runId: 'r', startTs, endTs, creatorSessionId: 'private' })
  bundle.allDispatches = [
    { ...dispatch('a', '1', 0, 12), status: 'failed' },
    { ...dispatch('b', '1', 30, 44), retryOfDispatchId: 'a' },
    dispatch('c', '2', 4, 25),
    dispatch('d', '2', 25, 29),
    dispatch('e', '3', 30, 40),
    dispatch('f', '4', 0, 12)
  ]
  return buildReplay(bundle, { start: 0, end: 60, asOf: 60 }, [])
}

test('handovers and timeline share one task, a retry gap and distinct concurrent task counts', () => {
  const data = sample()
  const view = replayView(data)
  assert.equal(view.selected.length, 1)
  assert.equal(view.selected[0].bars.length, 2)
  assert.deepEqual(
    view.moments.map((m) => m.action),
    ['派发', '失败', '显式重试', '完成']
  )
  assert.deepEqual(view.periods, [{ start: 12, end: 30, peers: 1 }])
  assert.deepEqual(taskDensity(view.others, { start: 0, end: 60 }, 2), [2, 1])
  assert.equal(JSON.stringify(data).includes('private'), false)
  const peer = replayView(data, undefined, data.tasks[1].ref)
  assert.equal(peer.moments[2].action, '再次派发')
  assert.deepEqual(peer.periods, [])
})

test('cross-window attempts are clipped and no completion is invented for ongoing work', () => {
  const data = sample()
  data.start = 10
  data.end = 40
  const view = replayView(data)
  assert.deepEqual(
    view.moments.map((m) => m.time),
    [12, 30]
  )
  assert.deepEqual(
    view.selected[0].bars.map((b) => [b.start, b.end]),
    [
      [10, 12],
      [30, 40]
    ]
  )
  const d = data.tasks[0].attempts[1]
  d.ongoing = true
  data.end = 50
  assert.deepEqual(
    replayView(data).moments.map((m) => m.time),
    [12, 30]
  )
  assert.deepEqual(replayView(data, undefined, 'missing').selected, [])
})

test('same session does not imply a retry, and each formal response retains its own delay', () => {
  const data = sample()
  const task = data.tasks[0]
  task.attempts[1].actor = task.attempts[0].actor
  task.attempts[1].retry = false
  assert.ok(replayView(data).moments.some((m) => m.action === '再次派发'))
  task.attempts[0].questions = [
    { asked: 2, answered: 5 },
    { asked: 6, answered: 8 }
  ]
  const row = {
    ids: ['a'],
    relation: '正式提问',
    at: 6,
    until: 8,
    run: 'r',
    label: '登录',
    outcome: '已回答',
    note: ''
  }
  const view = replayView(data, row)
  assert.deepEqual(view.periods, [{ start: 6, end: 8, peers: 2 }])
  assert.deepEqual(
    view.moments.filter((m) => m.action === '正式提问' || m.action === '收到答复').map((m) => m.time),
    [6, 8]
  )
  const unassigned = replayView(data, { ...row, ids: [], at: null, until: null })
  assert.equal(unassigned.moments.length, 0)
})

test('ongoing bars stop at the cutoff; a missing end on a terminal dispatch stays unknown', () => {
  const { bundle } = sampleFixture()
  const d = makeDisp({ dispatchId: 'open', taskId: '1', runId: 'r', startTs: 10, endTs: 15 })
  bundle.allDispatches = [
    { ...d, endTs: null, completedAt: null, status: 'running' },
    { ...d, dispatchId: 'bad', taskId: '2', endTs: null, completedAt: null, status: 'failed' }
  ]
  const data = buildReplay(bundle, { start: 0, end: 45, asOf: 50 }, [])
  const view = replayView(data)
  assert.equal(view.selected[0].bars[0].end, 45)
  assert.equal(view.moments.length, 1)
  assert.equal(replayView(data, undefined, data.tasks[1].ref).selected[0].bars.length, 0)
})
