import { fmtTok } from '../../lib/format'
import type { AnalysisChatCapabilities, AnalysisChatRecord } from '../../../../plugin/src/protocol'

export function fmtAt(iso: string): string {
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

export function Diagnostics({ caps }: { caps: AnalysisChatCapabilities }) {
  const checkedLabel = caps.skill.checked.join(' / ')
  const workspaces = caps.workspaces
  return (
    <>
      <div className="analysis-cap-grid">
        <CapRow
          label="宿主"
          tone={caps.host.version ? 'ok' : 'warn'}
          detail={`插件 Host API ${caps.host.apiMajor}.${caps.host.apiMinor} · Orca ${caps.host.version ?? '版本未知'}`}
          hint={`版本来源：${caps.host.versionSource}`}
        />
        <CapRow
          label="CLI"
          tone={!caps.cli.available || caps.cli.supportsChatSurface === false ? 'warn' : caps.cli.supportsChatSurface ? 'ok' : 'untested'}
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
              ? `本地工作区 ${workspaces.length} 个`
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
          tone={caps.controlled.state === 'verified' ? 'ok' : 'untested'}
          detail={`状态 ${caps.controlled.state} · 宿主 ${caps.controlled.hostVersion ?? '未知'} · 工作区 ${
            caps.controlled.workspace ?? '未选定'
          } · 身份可验证性 ${caps.controlled.identityVerifiable === null ? '未实测' : caps.controlled.identityVerifiable ? '是' : '否'}`}
          hint={caps.controlled.note}
        />
      </div>
      {caps.initializationHints.length > 0 ? (
        <div className="analysis-hints">
          <div className="analysis-hints-title">初始化提示</div>
          <ul>
            {caps.initializationHints.map((hint) => (
              <li key={hint}>{hint}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  )
}

export function ReceiptDetails({ record }: { record: AnalysisChatRecord }) {
  return (
    <>
      {record.error && <div className="analysis-alert bad" data-error-code={record.error.code}>{record.error.code} · {record.error.message}</div>}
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
      {record.steps.length > 0 ? (
        <details className="analysis-steps">
          <summary>操作记录（{record.steps.length}）</summary>
          <ul>
            {record.steps.map((step, idx) => (
              <li key={`${step.at}-${idx}`}>
                <span className="analysis-step-phase">{step.phase}</span>
                <span className="analysis-step-result">{step.result}</span>
                <span className="analysis-step-detail">{step.detail}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      <div className="analysis-limits">
        {record.limitations.map(item => <div key={item}>{item}</div>)}
      </div>
    </>
  )
}
