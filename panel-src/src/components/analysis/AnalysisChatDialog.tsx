import { useEffect, useMemo, useState } from 'react'
import type {
  AnalysisChatCapabilities,
  AnalysisChatRecord,
  AnalysisChatStatus
} from '../../../../plugin/src/protocol'
import { getPreviewData, rpc } from '../../bridge/orcaBridge'
import { dashboardActions } from '../../store/useDashboardStore'
import { Icon } from '../icons/Icon'

const AGENT_OPTIONS = ['claude', 'codex', 'omp', 'antigravity', 'gemini', 'opencode', 'pi', 'dsh']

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

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through to legacy copy
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(area)
    return ok
  } catch {
    return false
  }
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
  const defaults = preview?.analysisFormDefaults
  const [caps, setCaps] = useState<AnalysisChatCapabilities | null>(null)
  const [capsLoading, setCapsLoading] = useState(true)
  const [capsError, setCapsError] = useState<string | null>(null)
  const [records, setRecords] = useState<AnalysisChatRecord[]>([])
  const [analysisId, setAnalysisId] = useState(
    () => preview?.analysisRecords?.[0]?.analysisId || newAnalysisId()
  )
  const [agent, setAgent] = useState(defaults?.agent || 'claude')
  const [workspaceId, setWorkspaceId] = useState(defaults?.workspaceId || '')
  const [prompt, setPrompt] = useState(
    defaults?.prompt ||
      '$analyze-task 请基于脱敏摘要复盘本次交付：先列结论，再解释耗时、Token 与原因，区分已验证事实、合理推断和数据不足，并给出可验证的建议。'
  )
  const [summary, setSummary] = useState(defaults?.summary || '')
  const [scopeLabel, setScopeLabel] = useState(defaults?.scopeLabel || '当前选中对象')
  const [questionType, setQuestionType] = useState(defaults?.questionType || '综合复盘')
  const [record, setRecord] = useState<AnalysisChatRecord | null>(() => preview?.analysisRecords?.[0] || null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)

  async function loadCapabilities(nextWorkspaceId?: string) {
    setCapsLoading(true)
    setCapsError(null)
    try {
      const next = await rpc('analysis.chat.capabilities', nextWorkspaceId ? { workspaceId: nextWorkspaceId } : {})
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
    void loadCapabilities()
    void loadRecords()
    // 只在打开对话框时检测一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function startAnalysis() {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const res = await rpc('analysis.chat.start', {
        analysisId,
        agent,
        workspaceId: workspaceId || null,
        prompt,
        summary,
        scopeLabel,
        questionType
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
    setRecord(null)
    setError(null)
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
              onClick={() => void loadCapabilities(workspaceId || undefined)}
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
              <select id="analysis-agent" value={agent} onChange={(e) => setAgent(e.target.value)}>
                {Array.from(new Set([agent, ...AGENT_OPTIONS])).map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
            </label>
            <label className="analysis-field analysis-field-wide">
              <span>目标工作区（必须明确选择，不按当前目录推断）</span>
              <select
                id="analysis-workspace"
                value={workspaceId}
                onChange={(e) => {
                  setWorkspaceId(e.target.value)
                  if (e.target.value) void loadCapabilities(e.target.value)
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
              <input
                id="analysis-question-type"
                type="text"
                value={questionType}
                onChange={(e) => setQuestionType(e.target.value)}
                placeholder="耗时 / Token / 编排 / 重复劳动 / 综合复盘"
              />
            </label>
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
          <div className="analysis-actions">
            <button
              id="analysis-start"
              className="analysis-primary-btn"
              type="button"
              disabled={busy}
              onClick={() => void startAnalysis()}
            >
              {busy ? '处理中…' : record && record.analysisId === analysisId ? '查看同一请求（不重发）' : '发起分析'}
            </button>
            <button id="analysis-new" className="analysis-secondary-btn" type="button" onClick={startNewAnalysis}>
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
                <span className="analysis-meta-key">工作区选择器</span>
                <span className="analysis-meta-val">{record.target.worktreeSelector || '未设置'}</span>
              </div>
              <div>
                <span className="analysis-meta-key">身份核对</span>
                <span className="analysis-meta-val">
                  {record.identity
                    ? `${record.identity.verified ? '已验证' : '未验证'} · ${record.identity.detail}`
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
              <div className="analysis-alert bad">
                {record.error.code}：{record.error.message}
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
