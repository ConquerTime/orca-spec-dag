import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  ComparisonDelta,
  ComparisonGroupFilter,
  ComparisonGroupInput,
  ComparisonGroupResult,
  ComparisonPayload,
  ComparisonStrategy,
  OverviewPayload,
  StepCategory
} from '../../../../plugin/src/protocol'
import { rpc } from '../../bridge/orcaBridge'
import { fmtDurLong, fmtTok } from '../../lib/format'
import { dashboardActions } from '../../store/useDashboardStore'
import { Icon } from '../icons/Icon'

type WindowPreset = 'all' | '1h' | '7d' | '30d' | 'custom'

type GroupDraft = {
  label: string
  windowPreset: WindowPreset
  customStart: string
  customEnd: string
  models: string[]
  agents: string[]
  strategies: ComparisonStrategy[]
  taskTypes: StepCategory[]
  taskKeys: string[]
}

const WINDOW_LABELS: Array<[WindowPreset, string]> = [
  ['all', '全部时间'],
  ['1h', '最近 1 小时'],
  ['7d', '最近 7 天'],
  ['30d', '最近 30 天'],
  ['custom', '自定义时段']
]

const STRATEGY_LABELS: Record<ComparisonStrategy, string> = {
  single_pass: '单派发直通',
  multi_dispatch: '多派发推进',
  retry_rework: '重试/返工修复',
  sync_collaboration: '协作同步',
  no_dispatch: '未派发',
  unknown: '未知'
}

const METRIC_LABELS: Record<string, string> = {
  durationMedian: '实际历时中位数',
  durationP90: '实际历时 P90',
  dispatchSumMedian: '累计派发中位数',
  dispatchSumP90: '累计派发 P90',
  tokensMedian: 'Token 中位数',
  tokensP90: 'Token P90',
  firstPass: '一次通过',
  failedRate: '失败率',
  reworkRate: '返工率',
  reopenRate: '重开率',
  failedCount: '失败数',
  reworkCount: '返工数',
  reopenCount: '重开数',
  incompleteCount: '未完成样本'
}

function defaultDraft(label: string): GroupDraft {
  return {
    label,
    windowPreset: 'all',
    customStart: '',
    customEnd: '',
    models: [],
    agents: [],
    strategies: [],
    taskTypes: [],
    taskKeys: []
  }
}

function parseLocalInput(value: string): number | null {
  if (!value.trim()) return null
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? Math.round(ms / 1000) : null
}

