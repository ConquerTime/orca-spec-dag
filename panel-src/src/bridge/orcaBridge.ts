// Orca isolated HTML frame bridge: typed RPC, preview fallback, storage prefs,
// sync.patch subscription and external link handling.

import { readPanelResponse } from '../../../plugin/src/panelResponse'
import type { JsonValue, PluginRequestInput, PluginRequestOutput } from 'orca'
import type {
  AnalysisChatCapabilities,
  AnalysisChatInput,
  AnalysisChatRecord,
  AnalysisHistorySynthesizeResult,
  AnalysisPrepareResult,
  AnalysisReplyReadResult,
  ComparisonPayload,
  DashboardPayload,
  OverviewPayload,
  PendingFocus,
  PluginSettings,
  RequirementDetailPayload,
  ProjectsListResponse,
  SnapshotCreateResponse,
  SnapshotQueryResponse,
  SnapshotScopeRequest,
  SnapshotSelectionData,
  SnapshotSequenceData,
  SnapshotSummaryData,
  SnapshotTasksData,
  SnapshotTurnsData,
  SnapshotWaterfallData,
  SpecStepsPayload,
  TaskDetailPayload,
  TimelinePayload,
  TimelineRange,
  ViewMode
} from '../../../plugin/src/protocol'

export const PREFS_KEY = 'uiPrefs.v1'

export type UiPrefs = {
  theme?: 'dark' | 'light'
  leftCollapsed?: boolean
  rightCollapsed?: boolean
  entityKind?: 'bot' | 'project'
  botName?: string
  projectKey?: string
  mode?: 'overview' | 'spec' | 'run' | 'timeline' | 'sequence' | 'collaboration'
  runId?: string
  timelineRunId?: string
  selectedKind?: 'spec' | 'node' | 'step'
  selectedSpecKey?: string
  selectedNodeId?: string
  selectedStepId?: string
  filter?: 'all' | 'in_progress' | 'ready' | 'bad' | 'completed' | 'pending'
  search?: string
  specFilter?: string
  onlyAnom?: boolean
  centerView?: 'swimlane' | 'flow'
  timelineRange?: '1h' | '7d' | '30d' | 'all'
  timelineZoom?: number
  timelineScrollLeft?: number
  timelineScrollTop?: number
  dagScrollTop?: number
  flowViewport?: { x: number; y: number; zoom: number }
  collapsedSpecs?: Record<string, boolean>
  unfoldedSpecs?: Record<string, boolean>
  allUnfolded?: boolean
  timelineExpandedNodes?: Record<string, boolean>
  timelineExpandedTasks?: Record<string, boolean>
  timelineCollapsedSpecs?: Record<string, boolean>
  timelineExpandedDispatches?: Record<string, boolean>
  stepPaneOpen?: boolean
}

export type PreviewData = {
  projects?: ProjectsListResponse | null
  dashboard?: DashboardPayload | null
  overview?: OverviewPayload | null
  /** Offline-preview material for the standalone requirement detail page. */
  detail?: RequirementDetailPayload | null
  /** Offline-preview helper to open the standalone requirement detail page directly. */
  openDetail?: boolean
  steps?: SpecStepsPayload | null
  taskDetails?: Record<string, TaskDetailPayload>
  settings?: Partial<PluginSettings>
  prefs?: UiPrefs
  timeline?: TimelinePayload | null
  focusSpecKey?: string
  focusNodeId?: string
  /** Optional offline-preview helper so screenshots can open the flow graph directly. */
  centerView?: 'swimlane' | 'flow'
  /** Optional offline-preview helper so screenshots can open the safe native-Chat dialog directly. */
  analysisOpen?: boolean
  analysisTarget?: (SnapshotScopeRequest & { label?: string | null; questionType?: string | null }) | null
  /** Offline preview material for the safe native-Chat dialog. */
  analysisCapabilities?: AnalysisChatCapabilities | null
  analysisRecords?: AnalysisChatRecord[]
  analysisPrepare?: AnalysisPrepareResult | null
  /** Offline-preview material for the optimization comparison section. */
  comparison?: ComparisonPayload | null
  /** Offline preview material for on-demand verified reply reading, keyed by analysisId. */
  analysisReplyReads?: Record<string, AnalysisReplyReadResult>
  /** Offline preview material for the cross-requirement synthesis and drafts. */
  analysisHistorySynthesis?: AnalysisHistorySynthesizeResult | null
  analysisFormDefaults?: {
    agent?: string
    model?: string
    workspaceId?: string
    prompt?: string
    summary?: string
    scopeLabel?: string
    questionType?: string
  }
  /** Offline preview material for execution waterfall expansion, keyed by dispatch id (or `dispatchId|agentId`). */
  waterfall?: Record<string, SnapshotQueryResponse<SnapshotWaterfallData>>
  /** Offline preview material for box-selection usage; a single envelope or a map keyed by granularity (`events` / `buckets`). */
  selection?:
    | SnapshotQueryResponse<SnapshotSelectionData>
    | Record<string, SnapshotQueryResponse<SnapshotSelectionData>>
  /** Optional offline-preview helper to open a selection window directly. */
  timelineSelectionWindow?: { start: number; end: number } | null
  /** Optional offline-preview helper to open the collaboration sequence view directly. */
  sequenceOpen?: boolean
  /** Offline preview material for fixed-scope snapshot review (summary / tasks / turns / sequence). */
  snapshot?: {
    create?: SnapshotCreateResponse
    summary?: SnapshotQueryResponse<SnapshotSummaryData>
    tasks?: SnapshotQueryResponse<SnapshotTasksData>
    turns?: SnapshotQueryResponse<SnapshotTurnsData>
    sequence?: SnapshotQueryResponse<SnapshotSequenceData>
    incompatibleHint?: string | null
  }
}

