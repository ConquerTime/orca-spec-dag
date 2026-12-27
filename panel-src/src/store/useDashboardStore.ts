// Global dashboard state machine: boot sequence, RPC orchestration, immutable
// sync.patch merge, timeline race guard (req seq), lazy task.detail cache,
// navigation/focus requests and UI preferences.

import { useSyncExternalStore } from 'react'
import {
  getOrca,
  getPreviewData,
  loadPrefs,
  openExternal,
  rpc,
  savePrefs,
  subscribeSyncPatch,
  type UiPrefs
} from '../bridge/orcaBridge'
import { timelineTasksForNode } from '../lib/timelineMath'
import type {
  AlertItem,
  CrossSpecEdge,
  DashboardPayload,
  EntityKind,
  SnapshotScopeRequest,
  NavTargetInput,
  OverviewAttention,
  OverviewHint,
  OverviewPayload,
  OverviewRankMetric,
  PeerBenchmarkMetric,
  PendingFocus,
  PluginSettings,
  ProjectsListResponse,
  RequirementDetailPayload,
  SettingsUpdateInput,
  SpecStepsPayload,
  SpecSwimlane,
  SubTaskNode,
  SyncPatchEvent,
  SyncPatchNodeUpdate,
  SnapshotPageInfo,
  SnapshotQueryResponse,
  SnapshotSelectionData,
  SnapshotWaterfallData,
  TaskDetailPayload,
  TimelineNode,
  TimelinePayload,
  TimelineRange,
  ViewMode
} from '../../../plugin/src/protocol'
import {
  hasExplicitTarget,
  resolveAlertJumpTarget,
  resolveEntryTarget,
  resolveSelectionAnalysisScope,
  resolveTargetSelection,
  type ResolvedSelection
} from '../../../plugin/src/navigation'

export type FilterId = 'all' | 'in_progress' | 'ready' | 'bad' | 'completed' | 'pending'
export type AppMode = 'overview' | 'detail' | 'spec' | 'run' | 'timeline' | 'sequence' | 'collaboration'

export type TimelineFocus = {
  start: number | null
  end: number | null
  participantIds: string[]
  dispatchIds: string[]
  sessionIds: string[]
  runIds: string[]
  nonce: number
}
export type OverviewSection = 'requirements' | 'ranking' | 'peers' | 'comparison' | 'runs'
export type OverviewFilter = 'all' | 'attention' | 'active' | 'completed'
export type SelectedKind = 'spec' | 'node' | 'step' | null
export type PreviewTab = 'spec' | 'result'
export type CenterView = 'swimlane' | 'flow'
export type StepScope = 'current' | 'history'
export type Theme = 'dark' | 'light'

export type TimelineSelection = {
  start: number
  end: number
  nonce: number
}

export type TimelineSelectionFocusRow = {
  dispatchId: string
  rowId: string
  nonce: number
}

export type TimelineWaterfallEntry = {
  loading: boolean
  loadingMore: boolean
  error: string | null
  snapshotId: string | null
  revision: number | null
  agentId: string | null
  data: SnapshotWaterfallData | null
  page: SnapshotPageInfo | null
}

/** 从需求/Run/任务/派发详情发起分析时携带的冻结前范围与问题类型。 */
export type AnalysisEntryTarget = SnapshotScopeRequest & {
  collaboration?: import('../../../plugin/src/protocol').CollaborationRef
  label?: string | null
  questionType?: string | null
  /** 具体异常或专项问题预填文本（脱敏后传入 analysis.prepare）。 */
  question?: string | null
}

export type FocusRequest = {
  specKey: string
  nodeId?: string
  nonce: number
}

export type FlashNode = {
  specKey: string
  nodeId: string
  nonce: number
}

export type DashboardState = {
  booted: boolean
  bootError: string | null
  projects: ProjectsListResponse | null
  dashboard: DashboardPayload | null
  settings: PluginSettings | null
  mode: AppMode
  returnToCollaboration?: boolean
  collaborationEntry?: { scope: string; range: TimelineRange; id?: string; start?: number; end?: number }
  entityKind: EntityKind
  botName: string | null
  projectKey: string | null
  runId: string | null
  theme: Theme
  leftCollapsed: boolean
  rightCollapsed: boolean
  isEditorSurface: boolean
  settingsOpen: boolean
  analysisOpen: boolean
  analysisTarget: AnalysisEntryTarget | null
  analysisFocusId: string | null

  filter: FilterId
  search: string
  specFilter: string
  onlyAnom: boolean
  unfoldedSpecs: Record<string, boolean>
  allUnfolded: boolean
  collapsedSpecs: Record<string, boolean>
  centerView: CenterView

  // Timeline view
  timelineRange: TimelineRange
  timelineRunId: string | null
  timeline: TimelinePayload | null
  timelineLoading: boolean
  timelineZoom: number
  timelineExpandedNodes: Record<string, boolean>
  timelineExpandedTasks: Record<string, boolean>
  timelineCollapsedSpecs: Record<string, boolean>
  timelineExpandedDispatches: Record<string, boolean>
  timelineWaterfall: Record<string, TimelineWaterfallEntry>
  timelineFocus: TimelineFocus | null
  timelineSelectMode: boolean
  timelineSelection: TimelineSelection | null
  timelineSelectionData: SnapshotSelectionData | null
  timelineSelectionLoading: boolean
  timelineSelectionError: string | null
  timelineSelectionSnapshot: { snapshotId: string; revision: number } | null
  timelineSelectionKey: string | null
  timelineSelectionFocusRow: TimelineSelectionFocusRow | null

  // Project overview (first-open home)
  overview: OverviewPayload | null
  overviewLoading: boolean
  overviewError: string | null
  overviewRange: TimelineRange
  overviewSection: OverviewSection
  overviewFilter: OverviewFilter
  overviewSearch: string
  overviewRankMetric: OverviewRankMetric
  overviewPeerMetric: PeerBenchmarkMetric
  overviewPeerSampleKey: string | null
  overviewScrollY: number

  // Requirement detail (independent page opened from the overview list)
  detailSpecKey: string | null
  detail: RequirementDetailPayload | null
  detailLoading: boolean
  detailError: string | null

  selectedKind: SelectedKind
  selectedSpecKey: string | null
  selectedNodeId: string | null
  selectedStepId: string | null
  previewTab: PreviewTab
  taskDetailCache: Record<string, TaskDetailPayload>
  loadingDetailKey: string | null

  // Layer-2 step DAG
  stepPaneOpen: boolean
  stepScope: StepScope
  stepHistoryRunId: string | null
  stepsPayload: SpecStepsPayload | null
  stepLoading: boolean

  refreshing: boolean
  toast: string | null
  focusRequest: FocusRequest | null
  flashNode: FlashNode | null
  /** 最近一次跳转/恢复目标的失效或降级说明；有值时禁止改用其他任务发起分析。 */
  targetNotice: string | null
  dagScrollTop: number
  timelineScrollLeft: number
  timelineScrollTop: number
  flowViewport: { x: number; y: number; zoom: number } | null
}

const initialState: DashboardState = {
  booted: false,
  bootError: null,
  projects: null,
  dashboard: null,
  settings: null,
  mode: 'overview',
  entityKind: 'bot',
  botName: null,
  projectKey: null,
  runId: null,
  theme: 'dark',
  leftCollapsed: false,
  rightCollapsed: false,
  isEditorSurface: false,
  settingsOpen: false,
  analysisOpen: false,
  analysisTarget: null,
  analysisFocusId: null,

  filter: 'all',
  search: '',
  specFilter: 'all',
  onlyAnom: false,
  unfoldedSpecs: {},
  allUnfolded: false,
  collapsedSpecs: {},
  centerView: 'swimlane',

  timelineRange: 'all',
  timelineRunId: null,
  timeline: null,
  timelineLoading: false,
  timelineZoom: 1,
  timelineExpandedNodes: {},
  timelineExpandedTasks: {},
  timelineCollapsedSpecs: {},
  timelineExpandedDispatches: {},
  timelineWaterfall: {},
  timelineFocus: null,
  timelineSelectMode: false,
  timelineSelection: null,
  timelineSelectionData: null,
  timelineSelectionLoading: false,
  timelineSelectionError: null,
  timelineSelectionSnapshot: null,
  timelineSelectionKey: null,
  timelineSelectionFocusRow: null,

  overview: null,
  overviewLoading: false,
  overviewError: null,
  overviewRange: '7d',
  overviewSection: 'requirements',
  overviewFilter: 'all',
  overviewSearch: '',
  overviewRankMetric: 'duration',
  overviewPeerMetric: 'absolute',
  overviewPeerSampleKey: null,
  overviewScrollY: 0,
  detailSpecKey: null,
  detail: null,
  detailLoading: false,
  detailError: null,

  selectedKind: null,
  selectedSpecKey: null,
  selectedNodeId: null,
  selectedStepId: null,
  previewTab: 'spec',
  taskDetailCache: {},
  loadingDetailKey: null,

  stepPaneOpen: false,
  stepScope: 'current',
  stepHistoryRunId: null,
  stepsPayload: null,
  stepLoading: false,

  refreshing: false,
  toast: null,
  focusRequest: null,
  flashNode: null,
  targetNotice: null,
  dagScrollTop: 0,
  timelineScrollLeft: 0,
  timelineScrollTop: 0,
  flowViewport: null
}

let state: DashboardState = initialState
const listeners = new Set<() => void>()

