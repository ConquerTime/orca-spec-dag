import { useMemo } from 'react'
import type {
  OverviewAttention,
  OverviewHint,
  OverviewPayload,
  OverviewRankMetric,
  OverviewRanking,
  OverviewRequirement,
  PeerBenchmarkMetric,
  PeerBenchmarkRanking,
  OverviewState,
  TimelineRange
} from '../../../../plugin/src/protocol'
import { dashboardActions, useDashboardStore, type OverviewFilter } from '../../store/useDashboardStore'
import { fmtDurLong, fmtTok, timelineRangeLabel } from '../../lib/format'
import { Icon, alertIcon } from '../icons/Icon'
import AnalysisEntryButtons from '../analysis/AnalysisEntryButtons'
import OverviewComparisonSection from './OverviewComparisonSection'

const RANGES: Array<[TimelineRange, string]> = [
  ['1h', '1小时'],
  ['7d', '7天'],
  ['30d', '30天'],
  ['all', '全部']
]

const FILTERS: Array<[OverviewFilter, string]> = [
  ['all', '全部'],
  ['attention', '待人工与异常'],
  ['active', '进行中'],
  ['completed', '已完成']
]

const RANK_METRICS: Array<[OverviewRankMetric, string]> = [
  ['duration', '历时'],
  ['tokens', 'Token'],
  ['rework', '返工'],
  ['wait', '等待'],
  ['coordinator', '协调开销'],
  ['repeated', '重复调用']
]

const PEER_MODES: Array<[PeerBenchmarkMetric, string]> = [
  ['absolute', '绝对消耗'],
  ['deviation', '同类偏离']
]

function fmtSignedPct(v: number | null): string {
  if (v === null) return '—'
  return `${v > 0 ? '+' : ''}${v}%`
}

function fmtRankValue(ranking: OverviewRanking, value: number | null): string {
  if (value === null) return '未知'
  if (ranking.unit === 'sec') return fmtDurLong(value)
  if (ranking.unit === 'tokens') return fmtTok(value)
  return `${value} 次`
}

const STATE_LABEL: Record<OverviewState, string> = {
  loading: '加载中',
  ready: '本地数据就绪',
  empty: '空项目',
  partial_coverage: '部分覆盖',
  no_logs: '无日志',
  offline_cache: '离线缓存'
}

function hintIcon(kind: OverviewHint['kind']): string {
  switch (kind) {
    case 'pending_human':
      return 'hand'
    case 'anomaly':
      return 'alert-triangle'
    case 'rework':
      return 'flame'
    case 'token_top':
      return 'target'
    case 'coverage':
      return 'help'
    case 'offline_cache':
      return 'history'
    case 'no_activity':
      return 'clock'
    case 'empty':
      return 'circle-dashed'
    case 'local_mode':
      return 'layers'
    default:
      return 'help'
  }
}

function coverageLabel(state: OverviewRequirement['coverageState']): string {
  switch (state) {
    case 'complete':
      return '日志完整'
    case 'partial':
      return '部分覆盖'
    case 'no_logs':
      return '无日志'
    default:
      return '无执行日志'
  }
}

function requirementMatchesFilter(req: OverviewRequirement, filter: OverviewFilter): boolean {
  const isComplete = req.counts.total > 0 && req.counts.completed >= req.counts.total
  if (filter === 'attention') {
    return (
      req.pendingHuman ||
      req.anomalyCount > 0 ||
      req.coverageState === 'no_logs' ||
      req.coverageState === 'partial'
    )
  }
  if (filter === 'active') {
    return (
      req.counts.inProgress > 0 ||
      req.counts.ready > 0 ||
      req.counts.failed > 0 ||
      req.counts.blocked > 0 ||
      (!isComplete && req.counts.total > 0)
    )
  }
  if (filter === 'completed') {
    return !req.pendingHuman && req.anomalyCount === 0 && isComplete
  }
  return true
}

function requirementMatchesSearch(req: OverviewRequirement, search: string): boolean {
  if (!search) return true
  const q = search.toLowerCase()
  const hay = [
    req.specKey,
    req.title,
    req.shortLabel,
    req.parentIssueNumber ? `#${req.parentIssueNumber}` : '',
    req.currentRunId || '',
    req.historicalRunIds.join(' '),
    req.pendingHumanReasons.join(' '),
    req.anomalies.map((a) => `${a.kind} ${a.summary}`).join(' ')
  ]
    .join(' ')
    .toLowerCase()
  return hay.includes(q)
}

function severityClass(severity: number | string): string {
  if (severity === 'P0') return 'ov-sev-p0'
  if (severity === 'P1') return 'ov-sev-p1'
  return 'ov-sev-p2'
}