export function getOrca() {
  return typeof window !== 'undefined' ? window.orca || null : null
}

export function getPreviewData(): PreviewData | null {
  return typeof window !== 'undefined' ? window.__SPEC_DAG_PREVIEW__ || null : null
}

type RpcName = keyof import('orca').PluginRequests

export async function rpc<K extends RpcName>(
  name: K,
  input?: PluginRequestInput<K>
): Promise<PluginRequestOutput<K>> {
  const orca = getOrca()
  if (orca?.plugin) {
    const plugin = orca.plugin
    const request = plugin.request as (n: string, i?: JsonValue) => Promise<unknown>
    const result = input === undefined
      ? await request(name)
      : await request(name, JSON.parse(JSON.stringify(input)) as JsonValue)
    return readPanelResponse(result as PluginRequestOutput<K>, (cursor) =>
      plugin.request('panel.response.next', cursor)
    )
  }
  const preview = getPreviewData()
  if (preview) {
    return previewRpc(preview, name, input) as Promise<PluginRequestOutput<K>>
  }
  throw new Error('RPC unavailable: ' + String(name))
}

function previewRpc(preview: PreviewData, name: string, input: unknown): unknown {
  if (name === 'projects.list') return preview.projects || null
  if (name === 'dashboard.load') return preview.dashboard || null
  if (name === 'overview.load') {
    if (!preview.overview) throw new Error('预览模式未提供总览数据')
    return preview.overview
  }
  if (name === 'comparison.load') {
    if (!preview.comparison) throw new Error('预览模式未提供对比数据')
    return preview.comparison
  }
  if (name === 'requirement.detail') {
    if (!preview.detail) throw new Error('预览模式未提供需求详情数据')
    return preview.detail
  }
  if (name === 'timeline.load') {
    if (preview.timeline) return preview.timeline
    const inp = (input || {}) as { range?: TimelineRange; runId?: string | null }
    return {
      range: inp.range || 'all',
      runId: inp.runId ?? null,
      botName: preview.dashboard?.botName || null,
      generatedAt: new Date().toISOString(),
      nowSec: Date.now() / 1000,
      startSec: null,
      endSec: null,
      summary: {
        activeSec: 0,
        peakConcurrency: 0,
        dispatchSumSec: 0,
        dispatchPeak: 0,
        avgParallelism: null,
        avgCycleSec: null,
        reworkSec: 0,
        reworkPct: null,
        completedCount: 0,
        dispatchCount: 0,
        nodeCount: 0,
        ongoingCount: 0
      },
      completions: [],
      tasks: {},
      lanes: [],
      emptyMessage: '预览模式无时间轴数据'
    } satisfies TimelinePayload
  }
  if (name === 'spec.steps') {
    if (preview.steps) return preview.steps
    const inp = (input || {}) as { specKey: string; scope: 'current' | 'history'; issueNumber?: number | null }
    return {
      specKey: inp.specKey,
      scope: inp.scope,
      runIds: [],
      activeRunId: null,
      availableHistoryRuns: [],
      issueNumber: inp.issueNumber ?? null,
      nodes: [],
      edges: [],
      externalIn: [],
      externalOut: [],
      hasCycle: false,
      emptyReason: '预览模式无步骤详情'
    } satisfies SpecStepsPayload
  }
  if (name === 'task.detail') {
    const inp = (input || {}) as { runId: string; taskId: string }
    return preview.taskDetails?.[`${inp.runId}::${inp.taskId}`] || null
  }
  if (name === 'settings.get') return preview.settings || {}
  if (name === 'analysis.chat.capabilities') return preview.analysisCapabilities || null
  if (name === 'analysis.chat.list') return { records: preview.analysisRecords || [] }
  if (name === 'analysis.prepare') {
    if (preview.analysisPrepare) {
      const inp = (input || {}) as {
        scope?: SnapshotScopeRequest
        questionType?: string
        question?: string | null
      }
      const allowed = ['综合复盘', '耗时', 'Token', '编排', '重复劳动', '自定义问题']
      const questionType =
        inp.questionType && allowed.includes(inp.questionType)
          ? inp.questionType
          : preview.analysisPrepare.questionType
      const template = preview.analysisPrepare
      const reqScope = inp.scope
      let scope = template.scope
      if (reqScope) {
        const changed =
          reqScope.kind !== template.scope.kind ||
          (reqScope.specKey ?? null) !== (template.scope.specKey ?? null) ||
          (reqScope.runId ?? null) !== (template.scope.runId ?? null)
        if (changed) {
          const label =
            reqScope.kind === 'project'
              ? template.scope.label
              : reqScope.kind === 'requirement'
                ? `需求 ${reqScope.specKey || ''}`
                : reqScope.kind === 'run'
                  ? `Run ${reqScope.runId || ''}`
                  : `${reqScope.kind} ${reqScope.taskId || reqScope.dispatchId || ''}`.trim()
          scope = {
            ...template.scope,
            kind: reqScope.kind,
            entityKind: reqScope.entityKind ?? template.scope.entityKind,
            botName: reqScope.botName ?? null,
            projectKey: reqScope.projectKey ?? null,
            specKey: reqScope.specKey ?? null,
            runId: reqScope.runId ?? null,
            taskId: reqScope.taskId ?? null,
            dispatchId: reqScope.dispatchId ?? null,
            label,
            included: reqScope.kind === 'project' ? template.scope.included : undefined
          }
        }
      }
      return {
        ...template,
        scope,
        scopeLabel: scope.label,
        questionType,
        question: inp.question || template.question
      }
    }
    throw new Error('预览模式未提供固定快照，无法准备分析摘要')
  }
  if (name === 'analysis.chat.start') {
    const inp = (input || {}) as Partial<AnalysisChatInput>
    const rec =
      (preview.analysisRecords || []).find((r) => r.analysisId === inp.analysisId) ||
      preview.analysisRecords?.[0] ||
      null
    if (!rec) throw new Error('预览模式无分析会话记录')
    return rec
  }
  if (name === 'analysis.chat.wait' || name === 'analysis.chat.replay') {
    const inp = (input || {}) as { analysisId?: string }
    const rec =
      (preview.analysisRecords || []).find((r) => r.analysisId === inp.analysisId) ||
      preview.analysisRecords?.[0] ||
      null
    if (!rec) throw new Error('预览模式无分析会话记录')
    return rec
  }
  if (name === 'analysis.chat.read') {
    const inp = (input || {}) as { analysisId?: string }
    const hit = preview.analysisReplyReads?.[inp.analysisId || '']
    if (hit) return hit
    throw new Error('预览模式无该分析回复的读取材料')
  }
  if (name === 'analysis.history.synthesize') {
    const inp = (input || {}) as { analysisIds?: unknown; scope?: { entityKind?: unknown; botName?: unknown; projectKey?: unknown } }
    if (!Array.isArray(inp.analysisIds) || inp.analysisIds.filter((id) => typeof id === 'string' && id.trim()).length === 0) {
      throw new Error('预览模式必须明确选择当前项目的分析记录')
    }
    const scope = inp.scope
    if (
      !scope ||
      (scope.entityKind !== 'bot' && scope.entityKind !== 'project') ||
      (scope.entityKind === 'bot' && typeof scope.botName !== 'string') ||
      (scope.entityKind === 'project' && typeof scope.projectKey !== 'string')
    ) {
      throw new Error('预览模式缺少当前项目范围')
    }
    if (preview.analysisHistorySynthesis) return preview.analysisHistorySynthesis
    throw new Error('预览模式无跨需求汇总材料')
  }
  if (name === 'snapshot.status' || name === 'snapshot.initialize') {
    const index = preview.snapshot?.create?.index
    return (
      index || {
        available: Boolean(preview.snapshot),
        compatible: !preview.snapshot?.incompatibleHint,
        location: 'plugins-data/<pluginKey>/specdag-index.sqlite',
        schemaVersion: 1,
        expectedSchemaVersion: 1,
        rulesVersion: 'metrics-2026-12.v1',
        hint: preview.snapshot?.incompatibleHint || null
      }
    )
  }
  if (name === 'snapshot.create') {
    if (preview.snapshot?.create) return preview.snapshot.create
    if (preview.selection) {
      const sel = preview.selection as Record<string, SnapshotQueryResponse<SnapshotSelectionData>>
      const hit = sel.events || sel.buckets || (Object.values(sel)[0] as SnapshotQueryResponse<SnapshotSelectionData> | undefined)
      if (hit?.meta) {
        return {
          meta: hit.meta,
          index: {
            available: true,
            compatible: true,
            location: 'plugins-data/<pluginKey>/specdag-index.sqlite',
            schemaVersion: hit.meta.versions.schemaVersion,
            expectedSchemaVersion: hit.meta.versions.schemaVersion,
            rulesVersion: hit.meta.versions.rulesVersion,
            hint: null
          }
        }
      }
    }
    if (preview.snapshot?.incompatibleHint) throw new Error(preview.snapshot.incompatibleHint)
    throw new Error('预览模式未提供固定快照')
  }
  if (name === 'snapshot.query') {
    const inp = (input || {}) as {
      kind?: string
      dispatchId?: string | null
      agentId?: string | null
      granularity?: string | null
    }
    if (inp.kind === 'waterfall') {
      const dispatchId = inp.dispatchId || 'default'
      const focusKey = inp.agentId ? `${dispatchId}|${inp.agentId}` : dispatchId
      const hit = preview.waterfall?.[focusKey] || preview.waterfall?.[dispatchId] || preview.waterfall?.default
      if (hit) return hit
      throw new Error('预览模式无该派发瀑布数据')
    }
    if (inp.kind === 'selection') {
      const sel = preview.selection
      if (!sel) throw new Error('预览模式无选区用量数据')
      if ('data' in sel) return sel
      const granularity = inp.granularity === 'buckets' ? 'buckets' : 'events'
      const hit = (sel as Record<string, SnapshotQueryResponse<SnapshotSelectionData>>)[granularity] ||
        Object.values(sel)[0]
      if (hit) return hit
      throw new Error('预览模式无该粒度选区用量数据')
    }
    if (inp.kind === 'summary' && preview.snapshot?.summary) return preview.snapshot.summary
    if (inp.kind === 'tasks' && preview.snapshot?.tasks) return preview.snapshot.tasks
    if (inp.kind === 'turns' && preview.snapshot?.turns) return preview.snapshot.turns
    if (inp.kind === 'sequence' && preview.snapshot?.sequence) return preview.snapshot.sequence
    throw new Error('预览模式无该分页快照数据')
  }
  if (name === 'snapshot.rebuild') {
    return { ok: true, clearedSnapshots: 0, message: '预览模式不重建索引' }
  }
  throw new Error('RPC unavailable: ' + name)
}

