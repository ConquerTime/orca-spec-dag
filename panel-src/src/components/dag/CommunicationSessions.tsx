import { useState } from 'react'
import { dashboardActions, useDashboardStore } from '../../store/useDashboardStore'
import { fmtAbsIso } from '../../lib/format'
import { Icon } from '../icons/Icon'

const STATE_LABEL: Record<string, string> = {
  working: '进行中',
  blocked: '阻塞',
  waiting: '等待人工',
  done: '已结束'
}

export default function CommunicationSessions() {
  const state = useDashboardStore()
  const sessions = state.dashboard?.communicationSessions || []
  const [open, setOpen] = useState(true)
  if (sessions.length === 0) return null

  return (
    <section className="comm-sessions" aria-label="沟通中会话">
      <button
        className="comm-header"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={11} />
        <span>会话（沟通中）</span>
        <span className="comm-count">{sessions.length}</span>
      </button>
      {open ? (
        <div className="comm-list">
          {sessions.map((cs) => (
            <div
              key={cs.sessionId}
              className="comm-item"
              title={`${cs.title}${cs.branch ? ` · ${cs.branch}` : ''}`}
              onClick={() =>
                void dashboardActions.navOpenTarget({ kind: 'workspace', branch: cs.branch })
              }
            >
              <span className={`comm-state comm-state-${cs.state}`} title={STATE_LABEL[cs.state] || cs.state} />
              <span className="comm-title">{cs.title}</span>
              {cs.agent ? <span className="comm-meta">{cs.agent}</span> : null}
              {cs.branch ? <span className="comm-branch">{cs.branch}</span> : null}
              <span className="comm-meta">{fmtAbsIso(cs.updatedAt)}</span>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  )
}
