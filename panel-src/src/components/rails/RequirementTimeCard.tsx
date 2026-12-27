import type { DurationKey, NamedDuration, RequirementTimeMetrics } from '../../../../plugin/src/protocol'
import { fmtAbsTs, fmtRailDuration } from '../../lib/format'

const DURATION_ORDER: DurationKey[] = ['delivery', 'processing', 'orchestration', 'execution']

function durationValue(d: NamedDuration): string {
  if (d.durationSec === null) return '未知'
  if (d.state === 'anomalous') return '0秒 · 逆序'
  if (d.state === 'ongoing') return `${fmtRailDuration(d.durationSec)} · 进行中`
  if (d.state === 'partial') return `${fmtRailDuration(d.durationSec)} · 部分`
  return fmtRailDuration(d.durationSec)
}

export default function RequirementTimeCard({ m }: { m: RequirementTimeMetrics }) {
  const primary = m.primaryKey ? m.durations[m.primaryKey] : null
  const d = m.dispatch
  const { activeSec, gapSec } = d
  const delivery = m.durations.delivery
  return (
    <div className="dur-card">
      {primary ? (
        <div className="si-line si-main">
          <span>{primary.label}</span>
          <strong className="dur-primary-val">{durationValue(primary)}</strong>
        </div>
      ) : (
        <div className="si-muted">暂无完整历时</div>
      )}
      {m.scope === 'requirement' && delivery.durationSec === null && (
        <div className="si-caution">交付历时未知{delivery.reason ? ' · ' + delivery.reason : ''}</div>
      )}
      {primary?.key !== 'execution' && d.totalSec !== null && primary?.durationSec !== d.totalSec && (
        <div className="si-line">
          <span>派发跨度</span>
          <b>{fmtRailDuration(d.totalSec)}</b>
        </div>
      )}
      {activeSec !== null && gapSec !== null && activeSec + gapSec > 0 && (
        <div className="si-bar si-duration" aria-hidden="true">
          <i style={{ flex: activeSec }} />
          <i style={{ flex: gapSec }} />
        </div>
      )}
      <div className="si-pair">
        <div title="重叠的派发时间只计算一次">
          <span>活跃执行</span>
          <b>{fmtRailDuration(d.activeSec)}</b>
        </div>
        <div title="首次到末次派发之间，没有派发运行的时间">
          <span>派发空窗</span>
          <b>{fmtRailDuration(d.gapSec)}</b>
        </div>
      </div>
      <div className="si-line si-muted">
        <span>{d.count} 次派发</span>
        <span>并发峰值 {d.peak} 路</span>
        <span>平均并行度 {d.avgParallelism?.toFixed(2) ?? '—'}</span>
      </div>
      <details>
        <summary>历时明细与起止时间</summary>
        <div className="si-line">
          <span>累计派发（含并行）</span>
          <b>{fmtRailDuration(d.cumulativeSec)}</b>
        </div>
        {DURATION_ORDER.map((key) => {
          const entry = m.durations[key]
          return (
            <div className="si-duration-detail" key={key}>
              <div className="si-line">
                <b>{entry.label}</b>
                {key !== m.primaryKey && <b>{durationValue(entry)}</b>}
              </div>
              <div className="si-line">
                <span>{entry.startLabel}</span>
                {fmtAbsTs(entry.start)}
              </div>
              <div className="si-line">
                <span>{entry.endLabel}</span>
                {fmtAbsTs(entry.end)}
              </div>
              {entry.reason && <div className="si-caution">{entry.reason}</div>}
            </div>
          )
        })}
        <div className="si-muted">统计截至 {fmtAbsTs(m.asOf)}</div>
      </details>
    </div>
  )
}
