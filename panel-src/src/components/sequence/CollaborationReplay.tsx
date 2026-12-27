import { useEffect, useMemo, useState } from 'react'
import type { FindingBrief, FlowRow, ReplayData } from '../../../../plugin/src/protocol'
import {
  intersect,
  outcome,
  replayView,
  taskDensity,
  type Span,
  type TaskLine
} from '../../../../plugin/src/replayView'
import { rpc } from '../../bridge/orcaBridge'
import './replay.css'

type View = ReturnType<typeof replayView>
type Period = View['periods'][number]
const stamp = (n: number) =>
  new Date(n * 1000).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  })
function duration(sec: number) {
  const value = Math.round(sec)
  return value >= 3600
    ? Math.floor(value / 3600) + ' 小时 ' + Math.floor((value % 3600) / 60) + ' 分钟'
    : value >= 60
      ? Math.floor(value / 60) + ' 分钟' + (value % 60 ? ' ' + (value % 60) + ' 秒' : '')
      : value + ' 秒'
}
function position(frame: Span, span: Span) {
  const unit = 100 / (frame.end - frame.start)
  return { left: (span.start - frame.start) * unit + '%', width: (span.end - span.start) * unit + '%' }
}

function Handover({
  view,
  period,
  onPeriod,
  item,
  row
}: {
  view: View
  period?: Period
  onPeriod: (p: Period) => void
  item?: FindingBrief
  row?: FlowRow
}) {
  const [limit, setLimit] = useState(60)
  const markers = new Map<number, Period[]>()
  for (const g of view.periods) markers.set(g.start, [...(markers.get(g.start) ?? []), g])
  return (
    <div className="rp-journal">
      <section aria-label="交接事件">
        {!view.moments.length && (
          <p>
            {view.frame && view.selected.some((t) => t.bars.length)
              ? '该任务跨越所选时段，窗内没有交接事件。可切换到任务时间轴核对。'
              : '所选时段没有可核对的交接时间。'}
          </p>
        )}
        {view.moments.slice(0, limit).map((m, i) => {
          const g = markers.get(m.time)
          const finalAtTime = view.moments[i + 1]?.time !== m.time
          const at = stamp(m.time)
          return (
            <div className="rp-event" key={i}>
              <time dateTime={new Date(m.time * 1000).toISOString()}>
                {at.slice(-8)}
                <small>{at.slice(0, 5)}</small>
              </time>
              <i className={'rp-dot ' + m.tone} />
              <div>
                <div className="rp-who">
                  {m.from}
                  {m.to && <> → {m.to}</>}
                  <b className={m.tone}>{m.action}</b>
                </div>
                <h3>
                  {m.task}
                  {m.action === '显式重试'
                    ? ' · 重新执行'
                    : m.action === '失败'
                      ? ' · 本次派发失败'
                      : m.action === '完成'
                        ? ' · 本次派发完成'
                        : ''}
                </h3>
                <details>
                  <summary>查看依据</summary>
                  <p>{m.evidence}</p>
                </details>
                {finalAtTime &&
                  g?.map((g) => (
                    <button key={g.end} className="rp-pause" onClick={() => onPeriod(g)}>
                      <b>相隔 {duration(g.end - g.start)}</b>
                      <span>同期另有 {g.peers} 个任务 · 查看时间轴 ›</span>
                    </button>
                  ))}
              </div>
            </div>
          )
        })}
        {limit < view.moments.length && <button onClick={() => setLimit(limit + 60)}>更多交接记录</button>}
      </section>
      <aside className="rp-note">
        {period && (
          <>
            <h3>这段时间还有谁在工作？</h3>
            <p>
              {stamp(period.start)} 至 {stamp(period.end)}，另有 {period.peers}{' '}
              个任务的派发与这段时间重叠。仅凭间隔无法判断实际停工。
            </p>
            <button onClick={() => onPeriod(period)}>对照任务时间轴 ›</button>
          </>
        )}
        {row && (
          <>
            <h3>核对依据</h3>
            <p>{row.note}</p>
          </>
        )}
        <h3>{item ? '下一步' : '如何读这条记录'}</h3>
        <p>{item?.action ?? '沿时间顺序查看派发和结果。执行者按会话编号，同一编号代表同一执行会话。'}</p>
        {item && <p>{item.gap}</p>}
      </aside>
    </div>
  )
}

