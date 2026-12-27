import { useEffect, useMemo, useRef, useState } from 'react'
import type { CollaborationSummary, FindingBrief, SnapshotMeta, TimelineRange } from '../../../../plugin/src/protocol'
import { rpc } from '../../bridge/orcaBridge'
import { dashboardActions as actions, getEntityParams, useDashboardStore } from '../../store/useDashboardStore'
import { fmtDurLong, fmtTok } from '../../lib/format'
import { Icon } from '../icons/Icon'
import CollaborationReplay from './CollaborationReplay'
import SequenceView from './SequenceView'
import OverviewComparisonSection from '../overview/OverviewComparisonSection'
import './collaboration.css'

const categories = { failure: '失败与恢复', handoff: '修复交接', schedule: '串行与并行', question: '正式提问' }
const tabs = ['协作诊断', '交接记录', '任务时间轴']
const stamp = (t: number | null) =>
  t === null
    ? '时间未知'
    : new Date(t * 1000).toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
      })
const reason = (s: CollaborationSummary) =>
  !s.available
    ? '编排记录不可用'
    : !s.included && !s.metrics.activeSec
      ? '该范围没有可核实的派发'
      : s.undated || s.unknown || s.broken || !s.questions
        ? '部分数据缺失，暂未发现可确认的优先事项'
        : '当前范围未发现需要介入的事项'

function useDiagnosis(
  scope: string,
  range: TimelineRange,
  refresh: number,
  selection?: { start?: number; end?: number }
) {
  const state = useDashboardStore()
  const [result, setResult] = useState<CollaborationSummary>()
  const [error, setError] = useState('')
  const [rev, setRev] = useState<number>()
  const start = selection?.start,
    end = selection?.end
  const key = JSON.stringify([state.entityKind, state.botName, state.projectKey, scope, range, refresh, start, end])
  const [loaded, setLoaded] = useState('')
  useEffect(() => {
    let stale = false
    setError('')
    setRev(state.dashboard?.freshness.rev)
    rpc('collaboration.load', {
      ...getEntityParams(),
      forceRefresh: refresh > 0,
      range,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      runId: scope.startsWith('run:') ? scope.slice(4) : null,
      specKey: scope.startsWith('spec:') ? scope.slice(5) : null,
      windowStart: start,
      windowEnd: end
    })
      .then((data) => {
        if (!stale) {
          setResult(data)
          setLoaded(key)
        }
      })
      .catch((err) => {
        if (!stale) setError(err.message)
      })
    return () => {
      stale = true
    }
  }, [key])
  return { data: key === loaded ? result : undefined, error, changed: rev !== state.dashboard?.freshness.rev }
}

export function CollaborationHint({ narrow = false }: { narrow?: boolean }) {
  const state = useDashboardStore()
  const range = state.overviewRange
  const { data } = useDiagnosis('', range, 0)
  if (!data) return null
  const item = data.top[0]
  return (
    <button
      className="co-hint"
      onClick={() =>
        narrow
          ? void actions.openFullTab({
              ...getEntityParams(),
              appMode: 'collaboration',
              collaborationId: item?.id,
              collaborationRange: range
            })
          : actions.openCollaboration(item?.id)
      }
    >
      <span>
        <strong>{item?.title ?? reason(data)}</strong>
        {item && (
          <small>
            {item.count} 个任务 · {item.gap}
          </small>
        )}
      </span>
      <b>协作分析 ›</b>
    </button>
  )
}

