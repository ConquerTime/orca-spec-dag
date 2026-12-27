import { useState } from 'react'
import type {
  AnalysisChatRecord,
  AnalysisHistorySynthesizeResult,
  AnalysisReplyReadResult,
  DeliveryUnitQuality,
  QualityFirstPass,
  QualityFirstResult,
  QualityReopenState,
  QualityTestState,
  RequirementDetailAttention,
  RequirementDetailPayload
} from '../../../../plugin/src/protocol'
import { rpc } from '../../bridge/orcaBridge'
import { dashboardActions, useDashboardStore, type AnalysisEntryTarget } from '../../store/useDashboardStore'
import { attributionText, fmtAbsTs, fmtDurLong, fmtTime, fmtTok, provCls, provTip, statusTip, workloadTip } from '../../lib/format'
import { copyToClipboard } from '../../lib/clipboard'
import { Icon, alertIcon } from '../icons/Icon'
import AnalysisEntryButtons from '../analysis/AnalysisEntryButtons'

const FIRST_RESULT_LABEL: Record<QualityFirstResult, string> = {
  passed: '通过',
  failed: '未通过',
  unaccepted: '未验收',
  missing: '历史缺失'
}

const FIRST_PASS_LABEL: Record<QualityFirstPass, string> = {
  passed: '一次通过',
  not_first_pass: '未一次通过',
  failed_first: '首轮未通过',
  excluded: '不计入'
}

const TEST_LABEL: Record<QualityTestState, string> = {
  passed: '测试通过',
  failed: '测试失败',
  unknown: '测试待确认',
  none: '无测试记录'
}

const REOPEN_LABEL: Record<QualityReopenState, string> = {
  reopened: '有重开记录',
  none: '无重开记录',
  unknown: '未知（缺少重开事件）'
}

