import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { SpecSwimlane, SubTaskNode } from '../../../../plugin/src/protocol'
import {
  dashboardActions,
  isCrossLinked,
  nodeMatchesFilter,
  useDashboardStore
} from '../../store/useDashboardStore'
import { bezierPath, computeTopoLayers, type SpecFlowItem } from '../../lib/dagLayout'
import {
  criticalEntry,
  criticalNodeTip,
  criticalRole,
  isCriticalEdge
} from '../../lib/criticalPathUi'
import { fmtDurLong, fmtTok, nodeTimeTip, provCls, provTip, statusTip } from '../../lib/format'
import { useFlash } from '../../hooks/useFlash'
import { Icon, provenanceIcon, statusIcon } from '../icons/Icon'
import { MiniBadges } from '../MiniBadges'

type LaneModel = {
  sp: SpecSwimlane
  isCollapsed: boolean
  topoRows: string[][]
  displayItems: Map<string, SpecFlowItem>
  displayEdges: Array<[string, string]>
}

function buildLaneModels(
  specs: SpecSwimlane[],
  filter: ReturnType<typeof useDashboardStore>['filter'],
  search: string,
  onlyAnom: boolean,
  allUnfolded: boolean,
  unfoldedSpecs: Record<string, boolean>,
  collapsedSpecs: Record<string, boolean>
): LaneModel[] {
  const out: LaneModel[] = []
  for (const sp of specs) {
    const filteredNodes = sp.nodes.filter((n) => nodeMatchesFilter(n, filter, search, onlyAnom))
    if (filteredNodes.length === 0 && (filter !== 'all' || search || onlyAnom)) continue

    const isCollapsed = Boolean(collapsedSpecs[sp.specKey])
    const shouldFold =
      sp.foldMeta.autoFold &&
      allUnfolded === false &&
      !unfoldedSpecs[sp.specKey] &&
      filter === 'all' &&
      !search &&
      !onlyAnom

    const doneFoldSet = new Set(shouldFold ? sp.foldMeta.completedBaselineIds : [])
    const pendFoldSet = new Set(shouldFold ? sp.foldMeta.pendingQueueIds : [])
    const doneFoldId = `fold-done-${sp.specKey}`
    const pendFoldId = `fold-pend-${sp.specKey}`
    const displayItems = new Map<string, SpecFlowItem>()
    const items: SpecFlowItem[] = []
    const nodeToDisplayId = new Map<string, string>()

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

    const displayEdges: Array<[string, string]> = []
    const seenEdge = new Set<string>()
    for (const e of sp.intraEdges) {
      const u = nodeToDisplayId.get(e.from)
      const v = nodeToDisplayId.get(e.to)
      if (!u || !v || u === v) continue
      const key = `${u}->${v}`
      if (seenEdge.has(key)) continue
      seenEdge.add(key)
      displayEdges.push([u, v])
    }

    const topo = computeTopoLayers(
      items.map((it) => it.id),
      displayEdges
    )

    out.push({ sp, isCollapsed, topoRows: topo.layers, displayItems, displayEdges })
  }
  return out
}

function FoldSummaryCard({ sp, kind, ids }: { sp: SpecSwimlane; kind: 'done' | 'pend'; ids: string[] }) {
  const isDone = kind === 'done'
  const stCls = isDone ? 'st-completed' : 'st-pending'
  const ico = isDone ? 'check-circle' : 'lock'
  const label = isDone ? `${ids.length} 已合基线` : `${ids.length} 待开工队列`
  const tip = isDone ? '点击展开全部已合入基线子任务' : '点击展开全部待开工排队子任务'
  return (
    <div
      className={`st-card fold-card ${stCls}`}
      data-unfold-spec={sp.specKey}
      title={tip}
      onClick={(e) => {
        e.stopPropagation()
        dashboardActions.unfoldSpec(sp.specKey)
      }}
    >
      <div className="sc-top">
        <span className="sc-id-wrap">
          <span
            className={`st-ico-${isDone ? 'completed' : 'pending'}`}
            title={isDone ? '已合基线（已完成并合入）' : '待开工队列（等待前置）'}
          >
            <Icon name={ico} size={12} />
          </span>
          <span>{label}</span>
        </span>
        <span title="点击展开">
          <Icon name="unfold" size={11} />
        </span>
      </div>
      <div className="prog-bar" style={{ marginTop: 4 }}>
        <div className={isDone ? 'pb-done' : 'pb-pend'} style={{ width: '100%' }} />
      </div>
    </div>
  )
}

