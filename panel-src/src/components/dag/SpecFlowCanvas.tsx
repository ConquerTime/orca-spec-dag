import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { Edge, EdgeTypes, Node, NodeTypes } from '@xyflow/react'
import {
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow
} from '@xyflow/react'
import type {
  CrossSpecEdge,
  SpecSwimlane,
  SubTaskNode
} from '../../../../plugin/src/protocol'
import { dashboardActions, nodeMatchesFilter, useDashboardStore } from '../../store/useDashboardStore'
import { isCriticalEdge } from '../../lib/criticalPathUi'
import {
  layoutSpecFlowGraph,
  type SpecFlowItem,
  type SpecFlowSpecInput
} from '../../lib/dagLayout'
import { Icon } from '../icons/Icon'
import SpecGroupNode, { type SpecGroupNodeType } from './nodes/SpecGroupNode'
import SubTaskFlowNode, { type SubTaskFlowNodeType } from './nodes/SubTaskFlowNode'
import SemanticEdge, {
  semanticStroke,
  type SemanticEdgeKind,
  type SemanticEdgeType
} from './edges/SemanticEdge'

const nodeTypes: NodeTypes = {
  specGroup: SpecGroupNode as unknown as NodeTypes[string],
  subTaskNode: SubTaskFlowNode as unknown as NodeTypes[string]
}
const edgeTypes: EdgeTypes = {
  semantic: SemanticEdge as unknown as EdgeTypes[string]
}

type LaneFlowModel = {
  sp: SpecSwimlane
  isCollapsed: boolean
  displayItems: Map<string, SpecFlowItem>
  displayEdges: Array<[string, string]>
  nodeToDisplayId: Map<string, string>
  spInput: SpecFlowSpecInput
}

function buildModels(
  specs: SpecSwimlane[],
  state: {
    filter: ReturnType<typeof useDashboardStore>['filter']
    search: string
    onlyAnom: boolean
    allUnfolded: boolean
    unfoldedSpecs: Record<string, boolean>
    collapsedSpecs: Record<string, boolean>
  }
): LaneFlowModel[] {
  const out: LaneFlowModel[] = []
  for (const sp of specs) {
    const filteredNodes = sp.nodes.filter((n) =>
      nodeMatchesFilter(n, state.filter, state.search, state.onlyAnom)
    )
    if (filteredNodes.length === 0 && (state.filter !== 'all' || state.search || state.onlyAnom)) continue

    const isCollapsed = Boolean(state.collapsedSpecs[sp.specKey])
    const shouldFold =
      sp.foldMeta.autoFold &&
      !state.allUnfolded &&
      !state.unfoldedSpecs[sp.specKey] &&
      state.filter === 'all' &&
      !state.search &&
      !state.onlyAnom

    const doneFoldSet = new Set(shouldFold ? sp.foldMeta.completedBaselineIds : [])
    const pendFoldSet = new Set(shouldFold ? sp.foldMeta.pendingQueueIds : [])
    const doneFoldId = `fold-done-${sp.specKey}`
    const pendFoldId = `fold-pend-${sp.specKey}`

    const displayItems = new Map<string, SpecFlowItem>()
    const nodeToDisplayId = new Map<string, string>()
    const items: SpecFlowItem[] = []

    if (!isCollapsed) {
      if (doneFoldSet.size > 0) {
        const it: SpecFlowItem = { kind: 'fold-done', id: doneFoldId, ids: [...doneFoldSet] }
        displayItems.set(it.id, it)
        items.push(it)
        for (const id of doneFoldSet) nodeToDisplayId.set(id, doneFoldId)
      }
      for (const n of filteredNodes) {
        if (doneFoldSet.has(n.id) || pendFoldSet.has(n.id)) continue
        const it: SpecFlowItem = { kind: 'node', id: n.id, node: n }
        displayItems.set(n.id, it)
        items.push(it)
        nodeToDisplayId.set(n.id, n.id)
      }
      if (pendFoldSet.size > 0) {
        const it: SpecFlowItem = { kind: 'fold-pend', id: pendFoldId, ids: [...pendFoldSet] }
        displayItems.set(it.id, it)
        items.push(it)
        for (const id of pendFoldSet) nodeToDisplayId.set(id, pendFoldId)
      }
    }

    const displayEdges: Array<[string, string]> = []
    const seenEdge = new Set<string>()
    if (!isCollapsed) {
      for (const e of sp.intraEdges) {
        const u = nodeToDisplayId.get(e.from)
        const v = nodeToDisplayId.get(e.to)
        if (!u || !v || u === v) continue
        const key = `${u}->${v}`
        if (seenEdge.has(key)) continue
        seenEdge.add(key)
        displayEdges.push([u, v])
      }
    }

    out.push({
      sp,
      isCollapsed,
      displayItems,
      displayEdges,
      nodeToDisplayId,
      spInput: { specKey: sp.specKey, items, edges: displayEdges }
    })
  }
  return out
}

