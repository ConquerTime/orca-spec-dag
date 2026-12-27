import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { Edge, Node, NodeTypes, EdgeTypes, NodeMouseHandler } from '@xyflow/react'
import {
  MarkerType,
  ReactFlow,
  ReactFlowProvider,
  MiniMap,
  useReactFlow,
  useViewport
} from '@xyflow/react'
import type { SpecStepsPayload, SubTaskNode } from '../../../../plugin/src/protocol'
import {
  dashboardActions,
  findNode,
  findSpec,
  useDashboardStore
} from '../../store/useDashboardStore'
import { computeChainHighlight, layoutStepDag } from '../../lib/dagLayout'
import { focusSteps, groupSteps } from '../../lib/stepGroups'
import StepGroups from './StepGroups'
import { Icon } from '../icons/Icon'
import StepFlowNode, { type StepFlowNodeType, type StepHighlight } from './nodes/StepFlowNode'
import ExternalPortNode, { type ExtPortNodeType } from './nodes/ExternalPortNode'
import SemanticEdge, {
  SEMANTIC_EDGE_COLORS,
  type SemanticEdgeKind,
  type SemanticEdgeType
} from './edges/SemanticEdge'

const nodeTypes: NodeTypes = {
  stepNode: StepFlowNode as unknown as NodeTypes[string],
  extPortNode: ExternalPortNode as unknown as NodeTypes[string]
}

const edgeTypes: EdgeTypes = {
  semantic: SemanticEdge as unknown as EdgeTypes[string]
}

const EXT_ID_IN = (id: string) => `ext-in-${id}`
const EXT_ID_OUT = (id: string) => `ext-out-${id}`

const STATUS_COLORS: Record<string, string> = {
  completed: '#10B981',
  in_progress: '#3B82F6',
  ready: '#F59E0B',
  failed: '#F43F5E',
  blocked: '#F43F5E',
  pending: '#64748B'
}

function markerFor(kind: SemanticEdgeKind) {
  return {
    type: MarkerType.ArrowClosed,
    color: SEMANTIC_EDGE_COLORS[kind] || SEMANTIC_EDGE_COLORS.normal,
    width: 14,
    height: 14,
    markerUnits: 'userSpaceOnUse' as const
  }
}

function computeFocus(
  id: string,
  isSelected: boolean,
  focusId: string | null,
  ancSet: Set<string>,
  descSet: Set<string>
): StepHighlight {
  if (!focusId) return isSelected ? 'selected' : 'normal'
  if (id === focusId) return isSelected ? 'selected' : 'normal'
  if (ancSet.has(id)) return 'ancestor'
  if (descSet.has(id)) return 'descendant'
  return 'dimmed'
}

type FlowHeaderProps = {
  grouped: boolean
  focused: boolean
  onToggleView: () => void
  data: SpecStepsPayload
  node: SubTaskNode
  stepScope: 'current' | 'history'
  historyRunId: string | null
  zoom: number
  miniMapOpen: boolean
  onToggleMiniMap: () => void
  onFit: () => void
  onZoomIn: () => void
  onZoomOut: () => void
}