function toLocalInput(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return ''
  const d = new Date(sec * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function draftFromGroup(group: ComparisonGroupResult): GroupDraft {
  const f = group.filter
  const hasWindow = f.windowStart !== null || f.windowEnd !== null
  return {
    label: group.label,
    windowPreset: hasWindow ? 'custom' : 'all',
    customStart: toLocalInput(f.windowStart),
    customEnd: toLocalInput(f.windowEnd),
    models: [...f.models],
    agents: [...f.agents],
    strategies: [...f.strategies],
    taskTypes: [...f.taskTypes],
    taskKeys: [...f.taskKeys]
  }
}

function windowForDraft(draft: GroupDraft, asOf: number): { start: number | null; end: number | null } {
  if (draft.windowPreset === '1h') return { start: asOf - 3600, end: asOf }
  if (draft.windowPreset === '7d') return { start: asOf - 7 * 86400, end: asOf }
  if (draft.windowPreset === '30d') return { start: asOf - 30 * 86400, end: asOf }
  if (draft.windowPreset === 'custom') {
    return { start: parseLocalInput(draft.customStart), end: parseLocalInput(draft.customEnd) }
  }
  return { start: null, end: null }
}

function filterForDraft(draft: GroupDraft, asOf: number): ComparisonGroupFilter {
  const win = windowForDraft(draft, asOf)
  return {
    windowStart: win.start,
    windowEnd: win.end,
    models: draft.models,
    agents: draft.agents,
    strategies: draft.strategies,
    taskKeys: draft.taskKeys,
    taskTypes: draft.taskTypes
  }
}

function groupInputForDraft(draft: GroupDraft, asOf: number): ComparisonGroupInput {
  return { label: draft.label.trim() || '未命名组', filter: filterForDraft(draft, asOf) }
}

function signed(n: number | null): string {
  if (n === null) return '—'
  return `${n > 0 ? '+' : ''}${n}`
}

function fmtPctCell(pct: number | null, numerator: number, denominator: number): string {
  return pct === null ? `— · ${numerator}/${denominator}` : `${pct}% · ${numerator}/${denominator}`
}

function toggleInList<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((x) => x !== value) : [...list, value]
}

function deltaText(d: ComparisonDelta | undefined): string {
  if (!d) return '—'
  if (d.kind === 'pct_change') {
    if (d.deltaPct !== null) {
      return `百分比变化 ${signed(d.deltaPct)}%（绝对变化 ${signed(d.absoluteDelta)}）`
    }
    return `${d.note || '不给百分比变化'}（绝对变化 ${signed(d.absoluteDelta)}）`
  }
  if (d.kind === 'pp_diff') {
    if (d.deltaPp !== null) return `百分点差 ${signed(d.deltaPp)} 个百分点`
    return d.note || '不给百分点差'
  }
  return `变化 ${signed(d.delta)}`
}

function GroupEditor({
  keyName,
  draft,
  payload,
  onChange
}: {
  keyName: 'A' | 'B'
  draft: GroupDraft
  payload: ComparisonPayload | null
  onChange: (next: GroupDraft) => void
}) {
  const available = payload?.available
  return (
    <div className="ov-compare-editor" data-ov-compare-editor={keyName}>
      <div className="ov-compare-editor-head">
        <span className="tag tag-neutral">{keyName} 组</span>
        <input
          className="search-input ov-compare-label"
          type="text"
          aria-label={`${keyName} 组名称`}
          data-ov-compare-label={keyName}
          value={draft.label}
          maxLength={40}
          onChange={(e) => onChange({ ...draft, label: e.target.value })}
        />
        <select
          className="ov-compare-select"
          aria-label={`${keyName} 组时段`}
          data-ov-compare-window={keyName}
          value={draft.windowPreset}
          onChange={(e) => onChange({ ...draft, windowPreset: e.target.value as WindowPreset })}
        >
          {WINDOW_LABELS.map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </select>
      </div>
      {draft.windowPreset === 'custom' ? (
        <div className="ov-compare-custom">
          <label>
            开始
            <input
              type="datetime-local"
              data-ov-compare-start={keyName}
              value={draft.customStart}
              onChange={(e) => onChange({ ...draft, customStart: e.target.value })}
            />
          </label>
          <label>
            结束（不含）
            <input
              type="datetime-local"
              data-ov-compare-end={keyName}
              value={draft.customEnd}
              onChange={(e) => onChange({ ...draft, customEnd: e.target.value })}
            />
          </label>
        </div>
      ) : null}
      <div className="ov-compare-facets">
        <div className="ov-compare-facet">
          <span className="ov-compare-facet-k">模型</span>
          <div className="ov-compare-chips">
            {(available?.models.length ?? 0) === 0 ? <span className="ov-compare-muted">暂无可选</span> : null}
            {available?.models.map((m) => (
              <button
                key={m}
                type="button"
                className={`ov-chip${draft.models.includes(m) ? ' active' : ''}`}
                data-ov-compare-model={m}
                onClick={() => onChange({ ...draft, models: toggleInList(draft.models, m) })}
              >
                {m}
              </button>
            ))}
          </div>
        </div>
        <div className="ov-compare-facet">
          <span className="ov-compare-facet-k">Agent</span>
          <div className="ov-compare-chips">
            {(available?.agents.length ?? 0) === 0 ? <span className="ov-compare-muted">暂无可选</span> : null}
            {available?.agents.map((a) => (
              <button
                key={a}
                type="button"
                className={`ov-chip${draft.agents.includes(a) ? ' active' : ''}`}
                data-ov-compare-agent={a}
                onClick={() => onChange({ ...draft, agents: toggleInList(draft.agents, a) })}
              >
                {a}
              </button>
            ))}
          </div>
        </div>
        <div className="ov-compare-facet">
          <span className="ov-compare-facet-k">编排策略</span>
          <div className="ov-compare-chips">
            {(available?.strategies ?? []).map((s) => (
              <button
                key={s.value}
                type="button"
                className={`ov-chip${draft.strategies.includes(s.value) ? ' active' : ''}`}
                data-ov-compare-strategy={s.value}
                onClick={() => onChange({ ...draft, strategies: toggleInList(draft.strategies, s.value) })}
              >
                {s.label}
              </button>
            ))}
          </div>
        </div>
        {(available?.taskTypes.length ?? 0) > 0 ? (
          <div className="ov-compare-facet">
            <span className="ov-compare-facet-k">任务类型</span>
            <div className="ov-compare-chips">
              {available?.taskTypes.map((t) => (
                <button
                  key={t.value}
                  type="button"
                  className={`ov-chip${draft.taskTypes.includes(t.value) ? ' active' : ''}`}
                  data-ov-compare-task-type={t.value}
                  onClick={() => onChange({ ...draft, taskTypes: toggleInList(draft.taskTypes, t.value) })}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </div>
      <details className="ov-compare-task-picker">
        <summary>
          多选任务（{draft.taskKeys.length > 0 ? `已选 ${draft.taskKeys.length}` : '未限定'} · 共 {available?.tasks.length ?? 0} 个）
        </summary>
        <div className="ov-compare-task-list">
          {(available?.tasks ?? []).map((t) => (
            <label key={t.taskKey} className="ov-compare-task-row">
              <input
                type="checkbox"
                data-ov-compare-task={`${keyName}:${t.taskKey}`}
                checked={draft.taskKeys.includes(t.taskKey)}
                onChange={() => onChange({ ...draft, taskKeys: toggleInList(draft.taskKeys, t.taskKey) })}
              />
              <span className="ov-compare-task-title">{t.title}</span>
              <span className="ov-compare-muted">
                {t.taskKey} · {t.taskTypeLabel} · {t.status}
              </span>
            </label>
          ))}
        </div>
      </details>
      <button
        type="button"
        className="ov-btn subtle"
        data-ov-compare-clear={keyName}
        onClick={() =>
          onChange({ ...defaultDraft(draft.label), windowPreset: draft.windowPreset, customStart: draft.customStart, customEnd: draft.customEnd })
        }
      >
        清空 {keyName} 组筛选
      </button>
    </div>
  )
}

function GroupResultCard({ group }: { group: ComparisonGroupResult }) {
  const [open, setOpen] = useState(false)
  const reopenPct = group.reopen.rate?.pct ?? null
  return (
    <div className="ov-compare-card" data-ov-compare-group={group.key}>
      <div className="ov-compare-card-head">
        <span className="tag tag-neutral">{group.key} 组</span>
        <strong>{group.label}</strong>
        <span className="ov-compare-muted">{group.scopeLabel}</span>
      </div>
      <ul className="ov-compare-filters" data-ov-compare-filters={group.key}>
        {group.filterDescriptions.map((d, i) => (
          <li key={i}>{d}</li>
        ))}
      </ul>
      <div className="ov-compare-tags">
        <span className="tag tag-neutral" data-ov-compare-samples-count={group.key}>
          样本 {group.sampleCount}
        </span>
        <span className="tag tag-neutral">纳入 {group.includedCount}</span>
        <span className={`tag ${group.incompleteCount > 0 ? 'tag-orange' : 'tag-neutral'}`} data-ov-compare-incomplete={group.key}>
          未完成 {group.incompleteCount}
        </span>
        <span className={`tag ${group.excludedCount > 0 ? 'tag-orange' : 'tag-neutral'}`} data-ov-compare-excluded={group.key}>
          排除/缺失 {group.excludedCount}
        </span>
      </div>
      <div className="ov-compare-metrics" data-ov-compare-metrics={group.key}>
        <div className="ov-compare-metric">
          <span className="k">实际历时中位数</span>
          <span className="v" data-ov-compare-value={`${group.key}:durationMedian`}>
            {fmtDurLong(group.durationSec.median)}
          </span>
          {group.readyWait && (
            <span className="s">
              {group.readyWait.count
                ? '就绪至首派中位 ' +
                  fmtDurLong(group.readyWait.median) +
                  ' · P90 ' +
                  fmtDurLong(group.readyWait.p90) +
                  ' · n=' +
                  group.readyWait.count
                : '就绪至首派未知，缺少时间证据'}
            </span>
          )}
          <span className="s">
            P90 {fmtDurLong(group.durationSec.p90)} · n={group.durationSec.count}
          </span>
          <span className="s" data-ov-compare-value={`${group.key}:dispatchSumMedian`}>
            累计派发中位 {fmtDurLong(group.dispatchSumSec.median)} · P90 {fmtDurLong(group.dispatchSumSec.p90)}
          </span>
        </div>
        <div className="ov-compare-metric">
          <span className="k">Token 中位数（按事件裁剪）</span>
          <span className="v" data-ov-compare-value={`${group.key}:tokensMedian`}>
            {fmtTok(group.tokens.median)}
          </span>
          <span className="s">P90 {fmtTok(group.tokens.p90)} · n={group.tokens.count}</span>
        </div>
        <div className="ov-compare-metric" title={group.firstPass.note || undefined}>
          <span className="k">一次通过（业务单元）</span>
          <span className="v" data-ov-compare-value={`${group.key}:firstPass`}>
            {group.firstPass.pct === null ? '未知' : fmtPctCell(group.firstPass.pct, group.firstPass.numerator, group.firstPass.denominator)}
          </span>
          <span className="s">
            可确认 {group.firstPass.numerator}/{group.firstPass.denominator} · 未知单元 {group.firstPassUnknownUnits}
          </span>
          {group.firstPass.note ? <span className="s">{group.firstPass.note}</span> : null}
        </div>
        <div className="ov-compare-metric">
          <span className="k">失败（终态任务）</span>
          <span className="v" data-ov-compare-value={`${group.key}:failedRate`}>
            {fmtPctCell(group.failed.rate.pct, group.failed.count, group.qualityTaskCount)}
          </span>
          <span className="s">失败派发 {group.failedDispatches} · 不因缺用量隐藏失败</span>
        </div>
        <div className="ov-compare-metric">
          <span className="k">返工（已确认派发）</span>
          <span className="v" data-ov-compare-value={`${group.key}:reworkRate`}>
            {fmtPctCell(group.rework.rate.pct, group.rework.count, group.qualityTaskCount)}
          </span>
          <span className="s">仅按确认返工派发，不因多次派发整项判返工</span>
        </div>
        <div className="ov-compare-metric">
          <span className="k">重开（业务单元）</span>
          <span className="v" data-ov-compare-value={`${group.key}:reopenRate`} title={group.reopen.note}>
            {reopenPct !== null ? `${reopenPct}% · ${group.reopen.reopened}/${group.reopen.recorded}` : '未知'}
          </span>
          <span className="s">{group.reopen.note}</span>
        </div>
      </div>
      {group.limits.length > 0 ? (
        <ul className="ov-peer-limits" data-ov-compare-limits={group.key}>
          {group.limits.map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      ) : null}
      {group.missingReasons.length > 0 ? <div className="ov-compare-muted">缺失：{group.missingReasons.join('；')}</div> : null}
      <button className="ov-btn subtle" type="button" data-ov-compare-samples-toggle={group.key} onClick={() => setOpen((v) => !v)}>
        {open ? '收起样本' : `核查样本（${group.samples.length}）`}
      </button>
      {open ? (
        <div className="ov-compare-sample-list" data-ov-compare-samples={group.key}>
          {group.samples.length === 0 ? <div className="ov-compare-muted">当前筛选下没有样本</div> : null}
          {group.samples.map((s) => (
            <div
              key={s.taskKey}
              className={`ov-compare-sample${s.included ? '' : ' excluded'}`}
              data-ov-compare-sample={s.taskKey}
              data-ov-compare-included={s.included ? '1' : '0'}
            >
              <span className="ov-compare-sample-title">{s.title}</span>
              <span className="ov-compare-muted">
                {s.taskKey} · {s.taskTypeLabel} · 依赖 {s.depsCount}
              </span>
              <span>
                实际历时 {fmtDurLong(s.durationSec)} · 累计派发 {fmtDurLong(s.dispatchSumSec)} · {s.tokens !== null ? fmtTok(s.tokens) : '未知'} Token ·{' '}
                {s.models.join('、') || '模型未知'} / {s.agents.join('、') || 'Agent 未知'} · {s.strategyLabel}
              </span>
              <span className="ov-compare-sample-flags">
                {s.incomplete ? <span className="tag tag-orange">未完成</span> : null}
                {s.failed ? <span className="tag tag-failed">失败</span> : null}
                {s.rework ? <span className="tag tag-orange">返工</span> : null}
                {s.firstPass === null ? (
                  <span className="tag tag-orange">一次通过未知：{s.firstPassReason}</span>
                ) : s.firstPass ? (
                  <span className="tag tag-completed">一次通过</span>
                ) : (
                  <span className="tag tag-neutral">{s.firstPassReason}</span>
                )}
                {s.reopened === null ? <span className="tag tag-neutral" title={s.reopenNote}>重开未知</span> : null}
                {!s.included ? (
                  <span className="tag tag-orange">排除：{s.exclusionReasons.join('、') || '未知原因'}</span>
                ) : (
                  <span className="tag tag-neutral">纳入</span>
                )}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

type CompareSource = Pick<OverviewPayload, 'entityKind' | 'botName' | 'projectKey' | 'timezone' | 'range' | 'asOf'>
export default function OverviewComparisonSection({
  ov,
  active,
  collaboration
}: {
  ov: CompareSource
  active: boolean
  collaboration?: import('../../../../plugin/src/protocol').CollaborationRef
}) {
  const [draftA, setDraftA] = useState<GroupDraft>(() => defaultDraft('优化前'))
  const [draftB, setDraftB] = useState<GroupDraft>(() => defaultDraft('优化后'))
  const [payload, setPayload] = useState<ComparisonPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const hydratedRef = useRef(false)
  const requested = useRef<CompareSource | null>(null)

  const entity = useMemo(
    () => ({
      entityKind: ov.entityKind,
      botName: ov.entityKind === 'bot' ? ov.botName ?? undefined : undefined,
      projectKey: ov.entityKind === 'project' ? ov.projectKey ?? undefined : undefined,
      timezone: ov.timezone
    }),
    [ov.entityKind, ov.botName, ov.projectKey, ov.timezone]
  )

  async function load(draftAInput: GroupDraft, draftBInput: GroupDraft) {
    setLoading(true)
    setError(null)
    try {
      const res = await rpc('comparison.load', {
        ...entity,
        collaboration,
        groupA: groupInputForDraft(draftAInput, ov.asOf),
        groupB: groupInputForDraft(draftBInput, ov.asOf)
      })
      setPayload(res)
      if (!hydratedRef.current) {
        hydratedRef.current = true
        // 离线预览/外部载入的数据以响应中的筛选条件回填编辑区，保证“所见筛选”与结果一致。
        setDraftA(draftFromGroup(res.groups.A))
        setDraftB(draftFromGroup(res.groups.B))
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    // 切换页签保留草稿，同一份总览只在首次打开对比时自动查询。
    if (!active || requested.current === ov) return
    requested.current = ov
    void load(draftA, draftB)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, ov])

  if (!active) return null

  function openAiAnalysis() {
    if (!payload) return
    dashboardActions.openAnalysis({
      kind: 'project',
      entityKind: ov.entityKind,
      botName: ov.entityKind === 'bot' ? ov.botName : null,
      projectKey: ov.entityKind === 'project' ? ov.projectKey : null,
      range: ov.range,
      timezone: ov.timezone,
      label: `优化对比：${payload.groups.A.label} vs ${payload.groups.B.label}`,
      questionType: '自定义问题',
      question: payload.ai.question
    })
  }

  const guard = payload?.qualityGuard
  const guardBlocked = Boolean(guard && !guard.efficiencyClaimAllowed)

  return (
    <section id="ov-comparison" className="ov-section" aria-label="优化前后对比" data-ov-compare-section="1">
      <div className="ov-section-head">
        <h2 className="ov-section-title">
          <Icon name="git-compare" size={13} /> 优化前后对比
        </h2>
        <span className="tag tag-neutral">本地只读 · 不调用模型</span>
        {loading ? (
          <span className="ov-compare-muted" data-ov-compare-loading="1">
            正在计算…
          </span>
        ) : null}
      </div>
      <div className="ov-rank-meta">
        <span>选择两组任务或两个时段，并按模型、Agent、编排策略筛选；耗时、Token 与质量并列比较，百分比变化与百分点差分开展示。</span>
        {payload ? (
          <span className="tag tag-neutral" data-ov-compare-version={payload.statsVersion}>
            统计版本 {payload.statsVersion}
          </span>
        ) : null}
        {payload ? (
          <span className={`tag ${payload.pendingEvents > 0 ? 'tag-orange' : 'tag-neutral'}`} data-ov-compare-pending={payload.pendingEvents}>
            待定 {fmtTok(payload.pendingTokens)} · {payload.pendingEvents} 条（未计入）
          </span>
        ) : null}
      </div>
      <div className="ov-compare-editors">
        <GroupEditor keyName="A" draft={draftA} payload={payload} onChange={setDraftA} />
        <GroupEditor keyName="B" draft={draftB} payload={payload} onChange={setDraftB} />
      </div>
      <div className="ov-compare-apply-row">
        <button
          type="button"
          className="ov-btn"
          data-ov-compare-apply="1"
          disabled={loading}
          onClick={() => void load(draftA, draftB)}
        >
          应用对比
        </button>
        <span className="ov-compare-muted">两组筛选项均为多选；未选表示不限。时段左闭右开，按派发区间是否相交选择任务。</span>
      </div>
      {error ? (
        <div className="ov-banner ov-banner-error" role="alert" data-ov-compare-error="1">
          <Icon name="alert-triangle" size={13} />
          <span>对比加载失败：{error}</span>
        </div>
      ) : null}
      {payload ? (
        <>
          {payload.groups.A.sampleCount === 0 || payload.groups.B.sampleCount === 0 ? (
            <div className="ov-banner ov-banner-warning" data-ov-compare-empty="1">
              <Icon name="help" size={13} />
              <span>有一组在当前筛选条件下没有样本，差异仅展示缺失与限制，不作结论。</span>
            </div>
          ) : null}
          <div className="ov-compare-cards">
            <GroupResultCard group={payload.groups.A} />
            <GroupResultCard group={payload.groups.B} />
          </div>
          <div className="ov-compare-delta-wrap">
            <table className="ov-compare-delta-table" data-ov-compare-deltas="1">
              <thead>
                <tr>
                  <th>指标</th>
                  <th>{payload.groups.A.label}</th>
                  <th>{payload.groups.B.label}</th>
                  <th>差异（区分百分比变化与百分点差）</th>
                </tr>
              </thead>
              <tbody>
                {payload.deltas.map((d) => {
                  const cell = (v: number | null): string => {
                    if (v === null) return '—'
                    if (d.kind === 'pct_change') return d.unit === 'sec' ? fmtDurLong(v) : fmtTok(v)
                    if (d.kind === 'pp_diff') return `${v}%`
                    return `${v}`
                  }
                  const base = cell(d.baseline)
                  const cand = cell(d.candidate)
                  return (
                    <tr key={d.metric} data-ov-compare-delta={d.metric} data-delta-kind={d.kind}>
                      <td>{METRIC_LABELS[d.metric] ?? d.metric}</td>
                      <td>{base}</td>
                      <td>{cand}</td>
                      <td>
                        {deltaText(d)}
                        {d.note && d.kind === 'pct_change' && d.deltaPct !== null ? <span className="ov-compare-muted"> · {d.note}</span> : null}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {guard ? (
            <div className={`ov-compare-guard${guardBlocked ? ' blocked' : ''}`} data-ov-compare-guard={guard.efficiencyClaimAllowed ? 'allowed' : 'blocked'}>
              <strong>质量护栏：</strong>
              <span>{guard.note}</span>
              {guard.reasons.length > 0 ? (
                <ul>
                  {guard.reasons.map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
          <div className="ov-compare-grid">
            <div>
              <h3 className="ov-compare-subtitle">干扰因素与相关/因果边界</h3>
              <ul className="ov-compare-confounders" data-ov-compare-confounders="1">
                {payload.confounders.map((c) => (
                  <li key={c.code} data-ov-compare-confounder={c.code} data-detected={c.detected ? '1' : '0'}>
                    <span className={`tag ${c.detected ? 'tag-orange' : 'tag-neutral'}`}>{c.detected ? '检测到差异' : '已核对'}</span>{' '}
                    <strong>{c.label}</strong>：{c.message}
                  </li>
                ))}
              </ul>
              <div className="ov-compare-causality" data-ov-compare-causality="1">
                {payload.report.causalityNote}
              </div>
            </div>
            <div>
              <h3 className="ov-compare-subtitle">验证建议</h3>
              <ol className="ov-compare-suggestions" data-ov-compare-suggestions="1">
                {payload.report.verificationSuggestions.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ol>
              {!collaboration && (
                <div className="ov-compare-ai-row">
                  <button
                    type="button"
                    className="ov-btn"
                    data-ov-compare-ai="1"
                    disabled={!payload.ai.question}
                    onClick={openAiAnalysis}
                  >
                    <Icon name="zap" size={11} /> 交给 AI 解释差异与验证建议
                  </button>
                  <span className="ov-compare-muted">
                    在新原生 Chat 中解释差异；确认卡会显示范围与摘要，不代表已生成报告。
                  </span>
                </div>
              )}
              <details className="ov-compare-report">
                <summary>确定性对比报告（{payload.report.title}）</summary>
                <pre data-ov-compare-report="1">{payload.report.markdown}</pre>
              </details>
            </div>
          </div>
          <details className="ov-peer-rules" data-ov-compare-rules="1">
            <summary>筛选与统计规则（{payload.filterRules.length} 条）</summary>
            <ul>
              {payload.filterRules.map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          </details>
          <div className="ov-compare-muted">{payload.note}</div>
        </>
      ) : null}
    </section>
  )
}
