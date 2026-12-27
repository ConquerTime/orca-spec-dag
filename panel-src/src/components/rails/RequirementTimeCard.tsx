import type { DurationKey, NamedDuration, RequirementTimeMetrics } from '../../../../plugin/src/protocol'
import { fmtAbsTs, fmtDurLong } from '../../lib/format'

const DURATION_ORDER: DurationKey[] = ['delivery', 'processing', 'orchestration', 'execution']

function durationValue(d: NamedDuration): string {
  if (d.durationSec === null) return '—'
  if (d.state === 'anomalous') return '0m · 逆序'
  if (d.state === 'ongoing') return `${fmtDurLong(d.durationSec)} · 截至`
  if (d.state === 'partial') return `${fmtDurLong(d.durationSec)} · 部分`
  return fmtDurLong(d.durationSec)
}

export default function RequirementTimeCard({ m }: { m: RequirementTimeMetrics | null | undefined }) {
  if (!m) {
    return (
      <div className="token-card">
        <div className="empty-state" style={{ padding: 8 }}>
          暂无时间数据
        </div>
      </div>
    )
  }
  const primary = m.primaryKey ? m.durations[m.primaryKey] : null
  return (
    <div className="token-card dur-card">
      <div className="dur-head-row">
        <span className="dur-scope">{m.scope === 'run' ? '单 Run' : '需求 · 全部关联 Run'}</span>
        <span className="dur-asof">截至 {fmtAbsTs(m.asOf)}</span>
      </div>
      {primary ? (
        <div className="dur-primary">
          <span className="dur-primary-name">{primary.label}</span>
          <span className="dur-primary-val">{durationValue(primary)}</span>
        </div>
      ) : null}
      <div className="dur-list">
        {DURATION_ORDER.map((key) => {
          const d = m.durations[key]
          const isPrimary = key === m.primaryKey
          return (
            <div key={key} className={`dur-row${isPrimary ? ' primary' : ''}`} title={d.reason || undefined}>
              <div className="dur-row-head">
                <span className="dur-name">{d.label}</span>
                <span className="dur-val">{durationValue(d)}</span>
              </div>
              <div className="dur-span">
                {d.start !== null ? `${d.startLabel} ${fmtAbsTs(d.start)}` : `${d.startLabel} —`} →{' '}
                {d.end !== null ? `${d.endLabel} ${fmtAbsTs(d.end)}` : `${d.endLabel} —`}
              </div>
              {d.reason ? <div className="dur-reason">{d.reason}</div> : null}
            </div>
          )
        })}
      </div>
      <div className="tok-grid" style={{ marginTop: 6 }}>
        <div className="kv" title="排除并行重叠后的活跃派发区间并集">
          <div className="k">活跃执行</div>
          <div className="v" style={{ color: 'var(--cyan)' }}>
            {fmtDurLong(m.dispatch.activeSec)}
          </div>
        </div>
        <div className="kv" title="去重派发时长求和，允许并行重叠">
          <div className="k">累计派发</div>
          <div className="v">{fmtDurLong(m.dispatch.cumulativeSec)}</div>
        </div>
        <div className="kv" title="执行历时 − 活跃执行；不含首派前与验收等待">
          <div className="k">派发间空窗</div>
          <div className="v">{fmtDurLong(m.dispatch.gapSec)}</div>
        </div>
        <div className="kv" title="同一时刻活跃派发的最大数量；同一时刻先结束再开始">
          <div className="k">派发峰值</div>
          <div className="v">{m.dispatch.peak}</div>
        </div>
        <div className="kv" title="累计派发时长 ÷ 执行历时">
          <div className="k">平均并行度</div>
          <div className="v">{m.dispatch.avgParallelism === null ? '—' : m.dispatch.avgParallelism.toFixed(2)}</div>
        </div>
        <div className="kv">
          <div className="k">Dispatch 次数</div>
          <div className="v">{m.dispatch.count}</div>
        </div>
      </div>
      <div className="bound-grid">
        {m.boundaries.map((b) => (
          <div key={b.key} className={`bound-item${b.at === null ? ' miss' : ''}`} title={b.missingReason || b.label}>
            <span className="bound-label">{b.label}</span>
            <span className="bound-val">{b.at !== null ? fmtAbsTs(b.at) : '—'}</span>
          </div>
        ))}
      </div>
    </div>
  )
}