function StepHeadLegend({
  grouped,
  focused,
  onToggleView,
  data,
  node,
  stepScope,
  historyRunId,
  zoom,
  miniMapOpen,
  onToggleMiniMap,
  onFit,
  onZoomIn,
  onZoomOut
}: FlowHeaderProps) {
  const histRuns = data.availableHistoryRuns || []
  const activeHistory = historyRunId || (node.isSpecLevelSlot ? '' : data.activeRunId || '')
  return (
    <>
      <div className="step-head">
        <div style={{ minWidth: 0 }}>
          <div className="step-head-sub">
            {stepScope === 'current' ? '当前 Run' : '历史 Run'}{focused ? ' · 所选依赖组' : ''} · {data.nodes.length} 步 ·{' '}
            {data.edges.length} 条依赖{data.hasCycle ? ' · 含环路' : ''}
          </div>
          <div className="step-head-title">
            {node.issueNumber ? `#${node.issueNumber} ` : node.isSpecLevelSlot ? '未归子票 · ' : ''}
            {node.title}
          </div>
        </div>
        <div className="step-controls">
          <div className="seg-switch">
            <button
              className={`seg-btn${stepScope === 'current' ? ' active' : ''}`}
              data-scope="current"
              title="当前活跃 Run 步骤"
              type="button"
              onClick={() => dashboardActions.setStepScope('current')}
            >
              当前
            </button>
            <button
              className={`seg-btn${stepScope === 'history' ? ' active' : ''}`}
              data-scope="history"
              title="历史关联 Run 步骤"
              type="button"
              disabled={histRuns.length === 0}
              onClick={() => dashboardActions.setStepScope('history')}
            >
              历史 ({histRuns.length})
            </button>
          </div>
          {stepScope === 'history' && histRuns.length > 1 ? (
            <select
              id="step-hist-select"
              className="picker-select"
              style={{ maxWidth: 130, fontSize: 10, padding: '2px 5px' }}
              value={activeHistory}
              onChange={(e) => dashboardActions.setStepHistoryRunId(e.target.value)}
            >
              {node.isSpecLevelSlot && <option value="">全部历史</option>}
              {histRuns.map((r) => (
                <option key={r.runId} value={r.runId}>
                  {r.runId.slice(0, 10)} ({r.taskCount})
                </option>
              ))}
            </select>
          ) : null}
          <button className="seg-btn sg-view" type="button" onClick={onToggleView}>
            <Icon name={grouped ? 'layers' : focused ? 'chevron-left' : 'list'} size={12} />
            {grouped ? '全图' : focused ? '返回分组' : '分组'}
          </button>
          {!grouped && (
            <>
              <button
                className={`icon-btn${miniMapOpen ? ' active' : ''}`}
                id="step-minimap"
                title={miniMapOpen ? '隐藏缩略图' : '显示缩略图'}
                type="button"
                onClick={onToggleMiniMap}
              >
                <Icon name="list" size={12} />
              </button>
              <button className="icon-btn" id="step-fit" title="适应视口" type="button" onClick={onFit}>
                <Icon name="fit" size={12} />
              </button>
              <button className="icon-btn" id="step-zout" title="缩小" type="button" onClick={onZoomOut}>
                <Icon name="zoom-out" size={12} />
              </button>
              <span
                id="step-zlbl"
                style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: 10,
                  minWidth: 32,
                  textAlign: 'center'
                }}
              >
                {Math.round(zoom * 100)}%
              </span>
              <button className="icon-btn" id="step-zin" title="放大" type="button" onClick={onZoomIn}>
                <Icon name="zoom-in" size={12} />
              </button>
            </>
          )}
          <button
            className="icon-btn"
            id="step-close"
            title="收起步骤图"
            type="button"
            onClick={() => dashboardActions.closeStepPane()}
          >
            <Icon name="close" size={12} />
          </button>
        </div>
      </div>
      {!grouped && <div className="step-legend">
        <span className="leg-item" title="普通执行边：生成 / 实现步骤衔接">
          <span className="leg-line normal" />
          <Icon name="code" size={10} />
        </span>
        <span className="leg-item" title="评审边：审查 / 验收步骤衔接">
          <span className="leg-line review" />
          <Icon name="shield-check" size={10} />
        </span>
        <span className="leg-item" title="返工边：修复 / 重跑 / 复审回环">
          <span className="leg-line rework" />
          <Icon name="rotate-ccw" size={10} />
        </span>
        <span className="leg-item" title="同步 / 隔离边：主干同步或隔离补验">
          <span className="leg-line sync" />
          <Icon name="git-branch" size={10} />
        </span>
        <span className="leg-item" title="失败边：上游步骤执行失败（虚线粗边）">
          <span className="leg-line failed" />
          <Icon name="alert-triangle" size={10} />
        </span>
        <span className="leg-item" title="外部边：跨任务 / 跨 Spec 的上下游步骤">
          <span className="leg-line ext" />
          <Icon name="arrow-up-right" size={10} />
        </span>
        <span style={{ marginLeft: 'auto' }}>双指捏合缩放 · 拖拽平移</span>
      </div>}
    </>
  )
}

type StepFlowCanvasProps = {
  data: SpecStepsPayload
  node: SubTaskNode
}

