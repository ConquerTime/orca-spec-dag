import type { Node, NodeProps } from '@xyflow/react'
import type { SpecSwimlane } from '../../../../../plugin/src/protocol'
import { dashboardActions } from '../../../store/useDashboardStore'
import { fmtTok, nodeTimeTip } from '../../../lib/format'
import { Icon } from '../../icons/Icon'

export type SpecGroupData = {
  spec: SpecSwimlane
  collapsed: boolean
  flashNonce?: number
}

export type SpecGroupNodeType = Node<SpecGroupData, 'specGroup'>

export default function SpecGroupNode({ data }: NodeProps<SpecGroupNodeType>) {
  const { spec, collapsed } = data
  const c = spec.counts
  const pDone = c.total > 0 ? ((c.completed / c.total) * 100).toFixed(1) : '0'
  const pProg = c.total > 0 ? ((c.inProgress / c.total) * 100).toFixed(1) : '0'
  const pBad = c.total > 0 ? (((c.failed + c.blocked) / c.total) * 100).toFixed(1) : '0'
  const pReady = c.total > 0 ? ((c.ready / c.total) * 100).toFixed(1) : '0'

  return (
    <div className={`spec-group-node${collapsed ? ' collapsed' : ''}`}>
      <div
        className="spec-group-header"
        style={{ background: `linear-gradient(90deg, ${spec.color}1f, transparent 65%)` }}
        title={spec.title + nodeTimeTip(spec.time)}
        onClick={(e) => {
          e.stopPropagation()
          dashboardActions.selectSpec(spec.specKey)
        }}
      >
        <div className="spec-group-left">
          <span className="dot-sm" style={{ background: spec.color }} title="泳道色标" />
          <span className="spec-group-title">{spec.shortLabel}</span>
          {spec.hasCycle ? (
            <span className="micro-badge cycle" title="存在依赖环路（已自动破环）">
              <Icon name="cycle" size={10} />
            </span>
          ) : null}
        </div>
        <div className="spec-group-meta">
          <div
            className="spec-head-bar"
            title={`完成 ${c.completed} · 进行中 ${c.inProgress} · 失败/阻塞 ${c.failed + c.blocked} · 就绪 ${c.ready} / 共 ${c.total}`}
          >
            <div className="pb-done" style={{ width: `${pDone}%` }} />
            <div className="pb-prog" style={{ width: `${pProg}%` }} />
            <div className="pb-bad" style={{ width: `${pBad}%` }} />
            <div className="pb-ready" style={{ width: `${pReady}%` }} />
          </div>
          <span>
            {c.completed}/{c.total}
          </span>
          {c.failed + c.blocked > 0 ? (
            <span className="st-ico-failed" title={`失败 / 阻塞子任务：${c.failed + c.blocked} 个`}>
              <Icon name="x-octagon" size={10} />
              {c.failed + c.blocked}
            </span>
          ) : null}
          {c.conflictingPrs > 0 ? (
            <span className="micro-badge conflict" title={`存在合并冲突的 PR：${c.conflictingPrs} 个`}>
              <Icon name="git-merge" size={9} />
              {c.conflictingPrs}
            </span>
          ) : null}
          <span title="历史累计 Token（四端去重）">{fmtTok(spec.tokens.historicalTotal.total)}</span>
          <button
            className="icon-btn nodrag"
            style={{ height: 20, minWidth: 20, padding: 0 }}
            title={collapsed ? '展开泳道' : '折叠泳道'}
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              dashboardActions.toggleSpecCollapsed(spec.specKey)
            }}
          >
            <Icon name={collapsed ? 'chevron-right' : 'chevron-down'} size={11} />
          </button>
        </div>
      </div>
    </div>
  )
}
