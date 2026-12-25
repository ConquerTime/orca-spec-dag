// Layer-1 & Layer-2 deterministic DAG layout: Kahn longest-path layering,
// cycle breaking, barycenter ordering, step/global coordinates, chain highlight,
// and the Layer-1 React Flow spec-group packing layout.

import type { SpecStepsPayload, SubTaskNode } from '../../../plugin/src/protocol'

export type EdgeLike = { from: string; to: string } | [string, string]

export type TopoLayers = {
  layers: string[][]
  preds: Record<string, string[]>
  succs: Record<string, string[]>
  layer: Record<string, number>
  cycleEdges: Set<string>
  hasCycle: boolean
}

export function computeTopoLayers(nodeIds: string[], edges: EdgeLike[]): TopoLayers {
  const uniqueIds = [...new Set(nodeIds)]
  const idSet = new Set(uniqueIds)
  const preds: Record<string, string[]> = {}
  const succs: Record<string, string[]> = {}
  const inDeg: Record<string, number> = {}

  for (const id of uniqueIds) {
    preds[id] = []
    succs[id] = []
    inDeg[id] = 0
  }
  for (const e of edges) {
    const u = Array.isArray(e) ? e[0] : e.from
    const v = Array.isArray(e) ? e[1] : e.to
    if (!idSet.has(u) || !idSet.has(v) || u === v) continue
    if (!succs[u].includes(v)) {
      succs[u].push(v)
      preds[v].push(u)
      inDeg[v]++
    }
  }

  const cycleEdges = new Set<string>()
  const placed = new Set<string>()
  const order: string[] = []
  const layer: Record<string, number> = {}
  for (const id of uniqueIds) layer[id] = 0
  const queue = uniqueIds.filter((id) => inDeg[id] === 0)

  while (order.length < uniqueIds.length) {
    if (queue.length === 0) {
      let best: string | null = null
      let bestDeg = Infinity
      for (const id of uniqueIds) {
        if (placed.has(id)) continue
        if (inDeg[id] < bestDeg) {
          bestDeg = inDeg[id]
          best = id
        }
      }
      if (!best) break
      for (const p of preds[best]) {
        if (!placed.has(p)) cycleEdges.add(`${p}->${best}`)
      }
      queue.push(best)
    }
    const u = queue.shift()
    if (!u || placed.has(u)) continue
    placed.add(u)
    order.push(u)
    for (const v of succs[u]) {
      if (cycleEdges.has(`${u}->${v}`) || placed.has(v)) continue
      layer[v] = Math.max(layer[v], layer[u] + 1)
      inDeg[v] = Math.max(0, inDeg[v] - 1)
      if (inDeg[v] === 0) queue.push(v)
    }
  }

  const maxL = Math.max(0, ...Object.values(layer))
  const layers: string[][] = Array.from({ length: maxL + 1 }, () => [])
  for (const id of order) layers[layer[id]].push(id)

  for (let l = 1; l < layers.length; l++) {
    const prevIdx: Record<string, number> = {}
    layers[l - 1].forEach((id, i) => {
      prevIdx[id] = i
    })
    layers[l].sort((a, b) => {
      const avg = (nid: string) => {
        const ps = preds[nid].filter((p) => prevIdx[p] !== undefined)
        return ps.length ? ps.reduce((s, p) => s + prevIdx[p], 0) / ps.length : 999
      }
      return avg(a) - avg(b)
    })
  }

  return { layers, preds, succs, layer, cycleEdges, hasCycle: cycleEdges.size > 0 }
}

export type Rect = { x: number; y: number; w: number; h: number }

export type StepDagLayout = {
  topo: TopoLayers
  stageW: number
  stageH: number
  nodePos: Record<string, Rect>
  extInPos: Record<string, Rect>
  extOutPos: Record<string, Rect>
}

export type StepDagInput = Pick<SpecStepsPayload, 'nodes' | 'edges' | 'externalIn' | 'externalOut'>

export type StepLayoutOpts = {
  nodeW?: number
  nodeH?: number
  gapX?: number
  gapY?: number
  portW?: number
  portH?: number
}

