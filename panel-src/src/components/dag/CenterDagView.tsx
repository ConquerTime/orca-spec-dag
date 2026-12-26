import { dashboardActions, useDashboardStore } from '../../store/useDashboardStore'
import { Icon } from '../icons/Icon'
import SpecSwimlanes from './SpecSwimlanes'
import SpecFlowCanvas from './SpecFlowCanvas'
import StepFlowPane from './StepFlowPane'
import CommunicationSessions from './CommunicationSessions'

export default function CenterDagView() {
  const state = useDashboardStore()
  const dash = state.dashboard
  const specs = dash?.specs || []

  return (
    <>
      <div className="canvas-toolbar">
        <div id="spec-tabs" className="spec-tabs">
          <button
            className={`spec-tab${state.specFilter === 'all' ? ' active' : ''}`}
            data-sk="all"
            type="button"
            onClick={() => dashboardActions.setSpecFilter('all')}
          >
            <span className="dot-sm" style={{ background: 'var(--text-dim)' }} />
            <span>{specs.length}</span>
          </button>
          {specs.map((sp) => (
            <button
              key={sp.specKey}
              className={`spec-tab${state.specFilter === sp.specKey ? ' active' : ''}`}
              data-sk={sp.specKey}
              title={sp.title}
              type="button"
              onClick={() => dashboardActions.setSpecFilter(sp.specKey)}
            >
              <span className="dot-sm" style={{ background: sp.color }} />
              <span>{sp.parentIssueNumber ? `#${sp.parentIssueNumber}` : sp.shortLabel.slice(0, 10)}</span>
            </button>
          ))}
        </div>
        <div className="toolbar-right">
          <div className="view-switch" role="group" aria-label="DAG 视图模式">
            <button
              className={`seg-btn${state.centerView === 'swimlane' ? ' active' : ''}`}
              type="button"
              title="Spec 垂直泳道视图（默认）"
              onClick={() => dashboardActions.setCenterView('swimlane')}
            >
              <Icon name="list" size={11} />
              泳道
            </button>
            <button
              className={`seg-btn${state.centerView === 'flow' ? ' active' : ''}`}
              type="button"
              title="React Flow 全局 Spec 图谱视图"
              onClick={() => dashboardActions.setCenterView('flow')}
            >
              <Icon name="layers" size={11} />
              图谱
            </button>
          </div>
          <button
            id="btn-only-anom"
            className={`icon-btn${state.onlyAnom ? ' active' : ''}`}
            type="button"
            title="仅看活跃与异常（进行中 / 就绪 / 失败 / 阻塞及告警）"
            onClick={() => dashboardActions.toggleOnlyAnom()}
          >
            <Icon name="filter" size={12} />
          </button>
          <button
            id="btn-toggle-fold"
            className={`icon-btn${state.allUnfolded ? ' active' : ''}`}
            type="button"
            title="展开/收起大 Spec 的已合基线与待开工队列"
            onClick={() => dashboardActions.toggleAllUnfolded()}
          >
            <Icon name={state.allUnfolded ? 'fold' : 'unfold'} size={12} />
          </button>
          <button
            id="btn-toggle-steps"
            className={`icon-btn${state.stepPaneOpen ? ' active' : ''}`}
            type="button"
            title="展开/收起第二层步骤图"
            onClick={() => dashboardActions.toggleStepsPane()}
          >
            <Icon name="panel-right" size={12} />
          </button>
        </div>
      </div>
      <CommunicationSessions />
      <div className="center-split">
        {state.centerView === 'swimlane' ? <SpecSwimlanes /> : <SpecFlowCanvas />}
        <StepFlowPane />
      </div>
    </>
  )
}
