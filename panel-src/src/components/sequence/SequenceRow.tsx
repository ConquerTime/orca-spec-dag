import { useState } from 'react'
import type {
  SnapshotSequenceAnchor,
  SnapshotSequenceEvent,
  SnapshotSequenceParallelWindow,
  SnapshotSequenceParticipant,
  SnapshotSequenceToolGroup
} from '../../../../plugin/src/protocol'
import { fmtAbsTs, fmtDurLong } from '../../lib/format'
import { Icon } from '../icons/Icon'

export type SequenceRowData =
  | { kind: 'event'; event: SnapshotSequenceEvent }
  | { kind: 'group'; group: SnapshotSequenceToolGroup }
  | { kind: 'parallel'; window: SnapshotSequenceParallelWindow }

const kinds = {
  dispatch: '派发', ask: '提问', reply: '回复', delegate: '委派', return: '返回',
  tool: '工具', error: '错误', compaction: '压缩', parallel: '并行'
}
const statuses = { ok: '成功', error: '失败', in_progress: '进行中', missing: '缺失' }
const basisLabels: Record<string, string> = {
  dispatch_context: '派发记录', dispatch_context_creator_unknown: '派发记录缺少创建者',
  user_message_record: '提问记录', assistant_message_record: '回复记录', message_explicit_peer: '消息指定对端',
  subagent_parent_session: '子 Agent 与父会话的关联', coordinator_session_human_input: '协调会话的人工输入',
  reply_to_message_id: '回复关联到原消息', reply_link_unresolved: '无法匹配原消息',
  delegate_tool_call: '委派调用', delegate_call_id: '委派调用 ID', delegate_return: '委派结果返回',
  delegate_return_error: '委派返回错误', call_id_roundtrip: '调用与返回 ID 匹配',
  tool_result_error: '工具返回错误', return_without_call: '仅有返回记录', call_without_return: '尚无返回记录',
  raw_error_record: '错误记录', raw_compaction_record: '上下文压缩记录'
}
const categories: Record<string, string> = {
  shell: 'Shell', test: '测试', file: '文件', web: 'Web', mcp: 'MCP', other: '其他'
}

export function categoryLabel(cat: string) {
  return cat.startsWith('mcp:') ? 'MCP · ' + cat.slice(4) : categories[cat] || cat
}

function formatTime(t: number | null) {
  if (t === null) return '时间未知'
  return fmtAbsTs(t) + ':' + String(new Date(t * 1000).getSeconds()).padStart(2, '0')
}

function duration(seconds: number | null | undefined) {
  if (seconds == null) return '—'
  if (seconds > 0 && seconds < 1) return Math.round(seconds * 1000) + ' ms'
  if (seconds < 60) return seconds + 's'
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ' + Math.floor(seconds % 60) + 's'
  return fmtDurLong(seconds)
}

type Props = {
  row: SequenceRowData
  lanes: Map<string, number>
  participants: SnapshotSequenceParticipant[]
  expanded: boolean
  toggle: (group: SnapshotSequenceToolGroup) => void
  locate: (anchor: SnapshotSequenceAnchor) => void
}