function OverviewAttentionList({ items }: { items: OverviewAttention[] }) {
  return (
    <section id="ov-attention" className="ov-section" aria-label="待人工与可查证异常">
      <div className="ov-section-head">
        <h2 className="ov-section-title">
          <Icon name="alert-triangle" size={13} /> 待人工与可查证异常
        </h2>
        <span className={`tag ${items.length ? 'tag-failed' : 'tag-completed'}`}>{items.length}</span>
      </div>
      {items.length === 0 ? (
        <div className="ov-empty-inline">
          <Icon name="check-circle" size={12} /> 暂无待人工事项或可查证异常
        </div>
      ) : (
        <div className="ov-attention-list">
          {items.map((a) => {
            const canAnalyze = Boolean(a.specKey || a.runId)
            return (
              <div
                key={a.id}
                className={`ov-attention-item ${severityClass(a.severity)}`}
                data-ov-attention-row={a.id}
                data-ov-pending-human={a.pendingHuman ? '1' : '0'}
              >
                <button
                  className="ov-attention-main"
                  data-ov-attention={a.id}
                  type="button"
                  title={`${a.tooltip} · 点击直达证据`}
                  onClick={() => void dashboardActions.handleOverviewAttention(a)}
                >
                  <span className="ov-attn-sev">{a.severity}</span>
                  <span className="ov-attn-ico">
                    <Icon name={alertIcon(a.kind)} size={12} />
                  </span>
                  <span className="ov-attn-anchor">{a.anchor}</span>
                  <span className="ov-attn-summary">{a.summary}</span>
                  {a.pendingHuman ? (
                    <span className="tag tag-ready">
                      <Icon name="hand" size={10} /> 待人工
                    </span>
                  ) : null}
                  <span className="ov-attn-go">
                    <Icon name={a.specKey || a.runId ? 'chevron-right' : a.url ? 'external-link' : 'arrow-up-right'} size={11} />
                  </span>
                </button>
                <span className="ov-attention-actions">
                  <button
                    className="ov-attention-action"
                    data-ov-attention-evidence={a.id}
                    type="button"
                    title="直达对应任务或 Run 证据"
                    onClick={() => void dashboardActions.handleOverviewAttention(a)}
                  >
                    直达证据
                  </button>
                  {canAnalyze ? (
                    <button
                      className="ov-attention-action analyze"
                      data-ov-attention-analyze={a.id}
                      type="button"
                      title="把该异常固定为专项问题并发起独立 AI 分析"
                      onClick={() => dashboardActions.openOverviewAnomalyAnalysis(a)}
                    >
                      <Icon name="bot" size={10} /> 专项分析
                    </button>
                  ) : null}
                </span>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}

function OverviewRankingSection({ ov }: { ov: OverviewPayload }) {
  const state = useDashboardStore()
  const ranking = ov.rankings?.[state.overviewRankMetric] ?? null
  if (!ranking) return null
  return (
    <section id="ov-ranking" className="ov-section" aria-label="项目排行">
      <div className="ov-section-head">
        <h2 className="ov-section-title">
          <Icon name="target" size={13} /> 项目排行
        </h2>
        <div className="seg-switch" role="group" aria-label="排行指标">
          {RANK_METRICS.map(([metric, label]) => (
            <button
              key={metric}
              className={`seg-btn${state.overviewRankMetric === metric ? ' active' : ''}`}
              data-ov-rank-metric={metric}
              type="button"
              onClick={() => dashboardActions.setOverviewRankMetric(metric)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="ov-rank-meta">
        <span data-ov-rank-scope="1">{ranking.scopeLabel}</span>
        <span data-ov-rank-scope-note="1">{ranking.scopeNote}</span>
        <span data-ov-rank-note="1">{ranking.note}</span>
        <span className={`tag ${ranking.unknownCount > 0 ? 'tag-orange' : 'tag-neutral'}`} data-ov-rank-unknown={ranking.unknownCount}>
          未知 {ranking.unknownCount}
        </span>
        {ranking.partialCount > 0 ? (
          <span className="tag tag-orange" data-ov-rank-partial={ranking.partialCount}>
            部分 / 线索 {ranking.partialCount}
          </span>
        ) : null}
      </div>
      {ranking.items.length === 0 ? (
        <div className="ov-empty-inline">当前项目暂无需求可排行</div>
      ) : (
        <div className="ov-rank-list" role="list" aria-label={`${ranking.label} 排行`}>
          {ranking.items.map((item) => (
            <button
              key={item.specKey}
              className="ov-rank-row"
              data-ov-rank-item={item.specKey}
              data-ov-rank-unknown={item.unknown ? '1' : '0'}
              type="button"
              title={item.note || `查看 ${item.shortLabel} 详情`}
              onClick={() => void dashboardActions.openRequirementDetail(item.specKey)}
            >
              <span className="ov-rank-pos">{item.rank !== null ? `#${item.rank}` : '—'}</span>
              <span className="dot-sm" style={{ background: item.color }} />
              <span className="ov-rank-name">{item.shortLabel}</span>
              <span className="ov-rank-value">{item.unknown ? '未知' : fmtRankValue(ranking, item.value)}</span>
              {item.basis ? <span className="ov-rank-basis">{item.basis}</span> : null}
              {item.unknown ? (
                <span className="tag tag-orange">未知</span>
              ) : item.partial ? (
                <span className="tag tag-orange">部分 / 线索</span>
              ) : null}
              {item.note ? <span className="ov-rank-item-note">{item.note}</span> : null}
            </button>
          ))}
        </div>
      )}
    </section>
  )
}

function OverviewPeerBenchmarkSection({ ov }: { ov: OverviewPayload }) {
  const state = useDashboardStore()
  const pb = ov.peerBenchmarks
  if (!pb) return null
  const mode = state.overviewPeerMetric
  const ranking: PeerBenchmarkRanking = mode === 'deviation' ? pb.deviation : pb.absolute
  const groupByKey = new Map(pb.groups.map((g) => [g.key, g]))
  return (
    <section id="ov-peer-benchmark" className="ov-section" aria-label="同类基准排行">
      <div className="ov-section-head">
        <h2 className="ov-section-title">
          <Icon name="target" size={13} /> 同类基准排行
        </h2>
        <div className="seg-switch" role="group" aria-label="基准排行口径">
          {PEER_MODES.map(([m, label]) => (
            <button
              key={m}
              className={`seg-btn${mode === m ? ' active' : ''}`}
              data-ov-peer-metric={m}
              type="button"
              onClick={() => dashboardActions.setOverviewPeerMetric(m)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="ov-rank-meta">
        <span data-ov-peer-scope="1">{pb.scopeLabel}</span>
        <span>{ranking.scopeNote}</span>
        <span>{ranking.note}</span>
        <span className="tag tag-neutral" data-ov-peer-version={pb.statsVersion}>
          统计版本 {pb.statsVersion}
        </span>
        <span className="tag tag-neutral" data-ov-peer-min-samples={pb.minSamples}>
          最低样本 {pb.minSamples}
        </span>
        <span className="tag tag-orange" data-ov-peer-pending={pb.pendingEvents}>
          待定 {fmtTok(pb.pendingTokens)} · {pb.pendingEvents} 条（未计入）
        </span>
        <span className={`tag ${ranking.unknownCount > 0 ? 'tag-orange' : 'tag-neutral'}`} data-ov-peer-unknown={ranking.unknownCount}>
          未知 {ranking.unknownCount}
        </span>
        {mode === 'deviation' ? (
          <span className="tag tag-orange" data-ov-peer-limited={ranking.limitedCount}>
            受限 {ranking.limitedCount}
          </span>
        ) : null}
        {ranking.partialCount > 0 ? (
          <span className="tag tag-orange" data-ov-peer-partial={ranking.partialCount}>
            部分 {ranking.partialCount}
          </span>
        ) : null}
      </div>
      <details className="ov-peer-rules" data-ov-peer-rules="1">
        <summary>筛选规则与统计版本（{pb.filterRules.length} 条）</summary>
        <ul>
          {pb.filterRules.map((rule, idx) => (
            <li key={idx}>{rule}</li>
          ))}
        </ul>
      </details>
      {pb.pendingEvents > 0 ? (
        <div className="ov-peer-pending-note" data-ov-peer-pending-note="1">
          归属待定用量 {fmtTok(pb.pendingTokens)} Token（{pb.pendingEvents} 条事件）未计入任何任务的已确认数字、中位数与 P90。
        </div>
      ) : null}
      {ranking.items.length === 0 ? (
        <div className="ov-empty-inline">当前窗口暂无任务可对照同类基准</div>
      ) : (
        <div className="ov-rank-list" role="list" aria-label={`${ranking.label}排行`}>
          {ranking.items.map((item) => {
            const key = `${item.runId}::${item.taskId}`
            const group = groupByKey.get(item.groupKey) ?? null
            const expanded = state.overviewPeerSampleKey === key && Boolean(group)
            const valueText = item.unknown
              ? '未知'
              : mode === 'deviation'
                ? item.deviationPct === null
                  ? '受限'
                  : fmtSignedPct(item.deviationPct)
                : fmtTok(item.tokens)
            return (
              <div key={key} className="ov-peer-item" data-ov-peer-item={item.taskId} data-ov-peer-type={item.taskType}>
                <div className="ov-peer-row">
                  <span className="ov-rank-pos">{item.rank !== null ? `#${item.rank}` : '—'}</span>
                  <span className="ov-peer-title" title={item.title}>
                    {item.title}
                  </span>
                  <span className="tag tag-neutral" data-ov-peer-item-type={item.taskType}>
                    {item.taskTypeLabel}
                  </span>
                  <span className={`ov-rank-value${item.unknown || item.limited ? ' limited' : ''}`} data-ov-peer-value={item.taskId}>
                    {valueText}
                  </span>
                  {item.specLabel ? <span className="ov-peer-spec">{item.specLabel}</span> : null}
                </div>
                <div className="ov-peer-stats" data-ov-peer-stats={item.taskId}>
                  <span>中位数 {item.median !== null ? fmtTok(item.median) : '—'}</span>
                  <span>P90 {item.p90 !== null ? fmtTok(item.p90) : '—'}</span>
                  <span>样本 {item.sampleCount}</span>
                  <span>缺失 {item.missingCount}</span>
                  {item.tokensPartial ? <span className="tag tag-orange">部分</span> : null}
                  {item.unknown ? <span className="tag tag-orange">未知</span> : null}
                  {mode === 'deviation' && item.limited ? <span className="tag tag-orange">受限 · 不计算百分比</span> : null}
                  {mode === 'deviation' && item.aboveP90 ? (
                    <span className="tag tag-orange" title="仅描述高于同类型 P90，不构成异常判定">
                      高于 P90（线索）
                    </span>
                  ) : null}
                  {group ? (
                    <button
                      className="ov-btn subtle"
                      type="button"
                      data-ov-peer-sample-toggle={item.taskId}
                      onClick={() => dashboardActions.toggleOverviewPeerSample(key)}
                    >
                      {expanded ? '收起样本' : `核查样本 (${group.samples.length})`}
                    </button>
                  ) : null}
                </div>
                {mode === 'deviation' && item.limits.length > 0 && (item.limited || item.unknown) ? (
                  <ul className="ov-peer-limits" data-ov-peer-limits={item.taskId}>
                    {item.limits.map((limit, idx) => (
                      <li key={idx}>{limit}</li>
                    ))}
                  </ul>
                ) : null}
                {mode === 'deviation' && item.note ? <div className="ov-peer-item-note">{item.note}</div> : null}
                {expanded && group ? (
                  <div className="ov-peer-samples" data-ov-peer-samples={item.taskId}>
                    <div className="ov-peer-samples-head">
                      基线样本 · {group.scopeLabel} · n={group.sampleCount} · 缺失 {group.missingCount} · 模型{' '}
                      {group.models.length > 0 ? group.models.join('、') : '未知'}
                    </div>
                    {group.limits.length > 0 ? (
                      <ul className="ov-peer-limits">
                        {group.limits.map((limit, idx) => (
                          <li key={idx}>{limit}</li>
                        ))}
                      </ul>
                    ) : null}
                    <div className="ov-peer-sample-list">
                      {group.samples.map((s) => (
                        <div
                          key={`${s.runId}::${s.taskId}`}
                          className={`ov-peer-sample${s.included ? '' : ' excluded'}`}
                          data-ov-peer-sample={s.taskId}
                          data-ov-peer-included={s.included ? '1' : '0'}
                        >
                          <span className="ov-peer-sample-title">{s.title}</span>
                          <span>
                            {s.specLabel || s.specKey || '—'} · {s.runId} · {s.taskId}
                          </span>
                          <span className="ov-peer-sample-tokens">{s.tokens !== null ? fmtTok(s.tokens) : '未知'}</span>
                          <span>{s.included ? '纳入基线' : `已排除：${s.exclusionNote || s.exclusionReason || '不可比'}`}</span>
                          <span>
                            完成条件 {s.completionCondition} · 模型 {s.model || '未知'} · 版本 {s.statsVersion}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}

function OverviewHints({ hints }: { hints: OverviewHint[] }) {
  if (hints.length === 0) return null
  return (
    <section id="ov-hints" className="ov-section" aria-label="本地事实提示">
      <div className="ov-section-head">
        <h2 className="ov-section-title">
          <Icon name="zap" size={13} /> 本地事实提示
        </h2>
        <span className="tag tag-neutral">仅本地事实 · 不调用模型</span>
      </div>
      <div className="ov-hints-grid">
        {hints.map((h) => {
          const clickable = Boolean(h.specKey)
          return (
            <button
              key={h.id}
              className={`ov-hint ov-hint-${h.severity}${clickable ? ' clickable' : ''}`}
              data-ov-hint={h.kind}
              type="button"
              disabled={!clickable}
              title={h.detail}
              onClick={() => dashboardActions.openOverviewHint(h)}
            >
              <span className="ov-hint-ico">
                <Icon name={hintIcon(h.kind)} size={12} />
              </span>
              <span className="ov-hint-body">
                <span className="ov-hint-text">{h.text}</span>
                <span className="ov-hint-detail">{h.detail}</span>
              </span>
            </button>
          )
        })}
      </div>
    </section>
  )
}

function ProgressBar({ req }: { req: OverviewRequirement }) {
  const c = req.counts
  return (
    <div className="prog-bar ov-req-progress">
      <div className="pb-done" style={{ width: `${c.total ? ((c.completed / c.total) * 100).toFixed(1) : 0}%` }} />
      <div className="pb-prog" style={{ width: `${c.total ? ((c.inProgress / c.total) * 100).toFixed(1) : 0}%` }} />
      <div
        className="pb-bad"
        style={{ width: `${c.total ? (((c.failed + c.blocked) / c.total) * 100).toFixed(1) : 0}%` }}
      />
      <div className="pb-ready" style={{ width: `${c.total ? ((c.ready / c.total) * 100).toFixed(1) : 0}%` }} />
    </div>
  )
}

function RequirementRow({ req }: { req: OverviewRequirement }) {
  const hasCoverageGap = req.coverageState === 'partial' || req.coverageState === 'no_logs'
  return (
    <div className="ov-req-row" data-ov-req={req.specKey}>
      <div className="ov-req-main">
        <div className="ov-req-top">
          <span className="dot-sm" style={{ background: req.color }} />
          <span className="ov-req-title" title={req.title}>
            {req.shortLabel}
            {req.title !== req.shortLabel ? <span className="ov-req-subtitle">{req.title}</span> : null}
          </span>
          <span className="ov-req-pct">{req.progressPct}%</span>
        </div>
        <ProgressBar req={req} />
        <div className="ov-req-tags">
          {req.pendingHuman ? (
            <span className="tag tag-ready" title={req.pendingHumanReasons.join('\n')}>
              <Icon name="hand" size={10} /> 待人工
            </span>
          ) : null}
          {req.anomalyCount > 0 ? (
            <span className="tag tag-failed" title={req.anomalies.map((a) => `${a.severity} ${a.summary}`).join('\n')}>
              <Icon name="alert-triangle" size={10} /> 异常 {req.anomalyCount}
            </span>
          ) : null}
          {hasCoverageGap ? (
            <span className="tag tag-orange">
              <Icon name="help" size={10} /> {coverageLabel(req.coverageState)}
            </span>
          ) : null}
          {req.deliveredInWindow ? (
            <span className="tag tag-completed">
              <Icon name="check-circle" size={10} /> 窗口内交付
            </span>
          ) : null}
          {req.currentRunId ? <span className="tag tag-neutral">Run {req.currentRunId.slice(0, 10)}</span> : null}
        </div>
        {req.pendingHumanReasons.length > 0 ? (
          <div className="ov-req-reasons">
            {req.pendingHumanReasons.slice(0, 2).map((r, i) => (
              <span key={i}>· {r}</span>
            ))}
          </div>
        ) : null}
      </div>
      <div className="ov-req-metrics">
        <div className="ov-metric">
          <span className="ov-metric-k">交付历时</span>
          <span className="ov-metric-v">
            {req.deliveryState === 'missing' ? '未知' : fmtDurLong(req.deliverySec)}
          </span>
        </div>
        <div className="ov-metric">
          <span className="ov-metric-k">活跃执行</span>
          <span className="ov-metric-v">{fmtDurLong(req.activeSec)}</span>
        </div>
        <div className="ov-metric">
          <span className="ov-metric-k">确认返工</span>
          <span className="ov-metric-v orange">
            {fmtDurLong(req.reworkSec)}
            {req.reworkPct !== null ? ` · ${req.reworkPct}%` : ''}
          </span>
        </div>
        <div className="ov-metric">
          <span className="ov-metric-k">Worker Token</span>
          <span className="ov-metric-v cyan">
            {fmtTok(req.workerTokens)}
            {req.turns > 0 ? ` · ${req.turns}轮` : ''}
          </span>
        </div>
        <div className="ov-metric">
          <span className="ov-metric-k">协调者估算</span>
          <span className="ov-metric-v">{fmtTok(req.coordinatorTokens)}</span>
        </div>
        <div className="ov-metric">
          <span className="ov-metric-k">返工 Token</span>
          <span className="ov-metric-v orange">
            {fmtTok(req.reworkTokens)}
            {req.reworkTokensPct !== null ? ` · ${req.reworkTokensPct}%` : ''}
          </span>
        </div>
        <div className="ov-metric">
          <span className="ov-metric-k">窗口派发</span>
          <span className="ov-metric-v">
            {req.windowDispatchCount}/{req.dispatchCount}
          </span>
        </div>
        <div className="ov-metric">
          <span className="ov-metric-k">子任务进度</span>
          <span className="ov-metric-v">
            {req.counts.completed}/{req.counts.total}
          </span>
        </div>
        <div className="ov-metric" title={req.quality.note}>
          <span className="ov-metric-k">一次通过（同口径）</span>
          <span className="ov-metric-v emerald">
            {req.quality.firstPassPct !== null
              ? `${req.quality.firstPassPct}% · ${req.quality.numerator}/${req.quality.denominator}`
              : `— · ${req.quality.numerator}/${req.quality.denominator}`}
          </span>
        </div>
      </div>
      <div className="ov-req-actions">
        <button
          className="ov-btn"
          data-ov-open-detail={req.specKey}
          type="button"
          onClick={() => void dashboardActions.openRequirementDetail(req.specKey)}
        >
          <Icon name="eye" size={11} /> 查看详情
        </button>
        <button
          className="ov-btn subtle"
          data-ov-open-graph={req.specKey}
          type="button"
          onClick={() => void dashboardActions.openSpecGraph(req.specKey)}
        >
          <Icon name="layers" size={11} /> 打开依赖图
        </button>
        {req.currentRunId ? (
          <button
            className="ov-btn subtle"
            data-ov-open-run={req.currentRunId}
            type="button"
            onClick={() => void dashboardActions.openRunFromOverview(req.currentRunId)}
          >
            <Icon name="play" size={11} /> 打开 Run
          </button>
        ) : null}
      </div>
    </div>
  )
}

export default function OverviewView() {
  const state = useDashboardStore()
  const ov = state.overview
  const dash = state.dashboard

  const entityName = ov
    ? ov.entityKind === 'project'
      ? ov.projectKey || '项目'
      : ov.botName || 'Bot'
    : state.entityKind === 'project'
      ? state.projectKey || '项目'
      : state.botName || dash?.botName || 'Bot'

  // 项目范围只由当前项目与窗口决定，不读取搜索或筛选；搜索只影响列表展示。
  const projectScope = useMemo(() => {
    if (!ov) return null
    return {
      kind: 'project' as const,
      entityKind: ov.entityKind,
      botName: ov.entityKind === 'bot' ? ov.botName : null,
      projectKey: ov.entityKind === 'project' ? ov.projectKey : null,
      range: ov.range,
      timezone: ov.timezone
    }
  }, [ov?.entityKind, ov?.botName, ov?.projectKey, ov?.range, ov?.timezone])

  const projectAnalysisLabel = useMemo(() => {
    const all = ov?.requirements ?? []
    const names = all.slice(0, 3).map((r) => r.shortLabel)
    return `项目 ${entityName} · 纳入 ${all.length} 个需求${names.length > 0 ? `：${names.join('、')}${all.length > 3 ? ' 等' : ''}` : ''}`
  }, [ov?.requirements, entityName])

  const requirements = useMemo(() => {
    if (!ov) return []
    return ov.requirements.filter(
      (req) => requirementMatchesFilter(req, state.overviewFilter) && requirementMatchesSearch(req, state.overviewSearch)
    )
  }, [ov, state.overviewFilter, state.overviewSearch])

  const trendMax = useMemo(() => {
    const trend = ov?.trend ?? []
    let tokens = 1
    let completed = 1
    let rework = 1
    for (const p of trend) {
      if (p.tokens > tokens) tokens = p.tokens
      if (p.completed > completed) completed = p.completed
      if (p.reworkSec > rework) rework = p.reworkSec
    }
    return { tokens, completed, rework }
  }, [ov])

  const isEmpty = Boolean(ov && ov.states.includes('empty'))

  return (
    <section id="overview-view" className="overview-view" aria-label="项目总览">
      <div className="ov-head">
        <div className="ov-head-title">
          <h1>项目总览</h1>
          <div className="ov-head-sub">
            <span className="entity-kind-tag">{ov?.entityKind === 'project' || state.entityKind === 'project' ? '项目' : 'Bot'}</span>
            <span className="ov-entity-name">{entityName}</span>
            {ov ? (
              <span className={`tag ${ov.githubMode === 'repo' ? 'tag-neutral' : 'tag-orange'}`}>
                {ov.githubMode === 'repo' ? ov.repo || 'GitHub' : '无 GitHub · 纯本地'}
              </span>
            ) : null}
            {ov ? <span className="ov-window-label">窗口：{timelineRangeLabel(ov.range)}</span> : null}
          </div>
        </div>
        <div className="ov-head-actions">
          {projectScope && ov && ov.requirements.length > 0 ? (
            <AnalysisEntryButtons scope={projectScope} label={projectAnalysisLabel} />
          ) : null}
          <div className="seg-switch" role="group" aria-label="总览时间窗口">
            {RANGES.map(([v, label]) => (
              <button
                key={v}
                className={`seg-btn${state.overviewRange === v ? ' active' : ''}`}
                data-ov-range={v}
                type="button"
                onClick={() => void dashboardActions.setOverviewRange(v)}
              >
                {label}
              </button>
            ))}
          </div>
          <button
            id="ov-refresh"
            className={`icon-btn${state.refreshing ? ' spin' : ''}`}
            type="button"
            title="刷新本地与 GitHub 数据（不触发模型）"
            onClick={() => void dashboardActions.refresh()}
          >
            <Icon name="refresh" size={12} />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {state.overviewError ? (
        <div className="ov-banner ov-banner-error" role="alert">
          <Icon name="alert-triangle" size={13} />
          <span>{state.overviewError}</span>
          <button className="ov-btn" type="button" onClick={() => void dashboardActions.loadDashboard(false)}>
            重试
          </button>
        </div>
      ) : null}

      {state.overviewLoading ? (
        <div className="ov-banner ov-banner-loading" data-ov-state="loading" role="status" aria-live="polite">
          <span className="spinner small" aria-hidden="true" />
          <span>正在核对本地执行、Token 与返工事实…</span>
        </div>
      ) : null}

      {!ov ? (
        <div className="ov-loading-card" data-ov-state="loading">
          {!state.overviewLoading ? (
            <>
              <Icon name="layers" size={20} />
              <div>暂无总览数据</div>
              <button className="ov-btn" type="button" onClick={() => void dashboardActions.loadDashboard(false)}>
                重新加载
              </button>
            </>
          ) : (
            <div>正在加载项目总览…</div>
          )}
        </div>
      ) : (
        <>
          {isEmpty ? (
            <div id="ov-empty" className="ov-empty-card" data-ov-state="empty">
              <Icon name="circle-dashed" size={26} />
              <div className="ov-empty-title">空项目</div>
              <div className="ov-empty-desc">{ov.emptyMessage || '当前项目暂无交付需求或本地执行记录'}</div>
              <div className="ov-empty-note">可切换 Bot / 项目，或打开独立 Run 视图查看底层执行。</div>
            </div>
          ) : (
            <>
              {ov.states.includes('no_logs') ? (
                <div className="ov-banner ov-banner-warning" data-ov-state="no_logs">
                  <Icon name="help" size={13} />
                  <span>
                    无日志：{ov.summary.coverage.dispatchTotal} 个派发未找到本地 Token 日志，Token 显示未知而非 0。
                  </span>
                </div>
              ) : null}
              {ov.states.includes('partial_coverage') ? (
                <div className="ov-banner ov-banner-warning" data-ov-state="partial_coverage">
                  <Icon name="help" size={13} />
                  <span>
                    部分覆盖：Token 覆盖率 {ov.summary.coverage.tokenCoveragePct}%，已知小计 {fmtTok(ov.summary.coverage.knownTokens)}
                    {ov.summary.coverage.dispatchMissing > 0 ? `，缺失 ${ov.summary.coverage.dispatchMissing} 个派发` : ''}
                    {ov.summary.coverage.dispatchSummaryOnly > 0 ? `，仅摘要 ${ov.summary.coverage.dispatchSummaryOnly} 个派发` : ''}。
                  </span>
                  {ov.summary.coverage.missingReasons.length > 0 ? (
                    <span className="ov-banner-note" title={ov.summary.coverage.missingReasons.join('\n')}>
                      {ov.summary.coverage.missingReasons[0]}
                    </span>
                  ) : null}
                </div>
              ) : null}
              {ov.states.includes('offline_cache') ? (
                <div className="ov-banner ov-banner-warning" data-ov-state="offline_cache">
                  <Icon name="history" size={13} />
                  <span>
                    离线缓存：{ov.freshness.githubNote || 'GitHub 无法实时同步，正在使用本地缓存'}
                    {ov.freshness.githubSyncedAt ? `（同步于 ${ov.freshness.githubSyncedAt}）` : ''}。
                  </span>
                </div>
              ) : null}

              <OverviewAttentionList items={ov.attention} />
              <OverviewHints hints={ov.hints} />

              <section id="ov-summary" className="ov-summary-grid" aria-label="项目汇总">
                <div className="ov-card">
                  <div className="ov-card-title">进度与交付</div>
                  <div className="ov-card-main emerald">
                    {ov.summary.subtasksCompleted}/{ov.summary.subtasksTotal} · {ov.summary.progressPct}%
                  </div>
                  <div className="ov-card-rows">
                    <span>需求完成 {ov.summary.requirementsCompleted}/{ov.summary.specCount}</span>
                    <span>窗口内交付 {ov.summary.deliveredInWindow}</span>
                    <span>窗口内完成子任务 {ov.summary.completedSubtasksInWindow}</span>
                    <span>窗口派发 {ov.summary.windowDispatchCount} / 累计 {ov.summary.dispatchCount}</span>
                  </div>
                </div>
                <div className="ov-card">
                  <div className="ov-card-title">历时</div>
                  <div className="ov-card-main blue">{fmtDurLong(ov.summary.activeSec)}</div>
                  <div className="ov-card-rows">
                    <span>活跃执行</span>
                    <span>平均交付 {ov.summary.avgDeliverySec !== null ? fmtDurLong(ov.summary.avgDeliverySec) : '未知'}</span>
                    <span>累计派发 {fmtDurLong(ov.summary.dispatchSumSec)}</span>
                    <span>进行中派发 {ov.summary.ongoingCount}</span>
                  </div>
                </div>
                <div className="ov-card">
                  <div className="ov-card-title">Token（窗口内）</div>
                  <div className="ov-card-main cyan">{fmtTok(ov.summary.workerTokens)}</div>
                  <div className="ov-card-rows">
                    <span>Worker · 非缓存 {fmtTok(ov.summary.workerNonCacheTokens)}</span>
                    <span>缓存读 {fmtTok(ov.summary.cacheReadTokens)} · 输出 {fmtTok(ov.summary.outputTokens)}</span>
                    <span>协调者估算 {fmtTok(ov.summary.coordinatorTokens)}（单列）</span>
                    <span>
                      覆盖率 {ov.summary.coverage.tokenCoveragePct}% · {ov.summary.turns} 轮
                    </span>
                  </div>
                </div>
                <div className="ov-card" data-ov-summary-quality="1">
                  <div className="ov-card-title">一次通过（同口径）</div>
                  <div className="ov-card-main emerald">
                    {ov.summary.quality.firstPassPct !== null ? `${ov.summary.quality.firstPassPct}%` : '—'}
                  </div>
                  <div className="ov-card-rows">
                    <span title={ov.summary.quality.note}>
                      首轮验收可通过 {ov.summary.quality.numerator}/{ov.summary.quality.denominator}
                    </span>
                    <span>
                      未验收 {ov.summary.quality.unacceptedCount} · 历史缺失 {ov.summary.quality.missingAcceptanceCount}（不计入分母）
                    </span>
                    <span>
                      确认修复 {ov.summary.quality.fixes} 次 · 审查 {ov.summary.quality.reviewRounds} 轮
                    </span>
                  </div>
                </div>
                <div className="ov-card">
                  <div className="ov-card-title">返工</div>
                  <div className="ov-card-main orange">
                    {fmtDurLong(ov.summary.reworkSec)}
                    {ov.summary.reworkPct !== null ? ` · ${ov.summary.reworkPct}%` : ''}
                  </div>
                  <div className="ov-card-rows">
                    <span>确认返工 Token {fmtTok(ov.summary.reworkTokens)} · {ov.summary.reworkTokensPct ?? '—'}%</span>
                    <span>仅计明确失败重试与可核实修复目标</span>
                    <span>不含首次开发、复审与主干同步</span>
                  </div>
                </div>
              </section>

              <section id="ov-trend" className="ov-section" aria-label="趋势">
                <div className="ov-section-head">
                  <h2 className="ov-section-title">
                    <Icon name="history" size={13} /> 趋势 · {timelineRangeLabel(ov.range)}
                  </h2>
                  <div className="ov-legend">
                    <span><i className="ov-swatch cyan" /> Worker Token</span>
                    <span><i className="ov-swatch emerald" /> 完成子任务</span>
                    <span><i className="ov-swatch orange" /> 确认返工</span>
                  </div>
                </div>
                {ov.trend.length === 0 ? (
                  <div className="ov-empty-inline">所选窗口内暂无趋势数据</div>
                ) : (
                  <div className="ov-trend-chart" role="list">
                    {ov.trend.map((p) => (
                      <div
                        key={p.key}
                        className="ov-trend-col"
                        role="listitem"
                        data-ov-trend={p.key}
                        title={`${p.label}：完成 ${p.completed} · Worker Token ${p.tokens} · 返工 ${fmtDurLong(p.reworkSec)}`}
                      >
                        <div className="ov-trend-bars">
                          <span
                            className="ov-bar cyan"
                            style={{ height: `${p.tokens > 0 ? Math.max(3, (p.tokens / trendMax.tokens) * 64) : 0}px` }}
                          />
                          <span
                            className="ov-bar emerald"
                            style={{
                              height: `${p.completed > 0 ? Math.max(3, (p.completed / trendMax.completed) * 64) : 0}px`
                            }}
                          />
                          <span
                            className="ov-bar orange"
                            style={{
                              height: `${p.reworkSec > 0 ? Math.max(3, (p.reworkSec / trendMax.rework) * 64) : 0}px`
                            }}
                          />
                        </div>
                        <span className="ov-trend-label">{p.label}</span>
                        <span className="ov-trend-meta">
                          {p.completed} · {fmtTok(p.tokens)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {ov.rankings ? <OverviewRankingSection ov={ov} /> : null}
              {ov.peerBenchmarks ? <OverviewPeerBenchmarkSection ov={ov} /> : null}
              <OverviewComparisonSection ov={ov} />

              <section id="ov-requirements" className="ov-section" aria-label="需求列表">
                <div className="ov-section-head">
                  <h2 className="ov-section-title">
                    <Icon name="list" size={13} /> 需求列表
                  </h2>
                  <span className="tag tag-neutral">{requirements.length}/{ov.requirements.length}</span>
                </div>
                <div className="ov-req-toolbar">
                  <div className="seg-switch" role="group" aria-label="需求筛选">
                    {FILTERS.map(([v, label]) => (
                      <button
                        key={v}
                        className={`seg-btn${state.overviewFilter === v ? ' active' : ''}`}
                        data-ov-filter={v}
                        type="button"
                        onClick={() => dashboardActions.setOverviewFilter(v)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="search-wrap ov-search">
                    <span className="search-ico">
                      <Icon name="search" size={12} />
                    </span>
                    <input
                      id="ov-search-input"
                      className="search-input"
                      type="search"
                      placeholder="搜索需求 / Run / 异常…"
                      aria-label="搜索需求"
                      value={state.overviewSearch}
                      onChange={(e) => dashboardActions.setOverviewSearch(e.target.value.trim())}
                    />
                  </div>
                </div>
                {ov.requirements.length === 0 ? (
                  <div className="ov-empty-inline">当前项目暂无交付需求，可查看下方独立 Run。</div>
                ) : requirements.length === 0 ? (
                  <div className="ov-empty-inline">没有符合当前筛选的需求</div>
                ) : (
                  <div className="ov-req-list">
                    {requirements.map((req) => (
                      <RequirementRow key={req.specKey} req={req} />
                    ))}
                  </div>
                )}
              </section>
            </>
          )}

          <section id="ov-runs" className="ov-section" aria-label="独立 Run">
            <div className="ov-section-head">
              <h2 className="ov-section-title">
                <Icon name="play" size={13} /> 独立 Run
              </h2>
              <span className="tag tag-neutral">{ov.runs.length}</span>
            </div>
            {ov.runs.length === 0 ? (
              <div className="ov-empty-inline">当前范围暂无底层 Run 记录</div>
            ) : (
              <div className="ov-run-list">
                {ov.runs.slice(0, 24).map((r) => (
                  <div key={r.id} className="ov-run-row" data-ov-run={r.id}>
                    <div className="ov-run-main">
                      <span className="ov-run-id">{r.id.slice(0, 12)}</span>
                      <span className="ov-run-obj" title={r.objective}>
                        {r.objective}
                      </span>
                      <span className="ov-run-meta">
                        {r.taskCount} 任务 · {r.dispatchCount} 派发
                        {r.linkedSpecKeys.length > 0 ? ` · 关联 ${r.linkedSpecKeys.length} 个需求` : ''}
                      </span>
                    </div>
                    <button
                      className="ov-btn subtle"
                      data-ov-open-run={r.id}
                      type="button"
                      onClick={() => void dashboardActions.openRunFromOverview(r.id)}
                    >
                      <Icon name="play" size={11} /> 打开 Run
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          <div className="ov-footnote">
            <Icon name="target" size={11} /> 总览仅使用本地记录生成；浏览、筛选与刷新不会触发模型请求。
            {ov.states.includes('ready') ? (
              <span className="tag tag-completed" data-ov-state="ready">
                {STATE_LABEL.ready}
              </span>
            ) : null}
          </div>
        </>
      )}
    </section>
  )
}
