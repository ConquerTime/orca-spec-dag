import type { SnapshotSelectionData } from '../../../../plugin/src/protocol'
import { fmtAbsTs, fmtDurLong, fmtTok } from '../../lib/format'
import { dashboardActions } from '../../store/useDashboardStore'

export function SelectionCurveRow({
  data,
  x,
  trackW
}: {
  data: SnapshotSelectionData
  x: (ts: number) => number
  trackW: number
}) {
  const bucketMode = data.granularity === 'buckets'
  const maxTotal = Math.max(
    1,
    ...data.points.map((p) => p.total),
    ...data.buckets.map((b) => b.usage.total)
  )
  const peakTurn = data.peak?.turnId ?? null
  const selectionLeft = x(data.window.start)
  return (
    <div
      className="tl-row tl-sel-curve-row"
      data-tl-token-curve="1"
      data-tl-token-granularity={data.granularity}
      data-tl-token-cum-start={data.cumulativeStart.total}
      data-tl-token-peak={peakTurn ?? ''}
    >
      <div className="tl-label tl-sel-curve-label">
        <span className="tl-row-name">Token 曲线</span>
        <span className="tl-row-metrics">
          {bucketMode ? `桶宽 ${data.bucketSec ?? '—'}s · ${data.bucketCount} 桶` : `${data.points.length} 个用量事件`}
          {' · '}累计起点 {fmtTok(data.cumulativeStart.total)}
        </span>
      </div>
      <div className="tl-track tl-sel-curve-track" style={{ width: trackW }}>
        <div
          className="tl-sel-cum-line"
          data-tl-cum-start-marker="1"
          style={{ left: `${selectionLeft.toFixed(1)}px` }}
          title={`累计起点 ${fmtTok(data.cumulativeStart.total)} Token（窗口前累计，左闭右开）`}
        />
        {bucketMode
          ? data.buckets.map((b) => {
              if (!b.hasEvents) return null
              const left = x(b.bucketStart)
              const width = Math.max(2, x(b.bucketEnd) - left - 1)
              const height = Math.max(3, Math.round((b.usage.total / maxTotal) * 22))
              const isPeak = b.peakTurnId !== null && b.peakTurnId === peakTurn
              return (
                <div
                  key={`b-${b.index}`}
                  className={`tl-sel-tok-bar${isPeak ? ' peak' : ''}`}
                  data-tl-token-bucket={b.index}
                  data-tl-token-bucket-total={b.usage.total}
                  style={{ left: `${left.toFixed(1)}px`, width: `${width.toFixed(1)}px`, height: `${height}px` }}
                  title={`${fmtAbsTs(b.bucketStart)} → ${fmtAbsTs(b.bucketEnd)} · ${fmtTok(b.usage.total)} Token · ${b.turns} 轮 · 累计 ${fmtTok(b.cumulativeStart.total)} → ${fmtTok(b.cumulativeEnd.total)}${isPeak ? ' · 选区峰值桶' : ''}`}
                  onClick={() => {
                    if (isPeak) void dashboardActions.locateSelectionPeak()
                  }}
                />
              )
            })
          : data.points.map((p) => {
              const left = x(p.at)
              const isPeak = p.isPeak
              const height = Math.max(4, Math.round((p.total / maxTotal) * 20))
              return (
                <div
                  key={p.turnId}
                  className={`tl-sel-tok-point${isPeak ? ' peak' : ''}`}
                  data-tl-token-point={p.turnId}
                  data-tl-token-total={p.total}
                  style={{ left: `${left.toFixed(1)}px`, height: `${height}px` }}
                  title={`${fmtAbsTs(p.at)} · ${fmtTok(p.total)} Token · ${p.model} · ${p.dispatchId ?? '未知派发'} · 累计 ${fmtTok(p.cumulative.total)}${isPeak ? ' · 选区峰值' : ''}`}
                  onClick={() => {
                    if (isPeak) void dashboardActions.locateSelectionPeak()
                  }}
                />
              )
            })}
        {data.peak ? (
          <div
            className="tl-sel-cum-end"
            data-tl-cum-end-label="1"
            title={`窗口后累计 ${fmtTok(data.cumulativeEnd.total)} Token`}
          >
            累计 {fmtTok(data.cumulativeEnd.total)}
          </div>
        ) : null}
      </div>
    </div>
  )
}

export function SelectionMarkersRow({
  data,
  x,
  trackW
}: {
  data: SnapshotSelectionData
  x: (ts: number) => number
  trackW: number
}) {
  if (data.markers.events.length === 0) return null
  return (
    <div className="tl-row tl-sel-marker-row" data-tl-marker-row="1">
      <div className="tl-label tl-sel-marker-label">
        <span className="tl-row-name">压缩 / 错误 / 工具</span>
        <span className="tl-row-metrics">{data.markers.events.length} 个窗内事件</span>
      </div>
      <div className="tl-track" style={{ width: trackW }}>
        {data.markers.events.map((ev) => {
          const anchor = ev.at ?? ev.end ?? ev.start
          if (anchor === null) return null
          const left = x(anchor)
          const label =
            ev.kind === 'compaction'
              ? '上下文压缩'
              : ev.kind === 'error'
                ? `错误${ev.errorClass ? ` · ${ev.errorClass}` : ''}`
                : ev.kind === 'model_activity'
                  ? '模型活动（估算）'
                  : `工具${ev.toolName ? ` · ${ev.toolName}` : ''}`
          return (
            <div
              key={ev.eventId}
              className={`tl-sel-marker kind-${ev.kind}${ev.outcome === 'error' ? ' error' : ''}`}
              data-tl-marker-kind={ev.kind}
              data-tl-marker-id={ev.eventId}
              style={{ left: `${left.toFixed(1)}px` }}
              title={`${label} · ${fmtAbsTs(anchor)}${ev.durationSec !== null ? ` · ${fmtDurLong(ev.durationSec)}` : ' · 单点'} · 派发 ${ev.dispatchId ?? '未知'}`}
            />
          )
        })}
      </div>
    </div>
  )
}
