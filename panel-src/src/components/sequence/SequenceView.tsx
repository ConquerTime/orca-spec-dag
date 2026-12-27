import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type {
  SnapshotMeta,
  SnapshotQueryResponse,
  SnapshotScopeRequest,
  SnapshotSequenceData,
  SnapshotSequenceEvent,
  SnapshotSequenceToolGroup
} from '../../../../plugin/src/protocol'
import { getPreviewData, rpc } from '../../bridge/orcaBridge'
import { dashboardActions, useDashboardStore } from '../../store/useDashboardStore'
import SequenceRow, { categoryLabel, type SequenceRowData } from './SequenceRow'
import { Icon } from '../icons/Icon'

const PARTICIPANT_KIND_LABEL: Record<string, string> = {
  human: '人工',
  coordinator: '协调者',
  worker: 'Worker',
  subagent: '子 Agent',
  unknown: '未知'
}

function parseLocalTime(value: string): number | null {
  if (!value.trim()) return null
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? ms / 1000 : null
}

function eventTime(e: SnapshotSequenceEvent): number | null {
  return e.at ?? e.start ?? e.end
}

const RENDER_STEP = 120
type View = 'events' | 'special' | 'parallel'

function special(event: SnapshotSequenceEvent) {
  return event.status !== 'ok' || event.kind === 'error' || event.kind === 'compaction'
}

