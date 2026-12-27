import type { SnapshotScopeRequest } from '../../../../plugin/src/protocol'
import AnalysisEntryButtons from '../analysis/AnalysisEntryButtons'
import './specInspector.css'
import {
  dashboardActions,
  findNode,
  findSpec,
  findTimelineNode,
  useDashboardStore
} from '../../store/useDashboardStore'
import {
  attributionText,
  categoryTip,
  fmtAbsIso,
  fmtAbsTs,
  fmtDurLong,
  fmtTok,
  provTip,
  signalTip,
  statusTip,
  timelineRangeLabel,
  workloadTip
} from '../../lib/format'
import { timeMetricsFromDetail } from '../../lib/timelineMath'
import { criticalEntry, criticalRole } from '../../lib/criticalPathUi'
import { Icon, categoryIcon, provenanceIcon, statusIcon } from '../icons/Icon'
import { MiniBadges } from '../MiniBadges'
import CriticalPathCard from './CriticalPathCard'
import RequirementTimeCard from './RequirementTimeCard'
import SnapshotReviewCard from './SnapshotReviewCard'
import TimeMetricsCard from './TimeMetricsCard'
import TokenCard from './TokenCard'

export default function LeftInspectorRail() {
  const state = useDashboardStore()
  const dash = state.dashboard
  if (!dash) return null

  // ── Step selected ───────────────────────────────────────────────────────
  if (state.selectedKind === 'step' && state.selectedStepId && state.stepsPayload) {
    const st = state.stepsPayload.nodes.find((x) => x.id === state.selectedStepId)
    if (!st) {
      return (
        <div className="pane-section target-invalid" data-target-invalid="1" role="status">
          <div className="section-title">
            <span>目标已失效</span>
          </div>
          <div className="preview-box">
            {state.targetNotice || '目标执行任务已失效，已停留在上级对象，请重新选择。'}
          </div>
          <div className="prov-row">不会自动改用其他任务发起分析。</div>
        </div>
      )
    }
    {
      const det = state.taskDetailCache[`${state.stepsPayload.specKey}::${st.runId}::${st.id}`]
      const stepMetrics = timeMetricsFromDetail(det)
      const preview =
        state.previewTab === 'spec'
          ? det?.specExcerpt || (state.loadingDetailKey ? '正在懒加载…' : '暂无 Spec 摘录')
          : det
            ? `${det.resultSubject ? `【${det.resultSubject}】\n\n` : ''}${det.resultBody || '暂无执行回执'}`
            : state.loadingDetailKey
              ? '正在懒加载…'
              : '暂无回执'

      return (
        <>
          <div className="pane-section">
            <div className="section-title">
              <span>执行步骤 · STEP</span>
              <span style={{ fontFamily: 'var(--font-mono)' }}>{st.id.slice(0, 12)}</span>
            </div>
            <div className="detail-title">{st.title}</div>
            <div className="meta-row">
              <span className={`tag tag-${st.status}`}>
                <Icon name={statusIcon(st.status)} size={10} />
                {statusTip(st.status)}
              </span>
              <span
                className={`tag ${st.isRework ? 'tag-orange' : 'tag-neutral'}`}
                title={`步骤分类：${categoryTip(st.category)}${st.classificationBasis ? ` · 依据：${st.classificationBasis}` : ''}`}
              >
                <Icon name={categoryIcon(st.category)} size={10} />
                {st.category}
              </span>
              {st.providers.map((p) => (
                <span key={p} className="tag tag-neutral">
                  {p}
                </span>
              ))}
            </div>
            {(det?.classificationBasis || st.classificationBasis) ? (
              <div className="prov-row" title="任务级分类依据；每次派发的分类与线索见「派发分类依据」">
                <Icon name="help" size={12} />
                <span>{det?.classificationBasis || st.classificationBasis}</span>
              </div>
            ) : null}
            <div className="jump-row">
              {st.workspaceId ? (
                <button
                  className="icon-btn"
                  data-nav="workspace"
                  title="跳转工作区"
                  type="button"
                  onClick={() =>
                    void dashboardActions.navOpenTarget({ kind: 'workspace', workspaceId: st.workspaceId })
                  }
                >
                  <Icon name="folder" size={12} />
                </button>
              ) : null}
              {st.terminalId ? (
                <button
                  className="icon-btn"
                  data-nav="terminal"
                  title="聚焦终端"
                  type="button"
                  onClick={() =>
                    void dashboardActions.navOpenTarget({
                      kind: 'terminal',
                      terminalId: st.terminalId,
                      workspaceId: st.workspaceId || ''
                    })
                  }
                >
                  <Icon name="terminal" size={12} />
                </button>
              ) : null}
            </div>
          </div>

          <div className="pane-section">
            <div className="section-title">
              <span>执行时间</span>
              <span>{stepMetrics && !stepMetrics.unknown && stepMetrics.ongoing ? '进行中' : ''}</span>
            </div>
            {stepMetrics ? (
              <TimeMetricsCard m={stepMetrics} />
            ) : (
              <div className="token-card">
                <div className="tok-grid">
                  <div className="kv">
                    <div className="k">执行时长</div>
                    <div className="v">{fmtDurLong(st.durationSec)}</div>
                  </div>
                  <div className="kv">
                    <div className="k">Dispatch 次数</div>
                    <div className="v">{st.dispatchCount}</div>
                  </div>
                  <div className="kv">
                    <div className="k">任务创建</div>
                    <div className="v">{fmtAbsIso(st.createdAt)}</div>
                  </div>
                  <div className="kv">
                    <div className="k">任务完成</div>
                    <div className="v">{fmtAbsIso(st.completedAt)}</div>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="pane-section" id="dispatch-class-list">
            <div className="section-title">
              <span>派发分类依据</span>
              <span>{det ? `${det.dispatches.length} 次派发` : ''}</span>
            </div>
            {det ? (
              det.dispatches.length > 0 ? (
                det.dispatches.map((d, i) => (
                  <div
                    key={`${d.dispatchId}-${i}`}
                    className="token-card"
                    data-dispatch-id={d.dispatchId}
                    data-dispatch-workload={d.workload}
                    data-dispatch-rework={d.isRework ? '1' : '0'}
                    style={{ marginBottom: 6 }}
                  >
                    <div className="meta-row">
                      <span
                        className={`tag ${
                          d.workload === 'rework'
                            ? 'tag-orange'
                            : d.workload === 'sync'
                              ? 'tag-cyan'
                              : d.workload === 'unknown'
                                ? 'tag-ready'
                                : 'tag-neutral'
                        }`}
                        title={workloadTip(d.workload)}
                      >
                        {i + 1}/{det.dispatches.length} · {workloadTip(d.workload)}
                      </span>
                      <span className="tag tag-neutral">{d.status}</span>
                      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10 }}>
                        {d.dispatchId.slice(0, 12)}
                      </span>
                    </div>
                    {d.attribution && <div className="prov-row">{attributionText(d.attribution)}</div>}
                    <div className="kv">
                      <div className="k">分类依据</div>
                      <div className="v" style={{ fontSize: 10.5, textAlign: 'left' }}>
                        {d.classificationReason}
                      </div>
                    </div>
                    {d.signals.length > 0 ? (
                      <div className="prov-row warn" style={{ marginTop: 4 }}>
                        <span>
                          线索：{d.signals.map(signalTip).join(' · ')}（仅事实或规则提示，不单独判为浪费）
                        </span>
                      </div>
                    ) : null}
                    <div className="meta-row" style={{ marginTop: 4 }}>
                      <span className="tag tag-neutral">{provTip(d.provenance)}</span>
                      <span className="tag tag-neutral">{fmtTok(d.tokens.total)} Token</span>
                      {d.retryOf ? <span className="tag tag-orange">retry_of {d.retryOf.slice(0, 8)}</span> : null}
                      {d.followUpOf ? (
                        <span className="tag tag-neutral">follow_up {d.followUpOf.slice(0, 8)}</span>
                      ) : null}
                    </div>
                  </div>
                ))
              ) : (
                <div className="empty-state" style={{ padding: 8 }}>
                  无派发记录
                </div>
              )
            ) : (
              <div className="empty-state" style={{ padding: 8 }}>
                {state.loadingDetailKey ? '正在加载派发分类…' : '暂无派发详情'}
              </div>
            )}
          </div>

          <div className="pane-section">
            <div className="section-title">
              <span>单步 Token 账单</span>
              <span>{st.tokens.turns} 轮</span>
            </div>
            <div className="token-card">
              <div className="tok-grid">
                <div className="kv">
                  <div className="k">总 Token</div>
                  <div className="v" style={{ color: 'var(--cyan)' }}>
                    {fmtTok(st.tokens.total)}
                  </div>
                </div>
                <div className="kv">
                  <div className="k">Cache 命中</div>
                  <div className="v">{st.tokens.cacheHitRate}%</div>
                </div>
                <div className="kv">
                  <div className="k">非缓存 Input</div>
                  <div className="v">{fmtTok(st.tokens.input)}</div>
                </div>
                <div className="kv">
                  <div className="k">Output</div>
                  <div className="v">{fmtTok(st.tokens.output)}</div>
                </div>
              </div>
              <div className={`prov-row${st.provenance.startsWith('exact') ? '' : ' warn'}`}>
                <Icon name={provenanceIcon(st.provenance)} size={12} />
                <span>{provTip(st.provenance)}</span>
              </div>
            </div>
          </div>

          <div className="pane-section">
            <div className="section-title">
              <span>脱敏摘录</span>
            </div>
            <div className="tabs-inline">
              <button
                className={`tab-btn${state.previewTab === 'spec' ? ' active' : ''}`}
                data-ptab="spec"
                type="button"
                onClick={() => dashboardActions.setPreviewTab('spec')}
              >
                Spec
              </button>
              <button
                className={`tab-btn${state.previewTab === 'result' ? ' active' : ''}`}
                data-ptab="result"
                type="button"
                onClick={() => dashboardActions.setPreviewTab('result')}
              >
                回执
              </button>
            </div>
            <div className="preview-box">{preview}</div>
          </div>

          <SnapshotReviewCard
            entityKind={state.entityKind}
            botName={state.botName}
            projectKey={state.projectKey}
            scope={{ kind: 'task', specKey: state.stepsPayload.specKey, runId: st.runId, taskId: st.id }}
            dispatchOptions={(det?.dispatches || []).map((d) => ({ id: d.dispatchId, label: d.dispatchId.slice(0, 10) }))}
          />
        </>
      )
    }
  }

  // ── Sub-task node selected ──────────────────────────────────────────────
  const selectedSpec = findSpec(dash, state.selectedSpecKey)
  if ((state.selectedSpecKey && !selectedSpec) || (!selectedSpec && state.targetNotice)) {
    return (
      <div className="pane-section target-invalid" data-target-invalid="1" role="status">
        <div className="section-title">
          <span>目标已失效</span>
        </div>
        <div className="preview-box">
          {state.targetNotice ||
            `目标需求「${state.selectedSpecKey || ''}」已失效，已停留在当前项目，请重新选择。`}
        </div>
        <div className="prov-row">不会自动改用其他需求或任务发起分析。</div>
      </div>
    )
  }
  const sp = selectedSpec || dash.specs[0]
  if (!sp) {
    return <div className="empty-state">暂无可选中对象</div>
  }
  const node = state.selectedKind === 'node' ? findNode(dash, sp.specKey, state.selectedNodeId) : null

  if (node) {
    const tlNode = state.mode === 'timeline' ? findTimelineNode(state.timeline, sp.specKey, node.id) : null
    const timeMetrics = tlNode?.metrics || node.time || null
    const timeScopeLabel = state.mode === 'timeline' ? timelineRangeLabel(state.timelineRange) : '全部'
    const cpEntry = criticalEntry(sp.criticalPath, node.id)
    const cpRole = criticalRole(sp.criticalPath, node.id)
  return (
    <>
      {state.targetNotice ? (
        <div className="pane-section target-invalid" data-target-invalid="1" role="status">
          <div className="prov-row warn">{state.targetNotice}</div>
        </div>
      ) : null}
      <div className="pane-section">
        <div className="section-title">
          <span>{node.isSpecLevelSlot ? '未匹配子票的任务' : `子任务 · ${node.issueNumber ? '#' + node.issueNumber : 'TASK'}`}</span>
            <span>{sp.shortLabel.slice(0, 12)}</span>
          </div>
          <div className="detail-title">{node.title}</div>
          {node.isSpecLevelSlot && (
            <p className="si-muted">
              历史 {node.historyStepCount} 项已计入累计。这些任务未匹配到本需求的子票，可能包含其他需求的工作。一个任务可多次派发。
            </p>
          )}
          <div className="meta-row">
            <span className={`tag tag-${node.status}`}>
              <Icon name={statusIcon(node.status)} size={10} />
              {statusTip(node.status)}
            </span>
            {node.githubState ? <span className="tag tag-neutral">GH: {node.githubState}</span> : null}
            {node.localState ? <span className="tag tag-cyan">Local: {node.localState}</span> : null}
            <MiniBadges node={node} />
          </div>
          <div className="jump-row">
            {node.workspaceId ? (
              <button
                className="icon-btn"
                data-nav="workspace"
                title="打开工作区"
                type="button"
                onClick={() =>
                  void dashboardActions.navOpenTarget({ kind: 'workspace', workspaceId: node.workspaceId })
                }
              >
                <Icon name="folder" size={12} />
              </button>
            ) : null}
            {node.terminalId ? (
              <button
                className="icon-btn"
                data-nav="terminal"
                title="聚焦终端"
                type="button"
                onClick={() =>
                  void dashboardActions.navOpenTarget({
                    kind: 'terminal',
                    terminalId: node.terminalId,
                    workspaceId: node.workspaceId || ''
                  })
                }
              >
                <Icon name="terminal" size={12} />
              </button>
            ) : null}
            {sp.itemNumber ? (
              <button
                className="icon-btn"
                data-nav="item"
                title={`跳 Orca Item #${sp.itemNumber}`}
                type="button"
                onClick={() =>
                  void dashboardActions.navOpenTarget({
                    kind: 'item',
                    itemNumber: sp.itemNumber,
                    botName: sp.ownerName || '',
                    chatId: sp.chatId || ''
                  })
                }
              >
                <Icon name="bot" size={12} />
              </button>
            ) : null}
            {node.url ? (
              <button
                className="icon-btn"
                data-ext={node.url}
                title="在浏览器打开 Issue"
                type="button"
                onClick={() => dashboardActions.openExternalUrl(node.url || '')}
              >
                <Icon name="external-link" size={12} />
                Issue
              </button>
            ) : null}
            {node.prs.map((p) => (
              <button
                key={p.number}
                className={`icon-btn${p.mergeable === 'CONFLICTING' ? ' active' : ''}`}
                data-ext={p.url}
                title={`PR #${p.number} (${p.state}${p.isDraft ? ' Draft' : ''} · ${p.mergeable})`}
                type="button"
                onClick={() => dashboardActions.openExternalUrl(p.url)}
              >
                <Icon name="git-merge" size={11} />#{p.number}
              </button>
            ))}
          </div>
        </div>
        <div className="pane-section">
          <div className="section-title">
            <span>执行时间</span>
            <span>{timeScopeLabel}</span>
          </div>
          <TimeMetricsCard m={timeMetrics} />
        </div>
        {sp.criticalPath && cpRole ? (
          <div className="pane-section" data-critical-node-role={cpRole}>
            <div className="section-title">
              <span>关键路径影响</span>
              <span>
                {cpEntry?.critical ? '关键路径 · 零余量' : cpRole === 'slack' ? '有余量分支' : '未参与'}
              </span>
            </div>
            {cpEntry ? (
              <div className="token-card cp-node-card">
                <div className="tok-grid">
                  <div className="kv" title="在不推迟路径长度的前提下可延迟的时间">
                    <div className="k">可延迟时间</div>
                    <div
                      className="v"
                      style={{ color: cpEntry.critical ? 'var(--amber)' : 'var(--emerald)' }}
                    >
                      {fmtDurLong(cpEntry.slackSec)}
                    </div>
                  </div>
                  <div className="kv" title="本任务权重归零后路径长度的最大缩短量">
                    <div className="k">归零影响</div>
                    <div className="v">{fmtDurLong(cpEntry.impactSec)}</div>
                  </div>
                  <div className="kv">
                    <div className="k">自身历时</div>
                    <div className="v">{fmtDurLong(cpEntry.durationSec)}</div>
                  </div>
                  <div className="kv" title="最早开始 → 最早结束（相对路径起点）">
                    <div className="k">最早窗口</div>
                    <div className="v">
                      {fmtDurLong(cpEntry.earliestStartSec)} → {fmtDurLong(cpEntry.earliestFinishSec)}
                    </div>
                  </div>
                  <div className="kv" title="最晚开始 → 最晚结束（相对路径起点）">
                    <div className="k">最晚窗口</div>
                    <div className="v">
                      {fmtDurLong(cpEntry.latestStartSec)} → {fmtDurLong(cpEntry.latestFinishSec)}
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="cp-empty">
                未参与关键路径：数据缺口、时间冲突或环路；详见 Spec 概览中的缺口说明。
              </div>
            )}
          </div>
        ) : null}
        <div className="pane-section">
          <div className="section-title">
            <span>双账单 Token 归因</span>
            <span className="sec-right-mono">{node.tokens.historicalTotal.primaryModel || '—'}</span>
          </div>
          <TokenCard ledger={node.tokens} coordApprox={null} />
        </div>
        {node.prs.length ? (
          <div className="pane-section">
            <div className="section-title">
              <span>关联 PR 与 SHA 对照</span>
            </div>
            {node.prs.map((p) => (
              <div
                key={p.number}
                className="kv"
                style={{ marginBottom: 4, cursor: 'pointer' }}
                data-ext={p.url}
                onClick={() => dashboardActions.openExternalUrl(p.url)}
              >
                <div className="k">
                  #{p.number} {p.isDraft ? 'Draft' : p.state} · {p.mergeable}
                </div>
                <div className="v" style={{ fontSize: 10 }}>
                  R:{p.remoteHeadSha.slice(0, 7)}{' '}
                  {p.localHeadSha ? `L:${p.localHeadSha.slice(0, 7)}` : ''} {p.headDiff ? '⚠' : ''}
                </div>
              </div>
            ))}
          </div>
        ) : null}
        <div className="pane-section">
          <div className="section-title">
            <span>上下游依赖</span>
          </div>
          <div>
            {node.deps.map((d) => (
              <button
                key={d}
                className="dep-chip"
                data-jump-spec={sp.specKey}
                data-jump-node={d}
                title={`前置依赖：${d.replace(/^gh-/, '#')}（点击跳转）`}
                type="button"
                onClick={() => void dashboardActions.jumpToNode(sp.specKey, d)}
              >
                ← {d.replace(/^gh-/, '#')}
              </button>
            ))}
            {node.crossDepsIn.map((c) => (
              <button
                key={`in-${c.peerSpecKey || ''}-${c.peerNodeId}`}
                className="dep-chip"
                data-jump-spec={c.peerSpecKey || ''}
                data-jump-node={c.peerNodeId}
                title={`跨 Spec 前置依赖：${c.label}（点击跳转）`}
                type="button"
                onClick={() => {
                  if (c.peerSpecKey) void dashboardActions.jumpToNode(c.peerSpecKey, c.peerNodeId)
                }}
              >
                <Icon name="arrow-up-right" size={9} />
                {c.label}
              </button>
            ))}
            {node.crossDepsOut.map((c) => (
              <button
                key={`out-${c.peerSpecKey || ''}-${c.peerNodeId}`}
                className="dep-chip"
                data-jump-spec={c.peerSpecKey || ''}
                data-jump-node={c.peerNodeId}
                title={`下游跨 Spec 依赖：${c.label}（点击跳转）`}
                type="button"
                onClick={() => {
                  if (c.peerSpecKey) void dashboardActions.jumpToNode(c.peerSpecKey, c.peerNodeId)
                }}
              >
                →{c.label}
              </button>
            ))}
            {node.deps.length + node.crossDepsIn.length + node.crossDepsOut.length === 0 ? (
              <span style={{ color: 'var(--text-muted)', fontSize: 10.5 }}>无显式依赖</span>
            ) : null}
          </div>
        </div>
      </>
    )
  }

  // ── Spec summary inspector ──────────────────────────────────────────────
  const tlLane = state.mode === 'timeline' ? state.timeline?.lanes.find((l) => l.specKey === sp.specKey) || null : null
  const specTimeMetrics = tlLane?.metrics || sp.time || null
  const specDurations = tlLane?.durations || sp.durationMetrics || null
  const specTimeScope = state.mode === 'timeline' ? timelineRangeLabel(state.timelineRange) : '全部'
  const runId =
    state.mode === 'run' ? state.runId || dash.selectedRunId : state.mode === 'timeline' ? state.timelineRunId : null
  const scope: SnapshotScopeRequest = runId ? { kind: 'run', runId } : { kind: 'requirement', specKey: sp.specKey }
  const scopeLabel = runId ? 'Run' : '需求'
  const counts = sp.counts
  return (
    <div className="spec-inspector" key={runId || sp.specKey}>
      {state.targetNotice && (
        <div className="si-notice" data-target-invalid="1" role="status">
          <Icon name="alert-triangle" size={14} />
          <span>{state.targetNotice}</span>
        </div>
      )}
      <section className="pane-section si-overview">
        <div className="si-heading">
          <span>{scopeLabel}概览</span>
          <small title={sp.repo || undefined}>{sp.repo || '本地'}</small>
        </div>
        <h2>{sp.title}</h2>
        <div className="si-line">
          <span>
            {counts.total ? (
              <>
                已完成{' '}
                <b>
                  {counts.completed} / {counts.total}
                </b>
              </>
            ) : (
              '任务进度'
            )}
          </span>
          <strong className="si-percent">{counts.total ? counts.progressPct + '%' : '暂无任务'}</strong>
        </div>
        {counts.total > 0 && (
          <div className="si-bar" aria-hidden="true">
            <i style={{ width: counts.progressPct + '%' }} />
          </div>
        )}
        {counts.total > 0 && (
          <div className="si-states">
            {counts.blocked > 0 && <span className="si-risk">{counts.blocked} 阻塞</span>}
            {counts.failed > 0 && <span className="si-risk">{counts.failed} 失败</span>}
            {counts.inProgress > 0 && <span>{counts.inProgress} 进行中</span>}
            {counts.ready > 0 && <span>{counts.ready} 就绪</span>}
            {counts.pending > 0 && <span>{counts.pending} 待开始</span>}
          </div>
        )}
        <div className="si-links">
          {sp.itemNumber ? (
            <button
              type="button"
              data-nav="item"
              title="在 Orca 中打开 Item"
              onClick={() =>
                void dashboardActions.navOpenTarget({
                  kind: 'item',
                  itemNumber: sp.itemNumber,
                  botName: sp.ownerName || '',
                  chatId: sp.chatId || ''
                })
              }
            >
              <Icon name="bot" size={12} /> Item #{sp.itemNumber}
            </button>
          ) : null}
          {sp.parentIssueUrl && (
            <button
              type="button"
              data-ext={sp.parentIssueUrl}
              title="打开 GitHub 母票"
              onClick={() => dashboardActions.openExternalUrl(sp.parentIssueUrl || '')}
            >
              <Icon name="external-link" size={12} /> 母票{sp.parentIssueNumber ? ' #' + sp.parentIssueNumber : ''}
            </button>
          )}
          {sp.attribution && (
            <details>
              <summary>派发归属 · 纳入 {sp.tokens.dispatchCountTotal} 次</summary>
              <div>原生来源 {sp.attribution.origin} · 事项链接 {sp.attribution.link} · 派发链继承 {sp.attribution.inherited}</div>
              {sp.attribution.run > 0 && <div>按单一需求 Run 推断 {sp.attribution.run} 次</div>}
              <div>已排除其他事项 {sp.attribution.other} 次 · 待核实 {sp.attribution.pending} 次</div>
              <div>按 Item 核算，子票匹配只用于展示业务去向。</div>
            </details>
          )}
          {(sp.currentRunId || sp.historicalRunIds.length > 0) && (
            <details>
              <summary>{sp.historicalRunIds.length + (sp.currentRunId ? 1 : 0)} 个 Run</summary>
              {sp.currentRunId && <div>当前　{sp.currentRunId}</div>}
              {sp.historicalRunIds.map((id) => (
                <div key={id}>历史　{id}</div>
              ))}
            </details>
          )}
        </div>
        {(sp.itemWaitText || sp.itemQuestion) && (
          <div className="si-attention">
            <strong>等待人工处理</strong>
            <div className="preview-box">{sp.itemQuestion || sp.itemWaitText}</div>
          </div>
        )}
        <div data-analysis-detail={scope.kind}>
          <AnalysisEntryButtons
            scope={{
              ...scope,
              entityKind: state.entityKind,
              botName: state.botName,
              projectKey: state.entityKind === 'project' ? state.projectKey : null
            }}
            label={runId ? 'Run ' + runId : '需求 ' + sp.specKey}
          />
        </div>
      </section>
      <section className="pane-section">
        <div className="si-heading">
          <span>
            <Icon name="clock" />
            耗时与并行
          </span>
          <small>
            {specDurations?.scope === 'run' ? '单 Run' : '需求'} · {specTimeScope}
          </small>
        </div>
        {specDurations ? <RequirementTimeCard m={specDurations} /> : <TimeMetricsCard m={specTimeMetrics} />}
      </section>
      <section className="pane-section">
        <div className="si-heading">
          <span>
            <Icon name="layers" />
            Token 账单
          </span>
          <small>{dash.mode === 'run' ? '单 Run' : sp.attribution ? '按派发归属' : '全部关联 Run'}</small>
        </div>
        <TokenCard ledger={sp.tokens} coordApprox={sp.coordinatorApprox} coordUsage={sp.coordinatorUsage} summary />
      </section>
      <section className="pane-section">
        <div className="si-heading">
          <span>
            <Icon name="git-branch" />
            关键路径与余量
          </span>
          {sp.criticalPath && (
            <small>
              {sp.criticalPath.provisional ? '暂估 · ' : ''}截至 {fmtAbsTs(sp.criticalPath.asOf)}
            </small>
          )}
        </div>
        <CriticalPathCard cp={sp.criticalPath} specKey={sp.specKey} />
      </section>
      <details className="si-snapshot">
        <summary>固定快照与只读复查</summary>
        <SnapshotReviewCard
          entityKind={state.entityKind}
          botName={state.botName}
          projectKey={state.projectKey}
          scope={scope}
          showAnalysis={false}
        />
      </details>
    </div>
  )
}
