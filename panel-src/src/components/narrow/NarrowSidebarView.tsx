import {
  dashboardActions,
  getActiveRunId,
  getDashboardMode,
  getEntityParams,
  useDashboardStore
} from '../../store/useDashboardStore'
import { fmtTok } from '../../lib/format'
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

  return (
    <section id="narrow-shell" className="narrow-view" aria-label="侧栏聚焦视图">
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
              style={{ maxWidth: 160 }}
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
          <span className="narrow-pct">{s.progressPct}%</span>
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
            color: 'var(--text-dim)'
          }}
        >
          <span>
            {s.completed}/{s.totalTasks}
          </span>
          <span title="历史累计 Token（四端去重）">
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
              ...getEntityParams(),
              runId: getActiveRunId(state) || undefined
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
          onClick={() => dashboardActions.openAnalysis()}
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
            <div
              key={cs.sessionId}
              className="comm-item"
              title={`${cs.title}${cs.branch ? ` · ${cs.branch}` : ''}`}
              onClick={() => void dashboardActions.navOpenTarget({ kind: 'workspace', branch: cs.branch })}
            >
              <span className={`comm-state comm-state-${cs.state}`} />
              <span className="comm-title">{cs.title}</span>
            </div>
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
          return (
            <div
              key={sp.specKey}
              className="roadmap-row"
              data-n-open-spec={sp.specKey}
              onClick={() =>
                void dashboardActions.openFullTab({
                  mode: 'spec',
                  ...getEntityParams(),
                  specKey: sp.specKey
                })
              }
            >
              <div className="roadmap-head">
                <span className="roadmap-name">
                  <span className="dot-sm" style={{ background: sp.color }} />
                  {sp.shortLabel}
                </span>
                <span className="roadmap-cnt">
                  {c.completed}/{c.total}
                </span>
              </div>
              <div className="prog-bar">
                <div
                  className="pb-done"
                  style={{ width: `${c.total ? ((c.completed / c.total) * 100).toFixed(1) : 0}%` }}
                />
                <div
                  className="pb-prog"
                  style={{ width: `${c.total ? ((c.inProgress / c.total) * 100).toFixed(1) : 0}%` }}
                />
                <div
                  className="pb-bad"
                  style={{
                    width: `${c.total ? (((c.failed + c.blocked) / c.total) * 100).toFixed(1) : 0}%`
                  }}
                />
                <div
                  className="pb-ready"
                  style={{ width: `${c.total ? ((c.ready / c.total) * 100).toFixed(1) : 0}%` }}
                />
              </div>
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
              <div
                key={a.id}
                className={`alert-row sev-${a.severity}`}
                data-n-alert={a.id}
                title={a.tooltip}
                onClick={() =>
                  void dashboardActions.openFullTab({
                    mode: getDashboardMode(state),
                    ...getEntityParams(),
                    runId: getActiveRunId(state) || undefined,
                    specKey: a.specKey
                  })
                }
              >
                <span className={`st-ico-${icoCls}`}>
                  <Icon name={alertIcon(a.kind)} size={11} />
                </span>
                <span className="alert-anchor">{a.anchor}</span>
                <span className="alert-text">{a.summary}</span>
              </div>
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
