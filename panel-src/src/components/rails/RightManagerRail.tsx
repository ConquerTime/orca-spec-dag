import type { AlertItem } from '../../../../plugin/src/protocol'
import { dashboardActions, useDashboardStore } from '../../store/useDashboardStore'
import { Icon, alertIcon } from '../icons/Icon'

function renderAlertGroup(title: string, items: AlertItem[], badgeCls: string) {
  if (!items.length) return null
  return (
    <div className="pane-section">
      <div className="section-title">
        <span>{title}</span>
        <span className={`tag ${badgeCls}`}>{items.length}</span>
      </div>
      {items.slice(0, 14).map((a) => {
        const icoCls = a.severity === 'P0' ? 'failed' : a.severity === 'P1' ? 'ready' : 'pending'
        return (
          <div
            key={a.id}
            className={`alert-row sev-${a.severity}`}
            data-alert-id={a.id}
            title={a.tooltip}
            onClick={() => dashboardActions.handleAlertClick(a)}
          >
            <span
              className={`st-ico-${icoCls}`}
              style={a.severity === 'P2' ? { color: 'var(--orange)' } : undefined}
            >
              <Icon name={alertIcon(a.kind)} size={11} />
            </span>
            <span className="alert-anchor">{a.anchor}</span>
            <span className="alert-text">{a.summary}</span>
          </div>
        )
      })}
    </div>
  )
}

export default function RightManagerRail() {
  const state = useDashboardStore()
  const dash = state.dashboard
  if (!dash) return null

  const p0 = dash.alerts.filter((a) => a.severity === 'P0')
  const p1 = dash.alerts.filter((a) => a.severity === 'P1')
  const p2 = dash.alerts.filter((a) => a.severity === 'P2')

  return (
    <>
      <div className="pane-section">
        <div className="section-title">
          <span>Spec 路线图</span>
          <span>{dash.summary.progressPct}%</span>
        </div>
        {dash.specs.length ? (
          dash.specs.map((sp) => {
            const c = sp.counts
            const pDone = c.total > 0 ? ((c.completed / c.total) * 100).toFixed(1) : '0'
            const pProg = c.total > 0 ? ((c.inProgress / c.total) * 100).toFixed(1) : '0'
            const pBad = c.total > 0 ? (((c.failed + c.blocked) / c.total) * 100).toFixed(1) : '0'
            const pReady = c.total > 0 ? ((c.ready / c.total) * 100).toFixed(1) : '0'
            return (
              <div
                key={sp.specKey}
                className="roadmap-row"
                data-focus-spec={sp.specKey}
                title={sp.title}
                onClick={() => dashboardActions.focusRoadmapSpec(sp.specKey)}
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
                  <div className="pb-done" style={{ width: `${pDone}%` }} />
                  <div className="pb-prog" style={{ width: `${pProg}%` }} />
                  <div className="pb-bad" style={{ width: `${pBad}%` }} />
                  <div className="pb-ready" style={{ width: `${pReady}%` }} />
                </div>
              </div>
            )
          })
        ) : (
          <div className="empty-state">无泳道</div>
        )}
      </div>
      {renderAlertGroup('P0 · 失败与硬阻塞', p0, 'tag-failed')}
      {renderAlertGroup('P1 · 待人工与 PR 风险', p1, 'tag-ready')}
      {renderAlertGroup('P2 · 返工与轮次异常', p2, 'tag-orange')}
      <div className="pane-section">
        <div className="section-title">
          <span>协调与待办</span>
          <span className="tag tag-neutral">{dash.coordinationItems.length}</span>
        </div>
        {dash.coordinationItems.length ? (
          dash.coordinationItems.map((ci) => (
            <div
              key={ci.number}
              className="coord-row"
              data-open-item={ci.number}
              data-bot={ci.botName || ''}
              data-chat={ci.chatId || ''}
              title={`${ci.title}${ci.waitText ? `\n${ci.waitText}` : ''}`}
              onClick={() =>
                void dashboardActions.navOpenTarget({
                  kind: 'item',
                  itemNumber: ci.number,
                  botName: ci.botName || '',
                  chatId: ci.chatId || ''
                })
              }
            >
              <span className={ci.status === 'waiting' ? 'st-ico-ready' : 'st-ico-in_progress'}>
                <Icon name={ci.status === 'waiting' ? 'hand' : 'pulse-dot'} size={11} />
              </span>
              <span className="alert-anchor">#{ci.number}</span>
              <span className="coord-title">{ci.title}</span>
            </div>
          ))
        ) : (
          <div className="empty-state" style={{ padding: 6 }}>
            无非 Spec 协调项
          </div>
        )}
      </div>
    </>
  )
}