function SubTaskCard({
  sp,
  n,
  isWide,
  selected,
  expanded,
  dimmed,
  flashNonce,
  setHoverCrossNode
}: {
  sp: SpecSwimlane
  n: SubTaskNode
  isWide: boolean
  selected: boolean
  expanded: boolean
  dimmed: boolean
  flashNonce?: number
  setHoverCrossNode: (key: string | null) => void
}) {
  const flash = useFlash(flashNonce)
  const cpRole = criticalRole(sp.criticalPath, n.id)
  const cpEntry = criticalEntry(sp.criticalPath, n.id)
  const cls = [
    'st-card',
    `st-${n.status}`,
    cpRole === 'critical' ? 'cp-critical' : cpRole === 'slack' ? 'cp-slack' : cpRole === 'excluded' ? 'cp-excluded' : '',
    isWide ? 'wide-card' : '',
    selected ? 'selected' : '',
    expanded ? 'expanded' : '',
    dimmed ? 'dimmed' : '',
    flash ? 'flash' : ''
  ]
    .filter(Boolean)
    .join(' ')
  const label = n.issueNumber ? `#${n.issueNumber}` : n.isSpecLevelSlot ? '未归子票' : n.id.slice(0, 6)
  const totTok = n.tokens.historicalTotal.total
  const curTok = n.tokens.currentRun.total
  const prov = n.tokens.provenance
  const shortTitle = n.title.replace(/^\[子票\s*\d+\/\d+\]\s*/, '')
  const selfKey = `${sp.specKey}::${n.id}`

  const stubs: ReactNode[] = []
  for (const c of n.crossDepsIn) {
    stubs.push(
      <span
        key={`in-${c.peerSpecKey || ''}-${c.peerNodeId}`}
        className={`cross-stub${c.active ? ' active-block' : ''}`}
        data-peer-spec={c.peerSpecKey || ''}
        data-peer-node={c.peerNodeId}
        data-self-key={selfKey}
        title={`跨 Spec 前置依赖：${c.peerRepo || ''}${c.label} (${c.peerState || ''}) · 悬停高亮关联节点，点击跳转`}
        onMouseEnter={() => setHoverCrossNode(selfKey)}
        onMouseLeave={() => setHoverCrossNode(null)}
        onClick={(e) => {
          e.stopPropagation()
          if (c.peerSpecKey && c.peerNodeId) void dashboardActions.jumpToNode(c.peerSpecKey, c.peerNodeId)
          else dashboardActions.showToast('外部仓库前置节点')
        }}
      >
        <Icon name="arrow-up-right" size={9} />
        {c.label}
      </span>
    )
  }
  for (const c of n.crossDepsOut.slice(0, 2)) {
    stubs.push(
      <span
        key={`out-${c.peerSpecKey || ''}-${c.peerNodeId}`}
        className="cross-stub"
        data-peer-spec={c.peerSpecKey || ''}
        data-peer-node={c.peerNodeId}
        data-self-key={selfKey}
        title={`下游跨 Spec 依赖：${c.label} · 悬停高亮关联节点，点击跳转`}
        onMouseEnter={() => setHoverCrossNode(selfKey)}
        onMouseLeave={() => setHoverCrossNode(null)}
        onClick={(e) => {
          e.stopPropagation()
          if (c.peerSpecKey && c.peerNodeId) void dashboardActions.jumpToNode(c.peerSpecKey, c.peerNodeId)
          else dashboardActions.showToast('外部仓库前置节点')
        }}
      >
        <Icon name="arrow-up-right" size={9} />→{c.label}
      </span>
    )
  }

  const tip = `${label} ${n.title}\n状态：${statusTip(n.status)}${n.githubState ? ` (GH:${n.githubState})` : ''}${n.localState ? ` (Local:${n.localState})` : ''}\nToken：当前 ${fmtTok(curTok)} / 历史 ${fmtTok(totTok)} · ${provTip(prov)}${nodeTimeTip(n.time)}${criticalNodeTip(sp.criticalPath, n.id)}`

  return (
    <div
      className={cls}
      id={`card-${sp.specKey}--${n.id}`}
      data-spec={sp.specKey}
      data-node={n.id}
      data-path-role={cpRole || undefined}
      title={tip}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('.cross-stub')) return
        void dashboardActions.selectSubTask(sp.specKey, n.id)
      }}
    >
      <div className="sc-top">
        <span className="sc-id-wrap">
          <span className={`st-ico-${n.status}`} title={`状态：${statusTip(n.status)}`}>
            <Icon name={statusIcon(n.status)} size={12} />
          </span>
          <span>{label}</span>
        </span>
        <span className="sc-icons">
          {cpRole === 'critical' ? (
            <span
              className="micro-badge cp-critical"
              title={`关键路径：零余量 · 归零影响 ${fmtDurLong(cpEntry?.impactSec)}`}
            >
              <Icon name="zap" size={9} />
            </span>
          ) : cpRole === 'slack' ? (
            <span
              className="micro-badge cp-slack"
              title={`可延迟 ${fmtDurLong(cpEntry?.slackSec)} · 有余量的并行分支`}
            >
              <Icon name="clock" size={9} />
            </span>
          ) : null}
          <MiniBadges node={n} />
        </span>
      </div>
      <div className="sc-title">{shortTitle}</div>
      <div className="sc-foot">
        <span className={`micro-badge ${provCls(prov)}`} title={`Token 归因：${provTip(prov)}`}>
          <Icon name={provenanceIcon(prov)} size={9} />
          {totTok > 0
            ? fmtTok(totTok)
            : n.isSpecLevelSlot
              ? '—'
              : n.currentStepCount + n.historyStepCount > 0
                ? `${n.currentStepCount}+${n.historyStepCount}`
                : '—'}
        </span>
        <span>
          {n.isSpecLevelSlot
            ? `${n.tokens.dispatchCountTotal} 次派发`
            : n.prs.length
              ? `PR#${n.prs[0].number}`
              : n.currentStepCount > 0
                ? `${n.currentStepCount}步`
                : n.historyStepCount > 0
                  ? `${n.historyStepCount}历`
                  : ''}
        </span>
      </div>
      {stubs.length ? <div className="cross-row">{stubs}</div> : null}
    </div>
  )
}

