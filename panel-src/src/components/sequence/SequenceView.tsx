import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  SnapshotQueryResponse,
  SnapshotScopeRequest,
  SnapshotSequenceData,
  SnapshotSequenceEvent,
  SnapshotSequenceParticipant,
  SnapshotSequenceToolGroup
} from '../../../../plugin/src/protocol'
import { getPreviewData, rpc } from '../../bridge/orcaBridge'
import { dashboardActions, useDashboardStore } from '../../store/useDashboardStore'
import { fmtAbsTs, fmtDurLong } from '../../lib/format'
import { Icon } from '../icons/Icon'

const KIND_LABEL: Record<string, string> = {
  dispatch: '派发',
  ask: '提问',
  reply: '回复',
  delegate: '委派',
  return: '返回',
  tool: '工具',
  error: '错误',
  compaction: '压缩'
}

const STATUS_LABEL: Record<string, string> = {
  ok: '成功',
  error: '失败',
  in_progress: '进行中',
  missing: '缺失'
}

const PARTICIPANT_KIND_LABEL: Record<string, string> = {
  human: '人工',
  coordinator: '协调者',
  worker: 'Worker',
  subagent: '子 Agent',
  unknown: '未知'
}

const TOOL_CATEGORY_LABEL: Record<string, string> = {
  shell: 'Shell',
  test: '测试',
  file: '文件',
  web: 'Web',
  mcp: 'MCP',
  other: '其他'
}

function categoryLabel(cat: string): string {
  if (cat.startsWith('mcp:')) return `MCP · ${cat.slice(4)}`
  return TOOL_CATEGORY_LABEL[cat] || cat
}

function parseLocalTime(value: string): number | null {
  if (!value.trim()) return null
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? ms / 1000 : null
}

function eventTime(e: SnapshotSequenceEvent): number | null {
  return e.at ?? e.start ?? e.end
}

function sameId(a: string, b: string): boolean {
  return a === b
}

