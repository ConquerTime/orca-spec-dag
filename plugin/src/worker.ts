// Trusted worker entrypoint for orca-spec-dag (需求交付图).
// Orchestrates 3-source auto-discovery, 3-speed incremental sync (fast WAL watch,
// mid byte-offset JSONL tailer with L2 cache, slow GitHub GraphQL cache),
// read-only host navigation, and strict IPC byte budgets.

import { join } from 'node:path'
import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  buildBotFolderMap,
  createDefaultOrcaCliRunner,
  discoverBotSpecs,
  inferBotRepo,
  listAgents,
  listBotItems,
  listBots,
  listRepos,
  listWorktrees,
  repoIdFromWorktreeId,
  type DiscoveredSpec,
  type OrcaCliRunner,
  type RawAgent,
  type RawBot,
  type RawBotItem,
  type RawRepo,
  type RawWorktree,
  type SessionLocation
} from './discovery.ts'
import {
  createDefaultGhCliRunner,
  getRepoGraphWithCache,
  resolveIssueCandidates,
  type GhCliRunner,
  type GhRepoGraph,
  type ResolvedIssueCandidate,
  type StoragePort
} from './githubSync.ts'
import {
  findRunIdsByDispatchIds,
  getDbFingerprint,
  listRunsSummary,
  loadRelatedDispatchesBySessions,
  loadRunSpecSignals,
  loadRunsBundle,
  loadTaskDetailRaw,
  LocalFastTrackWatcher,
  lookupSessionLocations,
  queryHostSnapshot,
  readLocalHeadShas,
  resolveOrcaAppDir,
  type GitShaRunner,
  type HostSnapshot,
  type LocalDispatchRecord,
  type LocalRunsBundle,
  type RunSpecSignals
} from './localOrchestration.ts'
import {
  augmentBotSpecsWithSessions,
  buildProjectEntries,
  discoverProjectView,
  type IssueResolver
} from './sessions.ts'
import { createAnalysisChatService, type AnalysisCliRunner } from './analysisChat.ts'
import { analyzeComponents } from './analysisComponents.mjs'
import { buildAnalysisSummaryText, buildDefaultAnalysisPrompt } from './analysisPrepare.ts'
import { buildSnapshotReport } from './analysisReportService.ts'
import { selectionReportProjection } from './selection.mjs'
import { openReadOnlyTarget, TabNavigator } from './nav.ts'
import { buildCoordinatorWindows } from './coordinatorUsage.ts'
import { buildOverview } from './overview.ts'
import { buildComparison, type ComparisonTaskInput } from './comparison.mjs'
import { buildRequirementDetail } from './requirementDetail.ts'
import { projectTaskQuality } from './quality.ts'
import { projectTimeline } from './timeline.ts'
import { buildSnapshotData } from './snapshotCore.ts'
import {
  initializeSnapshotIndex,
  inspectSnapshotVersion,
  persistSnapshot,
  querySnapshot,
  rebuildSnapshotIndex,
  snapshotIndexStatus
} from './snapshotIndex.ts'
import {
  classifyStep,
  compileReworkRegex,
  computeSyncPatch,
  projectRunDashboard,
  projectSpecDashboard,
  projectSpecSteps
} from './projection.ts'
import {
  ANALYSIS_QUESTION_TYPES,
  DEFAULT_SETTINGS,
  type AnalysisPrepareResult,
  type AnalysisUsageSummary,
  type CommunicationSession,
  type ComparisonPayload,
  type CoordinationItem,
  type DashboardPayload,
  type EntityKind,
  type GithubSyncStatus,
  type OverviewPayload,
  type PluginSettings,
  type ProjectEntry,
  type ProjectsListResponse,
  type RequirementDetailPayload,
  type RunOption,
  type SnapshotAccessCaller,
  type SnapshotCreateInput,
  type SnapshotEvidenceTrustDecision,
  type SnapshotEvidenceTrustPort,
  type SnapshotEvidenceTrustRequest,
  type SnapshotQueryResponse,
  type SnapshotSelectionData,
  type SnapshotSummaryData,
  type SnapshotTaskItem,
  type SnapshotTasksData,
  type SpecStepsPayload,
  type SyncFreshness,
  type SyncPatchEvent,
  type TaskDetailDispatch,
  type TaskDetailPayload,
  type TimelinePayload,
  type TimelineRange,
  type ViewMode
} from './protocol.ts'
import {
  emptyTokenBucket,
  TokenTailer,
  type CoordinatorWindowInput,
  type TailerEnv,
  type TokenCollectionResult
} from './tokenTailer.ts'

const MAX_POST_BYTES = 200 * 1024
const DEFAULT_WATCH_DEBOUNCE_MS = 1500
const DEFAULT_IDLE_TEARDOWN_MS = 10_000
const MAX_PANEL_BINDINGS = 128
const PANEL_CONTRIBUTION_BY_SURFACE: Record<'panel' | 'editor', string> = {
  panel: 'spec-dag',
  editor: 'spec-dag-tab'
}

type ValidPluginPanel = { id: string; surface: 'panel' | 'editor'; contributionId: string }
type CreatorPanelBinding = {
  panelId: string
  surface: 'panel' | 'editor'
  contributionId: string
  revision: number
  dataVersion: string
  scopeJson: string
}

function validPluginPanel(panel: unknown): ValidPluginPanel | null {
  if (!panel || typeof panel !== 'object') return null
  const candidate = panel as { id?: unknown; surface?: unknown; contributionId?: unknown }
  if (typeof candidate.id !== 'string' || !candidate.id.trim()) return null
  if (candidate.surface !== 'panel' && candidate.surface !== 'editor') return null
  if (typeof candidate.contributionId !== 'string' || !candidate.contributionId.trim()) return null
  if (PANEL_CONTRIBUTION_BY_SURFACE[candidate.surface] !== candidate.contributionId) return null
  return { id: candidate.id, surface: candidate.surface, contributionId: candidate.contributionId }
}

function staleSnapshotCreateError(): Error & { code: string } {
  const err = new Error('面板已关闭或重开、快照索引已重建或 Worker 已释放，过期的创建快照请求已失效；未写入索引或面板绑定。') as Error & {
    code: string
  }
  err.code = 'snapshot_create_stale'
  return err
}

export type WorkerRuntimeDeps = {
  orcaAppDir?: string
  cli?: OrcaCliRunner
  gh?: GhCliRunner
  tailerEnv?: TailerEnv
  gitRunner?: GitShaRunner
  watchDebounceMs?: number
  idleTeardownMs?: number
  analysisCli?: AnalysisCliRunner
  analysisHomeDir?: string
  analysisIndexDir?: string
  queryIndexDir?: string
  analysisSkillPaths?: string[]
  analysisPluginRoot?: string
  analysisShowAttempts?: number
  analysisSleep?: (ms: number) => Promise<void>
  analysisNow?: () => number
  /**
   * Trusted host/Worker-side identity verifier for restricted trace/evidence reads.
   * Real Orca hosts that cannot attest the caller leave this unset, so body stays denied.
   */
  evidenceTrust?: SnapshotEvidenceTrustPort | null
}

export type WorkerRuntimeController = {
  isWatching(): boolean
  activePanelCount(): number
  dispose(): void
}

type CachedContext = {
  mode: ViewMode
  entityKind: EntityKind
  entityKey: string | null
  projectKey: string | null
  botName: string | null
  runId: string | null
  repo: string | null
  specs: DiscoveredSpec[]
  coordinationItems: CoordinationItem[]
  communicationSessions: CommunicationSession[]
  ghGraph: GhRepoGraph | null
  ghStatus: GithubSyncStatus
  ghSyncedAt: string | null
  ghNote: string
  bundle: LocalRunsBundle
  tokenResult: TokenCollectionResult
  host: HostSnapshot
  localHeadShas: Map<string, string>
  availableRuns: RunOption[]
  dashboard: DashboardPayload
  fingerprint: string | null
}

function makeStoragePort(orca: OrcaWorkerApi): StoragePort {
  return {
    get: async (key) => {
      try {
        return await orca.storage.get(key)
      } catch {
        return null
      }
    },
    set: async (key, value) => {
      try {
        await orca.storage.set(key, value as JsonValue)
      } catch {
        // ignore if storage unavailable
      }
    }
  }
}

function parseBotRepoMapJson(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim()) {
        out[k.trim()] = v.trim()
      }
    }
    return out
  } catch {
    return {}
  }
}

async function readPluginSettings(orca: OrcaWorkerApi): Promise<PluginSettings> {
  try {
    const raw = await orca.settings.get()
    const highTurns = Number(raw.highTurnsThreshold)
    const refreshMin = Number(raw.githubRefreshIntervalMin)
    return {
      botRepoMap: parseBotRepoMapJson(raw.botRepoMapJson),
      reworkPattern:
        typeof raw.reworkPattern === 'string' && raw.reworkPattern.trim()
          ? raw.reworkPattern
          : DEFAULT_SETTINGS.reworkPattern,
      highTurnsThreshold: Number.isInteger(highTurns) && highTurns >= 10 ? highTurns : DEFAULT_SETTINGS.highTurnsThreshold,
      githubRefreshIntervalMin:
        Number.isInteger(refreshMin) && refreshMin >= 1 ? refreshMin : DEFAULT_SETTINGS.githubRefreshIntervalMin
    }
  } catch {
    return { ...DEFAULT_SETTINGS, botRepoMap: {} }
  }
}


function extractOpenPrBranches(ghGraph: GhRepoGraph | null): Set<string> {
  const set = new Set<string>()
  if (!ghGraph) return set
  for (const p of Object.values(ghGraph.parents)) {
    for (const sub of p.subIssues) {
      for (const pr of sub.linkedPrs) {
        if (pr.state === 'OPEN' && pr.headRefName) set.add(pr.headRefName)
      }
    }
  }
  for (const pr of ghGraph.openPrs) {
    if (pr.state === 'OPEN' && pr.headRefName) set.add(pr.headRefName)
  }
  return set
}