function SpecLaneBody({
  model,
  hoverCrossNode,
  setHoverCrossNode
}: {
  model: LaneModel
  hoverCrossNode: string | null
  setHoverCrossNode: (key: string | null) => void
}) {
  const state = useDashboardStore()
  const { sp, topoRows, displayItems, displayEdges } = model
  const bodyRef = useRef<HTMLDivElement>(null)
  const [paths, setPaths] = useState<Array<{ d: string; critical: boolean }>>([])

  const draw = useCallback(() => {
    const body = bodyRef.current
    if (!body) return
    const sk = sp.specKey
    const bRect = body.getBoundingClientRect()
    const pos: Record<string, { cx: number; top: number; bottom: number }> = {}
    body.querySelectorAll<HTMLElement>('.st-card').forEach((el) => {
      const key =
        el.dataset.node ||
        (el.classList.contains('fold-card')
          ? el.classList.contains('st-completed')
            ? `fold-done-${sk}`
            : `fold-pend-${sk}`
          : null)
      if (!key) return
      const r = el.getBoundingClientRect()
      pos[key] = {
        cx: r.left - bRect.left + r.width / 2,
        top: r.top - bRect.top,
        bottom: r.bottom - bRect.top
      }
    })
    const next: Array<{ d: string; critical: boolean }> = []
    for (const [u, v] of displayEdges) {
      const p1 = pos[u]
      const p2 = pos[v]
      if (!p1 || !p2) continue
      next.push({
        d: bezierPath(p1.cx, p1.bottom, p2.cx, p2.top),
        critical: isCriticalEdge(sp.criticalPath, u, v)
      })
    }
    setPaths(next)
  }, [displayEdges, sp.criticalPath, sp.specKey])

  useLayoutEffect(() => {
    draw()
    const raf = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(raf)
  }, [draw, topoRows])

  useEffect(() => {
    const body = bodyRef.current
    if (!body || typeof ResizeObserver === 'undefined') return
    let raf = 0
    const schedule = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(draw)
    }
    const ro = new ResizeObserver(schedule)
    ro.observe(body)
    const center = document.querySelector('.col-center')
    if (center) ro.observe(center)
    window.addEventListener('resize', schedule)
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      window.removeEventListener('resize', schedule)
    }
  }, [draw])

  const markerId = `arr-${sp.specKey.replace(/[^a-z0-9]/gi, '')}`

  return (
    <div
      className="spec-body"
      ref={bodyRef}
      data-spec-body={sp.specKey}
      data-spec-color={sp.color}
    >
      <svg className="spec-dag-svg">
        <defs>
          <marker
            id={markerId}
            viewBox="0 0 10 10"
            refX={8}
            refY={5}
            markerWidth={5.5}
            markerHeight={5.5}
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill={sp.color} opacity={0.72} />
          </marker>
          <marker
            id={`${markerId}-crit`}
            viewBox="0 0 10 10"
            refX={8}
            refY={5}
            markerWidth={6}
            markerHeight={6}
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#F59E0B" opacity={0.95} />
          </marker>
        </defs>
        {paths.map((p, i) => (
          <path
            key={i}
            d={p.d}
            data-critical={p.critical ? 'true' : undefined}
            fill="none"
            stroke={p.critical ? '#F59E0B' : sp.color}
            strokeOpacity={p.critical ? 0.95 : 0.45}
            strokeWidth={p.critical ? 2.2 : 1.35}
            markerEnd={`url(#${p.critical ? `${markerId}-crit` : markerId})`}
          />
        ))}
      </svg>
      <div className="spec-layers">
        {topoRows.map((rowIds, ri) => (
          <div className="spec-layer-row" key={ri}>
            {rowIds.map((id) => {
              const item = displayItems.get(id)
              if (!item) return null
              if (item.kind === 'fold-done') {
                return <FoldSummaryCard key={item.id} sp={sp} kind="done" ids={item.ids} />
              }
              if (item.kind === 'fold-pend') {
                return <FoldSummaryCard key={item.id} sp={sp} kind="pend" ids={item.ids} />
              }
              const n = item.node
              const isSel =
                state.selectedKind === 'node' &&
                state.selectedSpecKey === sp.specKey &&
                state.selectedNodeId === n.id
              const isExp =
                state.stepPaneOpen &&
                state.selectedSpecKey === sp.specKey &&
                state.selectedNodeId === n.id
              const dim =
                Boolean(hoverCrossNode) && !isCrossLinked(state.dashboard, hoverCrossNode, sp.specKey, n.id)
              const flashNonce =
                state.flashNode &&
                state.flashNode.specKey === sp.specKey &&
                state.flashNode.nodeId === n.id
                  ? state.flashNode.nonce
                  : undefined
              return (
                <SubTaskCard
                  key={item.id}
                  sp={sp}
                  n={n}
                  isWide={rowIds.length === 1 && !state.stepPaneOpen}
                  selected={isSel}
                  expanded={isExp}
                  dimmed={dim}
                  flashNonce={flashNonce}
                  setHoverCrossNode={setHoverCrossNode}
                />
              )
            })}
          </div>
        ))}
      </div>
    </div>
  )
}

