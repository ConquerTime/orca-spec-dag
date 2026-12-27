import { useEffect, useMemo, useState } from 'react'
import type {
  EntityKind,
  SnapshotCreateResponse,
  SnapshotMeta,
  SnapshotQueryResponse,
  SnapshotScopeRequest,
  SnapshotSummaryData,
  SnapshotTasksData,
  SnapshotTurnsData
} from '../../../../plugin/src/protocol'
import { getPreviewData, rpc } from '../../bridge/orcaBridge'
import { fmtAbsTs, fmtDurLong, fmtTok } from '../../lib/format'
import AnalysisEntryButtons from '../analysis/AnalysisEntryButtons'

type Props = {
  entityKind: EntityKind
  botName: string | null
  projectKey: string | null
  scope: SnapshotScopeRequest
  showAnalysis?: boolean
  dispatchOptions?: Array<{ id: string; label: string }>
}

type Loaded = {
  meta: SnapshotMeta
  summary: SnapshotQueryResponse<SnapshotSummaryData>
  tasks: SnapshotQueryResponse<SnapshotTasksData>
  turns: SnapshotQueryResponse<SnapshotTurnsData>
}

export default function SnapshotReviewCard({
  entityKind, botName, projectKey, scope, dispatchOptions, showAnalysis = true
}: Props) {
  const preview = useMemo(() => getPreviewData(), [])
  const [activeScope, setActiveScope] = useState<SnapshotScopeRequest>(scope)
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [incompatibleHint, setIncompatibleHint] = useState<string | null>(preview?.snapshot?.incompatibleHint || null)

  useEffect(() => {
    setActiveScope(scope)
    setLoaded(null)
    setError(null)
    const ps = preview?.snapshot
    if (ps?.summary && ps?.tasks && ps?.turns) {
      setLoaded({ meta: ps.summary.meta, summary: ps.summary, tasks: ps.tasks, turns: ps.turns })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope.kind, scope.specKey, scope.runId, scope.taskId, scope.dispatchId])

  function withEntityContext(s: SnapshotScopeRequest): SnapshotScopeRequest {
    return {
      ...s,
      entityKind,
      botName: s.kind === 'run' || s.kind === 'task' || s.kind === 'dispatch' ? entityKind === 'bot' ? botName : null : botName,
      projectKey: entityKind === 'project' ? projectKey : null
    }
  }

  async function pinAndQuery(s: SnapshotScopeRequest) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const created: SnapshotCreateResponse = await rpc('snapshot.create', withEntityContext(s))
      const snapshotId = created.meta.snapshotId
      const revision = created.meta.versions.revision
      const [summary, tasks, turns] = await Promise.all([
        rpc('snapshot.query', { snapshotId, revision, kind: 'summary' }),
        rpc('snapshot.query', { snapshotId, revision, kind: 'tasks' }),
        rpc('snapshot.query', { snapshotId, revision, kind: 'turns' })
      ])
      setLoaded({
        meta: created.meta,
        summary: summary as SnapshotQueryResponse<SnapshotSummaryData>,
        tasks: tasks as SnapshotQueryResponse<SnapshotTasksData>,
        turns: turns as SnapshotQueryResponse<SnapshotTurnsData>
      })
      setIncompatibleHint(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : '固定范围失败')
      try {
        const status = await rpc('snapshot.status', undefined)
        if (!status.compatible && status.hint) setIncompatibleHint(status.hint)
      } catch {
        // keep original error
      }
    } finally {
      setBusy(false)
    }
  }

  async function initializeIndex() {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const status = await rpc('snapshot.initialize', undefined)
      setIncompatibleHint(status.compatible ? null : status.hint)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : '初始化索引失败')
    } finally {
      setBusy(false)
    }
  }

  async function nextPage(kind: 'tasks' | 'turns') {
    if (!loaded || busy) return
    const current = kind === 'tasks' ? loaded.tasks : loaded.turns
    const cursor = current.page.nextCursor
    if (!cursor) return
    setBusy(true)
    try {
      const next = await rpc('snapshot.query', {
        snapshotId: loaded.meta.snapshotId,
        revision: loaded.meta.versions.revision,
        kind,
        cursor
      })
      if (kind === 'tasks') {
        const page = next as SnapshotQueryResponse<SnapshotTasksData>
        setLoaded({
          ...loaded,
          tasks: {
            ...page,
            data: { tasks: [...loaded.tasks.data.tasks, ...page.data.tasks] }
          }
        })
      } else {
        const page = next as SnapshotQueryResponse<SnapshotTurnsData>
        setLoaded({
          ...loaded,
          turns: {
            ...page,
            data: { turns: [...loaded.turns.data.turns, ...page.data.turns] }
          }
        })
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '分页加载失败')
    } finally {
      setBusy(false)
    }
  }

  const selectedDispatch = activeScope.kind === 'dispatch' ? activeScope.dispatchId : null
  const entryLabel =
    activeScope.kind === 'requirement'
      ? `需求 ${activeScope.specKey || ''}`.trim()
      : activeScope.kind === 'run'
        ? `Run ${activeScope.runId || ''}`.trim()
        : activeScope.kind === 'task'
          ? `任务 ${activeScope.taskId || ''}`.trim()
          : `派发 ${activeScope.dispatchId || ''}`.trim()
  return (
    <div className="pane-section snapshot-card" data-snapshot-kind={activeScope.kind} data-snapshot-dispatch={selectedDispatch || ''}>
      <div className="section-title">
        <span>只读复查 · 固定范围与版本</span>
        <span>{loaded ? `rev ${loaded.meta.versions.revision}` : '未固定'}</span>
      </div>
      <div className="meta-row">
        <button
          className={`tab-btn${activeScope.kind === 'task' || activeScope.kind !== 'dispatch' ? ' active' : ''}`}
          data-snapshot-scope="primary"
          type="button"
          onClick={() => setActiveScope(scope)}
        >
          {scope.kind === 'requirement' ? '需求范围' : scope.kind === 'run' ? 'Run 范围' : '任务范围'}
        </button>
        {(dispatchOptions || []).map((d) => (
          <button
            key={d.id}
            className={`tab-btn${activeScope.kind === 'dispatch' && activeScope.dispatchId === d.id ? ' active' : ''}`}
            data-snapshot-dispatch-pick={d.id}
            type="button"
            onClick={() => setActiveScope({ ...scope, kind: 'dispatch', dispatchId: d.id })}
          >
            派发 {d.label}
          </button>
        ))}
      </div>
      {showAnalysis && (
        <div className="meta-row" style={{ marginTop: 6 }} data-analysis-detail={activeScope.kind}>
          <AnalysisEntryButtons scope={withEntityContext(activeScope)} label={entryLabel} />
        </div>
      )}
      <div className="meta-row" style={{ marginTop: 6 }}>
        <button
          className="icon-btn"
          data-snapshot-pin="1"
          type="button"
          disabled={busy}
          onClick={() => void pinAndQuery(activeScope)}
        >
          {busy ? '查询中…' : '固定并查询'}
        </button>
        {incompatibleHint ? (
          <button className="icon-btn" data-snapshot-init="1" type="button" disabled={busy} onClick={() => void initializeIndex()}>
            初始化索引
          </button>
        ) : null}
      </div>
      {incompatibleHint ? (
        <div className="prov-row warn" data-snapshot-hint="incompatible">
          <span>{incompatibleHint}</span>
        </div>
      ) : null}
      {error ? (
        <div className="prov-row warn" data-snapshot-error="1">
          <span>{error}</span>
        </div>
      ) : null}
      {!loaded && !error ? (
        <div className="empty-state" style={{ padding: 8 }}>
          选定{scope.kind === 'requirement' ? '需求' : scope.kind === 'run' ? ' Run ' : '任务/派发'}后点击固定，记录时区、截止时刻与版本；复盘期间源数据更新不改变旧结果。
        </div>
      ) : null}
      {loaded ? (
        <>
          <div className="token-card" data-snapshot-meta="1" style={{ marginBottom: 6 }}>
            <div className="meta-row">
              <span className="tag tag-neutral">rev {loaded.meta.versions.revision}</span>
              <span className="tag tag-neutral">schema v{loaded.meta.versions.schemaVersion}</span>
              <span className="tag tag-neutral">规则 {loaded.meta.versions.rulesVersion}</span>
              <span className="tag tag-cyan" title={loaded.meta.versions.dataVersion}>
                数据版本 {loaded.meta.versions.dataVersion.slice(0, 8)}
              </span>
            </div>
            <div className="kv">
              <div className="k">范围</div>
              <div className="v" style={{ fontSize: 10.5, textAlign: 'left' }}>
                {loaded.meta.scope.label} · Runs {loaded.meta.scope.runIds.join(' / ') || '—'}
              </div>
            </div>
            <div className="kv">
              <div className="k">时区 / 数据时间</div>
              <div className="v" style={{ fontSize: 10.5, textAlign: 'left' }}>
                {loaded.meta.tz} · {loaded.meta.dataAt}
              </div>
            </div>
            <div className="kv">
              <div className="k">固定截止</div>
              <div className="v" style={{ fontSize: 10.5, textAlign: 'left' }}>
                {fmtAbsTs(loaded.meta.asOf)} ({loaded.meta.asOfIso})
              </div>
            </div>
          </div>
          <div className="token-card" data-snapshot-summary="1" style={{ marginBottom: 6 }}>
            <div className="section-title">
              <span>摘要</span>
              <span>{loaded.summary.data.missingReasons.length ? `${loaded.summary.data.missingReasons.length} 项缺失` : '无缺失'}</span>
            </div>
            <div className="kv">
              <div className="k">交付 / 处理 / 编排 / 执行</div>
              <div className="v" style={{ fontSize: 10.5, textAlign: 'left' }}>
                {(['delivery', 'processing', 'orchestration', 'execution'] as const)
                  .map((k) => fmtDurLong(loaded.summary.data.durations.durations[k].durationSec))
                  .join(' / ')}
              </div>
            </div>
            <div className="kv">
              <div className="k">活跃 / 累计派发 / 平均并行</div>
              <div className="v" style={{ fontSize: 10.5, textAlign: 'left' }}>
                {fmtDurLong(loaded.summary.data.execution.activeSec)} / {fmtDurLong(loaded.summary.data.execution.dispatchSumSec)} /{' '}
                {loaded.summary.data.execution.avgParallelism ?? '—'}（峰值 {loaded.summary.data.execution.dispatchPeak}）
              </div>
            </div>
            <div className="kv">
              <div className="k">Worker / 协调者 / 合计</div>
              <div className="v" style={{ fontSize: 10.5, textAlign: 'left' }}>
                {fmtTok(loaded.summary.data.tokens.workerTotal)} / {fmtTok(loaded.summary.data.tokens.coordinatorTotal)} /{' '}
                {fmtTok(loaded.summary.data.tokens.combinedTotal)}
                {loaded.summary.data.tokens.coordinatorSharePct !== null
                  ? `（协调占比 ${loaded.summary.data.tokens.coordinatorSharePct}%）`
                  : ''}
              </div>
            </div>
            <div className="kv">
              <div className="k">返工 Token 占比</div>
              <div className="v" style={{ fontSize: 10.5, textAlign: 'left' }}>
                {loaded.summary.data.tokens.reworkTokensPct !== null ? `${loaded.summary.data.tokens.reworkTokensPct}%` : '—'} ·{' '}
                {fmtTok(loaded.summary.data.tokens.reworkTokens)}
              </div>
            </div>
            {loaded.summary.data.missingReasons.slice(0, 12).map((r) => (
              <div key={r.code} className="prov-row warn" data-missing-code={r.code}>
                <span>{r.message}</span>
              </div>
            ))}
          </div>
          <div className="token-card" data-snapshot-tasks="1" style={{ marginBottom: 6 }}>
            <div className="section-title">
              <span>任务关系</span>
              <span>
                {loaded.tasks.data.tasks.length}/{loaded.tasks.page.total}
                {loaded.tasks.page.paged ? ' · 已分页' : ''}
              </span>
            </div>
            {loaded.tasks.data.tasks.map((t) => (
              <div key={t.taskKey} data-snapshot-task={t.taskKey} style={{ marginBottom: 4 }}>
                <div className="meta-row">
                  <span className={`tag tag-${t.nodeStatus}`}>{t.status}</span>
                  <span className="tag tag-neutral">{t.taskKey}</span>
                  <span className={`tag ${t.isRework ? 'tag-orange' : 'tag-neutral'}`}>{t.workload}</span>
                  <span className="tag tag-neutral">{fmtTok(t.tokens.bucket.total)} Token</span>
                </div>
                <div style={{ fontSize: 10.5 }}>{t.label}</div>
                {t.deps.length > 0 ? (
                  <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                    前置：{t.deps.map((d) => `${d.ref}${d.crossRun ? '（跨 Run）' : ''}${d.resolved ? '' : '（未匹配）'}`).join('、')}
                  </div>
                ) : null}
              </div>
            ))}
            {loaded.tasks.page.hasMore ? (
              <button
                className="icon-btn"
                data-snapshot-more="tasks"
                type="button"
                disabled={busy}
                onClick={() => void nextPage('tasks')}
              >
                下一页（{loaded.tasks.page.nextCursor}）
              </button>
            ) : null}
            {loaded.tasks.page.note ? <div className="prov-row warn">{loaded.tasks.page.note}</div> : null}
          </div>
          <div className="token-card" data-snapshot-turns="1">
            <div className="section-title">
              <span>逐轮用量</span>
              <span>
                {loaded.turns.data.turns.length}/{loaded.turns.page.total}
                {loaded.turns.page.paged ? ' · 已分页' : ''}
              </span>
            </div>
            {loaded.turns.data.turns.map((turn) => (
              <div key={turn.turnId} className="meta-row" data-snapshot-turn={turn.turnId} style={{ marginBottom: 2 }}>
                <span className={`tag ${turn.kind === 'coordinator' ? 'tag-violet' : turn.missing ? 'tag-orange' : 'tag-neutral'}`}>
                  {turn.kind}
                </span>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10 }}>
                  {turn.dispatchId || turn.runId || '—'}
                </span>
                <span style={{ fontSize: 10 }}>{fmtAbsTs(turn.at)}</span>
                <span className="tag tag-neutral">{fmtTok(turn.total)}</span>
                {turn.reason ? <span className="tag tag-orange">{turn.reason}</span> : null}
              </div>
            ))}
            {loaded.turns.page.hasMore ? (
              <button
                className="icon-btn"
                data-snapshot-more="turns"
                type="button"
                disabled={busy}
                onClick={() => void nextPage('turns')}
              >
                下一页（{loaded.turns.page.returned}/{loaded.turns.page.total}）
              </button>
            ) : null}
            {loaded.turns.page.note ? (
              <div className="prov-row warn" data-snapshot-page-note="1">
                {loaded.turns.page.note}
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  )
}
