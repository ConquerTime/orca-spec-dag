import { useEffect, useMemo, useState } from 'react'
import type {
  AnalysisChatCapabilities,
  AnalysisChatRecord,
  AnalysisChatStatus,
  AnalysisPrepareResult
} from '../../../../plugin/src/protocol'
import { getPreviewData, rpc } from '../../bridge/orcaBridge'
import { fmtTok } from '../../lib/format'
import { copyToClipboard } from '../../lib/clipboard'
import {
  ANALYSIS_QUESTION_TYPES,
  buildQuestionPrompt,
  type AnalysisQuestionType
} from '../../lib/analysisQuestion'
import { dashboardActions, useDashboardStore } from '../../store/useDashboardStore'
import { Icon } from '../icons/Icon'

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

function fmtAt(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('zh-CN', { hour12: false })
}

function CapRow({
  label,
  tone,
  detail,
  hint
}: {
  label: string
  tone: 'ok' | 'warn' | 'untested'
  detail: string
  hint?: string | null
}) {
  const badge = tone === 'ok' ? '可用' : tone === 'warn' ? '缺失' : '未实测'
  return (
    <div className={`analysis-cap-row tone-${tone}`}>
      <span className="analysis-cap-label">{label}</span>
      <span className={`analysis-cap-badge ${tone}`}>{badge}</span>
      <span className="analysis-cap-detail">{detail}</span>
      {hint ? <span className="analysis-cap-hint">{hint}</span> : null}
    </div>
  )
}