function SpecLane({
  model,
  hoverCrossNode,
  setHoverCrossNode
}: {
  model: LaneModel
  hoverCrossNode: string | null
  setHoverCrossNode: (key: string | null) => void
}) {
  const { sp, isCollapsed } = model
  const c = sp.counts
  const pDone = c.total > 0 ? ((c.completed / c.total) * 100).toFixed(1) : '0'
  const pProg = c.total > 0 ? ((c.inProgress / c.total) * 100).toFixed(1) : '0'
  const pBad = c.total > 0 ? (((c.failed + c.blocked) / c.total) * 100).toFixed(1) : '0'
  const pReady = c.total > 0 ? ((c.ready / c.total) * 100).toFixed(1) : '0'

  return (
    <section
      className="spec-lane"
      style={{ borderLeft: `4px solid ${sp.color}` }}
      data-spec-lane={sp.specKey}
    >
      <div
        className="spec-header"
        data-select-spec={sp.specKey}
        style={{ background: `linear-gradient(90deg, ${sp.color}1f, transparent 65%)` }}
        title={sp.title + nodeTimeTip(sp.time)}
        onClick={() => dashboardActions.selectSpec(sp.specKey)}
      >
        <div className="spec-head-left">
          <span className="dot-sm" style={{ background: sp.color }} title="泳道色标" />
          <span className="spec-head-title">{sp.shortLabel}</span>
          {sp.hasCycle ? (
            <span className="micro-badge cycle" title="存在依赖环路（已自动破环）">
              <Icon name="cycle" size={10} />
            </span>
          ) : null}
        </div>
        <div className="spec-head-meta">
          <div
            className="spec-head-bar"
            title={`完成 ${c.completed} · 进行中 ${c.inProgress} · 失败/阻塞 ${c.failed + c.blocked} · 就绪 ${c.ready} / 共 ${c.total}`}
          >
            <div className="pb-done" style={{ width: `${pDone}%` }} />
            <div className="pb-prog" style={{ width: `${pProg}%` }} />
            <div className="pb-bad" style={{ width: `${pBad}%` }} />
            <div className="pb-ready" style={{ width: `${pReady}%` }} />
          </div>
          <span>
            {c.completed}/{c.total}
          </span>
          {c.failed + c.blocked > 0 ? (
            <span className="st-ico-failed" title={`失败 / 阻塞子任务：${c.failed + c.blocked} 个`}>
              <Icon name="x-octagon" size={10} />
              {c.failed + c.blocked}
            </span>
          ) : null}
          {c.conflictingPrs > 0 ? (
            <span className="micro-badge conflict" title={`存在合并冲突的 PR：${c.conflictingPrs} 个`}>
              <Icon name="git-merge" size={9} />
              {c.conflictingPrs}
            </span>
          ) : null}
          {sp.criticalPath && sp.criticalPath.pathLengthSec !== null ? (
            <span
              className={`micro-badge ${sp.criticalPath.status === 'complete' ? 'cp-critical' : 'cp-partial'}`}
              data-critical-lane-badge={sp.specKey}
              title={`关键路径长度 ${fmtDurLong(sp.criticalPath.pathLengthSec)} · 实测历时 ${fmtDurLong(sp.criticalPath.measuredElapsedSec)} · 未解释间隔 ${fmtDurLong(sp.criticalPath.unexplainedGapSec)}${sp.criticalPath.status === 'complete' ? '' : ' · 仅可解释部分'}`}
            >
              <Icon name="zap" size={9} />
              {fmtDurLong(sp.criticalPath.pathLengthSec)}
            </span>
          ) : null}
          <span title="历史累计 Token（四端去重）">{fmtTok(sp.tokens.historicalTotal.total)}</span>
          <button
            className="icon-btn"
            style={{ height: 20, minWidth: 20, padding: 0 }}
            data-collapse-spec={sp.specKey}
            title={isCollapsed ? '展开泳道' : '折叠泳道'}
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              dashboardActions.toggleSpecCollapsed(sp.specKey)
            }}
          >
            <Icon name={isCollapsed ? 'chevron-right' : 'chevron-down'} size={11} />
          </button>
        </div>
      </div>
      {!isCollapsed ? (
        <SpecLaneBody
          model={model}
          hoverCrossNode={hoverCrossNode}
          setHoverCrossNode={setHoverCrossNode}
        />
      ) : null}
    </section>
  )
}