function StepFlowCanvas({ data: all, node }: StepFlowCanvasProps) {
  const index = useMemo(() => groupSteps(all), [all])
  const [grouped, setGrouped] = useState(() => index.wide || all.nodes.length > 10)
  const [groupId, setGroupId] = useState<string | null>(null)
  const group = groupId ? index.membership.get(groupId) : undefined
  const data = useMemo(() => group ? focusSteps(all, group) : all, [all, group])
  const state = useDashboardStore()
  const rf = useReactFlow()
  const layout = useMemo(() => layoutStepDag(data), [data])
  const { zoom } = useViewport()
  const [hoveredStepId, setHoveredStepId] = useState<string | null>(null)
  const [miniMapOpen, setMiniMapOpen] = useState(false)
  const didFitRef = useRef('')

  const selected = state.selectedKind === 'step' ? state.selectedStepId : null
  const focusId = hoveredStepId || (selected && layout.nodePos[selected] ? selected : null)
  const { ancSet, descSet } = useMemo(
    () => computeChainHighlight(focusId, layout.topo.preds, layout.topo.succs),
    [focusId, layout]
  )
  const inChain = (id: string) => !focusId || id === focusId || ancSet.has(id) || descSet.has(id)

  const maxTok = useMemo(() => Math.max(1, ...data.nodes.map((n) => n.tokens.total)), [data.nodes])

  const statusById = useMemo(() => {
    const m = new Map<string, string>()
    for (const n of data.nodes) m.set(n.id, n.status)
    return m
  }, [data.nodes])

  const nodes = useMemo<Node[]>(() => {
    const out: Node[] = []
    for (const st of data.nodes) {
      const p = layout.nodePos[st.id]
      if (!p) continue
      const isSel = state.selectedKind === 'step' && state.selectedStepId === st.id
      const highlight = computeFocus(st.id, isSel, focusId, ancSet, descSet)
      const dataNode: StepFlowNodeType['data'] = {
        step: st,
        highlight,
        selected: isSel,
        maxTokens: maxTok
      }
      out.push({
        id: st.id,
        type: 'stepNode',
        position: { x: p.x, y: p.y },
        width: p.w,
        height: p.h,
        style: { width: p.w, height: p.h },
        data: dataNode
      })
    }
    for (const ext of data.externalIn) {
      const p = layout.extInPos[ext.id]
      if (!p) continue
      const dimmed = Boolean(focusId) && !ext.targetIds.some(inChain)
      const dataNode: ExtPortNodeType['data'] = { kind: 'in', title: ext.title, dimmed }
      out.push({
        id: EXT_ID_IN(ext.id),
        type: 'extPortNode',
        position: { x: p.x, y: p.y },
        width: p.w,
        height: p.h,
        style: { width: p.w, height: p.h },
        data: dataNode,
        selectable: false
      })
    }
    for (const ext of data.externalOut) {
      const p = layout.extOutPos[ext.id]
      if (!p) continue
      const dimmed = Boolean(focusId) && !ext.sourceIds.some(inChain)
      const dataNode: ExtPortNodeType['data'] = { kind: 'out', title: ext.title, dimmed }
      out.push({
        id: EXT_ID_OUT(ext.id),
        type: 'extPortNode',
        position: { x: p.x, y: p.y },
        width: p.w,
        height: p.h,
        style: { width: p.w, height: p.h },
        data: dataNode,
        selectable: false
      })
    }
    return out
  }, [data, layout, state.selectedKind, state.selectedStepId, focusId, ancSet, descSet, maxTok])

  const edges = useMemo<Edge[]>(() => {
    const out: SemanticEdgeType[] = []
    data.edges.forEach((e, idx) => {
      if (!layout.nodePos[e.from] || !layout.nodePos[e.to]) return
      const kind = (e.kind || 'normal') as SemanticEdgeKind
      const animated = statusById.get(e.to) === 'in_progress'
      const highlight = focusId ? (inChain(e.from) && inChain(e.to) ? 'hl' : 'dimmed') : ''
      out.push({
        id: `step-${idx}-${e.from}->${e.to}`,
        source: e.from,
        target: e.to,
        type: 'semantic',
        animated,
        data: { kind, highlight },
        markerEnd: markerFor(kind)
      })
    })
    for (const ext of data.externalIn) {
      const p1 = layout.extInPos[ext.id]
      if (!p1) continue
      for (const tid of ext.targetIds) {
        if (!layout.nodePos[tid]) continue
        const dimmed = Boolean(focusId) && !inChain(tid)
        const animated = statusById.get(tid) === 'in_progress'
        out.push({
          id: `stepext-in-${ext.id}->${tid}`,
          source: EXT_ID_IN(ext.id),
          target: tid,
          type: 'semantic',
          animated,
          data: { kind: 'external', highlight: dimmed ? 'dimmed' : '' },
          markerEnd: markerFor('external')
        })
      }
    }
    for (const ext of data.externalOut) {
      const p2 = layout.extOutPos[ext.id]
      if (!p2) continue
      for (const sid of ext.sourceIds) {
        if (!layout.nodePos[sid]) continue
        const dimmed = Boolean(focusId) && !inChain(sid)
        out.push({
          id: `stepext-out-${sid}->${ext.id}`,
          source: sid,
          target: EXT_ID_OUT(ext.id),
          type: 'semantic',
          animated: false,
          data: { kind: 'external', highlight: dimmed ? 'dimmed' : '' },
          markerEnd: markerFor('external')
        })
      }
    }
    return out
  }, [data, layout, focusId, ancSet, descSet, statusById])

  const fitSignature = `${data.specKey}|${data.scope}|${data.activeRunId}|${data.nodes.length}|${layout.stageW}x${layout.stageH}`
  useEffect(() => {
    if (grouped) {
      didFitRef.current = ''
      return
    }
    if (didFitRef.current === fitSignature) return
    didFitRef.current = fitSignature
    const timer = setTimeout(() => {
      void rf.fitView({ padding: 0.12, maxZoom: 1, duration: 0 })
    }, 30)
    return () => clearTimeout(timer)
  }, [fitSignature, rf, grouped])

  useEffect(() => {
    if (hoveredStepId && !data.nodes.some((n) => n.id === hoveredStepId)) {
      setHoveredStepId(null)
    }
  }, [data.nodes, hoveredStepId])

  const handleNodeEnter: NodeMouseHandler = (_, n) => {
    if (n.type === 'stepNode') setHoveredStepId(n.id)
  }
  const handleNodeLeave: NodeMouseHandler = (_, n) => {
    if (n.type === 'stepNode') setHoveredStepId((cur) => (cur === n.id ? null : cur))
  }
  const handleNodeClick: NodeMouseHandler = (_, n) => {
    if (n.type !== 'stepNode') return
    const step = (n.data as StepFlowNodeType['data']).step
    void dashboardActions.selectStep(step.runId, step.id)
  }

  const miniMapColor = (n: Node) => {
    if (n.type === 'stepNode') {
      const step = (n.data as StepFlowNodeType['data']).step
      return STATUS_COLORS[step.status] || '#64748B'
    }
    return '#06B6D4'
  }

  return (
    <>
      <StepHeadLegend
        grouped={grouped}
        focused={!!group}
        onToggleView={() => {
          setHoveredStepId(null)
          setGroupId(null)
          setGrouped(!grouped)
        }}
        data={data}
        node={node}
        stepScope={state.stepScope}
        historyRunId={state.stepHistoryRunId}
        zoom={zoom}
        miniMapOpen={miniMapOpen}
        onToggleMiniMap={() => setMiniMapOpen((v) => !v)}
        onFit={() => void rf.fitView({ padding: 0.12, maxZoom: 1, duration: 220 })}
        onZoomIn={() => void rf.zoomIn({ duration: 150 })}
        onZoomOut={() => void rf.zoomOut({ duration: 150 })}
      />
      <div className="sg-host" hidden={!grouped}>
        <StepGroups index={index} selected={selected} onFocus={id => {
          setGroupId(id)
          setGrouped(false)
        }} />
      </div>
      {!grouped && <div className="step-flow-wrap">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodeClick={handleNodeClick}
          onNodeMouseEnter={handleNodeEnter}
          onNodeMouseLeave={handleNodeLeave}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          panOnDrag
          zoomOnScroll
          zoomOnPinch
          minZoom={0.2}
          maxZoom={1.8}
          fitView
          fitViewOptions={{ padding: 0.12, maxZoom: 1 }}
          proOptions={{ hideAttribution: true }}
          colorMode={state.theme === 'light' ? 'light' : 'dark'}
        >
          {miniMapOpen ? (
            <MiniMap
              pannable
              zoomable
              nodeColor={miniMapColor}
              nodeStrokeColor="transparent"
              maskColor={state.theme === 'dark' ? 'rgba(8, 11, 17, 0.45)' : 'rgba(241, 245, 249, 0.55)'}
              maskStrokeColor="transparent"
              style={{ background: 'var(--bg-panel)', border: '1px solid var(--border)', borderRadius: 6 }}
            />
          ) : null}
        </ReactFlow>
      </div>}
    </>
  )
}

