import { useEffect, useRef } from 'react'
import type {
  SnapshotTraceGap,
  SnapshotWaterfallAgent,
  SnapshotWaterfallRow,
  SnapshotWaterfallRowKind,
  TimelineDispatch
} from '../../../../plugin/src/protocol'
import { fmtAbsTs, fmtDurLong, fmtTok, tokenBreakdownText } from '../../lib/format'
import {
  dashboardActions,
  type TimelineSelectionFocusRow,
  type TimelineWaterfallEntry
} from '../../store/useDashboardStore'
import { Icon } from '../icons/Icon'

const KIND_LABEL: Record<SnapshotWaterfallRowKind, string> = {
  session: '会话',
  agent: 'Agent',
  model: '模型',
  tool: '工具',
  test: '测试',
  wait: '等待',
  delegation: '委派',
  error: '错误',
  compaction: '压缩'
}

const KIND_ICON: Record<SnapshotWaterfallRowKind, string> = {
  session: 'terminal',
  agent: 'bot',
  model: 'zap',
  tool: 'code',
  test: 'shield-check',
  wait: 'clock',
  delegation: 'git-branch',
  error: 'alert-triangle',
  compaction: 'layers'
}

function rowTitle(row: SnapshotWaterfallRow): string {
  const lines: string[] = [`${KIND_LABEL[row.kind]} · ${row.label}`]
  if (row.state === 'interval' && row.start !== null && row.end !== null) {
    lines.push(`区间：${fmtAbsTs(row.start)} → ${fmtAbsTs(row.end)} · ${fmtDurLong(row.durationSec)}`)
  } else if (row.state === 'point' && row.at !== null) {
    lines.push(`单点事件：${fmtAbsTs(row.at)}（不计时长）`)
  } else if (row.state === 'open' && row.start !== null) {
    lines.push(`起点：${fmtAbsTs(row.start)} · 结束时间未知（不计时长）`)
  } else if (row.state === 'header') {
    lines.push('分组标题，不表示时长')
  } else {
    lines.push('时间未知')
  }
  if (row.confidence === 'estimated') lines.push('模型活动为估算，非观测边界')
  if (row.tokens) {
    lines.push(
      `用量：${fmtTok(row.tokens.total)}（${tokenBreakdownText(row.tokens)}）· ${row.tokens.turns} 轮`
    )
  }
  if (row.toolFamily) lines.push(`工具族：${row.toolFamily}${row.lane ? ` · 并行泳道 ${row.lane + 1}` : ''}`)
  if (row.outcome) lines.push(`结果：${row.outcome}`)
  if (row.reason) lines.push(`原因：${row.reason}`)
  if (row.missing) lines.push('记录不完整（不补造缺失边界）')
  if (row.evidenceRef) lines.push(`证据引用：${row.evidenceRef}`)
  return lines.join('\n')
}

function rowMetric(row: SnapshotWaterfallRow): string {
  if (row.state === 'interval' && row.durationSec !== null) return fmtDurLong(row.durationSec)
  if (row.state === 'point') return fmtAbsTs(row.at)
  if (row.state === 'open') return '时长未知'
  if (row.tokens) return fmtTok(row.tokens.total)
  return ''
}

function GapList({ gaps }: { gaps: SnapshotTraceGap[] }) {
  if (gaps.length === 0) return null
  return (
    <div className="tl-wf-gaps" data-wf-gaps="1">
      {gaps.map((g, i) => (
        <div key={`${g.code}-${i}`} className="tl-wf-gap" data-wf-gap={g.code}>
          {g.message}
        </div>
      ))}
    </div>
  )
}

function AgentSummary({ agent }: { agent: SnapshotWaterfallAgent }) {
  return (
    <span
      className="tl-wf-focus-summary"
      data-wf-focus-summary={agent.agentId}
      data-wf-self-tokens={agent.selfTokens.total}
      data-wf-delegation-wait={agent.delegationWaitSec}
      data-wf-subtree-tokens={agent.subtreeTokens.total}
    >
      自身 <b>{fmtTok(agent.selfTokens.total)}</b>（{fmtDurLong(agent.selfActiveSec)}）· 委派等待{' '}
      <b>{fmtDurLong(agent.delegationWaitSec)}</b> · 子树 <b>{fmtTok(agent.subtreeTokens.total)}</b>（
      {fmtDurLong(agent.subtreeActiveSec)} · {agent.subtreeAgentCount} Agent
      {agent.hasEstimatedActivity ? ' · 含估算' : ''}）
    </span>
  )
}