function fmtExact(n: number | null | undefined): string {
  const v = Math.round(Number.isFinite(Number(n)) ? Number(n) : 0)
  return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function pctText(n: number | null | undefined): string {
  return n === null || n === undefined ? '—' : `${n}%`
}

function qualityScope(detail: RequirementDetailPayload) {
  return {
    kind: 'requirement' as const,
    entityKind: detail.entityKind,
    botName: detail.entityKind === 'bot' ? detail.botName : null,
    projectKey: detail.entityKind === 'project' ? detail.projectKey : null,
    specKey: detail.specKey
  }
}

function anomalyTarget(detail: RequirementDetailPayload, attention: RequirementDetailAttention): AnalysisEntryTarget {
  return {
    ...qualityScope(detail),
    label: `需求 ${detail.shortLabel} · 异常：${attention.summary}`,
    questionType: '自定义问题',
    question: attention.analyzeQuestion
  }
}

function UnitCard({ unit }: { unit: DeliveryUnitQuality }) {
  const passCls =
    unit.firstPass === 'passed'
      ? 'ok'
      : unit.firstPass === 'failed_first'
        ? 'bad'
        : unit.firstPass === 'not_first_pass'
          ? 'warn'
          : 'muted'
  return (
    <div className="rd-unit" data-rd-unit={unit.nodeId}>
      <div className="rd-unit-head">
        <span className="rd-unit-title">
          {unit.issueNumber !== null ? <span className="rd-unit-issue">#{unit.issueNumber}</span> : null}
          {unit.label}
        </span>
        <span className={`rd-badge ${passCls}`}>
          {FIRST_PASS_LABEL[unit.firstPass]}
          {unit.countedInDenominator ? `（${unit.countedInNumerator ? '分子' : '分母'}）` : ''}
        </span>
      </div>
      <div className="rd-unit-fields">
        <div>
          <span className="rd-k">首次结果</span>
          <span className={`rd-v rd-first-${unit.firstResult}`}>{FIRST_RESULT_LABEL[unit.firstResult]}</span>
          {unit.firstResultAt !== null ? <span className="rd-sub">{fmtAbsTs(unit.firstResultAt)}</span> : null}
        </div>
        <div>
          <span className="rd-k">最终状态</span>
          <span className="rd-v">{statusTip(unit.finalState)}</span>
          {unit.githubState ? <span className="rd-sub">GitHub {unit.githubState}</span> : null}
        </div>
        <div>
          <span className="rd-k">修复</span>
          <span className="rd-v">{unit.fixes} 次</span>
          {unit.fixesAfterAcceptance > 0 ? <span className="rd-sub">验收后 {unit.fixesAfterAcceptance} 次</span> : null}
        </div>
        <div>
          <span className="rd-k">重新打开</span>
          <span className="rd-v rd-reopen" title={unit.reopenNote}>
            {REOPEN_LABEL[unit.reopened]}
          </span>
        </div>
        <div>
          <span className="rd-k">测试</span>
          <span className={`rd-v rd-test-${unit.testState}`}>{TEST_LABEL[unit.testState]}</span>
        </div>
        <div>
          <span className="rd-k">审查</span>
          <span className="rd-v">{unit.reviewRounds} 轮</span>
        </div>
      </div>
      <div className="rd-unit-reason">
        {unit.excludedReason ? <span>不计入分母：{unit.excludedReason}。 </span> : null}
        {unit.firstPassReason}
        {unit.firstResultEvidence ? ` · ${unit.firstResultEvidence}` : ''}
        {unit.reopenNote ? ` · ${unit.reopenNote}` : ''}
      </div>
      {unit.testItems.length > 0 || unit.reviewItems.length > 0 || unit.fixItems.length > 0 ? (
        <div className="rd-unit-evidence">
          {unit.fixItems.map((i) => (
            <span key={`fix-${i.ref}`} className="rd-chip fix" title={i.basis}>
              <Icon name="rotate-ccw" size={10} /> 修复 {i.title}
            </span>
          ))}
          {unit.testItems.map((i) => (
            <span key={`test-${i.ref}`} className="rd-chip test" title={i.basis}>
              <Icon name="shield-check" size={10} /> {i.title} · {i.status}
            </span>
          ))}
          {unit.reviewItems.map((i) => (
            <span key={`review-${i.ref}`} className="rd-chip review" title={i.basis}>
              <Icon name="search" size={10} /> {i.title} · {i.status}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}

const DRAFT_KIND_LABEL: Record<'process' | 'prompt' | 'skill', string> = {
  process: '流程草案',
  prompt: '提示词草案',
  skill: 'Skill 草案'
}

export default function RequirementDetailView() {
  const state = useDashboardStore()
  const detail = state.detail
  const [copied, setCopied] = useState<string | null>(null)
  const [readings, setReadings] = useState<Record<string, AnalysisReplyReadResult>>({})
  const [readingId, setReadingId] = useState<string | null>(null)
  const [readErrors, setReadErrors] = useState<Record<string, string>>({})
  const [synthesis, setSynthesis] = useState<AnalysisHistorySynthesizeResult | null>(null)
  const [synthesisLoading, setSynthesisLoading] = useState(false)
  const [synthesizing, setSynthesizing] = useState(false)
  const [synthesisError, setSynthesisError] = useState<string | null>(null)
  const [synthesisCandidates, setSynthesisCandidates] = useState<
    Array<{
      analysisId: string
      requirementLabel: string
      questionType: string | null
      updatedAt: string
      sessionAddress: string | null
      statusLabel: string
    }> | null
  >(null)
  const [synthesisSelected, setSynthesisSelected] = useState<Record<string, boolean>>({})

  if (!detail) {
    return (
      <section id="requirement-detail" className="detail-view" aria-label="需求详情">
        <div className="rd-head">
          <button className="ov-btn subtle" type="button" data-rd-back="1" onClick={() => dashboardActions.closeRequirementDetail()}>
            <Icon name="chevron-left" size={11} /> 返回需求列表
          </button>
        </div>
        {state.detailError ? (
          <div className="ov-banner ov-banner-error" role="alert">
            <Icon name="alert-triangle" size={13} />
            <span>{state.detailError}</span>
            <button
              className="ov-btn"
              type="button"
              onClick={() => void dashboardActions.loadRequirementDetail()}
            >
              重试
            </button>
          </div>
        ) : (
          <div className="ov-loading-card" data-rd-state="loading">
            <span className="spinner small" aria-hidden="true" />
            <div>正在整理需求解释、质量与用量…</div>
          </div>
        )}
      </section>
    )
  }

  const interp = detail.interpretation
  const q = detail.quality.summary
  const usage = detail.usage
  const coordinator = usage.coordinator
  const worker = usage.worker
  const primaryKey = detail.durations.primaryKey
  const primary = primaryKey ? detail.durations.durations[primaryKey] : null
  const scope = qualityScope(detail)
  const entityLabel = detail.entityKind === 'project' ? detail.projectKey || '项目' : detail.botName || 'Bot'
  const runningLike = interp.phase !== 'completed'

  async function doCopy(text: string, key: string) {
    if (!text) return
    const ok = await copyToClipboard(text)
    if (ok) {
      setCopied(key)
      setTimeout(() => setCopied((cur) => (cur === key ? null : cur)), 1600)
    } else {
      dashboardActions.showToast('复制失败：请手动选中标识文本复制')
    }
  }

  function focusAnalysis(attention: RequirementDetailAttention) {
    dashboardActions.openAnalysis(anomalyTarget(detail!, attention))
  }

  async function readAnalysisReply(analysisId: string) {
    setReadingId(analysisId)
    setReadErrors((prev) => {
      const next = { ...prev }
      delete next[analysisId]
      return next
    })
    try {
      const result = await rpc('analysis.chat.read', { analysisId, onDemand: true })
      setReadings((prev) => ({ ...prev, [analysisId]: result }))
    } catch (err) {
      setReadErrors((prev) => ({
        ...prev,
        [analysisId]: err instanceof Error ? err.message : '读取分析回复失败'
      }))
    } finally {
      setReadingId(null)
    }
  }

  async function openSynthesisPicker() {
    if (!detail) return
    setSynthesisLoading(true)
    setSynthesisError(null)
    setSynthesis(null)
    try {
      const listed = await rpc('analysis.chat.list', undefined)
      const projectSpecKeys = new Set((state.dashboard?.specs || []).map((spec) => spec.specKey))
      const seen = new Set<string>()
      const candidates: Array<{
        analysisId: string
        requirementLabel: string
        questionType: string | null
        updatedAt: string
        sessionAddress: string | null
        statusLabel: string
      }> = []
      for (const rec of listed.records || []) {
        const recScope = rec.scope as AnalysisChatRecord['scope'] | undefined
        if (!recScope || seen.has(rec.analysisId)) continue
        const inProject =
          recScope.entityKind === 'bot' || recScope.entityKind === 'project'
            ? recScope.entityKind === detail.entityKind &&
              (detail.entityKind === 'bot'
                ? (recScope.botName ?? null) === (detail.botName ?? null)
                : (recScope.projectKey ?? null) === (detail.projectKey ?? null))
            : Boolean(
                recScope.specKey &&
                  (recScope.specKey === detail.specKey || projectSpecKeys.has(recScope.specKey))
              )
        if (!inProject) continue
        seen.add(rec.analysisId)
        candidates.push({
          analysisId: rec.analysisId,
          requirementLabel: recScope.label || rec.target?.scopeLabel || recScope.specKey || rec.analysisId,
          questionType: rec.target?.questionType ?? null,
          updatedAt: rec.updatedAt,
          sessionAddress: rec.sessionAddress ?? rec.fallback?.sessionAddress ?? null,
          statusLabel: rec.statusLabel || rec.status
        })
      }
      setSynthesisCandidates(candidates)
      const selected: Record<string, boolean> = {}
      for (const candidate of candidates) selected[candidate.analysisId] = true
      setSynthesisSelected(selected)
      if (candidates.length === 0) setSynthesisError('当前项目没有可汇总的分析记录。')
    } catch (err) {
      setSynthesisError(err instanceof Error ? err.message : '读取当前项目分析记录失败')
    } finally {
      setSynthesisLoading(false)
    }
  }

  async function confirmHistorySynthesis() {
    if (!detail) return
    const selectedIds = (synthesisCandidates || [])
      .filter((candidate) => synthesisSelected[candidate.analysisId] !== false)
      .map((candidate) => candidate.analysisId)
    if (selectedIds.length === 0) {
      setSynthesisError('请至少选择一个当前项目的分析记录。')
      return
    }
    setSynthesizing(true)
    setSynthesisError(null)
    try {
      const result = await rpc('analysis.history.synthesize', {
        analysisIds: selectedIds,
        scope: {
          entityKind: detail.entityKind,
          botName: detail.entityKind === 'bot' ? detail.botName : null,
          projectKey: detail.entityKind === 'project' ? detail.projectKey : null
        }
      })
      setSynthesis(result)
      setSynthesisCandidates(null)
    } catch (err) {
      setSynthesisError(err instanceof Error ? err.message : '汇总跨需求问题失败')
    } finally {
      setSynthesizing(false)
    }
  }

  return (
    <section id="requirement-detail" className="detail-view" aria-label="需求详情" data-rd-phase={interp.phase}>
      <div className="rd-head">
        <div className="rd-head-left">
          <button className="ov-btn subtle" type="button" data-rd-back="1" onClick={() => dashboardActions.closeRequirementDetail()}>
            <Icon name="chevron-left" size={11} /> 返回需求列表
          </button>
          <span className="dot-sm" style={{ background: detail.color }} />
          <h1 className="rd-title">{detail.title}</h1>
          {detail.parentIssueNumber !== null ? <span className="tag tag-neutral">#{detail.parentIssueNumber}</span> : null}
          {detail.itemNumber !== null ? <span className="tag tag-neutral">Item #{detail.itemNumber}</span> : null}
          {detail.itemStatus ? <span className="tag tag-neutral">{detail.itemStatus}</span> : null}
        </div>
        <div className="rd-head-actions">
          <AnalysisEntryButtons scope={scope} label={`需求 ${detail.shortLabel}`} />
          <button
            className="ov-btn subtle"
            data-rd-open-graph={detail.specKey}
            type="button"
            onClick={() => void dashboardActions.openSpecGraph(detail.specKey)}
          >
            <Icon name="layers" size={11} /> 打开依赖图
          </button>
          {detail.currentRunId ? (
            <button
              className="ov-btn subtle"
              data-rd-open-run={detail.currentRunId}
              type="button"
              onClick={() => void dashboardActions.openRunFromOverview(detail.currentRunId)}
            >
              <Icon name="play" size={11} /> 打开 Run
            </button>
          ) : null}
        </div>
      </div>

      <div className="rd-meta-line">
        <span className="entity-kind-tag">{detail.entityKind === 'project' ? '项目' : 'Bot'}</span>
        <span>{entityLabel}</span>
        {detail.repo ? <span>{detail.repo}</span> : <span>无 GitHub · 纯本地</span>}
        <span>口径截至 {fmtAbsTs(detail.asOf, true)}</span>
        <span>{detail.timezone}</span>
        <span className="tag tag-neutral">{interp.phaseLabel}</span>
      </div>

      {/* 首屏：先给通俗解释，再给运行阻塞/截止时间或完成复盘 */}
      <section className="rd-card rd-explain" aria-label="先看结论">
        <div className="rd-explain-head">
          <h2>{interp.headline}</h2>
          <span className="rd-asof">仅基于本地记录与固定截止时刻，不调用模型</span>
        </div>
        <ul className="rd-plain-lines">
          {interp.plainLines.map((line, idx) => (
            <li key={idx}>{line}</li>
          ))}
        </ul>

        {runningLike ? (
          <div className="rd-runtime-grid">
            <div className="rd-runtime-box" data-rd-blockers="1">
              <div className="rd-box-title">
                <Icon name="hand" size={12} /> 当前阻塞（{interp.blockers.length}）
              </div>
              {interp.blockers.length === 0 ? (
                <div className="ov-empty-inline">当前未发现明确阻塞；等待人工或失败记录会在此列出。</div>
              ) : (
                <div className="rd-blocker-list">
                  {interp.blockers.map((b) => (
                    <div key={b.id} className={`rd-blocker sev-${b.severity}`} data-rd-blocker={b.kind}>
                      <span className="ov-attn-sev">{b.severity}</span>
                      <span className="rd-blocker-main">
                        <span className="rd-blocker-summary">{b.summary}</span>
                        <span className="rd-blocker-tip">{b.tooltip}</span>
                      </span>
                      <button
                        className="ov-btn"
                        type="button"
                        data-rd-analyze-anomaly={b.id}
                        onClick={() => focusAnalysis(b)}
                      >
                        <Icon name="bot" size={11} /> 分析原因
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="rd-runtime-box" data-rd-deadline={interp.deadline.state}>
              <div className="rd-box-title">
                <Icon name="clock" size={12} /> 截止时间
              </div>
              {interp.deadline.state === 'known' && interp.deadline.at !== null ? (
                <>
                  <div className="rd-deadline-at">{fmtAbsTs(interp.deadline.at, true)}</div>
                  <div className="rd-sub">
                    来源：{interp.deadline.source} · {interp.deadline.note}
                  </div>
                </>
              ) : (
                <>
                  <div className="rd-deadline-at muted">未知</div>
                  <div className="rd-sub">{interp.deadline.note}</div>
                </>
              )}
            </div>
          </div>
        ) : null}

        {interp.phase === 'completed' && interp.retrospective ? (
          <div className="rd-retrospective" data-rd-retrospective="1">
            <div className="rd-box-title">
              <Icon name="history" size={12} /> 完成复盘
            </div>
            <div className="rd-retro-headline">{interp.retrospective.headline}</div>
            <ul>
              {interp.retrospective.facts.map((f, idx) => (
                <li key={idx}>{f}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>

      {/* 指标总览 */}
      <section className="rd-summary-grid" aria-label="关键指标与口径">
        <div className="rd-tile">
          <span className="rd-tile-k">{primary ? primary.label : '历时'}</span>
          <span className="rd-tile-v blue">
            {primary && primary.durationSec !== null ? fmtDurLong(primary.durationSec) : '未知'}
          </span>
          <span className="rd-tile-sub">
            {primary ? `${primary.startLabel} → ${primary.endLabel}${primary.state === 'ongoing' ? ' · 截至当前' : ''}` : '缺少时间边界'}
          </span>
        </div>
        <div className="rd-tile">
          <span className="rd-tile-k">活跃执行</span>
          <span className="rd-tile-v">{fmtDurLong(detail.execution.activeSec)}</span>
          <span className="rd-tile-sub">累计派发 {fmtDurLong(detail.execution.dispatchSumSec)}</span>
        </div>
        <div className="rd-tile">
          <span className="rd-tile-k">Worker Token</span>
          <span className="rd-tile-v cyan">{fmtExact(usage.known.workerTotal)}</span>
          <span className="rd-tile-sub">
            含明细 {worker.coverage.dispatchWithEvents} · 仅汇总 {worker.coverage.dispatchSummaryOnly} · 缺失 {worker.coverage.dispatchMissing}
          </span>
        </div>
        <div className="rd-tile">
          <span className="rd-tile-k">协调者估算（单列）</span>
          <span className="rd-tile-v amber">{coordinator?.status === 'unknown' ? '未知' : fmtExact(usage.known.coordinatorTotal)}</span>
          <span className="rd-tile-sub">
            {coordinator?.gaps.some(g => g.reason === 'mixed_items') ? '混合 Run 未分摊' : `占合计 ${pctText(usage.coordinatorSharePct)}`}
            {coordinator?.estimated ? ' · 区间估算' : ''}
          </span>
        </div>
        <div className="rd-tile">
          <span className="rd-tile-k">一次通过</span>
          <span className="rd-tile-v emerald">
            {q.firstPassPct !== null ? `${q.firstPassPct}%` : '—'}
          </span>
          <span className="rd-tile-sub">
            {q.numerator}/{q.denominator} 个可确认单元 · 未验收 {q.unacceptedCount} · 历史缺失 {q.missingAcceptanceCount} 不计入分母
          </span>
        </div>
        <div className="rd-tile">
          <span className="rd-tile-k">确认修复</span>
          <span className="rd-tile-v orange">{q.fixes} 次</span>
          <span className="rd-tile-sub">
            返工 Token {fmtExact(usage.reworkTokens)}（{pctText(usage.reworkTokensPct)}）· 审查 {q.reviewRounds} 轮
          </span>
        </div>
      </section>

      {/* 质量：首次结果 / 最终状态 / 修复 / 重新打开 / 测试 / 审查 */}
      <section className="rd-card" aria-label="质量与验收">
        <div className="rd-section-head">
          <h2>
            <Icon name="shield-check" size={13} /> 质量与验收
          </h2>
          <span className="tag tag-neutral">未验收不进入一次通过率分母</span>
        </div>
        <div className="rd-quality-summary">
          <span>
            一次通过率 <strong>{pctText(q.firstPassPct)}</strong>（{q.numerator}/{q.denominator}；首轮验收结果可确认的单元）
          </span>
          <span>未验收 {q.unacceptedCount} 个</span>
          <span>历史缺失 {q.missingAcceptanceCount} 个</span>
          <span>重新打开未知 {q.reopenUnknown} 个</span>
          <span>测试：通过 {q.tests.passed} / 失败 {q.tests.failed} / 待确认 {q.tests.unknown} / 无记录 {q.tests.none}</span>
        </div>
        <div className="rd-note">{q.note}</div>
        <div className="rd-unit-list">
          {detail.quality.units.map((u) => (
            <UnitCard key={u.nodeId} unit={u} />
          ))}
        </div>
      </section>

      {/* 异常与可分析入口 */}
      {detail.attention.length > 0 ? (
        <section className="rd-card" aria-label="异常与需要关注">
          <div className="rd-section-head">
            <h2>
              <Icon name="alert-triangle" size={13} /> 异常与需要关注
            </h2>
            <span className="tag tag-neutral">{detail.attention.length}</span>
          </div>
          <div className="rd-attention-list">
            {detail.attention.map((a) => (
              <div key={a.id} className={`rd-attention sev-${a.severity}`} data-rd-attention={a.id}>
                <span className="ov-attn-sev">{a.severity}</span>
                <span className="ov-attn-ico">
                  <Icon name={alertIcon(a.kind)} size={12} />
                </span>
                <span className="rd-attention-main">
                  <span>{a.summary}</span>
                  <span className="rd-sub">{a.tooltip}</span>
                </span>
                <button
                  className="ov-btn"
                  type="button"
                  data-rd-analyze-anomaly={a.id}
                  onClick={() => focusAnalysis(a)}
                >
                  <Icon name="bot" size={11} /> 分析原因
                </button>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* 任务与派发（按需展开） */}
      <details className="rd-card rd-details" data-rd-section="tasks">
        <summary>
          <span>
            <Icon name="list" size={13} /> 任务与派发（{detail.tasks.length} 个任务 · {detail.tasks.reduce((n, t) => n + t.dispatches.length, 0)} 次派发）
          </span>
          <span className="rd-summary-hint">展开查看状态、分类依据与逐次派发</span>
        </summary>
        <div className="rd-runs-line">
          {detail.runs.map((r) => (
            <span key={r.runId} className={`tag ${r.isCurrent ? 'tag-completed' : 'tag-neutral'}`}>
              {r.isCurrent ? '当前 Run ' : '历史 Run '}
              {r.runId} · {r.taskCount} 任务 / {r.dispatchCount} 派发
              {r.createdAt ? ` · ${fmtAbsTs(Math.round(Date.parse(r.createdAt) / 1000))}` : ''}
            </span>
          ))}
        </div>
        <div className="rd-task-list">
          {detail.tasks.map((t) => (
            <div key={t.taskId} className={`rd-task${t.isRework ? ' rework' : ''}`} data-rd-task={t.taskId}>
              <div className="rd-task-head">
                <span className="rd-task-title">{t.title}</span>
                <span className={`tag ${t.status === 'completed' ? 'tag-completed' : t.status === 'failed' ? 'tag-failed' : 'tag-neutral'}`}>
                  {statusTip(t.status)}
                </span>
                <span className={`tag workload-${t.workload}`}>{workloadTip(t.workload)}</span>
                {t.isRework ? (
                  <span className="tag tag-orange">
                    <Icon name="rotate-ccw" size={10} /> 确认返工
                  </span>
                ) : null}
                {t.nodeLabel ? <span className="rd-sub">{t.nodeLabel}</span> : null}
              </div>
              <div className="rd-task-basis">{t.classificationBasis}</div>
              {t.dispatches.length === 0 ? (
                <div className="rd-sub">无执行派发</div>
              ) : (
                <div className="rd-dispatch-list">
                  {t.dispatches.map((d) => (
                    <div key={d.dispatchId} className="rd-dispatch" data-rd-dispatch={d.dispatchId}>
                      <span className={`prov-badge ${provCls(d.provenance)}`} title={provTip(d.provenance)}>
                        {d.dispatchId}
                      </span>
                      <span className="rd-dispatch-meta">
                        {d.status} · {d.startTs !== null ? fmtAbsTs(d.startTs) : '起未知'} →{' '}
                        {d.ongoing ? '进行中' : d.endTs !== null ? fmtAbsTs(d.endTs) : '止未知'}
                        {d.durationSec !== null ? ` · ${fmtDurLong(d.durationSec)}` : ''}
                      </span>
                      <span className="rd-dispatch-meta">
                        {d.model || '模型未知'} · {d.turns} 轮 ·{' '}
                        {d.tokensKnown ? `${fmtExact(d.tokensTotal)} Token` : 'Token 未知'}
                      </span>
                      {d.attribution && <span className="rd-dispatch-basis">{attributionText(d.attribution)}</span>}
                      {d.missingReason ? <span className="rd-dispatch-warn">{d.missingReason}</span> : null}
                      {d.classificationBasis ? <span className="rd-dispatch-basis">{d.classificationBasis}</span> : null}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </details>

      {/* 用量构成（按需展开） */}
      <details className="rd-card rd-details" data-rd-section="usage">
        <summary>
          <span>
            <Icon name="target" size={13} /> 用量构成（Worker + 协调者，已知与未知分列）
          </span>
          <span className="rd-summary-hint">展开查看分项、覆盖与缺口</span>
        </summary>
        <div className="rd-usage-grid">
          <div className="rd-usage-col">
            <div className="rd-box-title">Worker（去重执行会话）</div>
            <div className="rd-usage-total cyan">{fmtExact(worker.bucket.total)} Token</div>
            <div className="rd-usage-rows">
              <span>新增输入 {fmtExact(worker.bucket.input)}</span>
              <span>输出 {fmtExact(worker.bucket.output)}</span>
              <span>缓存读 {fmtExact(worker.bucket.cacheRead)}</span>
              <span>缓存写 {fmtExact(worker.bucket.cacheWrite)}</span>
              <span>不含缓存读 {fmtExact(worker.bucket.nonCache)}</span>
              <span>读取命中率 {worker.bucket.cacheHitRate}%</span>
              <span>轮次 {worker.bucket.turns}</span>
              <span>确认返工 Token {fmtExact(usage.reworkTokens)}（{pctText(usage.reworkTokensPct)}）</span>
            </div>
          </div>
          <div className="rd-usage-col">
            <div className="rd-box-title">协调者（单独估算，不并入 Worker）</div>
            <div className="rd-usage-total amber">{coordinator?.status === 'unknown' ? '未知' : `${fmtExact(usage.known.coordinatorTotal)} Token`}</div>
            {coordinator ? (
              <div className="rd-usage-rows">
                <span>新增输入 {fmtExact(coordinator.bucket.input)}</span>
                <span>输出 {fmtExact(coordinator.bucket.output)}</span>
                <span>缓存读 {fmtExact(coordinator.bucket.cacheRead)} · 写 {fmtExact(coordinator.bucket.cacheWrite)}</span>
                <span>轮次 {coordinator.bucket.turns}</span>
                <span>是否估算：{coordinator.estimated ? '是（时间窗近似）' : '否'}</span>
                <span>状态：{coordinator.status}</span>
                <span>Worker + 协调者合计 {fmtExact(usage.combinedTotal)} Token（协调占 {pctText(usage.coordinatorSharePct)}）</span>
              </div>
            ) : (
              <div className="rd-sub">未关联协调者用量记录</div>
            )}
          </div>
          <div className="rd-usage-col unknown">
            <div className="rd-box-title">未知与缺口</div>
            <div className="rd-usage-rows">
              <span>缺少日志的派发 {usage.unknown.dispatchMissing} 个</span>
              <span>仅有会话汇总的派发 {usage.unknown.dispatchSummaryOnly} 个</span>
              <span>归属待定事件 {usage.unknown.pendingEvents} 条 / {fmtExact(usage.unknown.pendingTokens)} Token</span>
              <span>缺少时间事件 {usage.unknown.untimedEvents} 条 / {fmtExact(usage.unknown.untimedTokens)} Token</span>
              <span>
                协调者缺口 {usage.unknown.coordinatorGaps.length} 项 / 已知小计 {fmtExact(usage.unknown.coordinatorGapTokens)} Token
              </span>
              {usage.unknown.notes.map((n, i) => (
                <span key={i}>· {n}</span>
              ))}
            </div>
            <div className="rd-sub">
              分析对话独立核算，不进入 Worker / 协调者或项目基准。已关联 {detail.analyses.length} 条分析记录。
            </div>
          </div>
        </div>
      </details>

      {/* 分析历史 */}
      <section className="rd-card" aria-label="分析历史" data-rd-section="analyses">
        <div className="rd-section-head">
          <h2>
            <Icon name="bot" size={13} /> 分析历史
          </h2>
          <div className="rd-analysis-head-actions">
            <span className="tag tag-neutral">{detail.analyses.length} 条</span>
            <button
              className="ov-btn subtle"
              type="button"
              data-rd-synthesis="1"
              disabled={synthesizing || synthesisLoading}
              onClick={() => void openSynthesisPicker()}
            >
              {synthesisLoading ? '读取清单中…' : synthesizing ? '汇总中…' : '汇总跨需求问题'}
            </button>
          </div>
        </div>
        {detail.analyses.length === 0 ? (
          <div className="ov-empty-inline">
            还没有关联的分析对话。点击上方「AI 分析」对当前需求发起综合复盘，或对具体异常点击「分析原因」。
          </div>
        ) : (
          <div className="rd-analysis-list">
            {detail.analyses.map((item) => (
              <div key={item.analysisId} className="rd-analysis-row" data-rd-analysis={item.analysisId}>
                <span className="rd-analysis-status">{item.statusLabel}</span>
                <div className="rd-analysis-main">
                  <div className="rd-analysis-title">
                    <span>{item.questionType || '综合复盘'}</span>
                    {item.question ? <span className="rd-sub"> · {item.question}</span> : null}
                  </div>
                  <div className="rd-sub">
                    {fmtTime(item.updatedAt)} · {item.agent || 'Agent 未知'} · {item.scopeLabel || '未标注范围'}
                    {item.analysisUsage?.status === 'known'
                      ? ` · 分析用量 ${fmtExact(item.analysisUsage.total)} Token（独立）`
                      : ''}
                  </div>
                  {item.error ? (
                    <div className="rd-sub" data-rd-analysis-error={item.error.code}>
                      {item.error.code}：{item.error.message}
                    </div>
                  ) : null}
                  <div className="rd-analysis-id">
                    <Icon name="bot" size={11} /> {item.sessionAddress || item.analysisId}
                  </div>
                </div>
                <div className="rd-analysis-actions">
                  <button
                    className="ov-btn subtle"
                    type="button"
                    data-rd-read-analysis={item.analysisId}
                    disabled={readingId === item.analysisId}
                    onClick={() => void readAnalysisReply(item.analysisId)}
                  >
                    {readingId === item.analysisId ? '读取中…' : '读取回复'}
                  </button>
                  <button
                    className="ov-btn subtle"
                    type="button"
                    data-rd-view-analysis={item.analysisId}
                    onClick={() => dashboardActions.openAnalysis(null, item.analysisId)}
                  >
                    查看记录
                  </button>
                  <button
                    className="ov-btn"
                    type="button"
                    data-rd-copy-analysis={item.analysisId}
                    onClick={() => void doCopy(item.copyId, item.analysisId)}
                  >
                    {copied === item.analysisId ? '已复制' : item.sessionAddress ? '复制会话 ID' : '复制分析 ID'}
                  </button>
                </div>
                {readings[item.analysisId] ? (
                  <div className="rd-analysis-reading" data-rd-reading={item.analysisId} data-rd-reading-status={readings[item.analysisId].status}>
                    {readings[item.analysisId].status === 'available' && readings[item.analysisId].summary ? (
                      <>
                        <div className="rd-analysis-reading-head">
                          <span>脱敏结论</span>
                          <span className="tag tag-neutral">{readings[item.analysisId].summary!.turnRef}</span>
                          {readings[item.analysisId].summary!.truncated ? <span className="tag tag-neutral">已截断</span> : null}
                        </div>
                        <div className="rd-analysis-reading-text">{readings[item.analysisId].summary!.conclusion}</div>
                        <div className="rd-sub">
                          证据：{readings[item.analysisId].summary!.evidence.slice(0, 3).join('；')}
                        </div>
                        <div className="rd-sub">
                          已核对回复轮次 {readings[item.analysisId].summary!.completedTurns} 个；事实标签：
                          {(['已验证事实', '合理推断', '数据不足'] as const)
                            .map(
                              (label) =>
                                `${label} ${readings[item.analysisId].summary!.items.filter((it) => it.label === label).length}`
                            )
                            .join(' · ')}
                        </div>
                      </>
                    ) : (
                      <div className="rd-sub">
                        仅保留关联：{readings[item.analysisId].reason?.message || '当前对话不可读取'}
                      </div>
                    )}
                  </div>
                ) : null}
                {readErrors[item.analysisId] ? (
                  <div className="rd-analysis-reading" data-rd-reading-error={item.analysisId}>
                    读取失败：{readErrors[item.analysisId]}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
        {synthesisCandidates !== null ? (
          <div className="rd-analysis-synthesis" data-rd-synthesis-picker="1">
            <div className="rd-analysis-title">选择要汇总的当前项目分析记录</div>
            <div className="rd-sub">
              仅列出当前 {detail.entityKind === 'project' ? `项目 ${detail.projectKey || ''}` : `Bot ${detail.botName || ''}`}{' '}
              范围内的分析记录；不会读取其他项目，也不会重新抓取会话正文。
            </div>
            {synthesisCandidates.length === 0 ? (
              <div className="rd-sub">没有可选择的当前项目分析记录。</div>
            ) : (
              <div className="rd-analysis-picker-list">
                {synthesisCandidates.map((candidate) => {
                  const selected = synthesisSelected[candidate.analysisId] !== false
                  return (
                    <label key={candidate.analysisId} className="rd-analysis-picker-row">
                      <input
                        type="checkbox"
                        data-rd-synthesis-candidate={candidate.analysisId}
                        checked={selected}
                        onChange={() =>
                          setSynthesisSelected((prev) => ({ ...prev, [candidate.analysisId]: !selected }))
                        }
                      />
                      <span>
                        {candidate.requirementLabel} · {candidate.questionType || '综合复盘'} · {fmtTime(candidate.updatedAt)} ·{' '}
                        {candidate.statusLabel} · {candidate.sessionAddress || candidate.analysisId}
                      </span>
                    </label>
                  )
                })}
              </div>
            )}
            <div className="rd-analysis-actions">
              <button
                className="ov-btn"
                type="button"
                data-rd-synthesis-confirm="1"
                disabled={synthesizing || synthesisCandidates.length === 0}
                onClick={() => void confirmHistorySynthesis()}
              >
                {synthesizing
                  ? '汇总中…'
                  : `确认汇总所选（${synthesisCandidates.filter((c) => synthesisSelected[c.analysisId] !== false).length}）`}
              </button>
              <button
                className="ov-btn subtle"
                type="button"
                data-rd-synthesis-cancel="1"
                onClick={() => setSynthesisCandidates(null)}
              >
                取消
              </button>
            </div>
          </div>
        ) : null}
        {synthesisError ? (
          <div className="rd-analysis-synthesis" role="alert" data-rd-synthesis-error="1">
            汇总失败：{synthesisError}
          </div>
        ) : null}
        {synthesis ? (
          <div className="rd-analysis-synthesis" data-rd-synthesis-result="1">
            {!synthesis.access.verified ? (
              <div className="rd-sub">未获准读取分析历史：{synthesis.access.message}</div>
            ) : (
              <>
                <div className="rd-sub">
                  已核对 {synthesis.counts.readable} / 请求 {synthesis.counts.requested} 条分析记录；共性问题{' '}
                  {synthesis.counts.commonIssues} 项；缺失 {synthesis.counts.missing} 项。修改草案仅供人工评估，不自动应用。
                </div>
                {synthesis.commonIssues.length === 0 ? (
                  <div className="rd-sub">当前没有跨两个以上需求重复出现的问题。</div>
                ) : (
                  synthesis.commonIssues.map((issue) => (
                    <div key={issue.id} className="rd-analysis-common" data-rd-common-issue={issue.id}>
                      <div className="rd-analysis-title">
                        {issue.title}（{issue.requirementCount} 个需求：{issue.requirements.join('、')}）
                      </div>
                      <div className="rd-sub">定位分析记录：{issue.analysisIds.join('、')}</div>
                      {issue.verified.length > 0 ? (
                        <div className="rd-sub">
                          已验证事实：
                          {issue.verified
                            .slice(0, 3)
                            .map((occ) => `${occ.text}（${occ.analysisId} · ${occ.evidenceRefs.join('、')}）`)
                            .join('；')}
                        </div>
                      ) : null}
                      {issue.inferred.length > 0 ? (
                        <div className="rd-sub">
                          合理推断：
                          {issue.inferred
                            .slice(0, 3)
                            .map((occ) => `${occ.text}（${occ.analysisId} · ${occ.evidenceRefs.join('、')}）`)
                            .join('；')}
                        </div>
                      ) : null}
                    </div>
                  ))
                )}
                {synthesis.missing.length > 0 ? (
                  <div className="rd-analysis-missing" data-rd-missing="1">
                    <div className="rd-analysis-title">缺失与不可读取（{synthesis.missing.length}）</div>
                    {synthesis.missing.map((item, idx) => (
                      <div key={`${item.analysisId}-${idx}`} className="rd-sub">
                        {item.requirementLabel || item.analysisId} · {item.reasonCode}：
                        {item.text}
                        {item.evidenceRefs.length > 0 ? `（${item.evidenceRefs.join('、')}）` : ''}
                      </div>
                    ))}
                  </div>
                ) : null}
                {synthesis.drafts.map((draft) => (
                  <div key={draft.id} className="rd-analysis-draft" data-rd-draft={draft.id}>
                    <div className="rd-analysis-title">
                      {DRAFT_KIND_LABEL[draft.kind]} · {draft.title}
                      <span className="tag tag-neutral">需人工评估 · 未应用</span>
                    </div>
                    <div className="rd-sub">目标位置：{draft.target}</div>
                    <div className="rd-analysis-reading-text">{draft.body}</div>
                    <div className="rd-sub">验证指标：{draft.validation.metrics.join('、')}</div>
                    <div className="rd-sub">不可牺牲的质量条件：{draft.validation.guardrails.join('、')}</div>
                    <div className="rd-sub">依据分析记录：{draft.basedOnAnalysisIds.join('、')}</div>
                  </div>
                ))}
                <div className="rd-sub">{synthesis.safety.note}</div>
              </>
            )}
          </div>
        ) : null}
      </section>

      <div className="ov-footnote">
        <Icon name="target" size={11} /> 详情首屏只呈现可核实的解释、质量与用量摘要；原始正文、未脱敏记录和无依据推断不会进入首屏。分析会话独立计费，原任务数字不变。
        {' '}
        当前展示 {fmtTok(usage.known.combinedTotal)} 已知合计（{usage.unknown.dispatchMissing + usage.unknown.dispatchSummaryOnly > 0 ? '存在未知用量' : '覆盖完整'}）。
      </div>
    </section>
  )
}