const MemoStepFlowCanvas = memo(StepFlowCanvas)

export default function StepFlowPane() {
  const state = useDashboardStore()
  if (!state.stepPaneOpen) return null

  const sp = findSpec(state.dashboard, state.selectedSpecKey)
  const node = sp ? findNode(state.dashboard, sp.specKey, state.selectedNodeId) : null
  const data = state.stepsPayload

  if (state.stepLoading) {
    return (
      <div id="step-pane" className="step-pane">
        <div className="step-flow-loading">
          <div className="spinner" />
        </div>
      </div>
    )
  }
  if (!data || !sp || !node) {
    return (
      <div id="step-pane" className="step-pane">
        <div className="empty-state">点击任意子任务展开执行步骤拓扑</div>
      </div>
    )
  }

  if (!data.nodes.length) {
    return (
      <div id="step-pane" className="step-pane">
        <ReactFlowProvider>
          <EmptyStepHeader
            data={data}
            node={node}
            stepScope={state.stepScope}
            historyRunId={state.stepHistoryRunId}
          />
        </ReactFlowProvider>
      </div>
    )
  }

  return (
    <div id="step-pane" className="step-pane">
      <ReactFlowProvider>
        <MemoStepFlowCanvas key={`${data.specKey}:${node.id}:${data.scope}:${data.activeRunId}`} data={data} node={node} />
      </ReactFlowProvider>
    </div>
  )
}