function Coverage({ s }: { s: CollaborationSummary }) {
  const { metrics: m, usage: u, quality: q, questions } = s
  const { dispatchTotal, dispatchWithEvents, dispatchMissing, dispatchSummaryOnly } = u.coverage
  const known = u.status !== 'unknown'
  const tokens = known ? u.bucket : null
  const period = s.start === null ? '截至 ' + stamp(s.end) : stamp(s.start) + ' – ' + stamp(s.end)
  const duration = (sec: number | null) =>
    sec === null
      ? '未知'
      : fmtDurLong(sec).replace('d', '天').replace('h', '小时').replace('m', '分').replace('s', '秒')
  const amount = (n: number | null) => (n === null ? '未知' : fmtTok(n))
  const alerts = [
    s.omitted.length && `未纳入 ${s.omitted.length} 个 Run`,
    s.unknown && `${s.unknown} 次归属待定`,
    dispatchMissing && `${dispatchMissing} 次用量缺失`,
    !known && !dispatchMissing && '用量未知',
    s.undated && `${s.undated} 次时间异常`
  ].filter(Boolean)
  const parts = [
    ['新增输入', tokens?.input],
    ['输出', tokens?.output],
    ['缓存读取', tokens?.cacheRead],
    ['缓存写入', tokens?.cacheWrite]
  ] as const

  return (
    <details className="co-coverage">
      <summary>
        <strong>范围与投入</strong>
        <span>
          {s.requirements} 个需求 · {s.runs} 个 Run · {s.included}
          {s.denominator === null ? '' : ' / ' + s.denominator} 次新派发
        </span>
        {alerts.length > 0 && (
          <span className="cv-alert">
            <Icon name="alert-triangle" size={13} />
            {alerts.join(' · ')}
          </span>
        )}
        <span className="cv-toggle">
          <span>展开</span>
          <span>收起</span>
          <Icon name="chevron-down" size={14} />
        </span>
      </summary>
      <div className="cv-sheet">
        <div className="cv-metrics">
          <section>
            <h3>
              <Icon name="clock" />
              执行跨度 <strong>{duration(m.totalSec)}</strong>
            </h3>
            <div className="cv-track" aria-hidden="true">
              {m.totalSec !== null && m.totalSec > 0 && m.activeSec !== null && m.waitSec !== null && (
                <>
                  <i style={{ flex: m.activeSec }} />
                  <i style={{ flex: m.waitSec }} />
                </>
              )}
            </div>
            <dl>
              <div>
                <dt>活跃时间</dt>
                <dd>{duration(m.activeSec)}</dd>
              </div>
              <div>
                <dt>派发空窗</dt>
                <dd>{duration(m.waitSec)}</dd>
              </div>
              <div>
                <dt>单路运行</dt>
                <dd>{duration(m.activeSec === null ? null : s.totalSolo)}</dd>
              </div>
              <div>
                <dt>并发峰值</dt>
                <dd>{m.unknown ? '未知' : m.dispatchPeak + ' 路'}</dd>
              </div>
              <div>
                <dt>累计派发</dt>
                <dd>{duration(m.dispatchSumSec)}</dd>
              </div>
              <div>
                <dt>修复占比</dt>
                <dd>{m.reworkPct === null ? '未知' : m.reworkPct + '%'}</dd>
              </div>
            </dl>
          </section>
          <section>
            <h3>
              <Icon name="layers" />
              Worker 已知用量{' '}
              <strong title={tokens?.total.toLocaleString()}>
                {amount(tokens?.total ?? null)}
                {known && <small> Token</small>}
              </strong>
            </h3>
            <div className="cv-track" aria-hidden="true">
              {tokens && tokens.total > 0 && parts.map(([name, n]) => <i key={name} style={{ flex: n }} />)}
            </div>
            <dl>
              {parts.map(([name, n]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd title={n?.toLocaleString()}>{amount(n ?? null)}</dd>
                </div>
              ))}
              <div>
                <dt>待归属</dt>
                <dd title={u.pending.total.toLocaleString()}>{amount(u.pending.total)}</dd>
              </div>
              <div>
                <dt>协调者估算</dt>
                <dd title={s.coordinator?.toLocaleString()}>{amount(s.coordinator)}</dd>
              </div>
            </dl>
          </section>
        </div>
        <div className="cv-checks">
          <span>
            用量明细{' '}
            <b>
              {dispatchWithEvents} / {dispatchTotal}
            </b>{' '}
            次
          </span>
          <span>
            首轮可核实{' '}
            <b>
              {q.known} / {q.total}
            </b>{' '}
            项
            {q.known > 0 && (
              <>
                ，一次通过 <b>{q.passed}</b> 项
              </>
            )}
          </span>
          {questions ? (
            <span>
              正式提问　已答 <b>{questions.answered}</b>　待答 <b>{questions.pending}</b>
              {questions.closed > 0 && (
                <>
                  　关闭未答 <b>{questions.closed}</b>
                </>
              )}
            </span>
          ) : (
            <span>正式提问数据不可用</span>
          )}
        </div>
        <details className="cv-notes">
          <summary>
            <span>
              {period} · {s.timezone}
            </span>
            <b>
              统计口径与来源 <Icon name="chevron-down" size={13} />
            </b>
          </summary>
          <p>
            统计时段不含终点。{s.links} 条需求关联按 Run 去重。{s.denominator === null && '未计算项目总量。'}
          </p>
          <p>
            时间异常或缺失 {s.undated} 次，混合 Run {s.mixed} 个，断链 {s.broken} 条，已取消 {s.cancelled}{' '}
            次，显式失败重试 {s.retries} 次。
          </p>
          <p>
            活跃时间合并重叠派发，累计派发逐次相加。单路运行指同一时刻只有一次派发。修复占比按修复派发占活跃时间的比例计算，含规则识别。实际活动需核对工具和模型记录。
          </p>
          <p>
            Worker 已知用量不含待归属和协调者估算。仅有摘要 {dispatchSummaryOnly} 次，缺记录 {dispatchMissing} 次。
            {s.dataAt ? '采集于 ' + stamp(Date.parse(s.dataAt) / 1000) : '未获取用量摘要'}。
          </p>
          <p>
            {s.rules} · 诊断版本 {s.version.slice(-8)}
          </p>
        </details>
        {s.omitted.length > 0 && (
          <details className="cv-omitted">
            <summary>未关联的 Run（{s.omitted.length}）</summary>
            {s.omitted.map((r) => (
              <p key={r.id}>
                {r.id}　{r.count} 次
              </p>
            ))}
          </details>
        )}
      </div>
    </details>
  )
}

