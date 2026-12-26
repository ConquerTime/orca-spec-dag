import type { CriticalPathAnalysis } from '../../../../plugin/src/protocol'
import { dashboardActions } from '../../store/useDashboardStore'
import { criticalStatusLabel } from '../../lib/criticalPathUi'
import { fmtAbsTs, fmtDurLong } from '../../lib/format'
import { Icon } from '../icons/Icon'

function signedGap(sec: number | null): string {
  if (sec === null) return '—'
  if (sec < 0) return `-${fmtDurLong(Math.abs(sec))}`
  return fmtDurLong(sec)
}

export default function CriticalPathCard({
  cp,
  specKey
}: {
  cp: CriticalPathAnalysis | null | undefined
  specKey: string
}) {
  if (!cp) {
    return (
      <div className="token-card cp-card">
        <div className="empty-state" style={{ padding: 8 }}>
          暂无关键路径数据
        </div>
      </div>
    )
  }
  const labelByNode = new Map(cp.nodes.map((n) => [n.nodeId, n.label]))
  const gap = cp.unexplainedGapSec
  return (
    <div className="token-card cp-card" data-critical-path-card={specKey} data-cp-status={cp.status}>
      <div className="cp-head-row">
        <span className={`cp-status cp-status-${cp.status}`} title={criticalStatusLabel(cp)}>
          <Icon name="zap" size={11} />
          {criticalStatusLabel(cp)}
        </span>
        {cp.provisional ? (
          <span className="micro-badge cp-provisional" title="存在进行中的派发，结束时间取固定截止时刻，结果暂估">
            暂估
          </span>
        ) : null}
        <span className="cp-asof">截至 {fmtAbsTs(cp.asOf)}</span>
      </div>

      <div className="tok-grid cp-metrics">
        <div className="kv" title="依赖约束下按任务自身执行历时计算的最长路径">
          <div className="k">路径长度</div>
          <div className="v cp-path-length">{fmtDurLong(cp.pathLengthSec)}</div>
        </div>
        <div className="kv" title="最早实测开始至最晚实测结束；不受依赖图简化影响">
          <div className="k">实测历时</div>
          <div className="v">{fmtDurLong(cp.measuredElapsedSec)}</div>
        </div>
        <div
          className="kv"
          title="实测历时 − 路径长度；包含外部等待、资源竞争、未声明依赖等未被依赖解释的间隔"
        >
          <div className="k">未解释间隔</div>
          <div className={`v${gap !== null && gap < 0 ? ' cp-gap-neg' : ''}`}>{signedGap(gap)}</div>
        </div>
      </div>

      <div className="cp-subtitle">
        <span>关键路径</span>
        <span>
          {cp.criticalPaths.length > 1 ? `${cp.criticalPaths.length} 条等长` : `${cp.criticalPaths.length} 条`}
        </span>
      </div>
      {cp.criticalPaths.length > 0 ? (
        <div className="cp-paths">
          {cp.criticalPaths.map((path, pi) => (
            <div className="cp-path" key={pi} data-cp-path={path.join('>')}>
              {path.map((id, idx) => (
                <span className="cp-path-seg" key={`${id}-${idx}`}>
                  {idx > 0 ? <span className="cp-arrow">→</span> : null}
                  <button
                    className="cp-node-chip"
                    data-cp-jump-node={id}
                    title={`定位任务 ${labelByNode.get(id) || id}`}
                    type="button"
                    onClick={() => void dashboardActions.jumpToNode(specKey, id)}
                  >
                    {labelByNode.get(id) || id}
                  </button>
                </span>
              ))}
            </div>
          ))}
        </div>
      ) : (
        <div className="cp-empty">暂无可解释的完整关键路径</div>
      )}

      <div className="cp-subtitle">
        <span>关键路径影响排行</span>
        <span>归零缩短 / 可延迟</span>
      </div>
      <div className="cp-rank">
        {cp.nodes.map((n) => (
          <button
            key={n.nodeId}
            className={`cp-rank-row${n.critical ? ' critical' : ''}`}
            data-cp-rank-node={n.nodeId}
            data-slack-sec={n.slackSec}
            type="button"
            title={`ES ${fmtDurLong(n.earliestStartSec)} · EF ${fmtDurLong(n.earliestFinishSec)} · LS ${fmtDurLong(n.latestStartSec)} · LF ${fmtDurLong(n.latestFinishSec)} · 归零影响 ${fmtDurLong(n.impactSec)} · 点击定位任务`}
            onClick={() => void dashboardActions.jumpToNode(specKey, n.nodeId)}
          >
            <span className="cp-rank-label">{n.label}</span>
            <span className="cp-rank-title">{n.title}</span>
            <span className="cp-rank-meta">
              {n.critical ? (
                <span className="micro-badge cp-critical" title="零余量，位于关键路径">
                  <Icon name="zap" size={9} />
                  关键
                </span>
              ) : (
                <span className="micro-badge cp-slack" title={`可延迟 ${fmtDurLong(n.slackSec)}`}>
                  <Icon name="clock" size={9} />
                  余 {fmtDurLong(n.slackSec)}
                </span>
              )}
              <span className="cp-impact" title="本任务权重归零后路径长度的最大缩短量">
                影响 {fmtDurLong(n.impactSec)}
              </span>
              <span className="cp-dur" title="本任务自身执行历时">
                自身 {fmtDurLong(n.durationSec)}
              </span>
            </span>
          </button>
        ))}
      </div>

      {cp.parallelCandidates.length > 0 ? (
        <>
          <div className="cp-subtitle">
            <span>并行候选</span>
            <span>无直接依赖</span>
          </div>
          <div className="cp-parallel">
            {cp.parallelCandidates.slice(0, 8).map((c) => (
              <div
                className="cp-parallel-row"
                key={`${c.beforeNodeId}->${c.afterNodeId}`}
                title={c.reason}
              >
                <span className="cp-rank-label">{c.beforeLabel}</span>
                <span className="cp-arrow">→</span>
                <span className="cp-rank-label">{c.afterLabel}</span>
                <span className="cp-parallel-gap">串行间隔 {fmtDurLong(c.gapSec)}</span>
                <span className="cp-parallel-evidence">依据：无直接依赖边</span>
              </div>
            ))}
          </div>
        </>
      ) : null}

      {cp.gaps.length > 0 ? (
        <>
          <div className="cp-subtitle">
            <span>缺口与降级</span>
            <span>不声称全局关键</span>
          </div>
          <div className="cp-gaps">
            {cp.gaps.map((g, i) => (
              <div className={`cp-gap-row cp-gap-${g.kind}`} key={`${g.kind}-${i}`}>
                <Icon name="alert-triangle" size={10} />
                <span>{g.message}</span>
              </div>
            ))}
          </div>
        </>
      ) : null}
    </div>
  )
}