function EmptyStepHeader({
  data,
  node,
  stepScope,
  historyRunId
}: {
  data: SpecStepsPayload
  node: SubTaskNode
  stepScope: 'current' | 'history'
  historyRunId: string | null
}) {
  const histRuns = data.availableHistoryRuns || []
  const activeHistory = historyRunId || (node.isSpecLevelSlot ? '' : data.activeRunId || '')
  return (
    <>
      <div className="step-head">
        <div style={{ minWidth: 0 }}>
          <div className="step-head-sub">
            {stepScope === 'current' ? '当前 Run 步骤' : '历史 Run 步骤'} · {data.nodes.length} 步 /{' '}
            {data.edges.length} 边{data.hasCycle ? ' · 含环路' : ''}
          </div>
          <div className="step-head-title">
            {node.issueNumber ? `#${node.issueNumber} ` : node.isSpecLevelSlot ? '未归子票 · ' : ''}
            {node.title}
          </div>
        </div>
        <div className="step-controls">
          <div className="seg-switch">
            <button
              className={`seg-btn${stepScope === 'current' ? ' active' : ''}`}
              type="button"
              onClick={() => dashboardActions.setStepScope('current')}
            >
              当前
            </button>
            <button
              className={`seg-btn${stepScope === 'history' ? ' active' : ''}`}
              type="button"
              disabled={histRuns.length === 0}
              onClick={() => dashboardActions.setStepScope('history')}
            >
              历史 ({histRuns.length})
            </button>
          </div>
          {stepScope === 'history' && histRuns.length > 1 ? (
            <select
              id="step-hist-select"
              className="picker-select"
              style={{ maxWidth: 130, fontSize: 10, padding: '2px 5px' }}
              value={activeHistory}
              onChange={(e) => dashboardActions.setStepHistoryRunId(e.target.value)}
            >
              {node.isSpecLevelSlot && <option value="">全部历史</option>}
              {histRuns.map((r) => (
                <option key={r.runId} value={r.runId}>
                  {r.runId.slice(0, 10)} ({r.taskCount})
                </option>
              ))}
            </select>
          ) : null}
          <button
            className="icon-btn"
            id="step-close"
            title="收起步骤图"
            type="button"
            onClick={() => dashboardActions.closeStepPane()}
          >
            <Icon name="close" size={12} />
          </button>
        </div>
      </div>
      <div className="empty-state step-flow-empty">
        <div style={{ marginBottom: 10 }}>{data.emptyReason || '暂无执行步骤'}</div>
        {stepScope === 'current' && histRuns.length > 0 ? (
          <button
            className="expand-tab-btn"
            id="btn-switch-history"
            type="button"
            onClick={() => dashboardActions.setStepScope('history')}
          >
            <Icon name="history" size={12} />
            一键切至历史步骤 ({histRuns.length})
          </button>
        ) : null}
      </div>
    </>
  )
}