function setState(patch: Partial<DashboardState> | ((s: DashboardState) => Partial<DashboardState>)) {
  const next = typeof patch === 'function' ? patch(state) : patch
  state = { ...state, ...next }
  listeners.forEach((l) => l())
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getState(): DashboardState {
  return state
}

export function useDashboardStore(): DashboardState {
  return useSyncExternalStore(subscribe, getState, getState)
}

// ── Selectors ─────────────────────────────────────────────────────────────

export function findSpec(dash: DashboardPayload | null, specKey: string | null | undefined): SpecSwimlane | null {
  if (!dash || !specKey) return null
  return dash.specs.find((s) => s.specKey === specKey) || null
}

export function findNode(
  dash: DashboardPayload | null,
  specKey: string | null | undefined,
  nodeId: string | null | undefined
): SubTaskNode | null {
  const sp = findSpec(dash, specKey)
  if (!sp || !nodeId) return null
  return sp.nodes.find((n) => n.id === nodeId) || null
}

export function findTimelineLane(timeline: TimelinePayload | null, specKey: string | null | undefined) {
  if (!timeline || !specKey) return null
  return timeline.lanes.find((l) => l.specKey === specKey) || null
}

export function findTimelineNode(
  timeline: TimelinePayload | null,
  specKey: string | null | undefined,
  nodeId: string | null | undefined
): TimelineNode | null {
  const lane = findTimelineLane(timeline, specKey)
  if (!lane || !nodeId) return null
  return lane.nodes.find((n) => n.id === nodeId) || null
}

export function nodeMatchesFilter(
  n: SubTaskNode,
  filter: FilterId,
  search: string,
  onlyAnom: boolean
): boolean {
  if (filter === 'in_progress' && n.status !== 'in_progress') return false
  if (filter === 'ready' && n.status !== 'ready') return false
  if (filter === 'bad' && n.status !== 'failed' && n.status !== 'blocked') return false
  if (filter === 'completed' && n.status !== 'completed') return false
  if (filter === 'pending' && n.status !== 'pending') return false
  if (onlyAnom) {
    const interesting =
      n.status === 'in_progress' ||
      n.status === 'failed' ||
      n.status === 'blocked' ||
      n.status === 'ready' ||
      n.flags.prConflict ||
      n.flags.headDiff ||
      n.flags.highRework ||
      n.flags.waitingHuman
    if (!interesting) return false
  }
  if (search) {
    const q = search.toLowerCase()
    const hay = [
      n.title,
      n.issueNumber ? `#${n.issueNumber}` : '',
      n.tokens.historicalTotal.primaryModel || '',
      n.tokens.currentRun.primaryModel || '',
      n.branch || '',
      n.prs.map((p) => `#${p.number} ${p.headRefName}`).join(' ')
    ]
      .join(' ')
      .toLowerCase()
    if (!hay.includes(q)) return false
  }
  return true
}

export function isCrossLinked(
  dash: DashboardPayload | null,
  hoverCrossNode: string | null,
  specKey: string,
  nodeId: string
): boolean {
  if (!hoverCrossNode) return false
  const cur = `${specKey}::${nodeId}`
  if (cur === hoverCrossNode) return true
  for (const ce of (dash?.crossSpecEdges || []) as CrossSpecEdge[]) {
    const fromKey = `${ce.fromSpecKey}::${ce.fromNodeId}`
    const toKey = `${ce.toSpecKey}::${ce.toNodeId}`
    if (hoverCrossNode === fromKey && cur === toKey) return true
    if (hoverCrossNode === toKey && cur === fromKey) return true
  }
  return false
}

export function getDashboardMode(s: DashboardState = state): ViewMode {
  if (s.mode === 'timeline') return s.timelineRunId ? 'run' : 'spec'
  if (s.mode === 'overview' || s.mode === 'sequence' || s.mode === 'collaboration' || s.mode === 'detail') return 'spec'
  return s.mode
}

export function getActiveRunId(s: DashboardState = state): string | null {
  if (s.mode === 'timeline') return s.timelineRunId
  return s.mode === 'run' ? s.runId : null
}

export function getEntityParams(
  s: DashboardState = state
): { entityKind: EntityKind; botName?: string; projectKey?: string } {
  return s.entityKind === 'project'
    ? { entityKind: 'project', projectKey: s.projectKey || undefined }
    : { entityKind: 'bot', botName: s.botName || undefined }
}

// ── Runtime helpers ───────────────────────────────────────────────────────

let bootStarted = false
let timelineReqSeq = 0
let overviewReqSeq = 0
let detailReqSeq = 0
let selectionReqSeq = 0
const SELECTION_EVENT_ZOOM = 4
const SELECTION_BASE_TRACK_W = 1100
const SELECTION_BUCKET_STEPS = [
  1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 21600, 43200, 86400, 172800,
  604800, 2592000
]
let toastTimer: ReturnType<typeof setTimeout> | null = null
let timelineRefreshTimer: ReturnType<typeof setInterval> | null = null
let nonceCounter = 0
const disposables: Array<{ dispose(): void }> = []
let pagehideListener: (() => void) | null = null

function nextNonce() {
  nonceCounter += 1
  return nonceCounter
}

function applyThemeClass(theme: Theme) {
  if (typeof document === 'undefined') return
  document.documentElement.classList.toggle('dark', theme === 'dark')
  document.documentElement.classList.toggle('light', theme === 'light')
}

let persistTimer: ReturnType<typeof setTimeout> | null = null

function persistPrefs() {
  void savePrefs({
    theme: state.theme,
    leftCollapsed: state.leftCollapsed,
    rightCollapsed: state.rightCollapsed,
    entityKind: state.entityKind,
    botName: state.botName || undefined,
    projectKey: state.projectKey || undefined,
    mode: state.mode === 'detail' ? 'overview' : state.mode,
    runId: state.runId || undefined,
    timelineRunId: state.timelineRunId || undefined,
    selectedKind: state.selectedKind || undefined,
    selectedSpecKey: state.selectedSpecKey || undefined,
    selectedNodeId: state.selectedNodeId || undefined,
    selectedStepId: state.selectedStepId || undefined,
    filter: state.filter,
    search: state.search,
    specFilter: state.specFilter,
    onlyAnom: state.onlyAnom,
    centerView: state.centerView,
    timelineRange: state.timelineRange,
    timelineZoom: state.timelineZoom,
    timelineScrollLeft: state.timelineScrollLeft,
    timelineScrollTop: state.timelineScrollTop,
    dagScrollTop: state.dagScrollTop,
    flowViewport: state.flowViewport || undefined,
    collapsedSpecs: state.collapsedSpecs,
    unfoldedSpecs: state.unfoldedSpecs,
    allUnfolded: state.allUnfolded,
    timelineExpandedNodes: state.timelineExpandedNodes,
    timelineExpandedTasks: state.timelineExpandedTasks,
    timelineCollapsedSpecs: state.timelineCollapsedSpecs,
    timelineExpandedDispatches: state.timelineExpandedDispatches,
    stepPaneOpen: state.stepPaneOpen
  })
}

function schedulePersistPrefs() {
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    persistTimer = null
    persistPrefs()
  }, 160)
}

function isAppMode(value: unknown): value is AppMode {
  return (
    value === 'overview' ||
    value === 'spec' ||
    value === 'run' ||
    value === 'timeline' ||
    value === 'sequence' ||
    value === 'collaboration'
  )
}

function focusAppMode(focus: PendingFocus): AppMode | null {
  if (focus.appMode && isAppMode(focus.appMode)) return focus.appMode
  if (focus.mode) return focus.mode
  if (focus.specKey) return focus.specKey.startsWith('run:') ? 'run' : 'spec'
  if (focus.runId) return 'run'
  return null
}

function selectionPatch(res: ResolvedSelection): Partial<DashboardState> {
  const degraded = Boolean(res.degraded) || !res.valid
  return {
    selectedKind: res.selectedKind,
    selectedSpecKey: res.selectedSpecKey,
    selectedNodeId: res.selectedNodeId,
    selectedStepId: null,
    targetNotice: res.notice,
    ...(degraded
      ? {
          stepPaneOpen: false,
          stepScope: 'current' as StepScope,
          stepHistoryRunId: null,
          stepsPayload: null
        }
      : {})
  }
}

function reconcileSelection(notify: boolean): void {
  const dash = state.dashboard
  if (!dash) return
  if (!state.selectedSpecKey && !state.selectedNodeId) return
  const prevNotice = state.targetNotice
  const res = resolveTargetSelection(dash, {
    specKey: state.selectedSpecKey,
    nodeId: state.selectedNodeId
  })
  const wasStep = state.selectedKind === 'step' && Boolean(state.selectedStepId)
  let keepStep = wasStep && res.valid && !res.degraded
  if (keepStep && state.stepsPayload) {
    keepStep = state.stepsPayload.nodes.some((n) => n.id === state.selectedStepId)
  }
  if (!keepStep && wasStep && res.valid && !res.degraded) {
    // The step disappeared while its parent task still exists: stop at the node with a reason.
    const patch: Partial<DashboardState> = {
      selectedKind: res.selectedKind,
      selectedSpecKey: res.selectedSpecKey,
      selectedNodeId: res.selectedNodeId,
      selectedStepId: null,
      targetNotice: '目标执行任务已失效，已停在上级子任务，不会改用其他任务'
    }
    setState(patch)
    if (notify) showToast(patch.targetNotice || '')
    return
  }
  const nextNotice = res.notice ?? (res.valid && !res.degraded ? state.targetNotice : null)
  const patch: Partial<DashboardState> = {
    selectedKind: keepStep ? 'step' : res.selectedKind,
    selectedSpecKey: res.selectedSpecKey,
    selectedNodeId: res.selectedNodeId,
    targetNotice: nextNotice
  }
  if (!keepStep) {
    if (state.selectedStepId) patch.selectedStepId = null
    if (res.degraded || !res.valid) {
      patch.stepPaneOpen = false
      patch.stepScope = 'current'
      patch.stepHistoryRunId = null
      patch.stepsPayload = null
    }
  }
  const changed = (Object.keys(patch) as Array<keyof DashboardState>).some((key) => state[key] !== patch[key])
  if (!changed) return
  setState(patch)
  if (res.notice && notify && res.notice !== prevNotice) showToast(res.notice)
}

function showToast(msg: string) {
  if (toastTimer) clearTimeout(toastTimer)
  setState({ toast: msg })
  toastTimer = setTimeout(() => {
    setState({ toast: null })
    toastTimer = null
  }, 2600)
}