export default function WaterfallExpansion({
  dispatchId,
  dispatch,
  entry,
  x,
  trackW,
  selectionWindow,
  focusRow
}: {
  dispatchId: string
  dispatch: TimelineDispatch
  entry: TimelineWaterfallEntry | undefined
  x: (ts: number) => number
  trackW: number
  selectionWindow?: { start: number; end: number } | null
  focusRow?: TimelineSelectionFocusRow | null
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!focusRow) return
    const root = rootRef.current
    if (!root) return
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(focusRow.rowId)
        : focusRow.rowId.replace(/"/g, '\\"')
    const el = root.querySelector(`[data-wf-row="${escaped}"]`)
    if (el && typeof (el as HTMLElement).scrollIntoView === 'function') {
      ;(el as HTMLElement).scrollIntoView({ block: 'center', inline: 'center' })
    }
  }, [focusRow?.nonce, focusRow?.rowId, entry?.data?.rows.length])
  if (!entry || (entry.loading && !entry.data)) {
    return (
      <div className="tl-row tl-wf-row tl-wf-note-row" data-wf-dispatch={dispatchId} data-wf-loading="1">
        <div className="tl-label tl-wf-label tl-wf-note">执行瀑布</div>
        <div className="tl-track" style={{ width: trackW }}>
          <span className="tl-wf-note-text">正在加载会话 / Agent / 模型 / 工具 / 测试 / 等待…</span>
        </div>
      </div>
    )
  }
  if (entry.error && !entry.data) {
    return (
      <div className="tl-row tl-wf-row tl-wf-note-row" data-wf-dispatch={dispatchId} data-wf-error="1">
        <div className="tl-label tl-wf-label tl-wf-note">执行瀑布</div>
        <div className="tl-track" style={{ width: trackW }}>
          <span className="tl-wf-note-text tl-wf-err">{entry.error}</span>
        </div>
      </div>
    )
  }
  const data = entry.data
  if (!data) return null
  const safeTokens = dispatch.tokens?.bucket.total ?? dispatch.tokensTotal
  if (data.access !== 'verified') {
    return (
      <div className="tl-row tl-wf-row tl-wf-note-row" data-wf-dispatch={dispatchId} data-wf-access={data.access}>
        <div className="tl-label tl-wf-label tl-wf-note">执行瀑布 · 未核验</div>
        <div className="tl-track" style={{ width: trackW }}>
          <span className="tl-wf-note-text">
            当前宿主未核验调用方：仅显示派发安全用量 {fmtTok(safeTokens)}（{dispatch.turns} 轮）；工具与模型明细不返回
          </span>
          <GapList gaps={data.gaps} />
        </div>
      </div>
    )
  }

  const focusAgent =
    data.agents.find((a) => a.agentId === (data.focus?.agentId ?? entry.agentId)) ??
    data.agents.find((a) => a.kind === 'root') ??
    data.agents[0] ??
    null
  const depthByAgent = new Map(data.agents.map((a) => [a.agentId, a.depth]))
  const s = data.summary
  return (
    <div className="tl-wf-group" ref={rootRef}>
      <div className="tl-row tl-wf-row tl-wf-head-row" data-wf-dispatch={dispatchId} data-wf-access="verified">
        <div className="tl-label tl-wf-label tl-wf-head">
          <span className="tl-wf-title">执行瀑布</span>
          <span className="tl-wf-meta">
            活跃 {fmtDurLong(s.activeSec)} · 委派等待 {fmtDurLong(s.delegationWaitSec)} · 用量{' '}
            {fmtTok(s.tokens.total)} · {s.rowCount} 行
            {s.openCount ? ` · 未闭合 ${s.openCount}` : ''}
            {s.estimatedCount ? ` · 估算 ${s.estimatedCount}` : ''}
          </span>
        </div>
        <div className="tl-track" style={{ width: trackW }}>
          <div className="tl-wf-focus-bar">
            {data.agents.map((agent) => (
              <button
                key={agent.agentId}
                type="button"
                className={`tl-wf-agent-btn${focusAgent?.agentId === agent.agentId ? ' active' : ''}`}
                data-wf-agent={agent.agentId}
                title={`${agent.label}\n自身 ${fmtTok(agent.selfTokens.total)} · 委派等待 ${fmtDurLong(agent.delegationWaitSec)} · 子树 ${fmtTok(agent.subtreeTokens.total)}`}
                onClick={() => void dashboardActions.focusTimelineWaterfallAgent(dispatchId, agent.agentId)}
              >
                <Icon name={agent.kind === 'root' ? 'bot' : 'git-branch'} size={10} />
                {agent.label}
              </button>
            ))}
          </div>
          {focusAgent ? <AgentSummary agent={focusAgent} /> : null}
        </div>
      </div>

      {data.rows.map((row) => {
        const depth = row.agentId ? depthByAgent.get(row.agentId) ?? 0 : 0
        const left = row.start !== null ? x(row.start) : row.at !== null ? x(row.at) : null
        const width =
          row.state === 'interval' && row.start !== null && row.end !== null
            ? Math.max(0, x(row.end) - x(row.start))
            : null
        const anchor = row.state === 'interval' ? row.start : (row.at ?? row.start ?? row.end)
        let selState: 'in' | 'out' | null = null
        if (selectionWindow && row.state !== 'header' && row.state !== 'unknown') {
          if (row.state === 'interval' && row.start !== null && row.end !== null) {
            selState = row.end > selectionWindow.start && row.start < selectionWindow.end ? 'in' : 'out'
          } else if (anchor !== null) {
            selState = anchor >= selectionWindow.start && anchor < selectionWindow.end ? 'in' : 'out'
          }
        }
        const focused = Boolean(focusRow && focusRow.rowId === row.rowId)
        return (
          <div
            key={`${dispatchId}-${row.rowId}`}
            className={`tl-row tl-wf-row tl-wf-kind-${row.kind} tl-wf-state-${row.state}${
              selState ? ` tl-wf-sel-${selState}` : ''
            }${focused ? ' tl-wf-focus-row' : ''}`}
            data-wf-row={row.rowId}
            data-wf-kind={row.kind}
            data-wf-state={row.state}
            data-wf-agent={row.agentId ?? ''}
            data-wf-lane={row.lane}
            data-wf-confidence={row.confidence}
            data-wf-sel={selState ?? undefined}
            data-wf-focused={focused ? '1' : undefined}
            title={rowTitle(row)}
          >
            <div
              className={`tl-label tl-wf-label tl-wf-indent-${Math.min(3, depth)} tl-wf-label-${row.kind}`}
            >
              <span className={`tl-wf-kind-ico kind-${row.kind}`}>
                <Icon name={KIND_ICON[row.kind]} size={10} />
              </span>
              <span className="tl-wf-kind-tag">{KIND_LABEL[row.kind]}</span>
              <span className="tl-row-name">{row.label}</span>
              <span className="tl-row-metrics">{rowMetric(row)}</span>
            </div>
            <div className="tl-track" style={{ width: trackW }}>
              {row.state === 'interval' && left !== null && width !== null ? (
                <div
                  className={`tl-wf-seg kind-${row.kind}${row.confidence === 'estimated' ? ' estimated' : ''}`}
                  style={{ left: `${left.toFixed(2)}px`, width: `${width.toFixed(2)}px` }}
                  title={rowTitle(row)}
                />
              ) : null}
              {row.state === 'point' && left !== null ? (
                <div
                  className={`tl-wf-dot kind-${row.kind}`}
                  style={{ left: `${left.toFixed(2)}px` }}
                  title={rowTitle(row)}
                />
              ) : null}
              {row.state === 'open' && left !== null ? (
                <div
                  className={`tl-wf-open kind-${row.kind}`}
                  style={{ left: `${left.toFixed(2)}px` }}
                  title={rowTitle(row)}
                />
              ) : null}
              {row.state === 'header' ? (
                <div className={`tl-wf-header-line kind-${row.kind}`} />
              ) : null}
              {row.missing ? <span className="tl-wf-missing">记录缺失</span> : null}
            </div>
          </div>
        )
      })}

      {entry.page?.hasMore ? (
        <div className="tl-row tl-wf-row tl-wf-more-row" data-wf-dispatch={dispatchId}>
          <div className="tl-label tl-wf-label tl-wf-note">分页</div>
          <div className="tl-track" style={{ width: trackW }}>
            <button
              type="button"
              className="tl-wf-more-btn"
              data-wf-more="1"
              disabled={entry.loadingMore}
              onClick={() => void dashboardActions.loadMoreTimelineWaterfall(dispatchId)}
            >
              {entry.loadingMore
                ? '正在加载下一页…'
                : `加载更多（已显示 ${data.rows.length} / ${entry.page?.total ?? data.summary.rowCount} 行）`}
            </button>
            <span className="tl-wf-page-note">分页与缩放不改变上方汇总用量</span>
          </div>
        </div>
      ) : null}
      <GapList gaps={data.gaps} />
    </div>
  )
}