export default function SequenceRow({ row, lanes, participants, expanded, toggle, locate }: Props) {
  const [details, setDetails] = useState(false)
  const e = row.kind === 'event' ? row.event : null
  const group = row.kind === 'group' ? row.group : null
  const parallel = row.kind === 'parallel' ? row.window : null
  const kind = e?.kind ?? (group ? 'tool' : 'parallel')
  const from = e?.from.participantId ?? group?.participantId ?? parallel?.participantIds[0]
  const to = e?.to.participantId ?? parallel?.participantIds[1] ?? from
  const a = lanes.get(from ?? '')
  const b = lanes.get(to ?? '')
  const src = a === undefined ? null : participants[a]
  const dst = b === undefined ? null : participants[b]
  const fromLabel = e?.from.label ?? src?.label ?? '未知'
  const toLabel = e?.to.label ?? dst?.label ?? '未知'
  const unknown = a === undefined || b === undefined || (e && (!e.from.confirmed || !e.to.confirmed))
  const route = from === to ? fromLabel : fromLabel + (parallel ? ' ∥ ' : ' → ') + toLabel
  const at = e?.at ?? e?.start ?? e?.end ?? group?.start ?? parallel?.start ?? null
  const time = formatTime(at)
  const status = e?.status ?? 'ok'
  const gap = e?.replyDelaySec
  const elapsed = group && group.end !== null && group.start !== null
    ? group.end - group.start : e?.durationSec ?? parallel?.durationSec
  const label = group ? categoryLabel(group.toolCategory) + ' × ' + group.count
    : e?.toolName && kind === 'tool' ? e.toolName : kinds[kind]
  const name = (e?.retry ? '重试 · ' : '') + label
  const anchor = e?.timelineAnchor ?? parallel?.timelineAnchor
  const pos = (index: number) => (index + 0.5) * 100 / participants.length
  const left = a === undefined || b === undefined ? 50 : pos(Math.min(a, b))
  const right = a === undefined || b === undefined ? 50 : pos(Math.max(a, b))
  const linked = left !== right
  const open = group ? expanded : details

  return (
    <div className={`seq-item is-${kind} status-${status}${open ? ' is-open' : ''}`}
      data-seq-event={e?.eventId} data-seq-kind={kind} data-seq-status={status}
      data-seq-standalone={e?.standalone ? '1' : undefined}
      data-seq-tool-group={group?.groupId} data-seq-tool-category={group?.toolCategory}
      data-seq-expanded={group ? (expanded ? '1' : '0') : undefined}
      data-seq-parallel-window={parallel?.parallelId} data-seq-parallel-basis={parallel?.basis}>
      <div className="seq-grid seq-row">
        <button type="button" className="seq-open" aria-expanded={open}
          title={route + ' · ' + name + (group ? ' · 展开或折叠成功调用' : ' · 查看依据')}
          aria-label={[time, name, route, parallel ? '' : statuses[status], unknown ? '对端未知' : ''].join(' ')}
          onClick={() => group ? toggle(group) : setDetails(!details)}>
          <span className="seq-time">
            <Icon name={open ? 'chevron-down' : 'chevron-right'} size={13} />
            {at === null ? time : <span>{time.slice(6)}<small>{time.slice(0, 5)}</small></span>}
          </span>
          <span className="seq-track">
            {linked && (
              <span className={`seq-link${a !== undefined && b !== undefined && a > b ? ' backwards' : ''}${unknown ? ' uncertain' : ''}`}
                style={{ left: left + '%', width: right - left + '%' }} />
            )}
            <span className="seq-mark" style={{ left: (left + right) / 2 + '%',
              maxWidth: (linked ? right - left : 100 / Math.max(1, participants.length)) + '%' }}>
              <span className="seq-label">{group && <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={12} />}
                <span>{name}</span>
              </span>
            </span>
            <span className="seq-route">{route}</span>
          </span>
          <span className="seq-measure">
            {status !== 'ok' ? <strong>{statuses[status]}</strong> : unknown ? <strong>对端未知</strong>
              : group ? <span>成功 {group.count} 次</span> : null}
            {gap != null ? <span title="只表示实测回复间隔">间隔 {duration(gap)}</span>
              : elapsed != null ? <span>{group ? '跨度 ' : ''}{duration(elapsed)}</span>
                : status === 'ok' && !unknown ? '—' : null}
          </span>
        </button>
        <button className="seq-locate" type="button" data-seq-locate-event={e?.eventId}
          data-seq-locate-group={group?.groupId} data-seq-locate-parallel={parallel?.parallelId}
          aria-label={'在时间轴定位 ' + name + ' ' + time} title="在时间轴定位同一时段"
          onClick={() => {
            if (anchor) locate(anchor)
            else if (group) locate({
              start: group.start, end: group.end, participantIds: [group.participantId],
              sessionIds: src?.sessionId ? [src.sessionId] : [],
              dispatchIds: src?.dispatchId ? [src.dispatchId] : [],
              runIds: src?.runId ? [src.runId] : []
            })
          }}>
          <Icon name="clock" size={14} /><span>时间轴</span>
        </button>
      </div>
      {details && (
        <div className="seq-evidence">
          <b>{route}</b>
          {parallel ? (
            <>
              <span>交叠时段 {formatTime(parallel.start)} 至 {formatTime(parallel.end)}</span>
              <span>原始记录（UTC） {parallel.detail}</span>
            </>
          ) : <span>{name} · {statuses[status]}</span>}
          {e && <>
            {e.start !== null && <span>开始 {formatTime(e.start)}</span>}
            {e.end !== null && <span>结束 {formatTime(e.end)}</span>}
            {e.retry && <span>重试依据 {e.retryBasis} · 原派发 {e.retryOf}</span>}
            {e.toolName && <span>工具 {e.toolName}</span>}
            {e.dispatchId && <span>派发 {e.dispatchId}</span>}
            {e.messageId && <span>消息 {e.messageId}</span>}
            {e.callId && <span>调用 {e.callId}</span>}
            {e.sessionId && <span>会话 {e.sessionId}</span>}
            <span title={e.basis}>来源 {e.source} · 依据 {basisLabels[e.basis] || e.basis}</span>
          </>}
        </div>
      )}
    </div>
  )
}