export default function AnalysisChatDialog() {
  const preview = useMemo(() => getPreviewData(), [])
  const state = useDashboardStore()
  const target = state.analysisTarget
  const defaults = preview?.analysisFormDefaults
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
    preview?.analysisPrepare?.scopeLabel || defaults?.scopeLabel || '当前选中对象'
  )
  const [questionType, setQuestionType] = useState<AnalysisQuestionType>(() =>
    asQuestionType(preview?.analysisPrepare?.questionType || target?.questionType || defaults?.questionType)
  )
  const [question, setQuestion] = useState(preview?.analysisPrepare?.question || '')
  const [record, setRecord] = useState<AnalysisChatRecord | null>(() => preview?.analysisRecords?.[0] || null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)

  async function loadCapabilities(nextWorkspaceId?: string, nextAgent?: string) {
    setCapsLoading(true)
    setCapsError(null)
    try {
      const input: { workspaceId?: string; agent?: string } = {}
      const ws = nextWorkspaceId || workspaceId
      const ag = nextAgent || agent
      if (ws) input.workspaceId = ws
      if (ag) input.agent = ag
      const next = await rpc('analysis.chat.capabilities', input)
      setCaps(next)
      if (!workspaceId && next.workspaces.length === 1) setWorkspaceId(next.workspaces[0].id)
    } catch (err) {
      setCapsError(err instanceof Error ? err.message : '能力检测失败')
    } finally {
      setCapsLoading(false)
    }
  }

  async function loadRecords() {
    try {
      const res = await rpc('analysis.chat.list', undefined)
      setRecords(res.records || [])
    } catch {
      // 预览或初次加载无关联记录时保持空列表
    }
  }

  useEffect(() => {
    void loadCapabilities(workspaceId || undefined, agent)
    void loadRecords()
    // 只在打开对话框时检测一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 从需求详情分析历史「查看记录」打开时，定位已关联记录（不重新发送）。
  useEffect(() => {
    if (!state.analysisFocusId) return
    const hit = records.find((r) => r.analysisId === state.analysisFocusId)
    if (!hit) return
    setRecord(hit)
    setAnalysisId(hit.analysisId)
  }, [state.analysisFocusId, records])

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
        setRecord(null)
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

  async function startAnalysis() {
    if (busy || preparing) return
    if (target && !prepared) {
      setError('当前目标尚未固定快照版本或已失效，不能发送分析')
      return
    }
    if (!model.trim()) {
      setError('请选择或填写模型 ID（不会静默使用默认模型）')
      return
    }
    if (questionType === '自定义问题' && !question.trim()) {
      setError('请填写自定义问题')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const res = await rpc('analysis.chat.start', {
        analysisId: prepared?.analysisId || analysisId,
        agent,
        model: model.trim(),
        workspaceId: workspaceId || null,
        prompt,
        summary,
        questionType,
        question: question.trim() || null,
        scopeLabel,
        scope: target
          ? {
              kind: target.kind,
              specKey: target.specKey ?? null,
              runId: target.runId ?? null,
              taskId: target.taskId ?? null,
              dispatchId: target.dispatchId ?? null,
              entityKind: target.entityKind ?? null,
              botName: target.botName ?? null,
              projectKey: target.projectKey ?? null,
              label: scopeLabel
            }
          : null,
        snapshotId: prepared?.snapshotId || null,
        revision: prepared?.revision || null
      })
      setRecord(res)
      await loadRecords()
    } catch (err) {
      setError(err instanceof Error ? err.message : '发起失败')
    } finally {
      setBusy(false)
    }
  }

  async function waitForReceipt() {
    if (busy || !record) return
    setBusy(true)
    setError(null)
    try {
      const res = await rpc('analysis.chat.wait', { analysisId: record.analysisId, timeoutSec: 3 })
      setRecord(res)
      await loadRecords()
    } catch (err) {
      setError(err instanceof Error ? err.message : '查询回执失败')
    } finally {
      setBusy(false)
    }
  }

  async function replayOriginal() {
    if (busy || !record) return
    setBusy(true)
    setError(null)
    try {
      const res = await rpc('analysis.chat.replay', { analysisId: record.analysisId })
      setRecord(res)
      await loadRecords()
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
    setRecord(null)
    setError(null)
    if (target) setPrepareNonce((n) => n + 1)
  }

  async function doCopy(text: string, key: string) {
    if (!text) return
    const ok = await copyToClipboard(text)
    if (ok) {
      setCopied(key)
      setTimeout(() => setCopied((cur) => (cur === key ? null : cur)), 1600)
    } else {
      setError('复制失败：请手动选中文本复制')
    }
  }

  const canWait =
    Boolean(record?.requestId) &&
    Boolean(record) &&
    (record!.status === 'accepted' ||
      record!.status === 'running' ||
      record!.status === 'send_unconfirmed' ||
      record!.status === 'unconfirmed')
  const canReplay = Boolean(record && record.retryKind !== 'none')
  const blankUnpublished = record?.error?.code === 'identity_places_unpublished'
  const checkedLabel = caps ? `${caps.skill.checked.join(' / ')}` : ''
  const workspaces = caps?.workspaces || []

  return (
    <div className="analysis-backdrop" role="presentation">
      <div className="analysis-dialog" role="dialog" aria-modal="true" aria-label="AI 分析对话（安全发起）">
        <div className="analysis-head">
          <div>
            <div className="analysis-title">
              <Icon name="bot" size={15} />
              <span>AI 分析对话 · 安全发起</span>
            </div>
            <div className="analysis-subtitle">
              先确认能力与目标工作区，再创建空原生对话并只提交一次；无法确认目标时不提交，任何分支都不向现有 Worker 发消息。
            </div>
          </div>
          <button
            id="analysis-close"
            className="icon-btn"
            type="button"
            aria-label="关闭"
            title="关闭"
            onClick={() => dashboardActions.closeAnalysis()}
          >
            <Icon name="close" size={13} />
          </button>
        </div>

        <section className="analysis-section" aria-label="能力检测结果">
          <div className="analysis-section-head">
            <span>能力检测</span>
            <button
              id="analysis-recheck"
              className="analysis-link-btn"
              type="button"
              disabled={capsLoading}
              onClick={() => void loadCapabilities(workspaceId || undefined, agent)}
            >
              {capsLoading ? '检测中…' : '重新检测'}
            </button>
          </div>
          {capsError ? <div className="analysis-alert bad">能力检测失败：{capsError}</div> : null}
          {!caps && capsLoading ? <div className="analysis-muted">正在检测宿主、CLI、Skill 与私有索引…</div> : null}
          {caps ? (
            <div className="analysis-cap-grid">
              <CapRow
                label="宿主"
                tone={caps.host.version ? 'ok' : 'warn'}
                detail={`插件 Host API ${caps.host.apiMajor}.${caps.host.apiMinor} · Orca ${caps.host.version ?? '版本未知'}`}
                hint={`版本来源：${caps.host.versionSource}`}
              />
              <CapRow
                label="CLI"
                tone={caps.cli.available && caps.cli.supportsChatSurface !== false ? 'ok' : 'warn'}
                detail={`${caps.cli.available ? '已发现' : '未发现'} · ${caps.cli.discovery} · 版本 ${caps.cli.version ?? '未知'} · Chat 启动：${
                  caps.cli.supportsChatSurface === true
                    ? '支持 --surface chat'
                    : caps.cli.supportsChatSurface === false
                      ? '不支持'
                      : '未确认'
                }`}
                hint={caps.cli.hint}
              />
              <CapRow
                label="Skill"
                tone={caps.skill.available ? 'ok' : 'warn'}
                detail={`${caps.skill.name} · ${caps.skill.available ? '已找到' : '未找到'} · 检查位置：${checkedLabel}`}
                hint={caps.skill.hint}
              />
              <CapRow
                label="私有索引"
                tone={caps.privateIndex.available ? 'ok' : 'warn'}
                detail={`${caps.privateIndex.location} · 存储键 ${caps.privateIndex.storageKey}`}
                hint={caps.privateIndex.hint}
              />
              <CapRow
                label="工作区"
                tone={workspaces.length > 0 ? 'ok' : 'warn'}
                detail={
                  workspaces.length > 0
                    ? `本地工作区 ${workspaces.length} 个：${workspaces.map((w) => w.name).join('、')}`
                    : '未发现本地工作区'
                }
              />
              <CapRow
                label="身份验证"
                tone="untested"
                detail={caps.identityVerification.method}
                hint={caps.identityVerification.note}
              />
              <CapRow
                label="对话聚焦"
                tone="untested"
                detail="原生对话聚焦"
                hint={caps.focus.note}
              />
              <CapRow
                label="回看限制"
                tone="untested"
                detail="按会话 ID 重开与回看"
                hint={caps.review.note}
              />
              <CapRow
                label="受控验收"
                tone="untested"
                detail={`状态 ${caps.controlled.state} · 宿主 ${caps.controlled.hostVersion ?? '未知'} · 工作区 ${
                  caps.controlled.workspace ?? '未选定'
                } · 身份可验证性 ${caps.controlled.identityVerifiable === null ? '未实测' : caps.controlled.identityVerifiable ? '是' : '否'}`}
                hint={caps.controlled.note}
              />
            </div>
          ) : null}
          {caps && caps.initializationHints.length > 0 ? (
            <div className="analysis-hints">
              <div className="analysis-hints-title">初始化提示</div>
              <ul>
                {caps.initializationHints.map((hint) => (
                  <li key={hint}>{hint}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>

        <section className="analysis-section" aria-label="发起范围与材料">
          <div className="analysis-section-head">
            <span>范围与已脱敏材料</span>
            <span className="analysis-muted">首次提交前核对范围、目标 Agent、工作区与可能消耗</span>
          </div>
          <div className="analysis-form-grid">
            <label className="analysis-field">
              <span>分析标识</span>
              <input id="analysis-id" type="text" readOnly value={analysisId} />
            </label>
            <label className="analysis-field">
              <span>目标 Agent</span>
              <select
                id="analysis-agent"
                value={agent}
                onChange={(e) => {
                  const next = e.target.value
                  setAgent(next)
                  void loadCapabilities(workspaceId || undefined, next)
                }}
              >
                {Array.from(new Set([agent, ...AGENT_OPTIONS])).map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
            </label>
            <label className="analysis-field">
              <span>模型 ID（原样传给 --model，不自动切默认模型）</span>
              <input
                id="analysis-model"
                type="text"
                list="analysis-model-options"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder={caps?.models.ids[0] || '选择或填写模型 ID'}
              />
              <datalist id="analysis-model-options">
                {(caps?.models.ids || []).map((id) => (
                  <option key={id} value={id} />
                ))}
              </datalist>
              {caps?.models.hint ? <span className="analysis-muted">{caps.models.hint}</span> : null}
            </label>
            <label className="analysis-field analysis-field-wide">
              <span>目标工作区（必须明确选择，不按当前目录推断）</span>
              <select
                id="analysis-workspace"
                value={workspaceId}
                onChange={(e) => {
                  setWorkspaceId(e.target.value)
                  if (e.target.value) void loadCapabilities(e.target.value, agent)
                }}
              >
                <option value="">请选择明确工作区</option>
                {workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} · {w.kind === 'folder' ? '文件夹' : 'worktree'}
                    {w.branch ? ` · ${w.branch}` : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className="analysis-field">
              <span>范围对象</span>
              <input
                id="analysis-scope"
                type="text"
                value={scopeLabel}
                onChange={(e) => setScopeLabel(e.target.value)}
                placeholder="例如：需求 #3 / Run R1 / 任务 #101"
              />
            </label>
            <label className="analysis-field">
              <span>问题类型</span>
              <select
                id="analysis-question-type"
                value={questionType}
                onChange={(e) => changeQuestionType(asQuestionType(e.target.value))}
              >
                {ANALYSIS_QUESTION_TYPES.map((q) => (
                  <option key={q} value={q}>
                    {q}
                  </option>
                ))}
              </select>
            </label>
            {questionType === '自定义问题' ? (
              <label className="analysis-field analysis-field-wide">
                <span>自定义问题（必填）</span>
                <textarea
                  id="analysis-question"
                  rows={2}
                  value={question}
                  onChange={(e) => {
                    const next = e.target.value
                    setQuestion(next)
                    setPrompt(buildQuestionPrompt('自定义问题', next, scopeLabel))
                  }}
                  placeholder="例如：为什么审查等待最久？"
                />
              </label>
            ) : null}
            {preparing ? <div className="analysis-muted">正在固定点击时版本并生成脱敏摘要…</div> : null}
            {prepareError ? <div className="analysis-alert bad">固定点击时版本失败：{prepareError}</div> : null}
            {prepared ? (
              <div className="analysis-field analysis-field-wide">
                <span>点击时固定版本</span>
                <input
                  id="analysis-frozen-version"
                  type="text"
                  readOnly
                  value={`${prepared.snapshotId} rev ${prepared.revision} · 规则 ${prepared.versions.rulesVersion} · 数据版本 ${prepared.versions.dataVersion.slice(0, 8)}`}
                />
              </div>
            ) : null}
            <label className="analysis-field analysis-field-wide">
              <span>脱敏摘要（不含密钥、绝对路径与原始会话正文）</span>
              <textarea
                id="analysis-summary"
                rows={4}
                value={summary}
                onChange={(e) => setSummary(e.target.value)}
                placeholder="粘贴或生成的脱敏摘要，例如：耗时 90 分钟，Token 170000，主要异常…"
              />
            </label>
            <label className="analysis-field analysis-field-wide">
              <span>分析提示词</span>
              <textarea id="analysis-prompt" rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
            </label>
          </div>
          <div className="analysis-usage-note">
            新分析对话独立计费，可能新增模型用量；原任务统计不变。提交只携带脱敏摘要与受限分析提示，不包含完整会话与密钥。
          </div>
          <div className="analysis-confirm-card" id="analysis-first-use" aria-label="首次使用确认">
            <div className="analysis-section-head">
              <span>首次使用确认</span>
              <span className="analysis-muted">确认后才创建新对话并只提交一次；可先取消</span>
            </div>
            <div className="analysis-meta-grid">
              <div>
                <span className="analysis-meta-key">范围</span>
                <span className="analysis-meta-val">
                  {scopeLabel || '未选择'}
                  {prepared ? ` · ${prepared.snapshotId} rev ${prepared.revision}` : ''}
                </span>
              </div>
              <div>
                <span className="analysis-meta-key">Agent</span>
                <span className="analysis-meta-val">{agent || '未选择'}</span>
              </div>
              <div>
                <span className="analysis-meta-key">模型</span>
                <span className="analysis-meta-val">{model || '未选择'}</span>
              </div>
              <div>
                <span className="analysis-meta-key">工作区</span>
                <span className="analysis-meta-val">
                  {workspaces.find((w) => w.id === workspaceId)?.name || workspaceId || '未选择'}
                </span>
              </div>
              <div>
                <span className="analysis-meta-key">问题类型</span>
                <span className="analysis-meta-val">
                  {questionType}
                  {questionType === '自定义问题' && question ? `：${question}` : ''}
                </span>
              </div>
              <div>
                <span className="analysis-meta-key">可能消耗</span>
                <span className="analysis-meta-val">新增独立分析 Token；原任务账单不变</span>
              </div>
            </div>
            {prepared?.scope.included && prepared.scope.included.length > 0 ? (
              <div className="analysis-included" data-analysis-included="1">
                <div className="analysis-meta-key">纳入对象（{prepared.scope.included.length}）</div>
                <ul className="analysis-included-list">
                  {prepared.scope.included.map((obj) => (
                    <li key={`${obj.kind}:${obj.id}`} data-included-kind={obj.kind} data-included-id={obj.id}>
                      <span className="tag tag-neutral">{obj.kind === 'requirement' ? '需求' : 'Run'}</span>{' '}
                      {obj.label}
                      <span className="analysis-muted"> · {obj.id}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div className="analysis-meta-key">脱敏摘要</div>
            <pre id="analysis-confirm-summary" className="analysis-summary-preview">
              {summary || '（待生成脱敏摘要）'}
            </pre>
          </div>
          <div className="analysis-actions">
            <button
              id="analysis-start"
              className="analysis-primary-btn"
              type="button"
              disabled={busy || preparing || Boolean(prepareError) || (Boolean(target) && !prepared)}
              onClick={() => void startAnalysis()}
            >
              {busy ? '处理中…' : record && record.analysisId === analysisId ? '查看同一请求（不重发）' : '确认并发起分析'}
            </button>
            <button
              id="analysis-cancel"
              className="analysis-secondary-btn"
              type="button"
              onClick={() => dashboardActions.closeAnalysis()}
            >
              取消
            </button>
            <button
              id="analysis-new"
              className="analysis-secondary-btn"
              type="button"
              disabled={blankUnpublished}
              title={
                blankUnpublished
                  ? '对话已创建，避免重复创建；请复制脱敏摘要与提示词到人工核对后的新对话'
                  : undefined
              }
              onClick={startNewAnalysis}
            >
              新建分析
            </button>
            {record && record.analysisId === analysisId ? (
              <span className="analysis-muted">当前分析 ID 已有一份请求，重复点击不会再次启动或发送。</span>
            ) : null}
          </div>
          {error ? <div className="analysis-alert bad">{error}</div> : null}
        </section>

        {record ? (
          <section className="analysis-section" aria-label="请求状态与回执">
            <div className="analysis-section-head">
              <span>请求状态与回执</span>
              <span className={`analysis-status-pill ${statusTone(record.status)}`}>{record.statusLabel}</span>
            </div>
            <div className="analysis-flag-row">
              <span className={`analysis-flag ${record.accepted ? 'on' : 'off'}`}>
                已接收：{record.accepted ? '是' : '否'}
              </span>
              <span className={`analysis-flag ${record.outcomeConfirmed ? 'on' : 'off'}`}>
                结果：{record.outcomeConfirmed ? '已确认' : '未确认'}
              </span>
              <span className={`analysis-flag ${record.succeeded ? 'on' : 'off'}`}>
                实际成功：{record.succeeded ? '是' : '否'}
              </span>
              <span className="analysis-flag neutral">状态：{record.status}</span>
            </div>
            <div className="analysis-meta-grid">
              <div>
                <span className="analysis-meta-key">分析 ID</span>
                <span className="analysis-meta-val">{record.analysisId}</span>
              </div>
              <div>
                <span className="analysis-meta-key">目标</span>
                <span className="analysis-meta-val">
                  {record.target.agent} · {record.target.workspaceName || '未定位工作区'} · {record.target.scopeLabel || '未标注范围'}
                </span>
              </div>
              <div>
                <span className="analysis-meta-key">模型</span>
                <span className="analysis-meta-val">{record.target.model || '未记录'}</span>
              </div>
              <div>
                <span className="analysis-meta-key">问题</span>
                <span className="analysis-meta-val">
                  {record.target.questionType || '未标注'}
                  {record.target.question ? `：${record.target.question}` : ''}
                </span>
              </div>
              <div>
                <span className="analysis-meta-key">固定版本</span>
                <span className="analysis-meta-val">
                  {record.scope.snapshotId
                    ? `${record.scope.snapshotId} rev ${record.scope.revision} · ${record.scope.rulesVersion || '规则未知'} · 数据版本 ${(record.scope.dataVersion || '').slice(0, 8) || '未知'}`
                    : '未绑定固定快照'}
                </span>
              </div>
              <div>
                <span className="analysis-meta-key">版本状态</span>
                <span className="analysis-meta-val">
                  {record.snapshotStatus.state === 'available'
                    ? '可用（沿用点击时版本）'
                    : record.snapshotStatus.state === 'unavailable'
                      ? `不可用：${record.snapshotStatus.hint || '旧版本已失效，请重新分析'}`
                      : record.snapshotStatus.hint || '未绑定固定版本'}
                </span>
              </div>
              <div>
                <span className="analysis-meta-key">分析用量</span>
                <span className="analysis-meta-val">
                  {record.analysisUsage.status === 'known'
                    ? `${fmtTok(record.analysisUsage.total)} Token（${record.analysisUsage.turns} 轮 · 独立核算，不计入原任务）`
                    : record.analysisUsage.status === 'missing'
                      ? '暂未找到该分析会话日志（保留关联）'
                      : '未读取'}
                </span>
              </div>
              <div>
                <span className="analysis-meta-key">工作区选择器</span>
                <span className="analysis-meta-val">{record.target.worktreeSelector || '未设置'}</span>
              </div>
              <div>
                <span className="analysis-meta-key">身份核对</span>
                <span className="analysis-meta-val">
                  {record.identity
                    ? `${record.identity.verified ? '已验证' : '未验证'}${record.identity.code ? ` · ${record.identity.code}` : ''} · ${record.identity.detail}`
                    : '尚未执行或未确认目标'}
                </span>
              </div>
              <div>
                <span className="analysis-meta-key">会话 ID</span>
                <span className="analysis-meta-val">
                  {record.sessionAddress || '未确认会话'}
                  {record.sessionAddress ? (
                    <button
                      className="analysis-inline-btn"
                      type="button"
                      onClick={() => void doCopy(record.sessionAddress!, 'session')}
                    >
                      {copied === 'session' ? '已复制' : '复制'}
                    </button>
                  ) : null}
                </span>
              </div>
              <div>
                <span className="analysis-meta-key">发送请求 ID</span>
                <span className="analysis-meta-val">{record.requestId || '无'}</span>
              </div>
              <div>
                <span className="analysis-meta-key">启动操作 ID</span>
                <span className="analysis-meta-val">{record.operationId || '无'}</span>
              </div>
              <div>
                <span className="analysis-meta-key">更新时间</span>
                <span className="analysis-meta-val">{fmtAt(record.updatedAt)}</span>
              </div>
            </div>
            {record.error ? (
              <div className="analysis-alert bad" data-error-code={record.error.code}>
                {record.error.code}：{record.error.message}
              </div>
            ) : null}
            {blankUnpublished ? (
              <div className="analysis-alert warn" id="analysis-blank-chat-note" data-blank-chat="1">
                对话已创建（{record.sessionAddress || record.sessionId || '会话 ID 未记录'}），但 Orca 1.4.323
                在首条消息前不发布位置；消息未发送，重试或等待不会解决，已禁止按原 ID 恢复与重复新建，避免重复创建对话。请复制下方脱敏摘要与提示词到人工核对后的新对话。
              </div>
            ) : null}
            <div className="analysis-actions">
              <button
                id="analysis-wait"
                className="analysis-secondary-btn"
                type="button"
                disabled={busy || !canWait}
                onClick={() => void waitForReceipt()}
              >
                查询回执（不重发）
              </button>
              <button
                id="analysis-replay"
                className="analysis-secondary-btn"
                type="button"
                disabled={busy || !canReplay}
                title={
                  blankUnpublished
                    ? '空白 Chat 平台限制，重试或等待不会解决；禁止自动重放，避免重复创建对话'
                    : undefined
                }
                onClick={() => void replayOriginal()}
              >
                按原 ID 恢复
              </button>
              {record.fallback.sessionAddress ? (
                <button
                  id="analysis-copy-session"
                  className="analysis-secondary-btn"
                  type="button"
                  onClick={() => void doCopy(record.fallback.sessionAddress!, 'fallback-session')}
                >
                  {copied === 'fallback-session' ? '会话 ID 已复制' : '复制会话 ID'}
                </button>
              ) : null}
            </div>
            {record.steps.length > 0 ? (
              <details className="analysis-steps">
                <summary>操作记录（{record.steps.length}）</summary>
                <ul>
                  {record.steps.slice(-8).map((step, idx) => (
                    <li key={`${step.at}-${idx}`}>
                      <span className="analysis-step-phase">{step.phase}</span>
                      <span className="analysis-step-result">{step.result}</span>
                      <span className="analysis-step-detail">{step.detail}</span>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
            <div className="analysis-fallback">
              <div className="analysis-section-head">
                <span>复制回退 · {record.fallback.reason}</span>
                <button
                  id="analysis-copy-fallback"
                  className="analysis-secondary-btn"
                  type="button"
                  onClick={() => void doCopy(record.fallback.copyText, 'fallback')}
                >
                  {copied === 'fallback' ? '已复制脱敏摘要与提示词' : '复制脱敏摘要与提示词'}
                </button>
              </div>
              <div className="analysis-hint-text">{record.fallback.hint}</div>
              <textarea
                id="analysis-fallback-text"
                className="analysis-fallback-text"
                readOnly
                rows={5}
                value={record.fallback.copyText}
                onFocus={(e) => e.currentTarget.select()}
              />
              <div className="analysis-limits">
                {record.limitations.map((item) => (
                  <div key={item}>{item}</div>
                ))}
              </div>
            </div>
          </section>
        ) : null}

        <section className="analysis-section" aria-label="关联记录">
          <div className="analysis-section-head">
            <span>关联记录（回看）</span>
            <span className="analysis-muted">共 {records.length} 条 · 只保留关联与可复制 ID</span>
          </div>
          {records.length === 0 ? (
            <div className="analysis-muted">暂无分析对话关联。提交后即使回执丢失也会保留记录，便于按原 ID 核对。</div>
          ) : (
            <div className="analysis-history-list">
              {records.slice(0, 12).map((item) => (
                <div
                  key={item.analysisId}
                  className={`analysis-history-row${record?.analysisId === item.analysisId ? ' active' : ''}`}
                >
                  <span className={`analysis-status-pill ${statusTone(item.status)}`}>{item.statusLabel}</span>
                  <span className="analysis-history-main">
                    <span>{item.analysisId}</span>
                    <span className="analysis-history-sub">
                      {fmtAt(item.updatedAt)} · {item.target.agent} · {item.sessionAddress || '无会话 ID'}
                    </span>
                  </span>
                  <button
                    className="analysis-inline-btn"
                    type="button"
                    onClick={() => {
                      setRecord(item)
                      setAnalysisId(item.analysisId)
                    }}
                  >
                    查看
                  </button>
                  {item.sessionAddress ? (
                    <button
                      className="analysis-inline-btn"
                      type="button"
                      onClick={() => void doCopy(item.sessionAddress!, `hist-${item.analysisId}`)}
                    >
                      {copied === `hist-${item.analysisId}` ? '已复制' : '复制 ID'}
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
