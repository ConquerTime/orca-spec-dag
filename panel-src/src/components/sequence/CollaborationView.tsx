import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  CollaborationSummary,
  FindingBrief,
  FlowRow,
  SnapshotMeta,
  TimelineRange
} from '../../../../plugin/src/protocol'
import { rpc } from '../../bridge/orcaBridge'
import { dashboardActions as actions, getEntityParams, useDashboardStore } from '../../store/useDashboardStore'
import { fmtDurLong, fmtTok } from '../../lib/format'
import SequenceView from './SequenceView'
import OverviewComparisonSection from '../overview/OverviewComparisonSection'
import './collaboration.css'

const categories = { failure: '失败与恢复', handoff: '修复交接', schedule: '串行与并行', question: '正式提问' }
const tabs = ['协作诊断', '协作流程', '交互时序']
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
  return (
    <details className="co-coverage">
      <summary>
        范围与投入　{s.requirements} 个需求 · {s.runs} 个 Run · {s.included}
        {s.denominator === null ? '' : ' / ' + s.denominator} 次新派发
        <span>
          {s.omitted.length ? '未纳入 ' + s.omitted.length + ' 个 Run　' : ''}
          {s.unknown ? '归属待定 ' + s.unknown + ' 次　' : ''}
          {s.usage.coverage.dispatchMissing ? '缺用量 ' + s.usage.coverage.dispatchMissing + ' 次　' : ''}查看口径
        </span>
      </summary>
      <div>
        <p>
          统计时段　{!s.start ? '全部' : stamp(s.start)} 至 {stamp(s.end)}（不含终点） · {s.timezone} · {s.rules} ·{' '}
          {s.version.slice(-8)}
        </p>
        <p>
          归属　{s.links} 条需求关联，按 Run 去重。{s.denominator === null ? '未计算项目总量。' : ''}时间异常或缺失{' '}
          {s.undated} 次，混合 Run {s.mixed} 个，断链 {s.broken} 条，已取消 {s.cancelled} 次，显式失败重试 {s.retries}{' '}
          次。
        </p>
        {s.omitted.length > 0 && (
          <details>
            <summary>未关联的 Run</summary>
            {s.omitted.map((r) => (
              <p key={r.id}>
                {r.id}　{r.count} 次
              </p>
            ))}
          </details>
        )}
        <p>
          执行跨度 {fmtDurLong(m.totalSec)}　活跃并集 {fmtDurLong(m.activeSec)}　累计派发 {fmtDurLong(m.dispatchSumSec)}
          　峰值 {m.dispatchPeak}　仅一次派发运行 {fmtDurLong(s.totalSolo)}
        </p>
        <p>
          修复类活跃占比 {m.reworkPct === null ? '未知' : m.reworkPct + '%'}
          ，含规则识别。实际活动重叠需核对工具与模型区间。
        </p>
        <p>
          Worker 已知 {u.status === 'unknown' ? '未知' : fmtTok(u.bucket.total)} Token　
          {u.status !== 'unknown' && (
            <>
              新增输入 {fmtTok(u.bucket.input)}　输出 {fmtTok(u.bucket.output)}　缓存读 / 写{' '}
              {fmtTok(u.bucket.cacheRead)} / {fmtTok(u.bucket.cacheWrite)}
            </>
          )}
          　待归属 {fmtTok(u.pending.total)}　协调者估算 {s.coordinator === null ? '未知' : fmtTok(s.coordinator)}
        </p>
        <p>
          用量明细 {u.coverage.dispatchWithEvents}/{u.coverage.dispatchTotal} 次，缺记录 {u.coverage.dispatchMissing}{' '}
          次。{s.dataAt ? '采集于 ' + stamp(Date.parse(s.dataAt) / 1000) : '未获取用量摘要'}。首轮可核实 {q.known}/
          {q.total} 个交付单元，其中 {q.passed} 个一次通过。
        </p>
        <p>
          {questions
            ? '正式提问　已答复 ' +
              questions.answered +
              '　待答复 ' +
              questions.pending +
              '　关闭未答复 ' +
              questions.closed
            : '未获取正式提问线程，无法判断答疑情况。'}
        </p>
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
      流程: ['适用情形　' + item.title, '改进办法　' + item.action, '验证方法　' + item.verify, '回退条件　' + guard].join('\n'),
      提示词: [item.fact, item.gap, '请按以下建议做一次小范围复核。', item.action, item.verify,
        '列出证据、反例和未确认项。不要自动修改任务或配置。' + guard].join('\n'),
      Skill: ['# ' + item.title, '## 触发条件', item.fact, '## 复核步骤', '1. ' + item.action,
        '2. ' + item.verify, '## 限制', item.gap, guard].join('\n')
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
          查看流程与证据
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

function Flow({ s, item, inspect }: { s: CollaborationSummary; item: FindingBrief; inspect: (i: number) => void }) {
  const [rows, setRows] = useState<FlowRow[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [filter, setFilter] = useState('')
  async function load(cursor?: string | null) {
    setLoading(true)
    try {
      const data = await rpc('collaboration.detail', { version: s.version, finding: item.id, cursor })
      setRows((prev) => (cursor ? [...prev, ...data.rows] : data.rows))
      setNext(data.next)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => {
    void load()
  }, [])
  return (
    <section className="co-flow">
      <div className="co-line">
        <h2>{item.title}</h2>
        <input
          type="search"
          placeholder="筛选已读任务、状态"
          aria-label="筛选已读流程"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>
      <p>
        {item.fact} {item.gap}
      </p>
      {rows.map(
        (r, i) =>
          [r.run, r.label, r.relation, r.outcome].join(' ').includes(filter.trim()) && (
            <article key={i}>
              <div>
                <small>
                  {r.run}　{r.relation}
                </small>
                <h3>{r.label}</h3>
                <p>{r.note}</p>
              </div>
              <div>
                <b className={r.outcome === '阻塞' ? 'co-blocked' : r.outcome === '已完成' ? 'co-done' : undefined}>
                  {r.outcome}
                </b>
                <small>
                  {stamp(r.at)}
                  {r.until !== null ? ' → ' + stamp(r.until) : ''}
                </small>
              </div>
              {r.ids.length ? <button onClick={() => inspect(i)}>看这段时序</button> : <small>无派发时序</small>}
            </article>
          )
      )}
      <div className="co-actions">
        <span>
          已读 {rows.length} / {item.total}
        </span>
        {next && (
          <button disabled={loading} onClick={() => void load(next)}>
            加载更多
          </button>
        )}
        {loading ? '读取中…' : error}
      </div>
    </section>
  )
}

export default function CollaborationView() {
  const state = useDashboardStore()
  const entry = state.collaborationEntry
  const [scope, setScope] = useState(entry?.scope ?? '')
  const [range, setRange] = useState<TimelineRange>(entry?.range ?? '7d')
  const [selection, setSelection] = useState(entry?.start !== undefined ? entry : undefined)
  const [refresh, setRefresh] = useState(0)
  const { data: s, error, changed } = useDiagnosis(scope, range, refresh, selection)
  const [tab, setTab] = useState(state.mode === 'sequence' ? 2 : 0)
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
        setTab(2)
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
            <button key={name} aria-pressed={i === tab} onClick={() => setTab(i)}>
              {name}
            </button>
          ))}
        </nav>
        {tab !== 2 && (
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
        {tab === 2 && fixed && (
          <div className="co-actions">
            <button onClick={() => setTab(1)}>返回原流程</button>
            <button onClick={() => setFixed(undefined)}>解除链路限定</button>
          </div>
        )}
      </div>
      <div className="co-content" hidden={tab === 2}>
        {error && <p role="alert">{error}</p>}
        {msg && <p role="alert">{msg}</p>}
        {!s && !error && <p role="status">正在核对派发和任务去向…</p>}
        {s && (
          <>
            <Coverage s={s} />
            <div className="co-heading">
              <h1>{tab === 0 ? '先处理什么' : '核对协作过程'}</h1>
              <span>截至 {stamp(s.asOf)} · 本地诊断</span>
            </div>
            {!items.length && <p>{reason(s)}</p>}
            {current && !item && <p role="alert">原事项已变化或不在当前页，请核对范围后重新选择。</p>}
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
                    <div hidden={tab !== 0}>
                      <Review item={item} s={s} scope={scope} open={() => setTab(1)} />
                    </div>
                    {tab !== 0 && <Flow item={item} s={s} inspect={inspect} />}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
      {tab === 2 && <SequenceView key={fixed?.snapshotId ?? 'free'} fixed={fixed} initialScope={scope} />}
    </div>
  )
}