function TaskChart({
  view,
  period,
  pick,
  records
}: {
  view: View
  period?: Period
  pick: (id: string) => void
  records: () => void
}) {
  const [limit, setLimit] = useState(0)
  const [full, setFull] = useState(false)
  const frame = useMemo(() => {
    if (!full || !view.frame) return view.frame
    return view.others.reduce(
      (f, line) => line.bars.reduce((r, b) => ({ start: Math.min(r.start, b.start), end: Math.max(r.end, b.end) }), f),
      view.frame
    )
  }, [view, full])
  if (!frame) return <p>所选时段缺少有效派发区间。</p>
  const peers = view.others.filter((l) => l.bars.some((b) => intersect(frame, b)))
  const overlap = (l: TaskLine) => !!period && l.bars.some((b) => intersect(period, b))
  peers.sort((a, b) => Number(overlap(b)) - Number(overlap(a)) || a.bars[0].start - b.bars[0].start)
  const rest = peers.slice(2)
  const bins = taskDensity(rest, frame)
  const peak = Math.max(1, ...bins)
  const highlighted = period && intersect(frame, period)
  const shade = highlighted ? <span className="rp-shade" style={position(frame, highlighted)} /> : null
  const paint = (line: TaskLine, focus = false) => {
    const { task, bars } = line
    const latest = task.attempts[task.attempts.length - 1]
    return (
      <div className={'rp-row' + (focus ? ' focus' : '')} key={task.ref}>
        <button
          className="rp-task"
          title={task.label + ' · ' + task.run + ' · 查看交接记录'}
          onClick={() => pick(task.ref)}
        >
          <b>{task.label}</b>
          <small>
            {task.run} · {task.attempts.length} 次派发
          </small>
        </button>
        <div className="rp-track">
          {shade}
          {bars.map((b) => {
            const clip = intersect(frame, b)
            if (!clip) return null
            const tip = [
              task.label,
              b.attempt.actor,
              stamp(b.start) + ' – ' + stamp(b.end),
              duration(b.end - b.start),
              outcome[b.attempt.result]
            ].join(' · ')
            return (
              <button
                type="button"
                className={'rp-bar ' + b.attempt.result}
                key={b.attempt.id}
                title={tip}
                aria-label={tip}
                style={position(frame, clip)}
                onClick={() => pick(task.ref)}
              />
            )
          })}
          {!bars.length && <small>缺少有效起止时间</small>}
        </div>
        <span className={latest.result}>{outcome[latest.result]}</span>
      </div>
    )
  }
  const timeRange = frame.end - frame.start
  const differentDays = new Date(frame.start * 1000).toDateString() !== new Date(frame.end * 1000).toDateString()
  return (
    <>
      <div className="co-line rp-caption">
        <span>
          {period
            ? '关注时段 ' + stamp(period.start) + ' 至 ' + stamp(period.end) + ' · 另有 ' + period.peers + ' 个任务交叠'
            : '横轴按实际时间绘制，点击任务查看交接记录'}
        </span>
        <div className="co-actions">
          <button aria-pressed={full} onClick={() => setFull(!full)}>
            {full ? '聚焦相关时段' : '显示完整时段'}
          </button>
          <button onClick={records}>返回交接记录</button>
        </div>
      </div>
      <div className="rp-key">
        <span className="done">━ 完成</span>
        <span className="failed">━ 失败</span>
        <span className="open">━ 进行中</span>
        <span>━ 其他状态</span>
        {period && <span className="rp-amber">┆ 关注时段</span>}
      </div>
      <div className="rp-chart">
        <div className="rp-row rp-axis">
          <span>任务</span>
          <div className="rp-track">
            {Array.from({ length: 7 }, (_, i) => {
              const t = frame.start + (timeRange * i) / 6
              const text = stamp(t)
              return (
                <span key={i} title={text} style={{ left: (i * 100) / 6 + '%' }}>
                  {differentDays && <small>{text.slice(0, 5)}</small>}
                  {timeRange < 600 ? text.slice(-8) : text.slice(-8, -3)}
                </span>
              )
            })}
          </div>
          <span>末次状态</span>
        </div>
        {view.selected.map((l) => paint(l, true))}
        {peers.slice(0, 2).map((l) => paint(l))}
        {rest.length > 0 && (
          <>
            <div className="rp-row rp-others">
              <button aria-expanded={limit > 0} onClick={() => setLimit(limit ? 0 : 30)}>
                {limit ? '▾' : '▸'} 其他 {rest.length} 项
              </button>
              <div className="rp-track">
                {shade}
                {bins.map((n, i) => (
                  <i
                    key={i}
                    title={stamp(frame.start + (timeRange * i) / bins.length) + ' 起 · ' + n + ' 个任务'}
                    style={{
                      left: (i * 100) / bins.length + '%',
                      width: 90 / bins.length + '%',
                      height: Math.round((n / peak) * 68) + '%'
                    }}
                  />
                ))}
              </div>
              <span>最多 {peak}</span>
            </div>
            {rest.slice(0, limit).map((l) => paint(l))}
            {limit > 0 && limit < rest.length && (
              <button onClick={() => setLimit(limit + 30)}>
                显示更多（{limit} / {rest.length}）
              </button>
            )}
          </>
        )}
      </div>
      <p className="rp-foot">
        当前时段涉及 {peers.length + view.selected.length} / {view.others.length + view.selected.length}{' '}
        个任务。横条表示派发区间，重试与首次派发在同一行。末次状态以诊断截止时刻为准。
        {rest.length > 0 ? '柱高表示每格内有派发的其他任务数，同一任务只计一次。' : ''}
      </p>
    </>
  )
}