type FlowCanvasProps = {
  models: LaneFlowModel[]
  crossSpecEdges: CrossSpecEdge[]
}

function SpecFlowInner({ models, crossSpecEdges }: FlowCanvasProps) {
  const state = useDashboardStore()
  const rf = useReactFlow()
  const modelBySpec = useMemo(() => new Map(models.map((m) => [m.sp.specKey, m])), [models])

  const layout = useMemo(
    () => layoutSpecFlowGraph(models.map((m) => m.spInput)),
    [models]
  )

  const nodes = useMemo<Node[]>(() => {
    const out: Node[] = []
    const groupById = new Map(layout.groups.map((g) => [g.specKey, g]))
    for (const m of models) {
      const g = groupById.get(m.sp.specKey)
      if (!g) continue
      const groupId = `group-${m.sp.specKey}`
      const groupData: SpecGroupNodeType['data'] = {
        spec: m.sp,
        collapsed: m.isCollapsed
      }
      out.push({
        id: groupId,
        type: 'specGroup',
        position: { x: g.x, y: g.y },
        width: g.w,
        height: g.h,
        style: { width: g.w, height: g.h },
        data: groupData,
        selectable: false,
        draggable: false,
        connectable: false,
        zIndex: 0
      })
      if (m.isCollapsed) continue
      for (const itemPos of g.items) {
        const item = m.displayItems.get(itemPos.id)
        if (!item) continue
        const nodeId = item.kind === 'node' ? item.node.id : item.id
        const isSelected =
          item.kind === 'node' &&
          state.selectedKind === 'node' &&
          state.selectedSpecKey === m.sp.specKey &&
          state.selectedNodeId === nodeId
        const isExpanded =
          item.kind === 'node' &&
          state.stepPaneOpen &&
          state.selectedSpecKey === m.sp.specKey &&
          state.selectedNodeId === nodeId
        const flashNonce =
          item.kind === 'node' &&
          state.flashNode &&
          state.flashNode.specKey === m.sp.specKey &&
          state.flashNode.nodeId === nodeId
            ? state.flashNode.nonce
            : undefined
        const childData: SubTaskFlowNodeType['data'] =
          item.kind === 'node'
            ? {
                spec: m.sp,
                variant: 'node',
                node: item.node,
                selected: isSelected,
                expanded: isExpanded,
                flashNonce
              }
            : {
                spec: m.sp,
                variant: 'fold',
                foldKind: item.kind === 'fold-done' ? 'done' : 'pend',
                foldIds: item.ids
              }
        out.push({
          id: `node-${m.sp.specKey}--${item.id}`,
          type: 'subTaskNode',
          parentId: groupId,
          extent: 'parent',
          position: { x: itemPos.x, y: itemPos.y },
          width: itemPos.w,
          height: itemPos.h,
          style: { width: itemPos.w, height: itemPos.h },
          data: childData,
          selectable: false,
          draggable: false,
          connectable: false,
          zIndex: 1
        })
      }
    }
    return out
  }, [models, layout, state.selectedKind, state.selectedSpecKey, state.selectedNodeId, state.stepPaneOpen, state.flashNode])

  const edges = useMemo<Edge[]>(() => {
    const out: SemanticEdgeType[] = []
    for (const m of models) {
      if (m.isCollapsed) continue
      m.displayEdges.forEach(([u, v], idx) => {
        const critical = isCriticalEdge(m.sp.criticalPath, u, v)
        const stroke = critical ? '#F59E0B' : m.sp.color
        out.push({
          id: `intra-${m.sp.specKey}-${idx}-${u}->${v}`,
          source: `node-${m.sp.specKey}--${u}`,
          target: `node-${m.sp.specKey}--${v}`,
          type: 'semantic',
          data: {
            kind: 'intra',
            stroke,
            strokeWidth: critical ? 2.2 : 1.35,
            highlight: '',
            critical
          },
          markerEnd: {
            type: MarkerType.ArrowClosed,
            color: stroke,
            width: critical ? 13 : 12,
            height: critical ? 13 : 12,
            markerUnits: 'userSpaceOnUse'
          }
        })
      })
    }
    for (const ce of crossSpecEdges) {
      const fromModel = modelBySpec.get(ce.fromSpecKey)
      const toModel = modelBySpec.get(ce.toSpecKey)
      if (!fromModel || !toModel || fromModel.isCollapsed || toModel.isCollapsed) continue
      const fromDisplay = fromModel.nodeToDisplayId.get(ce.fromNodeId)
      const toDisplay = toModel.nodeToDisplayId.get(ce.toNodeId)
      if (!fromDisplay || !toDisplay) continue
      const kind: SemanticEdgeKind = ce.active ? 'cross-active' : 'cross-closed'
      out.push({
        id: `cross-${ce.id}`,
        source: `node-${ce.fromSpecKey}--${fromDisplay}`,
        target: `node-${ce.toSpecKey}--${toDisplay}`,
        type: 'semantic',
        animated: ce.active,
        data: { kind, highlight: '' },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: semanticStroke(kind),
          width: 13,
          height: 13,
          markerUnits: 'userSpaceOnUse'
        }
      })
    }
    return out
  }, [models, crossSpecEdges, modelBySpec])

  // Alert / cross-spec jump: smoothly center the target node in the flow graph.
  const focusNonce = state.focusRequest?.nonce
  const focusNodeId = state.focusRequest?.nodeId
  const focusSpecKey = state.focusRequest?.specKey
  useEffect(() => {
    if (!focusNonce || !focusSpecKey) return
    const m = modelBySpec.get(focusSpecKey)
    if (!m) return
    let targetId = ''
    if (focusNodeId) {
      const displayId = m.nodeToDisplayId.get(focusNodeId)
      if (displayId && !m.isCollapsed) {
        targetId = `node-${focusSpecKey}--${displayId}`
      }
    }
    if (!targetId) targetId = `group-${focusSpecKey}`
    const timer = setTimeout(() => {
      void rf.fitView({ nodes: [{ id: targetId }], duration: 350, maxZoom: 1.25 })
    }, 30)
    return () => clearTimeout(timer)
  }, [focusNonce, focusNodeId, focusSpecKey, modelBySpec, rf])

  const miniMapColor = (n: Node) => {
    if (n.type === 'specGroup') {
      return (n.data as SpecGroupNodeType['data']).spec.color || '#64748B'
    }
    const d = n.data as SubTaskFlowNodeType['data']
    if (d.variant === 'fold') return d.foldKind === 'done' ? '#10B981' : '#64748B'
    if (d.node) {
      switch (d.node.status) {
        case 'completed':
          return '#10B981'
        case 'in_progress':
          return '#3B82F6'
        case 'ready':
          return '#F59E0B'
        case 'failed':
        case 'blocked':
          return '#F43F5E'
        default:
          return '#64748B'
      }
    }
    return '#64748B'
  }

  const crossActiveCount = crossSpecEdges.filter((e) => e.active).length

  return (
    <>
      <div className="flow-canvas-toolbar">
        <span className="flow-canvas-title">Spec 图谱</span>
        <span>
          {models.length} Spec · {nodes.filter((n) => n.type === 'subTaskNode').length} 节点
        </span>
        <span className="leg-item" title="Spec 内依赖（泳道主题色）">
          <span className="leg-line normal" style={{ background: 'var(--cyan)' }} />
          组内依赖
        </span>
        <span className="leg-item" title="活跃跨 Spec 阻塞依赖（红色虚线流动）">
          <span className="leg-line" style={{ borderTop: '2px dashed #F43F5E', height: 0 }} />
          跨 Spec 活跃 ({crossActiveCount})
        </span>
        <span className="leg-item" title="已关闭的跨 Spec 前置（低饱和青虚线）">
          <span className="leg-line" style={{ borderTop: '2px dashed #0E7490', height: 0 }} />
          跨 Spec 已关闭
        </span>
        <span style={{ marginLeft: 'auto' }}>双指捏合缩放 · 拖拽平移</span>
      </div>
      <div className="flow-canvas-wrap">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          panOnDrag
          zoomOnScroll
          zoomOnPinch
          minZoom={0.2}
          maxZoom={1.8}
          defaultViewport={state.flowViewport ?? undefined}
          fitView={!state.flowViewport}
          fitViewOptions={{ padding: 0.15, maxZoom: 1 }}
          onMoveEnd={(_event, viewport) => dashboardActions.setFlowViewport(viewport)}
          proOptions={{ hideAttribution: true }}
          colorMode={state.theme === 'light' ? 'light' : 'dark'}
        >
          <MiniMap
            pannable
            zoomable
            nodeColor={miniMapColor}
            nodeStrokeColor="transparent"
            maskColor={state.theme === 'dark' ? 'rgba(8, 11, 17, 0.45)' : 'rgba(241, 245, 249, 0.55)'}
            maskStrokeColor="transparent"
            style={{ background: 'var(--bg-panel)', border: '1px solid var(--border)', borderRadius: 6 }}
          />
        </ReactFlow>
      </div>
    </>
  )
}