export default function SequenceView() {
  const state = useDashboardStore()
  const preview = useMemo(() => getPreviewData(), [])
  const [resp, setResp] = useState<SnapshotQueryResponse<SnapshotSequenceData> | null>(
    () => preview?.snapshot?.sequence ?? null
  )
  const [loading, setLoading] = useState(!preview?.snapshot?.sequence)
  const [error, setError] = useState<string | null>(null)
  const [participantFilter, setParticipantFilter] = useState<string>('all')
  const [sessionFilter, setSessionFilter] = useState<string>('all')
  const [startInput, setStartInput] = useState<string>('')
  const [endInput, setEndInput] = useState<string>('')
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})
  const [expandedCategories, setExpandedCategories] = useState<Record<string, boolean>>({})
  const reqSeqRef = useRef(0)

  const dash = state.dashboard
  const specKey = state.selectedSpecKey || dash?.specs?.[0]?.specKey || null
  const runId =
    state.timelineRunId || (state.mode === 'run' ? state.runId || dash?.selectedRunId || null : null)

  async function loadSequence(append = false) {
    const previous = append && resp?.page?.nextCursor ? resp : null
    const seq = ++reqSeqRef.current
    setError(null)
    if (preview?.snapshot?.sequence) {
      setResp(preview.snapshot.sequence)
      setLoading(false)
      return
    }
    const scope: SnapshotScopeRequest | null = runId
      ? {
          kind: 'run',
          runId,
          entityKind: state.entityKind,
          botName: state.entityKind === 'bot' ? state.botName : null,
          projectKey: state.entityKind === 'project' ? state.projectKey : null
        }
      : specKey
        ? {
            kind: 'requirement',
            specKey,
            entityKind: state.entityKind,
            botName: state.entityKind === 'bot' ? state.botName : null,
            projectKey: state.entityKind === 'project' ? state.projectKey : null
          }
        : null
    if (!scope) {
      setLoading(false)
      setResp(null)
      setError('当前视图未选中需求或 Run，无法固定通信时序范围')
      return
    }
    setLoading(true)
    try {
      const meta = previous?.meta ?? (await rpc('snapshot.create', scope)).meta
      const page = (await rpc('snapshot.query', {
        snapshotId: meta.snapshotId,
        revision: meta.versions.revision,
        kind: 'sequence',
        cursor: previous?.page.nextCursor
      })) as SnapshotQueryResponse<SnapshotSequenceData>
      if (seq !== reqSeqRef.current) return
      if (previous && page.data.access === 'verified') {
        if (page.page.offset !== previous.data.events.length || page.meta.versions.dataVersion !== meta.versions.dataVersion) {
          throw new Error('时序数据已变化，请刷新后重新读取。')
        }
        // 参与者、工具分组与并行区间已覆盖整个快照，只有事件按游标追加。
        page.data.events = previous.data.events.concat(page.data.events)
      }
      setResp(page)
    } catch (err) {
      if (seq !== reqSeqRef.current) return
      setResp(null)
      setError(err instanceof Error ? err.message : '加载通信时序失败')
    } finally {
      if (seq === reqSeqRef.current) setLoading(false)
    }
  }

  useEffect(() => {
    void loadSequence()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.entityKind, state.botName, state.projectKey, specKey, runId])

  const data = resp?.data ?? null
  const events = data?.events ?? []
  const participants = data?.participants ?? []
  const toolGroups = data?.toolGroups ?? []
  const parallelWindows = data?.parallelWindows ?? []
  const gaps = data?.gaps ?? []

  const participantById = useMemo(() => {
    const map = new Map<string, SnapshotSequenceParticipant>()
    for (const p of participants) map.set(p.participantId, p)
    return map
  }, [participants])

  const sessionOptions = useMemo(() => {
    const set = new Set<string>()
    for (const p of participants) if (p.sessionId) set.add(p.sessionId)
    for (const e of events) {
      if (e.sessionId) set.add(e.sessionId)
      for (const s of e.timelineAnchor.sessionIds) set.add(s)
    }
    return [...set].sort()
  }, [participants, events])

  const windowStart = parseLocalTime(startInput)
  const windowEnd = parseLocalTime(endInput)

  const visibleEvents = useMemo(() => {
    return events.filter((e) => {
      if (participantFilter !== 'all') {
        const ids = new Set([e.from.participantId, e.to.participantId, ...e.parallelWith])
        if (!ids.has(participantFilter)) return false
      }
      if (sessionFilter !== 'all') {
        const sessions = new Set(
          [e.sessionId, e.from.sessionId, e.to.sessionId, ...e.timelineAnchor.sessionIds].filter(Boolean)
        )
        if (!sessions.has(sessionFilter)) return false
      }
      const t = eventTime(e)
      if (windowStart !== null || windowEnd !== null) {
        if (t === null) return false
        if (windowStart !== null && t < windowStart) return false
        if (windowEnd !== null && t >= windowEnd) return false
      }
      return true
    })
  }, [events, participantFilter, sessionFilter, windowStart, windowEnd])

  const visibleIds = useMemo(() => new Set(visibleEvents.map((e) => e.eventId)), [visibleEvents])
  const eventById = useMemo(() => {
    const map = new Map<string, SnapshotSequenceEvent>()
    for (const e of visibleEvents) map.set(e.eventId, e)
    return map
  }, [visibleEvents])

  const visibleGroups = useMemo(() => {
    const out: SnapshotSequenceToolGroup[] = []
    for (const g of toolGroups) {
      const ids = g.eventIds.filter((id) => visibleIds.has(id))
      if (ids.length === 0) continue
      const first = eventById.get(ids[0])
      const last = eventById.get(ids[ids.length - 1])
      out.push({
        ...g,
        eventIds: ids,
        count: ids.length,
        start: first ? first.start ?? first.at : g.start,
        end: last ? last.end ?? last.at : g.end
      })
    }
    return out
  }, [toolGroups, visibleIds, eventById])

  const groupOfEvent = useMemo(() => {
    const map = new Map<string, SnapshotSequenceToolGroup>()
    for (const g of visibleGroups) for (const id of g.eventIds) map.set(id, g)
    return map
  }, [visibleGroups])

  const categoryStats = useMemo(() => {
    const map = new Map<string, { groups: number; calls: number }>()
    for (const g of visibleGroups) {
      const cur = map.get(g.toolCategory) ?? { groups: 0, calls: 0 }
      cur.groups += 1
      cur.calls += g.count
      map.set(g.toolCategory, cur)
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [visibleGroups])

  const specialEvents = useMemo(
    () =>
      visibleEvents.filter(
        (e) =>
          (e.kind === 'tool' || e.kind === 'error' || e.kind === 'compaction') && !groupOfEvent.has(e.eventId)
      ),
    [visibleEvents, groupOfEvent]
  )

  const sequenceRows = useMemo(() => {
    const rows: Array<
      | { kind: 'event'; t: number; event: SnapshotSequenceEvent }
      | { kind: 'group'; t: number; group: SnapshotSequenceToolGroup }
    > = []
    for (const e of visibleEvents) {
      if (groupOfEvent.has(e.eventId)) continue
      if (e.kind === 'tool' || e.kind === 'error' || e.kind === 'compaction') continue
      rows.push({ kind: 'event', t: eventTime(e) ?? Number.POSITIVE_INFINITY, event: e })
    }
    for (const g of visibleGroups) {
      rows.push({ kind: 'group', t: g.start ?? Number.POSITIVE_INFINITY, group: g })
    }
    rows.sort((a, b) => a.t - b.t)
    return rows
  }, [visibleEvents, visibleGroups, groupOfEvent])

  const visibleParallel = useMemo(() => {
    return parallelWindows.filter((w) => {
      if (participantFilter !== 'all' && !w.participantIds.includes(participantFilter)) return false
      if (sessionFilter !== 'all' && !w.timelineAnchor.sessionIds.includes(sessionFilter)) return false
      if (windowStart !== null && w.end <= windowStart) return false
      if (windowEnd !== null && w.start >= windowEnd) return false
      return true
    })
  }, [parallelWindows, participantFilter, sessionFilter, windowStart, windowEnd])

  function groupExpanded(group: SnapshotSequenceToolGroup): boolean {
    return expandedCategories[group.toolCategory] === true || expandedGroups[group.groupId] === true
  }

  function locateAnchor(anchor: SnapshotSequenceEvent['timelineAnchor']): void {
    void dashboardActions.focusTimelineWindow({
      start: anchor.start,
      end: anchor.end,
      participantIds: anchor.participantIds,
      dispatchIds: anchor.dispatchIds,
      sessionIds: anchor.sessionIds,
      runIds: anchor.runIds
    })
  }

  function locateWindow(): void {
    const basisEvents = visibleEvents.length > 0 ? visibleEvents : events
    let start = windowStart
    let end = windowEnd
    if (start === null || end === null) {
      const times = basisEvents
        .map(eventTime)
        .filter((t): t is number => t !== null && Number.isFinite(t))
      if (times.length > 0) {
        if (start === null) start = Math.min(...times)
        if (end === null) end = Math.max(...times)
      }
    }
    if (start !== null && end !== null && end <= start) end = start + 1
    const dispatchIds = [...new Set(basisEvents.flatMap((e) => e.timelineAnchor.dispatchIds))]
    const participantIds = [...new Set(basisEvents.flatMap((e) => e.timelineAnchor.participantIds))]
    const sessionIds = [...new Set(basisEvents.flatMap((e) => e.timelineAnchor.sessionIds))]
    const runIds = [...new Set(basisEvents.flatMap((e) => e.timelineAnchor.runIds))]
    void dashboardActions.focusTimelineWindow({ start, end, participantIds, dispatchIds, sessionIds, runIds })
  }

  function ParticipantChip({ p }: { p: SnapshotSequenceParticipant }) {
    return (
      <button
        className={`seq-pchip seq-pkind-${p.kind}${participantFilter === p.participantId ? ' active' : ''}`}
        data-seq-participant={p.participantId}
        type="button"
        title={`${PARTICIPANT_KIND_LABEL[p.kind] || p.kind} · ${p.basis}${p.sessionId ? ` · 会话 ${p.sessionId}` : ''}`}
        onClick={() =>
          setParticipantFilter((cur) => (cur === p.participantId ? 'all' : p.participantId))
        }
      >
        <span className={`seq-pkind-dot kind-${p.kind}`} />
        <span>{p.label}</span>
      </button>
    )
  }

  function locateButton(event: SnapshotSequenceEvent) {
    return (
      <button
        className="seq-locate icon-btn"
        data-seq-locate-event={event.eventId}
        type="button"
        title="在时间轴定位同一时段"
        onClick={() => locateAnchor(event.timelineAnchor)}
      >
        <Icon name="clock" size={11} />
        <span>时间轴</span>
      </button>
    )
  }

  function eventMeta(event: SnapshotSequenceEvent) {
    const fromLabel = event.from.label
    const same = sameId(event.from.participantId, event.to.participantId)
    return (
      <div className="seq-row-meta">
        <span className={`seq-kind seq-kind-${event.kind}`}>{KIND_LABEL[event.kind] || event.kind}</span>
        <span className={`seq-status seq-status-${event.status}`}>{STATUS_LABEL[event.status] || event.status}</span>
        <span className="seq-route" title={`依据：${event.basis}`}>
          {same ? `${fromLabel} · 自执行` : `${fromLabel} → ${event.to.label}`}
        </span>
        {!event.from.confirmed || !event.to.confirmed ? (
          <span className="seq-tag seq-tag-unknown" title="无法从编排记录、消息 ID 或明确的子 Agent 标识确认对端">
            对端未知
          </span>
        ) : null}
        {event.retry ? (
          <span
            className="seq-tag seq-tag-retry"
            title={`明确重试依据：${event.retryBasis || 'retry_of_dispatch_id'}${event.retryOf ? `（原派发 ${event.retryOf}）` : ''}`}
          >
            重试
          </span>
        ) : null}
        {event.replyDelaySec !== null ? (
          <span className="seq-tag seq-tag-gap" title="仅显示实测回复间隔，不据此推断 Agent 停工或将等待计为交付延误">
            回复间隔 {fmtDurLong(event.replyDelaySec)} · 非停工依据
          </span>
        ) : null}
        {event.toolName ? <span className="seq-tag seq-tag-tool">{event.toolName}</span> : null}
        {event.durationSec !== null && event.durationSec > 0 ? (
          <span className="seq-tag seq-tag-dur">{fmtDurLong(event.durationSec)}</span>
        ) : null}
      </div>
    )
  }

  return (
    <div id="sequence-pane" className="sequence-pane" data-seq-access={data?.access || 'none'}>
      <div className="seq-toolbar">
        <div className="seq-title">
          <span className="seq-title-main">协作时序图</span>
          <span className="seq-subtitle" title="一列一个参与者，一行一条交互，行距不代表耗时">
            按参与者核对派发、提问、回复、委派、返回与并行依据
          </span>
        </div>
        <div className="seq-toolbar-right">
          <span className="seq-counts">
            {visibleEvents.length}/{resp?.page?.total ?? events.length} 事件 · {visibleGroups.length} 组工具 · {visibleParallel.length} 并行区间
          </span>
          {resp?.page?.nextCursor && !preview?.snapshot?.sequence ? (
            <button type="button" className="seq-clear-btn" disabled={loading} onClick={() => void loadSequence(true)}>
              {loading ? '读取中…' : `加载更多（已读 ${events.length} 条）`}
            </button>
          ) : null}
          <button
            className="icon-btn"
            data-seq-refresh="1"
            type="button"
            disabled={loading}
            title="重新固定范围并读取通信时序"
            onClick={() => void loadSequence()}
          >
            <Icon name="refresh" size={12} />
          </button>
          <button
            className="icon-btn seq-locate-window"
            data-seq-locate-window="1"
            type="button"
            title="按当前参与者与时段在时间轴定位"
            onClick={locateWindow}
          >
            <Icon name="clock" size={12} />
            <span>定位时段到时间轴</span>
          </button>
        </div>
      </div>

      {data ? (
        <>
          <div className="seq-filters" aria-label="时序筛选">
            <div className="seq-filter-group">
              <span className="seq-filter-label">参与者</span>
              <button
                className={`seq-pchip${participantFilter === 'all' ? ' active' : ''}`}
                data-seq-participant="all"
                type="button"
                onClick={() => setParticipantFilter('all')}
              >
                全部
              </button>
              {participants.map((p) => (
                <ParticipantChip key={p.participantId} p={p} />
              ))}
            </div>
            <div className="seq-filter-group">
              <span className="seq-filter-label">聚焦会话</span>
              <select
                className="seq-select"
                data-seq-session-focus="1"
                aria-label="聚焦会话"
                value={sessionFilter}
                onChange={(e) => setSessionFilter(e.target.value)}
              >
                <option value="all">全部会话</option>
                {sessionOptions.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </div>
            <div className="seq-filter-group">
              <span className="seq-filter-label">时段</span>
              <input
                className="seq-time-input"
                data-seq-window-start="1"
                type="datetime-local"
                value={startInput}
                onChange={(e) => setStartInput(e.target.value)}
                aria-label="时段开始"
              />
              <span className="seq-time-sep">→</span>
              <input
                className="seq-time-input"
                data-seq-window-end="1"
                type="datetime-local"
                value={endInput}
                onChange={(e) => setEndInput(e.target.value)}
                aria-label="时段结束"
              />
              {(startInput || endInput || participantFilter !== 'all' || sessionFilter !== 'all') && (
                <button
                  className="seq-clear-btn"
                  data-seq-clear-filters="1"
                  type="button"
                  onClick={() => {
                    setParticipantFilter('all')
                    setSessionFilter('all')
                    setStartInput('')
                    setEndInput('')
                  }}
                >
                  清除筛选
                </button>
              )}
            </div>
            {categoryStats.length > 0 ? (
              <div className="seq-filter-group seq-tool-cats" data-seq-tool-categories="1">
                <span className="seq-filter-label">工具类别</span>
                <button
                  className="seq-clear-btn"
                  data-seq-tools-expand-all="1"
                  type="button"
                  onClick={() =>
                    setExpandedCategories(
                      Object.fromEntries(categoryStats.map(([cat]) => [cat, true]))
                    )
                  }
                >
                  按类别展开
                </button>
                <button
                  className="seq-clear-btn"
                  data-seq-tools-collapse-all="1"
                  type="button"
                  onClick={() => {
                    setExpandedCategories({})
                    setExpandedGroups({})
                  }}
                >
                  全部折叠
                </button>
                {categoryStats.map(([cat, stat]) => (
                  <button
                    key={cat}
                    className={`seq-ccat${expandedCategories[cat] ? ' active' : ''}`}
                    data-seq-tool-category={cat}
                    type="button"
                    title={`${categoryLabel(cat)}：展开/折叠连续成功记录`}
                    aria-pressed={expandedCategories[cat] === true}
                    onClick={() =>
                      setExpandedCategories((prev) => ({ ...prev, [cat]: !prev[cat] }))
                    }
                  >
                    {categoryLabel(cat)} · {stat.groups} 组/{stat.calls} 条{' '}
                    {expandedCategories[cat] ? '已展开' : '已折叠'}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          {gaps.length > 0 ? (
            <div className="seq-gaps" data-seq-gaps="1">
              {gaps.map((g, idx) => (
                <div key={`${g.code}-${idx}`} className="seq-gap-row" data-seq-gap={g.code}>
                  <Icon name="alert-triangle" size={11} />
                  <span>{g.message}</span>
                  <span className="seq-gap-code">{g.code}</span>
                </div>
              ))}
            </div>
          ) : null}

          {data.notes.length > 0 ? (
            <div className="seq-notes" data-seq-notes="1">
              {data.notes.map((n, idx) => (
                <span key={idx} className="seq-note">
                  <Icon name="help" size={11} /> {n}
                </span>
              ))}
            </div>
          ) : null}

          {data.access === 'unverified' ? (
            <div className="empty-state seq-unverified" data-seq-unverified="1">
              当前宿主无法核验调用方会话与授权范围，通信时序与工具明细保持不可见；已固定范围的摘要、任务与逐轮用量仍可用。
            </div>
          ) : (
            <>
              <div className="seq-scroll" data-seq-scroll="1">
              <div className="seq-diagram" data-seq-diagram="1">
                <div className="seq-columns" style={{ minWidth: `${Math.max(680, 170 + participants.length * 150)}px` }}>
                  <div className="seq-col seq-col-spacer" />
                  {participants.map((p) => (
                    <div
                      key={p.participantId}
                      className={`seq-col seq-col-head kind-${p.kind}${
                        participantFilter === p.participantId ? ' active' : ''
                      }${participantFilter !== 'all' && participantFilter !== p.participantId ? ' dim' : ''}`}
                      data-seq-col={p.participantId}
                      title={`${PARTICIPANT_KIND_LABEL[p.kind] || p.kind} · 依据 ${p.basis}${
                        p.sessionId ? ` · 会话 ${p.sessionId}` : ''
                      }`}
                    >
                      <span className={`seq-pkind-dot kind-${p.kind}`} />
                      <span className="seq-col-name">{p.label}</span>
                      <span className="seq-col-kind">{PARTICIPANT_KIND_LABEL[p.kind] || p.kind}</span>
                    </div>
                  ))}
                </div>

                {sequenceRows.length === 0 ? (
                  <div className="empty-state" style={{ padding: 28 }}>
                    当前筛选下无通信交互事件
                  </div>
                ) : (
                  <div className="seq-rows">
                    {sequenceRows.map((row) => {
                      if (row.kind === 'group') {
                        const g = row.group
                        const expanded = groupExpanded(g)
                        const groupEvents = g.eventIds.map((id) => eventById.get(id)).filter(Boolean) as SnapshotSequenceEvent[]
                        return (
                          <div key={`group-${g.groupId}`} className="seq-group-block">
                            <div
                              className={`seq-row seq-tool-group${expanded ? ' expanded' : ''}`}
                              data-seq-tool-group={g.groupId}
                              data-seq-tool-category={g.toolCategory}
                              data-seq-expanded={expanded ? '1' : '0'}
                            >
                              <button
                                className="seq-collapse-btn"
                                type="button"
                                aria-expanded={expanded}
                                title={expanded ? '折叠连续成功工具记录' : '展开连续成功工具记录'}
                                onClick={() =>
                                  setExpandedGroups((prev) => ({ ...prev, [g.groupId]: !prev[g.groupId] }))
                                }
                              >
                                <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={11} />
                              </button>
                              <span className="seq-row-time">{fmtAbsTs(g.start)}</span>
                              <div className="seq-row-body">
                                <div className="seq-row-meta">
                                  <span className="seq-kind seq-kind-tool">工具 · 连续成功</span>
                                  <span className="seq-route">
                                    {participantById.get(g.participantId)?.label || g.participantId}
                                  </span>
                                  <span className="seq-tag seq-tag-tool">{categoryLabel(g.toolCategory)}</span>
                                  <span className="seq-tag seq-tag-dur">
                                    {expanded ? '已展开' : '默认隐藏明细'} · {g.count} 条
                                  </span>
                                </div>
                                {g.end !== null && g.start !== null && g.end > g.start ? (
                                  <div className="seq-group-span">
                                    {fmtAbsTs(g.start)} → {fmtAbsTs(g.end)}
                                  </div>
                                ) : null}
                              </div>
                              <button
                                className="seq-locate icon-btn"
                                type="button"
                                data-seq-locate-group={g.groupId}
                                title="在时间轴定位这组工具时段"
                                onClick={() =>
                                  locateAnchor({
                                    start: g.start,
                                    end: g.end,
                                    participantIds: [g.participantId],
                                    sessionIds: [],
                                    dispatchIds: [],
                                    runIds: []
                                  })
                                }
                              >
                                <Icon name="clock" size={11} />
                                <span>时间轴</span>
                              </button>
                            </div>
                            {expanded
                              ? groupEvents.map((e) => (
                                  <div key={e.eventId} className="seq-row seq-row-tool-detail" data-seq-event={e.eventId} data-seq-kind="tool" data-seq-status={e.status}>
                                    <span className="seq-row-indent" />
                                    <span className="seq-row-time">{fmtAbsTs(e.at ?? e.start)}</span>
                                    <div className="seq-row-body">
                                      {eventMeta(e)}
                                      <div className="seq-basis">依据：{e.basis}</div>
                                    </div>
                                    {locateButton(e)}
                                  </div>
                                ))
                              : null}
                          </div>
                        )
                      }
                      const e = row.event
                      return (
                        <div
                          key={e.eventId}
                          className={`seq-row seq-kind-row-${e.kind}`}
                          data-seq-event={e.eventId}
                          data-seq-kind={e.kind}
                          data-seq-status={e.status}
                        >
                          <span className="seq-row-time">{fmtAbsTs(e.at ?? e.start)}</span>
                          <div className="seq-row-body">
                            {eventMeta(e)}
                            <div className="seq-basis" title={e.basis}>
                              依据：{e.basis}
                              {e.dispatchId ? ` · 派发 ${e.dispatchId}` : ''}
                              {e.messageId ? ` · 消息 ${e.messageId}` : ''}
                            </div>
                          </div>
                          {locateButton(e)}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              {specialEvents.length > 0 ? (
                <div className="seq-special" data-seq-special="1">
                  <div className="seq-section-title">
                    <Icon name="alert-triangle" size={12} />
                    <span>失败与进行中（单列，不折叠）</span>
                    <span className="seq-counts">{specialEvents.length}</span>
                  </div>
                  {specialEvents.map((e) => (
                    <div
                      key={e.eventId}
                      className={`seq-row seq-row-special seq-status-${e.status}`}
                      data-seq-event={e.eventId}
                      data-seq-kind={e.kind}
                      data-seq-status={e.status}
                      data-seq-standalone="1"
                    >
                      <span className="seq-row-time">{fmtAbsTs(e.at ?? e.start ?? e.end)}</span>
                      <div className="seq-row-body">
                        {eventMeta(e)}
                        <div className="seq-basis">依据：{e.basis}</div>
                      </div>
                      {locateButton(e)}
                    </div>
                  ))}
                </div>
              ) : null}

              {visibleParallel.length > 0 ? (
                <div className="seq-parallel" data-seq-parallel="1">
                  <div className="seq-section-title">
                    <Icon name="layers" size={12} />
                    <span>并行区间与依据</span>
                    <span className="seq-counts">{visibleParallel.length}</span>
                  </div>
                  {visibleParallel.map((w) => (
                    <div key={w.parallelId} className="seq-row seq-parallel-row" data-seq-parallel-window={w.parallelId} data-seq-parallel-basis={w.basis}>
                      <span className="seq-row-time">{fmtAbsTs(w.start)}</span>
                      <div className="seq-row-body">
                        <div className="seq-row-meta">
                          <span className="seq-kind seq-kind-parallel">并行</span>
                          <span className="seq-route">
                            {w.participantIds
                              .map((id) => participantById.get(id)?.label || id)
                              .join(' ∥ ')}
                          </span>
                          <span className="seq-tag seq-tag-dur">{fmtDurLong(w.durationSec)}</span>
                          <span className="seq-tag seq-tag-tool">{w.basis}</span>
                        </div>
                        <div className="seq-basis">{w.detail}</div>
                      </div>
                      <button
                        className="seq-locate icon-btn"
                        type="button"
                        data-seq-locate-parallel={w.parallelId}
                        title="在时间轴定位并行时段"
                        onClick={() => locateAnchor(w.timelineAnchor)}
                      >
                        <Icon name="clock" size={11} />
                        <span>时间轴</span>
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
              </div>
            </>
          )}
        </>
      ) : null}

      {loading && !data ? (
        <div className="empty-state" style={{ padding: 28 }}>
          正在固定范围并读取通信时序…
        </div>
      ) : null}
      {error ? (
        <div className="empty-state seq-error" data-seq-error="1" style={{ padding: 28 }}>
          {error}
        </div>
      ) : null}
    </div>
  )
}
