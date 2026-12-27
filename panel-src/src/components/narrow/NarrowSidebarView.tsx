import { CollaborationHint } from '../sequence/CollaborationView'
import type { AlertItem } from '../../../../plugin/src/protocol'
import { resolveAlertJumpTarget } from '../../../../plugin/src/navigation'
import {
  dashboardActions,
  getActiveRunId,
  getDashboardMode,
  getEntityParams,
  useDashboardStore
} from '../../store/useDashboardStore'
import { fmtDurLong, fmtTok, primaryDurationShort } from '../../lib/format'
import { Icon, alertIcon } from '../icons/Icon'

export default function NarrowSidebarView() {
  const state = useDashboardStore()
  const dash = state.dashboard
  if (!dash) return <div id="narrow-shell" className="narrow-view" />

  const s = dash.summary
  const bots = state.projects?.bots
    ? state.projects.bots
    : dash.botName
      ? [{ name: dash.botName }]
      : []
  const projects = state.projects?.projects || []
  const entityKind = state.entityKind
  const selectedEntity =
    entityKind === 'project'
      ? `project:${state.projectKey || dash.projectKey || ''}`
      : `bot:${state.botName || dash.botName || ''}`
  const commSessions = dash.communicationSessions || []

  function jumpNarrowAlert(a: AlertItem) {
    const target = resolveAlertJumpTarget(a, dash)
    if (target?.specKey) {
      void dashboardActions.openFullTab({ ...target, ...getEntityParams(state) })
      return
    }
    if (a.url) {
      dashboardActions.openExternalUrl(a.url)
      return
    }
    if (a.terminalId || a.workspaceId) {
      void dashboardActions.navOpenTarget({
        kind: a.terminalId ? 'terminal' : 'workspace',
        terminalId: a.terminalId || null,
        workspaceId: a.workspaceId || null
      })
      return
    }
    if (a.itemNumber) {
      void dashboardActions.navOpenTarget({
        kind: 'item',
        itemNumber: a.itemNumber,
        botName: state.botName || undefined
      })
    }
  }

  return (
    <section id="narrow-shell" className="narrow-view" aria-label="侧栏聚焦视图">
      <CollaborationHint narrow />
      <div className="narrow-hero">
        <div className="narrow-hero-top">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <span className="brand-mark">
              <Icon name="layers" size={13} />
            </span>
            <span className="entity-kind-tag">{entityKind === 'project' ? '项目' : 'Bot'}</span>
            <select
              id="narrow-bot-select"
              className="picker-select"
              style={{ maxWidth: 160, minWidth: 0 }}
              aria-label="选择 Bot 或项目"
              value={selectedEntity}
              onChange={(e) => {
                const v = e.target.value
                const idx = v.indexOf(':')
                if (idx <= 0) return
                const kind = v.slice(0, idx)
                const key = v.slice(idx + 1)
                if ((kind === 'bot' || kind === 'project') && key) dashboardActions.setNarrowEntity(kind, key)
              }}
            >
              <optgroup label="Bot（优先）">
                {bots.map((b) => (
                  <option key={`bot:${b.name}`} value={`bot:${b.name}`}>
                    {b.name}
                  </option>
                ))}
              </optgroup>
              {projects.length > 0 ? (
                <optgroup label="项目（可选）">
                  {projects.map((pr) => {
                    const key = pr.projectKey || pr.botId
                    const suffix = pr.repo && pr.repo !== pr.name ? ` · ${pr.repo}` : ''
                    return (
                      <option key={`project:${key}`} value={`project:${key}`}>
                        {pr.name + suffix}
                      </option>
                    )
                  })}
                </optgroup>
              ) : null}
            </select>
          </div>
          <div className="narrow-hero-actions">
            <span className="narrow-pct">{s.progressPct}%</span>
            <button
              id="narrow-theme"
              className="icon-btn"
              type="button"
              title={state.theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
              aria-label={state.theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
              onClick={() => dashboardActions.toggleTheme()}
            >
              <Icon name={state.theme === 'dark' ? 'sun' : 'moon'} size={12} />
            </button>
          </div>
        </div>
        <div className="prog-bar" style={{ height: 6 }}>
          <div
            className="pb-done"
            style={{ width: `${s.totalTasks ? ((s.completed / s.totalTasks) * 100).toFixed(1) : 0}%` }}
          />
          <div
            className="pb-prog"
            style={{ width: `${s.totalTasks ? ((s.inProgress / s.totalTasks) * 100).toFixed(1) : 0}%` }}
          />
          <div
            className="pb-bad"
            style={{
              width: `${s.totalTasks ? (((s.failed + s.blocked) / s.totalTasks) * 100).toFixed(1) : 0}%`
            }}
          />
          <div
            className="pb-ready"
            style={{ width: `${s.totalTasks ? ((s.ready / s.totalTasks) * 100).toFixed(1) : 0}%` }}
          />
        </div>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            fontFamily: 'var(--font-mono)',
            fontSize: 10.5,
            color: 'var(--text-dim)',
            gap: 6,
            flexWrap: 'wrap'
          }}
        >
          <span data-narrow-progress="1">
            {s.completed}/{s.totalTasks}
          </span>
          <span data-narrow-total-token="1" title="历史累计 Token（四端去重）">
            <Icon name="target" size={10} /> {fmtTok(s.historicalTotalTokens)}
          </span>
          <span style={{ color: 'var(--orange)' }} title="确认返工 Token 占比（不含首次开发、复审与同步）">
            <Icon name="flame" size={10} /> {s.reworkTokensPct}%
          </span>
        </div>
        <button
          id="narrow-open-tab"
          className="narrow-cta"
          type="button"
          onClick={() =>
            void dashboardActions.openFullTab({
              mode: getDashboardMode(state),
              appMode: state.mode === 'detail' ? 'overview' : state.mode,
              ...getEntityParams(state),
              runId: getActiveRunId(state) || undefined,
              specKey: state.selectedSpecKey || undefined,
              nodeId: state.selectedNodeId || undefined,
              targetFrom: 'tab'
            })
          }
        >
          <Icon name="maximize" size={13} />
          <span>在主标签页展开</span>
        </button>
        <button
          id="narrow-analysis"
          className="narrow-cta"
          type="button"
          onClick={() => dashboardActions.openSelectedAnalysis()}
        >
          <Icon name="bot" size={13} />
          <span>AI 分析（安全发起）</span>
        </button>
      </div>

      {commSessions.length > 0 ? (
        <div className="narrow-card comm-card">
          <div className="section-title">
            <span>会话（沟通中）</span>
            <span>{commSessions.length}</span>
          </div>
          {commSessions.slice(0, 8).map((cs) => (
            <button
              key={cs.sessionId}
              type="button"
              className="comm-item"
              title={`${cs.title}${cs.branch ? ` · ${cs.branch}` : ''}`}
              onClick={() => void dashboardActions.navOpenTarget({ kind: 'workspace', branch: cs.branch })}
            >
              <span className={`comm-state comm-state-${cs.state}`} />
              <span className="comm-title">{cs.title}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="narrow-card">
        <div className="section-title">
          <span>Spec 进度</span>
          <span>{dash.specs.length}</span>
        </div>
        {dash.specs.map((sp) => {
          const c = sp.counts
          const isRun = sp.specKey.startsWith('run:')
          const shortDur =
            primaryDurationShort(sp.durationMetrics) ||
            (sp.time
              ? sp.time.unknown
                ? sp.time.dispatchCount
                  ? '时间未知'
                  : '无执行记录'
                : fmtDurLong(sp.time.activeSec)
              : '—')
          return (
            <div key={sp.specKey} className="narrow-spec-row" data-n-spec={sp.specKey}>
              <button
                type="button"
                className="narrow-spec-main"
                data-n-open-spec={sp.specKey}
                title={sp.title}
                aria-label={`打开需求 ${sp.shortLabel}：完成 ${c.completed}/${c.total}，${shortDur}，Token ${fmtTok(sp.tokens.historicalTotal.total)}`}
                onClick={() =>
                  void dashboardActions.openFullTab({
                    mode: isRun ? 'run' : 'spec',
                    appMode: isRun ? 'run' : 'spec',
                    ...getEntityParams(state),
                    ...(isRun ? { runId: sp.specKey.slice(4) } : {}),
                    specKey: sp.specKey,
                    targetFrom: 'narrow-spec'
                  })
                }
              >
                <span className="narrow-spec-head">
                  <span className="roadmap-name">
                    <span className="dot-sm" style={{ background: sp.color }} />
                    {sp.shortLabel}
                  </span>
                  <span className="roadmap-cnt">
                    {c.completed}/{c.total} · {c.progressPct}%
                  </span>
                </span>
                <span className="narrow-spec-meta">
                  <span data-n-duration={sp.specKey} title={`简短历时：${shortDur}`}>
                    <Icon name="clock" size={9} /> {shortDur}
                  </span>
                  <span data-n-token={sp.specKey} title="历史累计 Token（四端去重）">
                    <Icon name="target" size={9} /> {fmtTok(sp.tokens.historicalTotal.total)}
                  </span>
                </span>
                <span className="prog-bar">
                  <span
                    className="pb-done"
                    style={{ width: `${c.total ? ((c.completed / c.total) * 100).toFixed(1) : 0}%` }}
                  />
                  <span
                    className="pb-prog"
                    style={{ width: `${c.total ? ((c.inProgress / c.total) * 100).toFixed(1) : 0}%` }}
                  />
                  <span
                    className="pb-bad"
                    style={{
                      width: `${c.total ? (((c.failed + c.blocked) / c.total) * 100).toFixed(1) : 0}%`
                    }}
                  />
                  <span
                    className="pb-ready"
                    style={{ width: `${c.total ? ((c.ready / c.total) * 100).toFixed(1) : 0}%` }}
                  />
                </span>
              </button>
              <button
                type="button"
                className="narrow-analyze-btn"
                data-n-analyze-spec={sp.specKey}
                title={`对需求 ${sp.shortLabel} 发起 AI 分析`}
                aria-label={`对需求 ${sp.shortLabel} 发起 AI 分析`}
                onClick={() =>
                  dashboardActions.openAnalysis({
                    kind: 'requirement',
                    specKey: sp.specKey,
                    ...getEntityParams(state),
                    label: sp.shortLabel || sp.title
                  })
                }
              >
                <Icon name="bot" size={11} />
                <span>分析</span>
              </button>
            </div>
          )
        })}
      </div>

      <div className="narrow-card">
        <div className="section-title">
          <span>告警与待人工</span>
          <span className={`tag ${dash.alerts.length ? 'tag-failed' : 'tag-completed'}`}>
            {dash.alerts.length}
          </span>
        </div>
        {dash.alerts.length ? (
          dash.alerts.slice(0, 10).map((a) => {
            const icoCls = a.severity === 'P0' ? 'failed' : a.severity === 'P1' ? 'ready' : 'pending'
            return (
              <button
                key={a.id}
                type="button"
                className={`alert-row sev-${a.severity}`}
                data-n-alert={a.id}
                title={a.tooltip}
                aria-label={`${a.anchor} ${a.summary}`}
                onClick={() => jumpNarrowAlert(a)}
              >
                <span className={`st-ico-${icoCls}`}>
                  <Icon name={alertIcon(a.kind)} size={11} />
                </span>
                <span className="alert-anchor">{a.anchor}</span>
                <span className="alert-text">{a.summary}</span>
              </button>
            )
          })
        ) : (
          <div className="empty-state" style={{ padding: 8 }}>
            暂无告警
          </div>
        )}
      </div>
    </section>
  )
}