function openExternalUrl(url: string) {
  if (!url || !/^https?:\/\//i.test(url)) return
  void openExternal(url).then((res) => {
    if (res === 'cancelled') showToast('外链打开已取消')
    else if (res === 'unsupported') showToast(url)
  })
}

async function navOpenTarget(payload: NavTargetInput) {
  try {
    const res = await rpc('nav.openTarget', payload)
    showToast(res?.message || (res?.ok ? '已跳转' : '跳转失败'))
  } catch {
    showToast('当前环境不支持宿主跳转')
  }
}

async function openFullTab(focus: PendingFocus) {
  try {
    const res = await rpc('nav.openTab', focus)
    showToast(res?.message || (res?.ok ? '已在主标签页展开' : '展开失败'))
  } catch {
    showToast('预览模式无法打开宿主标签页')
  }
}

// ── Data loading ──────────────────────────────────────────────────────────

async function loadDashboard(forceRefresh?: boolean, options?: { skipDefaultSelection?: boolean }): Promise<void> {
  try {
    const reqMode = getDashboardMode()
    const reqRunId = reqMode === 'run' ? getActiveRunId() : null
    const dash = await rpc('dashboard.load', {
      mode: reqMode,
      ...getEntityParams(),
      runId: reqRunId || undefined,
      forceRefresh: Boolean(forceRefresh)
    })
    // 导航和项目选择已有数据，总览统计可以在页面内继续加载。
    setState({ dashboard: dash, taskDetailCache: {}, ...(state.mode === 'overview' ? { booted: true, overviewLoading: true } : {}) })
    reconcileSelection(false)
    if (state.booted && state.stepPaneOpen && state.selectedSpecKey && state.selectedNodeId &&
        findNode(dash, state.selectedSpecKey, state.selectedNodeId)) {
      void loadSteps(true)
    }
    // Only pick a default when there is no requested target at all. An invalid
    // explicit target keeps its own key + notice instead of swapping to another spec.
    if (
      !options?.skipDefaultSelection &&
      !state.selectedSpecKey &&
      !state.targetNotice &&
      dash.specs.length > 0
    ) {
      setState({
        selectedKind: 'spec',
        selectedSpecKey: dash.specs[0].specKey,
        selectedNodeId: null
      })
    }
    if (state.mode === 'timeline') {
      await loadTimeline()
    }
    if (state.mode === 'overview') {
      await loadOverview(Boolean(forceRefresh))
    }
    if (state.mode === 'detail' && state.detailSpecKey) {
      await loadRequirementDetail()
    }
    setState({ booted: true })
  } catch (err) {
    const msg = `加载失败：${(err as Error)?.message || String(err)}`
    setState({ bootError: msg })
  }
}

async function loadOverview(forceRefresh?: boolean): Promise<void> {
  const seq = ++overviewReqSeq
  setState({ overviewLoading: true, overviewError: null })
  const timezone = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    } catch {
      return 'UTC'
    }
  })()
  try {
    const payload = await rpc('overview.load', {
      ...getEntityParams(),
      range: state.overviewRange,
      forceRefresh: Boolean(forceRefresh),
      timezone
    })
    if (seq !== overviewReqSeq) return
    setState({ overview: payload, overviewError: null })
  } catch (err) {
    if (seq !== overviewReqSeq) return
    setState({ overviewError: `总览加载失败：${(err as Error)?.message || String(err)}` })
  } finally {
    if (seq === overviewReqSeq) setState({ overviewLoading: false })
  }
}

async function loadRequirementDetail(): Promise<void> {
  const specKey = state.detailSpecKey
  if (!specKey) return
  const seq = ++detailReqSeq
  setState({ detailLoading: true, detailError: null })
  const timezone = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    } catch {
      return 'UTC'
    }
  })()
  try {
    const payload = await rpc('requirement.detail', {
      specKey,
      ...getEntityParams(),
      timezone
    })
    if (seq !== detailReqSeq || state.detailSpecKey !== specKey) return
    setState({ detail: payload, detailError: null })
  } catch (err) {
    if (seq !== detailReqSeq || state.detailSpecKey !== specKey) return
    setState({ detailError: `需求详情加载失败：${(err as Error)?.message || String(err)}` })
  } finally {
    if (seq === detailReqSeq) setState({ detailLoading: false })
  }
}

async function openRequirementDetail(specKey: string | null | undefined): Promise<void> {
  if (!specKey) return
  const scroller = typeof document !== 'undefined' ? document.getElementById('wide-layout') : null
  const scrollTop = scroller?.scrollTop ?? 0
  setState({
    mode: 'detail',
    detailSpecKey: specKey,
    detail: null,
    detailError: null,
    detailLoading: true,
    overviewScrollY: scrollTop
  })
  await loadRequirementDetail()
}

function closeRequirementDetail(): void {
  const scrollTop = state.overviewScrollY
  detailReqSeq++
  setState({
    mode: 'overview',
    detailSpecKey: null,
    detail: null,
    detailError: null,
    detailLoading: false
  })
  if (typeof document !== 'undefined') {
    requestAnimationFrame(() => {
      try {
        const scroller = document.getElementById('wide-layout')
        if (scroller) scroller.scrollTop = scrollTop
      } catch {
        // ignore scroll restore failures
      }
    })
  }
}

async function loadTimeline(): Promise<void> {
  if (state.mode !== 'timeline') return
  const seq = ++timelineReqSeq
  setState({ timelineLoading: true })
  try {
    const payload = await rpc('timeline.load', {
      ...getEntityParams(),
      runId: state.timelineRunId || null,
      range: state.timelineRange
    })
    if (seq !== timelineReqSeq || state.mode !== 'timeline') return
    setState({ timeline: payload })
  } catch {
    if (seq === timelineReqSeq && state.mode === 'timeline') setState({ timeline: null })
  } finally {
    if (seq === timelineReqSeq) setState({ timelineLoading: false })
  }
}

const WATERFALL_PAGE_LIMIT = 100
const SELECTION_POINT_LIMIT = 2000

function selectionQueryKeyForState(s: DashboardState): { granularity: 'events' | 'buckets'; bucketSec: number | null } {
  if (s.timelineZoom >= SELECTION_EVENT_ZOOM) return { granularity: 'events', bucketSec: null }
  const start = s.timeline?.startSec
  const end = s.timeline?.endSec
  const span = typeof start === 'number' && typeof end === 'number' && end > start ? end - start : 3600
  const targetBuckets = Math.max(1, Math.min(240, Math.round((SELECTION_BASE_TRACK_W * s.timelineZoom) / 90)))
  const raw = span / targetBuckets
  const bucketSec =
    SELECTION_BUCKET_STEPS.find((step) => step >= raw) ?? Math.ceil(raw / 2592000) * 2592000
  return { granularity: 'buckets', bucketSec }
}

function selectionKeyString(info: { granularity: 'events' | 'buckets'; bucketSec: number | null }): string {
  return `${info.granularity}:${info.bucketSec ?? ''}`
}

async function loadTimelineSelectionData(
  selection: TimelineSelection,
  snapshot: { snapshotId: string; revision: number }
): Promise<void> {
  const seq = ++selectionReqSeq
  const keyInfo = selectionQueryKeyForState(state)
  const key = selectionKeyString(keyInfo)
  setState({ timelineSelectionLoading: true, timelineSelectionError: null, timelineSelectionKey: key })
  try {
    const res = await rpc('snapshot.query', {
      snapshotId: snapshot.snapshotId,
      revision: snapshot.revision,
      kind: 'selection',
      windowStart: selection.start,
      windowEnd: selection.end,
      granularity: keyInfo.granularity,
      bucketSec: keyInfo.bucketSec ?? undefined,
      limit: SELECTION_POINT_LIMIT
    })
    if (seq !== selectionReqSeq) return
    setState({
      timelineSelectionLoading: false,
      timelineSelectionError: null,
      timelineSelectionData: res.data as SnapshotSelectionData,
      timelineSelectionKey: key
    })
  } catch (err) {
    if (seq !== selectionReqSeq) return
    setState({
      timelineSelectionLoading: false,
      timelineSelectionError: (err as Error)?.message || String(err)
    })
  }
}

async function applyTimelineSelection(startSec: number, endSec: number): Promise<void> {
  const pay = state.timeline
  if (!pay || pay.startSec === null || pay.endSec === null || pay.endSec <= pay.startSec) return
  const lo = Math.max(pay.startSec, Math.min(startSec, endSec))
  const hi = Math.min(pay.endSec, Math.max(startSec, endSec))
  let start = Math.round(lo)
  let end = Math.round(hi)
  if (end <= start) {
    if (start < pay.endSec) end = Math.min(pay.endSec, start + 1)
    start = Math.max(pay.startSec, end - 1)
  }
  if (end <= start) return
  const selection: TimelineSelection = { start, end, nonce: nextNonce() }
  const seq = ++selectionReqSeq
  setState({
    timelineSelectMode: false,
    timelineSelection: selection,
    timelineSelectionData: null,
    timelineSelectionLoading: true,
    timelineSelectionError: null,
    timelineSelectionSnapshot: null,
    timelineSelectionKey: null,
    timelineSelectionFocusRow: null
  })
  try {
    const created = await rpc('snapshot.create', {
      kind: 'selection',
      ...getEntityParams(),
      runId: state.timelineRunId || undefined,
      windowStart: start,
      windowEnd: end,
      range: state.timelineRange
    })
    if (seq !== selectionReqSeq) return
    const snapshot = { snapshotId: created.meta.snapshotId, revision: created.meta.versions.revision }
    setState({ timelineSelectionSnapshot: snapshot })
    await loadTimelineSelectionData(selection, snapshot)
  } catch (err) {
    if (seq !== selectionReqSeq) return
    setState({
      timelineSelectionLoading: false,
      timelineSelectionError: (err as Error)?.message || String(err)
    })
  }
}

async function refreshTimelineSelectionGranularity(): Promise<void> {
  const selection = state.timelineSelection
  if (!selection || state.timelineSelectionLoading) return
  const keyInfo = selectionQueryKeyForState(state)
  const key = selectionKeyString(keyInfo)
  if (state.timelineSelectionKey === key && state.timelineSelectionData) return
  const snapshot = state.timelineSelectionSnapshot
  if (!snapshot) return
  await loadTimelineSelectionData(selection, snapshot)
}

async function locateSelectionPeak(): Promise<void> {
  const peak = state.timelineSelectionData?.peak
  if (!peak) return
  const dispatchId = peak.dispatchId
  const runId = peak.runId || state.timelineRunId || ''
  const rowId = peak.locate.waterfallRowId
  const patch: Partial<DashboardState> = {
    timelineSelectionFocusRow: { dispatchId: dispatchId || '', rowId, nonce: nextNonce() }
  }
  const pay = state.timeline
  if (dispatchId && pay) {
    let foundNodeKey: string | null = null
    let foundTaskKey: string | null = null
    let foundSpecKey: string | null = null
    for (const lane of pay.lanes || []) {
      for (const n of lane.nodes) {
        for (const t of timelineTasksForNode(n, pay)) {
          if ((t.dispatches || []).some((d) => d.id === dispatchId)) {
            foundSpecKey = lane.specKey
            foundNodeKey = `${lane.specKey}::${n.id}`
            foundTaskKey = `${foundNodeKey}::${t.runId}::${t.taskId}`
            break
          }
        }
        if (foundNodeKey) break
      }
      if (foundNodeKey) break
    }
    if (foundNodeKey) {
      patch.timelineExpandedNodes = { ...state.timelineExpandedNodes, [foundNodeKey]: true }
      if (foundTaskKey) patch.timelineExpandedTasks = { ...state.timelineExpandedTasks, [foundTaskKey]: true }
      if (foundSpecKey) {
        const nodeId = foundNodeKey.split('::')[1] || null
        const dashSpec = findSpec(state.dashboard, foundSpecKey)
        const node = dashSpec?.nodes.find((n) => n.id === nodeId)
        if (node) {
          patch.selectedKind = 'node'
          patch.selectedSpecKey = foundSpecKey
          patch.selectedNodeId = node.id
          patch.selectedStepId = null
        }
      }
    }
    const alreadyExpanded = Boolean(state.timelineExpandedDispatches[dispatchId])
    const entry = state.timelineWaterfall[dispatchId]
    if (!alreadyExpanded) {
      patch.timelineExpandedDispatches = { ...state.timelineExpandedDispatches, [dispatchId]: true }
      if (!entry?.data && !entry?.loading) {
        void loadTimelineWaterfall(dispatchId, runId)
      }
    } else if (!entry?.data && !entry?.loading) {
      void loadTimelineWaterfall(dispatchId, runId)
    }
  }
  setState(patch)
}