export default function SpecSwimlanes() {
  const state = useDashboardStore()
  const dash = state.dashboard
  const [hoverCrossNode, setHoverCrossNode] = useState<string | null>(null)
  const paneRef = useRef<HTMLDivElement>(null)
  const scrollRaf = useRef<number | null>(null)

  useLayoutEffect(() => {
    const pane = paneRef.current
    if (pane) pane.scrollTop = state.dagScrollTop
    // Restore only on mount; later scroll changes update the stored offset.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    return () => {
      if (scrollRaf.current !== null) cancelAnimationFrame(scrollRaf.current)
    }
  }, [])

  const onPaneScroll = () => {
    if (scrollRaf.current !== null) return
    scrollRaf.current = requestAnimationFrame(() => {
      scrollRaf.current = null
      const pane = paneRef.current
      if (pane) dashboardActions.setDagScrollTop(pane.scrollTop)
    })
  }

  const specs = useMemo(() => {
    if (!dash) return []
    return dash.specs.filter((sp) => state.specFilter === 'all' || sp.specKey === state.specFilter)
  }, [dash, state.specFilter])

  const models = useMemo(
    () =>
      buildLaneModels(
        specs,
        state.filter,
        state.search,
        state.onlyAnom,
        state.allUnfolded,
        state.unfoldedSpecs,
        state.collapsedSpecs
      ),
    [
      specs,
      state.filter,
      state.search,
      state.onlyAnom,
      state.allUnfolded,
      state.unfoldedSpecs,
      state.collapsedSpecs
    ]
  )

  useEffect(() => {
    setHoverCrossNode(null)
  }, [models])

  const focusNonce = state.focusRequest?.nonce
  const focusNodeId = state.focusRequest?.nodeId
  const focusSpecKey = state.focusRequest?.specKey
  useEffect(() => {
    if (!focusNonce || !focusNodeId || !focusSpecKey) return
    if (state.centerView !== 'swimlane') return
    const raf = requestAnimationFrame(() => {
      const card = document.getElementById(`card-${focusSpecKey}--${focusNodeId}`)
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' })
    })
    return () => cancelAnimationFrame(raf)
  }, [focusNonce, focusNodeId, focusSpecKey, state.centerView])

  const fullWidth = !state.stepPaneOpen
  const paneCls = `swimlane-pane${fullWidth ? ' full-width' : ''}`

  if (!dash) return <div className={paneCls} />
  if (specs.length === 0) {
    return (
      <div className={paneCls}>
        <div className="empty-state">{dash.emptyMessage || '当前无匹配 Spec 泳道'}</div>
      </div>
    )
  }
  if (models.length === 0) {
    return (
      <div className={paneCls}>
        <div className="empty-state">筛选条件下无匹配节点</div>
      </div>
    )
  }

  return (
    <div className={paneCls} ref={paneRef} onScroll={onPaneScroll}>
      {models.map((m) => (
        <SpecLane
          key={m.sp.specKey}
          model={m}
          hoverCrossNode={hoverCrossNode}
          setHoverCrossNode={setHoverCrossNode}
        />
      ))}
    </div>
  )
}
