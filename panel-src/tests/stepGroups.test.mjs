import assert from 'node:assert/strict'
import test from 'node:test'
import { layoutStepDag } from '../src/lib/dagLayout.ts'
import { focusSteps, groupSteps } from '../src/lib/stepGroups.ts'

function sample(size, pairs) {
  return {
    nodes: Array.from({ length: size }, (_, i) => ({ id: String(i), status: 'completed' })),
    edges: pairs.map(([from, to]) => ({ from: String(from), to: String(to) })),
    externalIn: [],
    externalOut: []
  }
}

test('97 步 23 边只归组一次，全图换行且卡片互不重叠', () => {
  const data = sample(97, Array.from({ length: 23 }, (_, i) => [2 * i, 2 * i + 1]))
  const { groups, single } = groupSteps(data)
  assert.equal(groups.length, 23)
  assert.equal(single.length, 51)
  assert.equal(new Set([...single, ...groups.flatMap(g => g.nodes)]).size, 97)
  const { nodePos, stageW } = layoutStepDag(data)
  assert.equal(Object.keys(nodePos).length, 97)
  assert.ok(stageW < 3000)
  const boxes = Object.values(nodePos)
  for (const [i, a] of boxes.entries()) {
    for (const b of boxes.slice(i + 1)) {
      assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y)
    }
  }
})

test('分支汇合、环路和共用外部前置均完整保留，单组查看不带入其他组', () => {
  const data = sample(12, [[0, 1], [0, 2], [1, 3], [2, 3], [4, 5], [5, 4]])
  data.edges[5].isCycle = true
  data.nodes[4].status = 'blocked'
  data.externalIn = [{ id: 'a', targetIds: ['0', '4'], title: '前置' }]
  data.externalOut = [{ id: 'b', sourceIds: ['3'], title: '后续' }]
  const { groups, single } = groupSteps(data)
  assert.equal(groups.length, 2)
  assert.equal(single.length, 6)
  const group = focusSteps(data, groups[0])
  assert.equal(group.hasCycle, true)
  assert.deepEqual(group.externalIn[0].targetIds, ['4'])
  assert.deepEqual(group.externalOut, [])
  assert.deepEqual(groups[1].nodes.map(n => n.id), ['0', '1', '2', '3'])
  assert.equal(groups[1].edges.length, 4)
  const { nodePos, extInPos, extOutPos } = layoutStepDag(data)
  assert.ok(extInPos.a.y < nodePos['0'].y && nodePos['3'].y < extOutPos.b.y)
})