function submitSelectionAnalysis(): void {
  const sel = state.timelineSelection
  if (!sel) return
  dashboardActions.openAnalysis({
    kind: 'selection',
    ...getEntityParams(),
    runId: state.timelineRunId || undefined,
    windowStart: sel.start,
    windowEnd: sel.end,
    range: state.timelineRange,
    questionType: 'Token',
    label: `时间选区 ${new Date(sel.start * 1000).toISOString().slice(11, 19)}–${new Date(sel.end * 1000).toISOString().slice(11, 19)}Z`
  })
}

function waterfallPreviewHit(dispatchId: string, agentId: string | null): boolean {
  const preview = getPreviewData()
  if (!preview?.waterfall) return false
  const focusKey = agentId ? `${dispatchId}|${agentId}` : dispatchId
  return Boolean(preview.waterfall[focusKey] || preview.waterfall[dispatchId] || preview.waterfall.default)
}

function mergeWaterfallRows(prev: SnapshotWaterfallData, next: SnapshotWaterfallData): SnapshotWaterfallData {
  const seen = new Set(prev.rows.map((r) => r.rowId))
  const rows = prev.rows.slice()
  for (const row of next.rows) {
    if (seen.has(row.rowId)) continue
    seen.add(row.rowId)
    rows.push(row)
  }
  return { ...next, rows }
}

async function loadTimelineWaterfall(dispatchId: string, runId: string): Promise<void> {
  const current = state.timelineWaterfall[dispatchId]
  if (current?.loading || current?.data) return
  setState((s) => ({
    timelineWaterfall: {
      ...s.timelineWaterfall,
      [dispatchId]: {
        loading: true,
        loadingMore: false,
        error: null,
        snapshotId: current?.snapshotId ?? null,
        revision: current?.revision ?? null,
        agentId: null,
        data: current?.data ?? null,
        page: current?.page ?? null
      }
    }
  }))
  try {
    let snapshotId = ''
    let revision = 1
    if (!waterfallPreviewHit(dispatchId, null)) {
      const created = await rpc('snapshot.create', {
        kind: 'dispatch',
        runId,
        dispatchId,
        range: state.timelineRange,
        ...getEntityParams()
      })
      snapshotId = created.meta.snapshotId
      revision = created.meta.versions.revision
    }
    const res = await rpc('snapshot.query', {
      snapshotId,
      revision,
      kind: 'waterfall',
      dispatchId,
      limit: WATERFALL_PAGE_LIMIT
    })
    setState((s) => ({
      timelineWaterfall: {
        ...s.timelineWaterfall,
        [dispatchId]: {
          loading: false,
          loadingMore: false,
          error: null,
          snapshotId: snapshotId || null,
          revision: snapshotId ? revision : null,
          agentId: null,
          data: res.data as SnapshotWaterfallData,
          page: res.page
        }
      }
    }))
  } catch (err) {
    setState((s) => ({
      timelineWaterfall: {
        ...s.timelineWaterfall,
        [dispatchId]: {
          loading: false,
          loadingMore: false,
          error: (err as Error)?.message || String(err),
          snapshotId: null,
          revision: null,
          agentId: null,
          data: null,
          page: null
        }
      }
    }))
  }
}

async function focusTimelineWaterfallAgent(dispatchId: string, agentId: string | null): Promise<void> {
  const entry = state.timelineWaterfall[dispatchId]
  if (!entry?.data || entry.loading) return
  setState((s) => ({
    timelineWaterfall: {
      ...s.timelineWaterfall,
      [dispatchId]: { ...entry, loading: true, error: null }
    }
  }))
  try {
    const res = await rpc('snapshot.query', {
      snapshotId: entry.snapshotId ?? '',
      revision: entry.revision ?? 1,
      kind: 'waterfall',
      dispatchId,
      agentId: agentId ?? undefined,
      limit: WATERFALL_PAGE_LIMIT
    })
    setState((s) => ({
      timelineWaterfall: {
        ...s.timelineWaterfall,
        [dispatchId]: {
          ...entry,
          loading: false,
          error: null,
          agentId,
          data: res.data as SnapshotWaterfallData,
          page: res.page
        }
      }
    }))
  } catch (err) {
    setState((s) => ({
      timelineWaterfall: {
        ...s.timelineWaterfall,
        [dispatchId]: { ...entry, loading: false, error: (err as Error)?.message || String(err) }
      }
    }))
  }
}

async function loadMoreTimelineWaterfall(dispatchId: string): Promise<void> {
  const entry = state.timelineWaterfall[dispatchId]
  if (!entry?.data || !entry.page?.nextCursor || entry.loadingMore) return
  setState((s) => ({
    timelineWaterfall: {
      ...s.timelineWaterfall,
      [dispatchId]: { ...entry, loadingMore: true }
    }
  }))
  try {
    const res = await rpc('snapshot.query', {
      snapshotId: entry.snapshotId ?? '',
      revision: entry.revision ?? 1,
      kind: 'waterfall',
      dispatchId,
      agentId: entry.agentId ?? undefined,
      limit: WATERFALL_PAGE_LIMIT,
      cursor: entry.page.nextCursor
    })
    const nextData = res.data as SnapshotWaterfallData
    setState((s) => {
      const latest = s.timelineWaterfall[dispatchId] ?? entry
      const merged = mergeWaterfallRows(latest.data ?? nextData, nextData)
      return {
        timelineWaterfall: {
          ...s.timelineWaterfall,
          [dispatchId]: { ...latest, loadingMore: false, error: null, data: merged, page: res.page }
        }
      }
    })
  } catch (err) {
    setState((s) => ({
      timelineWaterfall: {
        ...s.timelineWaterfall,
        [dispatchId]: { ...entry, loadingMore: false, error: (err as Error)?.message || String(err) }
      }
    }))
  }
}

let stepsRequest = 0
async function loadSteps(background = false): Promise<void> {
  const sp = findSpec(state.dashboard, state.selectedSpecKey)
  const node = sp ? findNode(state.dashboard, sp.specKey, state.selectedNodeId) : null
  if (!sp || !node) return
  const request = ++stepsRequest
  const current = () => request === stepsRequest && state.selectedSpecKey === sp.specKey && state.selectedNodeId === node.id
  if (!background) setState({ stepLoading: true })
  try {
    const payload = await rpc('spec.steps', {
      specKey: sp.specKey,
      scope: state.stepScope,
      issueNumber: node.issueNumber,
      ...(node.isSpecLevelSlot ? { slotNodeId: node.id } : {}),
      historyRunId: state.stepHistoryRunId,
      ...getEntityParams(),
      mode: getDashboardMode(),
      runId: state.runId
    })
    if (!current()) return
    setState({ stepsPayload: payload })
    if (background) {
      reconcileSelection(true)
      const step = payload.nodes.find(n => n.id === state.selectedStepId)
      if (state.selectedKind === 'step' && step) void selectStep(step.runId, step.id)
    }
  } catch {
    if (!current()) return
    setState({
      stepsPayload: {
        specKey: sp.specKey,
        scope: state.stepScope,
        runIds: [],
        activeRunId: null,
        availableHistoryRuns: [],
        issueNumber: node.issueNumber,
        nodes: [],
        edges: [],
        externalIn: [],
        externalOut: [],
        hasCycle: false,
        emptyReason: '步骤数据加载失败'
      }
    })
  } finally {
    if (request === stepsRequest) setState({ stepLoading: false })
  }
}

// ── Selection & navigation ────────────────────────────────────────────────

async function openRunFromOverview(runId: string | null | undefined): Promise<void> {
  if (!runId) return
  setState({
    mode: 'run',
    runId,
    timelineRunId: null,
    timeline: null,
    overview: null,
    overviewError: null,
    detailSpecKey: null,
    detail: null,
    detailError: null,
    detailLoading: false,
    selectedKind: null,
    selectedSpecKey: null,
    selectedNodeId: null,
    selectedStepId: null,
    stepPaneOpen: false,
    stepScope: 'current',
    stepHistoryRunId: null,
    stepsPayload: null
  })
  await loadDashboard(false)
}

async function openSpecGraph(specKey: string, nodeId?: string | null): Promise<void> {
  if (!specKey) return
  if (specKey.startsWith('run:')) {
    await openRunFromOverview(specKey.slice(4))
    return
  }
  setState({
    mode: 'spec',
    timelineRunId: null,
    timeline: null,
    overviewError: null,
    detailSpecKey: null,
    detail: null,
    detailError: null,
    detailLoading: false,
    filter: 'all',
    onlyAnom: false,
    search: '',
    specFilter: 'all',
    collapsedSpecs: {},
    selectedKind: 'spec',
    selectedSpecKey: specKey,
    selectedNodeId: null,
    selectedStepId: null,
    stepPaneOpen: false,
    targetNotice: null
  })
  await loadDashboard(false, { skipDefaultSelection: true })
  if (!state.dashboard || !findSpec(state.dashboard, specKey)) {
    const msg = state.targetNotice || `目标需求「${specKey}」已失效，已停留在当前项目`
    setState({ targetNotice: msg })
    showToast(msg)
    persistPrefs()
    return
  }
  if (nodeId) {
    const res = resolveTargetSelection(state.dashboard, { specKey, nodeId })
    if (res.selectedKind === 'node' && res.valid && !res.degraded) {
      await selectSubTask(specKey, res.selectedNodeId!)
      setState({
        targetNotice: null,
        focusRequest: { specKey, nodeId: res.selectedNodeId!, nonce: nextNonce() },
        flashNode: { specKey, nodeId: res.selectedNodeId!, nonce: nextNonce() }
      })
    } else {
      setState(selectionPatch(res))
      if (res.notice) showToast(res.notice)
    }
  } else {
    setState({
      selectedKind: 'spec',
      selectedSpecKey: specKey,
      selectedNodeId: null,
      targetNotice: null,
      focusRequest: { specKey, nonce: nextNonce() }
    })
  }
  persistPrefs()
}

