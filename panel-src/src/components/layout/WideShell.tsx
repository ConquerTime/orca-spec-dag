import { useEffect } from 'react'
import { dashboardActions, useDashboardStore } from '../../store/useDashboardStore'
import { Icon } from '../icons/Icon'
import Topbar from './Topbar'
import SettingsPopover from './SettingsPopover'
import LeftInspectorRail from '../rails/LeftInspectorRail'
import RightManagerRail from '../rails/RightManagerRail'
import CenterDagView from '../dag/CenterDagView'
import TimelineView from '../timeline/TimelineView'
import OverviewView from '../overview/OverviewView'
import RequirementDetailView from '../detail/RequirementDetailView'
import CollaborationView from '../sequence/CollaborationView'

export default function WideShell() {
  const state = useDashboardStore()

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const tag = target?.tagName || ''
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if (e.key === '[') dashboardActions.toggleLeftCollapsed()
      if (e.key === ']') dashboardActions.toggleRightCollapsed()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const layoutCls = [
    'wide-layout',
    state.leftCollapsed ? 'left-collapsed' : '',
    state.rightCollapsed ? 'right-collapsed' : ''
  ]
    .filter(Boolean)
    .join(' ')

  if (state.mode === 'overview') {
    return (
      <div id="wide-shell">
        <Topbar />
        <main id="wide-layout" className="wide-layout overview-layout" aria-label="项目总览">
          <OverviewView />
        </main>
        <SettingsPopover />
      </div>
    )
  }

  if (state.mode === 'detail') {
    return (
      <div id="wide-shell">
        <Topbar />
        <main id="wide-layout" className="wide-layout overview-layout detail-layout" aria-label="需求详情">
          <RequirementDetailView />
        </main>
        <SettingsPopover />
      </div>
    )
  }

  const collaboration = state.mode === 'sequence' || state.mode === 'collaboration'
  const workspace =
    collaboration || state.returnToCollaboration ? (
      <main
        key="collaboration"
        id={collaboration ? 'wide-layout' : undefined}
        style={collaboration ? undefined : { display: 'none' }}
        className="wide-layout sequence-layout"
        aria-label="协作分析"
      >
        <CollaborationView key={state.entityKind + (state.projectKey || state.botName || '')} />
      </main>
    ) : null
  if (collaboration) {
    return (
      <div id="wide-shell">
        <Topbar />
        {workspace}
        <SettingsPopover />
      </div>
    )
  }

  return (
    <div id="wide-shell">
      <Topbar />
      {workspace}
      <div id="wide-layout" className={layoutCls}>
        <aside id="left-col" className="side-col left-col" aria-label="选中详情与成本账单">
          <LeftInspectorRail />
        </aside>
        <main className="col-center">
          {state.mode === 'timeline' ? <TimelineView /> : <CenterDagView />}
        </main>
        <aside id="right-col" className="side-col right-col" aria-label="路线图与管理者告警">
          <RightManagerRail />
        </aside>

        <button
          id="edge-restore-left"
          className={`edge-tab edge-left${state.leftCollapsed ? '' : ' hidden'}`}
          type="button"
          title="展开左栏 ([)"
          aria-label="展开左栏"
          onClick={() => dashboardActions.setLeftCollapsed(false)}
        >
          <Icon name="chevron-right" size={12} />
        </button>
        <button
          id="edge-restore-right"
          className={`edge-tab edge-right${state.rightCollapsed ? '' : ' hidden'}`}
          type="button"
          title="展开右栏 (])"
          aria-label="展开右栏"
          onClick={() => dashboardActions.setRightCollapsed(false)}
        >
          <Icon name="chevron-left" size={12} />
        </button>
      </div>
      <SettingsPopover />
    </div>
  )
}
