import type { Node, NodeProps } from '@xyflow/react'
import { Handle, Position } from '@xyflow/react'
import type { StepNode } from '../../../../../plugin/src/protocol'
import { categoryTip, fmtDur, fmtTok, provTip, statusTip } from '../../../lib/format'
import { Icon, categoryIcon, statusIcon } from '../../icons/Icon'

export type StepHighlight = 'selected' | 'ancestor' | 'descendant' | 'dimmed' | 'normal'

export type StepFlowNodeData = {
  step: StepNode
  highlight: StepHighlight
  selected: boolean
  maxTokens: number
}

export type StepFlowNodeType = Node<StepFlowNodeData, 'stepNode'>

export default function StepFlowNode({ data }: NodeProps<StepFlowNodeType>) {
  const { step: st, highlight, selected, maxTokens } = data
  const hlCls =
    highlight === 'ancestor' ? 'hl-anc' : highlight === 'descendant' ? 'hl-desc' : highlight === 'dimmed' ? 'dimmed' : ''
  const cls = ['dag-node', 'flow-step-node', `st-${st.status}`, selected ? 'selected' : '', hlCls]
    .filter(Boolean)
    .join(' ')
  const pct = st.tokens.total > 0 ? Math.max(5, Math.round((st.tokens.total / maxTokens) * 100)) : 0
  const tip = `${st.title}\n状态：${statusTip(st.status)} (${st.rawStatus})\n分类：${st.category}${st.isRework ? ` · 确认返工(${st.reworkReason})` : ''}${st.classificationBasis ? `\n依据：${st.classificationBasis}` : ''}\nToken：${fmtTok(st.tokens.total)} · ${st.tokens.turns}轮 · ${provTip(st.provenance)}`

  return (
    <div className={cls} data-step-id={st.id} data-run-id={st.runId} title={tip}>
      <Handle type="target" position={Position.Top} />
      <div className="dn-top">
        <span className="dn-left">
          <span className={`st-ico-${st.status}`} title={`状态：${statusTip(st.status)} (${st.rawStatus})`}>
            <Icon name={statusIcon(st.status)} size={12} />
          </span>
          <span
            className={`tag ${st.isRework ? 'tag-orange' : 'tag-neutral'}`}
            style={{ padding: '1px 4px' }}
            title={`步骤分类：${categoryTip(st.category)}${st.role ? ` · 角色 @${st.role}` : ''}${st.isRework ? ` · 确认返工(${st.reworkReason})` : ''}${st.classificationBasis ? ` · 依据：${st.classificationBasis}` : ''}`}
          >
            <Icon name={categoryIcon(st.category)} size={10} />
            {st.role ? `@${st.role}` : ''}
          </span>
          {st.flags.highTurns ? (
            <span className="micro-badge rework" title={`高轮次调用：${st.tokens.turns} 轮（超过阈值）`}>
              <Icon name="flame" size={9} />
              {st.tokens.turns}
            </span>
          ) : null}
        </span>
        <span className="dn-tok" title={`Token 用量：${fmtTok(st.tokens.total)} · ${st.tokens.turns} 轮`}>
          {st.tokens.total > 0 ? fmtTok(st.tokens.total) : '—'}
        </span>
      </div>
      <div className="dn-title">{st.title}</div>
      <div className="dn-meta">
        <span>{st.models[0] ? st.models[0].slice(0, 17) : '—'}</span>
        <span>{st.tokens.turns ? `${st.tokens.turns}r · ${fmtDur(st.durationSec)}` : ''}</span>
      </div>
      {st.tokens.total > 0 ? (
        <div className="tok-bar">
          <div className="tok-fill" style={{ width: `${pct}%` }} />
        </div>
      ) : null}
      <Handle type="source" position={Position.Bottom} />
    </div>
  )
}