async function handleOverviewAttention(item: OverviewAttention): Promise<void> {
  if (item.specKey && item.nodeId) {
    await openSpecGraph(item.specKey, item.nodeId)
    return
  }
  if (item.specKey) {
    await openSpecGraph(item.specKey)
    return
  }
  if (item.runId) {
    await openRunFromOverview(item.runId)
    return
  }
  if (item.url) {
    openExternalUrl(item.url)
    return
  }
  if (item.terminalId || item.workspaceId) {
    await navOpenTarget({
      kind: item.terminalId ? 'terminal' : 'workspace',
      terminalId: item.terminalId || null,
      workspaceId: item.workspaceId || null
    })
    return
  }
  if (item.itemNumber) {
    await navOpenTarget({
      kind: 'item',
      itemNumber: item.itemNumber,
      botName: state.botName || undefined
    })
  }
}

/** 从总览异常直接发起专项分析：范围和问题在点击时固定，不读取搜索/筛选条件。 */
function openOverviewAnomalyAnalysis(item: OverviewAttention): void {
  const ov = state.overview
  const entityKind = ov?.entityKind ?? state.entityKind
  const botName = entityKind === 'bot' ? ov?.botName ?? state.botName : null
  const projectKey = entityKind === 'project' ? ov?.projectKey ?? state.projectKey : null
  const common = {
    entityKind,
    botName,
    projectKey,
    range: ov?.range,
    timezone: ov?.timezone ?? null
  }
  const question = item.analyzeQuestion || `围绕异常「${item.summary}」说明发生了什么、可能原因和下一步检查；区分已验证事实、合理推断与数据不足。`
  let target: AnalysisEntryTarget | null = null
  if (item.specKey) {
    const req = ov?.requirements.find((r) => r.specKey === item.specKey)
    target = {
      ...common,
      kind: 'requirement',
      specKey: item.specKey,
      label: `需求 ${req?.shortLabel || item.specLabel || item.specKey} · 异常：${item.summary}`,
      questionType: '自定义问题',
      question
    }
  } else if (item.runId) {
    target = {
      ...common,
      kind: 'run',
      runId: item.runId,
      label: `Run ${item.runId} · 异常：${item.summary}`,
      questionType: '自定义问题',
      question
    }
  }
  if (target) {
    dashboardActions.openAnalysis(target)
    return
  }
  if (item.url) openExternalUrl(item.url)
}

async function selectSubTask(specKey: string, nodeId: string): Promise<void> {
  setState({
    selectedKind: 'node',
    selectedSpecKey: specKey,
    selectedNodeId: nodeId,
    selectedStepId: null,
    stepPaneOpen: true,
    stepScope: 'current',
    stepHistoryRunId: null,
    targetNotice: null
  })
  await loadSteps()
  persistPrefs()
}

async function selectStep(runId: string, taskId: string): Promise<void> {
  const specKey = state.stepsPayload?.specKey
  const key = `${specKey}::${runId}::${taskId}`
  const alreadyLoading = state.loadingDetailKey === key
  setState({
    selectedKind: 'step',
    selectedStepId: taskId
  })
  persistPrefs()
  if (state.taskDetailCache[key] || alreadyLoading) return
  setState({ loadingDetailKey: key })
  try {
    const detail = await rpc('task.detail', { runId, taskId, specKey, ...getEntityParams() })
    if (detail) {
      setState((s) => ({ taskDetailCache: { ...s.taskDetailCache, [key]: detail } }))
    }
  } catch {
    // leave empty
  } finally {
    setState((s) => (s.loadingDetailKey === key ? { loadingDetailKey: null } : {}))
  }
}

async function jumpToTarget(target: PendingFocus): Promise<void> {
  const desired = focusAppMode(target)
  const runId = target.runId || (target.specKey?.startsWith('run:') ? target.specKey.slice(4) : null)
  if ((desired === 'run' || runId) && (state.mode !== 'run' || (runId && state.runId !== runId))) {
    setState({
      mode: 'run',
      runId: runId || state.runId,
      timelineRunId: null,
      timeline: null
    })
    await loadDashboard(false, { skipDefaultSelection: true })
  } else if (state.mode === 'timeline' && desired && desired !== 'timeline') {
    setState({
      mode: desired === 'run' ? 'run' : 'spec',
      ...(desired === 'run' && runId ? { runId } : {}),
      timelineRunId: null,
      timeline: null
    })
    await loadDashboard(false, { skipDefaultSelection: true })
  }
  setState((s) => ({
    filter: 'all',
    specFilter: 'all',
    onlyAnom: false,
    search: '',
    ...(target.specKey
      ? {
          collapsedSpecs: { ...s.collapsedSpecs, [target.specKey]: false },
          unfoldedSpecs: { ...s.unfoldedSpecs, [target.specKey]: true }
        }
      : {})
  }))
  const res = resolveTargetSelection(state.dashboard, target)
  if (res.selectedKind === 'node' && res.valid && !res.degraded && res.selectedSpecKey && res.selectedNodeId) {
    const specKey = res.selectedSpecKey
    const nodeId = res.selectedNodeId
    await selectSubTask(specKey, nodeId)
    setState({
      targetNotice: null,
      focusRequest: { specKey, nodeId, nonce: nextNonce() },
      flashNode: { specKey, nodeId, nonce: nextNonce() }
    })
  } else {
    setState(selectionPatch(res))
    if (res.selectedKind === 'spec' && res.valid && res.selectedSpecKey) {
      setState({ focusRequest: { specKey: res.selectedSpecKey, nonce: nextNonce() } })
    }
    if (res.notice) showToast(res.notice)
  }
  persistPrefs()
}

async function jumpToNode(specKey: string, nodeId: string): Promise<void> {
  await jumpToTarget({ specKey, nodeId })
}

function handleAlertClick(a: AlertItem): void {
  const target = resolveAlertJumpTarget(a, state.dashboard)
  if (target?.specKey) {
    void jumpToTarget(target)
    return
  }
  if (a.url) {
    openExternalUrl(a.url)
  } else if (a.terminalId || a.workspaceId) {
    rpc('nav.openTarget', {
      kind: a.terminalId ? 'terminal' : 'workspace',
      terminalId: a.terminalId,
      workspaceId: a.workspaceId
    }).catch(() => undefined)
  } else if (a.itemNumber) {
    rpc('nav.openTarget', {
      kind: 'item',
      itemNumber: a.itemNumber,
      botName: state.botName || undefined
    }).catch(() => undefined)
  }
}

// ── sync.patch immutable merge ────────────────────────────────────────────

function applyPatchNodes(dash: DashboardPayload, updates: SyncPatchNodeUpdate[]): DashboardPayload {
  if (!updates.length) return dash
  const map = new Map(updates.map((u) => [`${u.specKey}::${u.nodeId}`, u]))
  let anyChanged = false
  const specs = dash.specs.map((sp) => {
    let specChanged = false
    const nodes = sp.nodes.map((n) => {
      const u = map.get(`${sp.specKey}::${n.id}`)
      if (!u) return n
      specChanged = true
      anyChanged = true
      return {
        ...n,
        status: u.status,
        localState: u.localState,
        agentState: u.agentState,
        workspaceId: u.workspaceId,
        terminalId: u.terminalId,
        flags: u.flags,
        currentStepCount: u.currentStepCount,
        historyStepCount: u.historyStepCount,
        tokens: u.tokens,
        ...(u.time ? { time: u.time } : {}),
        ...(n.isSpecLevelSlot ? {
          title: u.title ?? n.title,
          taskIds: u.taskIds ?? n.taskIds,
          reworkCount: u.reworkCount ?? n.reworkCount,
          pendingCount: u.pendingCount ?? n.pendingCount,
          maxTurns: u.maxTurns ?? n.maxTurns
        } : {})
      }
    })
    return specChanged ? { ...sp, nodes } : sp
  })
  return anyChanged ? { ...dash, specs } : dash
}

function applySyncPatch(patch: SyncPatchEvent): void {
  if (!patch || !state.dashboard) return
  if (patch.reloadRequired) {
    void loadDashboard(false)
    return
  }
  const dash = state.dashboard
  let next: DashboardPayload = {
    ...dash,
    freshness: patch.freshness,
    summary: patch.summary ?? dash.summary,
    alerts: patch.changedAlerts ?? dash.alerts
  }
  if (Array.isArray(patch.changedNodes)) {
    next = applyPatchNodes(next, patch.changedNodes)
  }
  setState({ dashboard: next })
  reconcileSelection(true)
  if (state.stepPaneOpen && patch.changedNodes?.some(u =>
    u.specKey === state.selectedSpecKey && u.nodeId === state.selectedNodeId && u.taskIds !== undefined
  )) void loadSteps(true)
  if (state.mode === 'timeline') {
    void loadTimeline()
  } else if (state.mode === 'overview') {
    void loadOverview(false)
  } else if (state.mode === 'detail' && state.detailSpecKey) {
    void loadRequirementDetail()
  }
}

// ── Boot / dispose ────────────────────────────────────────────────────────

function prefsStatePatch(prefs: UiPrefs): Partial<DashboardState> {
  const patch: Partial<DashboardState> = {}
  if (prefs.theme === 'light' || prefs.theme === 'dark') patch.theme = prefs.theme
  if (typeof prefs.leftCollapsed === 'boolean') patch.leftCollapsed = prefs.leftCollapsed
  if (typeof prefs.rightCollapsed === 'boolean') patch.rightCollapsed = prefs.rightCollapsed
  if (prefs.mode && isAppMode(prefs.mode)) patch.mode = prefs.mode
  if (prefs.runId) patch.runId = prefs.runId
  if (prefs.timelineRunId) patch.timelineRunId = prefs.timelineRunId
  if (prefs.filter) patch.filter = prefs.filter
  if (typeof prefs.search === 'string') patch.search = prefs.search
  if (prefs.specFilter) patch.specFilter = prefs.specFilter
  if (typeof prefs.onlyAnom === 'boolean') patch.onlyAnom = prefs.onlyAnom
  if (prefs.centerView) patch.centerView = prefs.centerView
  if (prefs.timelineRange) patch.timelineRange = prefs.timelineRange
  if (typeof prefs.timelineZoom === 'number' && Number.isFinite(prefs.timelineZoom)) {
    patch.timelineZoom = Math.min(16, Math.max(0.5, prefs.timelineZoom))
  }
  if (typeof prefs.timelineScrollLeft === 'number' && prefs.timelineScrollLeft >= 0) {
    patch.timelineScrollLeft = prefs.timelineScrollLeft
  }
  if (typeof prefs.timelineScrollTop === 'number' && prefs.timelineScrollTop >= 0) {
    patch.timelineScrollTop = prefs.timelineScrollTop
  }
  if (typeof prefs.dagScrollTop === 'number' && prefs.dagScrollTop >= 0) {
    patch.dagScrollTop = prefs.dagScrollTop
  }
  if (prefs.flowViewport) patch.flowViewport = { ...prefs.flowViewport }
  if (prefs.collapsedSpecs) patch.collapsedSpecs = { ...prefs.collapsedSpecs }
  if (prefs.unfoldedSpecs) patch.unfoldedSpecs = { ...prefs.unfoldedSpecs }
  if (typeof prefs.allUnfolded === 'boolean') patch.allUnfolded = prefs.allUnfolded
  if (prefs.timelineExpandedNodes) patch.timelineExpandedNodes = { ...prefs.timelineExpandedNodes }
  if (prefs.timelineExpandedTasks) patch.timelineExpandedTasks = { ...prefs.timelineExpandedTasks }
  if (prefs.timelineCollapsedSpecs) patch.timelineCollapsedSpecs = { ...prefs.timelineCollapsedSpecs }
  if (prefs.timelineExpandedDispatches) patch.timelineExpandedDispatches = { ...prefs.timelineExpandedDispatches }
  if (typeof prefs.stepPaneOpen === 'boolean') patch.stepPaneOpen = prefs.stepPaneOpen
  if (prefs.selectedSpecKey) {
    patch.selectedKind =
      prefs.selectedKind === 'node' ? 'node' : prefs.selectedKind === 'step' ? 'step' : 'spec'
    patch.selectedSpecKey = prefs.selectedSpecKey
    patch.selectedNodeId = prefs.selectedNodeId || null
    patch.selectedStepId = prefs.selectedStepId || null
  }
  return patch
}

