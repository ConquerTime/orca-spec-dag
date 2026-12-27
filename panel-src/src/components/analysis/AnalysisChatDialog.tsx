import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  AnalysisChatCapabilities,
  AnalysisChatInput,
  AnalysisChatRecord,
  AnalysisChatStatus,
  AnalysisPrepareResult
} from '../../../../plugin/src/protocol'
import { buildCopyText } from '../../../../plugin/src/analysisMessage'
import { getPreviewData, rpc } from '../../bridge/orcaBridge'
import { Diagnostics, ReceiptDetails, fmtAt } from './AnalysisDetails'
import { fmtTok } from '../../lib/format'
import { copyToClipboard } from '../../lib/clipboard'
import {
  ANALYSIS_QUESTION_TYPES,
  buildQuestionPrompt,
  type AnalysisQuestionType
} from '../../lib/analysisQuestion'
import { dashboardActions, useDashboardStore } from '../../store/useDashboardStore'
import { Icon } from '../icons/Icon'

const topics: Record<AnalysisQuestionType, [string, string]> = {
  综合复盘: ['layers', '结合交付时间与用量，找出主要问题并给出改进建议。'],
  耗时: ['clock', '区分交付、等待和实际执行，找出最影响交付的环节。'],
  Token: ['target', '拆解输入、输出、缓存和协调开销，定位用量集中在哪里。'],
  编排: ['git-branch', '核对任务依赖、并行机会和协调瓶颈。'],
  重复劳动: ['rotate-ccw', '查找返工、重试与重复调用，并说明判断依据。'],
  自定义问题: ['help', '围绕你的问题，在选定范围内查找证据。']
}

const AGENT_OPTIONS = ['claude', 'codex', 'omp', 'antigravity', 'gemini', 'opencode', 'pi', 'dsh']

function asQuestionType(raw: string | null | undefined): AnalysisQuestionType {
  return (ANALYSIS_QUESTION_TYPES as readonly string[]).includes(raw || '')
    ? (raw as AnalysisQuestionType)
    : '综合复盘'
}

