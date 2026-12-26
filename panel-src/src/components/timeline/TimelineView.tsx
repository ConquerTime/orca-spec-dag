import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import type {
  TimelineDispatch,
  TimelineLane,
  TimelineNode,
  TimelinePayload,
  TimelineRange,
  TimelineTask
} from '../../../../plugin/src/protocol'
import {
  dashboardActions,
  findSpec,
  nodeMatchesFilter,
  useDashboardStore
} from '../../store/useDashboardStore'
import {
  dispatchTip,
  fmtAbsTs,
  fmtDurLong,
  fmtTok,
  primaryDurationShort,
  requirementTimeTip,
  timeMetricsTip,
  timelineRangeLabel,
  tokenBreakdownText,
  tokenUsageTip,
  workloadTip
} from '../../lib/format'
import {
  TL_BASE_W,
  TL_LABEL_W,
  buildDailyBars,
  buildTimelineTicks,
  clientMetricsFromDispatches,
  clipSpanClient,
  gapsFromMerged,
  mergeClientSpans,
  nodeClippedDispatchList,
  timelineTasksForNode,
  type Span
} from '../../lib/timelineMath'
import { Icon, statusIcon } from '../icons/Icon'
import SelectionPanel from './SelectionPanel'
import { SelectionCurveRow, SelectionMarkersRow } from './SelectionCurve'
import WaterfallExpansion from './WaterfallExpansion'

const RANGES: Array<[TimelineRange, string]> = [
  ['1h', '1小时'],
  ['7d', '7天'],
  ['30d', '30天'],
  ['all', '全部']
]

function DispatchSegment({
  t,
  d,
  sp,
  x,
  sel
}: {
  t: TimelineTask
  d: TimelineDispatch
  sp: Span
  x: (ts: number) => number
  sel?: { start: number; end: number } | null
}) {
  const left = x(sp.s)
  const width = Math.max(2, x(sp.e) - left)
  const selOverlap = sel
    ? (() => {
        const s = Math.max(sp.s, sel.start)
        const e = Math.min(sp.e, sel.end)
        return e > s ? { s, e } : null
      })()
    : null
  const workload = d.workload || (d.isRework || t.isRework ? 'rework' : 'normal')
  const cat =
    workload === 'rework'
      ? 'rework_fix'
      : workload === 'sync'
        ? t.category === 'isolated_wave'
          ? 'isolated_wave'
          : 'sync_wave'
        : workload === 'quality'
          ? t.category === 'core_dev' || t.category === 'rework_fix' || t.category === 'unclassified'
            ? 'core_review'
            : t.category
          : workload === 'unknown'
            ? 'unclassified'
            : 'core_dev'
  const dashed = workload === 'rework' || workload === 'sync'
  const cls = [
    'tl-seg',
    `cat-${cat}`,
    dashed ? 'tl-dash' : '',
    d.status === 'failed' ? 'failed' : '',
    d.ongoing ? 'ongoing' : '',
    sel ? (selOverlap ? 'tl-sel-hit' : 'tl-sel-out') : ''
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <div
      className={cls}
      data-tl-seg="1"
      data-tl-workload={workload}
      data-tl-sel-hit={selOverlap ? '1' : sel ? '0' : undefined}
      style={{ left: `${left.toFixed(1)}px`, width: `${width.toFixed(1)}px` }}
      title={dispatchTip(t, d)}
    >
      {sel && selOverlap ? (
        <span
          className="tl-seg-sel"
          style={{
            left: `${(x(selOverlap.s) - left).toFixed(1)}px`,
            width: `${Math.max(1, x(selOverlap.e) - x(selOverlap.s)).toFixed(1)}px`
          }}
        />
      ) : null}
    </div>
  )
}

function TimelineToolbar({
  range,
  zoom,
  onlyAnom,
  selectMode,
  hasSelection
}: {
  range: TimelineRange
  zoom: number
  onlyAnom: boolean
  selectMode: boolean
  hasSelection: boolean
}) {
  return (
    <div className="tl-toolbar">
      <div className="seg-switch" role="group" aria-label="时间范围">
        {RANGES.map(([v, label]) => (
          <button
            key={v}
            className={`seg-btn${range === v ? ' active' : ''}`}
            data-tl-range={v}
            type="button"
            onClick={() => void dashboardActions.setTimelineRange(v)}
          >
            {label}
          </button>
        ))}
      </div>
      <button
        className={`icon-btn${onlyAnom ? ' active' : ''}`}
        id="tl-only-anom"
        type="button"
        title="仅看活跃与异常"
        onClick={() => dashboardActions.toggleOnlyAnom()}
      >
        <Icon name="filter" size={12} />
      </button>
      <button
        className={`icon-btn${selectMode ? ' active' : ''}`}
        id="tl-select-mode"
        data-tl-select-mode={selectMode ? '1' : '0'}
        type="button"
        title="框选时段：拖动选择时间范围（也可按住 Shift 拖拽）；放大到用量事件，缩小按桶汇总"
        onClick={() => dashboardActions.setTimelineSelectMode(!selectMode)}
      >
        <Icon name="target" size={12} />
      </button>
      {hasSelection ? (
        <button
          className="icon-btn"
          id="tl-clear-sel"
          data-tl-clear-selection-toolbar="1"
          type="button"
          title="清除选区并还原视图"
          onClick={() => dashboardActions.clearTimelineSelection()}
        >
          <Icon name="x-octagon" size={12} />
        </button>
      ) : null}
      <div className="tl-legend">
        <span className="tl-leg">
          <i className="tl-swatch cat-core_dev" />
          开发
        </span>
        <span className="tl-leg">
          <i className="tl-swatch cat-core_review" />
          审查
        </span>
        <span className="tl-leg">
          <i className="tl-swatch cat-rework_fix tl-dash" />
          返工
        </span>
        <span className="tl-leg">
          <i className="tl-swatch cat-sync_wave tl-dash" />
          同步
        </span>
        <span className="tl-leg">
          <i className="tl-swatch cat-unclassified" />
          待判定
        </span>
        <span className="tl-leg">
          <i className="tl-swatch tl-wait-swatch" />
          等待
        </span>
      </div>
      <div className="tl-zoom">
        <button
          className="icon-btn"
          id="tl-fit"
          type="button"
          title="适应范围"
          onClick={() => dashboardActions.setTimelineZoom(1)}
        >
          <Icon name="fit" size={12} />
        </button>
        <button
          className="icon-btn"
          id="tl-zout"
          type="button"
          title="缩小"
          onClick={() => dashboardActions.setTimelineZoom(Math.max(0.5, +(zoom / 1.25).toFixed(2)))}
        >
          <Icon name="zoom-out" size={12} />
        </button>
        <span className="tl-zlbl">{Math.round(zoom * 100)}%</span>
        <button
          className="icon-btn"
          id="tl-zin"
          type="button"
          title="放大"
          onClick={() => dashboardActions.setTimelineZoom(Math.min(16, +(zoom * 1.25).toFixed(2)))}
        >
          <Icon name="zoom-in" size={12} />
        </button>
        <span className="tl-hint">
          {selectMode ? '拖动框选时段 · Esc 清除' : '捏合缩放 · 拖拽平移 · Shift 拖动框选'}
        </span>
      </div>
    </div>
  )
}

