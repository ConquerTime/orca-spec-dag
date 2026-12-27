import type { SpecStepsPayload, StepNode } from '../../../plugin/src/protocol'
import { computeTopoLayers, stepParts } from './dagLayout.ts'

export type StepGroup = {
  nodes: StepNode[]
  edges: SpecStepsPayload['edges']
}

// 方向决定组内展示顺序。仅共用一个外部前置，不代表两个步骤之间有依赖。
export function groupSteps(data: SpecStepsPayload) {
  const topo = computeTopoLayers(data.nodes.map(n => n.id), data.edges)
  const byId = new Map(data.nodes.map(n => [n.id, n]))
  const groups: StepGroup[] = []
  const membership = new Map<string, StepGroup>()
  const single: StepNode[] = []
  for (const ids of stepParts(topo)) {
    if (ids.length === 1) {
      single.push(byId.get(ids[0])!)
      continue
    }
    const group: StepGroup = { nodes: ids.map(id => byId.get(id)!), edges: [] }
    groups.push(group)
    for (const id of ids) membership.set(id, group)
  }
  for (const edge of data.edges) {
    const group = membership.get(edge.from)
    if (group && group === membership.get(edge.to)) group.edges.push(edge)
  }
  const external = new Map<string, string[]>()
  function add(id: string, label: string) {
    const list = external.get(id) ?? []
    list.push(label)
    external.set(id, list)
  }
  for (const port of data.externalIn) for (const id of port.targetIds) add(id, '外部前置 · ' + port.title)
  for (const port of data.externalOut) for (const id of port.sourceIds) add(id, '外部后续 · ' + port.title)

  const rank = (n: StepNode) => ['failed', 'blocked', 'in_progress', 'ready', 'pending', 'completed'].indexOf(n.status)
  const priority = (group: StepGroup) => Math.min(...group.nodes.map(rank))
  groups.sort((a, b) => priority(a) - priority(b) || b.nodes.length - a.nodes.length)
  single.sort((a, b) => rank(a) - rank(b))
  return { groups, single, external, membership, wide: topo.layers.some(row => row.length > 4) }
}

export function focusSteps(data: SpecStepsPayload, group: StepGroup): SpecStepsPayload {
  const ids = new Set(group.nodes.map(n => n.id))
  return {
    ...data,
    ...group,
    hasCycle: group.edges.some(e => e.isCycle),
    externalIn: data.externalIn.map(p => ({ ...p, targetIds: p.targetIds.filter(id => ids.has(id)) })).filter(p => p.targetIds.length),
    externalOut: data.externalOut.map(p => ({ ...p, sourceIds: p.sourceIds.filter(id => ids.has(id)) })).filter(p => p.sourceIds.length)
  }
}
