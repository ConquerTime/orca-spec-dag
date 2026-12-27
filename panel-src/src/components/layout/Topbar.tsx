import { getOrca } from '../../bridge/orcaBridge'
import {
  dashboardActions,
  getActiveRunId,
  getDashboardMode,
  getEntityParams,
  useDashboardStore,
  type FilterId
} from '../../store/useDashboardStore'
import { fmtTime, fmtTok } from '../../lib/format'
import { Icon } from '../icons/Icon'

type FilterDef = { id: FilterId; ico: string; cls: string; cnt: number; tip: string }

export default function Topbar() {
  const state = useDashboardStore()
  const dash = state.dashboard
  if (!dash) return null

  const bots = state.projects?.bots
    ? state.projects.bots
    : dash.botName
      ? [{ name: dash.botName, githubMode: dash.repo ? 'repo' : 'none' }]
      : []
  const projects = state.projects?.projects || []
  const entityKind = state.entityKind
  const selectedEntity =
    entityKind === 'project'
      ? `project:${state.projectKey || dash.projectKey || ''}`
      : `bot:${state.botName || dash.botName || ''}`
  const runs = dash.availableRuns || state.projects?.recentRuns || []
  const runValue =
    state.mode === 'timeline'
      ? state.timelineRunId || ''
      : state.runId || dash.selectedRunId || ''

  const s = dash.summary
  const filters: FilterDef[] = [
    { id: 'all', ico: 'layers', cls: '', cnt: s.totalTasks, tip: `全部子任务 (${s.totalTasks})` },
    { id: 'in_progress', ico: 'pulse-dot', cls: 'st-in_progress', cnt: s.inProgress, tip: `进行中 (${s.inProgress})` },
    { id: 'ready', ico: 'clock', cls: 'st-ready', cnt: s.ready, tip: `待验收 / 就绪 (${s.ready})` },
    { id: 'bad', ico: 'x-octagon', cls: 'st-bad', cnt: s.failed + s.blocked, tip: `失败 ${s.failed} / 阻塞 ${s.blocked}` },
    { id: 'completed', ico: 'check-circle', cls: 'st-completed', cnt: s.completed, tip: `已完成 / 已合入 (${s.completed})` },
    { id: 'pending', ico: 'lock', cls: 'st-pending', cnt: s.pending, tip: `等待前置 (${s.pending})` }
  ]
  const tokDisplay = s.historicalTotalTokens > 0 ? fmtTok(s.historicalTotalTokens) : '0'

  const fr = dash.freshness
  const ghTip = [
    `GitHub: ${fr.githubStatus}${fr.githubSyncedAt ? ` (${fmtTime(fr.githubSyncedAt)})` : ''}`,
    fr.githubNote,
    `本地: ${fr.localNote}`,
    `Token 覆盖率: ${fr.tokenCoveragePct}% (L2 命中 ${fr.tokenCacheHits}/${fr.tokenTotalSessions})`,
    `快轨监听: ${fr.watching ? '活跃' : '待机'}`
  ]
    .filter(Boolean)
    .join('\n')

  const canOpenTab = !state.isEditorSurface && Boolean(getOrca())
  const overviewLike =
    state.mode === 'overview' || state.mode === 'detail' || state.mode === 'sequence' || state.mode === 'collaboration'

  return (
    <header className={state.mode === 'overview' ? 'topbar ov-topbar' : 'topbar'} role="banner">
      <div className="tb-group tb-left">
        <span id="brand-mark" className="brand-mark" title="需求交付图">
          <Icon name="layers" size={14} />
        </span>
        <span
          className="entity-kind-tag"
          title={entityKind === 'project' ? '当前视图：项目' : '当前视图：Bot（优先）'}
        >
          {entityKind === 'project' ? '项目' : 'Bot'}
        </span>
        <select
          id="bot-select"
          className={`picker-select${state.mode === 'run' ? ' hidden' : ''}`}
          aria-label="选择 Bot 或项目"
          value={selectedEntity}
          onChange={(e) => {
            const v = e.target.value
            const idx = v.indexOf(':')
            if (idx <= 0) return
            const kind = v.slice(0, idx)
            const key = v.slice(idx + 1)
            if ((kind === 'bot' || kind === 'project') && key) dashboardActions.setEntity(kind, key)
          }}
        >
          <optgroup label="Bot（优先）">
            {bots.map((b) => (
              <option key={`bot:${b.name}`} value={`bot:${b.name}`}>
                {b.name + (b.githubMode === 'repo' ? '' : ' (local)')}
              </option>
            ))}
          </optgroup>
          {projects.length > 0 ? (
            <optgroup label="项目（可选）">
              {projects.map((pr) => {
                const key = pr.projectKey || pr.botId
                const suffix = [
                  pr.repo && pr.repo !== pr.name ? pr.repo : '',
                  pr.activeRunCount ? `${pr.activeRunCount} Run` : '',
                  pr.activeSessionCount ? `${pr.activeSessionCount} 会话` : ''
                ]
                  .filter(Boolean)
                  .join(' · ')
                return (
                  <option key={`project:${key}`} value={`project:${key}`}>
                    {pr.name + (suffix ? ` · ${suffix}` : '')}
                  </option>
                )
              })}
            </optgroup>
          ) : null}
        </select>
        <div className="seg-switch" role="tablist" aria-label="视角切换">
          <button
            id="mode-overview"
            className={`seg-btn${state.mode === 'overview' || state.mode === 'detail' ? ' active' : ''}`}
            type="button"
            role="tab"
            title="项目总览：进度、趋势、待人工与消耗异常"
            onClick={() => dashboardActions.setMode('overview')}
          >
            总览
          </button>
          <button
            id="mode-spec"
            className={`seg-btn${state.mode === 'spec' ? ' active' : ''}`}
            type="button"
            role="tab"
            onClick={() => dashboardActions.setMode('spec')}
          >
            Spec
          </button>
          <button
            id="mode-run"
            className={`seg-btn${state.mode === 'run' ? ' active' : ''}`}
            type="button"
            role="tab"
            onClick={() => dashboardActions.setMode('run')}
          >
            Run
          </button>
          <button
            id="mode-timeline"
            className={`seg-btn${state.mode === 'timeline' ? ' active' : ''}`}
            type="button"
            role="tab"
            title="项目级执行时间轴总览"
            onClick={() => dashboardActions.setMode('timeline')}
          >
            时间轴
          </button>
          <button
            id="mode-sequence"
            className={`seg-btn${state.mode === 'sequence' || state.mode === 'collaboration' ? ' active' : ''}`}
            type="button"
            role="tab"
            title="核对失败恢复、修复交接、调度和正式提问"
            onClick={() => dashboardActions.openCollaboration()}
          >
            {state.mode === 'timeline' && state.returnToCollaboration && !state.timelineSelection
              ? '返回协作分析'
              : '协作分析'}
          </button>
        </div>
        <select
          id="run-select"
          className={`picker-select run-picker${state.mode === 'spec' || overviewLike ? ' hidden' : ''}`}
          aria-label="选择底层 Run"
          value={runValue}
          onChange={(e) => dashboardActions.setRunSelect(e.target.value)}
        >
          {state.mode === 'timeline' ? (
            <option value="">全部 Run（项目总览）</option>
          ) : null}
          {runs.map((r) => (
            <option key={r.id} value={r.id}>
              {r.id.slice(0, 12)} · {r.objective.slice(0, 22)} ({r.taskCount})
            </option>
          ))}
        </select>
      </div>

      {!overviewLike ? (
        <div id="filter-bar" className="filters" aria-label="五态筛选">
          {filters.map((f) => (
            <button
              key={f.id}
              className={`f-pill ${f.cls}${state.filter === f.id ? ' active' : ''}`}
              data-filter={f.id}
              title={f.tip}
              type="button"
              onClick={() => dashboardActions.setFilter(f.id)}
            >
              <Icon name={f.ico} size={11} />
              <span>{f.cnt}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="tb-group tb-right">
        {!overviewLike ? (
          <div className="search-wrap">
            <span id="search-ico" className="search-ico">
              <Icon name="search" size={12} />
            </span>
            <input
              id="search-input"
              className="search-input"
              type="search"
              placeholder="#票号 / 模型…"
              aria-label="搜索"
              value={state.search}
              onChange={(e) => dashboardActions.setSearch(e.target.value.trim())}
            />
          </div>
        ) : null}
        <div id="top-metrics" className="tb-group">
          <span
            className="metric-chip emerald"
            title={`业务子任务真实完成率：${s.completed}/${s.totalTasks}（不含返工步骤分母）`}
          >
            <Icon name="check-circle" size={11} />
            {s.completed}/{s.totalTasks} · {s.progressPct}%
          </span>
          <span
            className="metric-chip cyan"
            title={`四端去重 Worker Token（当前 Run ${fmtTok(s.currentRunTokens)} / 历史累计 ${tokDisplay} · 精确覆盖率 ${fr.tokenCoveragePct}%）`}
          >
            <Icon name="target" size={11} />
            {tokDisplay}
          </span>
          <span
            className="metric-chip orange"
            title={`确认返工占比：${s.reworkSteps}/${s.totalSteps} 步 (${s.reworkStepsPct}%) · ${s.reworkTokensPct}% Token；不含首次开发、复审与同步（复审 ${fmtTok(s.reviewTokens ?? 0)} · 同步 ${fmtTok(s.syncTokens ?? 0)} · 待判定 ${fmtTok(s.unknownTokens ?? 0)}）`}
          >
            <Icon name="flame" size={11} />
            {s.reworkTokensPct}%
          </span>
        </div>
        <button
          id="btn-sync-status"
          className="icon-btn"
          type="button"
          title={ghTip}
        >
          <span className={`sync-dot ${fr.githubStatus}`} />
          <span>{fmtTime(fr.githubSyncedAt || fr.localAt)}</span>
        </button>
        <button
          id="btn-analysis"
          className="icon-btn analysis-entry-btn"
          type="button"
          title="AI 分析：检测能力并安全发起独立原生对话"
          aria-label={state.mode === 'overview' ? '分析选中项' : 'AI 分析'}
          onClick={() => dashboardActions.openSelectedAnalysis()}
        >
          <Icon name="bot" size={13} />
          <span>{state.mode === 'overview' ? '分析选中项' : 'AI 分析'}</span>
        </button>
        <button
          id="btn-refresh"
          className={`icon-btn${state.refreshing ? ' spin' : ''}`}
          type="button"
          title="强制刷新（本地 + GitHub）"
          aria-label="刷新"
          onClick={() => void dashboardActions.refresh()}
        >
          <Icon name="refresh" size={13} />
        </button>
        <button
          id="btn-settings"
          className="icon-btn"
          type="button"
          title="规则与仓库映射设置"
          aria-label="设置"
          onClick={() => void dashboardActions.openSettings()}
        >
          <Icon name="settings" size={13} />
        </button>
        {!overviewLike ? (
          <>
            <button
              id="btn-toggle-left"
              className={`icon-btn${!state.leftCollapsed ? ' active' : ''}`}
              type="button"
              title="收起/展开左栏 ([)"
              aria-label="切换左栏"
              onClick={() => dashboardActions.toggleLeftCollapsed()}
            >
              <Icon name="panel-left" size={13} />
            </button>
            <button
              id="btn-toggle-right"
              className={`icon-btn${!state.rightCollapsed ? ' active' : ''}`}
              type="button"
              title="收起/展开右栏 (])"
              aria-label="切换右栏"
              onClick={() => dashboardActions.toggleRightCollapsed()}
            >
              <Icon name="panel-right" size={13} />
            </button>
          </>
        ) : null}
        <button
          id="btn-theme"
          className="icon-btn"
          type="button"
          title="切换深浅主题"
          aria-label="切换主题"
          onClick={() => dashboardActions.toggleTheme()}
        >
          <Icon name={state.theme === 'dark' ? 'sun' : 'moon'} size={13} />
        </button>
        <button
          id="btn-open-tab"
          className={`expand-tab-btn${canOpenTab ? '' : ' hidden'}`}
          type="button"
          title="在主编辑区展开"
          onClick={() =>
            void dashboardActions.openFullTab({
              mode: getDashboardMode(state),
              appMode: state.mode === 'detail' ? 'overview' : state.mode,
              ...getEntityParams(),
              runId: getActiveRunId(state) || undefined,
              specKey: state.selectedSpecKey || undefined,
              nodeId: state.selectedNodeId || undefined,
              taskId: state.selectedKind === 'step' ? state.selectedStepId || undefined : undefined,
              targetFrom: 'tab'
            })
          }
        >
          <Icon name="maximize" size={12} />
          <span>主标签</span>
        </button>
      </div>
    </header>
  )
}