export default function TimelineView() {
  const state = useDashboardStore()
  const dash = state.dashboard
  const pay = state.timeline
  const zoom = state.timelineZoom
  const rootRef = useRef<HTMLDivElement>(null)
  const vpRef = useRef<HTMLDivElement>(null)
  const [paneW, setPaneW] = useState(0)
  const [selDraft, setSelDraft] = useState<{ start: number; end: number } | null>(null)

  const dragRef = useRef({ active: false, startX: 0, startY: 0, startLeft: 0, startTop: 0 })
  const selDragRef = useRef<{ active: boolean; startTs: number; currentTs: number; startClientX: number }>({
    active: false,
    startTs: 0,
    currentTs: 0,
    startClientX: 0
  })
  const draggedRef = useRef(false)
  const dragResetTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const appliedFocusRef = useRef<number>(0)
  const restoredScrollRef = useRef(false)
  const scrollSaveRaf = useRef<number | null>(null)
  const focus = state.timelineFocus
  const selection = state.timelineSelection
  const selectionData = state.timelineSelectionData
  const selectMode = state.timelineSelectMode
  const lastPointerClientX = useRef<number | null>(null)

  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    const update = () => setPaneW(root.clientWidth || 0)
    update()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', update)
      return () => window.removeEventListener('resize', update)
    }
    const ro = new ResizeObserver(update)
    ro.observe(root)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    return () => {
      if (dragResetTimer.current) clearTimeout(dragResetTimer.current)
      if (scrollSaveRaf.current !== null) cancelAnimationFrame(scrollSaveRaf.current)
    }
  }, [])

  useEffect(() => {
    if (!selection && !selectMode) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (selection) dashboardActions.clearTimelineSelection()
      else dashboardActions.setTimelineSelectMode(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selection, selectMode])

  useEffect(() => {
    if (!selection || !state.timelineSelectionSnapshot || state.timelineSelectionLoading) return
    void dashboardActions.refreshTimelineSelectionGranularity()
    // 缩放变化时只重算粒度（事件/桶），用量口径不变
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom, selection?.nonce, state.timelineSelectionLoading, state.timelineSelectionSnapshot?.snapshotId])

  const onTimelineScroll = () => {
    if (scrollSaveRaf.current !== null) return
    scrollSaveRaf.current = requestAnimationFrame(() => {
      scrollSaveRaf.current = null
      const vp = vpRef.current
      if (vp) dashboardActions.setTimelineScroll(vp.scrollLeft, vp.scrollTop)
    })
  }

  const validPay =
    pay && pay.startSec !== null && pay.endSec !== null && pay.endSec > pay.startSec ? pay : null
  const baseW = Math.max(520, (paneW || 1000) - TL_LABEL_W - 16)
  const trackW = Math.round(baseW * zoom)

  useEffect(() => {
    const vp = vpRef.current
    if (!vp || !validPay) return
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return
      e.preventDefault()
      const rect = vp.getBoundingClientRect()
      const oldW = Math.max(1, trackW)
      const trackX = e.clientX - rect.left + vp.scrollLeft - TL_LABEL_W
      const ratio = Math.min(1, Math.max(0, trackX / oldW))
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15
      const nextZoom = Math.min(16, Math.max(0.5, +(zoom * factor).toFixed(3)))
      if (nextZoom === zoom) return
      const base = baseW
      dashboardActions.setTimelineZoom(nextZoom)
      const cursorOffset = e.clientX - rect.left - TL_LABEL_W
      requestAnimationFrame(() => {
        const vp2 = vpRef.current
        if (vp2) {
          const newW = Math.round((base || TL_BASE_W) * nextZoom)
          vp2.scrollLeft = Math.max(0, ratio * newW - cursorOffset)
        }
      })
    }
    vp.addEventListener('wheel', onWheel, { passive: false })
    return () => vp.removeEventListener('wheel', onWheel)
  }, [validPay, trackW, baseW, zoom])

  useEffect(() => {
    const vp = vpRef.current
    if (!vp || !validPay || restoredScrollRef.current) return
    restoredScrollRef.current = true
    vp.scrollLeft = state.timelineScrollLeft
    vp.scrollTop = state.timelineScrollTop
    // Restore only once per mount; subsequent scroll changes are stored by onScroll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [validPay])

  useEffect(() => {
    if (!focus || !validPay) return
    if (appliedFocusRef.current === focus.nonce) return
    const focusStart = focus.start ?? focus.end
    const focusEnd = focus.end ?? focus.start
    if (focusStart === null || focusEnd === null) {
      appliedFocusRef.current = focus.nonce
      return
    }
    appliedFocusRef.current = focus.nonce
    const payStart = validPay.startSec as number
    const payEnd = validPay.endSec as number
    const span = payEnd - payStart
    const fStart = Math.min(focusStart, focusEnd)
    const fEnd = Math.max(focusStart, focusEnd) === fStart ? focusStart + 1 : Math.max(focusStart, focusEnd)
    const center = (fStart + fEnd) / 2
    const targetSpan = Math.max(60, (fEnd - fStart) * 2.5)
    const nextZoom = Math.min(16, Math.max(0.5, span / targetSpan))
    dashboardActions.setTimelineZoom(nextZoom)
    if (focus.dispatchIds.length > 0) {
      let found = false
      for (const lane of validPay.lanes) {
        for (const n of lane.nodes) {
          const tasks = timelineTasksForNode(n, validPay)
          for (const t of tasks) {
            if ((t.dispatches || []).some((d) => focus.dispatchIds.includes(d.id))) {
              const nkey = `${lane.specKey}::${n.id}`
              if (!state.timelineExpandedNodes[nkey]) dashboardActions.toggleTimelineNode(nkey)
              const tkey = `${nkey}::${t.runId}::${t.taskId}`
              if (!state.timelineExpandedTasks[tkey]) dashboardActions.toggleTimelineTask(tkey)
              dashboardActions.selectTimelineNode(lane.specKey, n.id)
              found = true
              break
            }
          }
          if (found) break
        }
        if (found) break
      }
    }
    requestAnimationFrame(() => {
      const vp = vpRef.current
      if (!vp) return
      const newTrackW = Math.round(baseW * nextZoom)
      const cx = TL_LABEL_W + ((center - payStart) / span) * newTrackW
      vp.scrollLeft = Math.max(0, cx - vp.clientWidth / 2)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.nonce, validPay, paneW])

  const selSpan =
    validPay && validPay.startSec !== null && validPay.endSec !== null
      ? validPay.endSec - validPay.startSec
      : 1
  const tsFromClientX = (clientX: number, vp: HTMLDivElement, pay: TimelinePayload, trackWidth: number): number => {
    const rect = vp.getBoundingClientRect()
    const trackX = clientX - rect.left + vp.scrollLeft - TL_LABEL_W
    const ratio = Math.max(0, Math.min(1, trackX / Math.max(1, trackWidth)))
    const start = pay.startSec as number
    return start + ratio * selSpan
  }

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as Element).closest?.('button')) return
    const vp = vpRef.current
    if (!vp) return
    if ((selectMode || e.shiftKey) && validPay) {
      const ts = tsFromClientX(e.clientX, vp, validPay, trackW)
      selDragRef.current = { active: true, startTs: ts, currentTs: ts, startClientX: e.clientX }
      lastPointerClientX.current = e.clientX
      dragRef.current.active = false
      setSelDraft({ start: ts, end: ts })
      try {
        vp.setPointerCapture(e.pointerId)
      } catch {
        // ignore capture failure
      }
      return
    }
    dragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      startLeft: vp.scrollLeft,
      startTop: vp.scrollTop
    }
  }
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const vp = vpRef.current
    if (!vp) return
    if (selDragRef.current.active && validPay) {
      const ts = tsFromClientX(e.clientX, vp, validPay, trackW)
      selDragRef.current.currentTs = ts
      lastPointerClientX.current = e.clientX
      setSelDraft({
        start: Math.min(selDragRef.current.startTs, ts),
        end: Math.max(selDragRef.current.startTs, ts)
      })
      return
    }
    if (!dragRef.current.active) return
    const dx = e.clientX - dragRef.current.startX
    const dy = e.clientY - dragRef.current.startY
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      draggedRef.current = true
      vp.scrollLeft = dragRef.current.startLeft - dx
      vp.scrollTop = dragRef.current.startTop - dy
    }
  }
  const finishSelectionDrag = (commit: boolean) => {
    if (!selDragRef.current.active) return
    const { startTs, currentTs, startClientX } = selDragRef.current
    const upClientX = lastPointerClientX.current
    selDragRef.current.active = false
    setSelDraft(null)
    if (!commit) return
    if (upClientX !== null && Math.abs(upClientX - startClientX) < 4) return
    const lo = Math.min(startTs, currentTs)
    const hi = Math.max(startTs, currentTs)
    if (hi - lo < 1) return
    draggedRef.current = true
    clearTimeout(dragResetTimer.current ?? undefined)
    dragResetTimer.current = setTimeout(() => {
      draggedRef.current = false
      dragResetTimer.current = null
    }, 0)
    void dashboardActions.applyTimelineSelection(lo, hi)
  }
  const endDrag = (commitSelection = false) => {
    if (selDragRef.current.active) {
      finishSelectionDrag(commitSelection)
      return
    }
    if (!dragRef.current.active) return
    dragRef.current.active = false
    clearTimeout(dragResetTimer.current ?? undefined)
    dragResetTimer.current = setTimeout(() => {
      draggedRef.current = false
      dragResetTimer.current = null
    }, 0)
  }

  const toolbar = (
    <TimelineToolbar
      range={state.timelineRange}
      zoom={zoom}
      onlyAnom={state.onlyAnom}
      selectMode={selectMode}
      hasSelection={Boolean(selection)}
    />
  )

  if (!pay) {
    return (
      <div id="timeline-pane" className="timeline-pane" ref={rootRef}>
        {toolbar}
        <div className="empty-state" style={{ padding: 32 }}>
          {state.timelineLoading ? '正在计算时间统计…' : '暂无时间轴数据'}
        </div>
      </div>
    )
  }
  if (!validPay) {
    return (
      <div id="timeline-pane" className="timeline-pane" ref={rootRef}>
        {toolbar}
        <div className="empty-state" style={{ padding: 32 }}>
          {pay.emptyMessage || '当前项目暂无可用的本地执行时间数据'}
        </div>
      </div>
    )
  }

  const startSec = validPay.startSec as number
  const endSec = validPay.endSec as number
  const span = endSec - startSec
  const x = (ts: number) => ((ts - startSec) / span) * trackW
  const sm = validPay.summary
  const ticks = buildTimelineTicks(startSec, endSec, trackW)
  const nowX =
    validPay.nowSec >= startSec && validPay.nowSec <= endSec ? x(validPay.nowSec) : null

  const lanes = (validPay.lanes || []).filter(
    (lane) => state.specFilter === 'all' || lane.specKey === state.specFilter
  )
  const renderedLanes: Array<{
    lane: TimelineLane
    visibleNodes: TimelineNode[]
    laneUnion: Span[]
    laneWait: Span[]
    laneTip: string
    collapsed: boolean
  }> = []
  for (const lane of lanes) {
    const dashSpec = findSpec(dash, lane.specKey)
    const visibleNodes = lane.nodes.filter((n) => {
      const dn = dashSpec ? dashSpec.nodes.find((d) => d.id === n.id) : null
      return dn ? nodeMatchesFilter(dn, state.filter, state.search, state.onlyAnom) : true
    })
    const filtered = state.filter !== 'all' || Boolean(state.search) || state.onlyAnom
    if (filtered && visibleNodes.length === 0) continue
    const collapsed = Boolean(state.timelineCollapsedSpecs[lane.specKey])
    const laneSegs = (lane.activeSegments || [])
      .map((seg) => clipSpanClient(seg.s, seg.e, validPay))
      .filter((s): s is Span => Boolean(s))
    const laneUnion = mergeClientSpans(laneSegs)
    const laneWait = gapsFromMerged(laneUnion)
    renderedLanes.push({
      lane,
      visibleNodes,
      laneUnion,
      laneWait,
      laneTip: `${
        lane.durations ? requirementTimeTip(lane.title, lane.durations) : timeMetricsTip(lane.title, lane.metrics)
      }${lane.tokens ? `\n${tokenUsageTip(lane.tokens)}` : ''}`,
      collapsed
    })
  }

  const summary = (
    <div className="tl-summary">
      <div className="tl-metric" title="所选范围内全部 Dispatch 区间的并集（并行不重复计时）">
        <Icon name="clock" size={13} />
        <div>
          <div className="k">活跃执行</div>
          <div className="v">{fmtDurLong(sm.activeSec)}</div>
        </div>
      </div>
      <div className="tl-metric" title="所选范围内去重 Dispatch 时长求和（允许并行重叠）">
        <Icon name="layers" size={13} />
        <div>
          <div className="k">累计派发</div>
          <div className="v">{fmtDurLong(sm.dispatchSumSec)}</div>
        </div>
      </div>
      <div className="tl-metric" title="所选范围内同时活跃的最大 Dispatch 数（同一时刻先结束再开始）">
        <Icon name="layers" size={13} />
        <div>
          <div className="k">派发峰值</div>
          <div className="v">{sm.dispatchPeak}</div>
        </div>
      </div>
      <div className="tl-metric" title="累计派发时长 ÷ 执行历时">
        <Icon name="layers" size={13} />
        <div>
          <div className="k">派发平均并行度</div>
          <div className="v">{sm.avgParallelism === null ? '—' : sm.avgParallelism.toFixed(2)}</div>
        </div>
      </div>
      <div
        className="tl-metric"
        title={`已完成子任务（首次派发 → 最后完成）的平均周期 · 样本 ${sm.completedCount}`}
      >
        <Icon name="history" size={13} />
        <div>
          <div className="k">平均周期</div>
          <div className="v">{sm.avgCycleSec === null ? '—' : fmtDurLong(sm.avgCycleSec)}</div>
        </div>
      </div>
      <div
        className="tl-metric"
        title={`确认返工派发区间并集 ${fmtDurLong(sm.reworkSec)} ÷ 总活跃时长（不含首次开发、复审与同步）`}
      >
        <Icon name="flame" size={13} />
        <div>
          <div className="k">返工耗时占比</div>
          <div className="v" style={{ color: 'var(--orange)' }}>
            {sm.reworkPct === null ? '—' : `${sm.reworkPct}%`}
          </div>
        </div>
      </div>
      {validPay.tokens ? (
        <div className="tl-metric" title={tokenUsageTip(validPay.tokens)}>
          <Icon name="target" size={13} />
          <div>
            <div className="k">
              窗口 Token · 覆盖 {validPay.tokens.coverage.dispatchWithEvents}/
              {validPay.tokens.coverage.dispatchTotal}
              {validPay.tokens.coverage.dispatchSummaryOnly
                ? ` · 摘要不足 ${validPay.tokens.coverage.dispatchSummaryOnly}`
                : ''}
            </div>
            <div className="v">
              {validPay.tokens.status === 'unknown' && validPay.tokens.coverage.dispatchTotal > 0
                ? '未知'
                : fmtTok(validPay.tokens.bucket.total)}
              {validPay.tokens.pending.total > 0 ? (
                <span className="tl-tok-pending"> · 待定 {fmtTok(validPay.tokens.pending.total)}</span>
              ) : null}
            </div>
            <div className="tl-tok-split">{tokenBreakdownText(validPay.tokens.bucket)}</div>
          </div>
        </div>
      ) : null}
      {validPay.coordinator && validPay.coordinator.status !== 'unassigned' ? (
        <div
          className="tl-metric"
          title={[
            '协调者估算（区间近似，与 Worker 分列，跨 Run 交叠只计一次）',
            ` Worker ${fmtTok(validPay.coordinator.workerTotal)} + 协调者 ${fmtTok(validPay.coordinator.bucket.total)} = ${fmtTok(validPay.coordinator.combinedTotal)} · 协调占比 ${validPay.coordinator.sharePct === null ? '—' : `${validPay.coordinator.sharePct}%`}`,
            ` 无法区分 ${fmtTok(validPay.coordinator.unidentifiable.total)}（${validPay.coordinator.unidentifiableEvents} 条）`,
            ...validPay.coordinator.notes.map((n) => `\n${n}`)
          ].join('\n')}
        >
          <Icon name="approx" size={13} />
          <div>
            <div className="k">
              协调者估算 · 占比{' '}
              {validPay.coordinator.sharePct === null ? '—' : `${validPay.coordinator.sharePct}%`}
            </div>
            <div className="v">
              {validPay.coordinator.status === 'unknown' && validPay.coordinator.bucket.total === 0
                ? '未知'
                : fmtTok(validPay.coordinator.bucket.total)}
              {validPay.coordinator.unidentifiable.total > 0 ? (
                <span className="tl-tok-pending">
                  {' '}
                  · 无法区分 {fmtTok(validPay.coordinator.unidentifiable.total)}
                </span>
              ) : null}
            </div>
            <div className="tl-tok-split">
              {validPay.coordinator.windowStart !== null || validPay.coordinator.windowEnd !== null
                ? `${fmtAbsTs(validPay.coordinator.windowStart)} → ${fmtAbsTs(validPay.coordinator.windowEnd)}`
                : '估算区间未知'}
            </div>
          </div>
        </div>
      ) : null}
      <div className="tl-metric tl-metric-meta" title="所选范围内 Dispatch / 子任务 / 进行中数量；复审与同步单列，待判定不计入正常投入">
        <div>
          <div className="k">范围口径 · {timelineRangeLabel(validPay.range)}</div>
          <div className="v">
            {sm.dispatchCount} 派发 · {sm.nodeCount} 子任务
            {sm.ongoingCount ? ` · ${sm.ongoingCount} 进行中` : ''}
            {` · 复审 ${fmtDurLong(sm.reviewSec ?? 0)} · 同步 ${fmtDurLong(sm.syncSec ?? 0)} · 待判定 ${fmtDurLong(sm.unknownSec ?? 0)}`}
          </div>
        </div>
      </div>
    </div>
  )

  const dailyBars = buildDailyBars(validPay.completions, startSec, endSec, trackW)
  let focusBand: { left: number; width: number; label: string } | null = null
  if (focus && (focus.start !== null || focus.end !== null)) {
    const rawStart = focus.start ?? focus.end
    const rawEnd = focus.end ?? focus.start
    if (rawStart !== null && rawEnd !== null) {
      const fs = Math.min(rawStart, rawEnd)
      const fe = Math.max(rawStart, rawEnd)
      const clippedS = Math.max(fs, startSec)
      const clippedE = Math.min(fe, endSec)
      if (clippedE >= clippedS) {
        const left = x(clippedS)
        const right = x(clippedE)
        focusBand = {
          left,
          width: Math.max(6, right - left),
          label: `${fmtAbsTs(fs)} → ${fmtAbsTs(fe)}`
        }
      }
    }
  }

  const selWindow =
    selectionData !== null
      ? { start: selectionData.window.start, end: selectionData.window.end }
      : selection !== null
        ? { start: selection.start, end: selection.end }
        : null
  const selectionBand = selection
    ? {
        left: x(Math.max(startSec, selection.start)),
        right: x(Math.min(endSec, selection.end))
      }
    : null
  const draftBand = selDraft
    ? {
        left: x(Math.max(startSec, Math.min(selDraft.start, selDraft.end))),
        right: x(Math.min(endSec, Math.max(selDraft.start, selDraft.end)))
      }
    : null

  return (
    <div id="timeline-pane" className="timeline-pane" ref={rootRef}>
      {toolbar}
      <SelectionPanel />
      {focus ? (
        <div className="tl-focus-chip" data-tl-focus-chip="1">
          <Icon name="target" size={11} />
          <span>
            已定位通信时段：{focusBand ? focusBand.label : `${fmtAbsTs(focus.start)} → ${fmtAbsTs(focus.end)}`}
            {focus.dispatchIds.length > 0 ? ` · 派发 ${focus.dispatchIds.join('、')}` : ''}
          </span>
          <button
            className="tl-focus-clear"
            data-tl-focus-clear="1"
            type="button"
            title="清除时段定位"
            onClick={() => dashboardActions.clearTimelineFocus()}
          >
            清除
          </button>
        </div>
      ) : null}
      {summary}
      {renderedLanes.length === 0 ? (
        <div className="empty-state" style={{ padding: 28 }}>
          {validPay.emptyMessage || '筛选条件下无匹配节点'}
        </div>
      ) : (
        <div
          className="tl-viewport"
          id="tl-viewport"
          ref={vpRef}
          onScroll={onTimelineScroll}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={(e) => {
            lastPointerClientX.current = e.clientX
            endDrag(true)
          }}
          onPointerCancel={() => endDrag(false)}
          onPointerLeave={() => endDrag(false)}
        >
          <div
            className={`tl-content${selWindow ? ' has-selection' : ''}${selectMode ? ' select-mode' : ''}`}
            style={{ width: TL_LABEL_W + trackW }}
          >
            <div className="tl-row tl-axis-row">
              <div className="tl-label tl-axis-label">Spec / 子任务 / 任务</div>
              <div className="tl-track" style={{ width: trackW }}>
                {ticks.map((tk) => (
                  <span key={tk.t}>
                    <div className="tl-tick" style={{ left: `${tk.x.toFixed(1)}px` }} />
                    {tk.showLabel ? (
                      <div className="tl-tick-label" style={{ left: `${tk.x.toFixed(1)}px` }}>
                        {tk.label}
                      </div>
                    ) : null}
                  </span>
                ))}
                {nowX !== null ? (
                  <div className="tl-now-tag" style={{ left: `${nowX.toFixed(1)}px` }}>
                    now
                  </div>
                ) : null}
              </div>
            </div>

            {selectionData ? <SelectionCurveRow data={selectionData} x={x} trackW={trackW} /> : null}
            {selectionData ? <SelectionMarkersRow data={selectionData} x={x} trackW={trackW} /> : null}

            {renderedLanes.map(({ lane, visibleNodes, laneUnion, laneWait, laneTip, collapsed }) => (
              <div key={`lane-${lane.specKey}`}>
                <div
                  className="tl-row tl-lane-row"
                  title={laneTip}
                  onClick={(e) => {
                    if (draggedRef.current || (e.target as Element).closest?.('button')) return
                    dashboardActions.selectTimelineSpec(lane.specKey)
                  }}
                >
                  <div className="tl-label tl-label-lane" data-tl-select-spec={lane.specKey}>
                    <button
                      className="tl-caret"
                      data-tl-toggle-spec={lane.specKey}
                      type="button"
                      title={collapsed ? '展开 Spec' : '折叠 Spec'}
                      onClick={(e) => {
                        e.stopPropagation()
                        dashboardActions.toggleTimelineSpecCollapsed(lane.specKey)
                      }}
                    >
                      <Icon name={collapsed ? 'chevron-right' : 'chevron-down'} size={11} />
                    </button>
                    <span className="dot-sm" style={{ background: lane.color }} />
                    <span className="tl-lane-name">{lane.shortLabel}</span>
                    <span className="tl-row-metrics">
                      {primaryDurationShort(lane.durations) ||
                        (lane.metrics.unknown
                          ? lane.metrics.dispatchCount
                            ? '未知'
                            : '无执行'
                          : fmtDurLong(lane.metrics.activeSec))}
                      {lane.metrics.waitSec ? (
                        <span className="tl-wait-txt"> 等 {fmtDurLong(lane.metrics.waitSec)}</span>
                      ) : null}
                    </span>
                  </div>
                  <div className="tl-track" style={{ width: trackW }}>
                    {laneWait.map((g, gi) => (
                      <div
                        key={`lw-${gi}`}
                        className="tl-wait"
                        style={{
                          left: `${x(g.s).toFixed(1)}px`,
                          width: `${Math.max(1, x(g.e) - x(g.s)).toFixed(1)}px`
                        }}
                      />
                    ))}
                    {laneUnion.map((g, gi) => (
                      <div
                        key={`ls-${gi}`}
                        className="tl-seg tl-lane-seg"
                        style={{
                          left: `${x(g.s).toFixed(1)}px`,
                          width: `${Math.max(2, x(g.e) - x(g.s)).toFixed(1)}px`,
                          background: lane.color
                        }}
                        title={laneTip}
                      />
                    ))}
                    {laneUnion.length === 0 ? (
                      <span className="tl-noexec">
                        {lane.metrics.dispatchCount === 0
                          ? '无执行记录'
                          : lane.metrics.unknown
                            ? '时间未知'
                            : '窗口内无执行'}
                      </span>
                    ) : null}
                  </div>
                </div>

                {!collapsed &&
                  visibleNodes.map((n) => {
                    const nkey = `${lane.specKey}::${n.id}`
                    const expanded = Boolean(state.timelineExpandedNodes[nkey])
                    const isSel =
                      state.selectedKind === 'node' &&
                      state.selectedSpecKey === lane.specKey &&
                      state.selectedNodeId === n.id
                    const nodeTip = `${timeMetricsTip(`${n.label} ${n.title}`, n.metrics)}${
                      n.tokens ? `\n${tokenUsageTip(n.tokens)}` : ''
                    }`
                    const nodeTasks = timelineTasksForNode(n, validPay)
                    const dispatchItems = nodeClippedDispatchList(n, validPay)
                    const mergedNode = mergeClientSpans(
                      dispatchItems.map((it) => ({ s: it.sp.s, e: it.sp.e }))
                    )
                    const nodeWait = gapsFromMerged(mergedNode)
                    const hasBar = dispatchItems.length > 0
                    return (
                      <div key={`node-${nkey}`}>
                        <div
                          className={`tl-row tl-node-row st-${n.status}${isSel ? ' selected' : ''}`}
                          data-tl-node={n.id}
                          data-tl-spec={lane.specKey}
                          title={nodeTip}
                          onClick={(e) => {
                            if (draggedRef.current || (e.target as Element).closest?.('button')) return
                            dashboardActions.selectTimelineNode(lane.specKey, n.id)
                          }}
                        >
                          <div className="tl-label tl-label-node">
                            <button
                              className="tl-caret"
                              data-tl-toggle-node={nkey}
                              type="button"
                              title={expanded ? '收起任务 / Dispatch' : '展开任务 / Dispatch'}
                              onClick={(e) => {
                                e.stopPropagation()
                                dashboardActions.toggleTimelineNode(nkey)
                              }}
                            >
                              <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={11} />
                            </button>
                            <span className={`st-ico-${n.status}`}>
                              <Icon name={statusIcon(n.status)} size={11} />
                            </span>
                            <span className="tl-node-id">{n.label}</span>
                            <span className="tl-row-name">{n.title}</span>
                            <span className="tl-row-metrics">
                              {n.metrics.unknown
                                ? n.metrics.dispatchCount
                                  ? '未知'
                                  : '无执行'
                                : n.metrics.activeSec
                                  ? fmtDurLong(n.metrics.activeSec)
                                  : '无执行'}
                              {n.tokens && n.tokens.coverage.dispatchTotal > 0
                                ? ` · ${n.tokens.status === 'unknown' ? 'Token未知' : fmtTok(n.tokens.bucket.total)}`
                                : ''}
                            </span>
                          </div>
                          <div className="tl-track" style={{ width: trackW }}>
                            {nodeWait.map((g, gi) => (
                              <div
                                key={`nw-${gi}`}
                                className="tl-wait"
                                style={{
                                  left: `${x(g.s).toFixed(1)}px`,
                                  width: `${Math.max(1, x(g.e) - x(g.s)).toFixed(1)}px`
                                }}
                              />
                            ))}
                            {dispatchItems.map((it, ii) => (
                              <DispatchSegment
                                key={`nd-${ii}`}
                                t={it.t}
                                d={it.d}
                                sp={it.sp}
                                x={x}
                                sel={selWindow}
                              />
                            ))}
                            {!hasBar ? (
                              <span className="tl-noexec">
                                {n.metrics.dispatchCount === 0
                                  ? '无执行记录'
                                  : n.metrics.unknown
                                    ? '时间未知'
                                    : '窗口内无执行'}
                              </span>
                            ) : null}
                          </div>
                        </div>

                        {expanded &&
                          nodeTasks.map((t) => {
                            const tkey = `${nkey}::${t.runId}::${t.taskId}`
                            const tExpanded = Boolean(state.timelineExpandedTasks[tkey])
                            const tItems = (t.dispatches || [])
                              .map((d) => ({ t, d, sp: clipSpanClient(d.start, d.end, validPay) }))
                              .filter((it): it is { t: TimelineTask; d: TimelineDispatch; sp: Span } =>
                                Boolean(it.sp)
                              )
                            const tMerged = mergeClientSpans(tItems.map((it) => ({ s: it.sp.s, e: it.sp.e })))
                            const tWait = gapsFromMerged(tMerged)
                            const tMetrics = clientMetricsFromDispatches(t.dispatches, validPay, t.isRework)
                            const tTip = `${timeMetricsTip(t.title, tMetrics)}${
                              t.tokens ? `\n${tokenUsageTip(t.tokens)}` : ''
                            }`
                            return (
                              <div key={`task-${tkey}`}>
                                <div
                                  className={`tl-row tl-task-row st-${t.status}`}
                                  data-tl-node={n.id}
                                  data-tl-spec={lane.specKey}
                                  title={tTip}
                                  onClick={(e) => {
                                    if (draggedRef.current || (e.target as Element).closest?.('button')) return
                                    dashboardActions.selectTimelineNode(lane.specKey, n.id)
                                  }}
                                >
                                  <div className="tl-label tl-label-task">
                                    <button
                                      className="tl-caret"
                                      data-tl-toggle-task={tkey}
                                      type="button"
                                      title={tExpanded ? '收起 Dispatch' : '展开 Dispatch'}
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        dashboardActions.toggleTimelineTask(tkey)
                                      }}
                                    >
                                      <Icon name={tExpanded ? 'chevron-down' : 'chevron-right'} size={11} />
                                    </button>
                                    <span className={`st-ico-${t.status}`}>
                                      <Icon name={statusIcon(t.status)} size={10} />
                                    </span>
                                    <span className="tl-row-name">{t.title}</span>
                                    <span className="tl-run-tag" title={`所属 Run：${t.runId}`}>
                                      {t.isCurrentRun ? '当前' : t.runId.slice(0, 6)}
                                    </span>
                                    <span className="tl-row-metrics">
                                      {tMetrics.unknown ? '未知' : fmtDurLong(tMetrics.activeSec)}
                                      {t.tokens && t.tokens.coverage.dispatchTotal > 0
                                        ? ` · ${t.tokens.status === 'unknown' ? 'Token未知' : fmtTok(t.tokens.bucket.total)}`
                                        : ''}
                                    </span>
                                  </div>
                                  <div className="tl-track" style={{ width: trackW }}>
                                    {tWait.map((g, gi) => (
                                      <div
                                        key={`tw-${gi}`}
                                        className="tl-wait"
                                        style={{
                                          left: `${x(g.s).toFixed(1)}px`,
                                          width: `${Math.max(1, x(g.e) - x(g.s)).toFixed(1)}px`
                                        }}
                                      />
                                    ))}
                                    {tItems.map((it, ii) => (
                                      <DispatchSegment
                                        key={`td-${ii}`}
                                        t={it.t}
                                        d={it.d}
                                        sp={it.sp}
                                        x={x}
                                        sel={selWindow}
                                      />
                                    ))}
                                    {tItems.length === 0 ? (
                                      <span className="tl-noexec">
                                        {(t.dispatches || []).length === 0 ? '无 Dispatch' : '窗口内无执行'}
                                      </span>
                                    ) : null}
                                  </div>
                                </div>

                                {tExpanded &&
                                  (t.dispatches || []).map((d, di) => {
                                    const sp = clipSpanClient(d.start, d.end, validPay)
                                    const dur =
                                      d.start !== null && d.end !== null
                                        ? Math.max(0, d.end - d.start)
                                        : null
                                    const dExpanded = Boolean(state.timelineExpandedDispatches[d.id])
                                    const wfEntry = state.timelineWaterfall[d.id]
                                    return (
                                      <div key={`disp-${tkey}-${d.id}-${di}`} className="tl-disp-wrap">
                                        <div
                                          className="tl-row tl-disp-row"
                                          data-tl-node={n.id}
                                          data-tl-spec={lane.specKey}
                                          title={dispatchTip(t, d)}
                                          onClick={(e) => {
                                            if (draggedRef.current || (e.target as Element).closest?.('button'))
                                              return
                                            dashboardActions.selectTimelineNode(lane.specKey, n.id)
                                          }}
                                        >
                                          <div className="tl-label tl-label-disp">
                                            <button
                                              className="tl-caret"
                                              data-tl-toggle-dispatch={d.id}
                                              type="button"
                                              title={dExpanded ? '收起执行瀑布' : '展开执行瀑布'}
                                              onClick={(e) => {
                                                e.stopPropagation()
                                                dashboardActions.toggleTimelineDispatch(d.id, t.runId)
                                              }}
                                            >
                                              <Icon
                                                name={dExpanded ? 'chevron-down' : 'chevron-right'}
                                                size={10}
                                              />
                                            </button>
                                            <span className="tl-disp-model">{d.model || '—'}</span>
                                            <span className="tl-row-name">
                                              {d.workload ? `${workloadTip(d.workload)} · ` : ''}
                                              {d.status}
                                              {d.ongoing ? ' · 进行中' : ''}
                                            </span>
                                            <span className="tl-row-metrics">
                                              {fmtDurLong(dur)}
                                              {d.tokens && d.tokens.coverage.dispatchTotal > 0
                                                ? ` · ${d.tokens.status === 'unknown' ? 'Token未知' : fmtTok(d.tokens.bucket.total)}`
                                                : ''}
                                              {d.turns ? ` · ${d.turns}r` : ''}
                                            </span>
                                          </div>
                                          <div className="tl-track" style={{ width: trackW }}>
                                            {sp ? (
                                              <DispatchSegment t={t} d={d} sp={sp} x={x} sel={selWindow} />
                                            ) : (
                                              <span className="tl-noexec">
                                                {d.invalid ? '时间戳缺失/不完整' : '窗口外'}
                                              </span>
                                            )}
                                          </div>
                                        </div>
                                        {dExpanded ? (
                                          <WaterfallExpansion
                                            dispatchId={d.id}
                                            dispatch={d}
                                            entry={wfEntry}
                                            x={x}
                                            trackW={trackW}
                                            selectionWindow={selWindow}
                                            focusRow={
                                              state.timelineSelectionFocusRow?.dispatchId === d.id
                                                ? state.timelineSelectionFocusRow
                                                : null
                                            }
                                          />
                                        ) : null}
                                      </div>
                                    )
                                  })}
                              </div>
                            )
                          })}
                      </div>
                    )
                  })}
              </div>
            ))}

            <div className="tl-row tl-daily-row">
              <div className="tl-label tl-label-daily">
                <span className="tl-row-name">每日完成</span>
                <span className="tl-row-metrics">{(validPay.completions || []).length}</span>
              </div>
              <div className="tl-track tl-daily-track" style={{ width: trackW }}>
                {dailyBars.length ? (
                  dailyBars.map((bar) => (
                    <div
                      key={bar.dayStart}
                      className="tl-daily-bar"
                      style={{
                        left: `${bar.left.toFixed(1)}px`,
                        width: `${bar.width.toFixed(1)}px`,
                        height: `${bar.height}px`
                      }}
                      title={`${bar.label} 完成 ${bar.count} 个子任务`}
                    />
                  ))
                ) : (
                  <span className="tl-noexec">窗口内无完成子任务</span>
                )}
              </div>
            </div>

            {nowX !== null ? (
              <div
                className="tl-now-line-full"
                style={{ left: `${(TL_LABEL_W + nowX).toFixed(1)}px` }}
              />
            ) : null}
            {focusBand ? (
              <div
                className="tl-focus-band"
                data-tl-focus-band="1"
                title={`通信时序定位时段：${focusBand.label}`}
                style={{
                  left: `${(TL_LABEL_W + focusBand.left).toFixed(1)}px`,
                  width: `${focusBand.width.toFixed(1)}px`
                }}
              />
            ) : null}
            {selectionBand ? (
              <div
                className="tl-selection-band"
                data-tl-selection-band="1"
                title={`时间选区：${fmtAbsTs(selection?.start)} → ${fmtAbsTs(selection?.end)}（左闭右开）`}
                style={{
                  left: `${(TL_LABEL_W + selectionBand.left).toFixed(1)}px`,
                  width: `${Math.max(2, selectionBand.right - selectionBand.left).toFixed(1)}px`
                }}
              />
            ) : null}
            {draftBand ? (
              <div
                className="tl-selection-draft"
                data-tl-selection-draft="1"
                style={{
                  left: `${(TL_LABEL_W + draftBand.left).toFixed(1)}px`,
                  width: `${Math.max(1, draftBand.right - draftBand.left).toFixed(1)}px`
                }}
              />
            ) : null}
          </div>
        </div>
      )}
    </div>
  )
}
