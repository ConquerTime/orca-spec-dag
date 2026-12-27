import type { CriticalPathAnalysis } from '../../../../plugin/src/protocol'
import { dashboardActions } from '../../store/useDashboardStore'
import { criticalStatusLabel } from '../../lib/criticalPathUi'
import { fmtDurLong, fmtRailDuration } from '../../lib/format'
import { Icon } from '../icons/Icon'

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
  const rankRow = (n: CriticalPathAnalysis['nodes'][number]) => (
    <button
      key={n.nodeId}
      className={`cp-rank-row${n.critical ? ' critical' : ''}`}
      data-cp-rank-node={n.nodeId}
      data-slack-sec={n.slackSec}
      type="button"
      title={`${n.title} · ES ${fmtDurLong(n.earliestStartSec)} · EF ${fmtDurLong(n.earliestFinishSec)} · LS ${fmtDurLong(n.latestStartSec)} · LF ${fmtDurLong(n.latestFinishSec)} · 归零影响 ${fmtRailDuration(n.impactSec)} · 点击定位任务`}
      onClick={() => void dashboardActions.jumpToNode(specKey, n.nodeId)}
    >
      <span className="cp-rank-label">{n.label}</span>
      <span className="cp-rank-title">{n.title !== n.label ? n.title : ''}</span>
      <span className="cp-rank-meta">
        {n.critical ? (
          <span className="micro-badge cp-critical" title="零余量，位于关键路径">
            <Icon name="zap" size={9} />
            关键
          </span>
        ) : (
          <span className="micro-badge cp-slack" title={`可延迟 ${fmtRailDuration(n.slackSec)}`}>
            <Icon name="clock" size={9} />余 {fmtRailDuration(n.slackSec)}
          </span>
        )}
        <span className="cp-impact" title="若本任务用时为零，依赖路径最多缩短的时间，非预计节省时间">
          影响 {fmtRailDuration(n.impactSec)}
        </span>
        <span className="cp-dur" title="本任务自身执行历时">
          自身 {fmtRailDuration(n.durationSec)}
        </span>
      </span>
    </button>
  )
  return (
    <div className="cp-card" data-critical-path-card={specKey} data-cp-status={cp.status}>
      <div className={cp.status === 'complete' ? 'si-muted' : 'si-caution'}>
        {criticalStatusLabel(cp)}
        {cp.status === 'partial' && '，不代表全局'}
      </div>
      {cp.gaps.length > 0 && (
        <details>
          <summary>查看 {cp.gaps.length} 项数据缺口</summary>
          <div className="cp-gaps">
            {cp.gaps.map((g, i) => (
              <div className={`cp-gap-row cp-gap-${g.kind}`} key={`${g.kind}-${i}`}>
                <Icon name="alert-triangle" size={10} />
                <span>{g.message}</span>
              </div>
            ))}
          </div>
        </details>
      )}
      {(cp.pathLengthSec !== null || cp.measuredElapsedSec !== null) && (
        <>
          <div className="si-line">
            <span>路径长度</span>
            <b className="cp-path-length">{fmtRailDuration(cp.pathLengthSec)}</b>
          </div>
          <div className="si-line">
            <span>实测历时</span>
            <b>{fmtRailDuration(cp.measuredElapsedSec)}</b>
          </div>
          <div className="si-line" title="实测历时减去路径长度，不能直接认定为停工">
            <span>未解释间隔</span>
            <b className={gap !== null && gap < 0 ? 'cp-gap-neg' : ''}>{fmtRailDuration(gap)}</b>
          </div>
        </>
      )}
      {cp.nodes.length > 0 && (
        <>
          <div className="si-muted">任务影响排行 · 点击定位</div>
          <div className="cp-rank">{cp.nodes.slice(0, 2).map(rankRow)}</div>
          {cp.nodes.length > 2 && (
            <details>
              <summary>其余 {cp.nodes.length - 2} 个任务</summary>
              <div className="cp-rank">{cp.nodes.slice(2).map(rankRow)}</div>
            </details>
          )}
        </>
      )}
      {cp.criticalPaths.length > 0 && (
        <details>
          <summary>路径明细 · {cp.criticalPaths.length} 条</summary>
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
        </details>
      )}
      {cp.parallelCandidates.length > 0 ? (
        <details>
          <summary>并行候选 · 无直接依赖</summary>
          <div className="cp-parallel">
            {cp.parallelCandidates.map((c) => (
              <div className="cp-parallel-row" key={`${c.beforeNodeId}->${c.afterNodeId}`} title={c.reason}>
                <span className="cp-rank-label">{c.beforeLabel}</span>
                <span className="cp-arrow">→</span>
                <span className="cp-rank-label">{c.afterLabel}</span>
                <span className="cp-parallel-gap">串行间隔 {fmtDurLong(c.gapSec)}</span>
                <span className="cp-parallel-evidence">依据：无直接依赖边</span>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  )
}