export default function SequenceView({ fixed, initialScope }: { fixed?: SnapshotMeta; initialScope?: string } = {}) {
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
  const [view, setView] = useState<View>('events')
  const [layout, setLayout] = useState<'lanes' | 'list' | null>(null)
  const [compact, setCompact] = useState(() => window.innerWidth <= 760)
  const [optionsOpen, setOptionsOpen] = useState(false)
  const [notesOpen, setNotesOpen] = useState(false)
  const [limit, setLimit] = useState(RENDER_STEP)
  const scroller = useRef<HTMLDivElement>(null)

  function clearFilters() {
    setParticipantFilter('all')
    setSessionFilter('all')
    setStartInput('')
    setEndInput('')
  }

  const dash = state.dashboard
  const [override, setOverride] = useState(initialScope)
  const runId =
    fixed?.scope.runId ?? (override ? (override.startsWith('run:') ? override.slice(4) : null) : state.timelineRunId)
  const specKey = runId
    ? null
    : override?.startsWith('spec:')
      ? override.slice(5)
      : state.selectedSpecKey || dash?.specs?.[0]?.specKey || null
  const matchesEntity =
    !!fixed ||
    (!!dash &&
      (state.entityKind === 'project'
        ? dash.projectKey === state.projectKey
        : !state.botName || dash.botName === state.botName))
  const scopeName = runId
    ? dash?.availableRuns?.find((r) => r.id === runId)?.objective || runId
    : dash?.specs.find((s) => s.specKey === specKey)?.shortLabel || specKey

  async function loadSequence(append = false) {
    const previous = append && resp?.page?.nextCursor ? resp : null
    const seq = ++reqSeqRef.current
    setError(null)
    if (!matchesEntity) return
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
      const meta = previous?.meta ?? fixed ?? (await rpc('snapshot.create', scope)).meta
      if (seq !== reqSeqRef.current) return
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
        if (page.data.activity) page.data.toolGroups = previous.data.toolGroups.concat(page.data.toolGroups)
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
    const mq = window.matchMedia('(max-width: 760px)')
    const resize = () => setCompact(mq.matches)
    mq.addEventListener('change', resize)
    return () => mq.removeEventListener('change', resize)
  }, [])

  useEffect(() => {
    clearFilters()
    setExpandedGroups({})
    setExpandedCategories({})
    setView('events')
    setNotesOpen(false)
    setResp(null)
    setError(null)
    setLoading(true)
    void loadSequence()
    return () => {
      reqSeqRef.current++
    }
  }, [state.entityKind, state.botName, state.projectKey, matchesEntity, specKey, runId, fixed])

  useEffect(() => {
    setLimit(RENDER_STEP)
    scroller.current?.scrollTo(0, 0)
  }, [view, participantFilter, sessionFilter, startInput, endInput, specKey, runId, layout])

  const data = resp?.data ?? null
  const events = data?.events ?? []
  const participants = data?.participants ?? []
  const toolGroups = data?.toolGroups ?? []
  const parallelWindows = data?.parallelWindows ?? []
  const gaps = data?.gaps ?? []
  const filtered = Boolean(startInput || endInput || participantFilter !== 'all' || sessionFilter !== 'all')
  const hasMore = Boolean(resp?.page?.nextCursor && !preview?.snapshot?.sequence && view !== 'parallel')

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
        if (
          e.from.participantId !== participantFilter &&
          e.to.participantId !== participantFilter &&
          !e.parallelWith.includes(participantFilter)
        ) return false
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

  const eventById = useMemo(() => {
    const map = new Map<string, SnapshotSequenceEvent>()
    for (const e of visibleEvents) map.set(e.eventId, e)
    return map
  }, [visibleEvents])

  const visibleGroups = useMemo(() => {
    const out: SnapshotSequenceToolGroup[] = []
    for (const g of toolGroups) {
      const ids = g.eventIds.filter((id) => eventById.has(id))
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
  }, [toolGroups, eventById])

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

  const specialEvents = useMemo(() => visibleEvents.filter(special), [visibleEvents])

  const visibleParallel = useMemo(() => {
    return parallelWindows.filter((w) => {
      if (participantFilter !== 'all' && !w.participantIds.includes(participantFilter)) return false
      if (sessionFilter !== 'all' && !w.timelineAnchor.sessionIds.includes(sessionFilter)) return false
      if (windowStart !== null && w.end <= windowStart) return false
      if (windowEnd !== null && w.start >= windowEnd) return false
      return true
    })
  }, [parallelWindows, participantFilter, sessionFilter, windowStart, windowEnd])

  function groupExpanded(g: SnapshotSequenceToolGroup) {
    return expandedGroups[g.groupId] ?? expandedCategories[g.toolCategory] ?? false
  }

  function setCategory(category: string, expanded: boolean) {
    setExpandedCategories(prev => ({ ...prev, [category]: expanded }))
    setExpandedGroups(prev => {
      const next = { ...prev }
      for (const g of toolGroups) if (g.toolCategory === category) delete next[g.groupId]
      return next
    })
  }

  // 按原始时间顺序展示展开的调用，其他参与者的交互仍保留在相应时刻。
  const rows = useMemo(() => {
    const result: SequenceRowData[] = []
    if (view === 'parallel') {
      for (const window of visibleParallel) result.push({ kind: 'parallel', window })
    } else {
      for (const event of view === 'special' ? specialEvents : visibleEvents) {
        const group = groupOfEvent.get(event.eventId)
        if (group && view === 'events') {
          if (event.eventId === group.eventIds[0]) result.push({ kind: 'group', group })
          if (!groupExpanded(group)) continue
        }
        result.push({ kind: 'event', event })
      }
    }
    return result
  }, [view, visibleParallel, visibleEvents, specialEvents, groupOfEvent, expandedCategories, expandedGroups])

  // 聚焦后只保留实际出现的端点，避免在大量空泳道间横向查找。
  const columns = useMemo(() => {
    if (!filtered) return participants
    const active = new Set<string>([participantFilter])
    if (view === 'parallel') {
      for (const w of visibleParallel) for (const id of w.participantIds) active.add(id)
    } else {
      for (const e of view === 'special' ? specialEvents : visibleEvents) {
        active.add(e.from.participantId)
        active.add(e.to.participantId)
      }
    }
    return participants.filter(p => active.has(p.participantId))
  }, [participants, filtered, view, participantFilter, visibleEvents, specialEvents, visibleParallel])
  const lanes = useMemo(() => new Map(columns.map((p, index) => [p.participantId, index])), [columns])
  const mode = layout ?? (compact || columns.length > 6 ? 'list' : 'lanes')

  const invalidRange = windowStart !== null && windowEnd !== null && windowEnd <= windowStart
  const tabs: [View, string, number][] = [
    ['events', '全部事件', visibleEvents.length],
    ['special', '异常与压缩', specialEvents.length],
    ['parallel', '并行区间', visibleParallel.length]
  ]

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
    const anchors = view === 'parallel' ? visibleParallel.map(w => w.timelineAnchor)
      : (view === 'special' ? specialEvents : visibleEvents).map(e => e.timelineAnchor)
    if (!anchors.length || invalidRange) return
    let start: number | null = null
    let end: number | null = null
    for (const a of anchors) {
      const lo = a.start ?? a.end
      const hi = a.end ?? a.start
      if (lo !== null && (start === null || lo < start)) start = lo
      if (hi !== null && (end === null || hi > end)) end = hi
    }
    start = windowStart ?? start
    end = windowEnd ?? end
    if (start !== null && end !== null && end <= start) end = start + 1
    const ids = (field: 'participantIds' | 'dispatchIds' | 'sessionIds' | 'runIds') =>
      [...new Set(anchors.flatMap(a => a[field]))]
    locateAnchor({ start, end, participantIds: ids('participantIds'), dispatchIds: ids('dispatchIds'),
      sessionIds: ids('sessionIds'), runIds: ids('runIds') })
  }

  return (
    <div id="sequence-pane" className="sequence-pane" data-seq-access={data?.access || 'none'}>
      <header className="seq-toolbar">
        <div className="seq-title">
          <h1>协作时序</h1>
          {fixed ? (
            <span className="seq-muted">{fixed.scope.label} · 已限定链路</span>
          ) : (
            <select
              className="seq-select seq-scope"
              aria-label="时序范围"
              title={scopeName ?? '选择需求或 Run'}
              value={runId ? 'run:' + runId : specKey ? 'spec:' + specKey : ''}
              onChange={({ target: { value } }) => {
                setOverride(value)
                return value.startsWith('run:')
                  ? dashboardActions.setSequenceScope(null, value.slice(4))
                  : dashboardActions.setSequenceScope(value.slice(5), null)
              }}
            >
              {!specKey && !runId && (
                <option value="" disabled>
                  选择需求或 Run
                </option>
              )}
              {specKey && !dash?.specs.some((s) => s.specKey === specKey) && (
                <option value={'spec:' + specKey}>{specKey}</option>
              )}
              {runId && !dash?.availableRuns?.some((r) => r.id === runId) && (
                <option value={'run:' + runId}>{runId}</option>
              )}
              <optgroup label="需求">
                {dash?.specs.map((s) => (
                  <option value={'spec:' + s.specKey} key={s.specKey}>
                    {s.shortLabel}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Run">
                {dash?.availableRuns?.map((r) => (
                  <option value={'run:' + r.id} key={r.id}>
                    {r.id.slice(0, 12)} · {r.objective}
                  </option>
                ))}
              </optgroup>
            </select>
          )}
        </div>
        <div className="seq-actions">
          {data?.access === 'verified' && (
            <span className="seq-muted">
              {participants.length} 位参与者 · {events.length} / {resp?.page?.total ?? events.length} 条已读
            </span>
          )}
          <button
            className="icon-btn"
            data-seq-refresh="1"
            type="button"
            disabled={loading || !matchesEntity}
            title="读取当前范围的时序"
            onClick={() => void loadSequence()}
          >
            <Icon name="refresh" size={13} /> {loading ? '读取中…' : '刷新'}
          </button>
          <button className="seq-primary" data-seq-locate-window="1" type="button"
            title="在时间轴查看当前筛选范围" disabled={loading || invalidRange || !rows.length || data?.access !== 'verified'} onClick={locateWindow}>
            <Icon name="clock" size={14} /> 定位到时间轴
          </button>
        </div>
      </header>

      {data?.activity && (
        <div className="seq-notice">
          活动证据覆盖 {data.activity.covered}/{data.activity.total} 次派发 · 工具与模型活动重叠{' '}
          {data.activity.overlap === null ? '未知' : Math.round(data.activity.overlap) + ' 秒'} ·
          仅统计有起止的区间，模型活动含估算
        </div>
      )}
      {error && (
        <div className="seq-notice warning" role="alert" data-seq-error="1">
          {error}{' '}
          <button type="button" className="seq-clear" onClick={() => void loadSequence()}>
            重新读取
          </button>
        </div>
      )}
      {!matchesEntity && state.bootError && (
        <div className="seq-notice warning" role="alert">
          {state.bootError}
        </div>
      )}
      {loading && !data && (matchesEntity || !state.bootError) && (
        <div className="seq-empty" role="status">
          <span className="spinner small" />
          正在读取协作记录…
        </div>
      )}
      {data?.access === 'unverified' && (
        <div className="seq-empty" data-seq-unverified="1">
          <Icon name="lock" size={22} />
          <b>无法核验当前面板的访问范围</b>
          <span>请刷新并重新创建快照。摘要、任务和逐轮用量仍可查看。</span>
          {gaps.map((g, i) => <span key={i} data-seq-gap={g.code}>{g.message}</span>)}
        </div>
      )}
      {data?.access === 'verified' && <>
        <div className="seq-controls">
          <div className="seq-tabs" role="group" aria-label="事件视图">
            {tabs.map(([key, label, count]) => (
              <button key={key} type="button" title={key === 'special' ? '失败、进行中、缺失与压缩事件' : label} data-seq-view={key} aria-pressed={view === key}
                onClick={() => setView(key)}>{label}<span>{count}</span></button>
            ))}
          </div>
          <div className="seg-switch seq-layout" role="group" aria-label="显示方式">
            {(['lanes', 'list'] as const).map(key =>
              <button type="button" className={'seg-btn' + (mode === key ? ' active' : '')} key={key}
                aria-pressed={mode === key} onClick={() => setLayout(key)}>
                <Icon name={key === 'lanes' ? 'split' : 'list'} size={13} />{key === 'lanes' ? '泳道' : '列表'}
              </button>)}
          </div>
        </div>
        <div className="seq-filters" aria-label="时序筛选">
          <select className="seq-select" value={participantFilter} aria-label="筛选参与者"
            onChange={e => setParticipantFilter(e.target.value)}>
            <option value="all" data-seq-participant="all">全部参与者</option>
            {participants.map(p => <option key={p.participantId} value={p.participantId}>{p.label}</option>)}
          </select>
          <select className="seq-select" data-seq-session-focus="1" aria-label="聚焦会话" value={sessionFilter}
            onChange={e => setSessionFilter(e.target.value)}>
            <option value="all">全部会话</option>
            {sessionOptions.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
          <button className="seq-btn" type="button" aria-expanded={optionsOpen} onClick={() => { setOptionsOpen(!optionsOpen); setNotesOpen(false) }}>
            <Icon name="filter" size={13} />{startInput || endInput ? '已选时段' : '时段与工具'}
            <Icon name={optionsOpen ? 'chevron-down' : 'chevron-right'} size={11} />
          </button>
          {filtered && <button className="seq-clear" type="button" data-seq-clear-filters="1" onClick={clearFilters}>清除筛选</button>}
          <span className="seq-caption">时间按本地时区显示，行距不代表耗时</span>
          {(gaps.length > 0 || data.notes.length > 0) &&
            <button className={'seq-clear' + (gaps.length ? ' warning' : '')} type="button"
              aria-expanded={notesOpen} onClick={() => { setNotesOpen(!notesOpen); setOptionsOpen(false) }}>
              <Icon name={gaps.length ? 'alert-triangle' : 'help'} size={13} />
              {gaps.length ? gaps.length + ' 条数据缺口' : '统计说明'}
            </button>}
        </div>
        {optionsOpen && <div className="seq-options">
          <div className="seq-line">
            <b>时间范围</b>
            <input type="datetime-local" step="1" data-seq-window-start="1" aria-label="时段开始"
              value={startInput} onChange={e => setStartInput(e.target.value)} />
            至
            <input type="datetime-local" step="1" data-seq-window-end="1" aria-label="时段结束"
              value={endInput} onChange={e => setEndInput(e.target.value)} />
          </div>
          {categoryStats.length > 0 && view === 'events' &&
            <div className="seq-line" data-seq-tool-categories="1">
              <b>成功调用</b>
              {categoryStats.map(([cat, stat]) => (
                <button className="seq-btn" key={cat} data-seq-tool-category={cat} type="button"
                  title={stat.groups + ' 组，点击展开或折叠此类调用'}
                  aria-pressed={Boolean(expandedCategories[cat])}
                  onClick={() => setCategory(cat, !expandedCategories[cat])}>
                  {categoryLabel(cat)} · {stat.calls} 次
                </button>
              ))}
              <button className="seq-clear" data-seq-tools-expand-all="1" type="button" onClick={() => {
                setExpandedGroups({})
                setExpandedCategories(Object.fromEntries(categoryStats.map(([cat]) => [cat, true])))
              }}>全部展开</button>
              <button className="seq-clear" data-seq-tools-collapse-all="1" type="button" onClick={() => {
                setExpandedCategories({})
                setExpandedGroups({})
              }}>全部折叠</button>
            </div>}
        </div>}
        {notesOpen && <div className="seq-options">
          <div data-seq-notes="1">{data.notes.map((n, i) => <div key={i}>{n}</div>)}</div>
          {gaps.length > 0 && <div data-seq-gaps="1" className="warning">
            {gaps.map((g, i) => <div key={i} data-seq-gap={g.code}>{g.message} · {g.code}</div>)}
          </div>}
        </div>}

        {invalidRange ? <div className="seq-empty warning" role="alert">结束时间需要晚于开始时间，请调整时段。</div> :
          <div ref={scroller} className="seq-scroll" data-seq-scroll="1" aria-busy={loading}>
            {!rows.length ? (
              <div className="seq-empty">
                <Icon name="layers" size={22} />
                {filtered ? '当前筛选下没有匹配的记录' : view === 'parallel' ? '没有可确认的并行区间' :
                  view === 'special' ? '已读事件中没有异常、未完成调用或压缩记录' : '当前范围暂无协作记录'}
                {filtered && <button className="seq-btn" type="button" onClick={clearFilters}>清除筛选</button>}
              </div>
            ) : (
              <section className={'seq-diagram ' + mode} data-seq-diagram="1"
                data-seq-special={view === 'special' ? '1' : undefined}
                data-seq-parallel={view === 'parallel' ? '1' : undefined}
                style={{ '--lanes': Math.max(1, columns.length) } as CSSProperties}>
                <div className="seq-grid seq-columns">
                  <span className="seq-time-head">发生时间</span>
                  {mode === 'lanes' ? (
                    <div className="seq-people">
                      {columns.map(p => (
                        <button type="button" key={p.participantId} className={'seq-person kind-' + p.kind}
                          data-seq-col={p.participantId} data-seq-participant={p.participantId}
                          aria-pressed={p.participantId === participantFilter}
                          title={p.label + (p.sessionId ? ' · 会话 ' + p.sessionId : '') + ' · 点击筛选'}
                          onClick={() => setParticipantFilter(p.participantId === participantFilter ? 'all' : p.participantId)}>
                          <span><i />{PARTICIPANT_KIND_LABEL[p.kind] || p.kind}</span>
                          <b>{p.label.replace(/^(Worker|协调者|子 Agent) · /, '')}</b>
                        </button>
                      ))}
                    </div>
                  ) : <span>事件与参与者</span>}
                  <span title="间隔仅表示回复等待时间，跨度包含同组调用间的空隙">状态 / 耗时</span><span>定位</span>
                </div>
                {rows.slice(0, limit).map(row => (
                  <SequenceRow key={row.kind === 'event' ? row.event.eventId : row.kind === 'group' ? row.group.groupId : row.window.parallelId}
                    row={row} lanes={lanes} participants={columns} locate={locateAnchor}
                    expanded={row.kind === 'group' && groupExpanded(row.group)}
                    toggle={g => setExpandedGroups(prev => ({ ...prev, [g.groupId]: !groupExpanded(g) }))} />
                ))}
              </section>
            )}
            {rows.length > limit && (
              <button className="seq-btn seq-more" type="button" onClick={() => setLimit(limit + RENDER_STEP)}>
                显示更多（{limit} / {rows.length} 行）
              </button>
            )}
          </div>
        }
        <footer className="seq-footer">
          <span>{view === 'parallel' ? '并行区间按派发时间交叠计算' : '点击事件查看依据，连续成功的工具调用默认折叠'}</span>
          {hasMore && rows.length <= limit && !invalidRange && <button type="button" className="seq-btn" disabled={loading} onClick={() => {
            setLimit(current => current + RENDER_STEP)
            void loadSequence(true)
          }}>
            {loading ? '正在读取…' : '加载更多事件'}
          </button>}
        </footer>
      </>}
    </div>
  )
}