function newAnalysisId(): string {
  return `analysis-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function statusTone(status: AnalysisChatStatus): string {
  switch (status) {
    case 'completed':
      return 'ok'
    case 'accepted':
    case 'running':
    case 'launching':
    case 'sending':
      return 'info'
    case 'send_unconfirmed':
    case 'launch_unconfirmed':
    case 'unconfirmed':
      return 'warn'
    default:
      return 'bad'
  }
}

export default function AnalysisChatDialog() {
  const preview = useMemo(() => getPreviewData(), [])
  const state = useDashboardStore()
  const target = state.analysisTarget
  const defaults = preview?.analysisFormDefaults
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const capsSequence = useRef(0)
  const recordsSequence = useRef(0)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyId, setHistoryId] = useState<string | null>(state.analysisFocusId)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [historyLoading, setHistoryLoading] = useState(true)
  const [material, setMaterial] = useState<'summary' | 'prompt' | 'preview'>('summary')
  const [caps, setCaps] = useState<AnalysisChatCapabilities | null>(null)
  const [capsLoading, setCapsLoading] = useState(true)
  const [capsError, setCapsError] = useState<string | null>(null)
  const [records, setRecords] = useState<AnalysisChatRecord[]>([])
  const [prepared, setPrepared] = useState<AnalysisPrepareResult | null>(preview?.analysisPrepare || null)
  const [preparing, setPreparing] = useState(false)
  const [prepareError, setPrepareError] = useState<string | null>(null)
  const [prepareNonce, setPrepareNonce] = useState(0)
  const [analysisId, setAnalysisId] = useState(
    () => preview?.analysisPrepare?.analysisId || preview?.analysisRecords?.[0]?.analysisId || newAnalysisId()
  )
  const [agent, setAgent] = useState(defaults?.agent || 'claude')
  const [model, setModel] = useState(defaults?.model || '')
  const [workspaceId, setWorkspaceId] = useState(defaults?.workspaceId || '')
  const [prompt, setPrompt] = useState(
    preview?.analysisPrepare?.prompt ||
      defaults?.prompt ||
      '$analyze-task 请基于脱敏摘要复盘本次交付：先列结论，再解释耗时、Token 与原因，区分已验证事实、合理推断和数据不足，并给出可验证的建议。'
  )
  const [summary, setSummary] = useState(preview?.analysisPrepare?.summary || defaults?.summary || '')
  const [scopeLabel, setScopeLabel] = useState(
    preview?.analysisPrepare?.scopeLabel || defaults?.scopeLabel || target?.label || ''
  )
  const [questionType, setQuestionType] = useState<AnalysisQuestionType>(() =>
    asQuestionType(preview?.analysisPrepare?.questionType || target?.questionType || defaults?.questionType)
  )
  const [question, setQuestion] = useState(preview?.analysisPrepare?.question || '')
  const [submitted, setSubmitted] = useState<AnalysisChatRecord | null>(() =>
    !target ? preview?.analysisRecords?.[0] || null : null
  )
  const record = historyId ? records.find(item => item.analysisId === historyId) : submitted
  const receipt = Boolean(historyId || submitted)
  const composing = !historyOpen && !receipt
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)

  async function loadCapabilities(nextWorkspaceId?: string, nextAgent?: string) {
    const seq = ++capsSequence.current
    setCapsLoading(true)
    setCapsError(null)
    try {
      const input: { workspaceId?: string; agent?: string } = {}
      const ws = nextWorkspaceId ?? workspaceId
      const ag = nextAgent || agent
      if (ws) input.workspaceId = ws
      if (ag) input.agent = ag
      const next = await rpc('analysis.chat.capabilities', input)
      if (seq !== capsSequence.current) return
      if (!next) throw new Error('没有可用的环境检测结果')
      setCaps(next)
      if (!ws && next.workspaces.length === 1) setWorkspaceId(next.workspaces[0].id)
    } catch (err) {
      if (seq !== capsSequence.current) return
      setCaps(null)
      setCapsError(err instanceof Error ? err.message : '能力检测失败')
    } finally {
      if (seq === capsSequence.current) setCapsLoading(false)
    }
  }

  async function loadRecords() {
    const seq = ++recordsSequence.current
    setHistoryError(null)
    setHistoryLoading(true)
    try {
      const res = await rpc('analysis.chat.list', undefined)
      if (seq === recordsSequence.current) setRecords(res.records || [])
    } catch (err) {
      if (seq === recordsSequence.current) setHistoryError(err instanceof Error ? err.message : '无法读取历史记录')
    } finally {
      if (seq === recordsSequence.current) setHistoryLoading(false)
    }
  }

  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    void loadCapabilities()
    void loadRecords()
    return () => el.close()
  }, [])

  useEffect(() => {
    heading.current?.focus({ preventScroll: true })
    setError(null)
    setCopied(null)
  }, [historyOpen, historyId, submitted?.analysisId])

  function showReceipt(next: AnalysisChatRecord) {
    if (!historyId || next.analysisId === submitted?.analysisId) setSubmitted(next)
    setRecords(prev => [next, ...prev.filter(item => item.analysisId !== next.analysisId)])
    void loadRecords()
  }

  useEffect(() => {
    if (!target) return
    let cancelled = false
    setPreparing(true)
    setPrepareError(null)
    const scopeInput = {
      kind: target.kind,
      specKey: target.specKey ?? null,
      runId: target.runId ?? null,
      taskId: target.taskId ?? null,
      dispatchId: target.dispatchId ?? null,
      ...(target.entityKind ? { entityKind: target.entityKind } : {}),
      botName: target.botName ?? null,
      projectKey: target.projectKey ?? null,
      ...(target.range ? { range: target.range } : {}),
      ...(typeof target.windowStart === 'number' ? { windowStart: target.windowStart } : {}),
      ...(typeof target.windowEnd === 'number' ? { windowEnd: target.windowEnd } : {}),
      ...(target.timezone ? { timezone: target.timezone } : {})
    }
    rpc('analysis.prepare', {
      scope: scopeInput,
      collaboration: target.collaboration,
      questionType: target.questionType || '综合复盘',
      question: target.question ?? null
    })
      .then((res) => {
        if (cancelled) return
        setPrepared(res)
        setAnalysisId(res.analysisId)
        setSummary(res.summary)
        setPrompt(res.prompt)
        setScopeLabel(res.scopeLabel)
        setQuestionType(res.questionType)
        setQuestion(res.question || '')
      })
      .catch((err) => {
        if (cancelled) return
        setPrepareError(err instanceof Error ? err.message : '固定点击时版本失败')
      })
      .finally(() => {
        if (!cancelled) setPreparing(false)
      })
    return () => {
      cancelled = true
    }
    // 对象、问题类型变化时重新固定点击时版本
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    target?.kind,
    target?.specKey,
    target?.runId,
    target?.taskId,
    target?.dispatchId,
    target?.windowStart,
    target?.windowEnd,
    target?.questionType,
    target?.question,
    target?.range,
    target?.entityKind,
    target?.botName,
    target?.projectKey,
    target?.timezone,
    prepareNonce
  ])

  function changeQuestionType(next: AnalysisQuestionType) {
    setQuestionType(next)
    setPrompt(buildQuestionPrompt(next, question, scopeLabel))
  }

  const draft: AnalysisChatInput = {
    analysisId: prepared?.analysisId || analysisId,
    agent,
    model: model.trim(),
    workspaceId: workspaceId || null,
    prompt: prompt.trim() || buildQuestionPrompt(questionType, question, scopeLabel),
    summary,
    questionType,
    question: questionType === '自定义问题' ? question.trim() || null : prepared?.question || null,
    scopeLabel,
    scope: target ? {
      kind: target.kind, specKey: target.specKey ?? null, runId: target.runId ?? null,
      taskId: target.taskId ?? null, dispatchId: target.dispatchId ?? null,
      entityKind: target.entityKind ?? null, botName: target.botName ?? null,
      projectKey: target.projectKey ?? null, label: scopeLabel
    } : null,
    snapshotId: prepared?.snapshotId || null,
    revision: prepared?.revision || null
  }

  async function startAnalysis() {
    if (!composing || !canStart) return
    setBusy(true)
    setError(null)
    try {
      showReceipt(await rpc('analysis.chat.start', draft))
    } catch (err) {
      setError(err instanceof Error ? err.message : '发起失败')
    } finally {
      setBusy(false)
    }
  }

  async function waitForReceipt() {
    if (busy || !record || !canWait) return
    setBusy(true)
    setError(null)
    try {
      const res = await rpc('analysis.chat.wait', { analysisId: record.analysisId, timeoutSec: 3 })
      showReceipt(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : '查询回执失败')
    } finally {
      setBusy(false)
    }
  }

  async function replayOriginal() {
    if (busy || !record || !canReplay) return
    setBusy(true)
    setError(null)
    try {
      const res = await rpc('analysis.chat.replay', { analysisId: record.analysisId })
      showReceipt(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : '按原 ID 恢复失败')
    } finally {
      setBusy(false)
    }
  }

  function startNewAnalysis() {
    setAnalysisId(newAnalysisId())
    setPrepared(null)
    setPrepareError(null)
    setSubmitted(null)
    setHistoryId(null)
    setMaterial('summary')
    setError(null)
    if (target) setPrepareNonce((n) => n + 1)
  }

  async function doCopy(text: string, key: string) {
    if (!text) return
    setError(null)
    const ok = await copyToClipboard(text, dialog.current ?? undefined)
    if (ok) {
      setCopied(key)
      setTimeout(() => setCopied((cur) => (cur === key ? null : cur)), 1600)
    } else {
      setError('复制失败：请手动选中文本复制')
    }
  }

  const blankUnpublished = record?.error?.code === 'identity_places_unpublished'
  const canWait = record?.requestId && !blankUnpublished && ['accepted', 'running', 'send_unconfirmed', 'unconfirmed'].includes(record.status)
  const canReplay = record && !blankUnpublished && (record.retryKind === 'send' || record.retryKind === 'launch')
  const workspaces = caps?.workspaces ?? []
  const workspace = workspaces.find(w => w.id === workspaceId)
  const blockers: string[] = []
  if (capsError) blockers.push('环境检测失败')
  if (caps) {
    if (!caps.cli.available) blockers.push('未找到 Orca CLI')
    else if (caps.cli.supportsChatSurface === false) blockers.push('当前 CLI 不支持原生对话')
    if (!caps.skill.available) blockers.push('缺少兼容的 analyze-task Skill')
    if (!caps.privateIndex.available) blockers.push('私有索引不可用')
    if (!workspaces.length) blockers.push('未找到本地工作区')
  }
  const unavailable = !capsLoading && blockers.length > 0
  const needsQuestion = questionType === '自定义问题' && !question.trim()
  const pendingScope = Boolean(target && !prepared) || preparing || Boolean(prepareError)
  const instruction = preparing ? '正在生成摘要…' : prepareError ? '请重新获取范围' :
    needsQuestion ? '请填写自定义问题' : capsLoading ? '正在检测对话环境…' :
    unavailable ? '' : !workspace ? '请选择目标工作区' :
    !model.trim() ? '请选择或填写模型' : ''
  const canStart = !busy && !pendingScope && !needsQuestion && !capsLoading && !unavailable &&
    Boolean(caps && workspace && model.trim())

  function copyDraft() {
    setMaterial('preview')
    void doCopy(buildCopyText(draft), 'draft')
  }

  const copyText = material === 'preview' && composing ? buildCopyText(draft) : ''
  const title = historyOpen ? '分析历史' : receipt ? '分析回执' : 'AI 分析'
  const close = dashboardActions.closeAnalysis
  const mayStartNew = record && ['blocked', 'launch_rejected', 'send_rejected', 'completed', 'failed'].includes(record.status)
  const session = record?.sessionAddress || record?.fallback.sessionAddress || record?.sessionId
  const included = prepared?.scope.included ?? []

  return (
    <dialog ref={dialog} className="analysis-dialog" aria-labelledby="analysis-title"
      onKeyDown={e => e.stopPropagation()}
      onCancel={e => { e.preventDefault(); close() }}>
      <header className="analysis-head">
        <span className="analysis-logo"><Icon name={historyOpen ? 'history' : 'bot'} size={19} /></span>
        <h2 id="analysis-title" tabIndex={-1} ref={heading}>{title}</h2>
        <button type="button" className="analysis-link-btn" disabled={busy}
          onClick={() => setHistoryOpen(!historyOpen)}>
          <Icon name={historyOpen ? 'chevron-left' : 'history'} size={14} />
          {historyOpen ? '返回' : '历史记录'}
          {!historyOpen && records.length > 0 && <span className="analysis-count">{records.length}</span>}
        </button>
        <button id="analysis-close" className="analysis-close" type="button" aria-label="关闭" title="关闭（Esc）" onClick={close}>
          <Icon name="close" size={17} />
        </button>
      </header>
      <div className="analysis-body" key={title + (historyId ?? '')}>
        {composing && (
          <fieldset className="analysis-form" id="analysis-first-use" disabled={busy} aria-label="首次使用确认">
            <div className="analysis-scope">
              <Icon name="layers" size={17} />
              <div>
                <div className="analysis-section-head">
                  <b>分析范围</b>
                  {prepared && <span className="analysis-muted">数据截至 {fmtAt(prepared.asOfIso)}</span>}
                </div>
                {target ? (
                  <strong id="analysis-scope">{prepared?.scopeLabel || target.label || '正在核对范围…'}</strong>
                ) : (
                  <label className="analysis-field">
                    <input id="analysis-scope" type="text" aria-label="分析范围" value={scopeLabel}
                      onChange={e => setScopeLabel(e.target.value)} placeholder="填写要分析的对象" />
                    <span className="analysis-muted">未关联快照，请手动填写摘要或从需求详情进入。</span>
                  </label>
                )}
                {prepared && (
                  <div className="analysis-scope-meta">
                    <span>快照已固定</span>
                    <span>{prepared.scope.runIds.length} 个 Run</span>
                    <span>{prepared.scope.taskIds.length} 个任务</span>
                    <span>{prepared.scope.dispatchIds.length} 次派发</span>
                    {prepared.missingCount > 0 && <span className="analysis-warn">{prepared.missingCount} 项数据缺口</span>}
                  </div>
                )}
                {included.length > 0 && <details className="analysis-included" data-analysis-included="1">
                  <summary>查看纳入对象（{included.length}）</summary>
                  <ul className="analysis-included-list">
                    {included.map(obj => (
                      <li key={obj.kind + ':' + obj.id} data-included-kind={obj.kind} data-included-id={obj.id}>
                        <span className="tag tag-neutral">{obj.kind === 'requirement' ? '需求' : 'Run'}</span>
                        {obj.label} <span className="analysis-muted">{obj.id}</span>
                      </li>
                    ))}
                  </ul>
                </details>}
              </div>
            </div>
            {prepareError && <div className="analysis-alert bad" role="alert">
              {prepareError}
              <button className="analysis-link-btn" type="button" onClick={() => setPrepareNonce(n => n + 1)}>重新获取</button>
            </div>}

            <section className="analysis-topic">
              <h3>分析重点</h3>
              <div className="analysis-choices" id="analysis-question-type" role="group" aria-label="分析重点">
                {ANALYSIS_QUESTION_TYPES.map(q => (
                  <button key={q} type="button" aria-pressed={q === questionType} disabled={pendingScope}
                    onClick={() => { if (q !== questionType) changeQuestionType(q) }}>
                    <Icon name={topics[q][0]} size={14} />{q}
                  </button>
                ))}
              </div>
              {questionType === '自定义问题' ? (
                <label className="analysis-field">
                  <textarea id="analysis-question" rows={2} value={question} maxLength={2000} required
                    aria-label="自定义问题" placeholder="例如，哪次返工最影响交付？下次如何避免？"
                    onChange={e => {
                      setQuestion(e.target.value)
                      setPrompt(buildQuestionPrompt('自定义问题', e.target.value, scopeLabel))
                    }} />
                </label>
              ) : (
                <span className="analysis-muted">{topics[questionType][1]}{draft.question && ' 补充问题：' + draft.question}</span>
              )}
            </section>

            <section className="analysis-destination">
              <div className="analysis-section-head">
                <h3>新对话设置</h3>
                <button id="analysis-recheck" className="analysis-link-btn" type="button"
                  disabled={capsLoading} onClick={() => void loadCapabilities()}>
                  <Icon name="refresh" size={12} />{capsLoading ? '检测中…' : '重新检测'}
                </button>
              </div>
              {unavailable && <div className="analysis-alert warn" role="status">
                <Icon name="alert-triangle" size={15} />
                <span>{blockers.join('、')}。暂时无法自动发起，请查看下方环境检测。</span>
              </div>}
              <div className="analysis-form-grid">
                <label className="analysis-field">
                  <span>Agent</span>
                  <select id="analysis-agent" value={agent} onChange={e => {
                    setAgent(e.target.value)
                    setModel('')
                    void loadCapabilities(workspaceId, e.target.value)
                  }}>
                    {Array.from(new Set([agent, ...AGENT_OPTIONS])).map(a => <option key={a} value={a}>{a}</option>)}
                  </select>
                </label>
                <label className="analysis-field">
                  <span>工作区</span>
                  <select id="analysis-workspace" value={workspace?.id || ''} title={workspace?.name}
                    onChange={e => {
                      setWorkspaceId(e.target.value)
                      void loadCapabilities(e.target.value, agent)
                    }}>
                    <option value="" disabled>选择本地工作区</option>
                    {workspaces.map(w => (
                      <option key={w.id} value={w.id}>
                        {w.name} · {w.kind === 'folder' ? '文件夹' : 'worktree'}{w.branch ? ' · ' + w.branch : ''}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="analysis-field analysis-wide">
                  <span>模型 <small>可手动输入模型 ID，不会自动切换模型</small></span>
                  <input id="analysis-model" type="text" list="analysis-model-options" autoComplete="off"
                    value={model} onChange={e => setModel(e.target.value)} placeholder="选择或填写模型 ID" />
                  <datalist id="analysis-model-options">
                    {!capsLoading && caps?.models.ids.map(id => <option key={id} value={id} />)}
                  </datalist>
                </label>
              </div>
            </section>

            <section className="analysis-material">
              <div className="analysis-section-head">
                <div role="group" aria-label="分析材料" className="analysis-tabs">
                  {([['summary', '脱敏摘要'], ['prompt', '提示词'], ['preview', '发送预览']] as const).map(([key, label]) => (
                    <button key={key} type="button" aria-pressed={key === material} onClick={() => setMaterial(key)}>{label}</button>
                  ))}
                </div>
                {!unavailable && <button type="button" className="analysis-link-btn" disabled={pendingScope} onClick={copyDraft}>
                  {copied === 'draft' ? '已复制' : '复制全部材料'}
                </button>}
              </div>
              <label className="analysis-field">
                {material === 'summary' ? (
                  <textarea id="analysis-summary" rows={4} aria-label="脱敏摘要" value={summary} disabled={pendingScope}
                    placeholder={preparing ? '正在固定范围并生成摘要…' : '填写任务耗时、用量和异常情况，请勿包含密钥或私人信息。'}
                    onChange={e => setSummary(e.target.value)} />
                ) : material === 'prompt' ? (
                  <textarea id="analysis-prompt" rows={4} aria-label="分析提示词" value={prompt} disabled={pendingScope}
                    placeholder="留空时使用所选分析重点的默认提示词" onChange={e => setPrompt(e.target.value)} />
                ) : (
                  <textarea id="analysis-confirm-summary" rows={5} aria-label="发送预览" readOnly
                    onFocus={e => e.currentTarget.select()} value={pendingScope ? '' : copyText} />
                )}
              </label>
            </section>

            <details className="analysis-diagnostics">
              <summary>
                <span>环境检测与版本</span>
                <span className={unavailable ? 'analysis-warn' : 'analysis-muted'}>
                  {capsLoading ? '检测中…' : unavailable ? '需要处理' : '发送前仍需核验目标'}
                </span>
              </summary>
              <div className="analysis-identifiers">
                <span id="analysis-id">分析 ID · {analysisId}</span>
                {prepared && <span id="analysis-frozen-version">
                  快照 {prepared.snapshotId} rev {prepared.revision} · 规则 {prepared.versions.rulesVersion}
                  {' · 数据版本 '}{prepared.versions.dataVersion.slice(0, 12)}
                </span>}
                {capsError && <span className="analysis-warn">{capsError}</span>}
                {caps?.models.hint && <span>{caps.models.hint}</span>}
              </div>
              {caps && <Diagnostics caps={caps} />}
            </details>
          </fieldset>
        )}

        {historyOpen && (
          <section aria-label="关联记录" className="analysis-history-list">
            <div className="analysis-section-head">
              <h3>关联记录（{records.length}）</h3>
              <button className="analysis-link-btn" type="button" disabled={historyLoading}
                onClick={() => void loadRecords()}>刷新记录</button>
            </div>
            {historyError && <div className="analysis-alert bad">{historyError}</div>}
            {!records.length && <div className="analysis-empty">
              <Icon name="history" size={26} />
              {historyLoading ? '正在读取记录…' : '暂无分析记录'}
            </div>}
            {records.map(item => (
              <div className="analysis-history-row" key={item.analysisId}>
                <button type="button" className="analysis-history-main"
                  onClick={() => { setHistoryId(item.analysisId); setHistoryOpen(false) }}>
                  <b>{item.target.scopeLabel || '未标注范围'}</b>
                  <span>{item.target.questionType || '分析'} · {item.target.agent} · {fmtAt(item.updatedAt)}</span>
                </button>
                <span className={'analysis-status-pill ' + statusTone(item.status)}>{item.statusLabel}</span>
                <button type="button" className="analysis-link-btn"
                  onClick={() => { setHistoryId(item.analysisId); setHistoryOpen(false) }}>查看</button>
              </div>
            ))}
          </section>
        )}
        {!historyOpen && receipt && !record && (
          <div className="analysis-empty" role="status">
            {historyLoading ? '正在读取回执…' : historyError || '未找到这条分析记录，请在历史记录中核对。'}
          </div>
        )}
        {!historyOpen && record && (
          <section className="analysis-receipt" aria-label="请求状态与回执">
            <div className={'analysis-result ' + statusTone(record.status)} role="status">
              <Icon name={record.succeeded ? 'check-circle' : canWait ? 'clock' : 'alert-triangle'} size={22} />
              <div>
                <h3>{blankUnpublished ? '对话已创建，消息未发送' : record.statusLabel}</h3>
                {blankUnpublished ? (
                  <p id="analysis-blank-chat-note" data-blank-chat="1">
                    Orca 未提供空白对话的工作区信息，无法核验目标。请先核对该对话，再手动粘贴下方材料。重复创建或等待不会解决这个问题。
                  </p>
                ) : record.error ? (
                  <p data-error-code={record.error.code}>{record.error.message}</p>
                ) : (
                  <p>{record.succeeded ? '请在独立的 Orca 对话中查看报告并继续追问。' :
                    canWait ? '查询回执只检查进度，不会再次发送。' : record.fallback.hint}</p>
                )}
              </div>
            </div>
            <div className="analysis-receipt-meta">
              <strong>{record.target.scopeLabel || '未标注范围'} · {record.target.questionType || '分析'}</strong>
              <span>{[record.target.workspaceName, record.target.agent, record.target.model].filter(Boolean).join(' · ')}</span>
              <span>{fmtAt(record.updatedAt)} · {record.analysisUsage.status === 'known'
                ? fmtTok(record.analysisUsage.total) + ' Token（独立核算）' : '分析用量暂不可用'}</span>
            </div>
            {!blankUnpublished && <div className="analysis-flags">
              <span>消息 <b>{record.accepted ? '已接收' : record.status === 'blocked' ? '未发送' : '未确认'}</b></span>
              <span>结果 <b>{record.outcomeConfirmed ? '已确认' : '未确认'}</b></span>
              <span>执行 <b>{record.succeeded ? '成功' : record.outcomeConfirmed ? '失败' : '未确认'}</b></span>
            </div>}
            {session && <div className="analysis-section-head">
              <span className="analysis-session">{session}</span>
              <button id="analysis-copy-session" className="analysis-link-btn" type="button"
                onClick={() => void doCopy(session, 'session')}>{copied === 'session' ? '已复制' : '复制会话 ID'}</button>
            </div>}
            <details className="analysis-diagnostics" open={blankUnpublished || record.status === 'blocked'}>
              <summary>脱敏摘要与提示词</summary>
              <textarea className="analysis-fallback-text" id="analysis-fallback-text" readOnly rows={6}
                aria-label="可复制的分析材料" value={record.fallback.copyText} onFocus={e => e.currentTarget.select()} />
              {!blankUnpublished && <p className="analysis-muted">{record.fallback.hint}</p>}
            </details>
            <details className="analysis-diagnostics">
              <summary>请求详情与操作记录</summary>
              <ReceiptDetails record={record} />
            </details>
          </section>
        )}
      </div>
      <footer className="analysis-footer">
        {error && <div role="alert" className="analysis-alert bad">{error}</div>}
        {composing && <>
          <p className="analysis-usage-note">
            <Icon name="shield-check" size={15} />
            {unavailable
              ? '复制不会创建对话或发送消息。请在核对过的 Orca 对话中粘贴材料。'
              : '确认后新建 Orca 对话，向所选模型提交脱敏材料，不联系原 Worker。用量单独计算。'}
          </p>
          <div className="analysis-actions">
            <span className="analysis-muted" role="status">{busy ? '正在核验并提交…' : instruction}</span>
            <button id="analysis-cancel" type="button" className="analysis-secondary-btn" onClick={close}>{busy ? '关闭' : '取消'}</button>
            {unavailable ? (
              <button id="analysis-copy-draft" type="button" className="analysis-primary-btn"
                disabled={pendingScope || needsQuestion || busy} onClick={copyDraft}>
                {copied === 'draft' ? '已复制分析材料' : '复制分析材料'}
              </button>
            ) : (
              <button id="analysis-start" type="button" className="analysis-primary-btn" disabled={!canStart}
                onClick={() => void startAnalysis()}>
                {busy ? '处理中…' : '确认并发起分析'}
              </button>
            )}
          </div>
        </>}
        {!composing && <div className="analysis-actions">
          {historyId && !state.analysisFocusId && <button className="analysis-link-btn" type="button" disabled={busy}
            onClick={() => { setHistoryId(null); setHistoryOpen(false) }}>{submitted ? '返回当前回执' : '返回草稿'}</button>}
          {!historyOpen && record && <>
            {!historyId && mayStartNew && <button id="analysis-new" type="button" className="analysis-secondary-btn"
              disabled={busy} onClick={startNewAnalysis}>新建分析</button>}
            {canReplay && <button id="analysis-replay" type="button" className="analysis-secondary-btn"
              disabled={busy} onClick={() => void replayOriginal()}>按原 ID 恢复</button>}
            {canWait && <button id="analysis-wait" type="button" className="analysis-primary-btn"
              disabled={busy} onClick={() => void waitForReceipt()}>{busy ? '查询中…' : '查询回执'}</button>}
            <button id="analysis-copy-fallback" type="button" className={canWait ? 'analysis-secondary-btn' : 'analysis-primary-btn'}
              onClick={() => void doCopy(record.fallback.copyText, 'fallback')}>
              {copied === 'fallback' ? '已复制' : '复制分析材料'}
            </button>
          </>}
          <button type="button" className="analysis-secondary-btn" onClick={close}>关闭</button>
        </div>}
      </footer>
    </dialog>
  )
}