function Review({
  item,
  s,
  scope,
  open
}: {
  item: FindingBrief
  s: CollaborationSummary
  scope: string
  open: () => void
}) {
  const state = useDashboardStore()
  const [kind, setKind] = useState('流程')
  const [question, setQuestion] = useState(
    item.fact + ' ' + item.gap + ' ' + item.action + ' 请列出最少核验步骤、反证和试验停止条件。'
  )
  const [drafts, setDrafts] = useState<Record<string, string>>(() => {
    const guard = '失败、返工增加或验收退化时停止试验。'
    return {
      流程: [
        '适用情形　' + item.title,
        '改进办法　' + item.action,
        '验证方法　' + item.verify,
        '回退条件　' + guard
      ].join('\n'),
      提示词: [
        item.fact,
        item.gap,
        '请按以下建议做一次小范围复核。',
        item.action,
        item.verify,
        '列出证据、反例和未确认项。不要自动修改任务或配置。' + guard
      ].join('\n'),
      Skill: [
        '# ' + item.title,
        '## 触发条件',
        item.fact,
        '## 复核步骤',
        '1. ' + item.action,
        '2. ' + item.verify,
        '## 限制',
        item.gap,
        guard
      ].join('\n')
    }
  })
  const draft = drafts[kind]
  const [comparing, setComparing] = useState(false)
  const ov = useMemo(
    () => ({
      entityKind: state.entityKind,
      projectKey: state.projectKey,
      botName: state.botName,
      timezone: s.timezone,
      asOf: s.asOf,
      range: state.overviewRange
    }),
    [s]
  )
  return (
    <section className="co-review">
      <div className="co-line">
        <strong>{item.rank === 4 ? '暂不调整' : categories[item.kind]}</strong>
        <span>{stamp(item.time)}</span>
      </div>
      <h2>{item.title}</h2>
      <p>{item.fact}</p>
      <dl>
        <dt>还不能确定</dt>
        <dd>{item.gap}</dd>
        <dt>下一步</dt>
        <dd>{item.action}</dd>
        <dt>怎么验证</dt>
        <dd>{item.verify}</dd>
      </dl>
      <div className="co-actions">
        <button className="co-main" onClick={open}>
          查看交接记录
        </button>
        <button
          title={item.hasEvidence ? undefined : '尚无派发证据，可复制复核问题'}
          disabled={!item.hasEvidence || !question.trim()}
          onClick={() =>
            actions.openAnalysis({
              ...getEntityParams(),
              kind: scope.startsWith('run:') ? 'run' : scope ? 'requirement' : 'project',
              specKey: scope.startsWith('spec:') ? scope.slice(5) : null,
              runId: scope.startsWith('run:') ? scope.slice(4) : null,
              collaboration: { version: s.version, finding: item.id },
              questionType: '自定义问题',
              question,
              label: item.title
            })
          }
        >
          分析这一项
        </button>
      </div>
      <details>
        <summary>编辑复核问题</summary>
        <textarea
          aria-label="复核问题"
          maxLength={2000}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
        />
        <button onClick={() => void copy(question)}>复制问题</button>
      </details>
      <details>
        <summary>拟定改进并验证</summary>
        <select aria-label="草案类型" value={kind} onChange={(e) => setKind(e.target.value)}>
          {['流程', '提示词', 'Skill'].map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
        <textarea
          aria-label="改进草案"
          value={draft}
          onChange={(e) => setDrafts({ ...drafts, [kind]: e.target.value })}
        />
        <div className="co-actions">
          <button
            onClick={() => void copy(kind + '草案 · ' + item.title + '\n' + draft + '\n' + s.version + ' / ' + item.id)}
          >
            复制草案
          </button>
          <button onClick={() => setComparing(!comparing)}>{comparing ? '收起对比' : '对比改进前后'}</button>
        </div>
        <p>仅在当前事项编辑，切换事项前请复制。对比使用所选对象的历史样本，缺少就绪记录时不推算调度等待。</p>
      </details>
      {comparing && (
        <OverviewComparisonSection ov={ov} active collaboration={{ version: s.version, finding: item.id }} />
      )}
    </section>
  )
}

async function copy(value: string) {
  try {
    await navigator.clipboard.writeText(value)
    actions.showToast('已复制')
  } catch {
    actions.showToast('无法写入剪贴板，请选中文字复制')
  }
}

export default function CollaborationView() {
  const state = useDashboardStore()
  const entry = state.collaborationEntry
  const [scope, setScope] = useState(entry?.scope ?? '')
  const [range, setRange] = useState<TimelineRange>(entry?.range ?? '7d')
  const [selection, setSelection] = useState(entry?.start !== undefined ? entry : undefined)
  const [refresh, setRefresh] = useState(0)
  const { data: s, error, changed } = useDiagnosis(scope, range, refresh, selection)
  const [tab, setTab] = useState(state.mode === 'sequence' ? 3 : 0)
  const [current, setCurrent] = useState(entry?.id)
  const [list, setList] = useState<FindingBrief[]>([])
  const [next, setNext] = useState<string | null | undefined>()
  const [msg, setMsg] = useState('')
  const [pending, setPending] = useState(false)
  const [fixed, setFixed] = useState<SnapshotMeta>()
  const epoch = useRef(0)
  const dash = state.dashboard
  const initial = [...(s?.top ?? []), ...(s?.keep ? [s.keep] : [])]
  const items = list.length ? list : initial
  const item = current ? items.find((f) => f.id === current) : items[0]
  const selected = scope.startsWith('spec:')
    ? dash?.specs.find((d) => 'spec:' + d.specKey === scope)
    : dash?.availableRuns?.find((r) => 'run:' + r.id === scope)
  function reset() {
    epoch.current++
    setPending(false)
    setFixed(undefined)
    setList([])
    setNext(undefined)
    setMsg('')
    setTab(0)
    setCurrent(undefined)
  }
  async function more() {
    if (!s) return
    const id = epoch.current
    setPending(true)
    try {
      const page = await rpc('collaboration.detail', { version: s.version, cursor: next })
      if (id !== epoch.current) return
      setList((prev) => [...prev, ...page.findings])
      setNext(page.next)
    } catch (e) {
      if (id === epoch.current) setMsg((e as Error).message)
    } finally {
      if (id === epoch.current) setPending(false)
    }
  }
  async function inspect(row: number) {
    if (!s || !item || pending) return
    const id = epoch.current
    setPending(true)
    setMsg('')
    try {
      const r = await rpc('collaboration.evidence', { version: s.version, finding: item.id, row })
      if (id === epoch.current) {
        setFixed(r.meta)
        setTab(3)
      }
    } catch (e) {
      if (id === epoch.current) setMsg((e as Error).message)
    } finally {
      if (id === epoch.current) setPending(false)
    }
  }
  return (
    <div className="co-page">
      <div className="co-bar">
        <nav aria-label="协作分析页签">
          {tabs.map((name, i) => (
            <button key={name} disabled={pending} aria-pressed={i === tab} onClick={() => setTab(i)}>
              {name}
            </button>
          ))}
          <button aria-pressed={tab === 3} onClick={() => setTab(3)}>
            事件明细
          </button>
        </nav>
        {tab !== 3 && (
          <div className="co-actions">
            <select
              value={scope}
              aria-label="协作范围"
              onChange={(e) => {
                reset()
                setScope(e.target.value)
              }}
            >
              <option value="">全部关联需求</option>
              {scope && !selected && <option value={scope}>{scope}</option>}
              <optgroup label="需求">
                {dash?.specs.map((d) => (
                  <option key={d.specKey} value={'spec:' + d.specKey}>
                    {d.shortLabel || d.title}
                  </option>
                ))}
              </optgroup>
              <optgroup label="独立 Run">
                {dash?.availableRuns?.map((r) => (
                  <option key={r.id} value={'run:' + r.id}>
                    {r.objective || r.id}
                  </option>
                ))}
              </optgroup>
            </select>
            <select
              aria-label="协作时段"
              value={selection ? 'selection' : range}
              onChange={(e) => {
                reset()
                setSelection(undefined)
                setRange(e.target.value as TimelineRange)
              }}
            >
              {selection && <option value="selection">时间选区</option>}
              <option value="1h">近 1 小时</option>
              <option value="7d">近 7 天</option>
              <option value="30d">近 30 天</option>
              <option value="all">全部时间</option>
            </select>
            <button
              onClick={() => {
                reset()
                setRefresh(refresh + 1)
              }}
            >
              {changed ? '有新数据 · 更新' : '重新诊断'}
            </button>
          </div>
        )}
        {tab === 3 && fixed && (
          <div className="co-actions">
            <button onClick={() => setTab(1)}>返回交接记录</button>
            <button onClick={() => setFixed(undefined)}>解除链路限定</button>
          </div>
        )}
      </div>
      <div className="co-content" hidden={tab === 3}>
        {error && <p role="alert">{error}</p>}
        {s && current && !item && <p role="alert">原事项已变化或不在当前页，请从协作诊断重新选择。</p>}
        {msg && <p role="alert">{msg}</p>}
        {!s && !error && <p role="status">正在核对派发和任务去向…</p>}
        {s && (
          <>
            <Coverage s={s} />
            {tab !== 0 && (!current || item) && (
              <CollaborationReplay
                key={s.version + (item?.id ?? 'all')}
                version={s.version}
                item={item}
                chart={tab === 2}
                change={(chart) => setTab(chart ? 2 : 1)}
                inspect={inspect}
                pending={pending}
              />
            )}
            <div hidden={tab !== 0}>
              <div className="co-heading">
                <h1>先处理什么</h1>
                <span>截至 {stamp(s.asOf)} · 本地诊断</span>
              </div>
              {!items.length && <p>{reason(s)}</p>}

              {items.length > 0 && (
                <div className="co-body">
                  <aside>
                    {items.map((f) => (
                      <button
                        className="co-pick"
                        key={f.id}
                        disabled={pending}
                        aria-pressed={item?.id === f.id}
                        onClick={() => {
                          setCurrent(f.id)
                          setMsg('')
                          setFixed(undefined)
                        }}
                      >
                        <small data-rank={f.rank}>
                          {f.rank === 0 ? '优先核查' : f.rank === 4 ? '暂不调整' : categories[f.kind]}　·　{f.count}{' '}
                          个任务
                        </small>
                        <strong>{f.title}</strong>
                        <span>{f.fact}</span>
                      </button>
                    ))}
                    {items.length < s.total && next !== null && (
                      <button disabled={pending} onClick={() => void more()}>
                        查看其余事项（共 {s.total} 项）
                      </button>
                    )}
                  </aside>
                  {item && (
                    <div key={s.version + item.id}>
                      <Review item={item} s={s} scope={scope} open={() => setTab(1)} />
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
      {tab === 3 && <SequenceView key={fixed?.snapshotId ?? 'free'} fixed={fixed} initialScope={scope} />}
    </div>
  )
}