const MemoSpecFlowInner = memo(SpecFlowInner)

export default function SpecFlowCanvas() {
  const state = useDashboardStore()
  const dash = state.dashboard
  const specs = useMemo(() => {
    if (!dash) return []
    return dash.specs.filter((sp) => state.specFilter === 'all' || sp.specKey === state.specFilter)
  }, [dash, state.specFilter])

  const models = useMemo(
    () =>
      buildModels(specs, {
        filter: state.filter,
        search: state.search,
        onlyAnom: state.onlyAnom,
        allUnfolded: state.allUnfolded,
        unfoldedSpecs: state.unfoldedSpecs,
        collapsedSpecs: state.collapsedSpecs
      }),
    [specs, state.filter, state.search, state.onlyAnom, state.allUnfolded, state.unfoldedSpecs, state.collapsedSpecs]
  )

  const fullWidth = !state.stepPaneOpen
  if (!dash) return <div className={`flow-pane${fullWidth ? ' full-width' : ''}`} />

  if (models.length === 0) {
    const msg = specs.length === 0 ? dash.emptyMessage || '当前无匹配 Spec 泳道' : '筛选条件下无匹配节点'
    return (
      <div className={`flow-pane${fullWidth ? ' full-width' : ''}`}>
        <div className="flow-pane-empty">
          <div className="empty-state">{msg}</div>
        </div>
      </div>
    )
  }

  return (
    <div className={`flow-pane${fullWidth ? ' full-width' : ''}`}>
      <ReactFlowProvider>
        <MemoSpecFlowInner models={models} crossSpecEdges={dash.crossSpecEdges} />
      </ReactFlowProvider>
    </div>
  )
}
