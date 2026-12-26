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
          <div className="k">执行历时</div>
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
        <div className="kv" title="首次有效派发 → 最后一段有效派发结束">
          <div className="k">执行历时</div>
          <div className="v" style={{ color: 'var(--cyan)' }}>
            {fmtDurLong(m.totalSec)}
          </div>
        </div>
        <div className="kv" title="派发区间并集，并行不重复计时">
          <div className="k">活跃执行</div>
          <div className="v" style={{ color: 'var(--cyan)' }}>
            {fmtDurLong(m.activeSec)}
          </div>
        </div>
        <div className="kv" title="去重派发时长求和，允许并行重叠">
          <div className="k">累计派发</div>
          <div className="v">{fmtDurLong(m.dispatchSumSec)}</div>
        </div>
        <div className="kv" title="执行历时 − 活跃执行；不含首派前或验收等待">
          <div className="k">派发间空窗</div>
          <div className="v">{fmtDurLong(m.waitSec)}</div>
        </div>
        <div className="kv" title="同一时刻活跃派发的最大数量；同一时刻先结束再开始">
          <div className="k">派发峰值</div>
          <div className="v">{m.dispatchPeak}</div>
        </div>
        <div className="kv" title="累计派发时长 ÷ 执行历时">
          <div className="k">派发平均并行度</div>
          <div className="v">{m.avgParallelism === null ? '—' : m.avgParallelism.toFixed(2)}</div>
        </div>
        <div className="kv">
          <div className="k">Dispatch 次数</div>
          <div className="v">{m.dispatchCount}</div>
        </div>
        <div className="kv">
          <div className="k">返工耗时</div>
          <div className="v" style={{ color: 'var(--orange)' }}>
            {reworkTxt}
          </div>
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