type Props = {
  version: string
  item?: FindingBrief
  chart: boolean
  change: (chart: boolean) => void
  inspect: (row: number) => void
  pending: boolean
}
export default function CollaborationReplay({ version, item, chart, change, inspect, pending }: Props) {
  const [data, setData] = useState<ReplayData>()
  const [rows, setRows] = useState<FlowRow[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [filter, setFilter] = useState('')
  const [index, setIndex] = useState(0)
  const [taskRef, setTaskRef] = useState<string>()
  const [focus, setFocus] = useState<Span>()
  async function loadMore() {
    if (!item || !next) return
    setBusy(true)
    try {
      const page = await rpc('collaboration.detail', { version, finding: item.id, cursor: next })
      setRows((old) => old.concat(page.rows))
      setNext(page.next)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    let stale = false
    Promise.all([
      rpc('collaboration.replay', { version }),
      item ? rpc('collaboration.detail', { version, finding: item.id }) : null
    ])
      .then(([data, page]) => {
        if (stale) return
        if (page) {
          setRows(page.rows)
          setNext(page.next)
          if (item?.kind === 'handoff') {
            const delay = (r: FlowRow) => (r.at === null || r.until === null ? 0 : r.until - r.at)
            setIndex(page.rows.reduce((best, r, i) => (delay(r) > delay(page.rows[best]) ? i : best), 0))
          }
        }
        setData(data)
      })
      .catch((e) => {
        if (!stale) setError(e.message)
      })
    return () => {
      stale = true
    }
  }, [version, item?.id])
  const row = taskRef ? undefined : rows[index]
  const view = useMemo(() => data && replayView(data, row, taskRef), [data, row, taskRef])
  if (error) return <p role="alert">{error}。请重新诊断。</p>
  if (!view || !data) return <p role="status">正在整理交接记录…</p>
  const period = view.periods.find((p) => p.start === focus?.start && p.end === focus?.end) ?? view.periods[0]
  const term = filter.trim().toLowerCase()
  const options = rows
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => [r.label, r.run, r.outcome, r.relation].join(' ').toLowerCase().includes(term))
  const tasks = data.tasks.filter((t) => (t.label + ' ' + t.run).toLowerCase().includes(term))
  const pick = (id: string) => {
    setTaskRef(id)
    setFocus(undefined)
    setFilter('')
    change(false)
  }
  const title = row?.label ?? view.selected[0]?.task.label
  const selected = taskRef ?? (row ? 'row:' + index : (view.selected[0]?.task.ref ?? ''))
  if (!title) return <p>当前范围没有可回放的任务。</p>
  return (
    <div className="rp">
      <div className="co-line rp-controls">
        <div className="co-actions">
          <input
            aria-label="查找任务或交接"
            type="search"
            placeholder="查找任务或交接"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <select
            value={selected}
            aria-label="关注任务或交接"
            onChange={(e) => {
              const k = e.target.value
              if (k.startsWith('row:')) {
                setIndex(Number(k.slice(4)))
                setTaskRef(undefined)
              } else setTaskRef(k)
              setFocus(undefined)
              setFilter('')
            }}
          >
            {term &&
              !(taskRef
                ? tasks.some((t) => t.ref === taskRef)
                : row
                  ? options.some((o) => o.i === index)
                  : tasks.some((t) => t.ref === selected)) && (
                <option disabled value={selected}>
                  当前 · {title}
                </option>
              )}
            {options.length > 0 && (
              <optgroup label={'当前事项 · 已读 ' + rows.length + ' / ' + item?.total}>
                {options.map(({ r, i }) => (
                  <option key={i} value={'row:' + i}>
                    {r.label} · {r.outcome}
                  </option>
                ))}
              </optgroup>
            )}
            {!!tasks.length && (
              <optgroup label="本次诊断中的任务">
                {tasks.map((t) => (
                  <option key={t.ref} value={t.ref}>
                    {t.label} · {t.run}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          {next && (
            <button disabled={busy} onClick={() => void loadMore()}>
              加载更多交接
            </button>
          )}
          {term && !tasks.length && !options.length && <span>未找到匹配项</span>}
        </div>
        {taskRef && item && (
          <button
            onClick={() => {
              setTaskRef(undefined)
              setFocus(undefined)
              setFilter('')
            }}
          >
            回到原事项
          </button>
        )}
        {row?.ids.length ? (
          <button disabled={pending} onClick={() => inspect(index)}>
            核对事件明细
          </button>
        ) : null}
      </div>
      <div className="rp-head">
        <h2>
          {title}
          {period &&
            ' · ' + (row?.relation === '正式提问' ? '答复用时 ' : '相隔 ') + duration(period.end - period.start)}
        </h2>
        <p>{row ? [row.run, row.relation, row.outcome].join(' · ') : view.selected[0]?.task.run}</p>
      </div>
      {chart ? (
        <TaskChart key={selected} view={view} period={period} pick={pick} records={() => change(false)} />
      ) : (
        <Handover
          key={selected}
          view={view}
          period={period}
          item={taskRef ? undefined : item}
          row={row}
          onPeriod={(g) => {
            setFocus(g)
            change(true)
          }}
        />
      )}
    </div>
  )
}