export function layoutStepDag(stepsPayload: StepDagInput, opts?: StepLayoutOpts): StepDagLayout {
  const NODE_W = opts?.nodeW || 214
  const NODE_H = opts?.nodeH || 74
  const GAP_X = opts?.gapX || 22
  const GAP_Y = opts?.gapY || 38
  const PORT_W = opts?.portW || 190
  const PORT_H = opts?.portH || 26
  const PAD_X = 24
  const PAD_Y = 18

  const nodes = stepsPayload.nodes || []
  const edges = stepsPayload.edges || []
  const extIn = stepsPayload.externalIn || []
  const extOut = stepsPayload.externalOut || []

  const topo = computeTopoLayers(
    nodes.map((n) => n.id),
    edges
  )
  const maxCols = Math.max(1, ...topo.layers.map((l) => l.length), extIn.length, extOut.length)
  const stageW = Math.max(420, PAD_X * 2 + maxCols * NODE_W + (maxCols - 1) * GAP_X)

  let curY = PAD_Y
  const extInPos: Record<string, Rect> = {}
  if (extIn.length) {
    const rowW = extIn.length * PORT_W + (extIn.length - 1) * 12
    let sx = (stageW - rowW) / 2
    for (const p of extIn) {
      extInPos[p.id] = { x: sx, y: curY, w: PORT_W, h: PORT_H }
      sx += PORT_W + 12
    }
    curY += PORT_H + 34
  }

  const nodePos: Record<string, Rect> = {}
  for (const row of topo.layers) {
    const rowW = row.length * NODE_W + (row.length - 1) * GAP_X
    let sx = (stageW - rowW) / 2
    for (const id of row) {
      nodePos[id] = { x: sx, y: curY, w: NODE_W, h: NODE_H }
      sx += NODE_W + GAP_X
    }
    curY += NODE_H + GAP_Y
  }

  const extOutPos: Record<string, Rect> = {}
  if (extOut.length) {
    curY += 2
    const rowW = extOut.length * PORT_W + (extOut.length - 1) * 12
    let sx = (stageW - rowW) / 2
    for (const p of extOut) {
      extOutPos[p.id] = { x: sx, y: curY, w: PORT_W, h: PORT_H }
      sx += PORT_W + 12
    }
    curY += PORT_H + PAD_Y
  } else {
    curY += PAD_Y - GAP_Y + 12
  }

  const stageH = Math.max(260, curY)
  return { topo, stageW, stageH, nodePos, extInPos, extOutPos }
}

export function computeChainHighlight(
  focusId: string | null | undefined,
  preds: Record<string, string[]>,
  succs: Record<string, string[]>
): { ancSet: Set<string>; descSet: Set<string> } {
  const ancSet = new Set<string>()
  const descSet = new Set<string>()
  if (!focusId) return { ancSet, descSet }
  const q1 = [focusId]
  while (q1.length) {
    const u = q1.shift()
    if (!u) continue
    for (const p of preds[u] || []) {
      if (!ancSet.has(p)) {
        ancSet.add(p)
        q1.push(p)
      }
    }
  }
  const q2 = [focusId]
  while (q2.length) {
    const u = q2.shift()
    if (!u) continue
    for (const s of succs[u] || []) {
      if (!descSet.has(s)) {
        descSet.add(s)
        q2.push(s)
      }
    }
  }
  return { ancSet, descSet }
}

export function bezierPath(x1: number, y1: number, x2: number, y2: number): string {
  const dy = Math.max(22, Math.abs(y2 - y1) * 0.48)
  return `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${x1.toFixed(1)} ${(y1 + dy).toFixed(1)}, ${x2.toFixed(1)} ${(y2 - dy).toFixed(1)}, ${x2.toFixed(1)} ${(y2 - 2).toFixed(1)}`
}

// ── Layer-1 React Flow Spec group layout ──────────────────────────────────

export type SpecFlowItem =
  | { kind: 'node'; id: string; node: SubTaskNode }
  | { kind: 'fold-done'; id: string; ids: string[] }
  | { kind: 'fold-pend'; id: string; ids: string[] }

export type SpecFlowSpecInput = {
  specKey: string
  items: SpecFlowItem[]
  edges: Array<[string, string]>
}

