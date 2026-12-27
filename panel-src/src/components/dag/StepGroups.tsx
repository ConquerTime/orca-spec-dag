import { useEffect, useRef, useState } from 'react'
import type { StepNode } from '../../../../plugin/src/protocol'
import type { groupSteps, StepGroup } from '../../lib/stepGroups'
import { categoryTip, fmtDurLong, fmtTok, statusTip } from '../../lib/format'
import { dashboardActions } from '../../store/useDashboardStore'
import { Icon, statusIcon } from '../icons/Icon'
import { SEMANTIC_EDGE_COLORS } from './edges/SemanticEdge'
import './stepGroups.css'

type Props = {
  index: ReturnType<typeof groupSteps>
  selected: string | null
  onFocus: (id: string) => void
}

const rowHeight = 54
const status = { completed: '完成', failed: '失败', blocked: '阻塞', in_progress: '进行中', pending: '等待', ready: '就绪' }

// Keep branches in a bounded gutter. The row also names its immediate predecessors.
function Connectors({ group, order }: { group: StepGroup; order: Map<string, number> }) {
  return (
    <svg className="sg-lines" width="40" height={rowHeight * group.nodes.length} aria-hidden="true">
      {group.edges.map((edge, i) => {
        const from = order.get(edge.from)!
        const to = order.get(edge.to)!
        const y = (from - 0.5) * rowHeight
        const end = (to - 0.5) * rowHeight
        const x = 26 - Math.min(21, 5 * Math.abs(to - from))
        const dy = end > y ? 5 : -5
        return (
          <path key={i} d={`M34 ${y} H${x + 5} q-5 0 -5 ${dy} V${end - dy} q0 ${dy} 5 ${dy} H34`}
            fill="none" stroke={SEMANTIC_EDGE_COLORS[edge.kind]} strokeWidth="1.5"
            strokeDasharray={edge.isCycle || edge.kind === 'rework' ? '3 2' : undefined} />
        )
      })}
    </svg>
  )
}

export default function StepGroups({ index, selected, onFocus }: Props) {
  const [filter, setFilter] = useState<'all' | 'linked' | 'single'>('all')
  const [query, setQuery] = useState('')
  const scroll = useRef<HTMLDivElement>(null)
  const text = query.trim().toLowerCase()
  const matches = (n: StepNode) => n.title.toLowerCase().includes(text) || n.id.toLowerCase().includes(text)
  const { groups, single, membership, external } = index
  const singles = filter === 'linked' ? [] : single.filter(matches)
  const linked = filter === 'single' ? [] : groups.filter(group => group.nodes.some(matches))
  useEffect(() => { scroll.current?.scrollTo(0, 0) }, [filter, text])

  function row(n: StepNode, order?: Map<string, number>) {
    const upstream = n.deps.flatMap(id => order?.get(id) ?? [])
    const outside = external.get(n.id)
    const role = n.category === 'unclassified' ? '分类待定' : categoryTip(n.category).split(' · ')[0]
    const meta = [status[n.status], role, upstream.length ? '前置 ' + upstream.join('、') : '',
      outside?.length ? `外部关联 ${outside.length}` : '', n.flags.cycleWarning ? '含环路' : ''].filter(Boolean).join(' · ')
    return (
      <button type="button" style={{ height: rowHeight }} key={n.id} data-step-id={n.id} data-run-id={n.runId}
        aria-pressed={selected === n.id} className={`sg-step st-${n.status}${text && matches(n) ? ' match' : ''}`}
        title={[n.title, meta, ...(outside ?? [])].join('\n')}
        onClick={() => void dashboardActions.selectStep(n.runId, n.id)}>
        {order && <span className="sg-number">{order.get(n.id)}</span>}
        <span className={`st-ico-${n.status}`} title={statusTip(n.status)}><Icon name={statusIcon(n.status)} size={14} /></span>
        <span className="sg-copy"><strong>{n.title}</strong><small>{meta}</small></span>
        <span className="sg-cost">
          <b>{fmtDurLong(n.durationSec)}</b>
          <small>{n.tokens.total || n.tokens.turns ? fmtTok(n.tokens.total) + ' Token' : '用量未知'}</small>
        </span>
      </button>
    )
  }

  return (
    <div className="sg-body">
      <div className="sg-tools">
        <div role="group" aria-label="按步骤关系筛选">
          {([['all', '全部', single.length + membership.size], ['linked', '有依赖', membership.size],
            ['single', '独立', single.length]] as const).map(([key, label, count]) => (
            <button key={key} type="button" aria-pressed={filter === key} disabled={!count}
              onClick={() => setFilter(key)}>{label} <b>{count}</b></button>
          ))}
        </div>
        <label><Icon name="search" size={13} /><input type="search" placeholder="搜索步骤" aria-label="搜索步骤"
          value={query} onChange={e => setQuery(e.target.value)} /></label>
      </div>
      <div className="sg-scroll" ref={scroll}>
        {text && !!linked.length && <div className="sg-hint">已保留命中步骤所在组的上下游</div>}
        {linked.map(group => {
          const order = new Map(group.nodes.map((n, i) => [n.id, i + 1]))
          const id = group.nodes[0].id
          return (
            <section className="sg-group" key={id}>
              <div className="sg-heading">
                <Icon name="git-branch" size={14} />
                <strong>依赖组 {groups.indexOf(group) + 1}</strong>
                <span>{group.nodes.length} 步 · {group.edges.length} 条依赖</span>
                <button type="button" onClick={() => onFocus(id)}>查看子图 <Icon name="chevron-right" size={12} /></button>
              </div>
              <div className="sg-chain">
                <Connectors group={group} order={order} />
                {group.nodes.map(n => row(n, order))}
              </div>
            </section>
          )
        })}
        {!!singles.length && (
          <section>
            <div className="sg-heading"><strong>独立步骤</strong><span>{singles.length} 步 · 与本图其他步骤无依赖</span></div>
            <div className="sg-singles">{singles.map(n => row(n))}</div>
          </section>
        )}
        {!linked.length && !singles.length && <div className="empty-state">没有匹配的步骤</div>}
      </div>
    </div>
  )
}