async function boot(): Promise<void> {
  if (bootStarted) return
  bootStarted = true

  const previewData = getPreviewData()
  if (previewData) {
    const prefs = previewData.prefs || {}
    const theme: Theme = prefs.theme === 'light' ? 'light' : 'dark'
    if (prefs.theme) applyThemeClass(theme)
    const dashboard = previewData.dashboard || null
    const previewMode: AppMode = previewData.openDetail && previewData.detail
      ? 'detail'
      : previewData.sequenceOpen
        ? 'sequence'
        : previewData.timeline
          ? 'timeline'
          : previewData.steps
            ? 'spec'
            : previewData.overview
              ? 'overview'
              : previewData.detail
                ? 'detail'
                : prefs.mode && isAppMode(prefs.mode)
                  ? prefs.mode
                  : 'spec'
    const patch: Partial<DashboardState> = {
      ...prefsStatePatch(prefs),
      theme: prefs.theme === 'light' ? 'light' : prefs.theme === 'dark' ? 'dark' : 'dark',
      leftCollapsed: typeof prefs.leftCollapsed === 'boolean' ? prefs.leftCollapsed : false,
      rightCollapsed: typeof prefs.rightCollapsed === 'boolean' ? prefs.rightCollapsed : false,
      centerView: previewData.centerView === 'flow' ? 'flow' : prefs.centerView || 'swimlane',
      projects: previewData.projects || null,
      dashboard,
      mode: previewMode,
      overview: previewData.overview || null,
      overviewRange: previewData.overview?.range || '7d',
      detail: previewData.detail || null,
      detailSpecKey: previewData.detail?.specKey || null,
      entityKind: dashboard?.entityKind || previewData.detail?.entityKind || 'bot',
      botName: dashboard?.botName || null,
      projectKey: dashboard?.projectKey || null,
      analysisOpen: previewData.analysisOpen === true,
      analysisTarget: previewData.analysisTarget || null
    }
    if (previewData.steps) {
      patch.stepsPayload = previewData.steps
      patch.stepPaneOpen = true
      patch.selectedKind = 'node'
      patch.selectedSpecKey = previewData.focusSpecKey || previewData.steps.specKey
      patch.selectedNodeId =
        previewData.focusNodeId ||
        (previewData.steps.issueNumber ? `gh-${previewData.steps.issueNumber}` : null)
      patch.targetNotice = null
    } else {
      const previewFocus: PendingFocus | null =
        previewData.focusSpecKey || previewData.focusNodeId
          ? { specKey: previewData.focusSpecKey, nodeId: previewData.focusNodeId }
          : null
      const entry = resolveEntryTarget({
        dashboard,
        pendingFocus: previewFocus,
        prefs: prefs.selectedSpecKey
          ? {
              selectedKind: prefs.selectedKind,
              selectedSpecKey: prefs.selectedSpecKey,
              selectedNodeId: prefs.selectedNodeId ?? null
            }
          : null
      })
      if (entry.source !== 'none') {
        Object.assign(patch, selectionPatch(entry.selection))
        if (entry.selection.valid && !entry.selection.degraded && entry.selection.selectedKind === 'node' && entry.selection.selectedSpecKey && entry.selection.selectedNodeId) {
          patch.stepPaneOpen = true
          patch.focusRequest = {
            specKey: entry.selection.selectedSpecKey,
            nodeId: entry.selection.selectedNodeId,
            nonce: nextNonce()
          }
          patch.flashNode = {
            specKey: entry.selection.selectedSpecKey,
            nodeId: entry.selection.selectedNodeId,
            nonce: nextNonce()
          }
        }
      } else if (dashboard?.specs?.[0]) {
        patch.selectedKind = 'spec'
        patch.selectedSpecKey = dashboard.specs[0].specKey
        patch.selectedNodeId = null
        patch.targetNotice = null
      }
    }
    if (previewData.timeline) {
      patch.timeline = previewData.timeline
      if (!previewData.sequenceOpen) patch.mode = 'timeline'
      patch.timelineRange = previewData.timeline.range || prefs.timelineRange || 'all'
    }
    if (previewData.timelineSelectionWindow) {
      const win = previewData.timelineSelectionWindow
      const rawSel = previewData.selection
      const selEnvelope: SnapshotQueryResponse<SnapshotSelectionData> | null = rawSel
        ? 'data' in rawSel
          ? (rawSel as SnapshotQueryResponse<SnapshotSelectionData>)
          : ((rawSel as Record<string, SnapshotQueryResponse<SnapshotSelectionData>>).events ||
            (rawSel as Record<string, SnapshotQueryResponse<SnapshotSelectionData>>).buckets ||
            Object.values(rawSel as Record<string, SnapshotQueryResponse<SnapshotSelectionData>>)[0] ||
            null)
        : null
      patch.timelineSelection = { start: win.start, end: win.end, nonce: nextNonce() }
      patch.timelineSelectionData = selEnvelope?.data ?? null
      patch.timelineSelectionSnapshot = selEnvelope?.meta
        ? { snapshotId: selEnvelope.meta.snapshotId, revision: selEnvelope.meta.versions.revision }
        : null
      patch.timelineSelectionKey = selEnvelope ? 'events:' : null
    }
    setState({ ...patch, booted: true })
    return
  }

  // 1. UI preferences from orca.storage (memory-only offline preview already returned)
  const prefs = await loadPrefs()
  const theme: Theme = prefs.theme === 'light' ? 'light' : 'dark'
  applyThemeClass(theme)
  setState({
    ...prefsStatePatch(prefs),
    theme,
    leftCollapsed: Boolean(prefs.leftCollapsed),
    rightCollapsed: Boolean(prefs.rightCollapsed)
  })

  // 2. Editor surface detection
  const orca = getOrca()
  const isEditorSurface = Boolean(orca?.document)
  setState({ isEditorSurface })

  // 3. Document handshake (custom editor)
  if (orca?.document?.get) {
    orca.document.get().catch(() => undefined)
  }

  // 4. Subscribe sync.patch (disposed on unmount)
  const sub = subscribeSyncPatch(applySyncPatch)
  if (sub) disposables.push(sub)

  // 5. panel.hello → pendingFocus
  let pendingFocus: PendingFocus | null = null
  try {
    const hello = await rpc('panel.hello', { surface: isEditorSurface ? 'editor' : 'panel' })
    pendingFocus = hello?.pendingFocus || null
  } catch {
    // continue loading
  }

  // 6. projects.list — Bot first, Project optional; restore last selection
  try {
    const projects = await rpc('projects.list')
    const botList = projects?.bots || []
    const projectList = projects?.projects || []
    const focusIsProject =
      pendingFocus?.entityKind === 'project' || (Boolean(pendingFocus?.projectKey) && !pendingFocus?.botName)
    let entityKind: EntityKind = focusIsProject ? 'project' : 'bot'
    let botName: string | null = pendingFocus?.botName || null
    let projectKey: string | null = pendingFocus?.projectKey || null
    if (!botName && !projectKey) {
      if (prefs.entityKind === 'project' && prefs.projectKey && projectList.some((p) => p.projectKey === prefs.projectKey)) {
        entityKind = 'project'
        projectKey = prefs.projectKey
      } else if (prefs.botName && botList.some((b) => b.name === prefs.botName)) {
        entityKind = 'bot'
        botName = prefs.botName
      } else if (projects?.defaultBotName && botList.some((b) => b.name === projects.defaultBotName)) {
        entityKind = 'bot'
        botName = projects.defaultBotName
      } else if (projectList.length > 0) {
        entityKind = 'project'
        projectKey = projectList[0].projectKey || null
      } else {
        botName = projects?.defaultBotName || null
      }
    }
    if (entityKind === 'project') {
      if (!projectKey && projects?.defaultProjectKey) projectKey = projects.defaultProjectKey
      botName = null
    } else {
      if (!botName && projects?.defaultBotName) botName = projects.defaultBotName
      projectKey = null
    }
    setState({
      projects,
      entityKind,
      botName,
      projectKey,
      ...(pendingFocus?.appMode === 'collaboration'
        ? {
            collaborationEntry: {
              scope: '',
              range: pendingFocus.collaborationRange ?? '7d',
              id: pendingFocus.collaborationId
            }
          }
        : {})
    })
    if (pendingFocus && hasExplicitTarget(pendingFocus)) {
      const desired = focusAppMode(pendingFocus)
      const runId = pendingFocus.runId || (pendingFocus.specKey?.startsWith('run:') ? pendingFocus.specKey.slice(4) : null)
      const requestedNodeId =
        pendingFocus.nodeId ??
        (typeof pendingFocus.issueNumber === 'number' ? `gh-${pendingFocus.issueNumber}` : null)
      setState({
        mode: desired ?? (runId ? 'run' : state.mode),
        ...(runId ? { runId } : {}),
        timelineRunId: null,
        timeline: null,
        filter: 'all',
        search: '',
        specFilter: 'all',
        onlyAnom: false,
        collapsedSpecs: {},
        dagScrollTop: 0,
        timelineScrollLeft: 0,
        timelineScrollTop: 0,
        flowViewport: null,
        targetNotice: null,
        selectedStepId: null,
        stepPaneOpen: false,
        ...(pendingFocus.specKey
          ? {
              selectedKind: requestedNodeId || pendingFocus.taskId ? 'node' : 'spec',
              selectedSpecKey: pendingFocus.specKey,
              selectedNodeId: requestedNodeId
            }
          : { selectedKind: null, selectedSpecKey: null, selectedNodeId: null })
      })
    } else if (pendingFocus) {
      const desired = focusAppMode(pendingFocus)
      if (desired || pendingFocus.runId) {
        setState({
          ...(desired ? { mode: desired } : {}),
          ...(pendingFocus.runId ? { runId: pendingFocus.runId } : {})
        })
      }
    }
  } catch {
    // continue with default
  }

  // 7. dashboard.load
  const explicitTarget = Boolean(pendingFocus && hasExplicitTarget(pendingFocus))
  await loadDashboard(false, { skipDefaultSelection: explicitTarget })
  if (explicitTarget && pendingFocus) {
    const entry = resolveEntryTarget({ dashboard: state.dashboard, pendingFocus, prefs: null })
    setState(selectionPatch(entry.selection))
    if (
      entry.selection.valid &&
      !entry.selection.degraded &&
      entry.selection.selectedKind === 'node' &&
      entry.selection.selectedSpecKey &&
      entry.selection.selectedNodeId
    ) {
      const specKey = entry.selection.selectedSpecKey
      const nodeId = entry.selection.selectedNodeId
      setState((s) => ({
        targetNotice: null,
        stepPaneOpen: true,
        stepScope: 'current',
        stepHistoryRunId: null,
        collapsedSpecs: { ...s.collapsedSpecs, [specKey]: false },
        unfoldedSpecs: { ...s.unfoldedSpecs, [specKey]: true },
        focusRequest: { specKey, nodeId, nonce: nextNonce() },
        flashNode: { specKey, nodeId, nonce: nextNonce() }
      }))
      await loadSteps()
    } else if (entry.selection.selectedSpecKey) {
      if (entry.selection.valid) {
        setState({ focusRequest: { specKey: entry.selection.selectedSpecKey, nonce: nextNonce() } })
      }
      if (entry.selection.notice) showToast(entry.selection.notice)
    }
    persistPrefs()
  } else if (state.selectedSpecKey && state.selectedNodeId && (state.stepPaneOpen || state.selectedKind === 'step')) {
    await loadSteps()
    reconcileSelection(false)
    if (state.targetNotice) showToast(state.targetNotice)
  } else if (state.targetNotice) {
    showToast(state.targetNotice)
  }

  // pagehide → panel.bye
  pagehideListener = () => {
    if (orca?.plugin) orca.plugin.request('panel.bye', {}).catch(() => undefined)
  }
  window.addEventListener('pagehide', pagehideListener)

  // Keep the "now" line and ongoing durations fresh while the timeline view is open.
  timelineRefreshTimer = setInterval(() => {
    if (state.mode === 'timeline' && !document.hidden && !state.timelineLoading) {
      void loadTimeline()
    }
  }, 60000)
}