function readBoolRecord(raw: JsonValue | undefined): Record<string, boolean> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, boolean> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'boolean') out[key] = value
  }
  return out
}

const APP_MODES = ['overview', 'spec', 'run', 'timeline', 'sequence', 'collaboration'] as const
const FILTER_IDS = ['all', 'in_progress', 'ready', 'bad', 'completed', 'pending'] as const
const TIMELINE_RANGES = ['1h', '7d', '30d', 'all'] as const

export async function loadPrefs(): Promise<UiPrefs> {
  const orca = getOrca()
  if (!orca?.storage) return {}
  try {
    const raw = await orca.storage.get(PREFS_KEY)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const obj = raw as Record<string, JsonValue>
      const str = (key: string) => (typeof obj[key] === 'string' && (obj[key] as string).trim() ? (obj[key] as string) : undefined)
      const num = (key: string) => (typeof obj[key] === 'number' && Number.isFinite(obj[key] as number) ? (obj[key] as number) : undefined)
      const viewport =
        obj.flowViewport && typeof obj.flowViewport === 'object' && !Array.isArray(obj.flowViewport)
          ? (() => {
              const v = obj.flowViewport as Record<string, JsonValue>
              const x = typeof v.x === 'number' && Number.isFinite(v.x) ? v.x : null
              const y = typeof v.y === 'number' && Number.isFinite(v.y) ? v.y : null
              const zoom = typeof v.zoom === 'number' && Number.isFinite(v.zoom) ? v.zoom : null
              return x !== null && y !== null && zoom !== null ? { x, y, zoom } : undefined
            })()
          : undefined
      const mode = APP_MODES.includes(obj.mode as (typeof APP_MODES)[number])
        ? (obj.mode as UiPrefs['mode'])
        : undefined
      const filter = FILTER_IDS.includes(obj.filter as (typeof FILTER_IDS)[number])
        ? (obj.filter as UiPrefs['filter'])
        : undefined
      const timelineRange = TIMELINE_RANGES.includes(obj.timelineRange as (typeof TIMELINE_RANGES)[number])
        ? (obj.timelineRange as UiPrefs['timelineRange'])
        : undefined
      return {
        theme: obj.theme === 'light' ? 'light' : obj.theme === 'dark' ? 'dark' : undefined,
        leftCollapsed: typeof obj.leftCollapsed === 'boolean' ? obj.leftCollapsed : undefined,
        rightCollapsed: typeof obj.rightCollapsed === 'boolean' ? obj.rightCollapsed : undefined,
        entityKind: obj.entityKind === 'project' ? 'project' : obj.entityKind === 'bot' ? 'bot' : undefined,
        botName: str('botName'),
        projectKey: str('projectKey'),
        mode,
        runId: str('runId'),
        timelineRunId: str('timelineRunId'),
        selectedKind:
          obj.selectedKind === 'spec' || obj.selectedKind === 'node' || obj.selectedKind === 'step'
            ? obj.selectedKind
            : undefined,
        selectedSpecKey: str('selectedSpecKey'),
        selectedNodeId: str('selectedNodeId'),
        selectedStepId: str('selectedStepId'),
        filter,
        search: typeof obj.search === 'string' ? obj.search : undefined,
        specFilter: str('specFilter'),
        onlyAnom: typeof obj.onlyAnom === 'boolean' ? obj.onlyAnom : undefined,
        centerView: obj.centerView === 'flow' || obj.centerView === 'swimlane' ? obj.centerView : undefined,
        timelineRange,
        timelineZoom: num('timelineZoom'),
        timelineScrollLeft: num('timelineScrollLeft'),
        timelineScrollTop: num('timelineScrollTop'),
        dagScrollTop: num('dagScrollTop'),
        flowViewport: viewport,
        collapsedSpecs: readBoolRecord(obj.collapsedSpecs),
        unfoldedSpecs: readBoolRecord(obj.unfoldedSpecs),
        allUnfolded: typeof obj.allUnfolded === 'boolean' ? obj.allUnfolded : undefined,
        timelineExpandedNodes: readBoolRecord(obj.timelineExpandedNodes),
        timelineExpandedTasks: readBoolRecord(obj.timelineExpandedTasks),
        timelineCollapsedSpecs: readBoolRecord(obj.timelineCollapsedSpecs),
        timelineExpandedDispatches: readBoolRecord(obj.timelineExpandedDispatches),
        stepPaneOpen: typeof obj.stepPaneOpen === 'boolean' ? obj.stepPaneOpen : undefined
      }
    }
  } catch {
    // fall through to defaults
  }
  return {}
}

export async function savePrefs(prefs: UiPrefs): Promise<void> {
  const orca = getOrca()
  if (!orca?.storage) return
  try {
    await orca.storage.set(PREFS_KEY, prefs as JsonValue)
  } catch {
    // ignore storage failure
  }
}

export function subscribeSyncPatch(
  handler: (patch: import('../../../plugin/src/protocol').SyncPatchEvent) => void
): import('orca').Disposable | null {
  const orca = getOrca()
  if (!orca?.plugin?.on) return null
  return orca.plugin.on('sync.patch', handler)
}

export async function openExternal(url: string): Promise<'opened' | 'cancelled' | 'unsupported'> {
  if (!url || !/^https?:\/\//i.test(url)) return 'unsupported'
  const orca = getOrca()
  if (orca?.shell?.openExternal) {
    try {
      const res = await orca.shell.openExternal(url)
      return res?.opened ? 'opened' : 'cancelled'
    } catch {
      return 'cancelled'
    }
  }
  return 'unsupported'
}

export type OpenFullTabFocus = PendingFocus & { mode?: ViewMode }
