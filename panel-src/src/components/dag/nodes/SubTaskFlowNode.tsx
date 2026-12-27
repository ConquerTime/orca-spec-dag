import type { Node, NodeProps } from '@xyflow/react'
import { Handle, Position } from '@xyflow/react'
import type { SpecSwimlane, SubTaskNode } from '../../../../../plugin/src/protocol'
import { dashboardActions } from '../../../store/useDashboardStore'
import { criticalEntry, criticalNodeTip, criticalRole } from '../../../lib/criticalPathUi'
import { fmtDurLong, fmtTok, nodeTimeTip, provCls, provTip, statusTip } from '../../../lib/format'
import { Icon, provenanceIcon, statusIcon } from '../../icons/Icon'
import { MiniBadges } from '../../MiniBadges'
import { useFlash } from '../../../hooks/useFlash'

export type SubTaskFlowData = {
  spec: SpecSwimlane
  variant: 'node' | 'fold'
  node?: SubTaskNode
  foldKind?: 'done' | 'pend'
  foldIds?: string[]
  selected?: boolean
  expanded?: boolean
  dimmed?: boolean
  flashNonce?: number
}

export type SubTaskFlowNodeType = Node<SubTaskFlowData, 'subTaskNode'>

export default function SubTaskFlowNode({ data }: NodeProps<SubTaskFlowNodeType>) {
  const { spec, variant } = data
  const flash = useFlash(data.flashNonce)

  if (variant === 'fold') {
    const isDone = data.foldKind === 'done'
    const ids = data.foldIds || []
    const stCls = isDone ? 'st-completed' : 'st-pending'
    const label = isDone ? `${ids.length} 已合基线` : `${ids.length} 待开工队列`
    const tip = isDone ? '点击展开全部已合入基线子任务' : '点击展开全部待开工排队子任务'
    return (
      <div
        className={`st-card fold-card flow-subtask-node ${stCls}`}
        title={tip}
        data-unfold-spec={spec.specKey}
        onClick={(e) => {
          e.stopPropagation()
          dashboardActions.unfoldSpec(spec.specKey)
        }}
      >
        <Handle type="target" position={Position.Top} />
        <div className="sc-top">
          <span className="sc-id-wrap">
            <span
              className={`st-ico-${isDone ? 'completed' : 'pending'}`}
              title={isDone ? '已合基线（已完成并合入）' : '待开工队列（等待前置）'}
            >
              <Icon name={isDone ? 'check-circle' : 'lock'} size={12} />
            </span>
            <span>{label}</span>
          </span>
          <span title="点击展开">
            <Icon name="unfold" size={11} />
          </span>
        </div>
        <div className="prog-bar" style={{ marginTop: 4 }}>
          <div className={isDone ? 'pb-done' : 'pb-pend'} style={{ width: '100%' }} />
        </div>
        <Handle type="source" position={Position.Bottom} />
      </div>
    )
  }

  const n = data.node
  if (!n) return null
  const cpRole = criticalRole(spec.criticalPath, n.id)
  const cpEntry = criticalEntry(spec.criticalPath, n.id)
  const cls = [
    'st-card',
    'flow-subtask-node',
    `st-${n.status}`,
    cpRole === 'critical' ? 'cp-critical' : cpRole === 'slack' ? 'cp-slack' : cpRole === 'excluded' ? 'cp-excluded' : '',
    data.selected ? 'selected' : '',
    data.expanded ? 'expanded' : '',
    data.dimmed ? 'dimmed' : '',
    flash ? 'flash' : ''
  ]
    .filter(Boolean)
    .join(' ')
  const label = n.issueNumber ? `#${n.issueNumber}` : n.isSpecLevelSlot ? '未归子票' : n.id.slice(0, 6)
  const totTok = n.tokens.historicalTotal.total
  const curTok = n.tokens.currentRun.total
  const prov = n.tokens.provenance
  const shortTitle = n.title.replace(/^\[子票\s*\d+\/\d+\]\s*/, '')
  const tip = `${label} ${n.title}\n状态：${statusTip(n.status)}${n.githubState ? ` (GH:${n.githubState})` : ''}${n.localState ? ` (Local:${n.localState})` : ''}\nToken：当前 ${fmtTok(curTok)} / 历史 ${fmtTok(totTok)} · ${provTip(prov)}${nodeTimeTip(n.time)}${criticalNodeTip(spec.criticalPath, n.id)}`

  return (
    <div
      className={cls}
      data-spec={spec.specKey}
      data-node={n.id}
      data-path-role={cpRole || undefined}
      title={tip}
      onClick={(e) => {
        e.stopPropagation()
        void dashboardActions.selectSubTask(spec.specKey, n.id)
      }}
    >
      <Handle type="target" position={Position.Top} />
      <div className="sc-top">
        <span className="sc-id-wrap">
          <span className={`st-ico-${n.status}`} title={`状态：${statusTip(n.status)}`}>
            <Icon name={statusIcon(n.status)} size={12} />
          </span>
          <span>{label}</span>
        </span>
        <span className="sc-icons">
          {cpRole === 'critical' ? (
            <span
              className="micro-badge cp-critical"
              title={`关键路径：零余量 · 归零影响 ${fmtDurLong(cpEntry?.impactSec)}`}
            >
              <Icon name="zap" size={9} />
            </span>
          ) : cpRole === 'slack' ? (
            <span
              className="micro-badge cp-slack"
              title={`可延迟 ${fmtDurLong(cpEntry?.slackSec)} · 有余量的并行分支`}
            >
              <Icon name="clock" size={9} />
            </span>
          ) : null}
          <MiniBadges node={n} />
        </span>
      </div>
      <div className="sc-title">{shortTitle}</div>
      <div className="sc-foot">
        <span className={`micro-badge ${provCls(prov)}`} title={`Token 归因：${provTip(prov)}`}>
          <Icon name={provenanceIcon(prov)} size={9} />
          {totTok > 0
            ? fmtTok(totTok)
            : n.isSpecLevelSlot
              ? '—'
              : n.currentStepCount + n.historyStepCount > 0
                ? `${n.currentStepCount}+${n.historyStepCount}`
                : '—'}
        </span>
        <span>
          {n.isSpecLevelSlot
            ? `${n.tokens.dispatchCountTotal} 次派发`
            : n.prs.length
              ? `PR#${n.prs[0].number}`
              : n.currentStepCount > 0
                ? `${n.currentStepCount}步`
                : n.historyStepCount > 0
                  ? `${n.historyStepCount}历`
                  : ''}
        </span>
      </div>
      <Handle type="source" position={Position.Bottom} />
    </div>
  )
}