function dispose(): void {
  for (const d of disposables) {
    try {
      d.dispose()
    } catch {
      // ignore
    }
  }
  disposables.length = 0
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  if (toastTimer) {
    clearTimeout(toastTimer)
    toastTimer = null
  }
  if (timelineRefreshTimer) {
    clearInterval(timelineRefreshTimer)
    timelineRefreshTimer = null
  }
  if (pagehideListener) {
    window.removeEventListener('pagehide', pagehideListener)
    pagehideListener = null
  }
  bootStarted = false
}

// ── Actions ───────────────────────────────────────────────────────────────

export const dashboardActions = {
  boot,
  dispose,
  loadDashboard,
  loadTimeline,
  loadSteps,
  selectSubTask,
  selectStep,
  jumpToNode,
  handleAlertClick,
  navOpenTarget,
  openExternalUrl,
  openFullTab,
  showToast,

  openCollaboration(id?: string) {
    if (state.mode === 'timeline' && state.returnToCollaboration && !state.timelineSelection) {
      setState({ mode: 'collaboration', returnToCollaboration: false })
      persistPrefs()
      return
    }
    const inTimeline = state.mode === 'timeline'
    const run =
      inTimeline || state.mode === 'sequence' ? state.timelineRunId : state.mode === 'run' ? getActiveRunId() : null
    const spec =
      state.mode === 'detail'
        ? state.detailSpecKey
        : state.mode === 'spec' || state.mode === 'sequence'
          ? state.selectedSpecKey
          : null
    const selection = inTimeline ? state.timelineSelection : null
    setState({
      mode: 'collaboration',
      timelineRunId: run,
      collaborationEntry: {
        scope: run ? 'run:' + run : spec ? 'spec:' + spec : '',
        range: inTimeline ? state.timelineRange : state.overviewRange,
        id,
        start: selection?.start,
        end: selection?.end
      }
    })
    persistPrefs()
  },

  setMode(mode: AppMode) {
    if (state.mode === mode) return
    // View switches keep the valid target, filters, zoom and scroll; only the
    // active view's transient focus is cleared.
    const patch: Partial<DashboardState> = { mode, timelineSelectMode: false, returnToCollaboration: false }
    if (mode === 'sequence' && state.mode !== 'timeline') {
      patch.timelineRunId = state.mode === 'run' ? state.runId || state.dashboard?.selectedRunId || null : null
    }
    if (mode === 'timeline') {
      patch.timeline = null
    }
    if (mode !== 'timeline') patch.timelineFocus = null
    if (mode === 'overview') {
      patch.overview = null
      patch.overviewError = null
    }
    if (mode !== 'detail') {
      patch.detailSpecKey = null
      patch.detail = null
      patch.detailError = null
      patch.detailLoading = false
    }
    setState(patch)
    persistPrefs()
    void loadDashboard(false)
  },

  setEntity(entityKind: EntityKind, key: string) {
    const patch: Partial<DashboardState> = {
      entityKind,
      collaborationEntry: undefined,
      returnToCollaboration: false,
      botName: entityKind === 'bot' ? key : null,
      projectKey: entityKind === 'project' ? key : null,
      selectedSpecKey: null,
      selectedNodeId: null,
      selectedStepId: null,
      stepPaneOpen: false,
      stepScope: 'current',
      stepHistoryRunId: null,
      stepsPayload: null,
      targetNotice: null,
      dagScrollTop: 0,
      timelineScrollLeft: 0,
      timelineScrollTop: 0,
      flowViewport: null,
      overviewSection: 'requirements',
      overview: null,
      overviewError: null,
      detailSpecKey: null,
      detail: null,
      detailError: null,
      detailLoading: false
    }
    if (state.mode === 'detail') patch.mode = 'overview'
    if (state.mode === 'timeline' || state.mode === 'sequence') {
      patch.timelineRunId = null
      patch.timeline = null
    }
    patch.timelineSelectMode = false
    patch.timelineSelection = null
    patch.timelineSelectionData = null
    patch.timelineSelectionLoading = false
    patch.timelineSelectionError = null
    patch.timelineSelectionSnapshot = null
    patch.timelineSelectionKey = null
    patch.timelineSelectionFocusRow = null
    setState(patch)
    persistPrefs()
    void loadDashboard(false)
  },

  setBotName(botName: string) {
    dashboardActions.setEntity('bot', botName)
  },

  setNarrowBotName(botName: string) {
    dashboardActions.setEntity('bot', botName)
  },

  setNarrowEntity(entityKind: EntityKind, key: string) {
    if (state.mode !== 'spec') setState({ mode: 'spec' })
    dashboardActions.setEntity(entityKind, key)
  },

  setSequenceScope(specKey: string | null, runId: string | null) {
    setState({
      timelineRunId: runId,
      selectedKind: specKey ? 'spec' : null,
      selectedSpecKey: specKey,
      selectedNodeId: null,
      selectedStepId: null,
      stepPaneOpen: false,
      targetNotice: null
    })
    persistPrefs()
  },

  setRunSelect(value: string) {
    if (state.mode === 'timeline') {
      setState({
        timelineRunId: value || null,
        timeline: null,
        stepPaneOpen: false
      })
      persistPrefs()
      void loadDashboard(false)
      return
    }
    setState({ runId: value, stepPaneOpen: false })
    persistPrefs()
    void loadDashboard(false)
  },

  setFilter(filter: FilterId) {
    setState({ filter })
    persistPrefs()
  },

  setSearch(search: string) {
    setState({ search })
    persistPrefs()
  },

  setSpecFilter(specFilter: string) {
    setState({ specFilter })
    persistPrefs()
  },

  setCenterView(centerView: CenterView) {
    setState({ centerView })
    persistPrefs()
  },

  toggleOnlyAnom() {
    setState({ onlyAnom: !state.onlyAnom })
    persistPrefs()
  },

  toggleAllUnfolded() {
    const next = !state.allUnfolded
    setState(next ? { allUnfolded: true } : { allUnfolded: false, unfoldedSpecs: {} })
    persistPrefs()
  },

  toggleSpecCollapsed(specKey: string) {
    setState((s) => ({
      collapsedSpecs: { ...s.collapsedSpecs, [specKey]: !s.collapsedSpecs[specKey] }
    }))
    persistPrefs()
  },

  unfoldSpec(specKey: string) {
    setState((s) => ({ unfoldedSpecs: { ...s.unfoldedSpecs, [specKey]: true } }))
    persistPrefs()
  },

  selectSpec(specKey: string) {
    setState({
      selectedKind: 'spec',
      selectedSpecKey: specKey,
      selectedNodeId: null,
      selectedStepId: null,
      targetNotice: null
    })
    persistPrefs()
  },

  toggleStepsPane() {
    if (state.stepPaneOpen) {
      setState({ stepPaneOpen: false })
      persistPrefs()
      return
    }
    if (state.selectedSpecKey && state.selectedNodeId) {
      setState({ stepPaneOpen: true })
      void loadSteps()
      persistPrefs()
      return
    }
    const sp = findSpec(state.dashboard, state.selectedSpecKey) || state.dashboard?.specs?.[0] || null
    const first =
      sp?.nodes?.find((n) => n.currentStepCount > 0 || n.historyStepCount > 0) || sp?.nodes?.[0] || null
    if (sp && first) {
      void selectSubTask(sp.specKey, first.id)
    }
  },

  closeStepPane() {
    setState({ stepPaneOpen: false })
    persistPrefs()
  },

  setStepScope(scope: StepScope) {
    setState({ stepScope: scope })
    void loadSteps()
  },

  setStepHistoryRunId(runId: string) {
    setState({ stepHistoryRunId: runId })
    void loadSteps()
  },

  setPreviewTab(tab: PreviewTab) {
    setState({ previewTab: tab })
  },

  toggleTheme() {
    const theme: Theme = state.theme === 'dark' ? 'light' : 'dark'
    applyThemeClass(theme)
    setState({ theme })
    persistPrefs()
  },

  toggleLeftCollapsed() {
    setState({ leftCollapsed: !state.leftCollapsed })
    persistPrefs()
  },

  toggleRightCollapsed() {
    setState({ rightCollapsed: !state.rightCollapsed })
    persistPrefs()
  },

  setLeftCollapsed(leftCollapsed: boolean) {
    setState({ leftCollapsed })
    persistPrefs()
  },

  setRightCollapsed(rightCollapsed: boolean) {
    setState({ rightCollapsed })
    persistPrefs()
  },

  async refresh() {
    if (state.refreshing) return
    setState({ refreshing: true })
    try {
      await rpc('sync.refresh', {
        scope: 'all',
        ...getEntityParams(),
        mode: getDashboardMode(),
        runId: getActiveRunId() || undefined
      })
      await loadDashboard(false)
      reconcileSelection(true)
      showToast(state.targetNotice || '已完成本地与 GitHub 全量同步')
    } catch {
      showToast('刷新失败')
    } finally {
      setState({ refreshing: false })
    }
  },

  async openSettings() {
    setState({ settingsOpen: true })
    try {
      const s = await rpc('settings.get')
      setState({ settings: s })
    } catch {
      showToast('无法读取设置')
    }
  },

  closeSettings() {
    setState({ settingsOpen: false })
  },

  openAnalysis(target?: AnalysisEntryTarget | null, focusId?: string | null) {
    if (target && target.kind === 'requirement' && state.dashboard) {
      const sp = target.specKey ? findSpec(state.dashboard, target.specKey) : null
      if (!sp) {
        const msg = target.specKey
          ? `目标需求「${target.specKey}」已失效，未发起分析`
          : '未指定明确需求目标，未发起分析'
        setState({ targetNotice: msg })
        showToast(msg)
        return
      }
    }
    setState({ analysisOpen: true, analysisTarget: target || null, analysisFocusId: focusId || null })
  },

  openSelectedAnalysis() {
    const dash = state.dashboard
    if (state.selectedKind === 'step' && state.selectedStepId && state.stepsPayload) {
      const st = state.stepsPayload.nodes.find((n) => n.id === state.selectedStepId)
      if (st) {
        dashboardActions.openAnalysis({
          kind: 'task',
          specKey: state.stepsPayload.specKey,
          runId: st.runId,
          taskId: st.id,
          ...getEntityParams(),
          label: st.title
        })
        return
      }
      const msg = '目标执行任务已失效，未发起分析'
      showToast(msg)
      return
    }
    const scope = resolveSelectionAnalysisScope(dash, state)
    if (scope && scope.specKey) {
      const sp = findSpec(dash, scope.specKey)
      dashboardActions.openAnalysis({
        ...scope,
        ...getEntityParams(),
        label: sp?.shortLabel || sp?.title || scope.specKey
      })
      return
    }
    if (state.selectedSpecKey && !findSpec(dash, state.selectedSpecKey)) {
      const msg = state.targetNotice || '目标需求已失效，未发起分析'
      showToast(msg)
      return
    }
    if (state.selectedKind === 'node') {
      const msg = state.targetNotice || '目标子任务已失效，未发起分析'
      showToast(msg)
      return
    }
    if (state.targetNotice && !state.selectedSpecKey) {
      showToast(state.targetNotice)
      return
    }
    dashboardActions.openAnalysis(null)
  },

  closeAnalysis() {
    setState({ analysisOpen: false, analysisFocusId: null })
  },

  async saveSettings(input: SettingsUpdateInput) {
    try {
      const s = await rpc('settings.update', input)
      setState({ settings: s, settingsOpen: false })
      showToast('设置已保存，正在重算…')
      void loadDashboard(true)
    } catch {
      showToast('保存设置失败')
    }
  },

  // Overview
  async setOverviewRange(range: TimelineRange) {
    if (state.overviewRange === range) return
    setState({ overviewRange: range, overview: null, overviewError: null })
    await loadOverview(false)
  },

  setOverviewSection(overviewSection: OverviewSection) {
    setState({ overviewSection })
  },

  setOverviewFilter(filter: OverviewFilter) {
    setState({ overviewFilter: filter })
  },

  setOverviewSearch(search: string) {
    setState({ overviewSearch: search })
  },

  setOverviewRankMetric(metric: OverviewRankMetric) {
    setState({ overviewRankMetric: metric })
  },

  setOverviewPeerMetric(metric: PeerBenchmarkMetric) {
    setState({ overviewPeerMetric: metric })
  },

  toggleOverviewPeerSample(key: string) {
    setState({ overviewPeerSampleKey: state.overviewPeerSampleKey === key ? null : key })
  },

  openSpecGraph,
  openRunFromOverview,
  handleOverviewAttention,
  openOverviewAnomalyAnalysis,
  openRequirementDetail,
  closeRequirementDetail,
  loadRequirementDetail,

  openOverviewHint(hint: OverviewHint) {
    if (hint.specKey) void openSpecGraph(hint.specKey, hint.nodeId || null)
  },

  // Timeline
  async setTimelineRange(range: TimelineRange) {
    if (state.timelineRange === range) return
    selectionReqSeq += 1
    setState({
      timelineRange: range,
      timeline: null,
      timelineExpandedDispatches: {},
      timelineWaterfall: {},
      timelineSelectMode: false,
      timelineSelection: null,
      timelineSelectionData: null,
      timelineSelectionLoading: false,
      timelineSelectionError: null,
      timelineSelectionSnapshot: null,
      timelineSelectionKey: null,
      timelineSelectionFocusRow: null
    })
    persistPrefs()
    await loadTimeline()
  },

  setTimelineZoom(z: number) {
    setState({ timelineZoom: Math.min(16, Math.max(0.5, z)) })
    schedulePersistPrefs()
  },

  setTimelineScroll(left: number, top: number) {
    setState({
      timelineScrollLeft: Math.max(0, left),
      timelineScrollTop: Math.max(0, top)
    })
    schedulePersistPrefs()
  },

  setDagScrollTop(top: number) {
    setState({ dagScrollTop: Math.max(0, top) })
    schedulePersistPrefs()
  },

  setFlowViewport(viewport: { x: number; y: number; zoom: number }) {
    setState({ flowViewport: { ...viewport } })
    schedulePersistPrefs()
  },

  setTimelineSelectMode(on: boolean) {
    setState({ timelineSelectMode: on })
  },

  applyTimelineSelection(start: number, end: number) {
    return applyTimelineSelection(start, end)
  },

  refreshTimelineSelectionGranularity() {
    return refreshTimelineSelectionGranularity()
  },

  clearTimelineSelection() {
    selectionReqSeq += 1
    setState({
      timelineSelectMode: false,
      timelineSelection: null,
      timelineSelectionData: null,
      timelineSelectionLoading: false,
      timelineSelectionError: null,
      timelineSelectionSnapshot: null,
      timelineSelectionKey: null,
      timelineSelectionFocusRow: null
    })
  },

  locateSelectionPeak() {
    return locateSelectionPeak()
  },

  submitSelectionAnalysis,

  clearTimelineFocus() {
    setState({ timelineFocus: null })
  },

  async focusTimelineWindow(focus: {
    start: number | null
    end: number | null
    participantIds?: string[]
    dispatchIds?: string[]
    sessionIds?: string[]
    runIds?: string[]
  }) {
    const alreadyTimeline = state.mode === 'timeline'
    const next: TimelineFocus = {
      start: focus.start,
      end: focus.end,
      participantIds: focus.participantIds ?? [],
      dispatchIds: focus.dispatchIds ?? [],
      sessionIds: focus.sessionIds ?? [],
      runIds: focus.runIds ?? [],
      nonce: nextNonce()
    }
    const patch: Partial<DashboardState> = {
      mode: 'timeline',
      returnToCollaboration: state.mode === 'collaboration' || state.returnToCollaboration,
      timelineFocus: next
    }
    if (!alreadyTimeline) {
      patch.timelineRunId =
        state.mode === 'collaboration' && next.runIds.length === 1
          ? next.runIds[0]
          : state.mode === 'sequence'
            ? state.timelineRunId
            : null
      patch.timeline = null
    }
    setState(patch)
    persistPrefs()
    if (!alreadyTimeline || !state.timeline) {
      await loadDashboard(false)
    }
  },

  toggleTimelineSpecCollapsed(specKey: string) {
    setState((s) => ({
      timelineCollapsedSpecs: {
        ...s.timelineCollapsedSpecs,
        [specKey]: !s.timelineCollapsedSpecs[specKey]
      }
    }))
    persistPrefs()
  },

  toggleTimelineNode(key: string) {
    setState((s) => ({
      timelineExpandedNodes: {
        ...s.timelineExpandedNodes,
        [key]: !s.timelineExpandedNodes[key]
      }
    }))
    persistPrefs()
  },

  toggleTimelineTask(key: string) {
    setState((s) => ({
      timelineExpandedTasks: {
        ...s.timelineExpandedTasks,
        [key]: !s.timelineExpandedTasks[key]
      }
    }))
    persistPrefs()
  },

  toggleTimelineDispatch(dispatchId: string, runId: string) {
    const nextExpanded = !state.timelineExpandedDispatches[dispatchId]
    setState((s) => ({
      timelineExpandedDispatches: {
        ...s.timelineExpandedDispatches,
        [dispatchId]: nextExpanded
      }
    }))
    persistPrefs()
    if (nextExpanded) void loadTimelineWaterfall(dispatchId, runId)
  },

  focusTimelineWaterfallAgent,
  loadMoreTimelineWaterfall,

  selectTimelineNode(specKey: string, nodeId: string) {
    setState({
      selectedKind: 'node',
      selectedSpecKey: specKey,
      selectedNodeId: nodeId,
      selectedStepId: null,
      targetNotice: null
    })
    persistPrefs()
  },

  selectTimelineSpec(specKey: string) {
    setState({
      selectedKind: 'spec',
      selectedSpecKey: specKey,
      selectedNodeId: null,
      selectedStepId: null,
      targetNotice: null
    })
    persistPrefs()
  },

  /** Select the spec via right-rail roadmap click (toggles spec filter). */
  focusRoadmapSpec(specKey: string) {
    setState({
      specFilter: state.specFilter === specKey ? 'all' : specKey,
      selectedKind: 'spec',
      selectedSpecKey: specKey,
      selectedNodeId: null,
      selectedStepId: null,
      targetNotice: null
    })
    persistPrefs()
  }
}
