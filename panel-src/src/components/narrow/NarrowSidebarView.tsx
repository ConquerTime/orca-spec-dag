import {
  dashboardActions,
  getActiveRunId,
  getDashboardMode,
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
    ? state.projects.bots.map((b) => ({ name: b.name }))
    : dash.botName
      ? [{ name: dash.botName }]
      : []
  const selectedBot = state.botName || dash.botName || ''

  return (
    <section id="narrow-shell" className="narrow-view" aria-label="侧栏聚焦视图">
      <div className="narrow-hero">
        <div className="narrow-hero-top">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <span className="brand-mark">
              <Icon name="layers" size={13} />
            </span>
            <select
              id="narrow-bot-select"
              className="picker-select"
              style={{ maxWidth: 160 }}
              value={selectedBot}
              onChange={(e) => dashboardActions.setNarrowBotName(e.target.value)}
            >
              {bots.map((b) => (
                <option key={b.name} value={b.name}>
                  {b.name}
                </option>
              ))}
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
          <span style={{ color: 'var(--orange)' }} title="返工与同步环节 Token 占比">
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
              botName: state.botName || undefined,
              runId: getActiveRunId(state) || undefined
            })
          }
        >
          <Icon name="maximize" size={13} />
          <span>在主标签页展开</span>
        </button>
      </div>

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
                  botName: state.botName || undefined,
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
                    botName: state.botName || undefined,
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