function buildProvenanceDetail(p: string): string {
  switch (p) {
    case 'exact_exclusive':
      return '独占会话直连本地日志（精确归因）'
    case 'exact_window_split':
      return '共享会话按时间窗去重切分（精确归因）'
    case 'interval_approx':
      return '协调者主聊天区间估算（不混入 Worker 账单）'
    case 'unknown_missing':
      return '未找到本地日志或会话记录（数据缺口）'
    default:
      return '尚未派发或人工验收'
  }
}

let activeRuntime: WorkerRuntimeController | null = null

export function createWorkerRuntime(
  orca: OrcaWorkerApi,
  deps?: WorkerRuntimeDeps
): WorkerRuntimeController {
  const orcaAppDir = resolveOrcaAppDir(deps?.orcaAppDir)
  const orchDbPath = join(orcaAppDir, 'orchestration.db')
  const snapshotIndexDir = deps?.queryIndexDir ?? join(orcaAppDir, 'plugins-data')
  const cli = deps?.cli ?? createDefaultOrcaCliRunner()
  const gh = deps?.gh ?? createDefaultGhCliRunner()
  const storage = makeStoragePort(orca)
  const navigator = new TabNavigator()
  const tailer = new TokenTailer({
    ...deps?.tailerEnv,
    orcaAppDir: deps?.tailerEnv?.orcaAppDir ?? orcaAppDir
  })
  const analysisChat = createAnalysisChatService(orca, {
    cli: deps?.analysisCli,
    orcaAppDir,
    homeDir: deps?.analysisHomeDir,
    indexDir: deps?.analysisIndexDir,
    skillPaths: deps?.analysisSkillPaths,
    pluginRoot: deps?.analysisPluginRoot,
    showAttempts: deps?.analysisShowAttempts,
    sleep: deps?.analysisSleep,
    now: deps?.analysisNow,
    snapshotLookup: (snapshotId, revision) => inspectSnapshotVersion(snapshotIndexDir, snapshotId, revision),
    readUsage: async (sessionIds) => {
      const collected = tailer.collectSessionUsage(sessionIds)
      const out = new Map<string, AnalysisUsageSummary>()
      for (const [sessionId, summary] of collected) {
        out.set(sessionId, {
          status: summary.status === 'known' ? 'known' : 'missing',
          total: summary.bucket.total,
          input: summary.bucket.input,
          output: summary.bucket.output,
          cacheRead: summary.bucket.cacheRead,
          cacheWrite: summary.bucket.cacheWrite,
          turns: summary.turns,
          model: summary.model,
          provider: summary.provider,
          collectedAt: new Date().toISOString(),
          note: ''
        })
      }
      return out
    }
  })
  const idleTeardownMs = deps?.idleTeardownMs ?? DEFAULT_IDLE_TEARDOWN_MS
  const watchDebounceMs = deps?.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS

  async function collectWorkerTokens(opts: {
    dispatches: LocalDispatchRecord[]
    coordinatorWindows: CoordinatorWindowInput[]
    allowRescan?: boolean
  }): Promise<TokenCollectionResult> {
    const seen = new Set<string>()
    const merged: LocalDispatchRecord[] = []
    for (const d of opts.dispatches) {
      if (!d.dispatchId || seen.has(d.dispatchId)) continue
      seen.add(d.dispatchId)
      merged.push(d)
    }
    const related = loadRelatedDispatchesBySessions(
      orchDbPath,
      opts.dispatches.map((d) => d.assigneeSessionId)
    )
    for (const d of related) {
      if (!d.dispatchId || seen.has(d.dispatchId)) continue
      seen.add(d.dispatchId)
      merged.push(d)
    }
    return tailer.collect({
      dispatches: merged,
      coordinatorWindows: opts.coordinatorWindows,
      storage,
      allowRescan: opts.allowRescan
    })
  }

  const disposables: Disposable[] = []
  const activePanels = new Map<string, { surface: 'panel' | 'editor'; lastSeenAt: number }>()
  const panelBindings = new Map<string, CreatorPanelBinding>()
  const panelEpochs = new Map<string, number>()
  let allPanelsEpoch = 0
  let snapshotEpoch = 0

  type SnapshotCreateGuard = {
    snapshotEpoch: number
    allPanelsEpoch: number
    panel: ValidPluginPanel | null
    panelEpoch: number | null
  }

  function captureSnapshotCreateGuard(context: { panel?: unknown } | undefined): SnapshotCreateGuard {
    const panel = validPluginPanel(context?.panel)
    return {
      snapshotEpoch,
      allPanelsEpoch,
      panel,
      panelEpoch: panel ? (panelEpochs.get(panel.id) ?? 0) : null
    }
  }

  function ensureSnapshotCreateFresh(guard: SnapshotCreateGuard): void {
    const panelFresh =
      guard.panel === null || guard.panelEpoch === (panelEpochs.get(guard.panel.id) ?? 0)
    if (
      !disposed &&
      guard.snapshotEpoch === snapshotEpoch &&
      guard.allPanelsEpoch === allPanelsEpoch &&
      panelFresh
    ) {
      return
    }
    throw staleSnapshotCreateError()
  }

  function rememberPanelBinding(
    snapshotId: string,
    panel: ValidPluginPanel,
    meta: { versions: { revision: number; dataVersion: string }; scope: unknown }
  ): void {
    panelBindings.delete(snapshotId)
    panelBindings.set(snapshotId, {
      panelId: panel.id,
      surface: panel.surface,
      contributionId: panel.contributionId,
      revision: meta.versions.revision,
      dataVersion: meta.versions.dataVersion,
      scopeJson: JSON.stringify(meta.scope)
    })
    while (panelBindings.size > MAX_PANEL_BINDINGS) {
      const oldest = panelBindings.keys().next().value
      if (oldest === undefined) break
      panelBindings.delete(oldest)
    }
  }

  function forgetPanelBindings(panelId?: string | null): void {
    if (!panelId) {
      panelBindings.clear()
      return
    }
    for (const [snapshotId, binding] of panelBindings) {
      if (binding.panelId === panelId) panelBindings.delete(snapshotId)
    }
  }

  const creatorPanelTrust: SnapshotEvidenceTrustPort = {
    verify(request: SnapshotEvidenceTrustRequest): SnapshotEvidenceTrustDecision {
      const caller = validPluginPanel({
        id: request.caller.panelId,
        surface: request.caller.surface,
        contributionId: request.caller.contributionId
      })
      if (!caller) {
        return {
          verified: false,
          reason: 'caller_not_attested',
          message: '宿主未提供本插件有效的面板或编辑器调用上下文'
        }
      }
      if (
        request.operation !== request.target.kind ||
        (request.operation !== 'waterfall' && request.operation !== 'sequence' && request.operation !== 'selection')
      ) {
        return {
          verified: false,
          reason: 'panel_operation_not_allowed',
          message: '创建面板绑定仅允许读取脱敏执行瀑布、通信时序与选区标记，不开放追踪或证据正文'
        }
      }
      const binding = panelBindings.get(request.snapshot.snapshotId)
      if (!binding) {
        return {
          verified: false,
          reason: 'panel_not_bound',
          message: '该快照不是由当前仍打开的面板在本 Worker 生命周期内创建，请重新固定范围'
        }
      }
      if (
        binding.panelId !== caller.id ||
        binding.surface !== caller.surface ||
        binding.contributionId !== caller.contributionId
      ) {
        return {
          verified: false,
          reason: 'caller_not_attested',
          message: '调用方不是创建该快照的同一面板实例'
        }
      }
      let scopeJson = ''
      try {
        scopeJson = JSON.stringify(request.snapshot.scope)
      } catch {
        scopeJson = ''
      }
      if (
        binding.revision !== request.snapshot.revision ||
        binding.dataVersion !== request.snapshot.dataVersion ||
        binding.scopeJson !== scopeJson
      ) {
        return {
          verified: false,
          reason: 'scope_binding_mismatch',
          message: '快照版本、数据版本或范围与创建面板绑定的范围不一致'
        }
      }
      const scope = request.snapshot.scope
      const target = request.target
      if (target.kind === 'waterfall') {
        const dispatchId = target.filters.dispatchId
        if (dispatchId !== null && !scope.dispatchIds.includes(dispatchId)) {
          return {
            verified: false,
            reason: 'scope_binding_mismatch',
            message: '筛选派发超出固定快照范围'
          }
        }
      }
      if (target.kind === 'sequence' || target.kind === 'selection') {
        const filters = target.filters
        if (filters.dispatchId !== null && !scope.dispatchIds.includes(filters.dispatchId)) {
          return {
            verified: false,
            reason: 'scope_binding_mismatch',
            message: '筛选派发超出固定快照范围'
          }
        }
        const crossWindow =
          (filters.windowStart !== null && scope.windowStart !== null && filters.windowStart < scope.windowStart) ||
          (filters.windowEnd !== null && scope.windowEnd !== null && filters.windowEnd > scope.windowEnd)
        if (crossWindow) {
          return {
            verified: false,
            reason: 'scope_binding_mismatch',
            message: '查询窗口超出固定快照范围'
          }
        }
      }
      return { verified: true, method: 'creator-panel-binding' }
    }
  }
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false
  let rev = 0
  let lastContext: CachedContext | null = null
  let syncInFlight = false
  let pendingHostTrigger = false
  let cachedBots: RawBot[] = []
  let cachedItemsByBot = new Map<string, RawBotItem[]>()
  let cachedAgents: RawAgent[] = []
  let cachedRepos: RawRepo[] = []
  let cachedWorktrees: RawWorktree[] = []
  let lastDiscoveryAt = 0
  const issueMetaCache = new Map<string, { at: number; meta: ResolvedIssueCandidate }>()
  const sessionLocationCache = new Map<string, SessionLocation>()

  async function ensureDiscoveryData(forceRefresh: boolean): Promise<void> {
    const now = Date.now()
    if (!forceRefresh && lastDiscoveryAt > 0 && now - lastDiscoveryAt < 5000) return
    const [agents, repos, worktrees] = await Promise.all([
      listAgents(cli),
      listRepos(cli),
      listWorktrees(cli)
    ])
    cachedAgents = agents
    cachedRepos = repos
    cachedWorktrees = worktrees
    lastDiscoveryAt = now
    if (forceRefresh) sessionLocationCache.clear()
  }

  function getBotItemChatsMap(): Map<string, string> {
    const map = new Map<string, string>()
    for (const [botName, items] of cachedItemsByBot) {
      for (const item of items) {
        const cid = item.chat?.id
        if (cid) map.set(cid, item.owner?.name ?? botName)
      }
    }
    return map
  }

  function getSessionLocations(sessionIds: string[], forceRefresh: boolean): Map<string, SessionLocation> {
    const out = new Map<string, SessionLocation>()
    const missing: string[] = []
    for (const sid of new Set(sessionIds.filter(Boolean))) {
      const hit = sessionLocationCache.get(sid)
      if (hit) out.set(sid, hit)
      else missing.push(sid)
    }
    if (missing.length > 0) {
      const fetched = lookupSessionLocations(orchDbPath, missing)
      for (const [sid, loc] of fetched) {
        sessionLocationCache.set(sid, loc)
        out.set(sid, loc)
      }
    }
    return out
  }

  async function resolveIssuesCached(
    repoSlug: string,
    numbers: number[]
  ): Promise<Map<number, ResolvedIssueCandidate>> {
    const now = Date.now()
    const ttl = 60_000
    const out = new Map<number, ResolvedIssueCandidate>()
    const missing: number[] = []
    for (const n of numbers) {
      const key = `${repoSlug.toLowerCase()}#${n}`
      const hit = issueMetaCache.get(key)
      if (hit && now - hit.at < ttl) out.set(n, hit.meta)
      else missing.push(n)
    }
    if (missing.length > 0) {
      const res = await resolveIssueCandidates(repoSlug, missing, gh)
      for (const [n, meta] of res) {
        issueMetaCache.set(`${repoSlug.toLowerCase()}#${n}`, { at: now, meta })
        out.set(n, meta)
      }
    }
    return out
  }

  function decorateSpecDashboard(
    dash: DashboardPayload,
    entityKind: EntityKind,
    projectKey: string | null,
    communicationSessions: CommunicationSession[],
    emptyMessage?: string | null
  ): DashboardPayload {
    dash.entityKind = entityKind
    dash.projectKey = projectKey
    dash.communicationSessions = communicationSessions
    if (emptyMessage !== undefined) dash.emptyMessage = emptyMessage
    return dash
  }

  function postSafe(patch: SyncPatchEvent): void {
    if (disposed || activePanels.size === 0) return
    const serialized = JSON.stringify(patch)
    if (Buffer.byteLength(serialized, 'utf8') > MAX_POST_BYTES) {
      orca.panels.post('sync.patch', {
        rev: patch.rev,
        freshness: patch.freshness,
        reloadRequired: true
      })
      return
    }
    orca.panels.post('sync.patch', JSON.parse(serialized))
  }

  function clearIdleTimer(): void {
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  const watcher = new LocalFastTrackWatcher(
    orcaAppDir,
    () => {
      if (disposed || activePanels.size === 0 || !lastContext) return
      const forceHost = pendingHostTrigger
      pendingHostTrigger = false
      void runFastTrackTick(forceHost)
    },
    watchDebounceMs
  )

  function ensureWatching(): void {
    clearIdleTimer()
    if (!disposed && activePanels.size > 0) {
      watcher.start()
    }
  }

  function scheduleIdleTeardown(): void {
    clearIdleTimer()
    if (activePanels.size > 0) return
    if (idleTeardownMs <= 0) {
      watcher.stop()
      return
    }
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (activePanels.size === 0) {
        watcher.stop()
      }
    }, idleTeardownMs)
  }

  function makeRunLookup(runs: RunOption[]) {
    const byId = new Map(runs.map((r) => [r.id, r]))
    return {
      findLatestRunByCoordinatorSession(sessionId: string): RunOption | null {
        let best: RunOption | null = null
        for (const r of runs) {
          if (r.coordinatorSessionId !== sessionId) continue
          if (!best || (r.updatedAt ?? '') > (best.updatedAt ?? '')) best = r
        }
        return best
      },
      findRunById(runId: string): RunOption | null {
        return byId.get(runId) ?? null
      },
      findRunIdsByDispatchIds(dispatchIds: string[]): string[] {
        return findRunIdsByDispatchIds(orchDbPath, dispatchIds)
      }
    }
  }

  async function buildSpecContext(opts: {
    entityKind?: EntityKind
    botName?: string
    projectKey?: string
    forceRefresh?: boolean
    allowBackgroundGh?: boolean
  }): Promise<CachedContext> {
    const entityKind: EntityKind =
      opts.entityKind === 'project' || (Boolean(opts.projectKey) && !opts.botName) ? 'project' : 'bot'
    const settings = await readPluginSettings(orca)
    const runs = listRunsSummary(orchDbPath)
    const runLookup = makeRunLookup(runs)

    if (cachedBots.length === 0 || opts.forceRefresh) {
      cachedBots = await listBots(cli)
    }
    await ensureDiscoveryData(Boolean(opts.forceRefresh))

    const agentsBySession = new Map(cachedAgents.map((a) => [a.orcaSessionId, a]))
    const reposById = new Map(cachedRepos.map((r) => [r.id, r]))
    const botNames = new Set(cachedBots.map((b) => b.name))
    const botFolderMap = buildBotFolderMap(cachedAgents, botNames)
    let botItemChats = getBotItemChatsMap()
    const resolver: IssueResolver = (repoSlug, numbers) => resolveIssuesCached(repoSlug, numbers)

    let specs: DiscoveredSpec[] = []
    let coordinationItems: CoordinationItem[] = []
    let communicationSessions: CommunicationSession[] = []
    let repoInfo: { repo: string | null; githubMode: 'repo' | 'none'; source: 'settings' | 'item_links' | 'text' | 'project' | 'none' } = {
      repo: null,
      githubMode: 'none',
      source: 'none'
    }
    let entityName = ''
    let entityKey: string | null = null
    let projectKey: string | null = null

    if (entityKind === 'project') {
      // Bot item chats have priority over project worktrees. Load every Bot's items first so a
      // Bot coordinator session can never be claimed by both views.
      for (const bot of cachedBots) {
        if (!cachedItemsByBot.has(bot.name) || opts.forceRefresh) {
          cachedItemsByBot.set(bot.name, await listBotItems(bot.name, cli))
        }
      }
      botItemChats = getBotItemChatsMap()
      const repoId = opts.projectKey ?? ''
      const foundRepo = cachedRepos.find((r) => r.id === repoId)
      const projectName = foundRepo?.displayName || opts.botName || repoId || '项目'
      const repo: RawRepo = foundRepo ?? { id: repoId || `project:${projectName}`, displayName: projectName }
      entityName = projectName
      entityKey = repo.id
      projectKey = repo.id
      const missingSessions = runs
        .map((r) => r.coordinatorSessionId)
        .filter((sid): sid is string => sid !== null && sid !== '' && !agentsBySession.has(sid))
      const sessionLocations = getSessionLocations(missingSessions, Boolean(opts.forceRefresh))
      const signals = loadRunSpecSignals(orchDbPath, runs.map((r) => r.id))
      const proj = await discoverProjectView({
        repo,
        agents: cachedAgents,
        worktrees: cachedWorktrees,
        sessionLocations,
        botItemChats,
        botNames,
        botFolderMap,
        agentsBySession,
        reposById,
        runs,
        signals,
        resolveIssues: resolver,
        nowMs: Date.now()
      })
      specs = proj.specs
      coordinationItems = []
      // 分析会话独立核算，不进入“沟通中”列表或项目基准。
      const analysisSessions = new Set(await analysisChat.sessionIds())
      communicationSessions = proj.communicationSessions.filter((session) => !analysisSessions.has(session.sessionId))
      repoInfo = proj.repoInfo
    } else {
      const targetBot =
        (opts.botName ? cachedBots.find((b) => b.name === opts.botName) : undefined) ??
        cachedBots[0] ?? {
          id: 'local',
          name: opts.botName ?? 'local'
        }
      entityName = targetBot.name
      entityKey = targetBot.name

      let items = cachedItemsByBot.get(targetBot.name) ?? null
      if (!items || opts.forceRefresh) {
        items = await listBotItems(targetBot.name, cli)
        cachedItemsByBot.set(targetBot.name, items)
      }
      botItemChats = getBotItemChatsMap()

      const discoveredBot = discoverBotSpecs(targetBot, items, runLookup, settings)
      specs = discoveredBot.specs
      coordinationItems = discoveredBot.coordinationItems
      repoInfo = discoveredBot.repoInfo

      if (discoveredBot.repoInfo.repo && cachedAgents.length > 0) {
        const missingSessions = runs
          .map((r) => r.coordinatorSessionId)
          .filter((sid): sid is string => sid !== null && sid !== '' && !agentsBySession.has(sid))
        const sessionLocations = getSessionLocations(missingSessions, Boolean(opts.forceRefresh))
        const signals = loadRunSpecSignals(orchDbPath, runs.map((r) => r.id))
        specs = await augmentBotSpecsWithSessions({
          botName: targetBot.name,
          botRepo: discoveredBot.repoInfo.repo,
          specs,
          items,
          runs,
          agents: cachedAgents,
          sessionLocations,
          botItemChats,
          botNames,
          botFolderMap,
          agentsBySession,
          reposById,
          signals,
          resolveIssues: resolver,
          nowMs: Date.now()
        })
      }
    }

    const parentNumbers = [
      ...new Set(
        specs.map((s) => s.parentIssueNumber).filter((n): n is number => n !== null)
      )
    ]
    const targetRunIds = [
      ...new Set(
        specs.flatMap((s) => [s.currentRunId, ...s.historicalRunIds]).filter((x): x is string => Boolean(x))
      )
    ]

    const [ghRes, host] = await Promise.all([
      getRepoGraphWithCache({
        repo: repoInfo.repo,
        parentNumbers,
        storage,
        gh,
        refreshIntervalMin: settings.githubRefreshIntervalMin,
        forceRefresh: opts.forceRefresh,
        onBackgroundUpdated: opts.allowBackgroundGh
          ? async (freshGraph) => {
              if (disposed || activePanels.size === 0 || !lastContext) return
              if (
                lastContext.mode !== 'spec' ||
                lastContext.entityKind !== entityKind ||
                lastContext.entityKey !== entityKey ||
                lastContext.repo !== freshGraph.repo
              ) {
                return
              }
              await rebuildAfterGithubUpdate(freshGraph)
            }
          : undefined
      }),
      queryHostSnapshot(orca)
    ])

    const asOf = Math.round(Date.now() / 1000)
    const bundle = loadRunsBundle(orchDbPath, targetRunIds)
    const coordWindows = buildCoordinatorWindows(bundle, asOf)
    const tokenResult = await collectWorkerTokens({
      dispatches: bundle.allDispatches,
      coordinatorWindows: coordWindows,
      allowRescan: opts.forceRefresh
    })
    const localHeadShas = await readLocalHeadShas(
      host.workspaces,
      extractOpenPrBranches(ghRes.graph),
      deps?.gitRunner
    )

    rev++
    const freshness: SyncFreshness = {
      localAt: new Date().toISOString(),
      localAvailable: bundle.available,
      localNote: [bundle.note, host.note].filter(Boolean).join(' · '),
      tokensAt: tokenResult.collectedAt,
      tokenCoveragePct: tokenResult.coveragePct,
      tokenCacheHits: tokenResult.cacheHits,
      tokenTotalSessions: tokenResult.totalSessions,
      githubStatus: ghRes.status,
      githubSyncedAt: ghRes.syncedAt,
      githubNote: ghRes.note,
      watching: watcher.isWatching(),
      rev
    }

    const dashboard = projectSpecDashboard({
      botName: entityName,
      repo: repoInfo.repo,
      specs,
      coordinationItems,
      ghGraph: ghRes.graph,
      bundle,
      tokenResult,
      host,
      localHeadShas,
      availableRuns: runs,
      settings,
      freshness,
      nowSec: asOf
    })
    const emptyForProject =
      entityKind === 'project'
        ? specs.length === 0
          ? communicationSessions.length > 0
            ? null
            : '该项目暂无交付 Spec，可在项目工作树中发起会话并写成 Spec'
          : undefined
        : undefined
    decorateSpecDashboard(dashboard, entityKind, projectKey, communicationSessions, emptyForProject)

    const ctx: CachedContext = {
      mode: 'spec',
      entityKind,
      entityKey,
      projectKey,
      botName: entityName,
      runId: null,
      repo: repoInfo.repo,
      specs,
      coordinationItems,
      communicationSessions,
      ghGraph: ghRes.graph,
      ghStatus: ghRes.status,
      ghSyncedAt: ghRes.syncedAt,
      ghNote: ghRes.note,
      bundle,
      tokenResult,
      host,
      localHeadShas,
      availableRuns: runs,
      dashboard,
      fingerprint: getDbFingerprint(orchDbPath)
    }
    lastContext = ctx
    return ctx
  }

  async function buildRunContext(opts: {
    runId?: string
    forceRefresh?: boolean
  }): Promise<CachedContext> {
    const settings = await readPluginSettings(orca)
    const runs = listRunsSummary(orchDbPath)
    const selectedRunId =
      (opts.runId && runs.some((r) => r.id === opts.runId) ? opts.runId : null) ??
      runs.find((r) => r.taskCount > 0)?.id ??
      runs[0]?.id ??
      ''

    const [host] = await Promise.all([queryHostSnapshot(orca)])
    const asOf = Math.round(Date.now() / 1000)
    const bundle = loadRunsBundle(orchDbPath, selectedRunId ? [selectedRunId] : [])
    const coordWindows = buildCoordinatorWindows(bundle, asOf)
    const tokenResult = await collectWorkerTokens({
      dispatches: bundle.allDispatches,
      coordinatorWindows: coordWindows,
      allowRescan: opts.forceRefresh
    })

    rev++
    const freshness: SyncFreshness = {
      localAt: new Date().toISOString(),
      localAvailable: bundle.available,
      localNote: [bundle.note, host.note].filter(Boolean).join(' · '),
      tokensAt: tokenResult.collectedAt,
      tokenCoveragePct: tokenResult.coveragePct,
      tokenCacheHits: tokenResult.cacheHits,
      tokenTotalSessions: tokenResult.totalSessions,
      githubStatus: 'none',
      githubSyncedAt: null,
      githubNote: '底层 Run 视角（无 GitHub 映射）',
      watching: watcher.isWatching(),
      rev
    }

    const dashboard = projectRunDashboard({
      runId: selectedRunId,
      bundle,
      tokenResult,
      host,
      availableRuns: runs,
      settings,
      freshness,
      nowSec: asOf
    })

    const ctx: CachedContext = {
      mode: 'run',
      entityKind: 'bot',
      entityKey: null,
      projectKey: null,
      botName: null,
      runId: selectedRunId,
      repo: null,
      specs: [],
      coordinationItems: [],
      communicationSessions: [],
      ghGraph: null,
      ghStatus: 'none',
      ghSyncedAt: null,
      ghNote: freshness.githubNote,
      bundle,
      tokenResult,
      host,
      localHeadShas: new Map(),
      availableRuns: runs,
      dashboard,
      fingerprint: getDbFingerprint(orchDbPath)
    }
    lastContext = ctx
    return ctx
  }

  async function rebuildAfterGithubUpdate(freshGraph: GhRepoGraph): Promise<void> {
    if (!lastContext || lastContext.mode !== 'spec') return
    const prev = lastContext
    const settings = await readPluginSettings(orca)
    const localHeadShas = await readLocalHeadShas(
      prev.host.workspaces,
      extractOpenPrBranches(freshGraph),
      deps?.gitRunner
    )
    rev++
    const freshness: SyncFreshness = {
      ...prev.dashboard.freshness,
      githubStatus: 'live',
      githubSyncedAt: freshGraph.syncedAt,
      githubNote: `后台已同步 ${Object.keys(freshGraph.parents).length} 张母票 / ${freshGraph.openPrs.length} 个 Open PR`,
      watching: watcher.isWatching(),
      rev
    }
    const nextDash = projectSpecDashboard({
      botName: prev.botName ?? '',
      repo: prev.repo,
      specs: prev.specs,
      coordinationItems: prev.coordinationItems,
      ghGraph: freshGraph,
      bundle: prev.bundle,
      tokenResult: prev.tokenResult,
      host: prev.host,
      localHeadShas,
      availableRuns: prev.availableRuns,
      settings,
      freshness,
      nowSec: prev.dashboard.asOf ?? Math.round(Date.now() / 1000)
    })
    decorateSpecDashboard(
      nextDash,
      prev.entityKind,
      prev.projectKey,
      prev.communicationSessions,
      prev.dashboard.emptyMessage
    )
    lastContext = {
      ...prev,
      ghGraph: freshGraph,
      ghStatus: 'live',
      ghSyncedAt: freshGraph.syncedAt,
      ghNote: freshness.githubNote,
      localHeadShas,
      dashboard: nextDash
    }
    postSafe(computeSyncPatch(prev.dashboard, nextDash, rev))
  }

  async function runFastTrackTick(forceHostRefresh: boolean): Promise<void> {
    if (syncInFlight || disposed || !lastContext || activePanels.size === 0) return
    syncInFlight = true
    try {
      const prev = lastContext
      const fp = getDbFingerprint(orchDbPath)
      if (!forceHostRefresh && fp !== null && fp === prev.fingerprint) {
        return
      }
      if (prev.mode === 'spec') {
        // Re-discover specs/communication sessions so new project runs or sessions surface promptly.
        const ctx = await buildSpecContext({
          entityKind: prev.entityKind,
          botName: prev.botName ?? undefined,
          projectKey: prev.projectKey ?? undefined,
          forceRefresh: false,
          allowBackgroundGh: false
        })
        const commChanged =
          JSON.stringify(prev.dashboard.communicationSessions ?? []) !==
          JSON.stringify(ctx.dashboard.communicationSessions ?? [])
        postSafe(
          commChanged
            ? { rev, freshness: ctx.dashboard.freshness, reloadRequired: true }
            : computeSyncPatch(prev.dashboard, ctx.dashboard, rev)
        )
        return
      }
      const settings = await readPluginSettings(orca)
      const host = await queryHostSnapshot(orca)
      const runs = listRunsSummary(orchDbPath)
      const targetRunIds = prev.runId ? [prev.runId] : []
      const asOf = Math.round(Date.now() / 1000)
      const bundle = loadRunsBundle(orchDbPath, targetRunIds)
      const coordWindows = buildCoordinatorWindows(bundle, asOf)
      const tokenResult = await collectWorkerTokens({
        dispatches: bundle.allDispatches,
        coordinatorWindows: coordWindows,
        allowRescan: false
      })
      const localHeadShas = new Map<string, string>()

      rev++
      const freshness: SyncFreshness = {
        localAt: new Date().toISOString(),
        localAvailable: bundle.available,
        localNote: [bundle.note, host.note].filter(Boolean).join(' · '),
        tokensAt: tokenResult.collectedAt,
        tokenCoveragePct: tokenResult.coveragePct,
        tokenCacheHits: tokenResult.cacheHits,
        tokenTotalSessions: tokenResult.totalSessions,
        githubStatus: prev.ghStatus,
        githubSyncedAt: prev.ghSyncedAt,
        githubNote: prev.ghNote,
        watching: watcher.isWatching(),
        rev
      }

      const nextDash = projectRunDashboard({
        runId: prev.runId ?? '',
        bundle,
        tokenResult,
        host,
        availableRuns: runs,
        settings,
        freshness,
        nowSec: asOf
      })

      lastContext = {
        ...prev,
        bundle,
        tokenResult,
        host,
        localHeadShas,
        availableRuns: runs,
        dashboard: nextDash,
        fingerprint: fp
      }
      postSafe(computeSyncPatch(prev.dashboard, nextDash, rev))
    } finally {
      syncInFlight = false
    }
  }

  // Host event subscriptions (fast track trigger)
  const onHostEvent = () => {
    if (disposed || activePanels.size === 0) return
    pendingHostTrigger = true
    watcher.triggerNow()
  }
  disposables.push(orca.events.on('agent.status.changed', onHostEvent))
  disposables.push(orca.events.on('workspace.created', onHostEvent))
  disposables.push(orca.events.on('workspace.removed', onHostEvent))
  disposables.push(orca.events.on('workspace.changed', onHostEvent))

  // RPC handlers
  disposables.push(
    orca.panels.handle('panel.hello', (input, ctx) => {
      const surface = input?.surface === 'editor' ? 'editor' : ctx?.panel?.surface === 'editor' ? 'editor' : 'panel'
      const panelId = ctx?.panel?.id ?? `panel-${activePanels.size + 1}`
      if (!activePanels.has(panelId)) {
        panelEpochs.set(panelId, (panelEpochs.get(panelId) ?? 0) + 1)
      }
      activePanels.set(panelId, { surface, lastSeenAt: Date.now() })
      ensureWatching()
      const pendingFocus = surface === 'editor' ? navigator.consumePendingFocus() : null
      return { ok: true as const, panelId, rev, pendingFocus }
    })
  )

  disposables.push(
    orca.panels.handle('panel.bye', (_input, ctx) => {
      const panelId = ctx?.panel?.id
      if (panelId) {
        activePanels.delete(panelId)
        panelEpochs.set(panelId, (panelEpochs.get(panelId) ?? 0) + 1)
      } else {
        activePanels.clear()
        panelEpochs.clear()
        allPanelsEpoch += 1
      }
      forgetPanelBindings(panelId)
      if (activePanels.size === 0) scheduleIdleTeardown()
      return { ok: true as const }
    })
  )

  disposables.push(
    orca.panels.handle('projects.list', async (): Promise<ProjectsListResponse> => {
      const settings = await readPluginSettings(orca)
      const bots = await listBots(cli)
      cachedBots = bots
      await ensureDiscoveryData(false)
      const runs = listRunsSummary(orchDbPath)
      const runLookup = makeRunLookup(runs)

      const entries: ProjectEntry[] = []
      for (const bot of bots) {
        const items = await listBotItems(bot.name, cli)
        cachedItemsByBot.set(bot.name, items)
        const disc = discoverBotSpecs(bot, items, runLookup, settings)
        const activeRunCount = disc.specs.filter((s) => Boolean(s.currentRunId)).length
        entries.push({
          kind: 'bot',
          botId: bot.id,
          projectKey: null,
          name: bot.name,
          repo: disc.repoInfo.repo,
          githubMode: disc.repoInfo.githubMode,
          repoSource: disc.repoInfo.source,
          paused: Boolean(bot.paused),
          activeRunCount,
          activeItemCount: items.length
        })
      }

      entries.sort((a, b) => {
        const scoreA = (a.githubMode === 'repo' ? 100 : 0) + a.activeRunCount * 10 + a.activeItemCount
        const scoreB = (b.githubMode === 'repo' ? 100 : 0) + b.activeRunCount * 10 + b.activeItemCount
        return scoreB - scoreA
      })
      const defaultEntry = entries[0] ?? null
      const projects = buildProjectEntries({
        repos: cachedRepos,
        agents: cachedAgents,
        runs,
        nowMs: Date.now()
      })

      return {
        bots: entries,
        projects,
        defaultBotName: defaultEntry?.name ?? null,
        defaultProjectKey: projects[0]?.projectKey ?? null,
        runsCount: runs.length,
        recentRuns: runs.slice(0, 40)
      }
    })
  )

  disposables.push(
    orca.panels.handle('dashboard.load', async (input): Promise<DashboardPayload> => {
      if (input?.mode === 'run') {
        const ctx = await buildRunContext({
          runId: input.runId,
          forceRefresh: Boolean(input.forceRefresh)
        })
        return ctx.dashboard
      }
      const ctx = await buildSpecContext({
        entityKind: input?.entityKind,
        botName: input?.botName,
        projectKey: input?.projectKey,
        forceRefresh: Boolean(input?.forceRefresh),
        allowBackgroundGh: true
      })
      return ctx.dashboard
    })
  )

  disposables.push(
    orca.panels.handle('timeline.load', async (input): Promise<TimelinePayload> => {
      const settings = await readPluginSettings(orca)
      const range =
        input?.range === '1h' || input?.range === '7d' || input?.range === '30d' ? input.range : 'all'
      const runId = input?.runId ? String(input.runId) : null
      const entityKind: EntityKind =
        input?.entityKind === 'project' || (Boolean(input?.projectKey) && !input?.botName) ? 'project' : 'bot'
      const projectKey = input?.projectKey ?? null
      const ctx = runId
        ? lastContext && lastContext.mode === 'run' && lastContext.runId === runId
          ? lastContext
          : await buildRunContext({ runId })
        : lastContext &&
            lastContext.mode === 'spec' &&
            lastContext.entityKind === entityKind &&
            (entityKind === 'project'
              ? lastContext.projectKey === projectKey
              : !input?.botName || lastContext.botName === input.botName)
          ? lastContext
          : await buildSpecContext({
              entityKind,
              botName: input?.botName,
              projectKey: projectKey ?? undefined,
              allowBackgroundGh: false
            })
      return projectTimeline({
        dashboard: ctx.dashboard,
        bundle: ctx.bundle,
        tokenResult: ctx.tokenResult,
        ghGraph: ctx.ghGraph,
        settings,
        range,
        runId,
        nowSec: ctx.dashboard.asOf ?? Date.now() / 1000
      })
    })
  )

  disposables.push(
    orca.panels.handle('overview.load', async (input): Promise<OverviewPayload> => {
      const settings = await readPluginSettings(orca)
      const range: TimelineRange =
        input?.range === '1h' || input?.range === '7d' || input?.range === '30d' ? input.range : 'all'
      const entityKind: EntityKind =
        input?.entityKind === 'project' || (Boolean(input?.projectKey) && !input?.botName) ? 'project' : 'bot'
      const projectKey = input?.projectKey ?? null
      const botName = input?.botName
      const ctx =
        !input?.forceRefresh &&
        lastContext &&
        lastContext.mode === 'spec' &&
        lastContext.entityKind === entityKind &&
        (entityKind === 'project'
          ? lastContext.projectKey === projectKey
          : !botName || lastContext.botName === botName)
          ? lastContext
          : await buildSpecContext({
              entityKind,
              botName,
              projectKey: projectKey ?? undefined,
              forceRefresh: Boolean(input?.forceRefresh),
              allowBackgroundGh: false
            })
      return buildOverview({
        dashboard: ctx.dashboard,
        bundle: ctx.bundle,
        tokenResult: ctx.tokenResult,
        ghGraph: ctx.ghGraph,
        settings,
        range,
        timezone: input?.timezone ?? null,
        entityKind,
        nowSec: ctx.dashboard.asOf ?? Math.round(Date.now() / 1000)
      })
    })
  )

  disposables.push(
    orca.panels.handle('comparison.load', async (input): Promise<ComparisonPayload> => {
      const settings = await readPluginSettings(orca)
      const entityKind: EntityKind =
        input?.entityKind === 'project' || (Boolean(input?.projectKey) && !input?.botName) ? 'project' : 'bot'
      const projectKey = input?.projectKey ?? null
      const botName = input?.botName
      const ctx =
        !input?.forceRefresh &&
        lastContext &&
        lastContext.mode === 'spec' &&
        lastContext.entityKind === entityKind &&
        (entityKind === 'project'
          ? lastContext.projectKey === projectKey
          : !botName || lastContext.botName === botName)
          ? lastContext
          : await buildSpecContext({
              entityKind,
              botName,
              projectKey: projectKey ?? undefined,
              forceRefresh: Boolean(input?.forceRefresh),
              allowBackgroundGh: false
            })
      const reworkRegex = compileReworkRegex(settings.reworkPattern)
      const nowSec = ctx.dashboard.asOf ?? Math.round(Date.now() / 1000)
      const tasks: ComparisonTaskInput[] = []
      const seenTasks = new Set<string>()
      const scopeSessionIds = new Set<string>()
      for (const spec of ctx.dashboard.specs) {
        const runIds = [spec.currentRunId, ...spec.historicalRunIds].filter((x): x is string => Boolean(x))
        const specTasks = runIds.flatMap((rid) => ctx.bundle.tasksByRun.get(rid) ?? [])
        const qualityByTask = projectTaskQuality({
          lane: spec,
          tasks: specTasks,
          bundle: ctx.bundle,
          tokenResult: ctx.tokenResult,
          ghGraph: ctx.ghGraph,
          settings
        })
        for (const rid of runIds) {
          for (const task of ctx.bundle.tasksByRun.get(rid) ?? []) {
            if (!task.id) continue
            const taskKey = `${rid}::${task.id}`
            if (seenTasks.has(taskKey)) continue
            seenTasks.add(taskKey)
            const ds = (ctx.bundle.dispatchesByTask.get(task.id) ?? []).filter(
              (d) => Boolean(d.dispatchId) && (!d.runId || d.runId === rid)
            )
            const turnsByDispatch = new Map<string, number>()
            let turns = 0
            for (const d of ds) {
              const metric = ctx.tokenResult.byDispatch.get(d.dispatchId)
              if (!metric) continue
              turnsByDispatch.set(d.dispatchId, metric.usage.turns)
              turns += metric.usage.turns
            }
            const cls = classifyStep({
              title: task.title,
              status: task.status,
              dispatches: ds,
              turns,
              turnsByDispatch,
              reworkRegex,
              highTurnsThreshold: settings.highTurnsThreshold
            })
            const dispatchClassById = new Map(cls.dispatchClasses.map((c) => [c.dispatchId, c]))
            const dispatches = ds.map((d) => {
              const metric = ctx.tokenResult.byDispatch.get(d.dispatchId)
              if (metric?.sessionId) scopeSessionIds.add(metric.sessionId)
              const dc = dispatchClassById.get(d.dispatchId)
              const tokenDetail: 'events' | 'summary_only' | 'missing' =
                !metric || metric.detail === 'missing' || metric.provenance === 'unknown_missing'
                  ? 'missing'
                  : metric.detail === 'summary_only' || !Array.isArray(metric.events)
                    ? 'summary_only'
                    : 'events'
              const tokenEvents =
                tokenDetail === 'events'
                  ? (metric?.events ?? []).map((ev) => ({
                      key: ev.key ?? null,
                      t: ev.t,
                      input: ev.input,
                      output: ev.output,
                      cacheRead: ev.cacheRead,
                      cacheWrite: ev.cacheWrite
                    }))
                  : []
              return {
                dispatchId: d.dispatchId,
                startTs: d.startTs,
                endTs: d.endTs,
                status: d.status,
                model: metric?.model || metric?.usage?.primaryModel || d.dockModel || null,
                agent: metric?.provider && metric.provider !== 'unknown' ? metric.provider : null,
                isRework: Boolean(dc?.isRework),
                retryOrFollowUp: Boolean(d.retryOfDispatchId || d.followUpOfDispatchId),
                workload: dc?.workload ?? 'unknown',
                tokenDetail,
                tokenEvents,
                eventSessionKey: metric?.sessionId ?? null,
                summaryTotal: tokenDetail === 'summary_only' ? metric?.usage?.total ?? null : null
              }
            })
            const qp = qualityByTask.get(taskKey)
            tasks.push({
              taskKey,
              runId: rid,
              taskId: task.id,
              title: task.title || task.id,
              status: task.status,
              depsCount: task.deps.length,
              taskType: cls.category,
              isRework: cls.isRework,
              qualityUnit: qp
                ? {
                    key: qp.unitKey,
                    firstResult: qp.firstResult,
                    firstPass: qp.firstPass,
                    reopened: qp.reopened,
                    reopenNote: qp.reopenNote
                  }
                : null,
              dispatches,
              statsVersion: task.statsVersion ?? null
            })
          }
        }
      }
      let pendingTokens = 0
      let pendingEvents = 0
      const seenPending = new Set<string>()
      for (const ev of ctx.tokenResult.pending ?? []) {
        if (!scopeSessionIds.has(ev.sessionId)) continue
        const key = `${ev.sessionId}:${ev.key ?? ''}`
        if (seenPending.has(key)) continue
        seenPending.add(key)
        pendingTokens += ev.input + ev.output + ev.cacheRead + ev.cacheWrite
        pendingEvents++
      }
      const entityName =
        entityKind === 'project'
          ? ctx.dashboard.projectKey || ctx.projectKey || '当前项目'
          : ctx.dashboard.botName || ctx.botName || '当前 Bot'
      return buildComparison({
        groupA: input.groupA,
        groupB: input.groupB,
        tasks,
        nowSec,
        projectKey: ctx.dashboard.projectKey ?? ctx.projectKey ?? null,
        projectLabel: `${entityKind === 'project' ? '项目' : 'Bot'} ${entityName}`,
        timezone: input?.timezone ?? null,
        pendingTokens,
        pendingEvents
      })
    })
  )

  disposables.push(
    orca.panels.handle('requirement.detail', async (input): Promise<RequirementDetailPayload> => {
      const specKey = typeof input?.specKey === 'string' ? input.specKey.trim() : ''
      if (!specKey) {
        const err = new Error('缺少需求标识 specKey') as Error & { code: string }
        err.code = 'invalid_params'
        throw err
      }
      const settings = await readPluginSettings(orca)
      const entityKind: EntityKind =
        input?.entityKind === 'project' || (Boolean(input?.projectKey) && !input?.botName) ? 'project' : 'bot'
      const projectKey = input?.projectKey ?? null
      const botName = input?.botName
      const ctx =
        lastContext &&
        lastContext.mode === 'spec' &&
        lastContext.entityKind === entityKind &&
        (entityKind === 'project'
          ? lastContext.projectKey === projectKey
          : !botName || lastContext.botName === botName)
          ? lastContext
          : await buildSpecContext({
              entityKind,
              botName,
              projectKey: projectKey ?? undefined,
              allowBackgroundGh: false
            })
      const analyses = await analysisChat.list()
      return buildRequirementDetail({
        dashboard: ctx.dashboard,
        bundle: ctx.bundle,
        tokenResult: ctx.tokenResult,
        ghGraph: ctx.ghGraph,
        settings,
        specKey,
        entityKind,
        botName: input?.botName ?? ctx.botName,
        projectKey: input?.projectKey ?? ctx.projectKey,
        timezone: input?.timezone ?? null,
        nowSec: ctx.dashboard.asOf ?? Math.round(Date.now() / 1000),
        analyses: analyses.records
      })
    })
  )

  disposables.push(
    orca.panels.handle('spec.steps', async (input): Promise<SpecStepsPayload> => {
      const settings = await readPluginSettings(orca)
      if (input.mode === 'run' || input.specKey.startsWith('run:')) {
        const rid = input.runId ?? input.specKey.replace(/^run:/, '')
        const ctx = lastContext && lastContext.mode === 'run' && lastContext.runId === rid
          ? lastContext
          : await buildRunContext({ runId: rid })
        return projectSpecSteps({
          specKey: input.specKey,
          scope: 'current',
          parentIssueNumber: null,
          currentRunId: rid,
          historicalRunIds: [],
          issueNumber: null,
          subIssueNums: new Set(),
          prToSubIssues: new Map(),
          bundle: ctx.bundle,
          tokenResult: ctx.tokenResult,
          host: ctx.host,
          settings
        })
      }

      const entityKind: EntityKind =
        input.entityKind === 'project' || (Boolean(input.projectKey) && !input.botName) ? 'project' : 'bot'
      const projectKey = input.projectKey ?? null
      const ctx =
        lastContext &&
        lastContext.mode === 'spec' &&
        lastContext.entityKind === entityKind &&
        (entityKind === 'project'
          ? lastContext.projectKey === projectKey
          : !input.botName || lastContext.botName === input.botName)
          ? lastContext
          : await buildSpecContext({
              entityKind,
              botName: input.botName ?? undefined,
              projectKey: projectKey ?? undefined,
              allowBackgroundGh: false
            })
      const spec = ctx.specs.find((s) => s.specKey === input.specKey)
      if (!spec) {
        return {
          specKey: input.specKey,
          scope: input.scope,
          runIds: [],
          activeRunId: null,
          availableHistoryRuns: [],
          issueNumber: input.issueNumber ?? null,
          nodes: [],
          edges: [],
          externalIn: [],
          externalOut: [],
          hasCycle: false,
          emptyReason: '未找到对应的 Spec 泳道'
        }
      }

      const parentGraph =
        spec.parentIssueNumber !== null && ctx.ghGraph
          ? (ctx.ghGraph.parents[String(spec.parentIssueNumber)] ?? null)
          : null
      const subIssueNums = new Set((parentGraph?.subIssues ?? []).map((s) => s.number))
      const prToSubIssues = new Map<number, number[]>()
      for (const sub of parentGraph?.subIssues ?? []) {
        for (const pr of sub.linkedPrs) {
          const arr = prToSubIssues.get(pr.number) ?? []
          if (!arr.includes(sub.number)) arr.push(sub.number)
          prToSubIssues.set(pr.number, arr)
        }
      }

      return projectSpecSteps({
        specKey: spec.specKey,
        scope: input.scope,
        parentIssueNumber: spec.parentIssueNumber,
        currentRunId: spec.currentRunId,
        historicalRunIds: spec.historicalRunIds,
        selectedHistoryRunId: input.historyRunId ?? null,
        issueNumber: input.issueNumber ?? null,
        subIssueNums,
        prToSubIssues,
        bundle: ctx.bundle,
        tokenResult: ctx.tokenResult,
        host: ctx.host,
        settings
      })
    })
  )

  disposables.push(
    orca.panels.handle('task.detail', async (input): Promise<TaskDetailPayload> => {
      const settings = await readPluginSettings(orca)
      const raw = loadTaskDetailRaw(orchDbPath, input.runId, input.taskId)
      if (!raw) {
        const err = new Error(`未找到任务详情：${input.runId} / ${input.taskId}`) as Error & { code: string }
        err.code = 'action_failed'
        throw err
      }

      const tokenResult =
        lastContext && lastContext.bundle.tasksByRun.has(input.runId)
          ? lastContext.tokenResult
          : await collectWorkerTokens({
              dispatches: raw.dispatches,
              coordinatorWindows: [],
              allowRescan: false
            })

      let aggIn = 0
      let aggOut = 0
      let aggCr = 0
      let aggCw = 0
      let aggTurns = 0
      const provSet = new Set<string>()
      const modelCounts = new Map<string, number>()
      const turnsByDispatch = new Map<string, number>()
      let classTurns = 0
      for (const d of raw.dispatches) {
        const m = tokenResult.byDispatch.get(d.dispatchId)
        const t = m?.usage.turns ?? 0
        turnsByDispatch.set(d.dispatchId, t)
        classTurns += t
      }
      const cls = classifyStep({
        title: raw.title,
        status: raw.status,
        dispatches: raw.dispatches,
        turns: classTurns,
        turnsByDispatch,
        reworkRegex: compileReworkRegex(settings.reworkPattern),
        highTurnsThreshold: settings.highTurnsThreshold
      })
      const classByDispatch = new Map(
        cls.dispatchClasses.filter((c) => c.dispatchId).map((c) => [c.dispatchId as string, c])
      )

      const dispatches: TaskDetailDispatch[] = raw.dispatches.map((d) => {
        const m = tokenResult.byDispatch.get(d.dispatchId)
        const u = m?.usage ?? emptyTokenBucket()
        const dc = classByDispatch.get(d.dispatchId)
        aggIn += u.input
        aggOut += u.output
        aggCr += u.cacheRead
        aggCw += u.cacheWrite
        aggTurns += u.turns
        if (m) provSet.add(m.provenance)
        if (u.primaryModel && u.turns > 0) {
          modelCounts.set(u.primaryModel, (modelCounts.get(u.primaryModel) ?? 0) + u.turns)
        }
        return {
          dispatchId: d.dispatchId,
          status: d.status,
          provider: m?.provider ?? 'unknown',
          model: m?.model ?? d.dockModel ?? 'unknown',
          provenance: m?.provenance ?? 'unknown_missing',
          dispatchedAt: d.dispatchedAt,
          completedAt: d.completedAt,
          durationSec: m?.durationSec ?? null,
          retryOf: d.retryOfDispatchId,
          followUpOf: d.followUpOfDispatchId,
          workload: dc?.workload ?? 'unknown',
          isRework: Boolean(dc?.isRework),
          reasonCode: dc?.reasonCode ?? 'unclassified',
          classificationReason: dc?.reason ?? '无法分类',
          signals: dc?.signals ?? [],
          tokens: u,
          lastFailure: d.lastFailure
        }
      })

      let primaryModel: string | null = null
      let bestW = 0
      for (const [m, w] of modelCounts) {
        if (w > bestW) {
          bestW = w
          primaryModel = m
        }
      }
      const denom = aggIn + aggCr
      const provenance =
        dispatches.length === 0
          ? 'unassigned'
          : provSet.has('exact_window_split')
            ? 'exact_window_split'
            : provSet.has('exact_exclusive')
              ? 'exact_exclusive'
              : 'unknown_missing'

      return {
        asOf: Math.floor(Date.now() / 1000),
        runId: raw.runId,
        taskId: raw.taskId,
        title: raw.title,
        status: raw.status,
        category: cls.category,
        isRework: cls.isRework,
        reworkReason: cls.reworkReason,
        workload: cls.workload,
        classificationBasis: cls.basis,
        specExcerpt: raw.spec,
        resultSubject: raw.resultSubject,
        resultBody: raw.resultBody,
        provenance,
        provenanceDetail: buildProvenanceDetail(provenance),
        tokens: {
          input: aggIn,
          output: aggOut,
          cacheRead: aggCr,
          cacheWrite: aggCw,
          total: aggIn + aggOut + aggCr + aggCw,
          nonCache: aggIn + aggOut + aggCw,
          turns: aggTurns,
          cacheHitRate: denom > 0 ? Math.round((aggCr / denom) * 1000) / 10 : 0,
          primaryModel
        },
        dispatches
      }
    })
  )

  disposables.push(
    orca.panels.handle('sync.refresh', async (input) => {
      const mode: ViewMode = input.mode ?? lastContext?.mode ?? 'spec'
      if (input.scope === 'local' && lastContext) {
        pendingHostTrigger = true
        await runFastTrackTick(true)
        return {
          ok: true,
          rev,
          freshness: lastContext.dashboard.freshness,
          message: '已刷新本地状态与 Token'
        }
      }
      const forceGh = input.scope === 'github' || input.scope === 'all'
      const entityKind: EntityKind =
        input.entityKind ?? (lastContext?.entityKind === 'project' ? 'project' : 'bot')
      const ctx =
        mode === 'run'
          ? await buildRunContext({ runId: input.runId ?? lastContext?.runId ?? undefined, forceRefresh: true })
          : await buildSpecContext({
              entityKind,
              botName: input.botName ?? lastContext?.botName ?? undefined,
              projectKey: input.projectKey ?? lastContext?.projectKey ?? undefined,
              forceRefresh: forceGh,
              allowBackgroundGh: false
            })
      postSafe({ rev, freshness: ctx.dashboard.freshness, reloadRequired: true })
      return {
        ok: true,
        rev,
        freshness: ctx.dashboard.freshness,
        message: forceGh ? '已执行本地与 GitHub 全量刷新' : '已刷新本地状态'
      }
    })
  )

  disposables.push(orca.panels.handle('nav.openTab', async (input) => navigator.openFullTab(orca, cli, input)))
  disposables.push(orca.panels.handle('nav.openTarget', async (input) => openReadOnlyTarget(orca, cli, input)))

  function collectTraceSources(tokenResult: TokenCollectionResult) {
    const sessionIds = new Set<string>()
    for (const metric of tokenResult.byDispatch.values()) {
      if (metric.sessionId) sessionIds.add(metric.sessionId)
    }
    for (const metric of tokenResult.byCoordinatorSessionRun.values()) {
      if (metric.sessionId) sessionIds.add(metric.sessionId)
    }
    return tailer.readTraceSources([...sessionIds])
  }

  async function resolveSnapshotContext(input: SnapshotCreateInput) {
    const timezone = input.timezone ?? null
    if (input.kind === 'selection') {
      const start = typeof input.windowStart === 'number' && Number.isFinite(input.windowStart) ? input.windowStart : null
      const end = typeof input.windowEnd === 'number' && Number.isFinite(input.windowEnd) ? input.windowEnd : null
      if (start === null || end === null || start >= end) {
        const err = new Error('时间选区需要有效的 windowStart 与 windowEnd，且起点必须早于终点') as Error & { code: string }
        err.code = 'invalid_params'
        throw err
      }
      const entityKind: EntityKind =
        input.entityKind === 'project' || (Boolean(input.projectKey) && !input.botName)
          ? 'project'
          : input.entityKind === 'bot'
            ? 'bot'
            : lastContext?.mode === 'spec'
              ? lastContext.entityKind
              : 'bot'
      const botName = input.botName ?? (entityKind === 'bot' ? lastContext?.botName ?? undefined : undefined)
      const projectKey =
        input.projectKey ??
        (entityKind === 'project' && lastContext?.mode === 'spec' ? lastContext.projectKey ?? undefined : undefined)
      const ctx = input.runId
        ? await buildRunContext({ runId: input.runId, forceRefresh: false })
        : await buildSpecContext({
            entityKind,
            botName,
            projectKey,
            forceRefresh: false,
            allowBackgroundGh: false
          })
      const settings = await readPluginSettings(orca)
      return buildSnapshotData({
        scope: {
          ...input,
          entityKind,
          botName: ctx.dashboard.botName ?? botName,
          projectKey: ctx.dashboard.projectKey ?? projectKey,
          timezone
        },
        dashboard: ctx.dashboard,
        bundle: ctx.bundle,
        tokenResult: ctx.tokenResult,
        ghGraph: ctx.ghGraph,
        settings,
        nowSec: ctx.dashboard.asOf ?? Math.round(Date.now() / 1000),
        traceSources: collectTraceSources(ctx.tokenResult)
      })
    }
    if (input.kind === 'requirement' || input.kind === 'project') {
      const entityKind: EntityKind =
        input.entityKind === 'project' || (Boolean(input.projectKey) && !input.botName)
          ? 'project'
          : input.entityKind === 'bot'
            ? 'bot'
            : lastContext?.mode === 'spec'
              ? lastContext.entityKind
              : 'bot'
      const botName = input.botName ?? (entityKind === 'bot' ? lastContext?.botName ?? undefined : undefined)
      const projectKey =
        input.projectKey ??
        (entityKind === 'project' && lastContext?.mode === 'spec' ? lastContext.projectKey ?? undefined : undefined)
      const ctx = await buildSpecContext({
        entityKind,
        botName,
        projectKey,
        forceRefresh: false,
        allowBackgroundGh: false
      })
      const settings = await readPluginSettings(orca)
      return buildSnapshotData({
        scope: { ...input, entityKind, botName: ctx.botName, projectKey: ctx.projectKey, timezone },
        dashboard: ctx.dashboard,
        bundle: ctx.bundle,
        tokenResult: ctx.tokenResult,
        ghGraph: ctx.ghGraph,
        settings,
        nowSec: ctx.dashboard.asOf ?? Math.round(Date.now() / 1000),
        traceSources: collectTraceSources(ctx.tokenResult)
      })
    }
    let runId = input.runId ?? null
    if (!runId && (input.kind === 'task' || input.kind === 'dispatch')) {
      const scanBundles = (bundle: LocalRunsBundle): string | null => {
        if (input.kind === 'task' && input.taskId) {
          for (const [rid, tasks] of bundle.tasksByRun) {
            if (tasks.some((t) => t.id === input.taskId)) return rid
          }
        }
        if (input.kind === 'dispatch' && input.dispatchId) {
          for (const [rid, list] of bundle.dispatchesByRun) {
            if (list.some((d) => d.dispatchId === input.dispatchId)) return rid
          }
        }
        return null
      }
      if (lastContext) runId = scanBundles(lastContext.bundle)
      if (!runId) {
        const allRuns = listRunsSummary(orchDbPath)
        const scanned = loadRunsBundle(orchDbPath, allRuns.map((r) => r.id))
        runId = scanBundles(scanned)
      }
    }
    if (!runId) {
      const err = new Error(
        input.kind === 'run' ? '选定 Run 范围需要 runId' : `未找到${input.kind === 'task' ? '任务' : '派发'}所属的 Run`
      ) as Error & { code: string }
      err.code = input.kind === 'run' ? 'invalid_params' : 'scope_not_found'
      throw err
    }
    const ctx = await buildRunContext({ runId, forceRefresh: false })
    const settings = await readPluginSettings(orca)
    return buildSnapshotData({
      scope: { ...input, entityKind: input.entityKind ?? ctx.dashboard.entityKind, botName: input.botName ?? ctx.dashboard.botName, projectKey: input.projectKey ?? ctx.dashboard.projectKey, timezone },
      dashboard: ctx.dashboard,
      bundle: ctx.bundle,
      tokenResult: ctx.tokenResult,
      ghGraph: ctx.ghGraph,
      settings,
      nowSec: ctx.dashboard.asOf ?? Math.round(Date.now() / 1000),
      traceSources: collectTraceSources(ctx.tokenResult)
    })
  }

  disposables.push(
    orca.panels.handle('snapshot.create', async (input, context) => {
      if (disposed) throw staleSnapshotCreateError()
      const guard = captureSnapshotCreateGuard(context)
      const built = await resolveSnapshotContext(input)
      // Closing/reopening the panel, rebuilding the index or disposing the Worker while this
      // request was awaiting context invalidates it before it can write data or a binding.
      ensureSnapshotCreateFresh(guard)
      // Authorization is never accepted from panel input or stored in the readable index.
      const created = persistSnapshot(snapshotIndexDir, built)
      if (guard.panel) rememberPanelBinding(created.meta.snapshotId, guard.panel, created.meta)
      return created
    })
  )
  const evidenceTrust = deps?.evidenceTrust ?? null
  // An explicit host/Worker trust port is authoritative: its denial is never bypassed by the
  // default creator-panel binding. Without one, the in-memory creator binding is the only port.
  const queryTrust = evidenceTrust ?? creatorPanelTrust
  disposables.push(
    orca.panels.handle('snapshot.query', async (input, context) => {
      const caller: SnapshotAccessCaller = {
        panelId: context?.panel?.id ?? null,
        surface: context?.panel?.surface ?? null,
        contributionId: context?.panel?.contributionId ?? null
      }
      return querySnapshot(snapshotIndexDir, input, {
        readTraceSources: (sessionIds) => tailer.readTraceSources(sessionIds),
        caller,
        verifyEvidenceAccess: (request) => queryTrust.verify(request)
      })
    })
  )
  disposables.push(
    orca.panels.handle('snapshot.report', async (input, context) => {
      const caller: SnapshotAccessCaller = {
        panelId: context?.panel?.id ?? null,
        surface: context?.panel?.surface ?? null,
        contributionId: context?.panel?.contributionId ?? null
      }
      return buildSnapshotReport(snapshotIndexDir, input, {
        readTraceSources: (sessionIds) => tailer.readTraceSources(sessionIds),
        caller,
        ...(evidenceTrust ? { verifyEvidenceAccess: (request) => evidenceTrust.verify(request) } : {})
      })
    })
  )
  disposables.push(orca.panels.handle('snapshot.status', async () => snapshotIndexStatus(snapshotIndexDir)))
  disposables.push(
    orca.panels.handle('snapshot.initialize', async () => {
      snapshotEpoch += 1
      forgetPanelBindings()
      return initializeSnapshotIndex(snapshotIndexDir)
    })
  )
  disposables.push(
    orca.panels.handle('snapshot.rebuild', async () => {
      snapshotEpoch += 1
      forgetPanelBindings()
      return rebuildSnapshotIndex(snapshotIndexDir)
    })
  )

  disposables.push(
    orca.panels.handle('analysis.chat.capabilities', async (input) => analysisChat.capabilities(input))
  )
  disposables.push(
    orca.panels.handle('analysis.prepare', async (input, context): Promise<AnalysisPrepareResult> => {
      const scopeInput = input?.scope
      if (!scopeInput || typeof scopeInput !== 'object') {
        const err = new Error('缺少分析范围 scope') as Error & { code: string }
        err.code = 'invalid_params'
        throw err
      }
      if (disposed) throw staleSnapshotCreateError()
      const guard = captureSnapshotCreateGuard(context)
      const built = await resolveSnapshotContext(scopeInput)
      ensureSnapshotCreateFresh(guard)
      const created = persistSnapshot(snapshotIndexDir, built)
      const snapshotId = created.meta.snapshotId
      const revision = created.meta.versions.revision
      const [summaryResp, tasksResp] = await Promise.all([
        querySnapshot(snapshotIndexDir, { snapshotId, revision, kind: 'summary' }),
        querySnapshot(snapshotIndexDir, { snapshotId, revision, kind: 'tasks' })
      ])
      const summaryTyped = summaryResp as SnapshotQueryResponse<SnapshotSummaryData>
      const tasksTyped = tasksResp as SnapshotQueryResponse<SnapshotTasksData>
      const summaryData = summaryTyped.data
      const tasksData = tasksTyped.data
      const rawQuestionType = typeof input.questionType === 'string' ? input.questionType.trim() : ''
      const questionType = (ANALYSIS_QUESTION_TYPES as readonly string[]).includes(rawQuestionType)
        ? (rawQuestionType as AnalysisPrepareResult['questionType'])
        : '综合复盘'
      const rawQuestion = typeof input.question === 'string' && input.question.trim() ? input.question.trim().slice(0, 2000) : null
      const tasks: SnapshotTaskItem[] = tasksData.tasks
      let selectionSummary = null
      if (created.meta.scope.kind === 'selection') {
        const selectionResp = (await querySnapshot(snapshotIndexDir, {
          snapshotId,
          revision,
          kind: 'selection',
          granularity: 'events'
        })) as SnapshotQueryResponse<SnapshotSelectionData>
        selectionSummary = selectionReportProjection(selectionResp.data)
      }
      const summary = buildAnalysisSummaryText({
        meta: created.meta,
        summary: summaryData,
        tasks,
        selection: selectionSummary
      })
      const now = Date.now()
      return {
        analysisId: `analysis-${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        snapshotId,
        revision,
        versions: created.meta.versions,
        scope: created.meta.scope,
        scopeLabel: created.meta.scope.label,
        asOf: created.meta.createdAt,
        asOfIso: created.meta.asOfIso,
        timezone: created.meta.tz,
        questionType,
        question: rawQuestion,
        prompt: buildDefaultAnalysisPrompt(questionType, rawQuestion, created.meta.scope.label),
        summary,
        missingCount: summaryData.missingReasons.length,
        createdAt: created.meta.createdAt
      }
    })
  )
  disposables.push(
    orca.panels.handle('analysis.components', async () => {
      const opts: { pluginRoot?: string; homeDir?: string; skillPaths?: string[] } = {
        homeDir: deps?.analysisHomeDir,
        skillPaths: deps?.analysisSkillPaths
      }
      if (deps?.analysisPluginRoot) opts.pluginRoot = deps.analysisPluginRoot
      return analyzeComponents(opts)
    })
  )
  disposables.push(orca.panels.handle('analysis.chat.start', async (input) => analysisChat.start(input)))
  disposables.push(orca.panels.handle('analysis.chat.wait', async (input) => analysisChat.wait(input)))
  disposables.push(orca.panels.handle('analysis.chat.replay', async (input) => analysisChat.replay(input)))
  disposables.push(orca.panels.handle('analysis.chat.list', async () => analysisChat.list()))
  disposables.push(
    orca.panels.handle('analysis.chat.read', async (input, context) =>
      analysisChat.readReply(input, { callerAttested: Boolean(validPluginPanel(context?.panel)) })
    )
  )
  disposables.push(
    orca.panels.handle('analysis.history.synthesize', async (input, context) =>
      analysisChat.synthesizeHistory(input, { callerAttested: Boolean(validPluginPanel(context?.panel)) })
    )
  )

  disposables.push(orca.panels.handle('settings.get', async () => readPluginSettings(orca)))
  disposables.push(
    orca.panels.handle('settings.update', async (input) => {
      if (input.botRepoMap !== undefined) {
        await orca.settings.set('botRepoMapJson', JSON.stringify(input.botRepoMap, null, 2)).catch(() => undefined)
      }
      if (input.reworkPattern !== undefined) {
        await orca.settings.set('reworkPattern', input.reworkPattern).catch(() => undefined)
      }
      if (input.highTurnsThreshold !== undefined) {
        await orca.settings.set('highTurnsThreshold', Math.max(10, Math.round(input.highTurnsThreshold))).catch(() => undefined)
      }
      if (input.githubRefreshIntervalMin !== undefined) {
        await orca.settings
          .set('githubRefreshIntervalMin', Math.max(1, Math.round(input.githubRefreshIntervalMin)))
          .catch(() => undefined)
      }
      return readPluginSettings(orca)
    })
  )

  disposables.push(
    orca.commands.register('spec-dag.openTab', async () => {
      const res = await navigator.openFullTab(orca, cli)
      return res.message
    })
  )

  orca.log('orca-spec-dag worker 已启动（三源自动联接 + 三速增量只读同步）')

  return {
    isWatching: () => watcher.isWatching(),
    activePanelCount: () => activePanels.size,
    dispose() {
      disposed = true
      snapshotEpoch += 1
      allPanelsEpoch += 1
      clearIdleTimer()
      watcher.stop()
      activePanels.clear()
      panelEpochs.clear()
      forgetPanelBindings()
      for (const d of disposables) {
        try {
          d.dispose()
        } catch {
          // ignore
        }
      }
      disposables.length = 0
    }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  if (activeRuntime) {
    activeRuntime.dispose()
    activeRuntime = null
  }
  activeRuntime = createWorkerRuntime(orca)
}

export function deactivate(): void {
  if (activeRuntime) {
    activeRuntime.dispose()
    activeRuntime = null
  }
}
