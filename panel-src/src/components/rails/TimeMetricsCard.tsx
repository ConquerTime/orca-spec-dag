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
        {m.reviewSec !== undefined && m.reviewSec !== null ? (
          <div className="kv" title="质量保障 / 复审（单列，不计返工）">
            <div className="k">复审质量保障</div>
            <div className="v">{fmtDurLong(m.reviewSec)}</div>
          </div>
        ) : null}
        {m.syncSec !== undefined && m.syncSec !== null ? (
          <div className="kv" title="主干同步 / 隔离补验（协作投入，单列）">
            <div className="k">协作同步</div>
            <div className="v">{fmtDurLong(m.syncSec)}</div>
          </div>
        ) : null}
        {m.unknownSec !== undefined && m.unknownSec !== null ? (
          <div className="kv" title="无法确认分类，不计入正常投入">
            <div className="k">待判定</div>
            <div className="v" style={{ color: m.unknownSec > 0 ? 'var(--amber)' : undefined }}>
              {fmtDurLong(m.unknownSec)}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
