import type { TimeMetrics } from '../../../../plugin/src/protocol'
import { fmtAbsTs, fmtDurLong } from '../../lib/format'

export default function TimeMetricsCard({ m }: { m: TimeMetrics | null | undefined }) {
  if (!m) {
    return (
      <div className="token-card">
        <div className="empty-state" style={{ padding: 8 }}>
          暂无时间数据
        </div>
      </div>
    )
  }
  if (m.unknown) {
    const txt = m.dispatchCount ? '未知（缺少时间戳）' : '无执行记录'
    return (
      <div className="token-card">
        <div className="kv">
          <div className="k">执行时间</div>
          <div className="v" style={{ color: m.dispatchCount ? 'var(--amber)' : 'var(--text-muted)' }}>
            {txt}
          </div>
        </div>
      </div>
    )
  }
  const reworkTxt =
    m.reworkPct !== null && m.reworkSec !== null ? `${fmtDurLong(m.reworkSec)} (${m.reworkPct}%)` : '—'
  return (
    <div className="token-card">
      <div className="tok-grid">
        <div className="kv">
          <div className="k">首次派发</div>
          <div className="v">{fmtAbsTs(m.firstStart)}</div>
        </div>
        <div className="kv">
          <div className="k">最后完成</div>
          <div className="v">
            {fmtAbsTs(m.lastEnd)}
            {m.ongoing ? ' · 进行中' : ''}
          </div>
        </div>
        <div className="kv">
          <div className="k">总历时</div>
          <div className="v">{fmtDurLong(m.totalSec)}</div>
        </div>
        <div className="kv">
          <div className="k">活跃执行</div>
          <div className="v" style={{ color: 'var(--cyan)' }}>
            {fmtDurLong(m.activeSec)}
          </div>
        </div>
        <div className="kv">
          <div className="k">等待空窗</div>
          <div className="v">{fmtDurLong(m.waitSec)}</div>
        </div>
        <div className="kv">
          <div className="k">返工耗时</div>
          <div className="v" style={{ color: 'var(--orange)' }}>
            {reworkTxt}
          </div>
        </div>
        <div className="kv">
          <div className="k">Dispatch 次数</div>
          <div className="v">{m.dispatchCount}</div>
        </div>
      </div>
    </div>
  )
}
