import { Icon } from './icons/Icon'
import type { SubTaskNode } from '../../../plugin/src/protocol'

export function MiniBadges({ node }: { node: SubTaskNode }) {
  const { flags } = node
  return (
    <>
      {flags.prConflict ? (
        <span className="micro-badge conflict" title="PR 合并冲突">
          <Icon name="git-merge" size={10} />
        </span>
      ) : null}
      {flags.headDiff ? (
        <span className="micro-badge diff" title="本地 HEAD 与远端 PR SHA 不一致">
          <Icon name="git-compare" size={10} />
        </span>
      ) : null}
      {flags.highRework ? (
        <span
          className="micro-badge rework"
          title={`确认返工 / 高轮次：确认返工 ${node.reworkCount} 次 · 最高 ${node.maxTurns} 轮${node.pendingCount ? ` · 待判定 ${node.pendingCount} 次` : ''}`}
        >
          <Icon name="flame" size={10} />
          {node.reworkCount || node.maxTurns}
        </span>
      ) : null}
      {flags.waitingHuman ? (
        <span className="micro-badge human" title="等待人工确认或授权">
          <Icon name="hand" size={10} />
        </span>
      ) : null}
      {flags.cycleWarning ? (
        <span className="micro-badge cycle" title="检测到依赖环路（已自动破环）">
          <Icon name="cycle" size={10} />
        </span>
      ) : null}
    </>
  )
}