export type SpecFlowItemPos = { id: string; x: number; y: number; w: number; h: number }

export type SpecFlowGroupLayout = {
  specKey: string
  x: number
  y: number
  w: number
  h: number
  headerH: number
  items: SpecFlowItemPos[]
}

export type SpecFlowLayoutOpts = {
  nodeW?: number
  nodeH?: number
  foldW?: number
  foldH?: number
  gapX?: number
  gapY?: number
  pad?: number
  headerH?: number
  groupGap?: number
  maxRowW?: number
  minGroupW?: number
}

export type SpecFlowLayout = {
  groups: SpecFlowGroupLayout[]
  width: number
  height: number
}

export function layoutSpecFlowGraph(specs: SpecFlowSpecInput[], opts?: SpecFlowLayoutOpts): SpecFlowLayout {
  const NODE_W = opts?.nodeW ?? 210
  const NODE_H = opts?.nodeH ?? 74
  const FOLD_W = opts?.foldW ?? 196
  const FOLD_H = opts?.foldH ?? 58
  const GAP_X = opts?.gapX ?? 16
  const GAP_Y = opts?.gapY ?? 26
  const PAD = opts?.pad ?? 14
  const HEADER_H = opts?.headerH ?? 38
  const GROUP_GAP = opts?.groupGap ?? 28
  const MAX_ROW_W = opts?.maxRowW ?? 1440
  const MIN_GROUP_W = opts?.minGroupW ?? 280

  const measuredGroups: Array<Omit<SpecFlowGroupLayout, 'x' | 'y'>> = []

  for (const spec of specs) {
    const itemMap = new Map(spec.items.map((it) => [it.id, it]))
    const topo = computeTopoLayers(
      spec.items.map((it) => it.id),
      spec.edges
    )
    const rows = topo.layers.filter((r) => r.length > 0)
    const sizeOf = (id: string) => {
      const item = itemMap.get(id)
      const isFold = item && item.kind !== 'node'
      return { w: isFold ? FOLD_W : NODE_W, h: isFold ? FOLD_H : NODE_H }
    }
    const rowW = rows.map((row) => {
      const sum = row.reduce((acc, id) => acc + sizeOf(id).w, 0)
      return sum + Math.max(0, row.length - 1) * GAP_X
    })
    const rowH = rows.map((row) => Math.max(NODE_H, ...row.map((id) => sizeOf(id).h)))
    const contentW = rowW.length ? Math.max(...rowW) : NODE_W
    const groupW = Math.max(MIN_GROUP_W, contentW + PAD * 2, 250)
    const contentH = rowH.reduce((acc, h) => acc + h, 0) + Math.max(0, rows.length - 1) * GAP_Y
    const groupH = HEADER_H + PAD + contentH + PAD

    const items: SpecFlowItemPos[] = []
    let cursorY = HEADER_H + PAD
    rows.forEach((row, rIdx) => {
      let cursorX = PAD + (groupW - PAD * 2 - rowW[rIdx]) / 2
      for (const id of row) {
        const sz = sizeOf(id)
        items.push({ id, x: cursorX, y: cursorY + (rowH[rIdx] - sz.h) / 2, w: sz.w, h: sz.h })
        cursorX += sz.w + GAP_X
      }
      cursorY += rowH[rIdx] + GAP_Y
    })

    measuredGroups.push({ specKey: spec.specKey, w: groupW, h: groupH, headerH: HEADER_H, items })
  }

  const groups: SpecFlowGroupLayout[] = []
  let cursorX = 0
  let cursorY = 0
  let rowH = 0
  let maxW = 0
  for (const g of measuredGroups) {
    if (cursorX > 0 && cursorX + g.w > MAX_ROW_W) {
      cursorX = 0
      cursorY += rowH + GROUP_GAP
      rowH = 0
    }
    groups.push({ ...g, x: cursorX, y: cursorY })
    cursorX += g.w + GROUP_GAP
    rowH = Math.max(rowH, g.h)
    maxW = Math.max(maxW, cursorX - GROUP_GAP)
  }
  return { groups, width: maxW, height: cursorY + rowH }
}
