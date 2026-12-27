// Trusted worker entrypoint for orca-spec-dag (需求交付图).
// Orchestrates 3-source auto-discovery, 3-speed incremental sync (fast WAL watch,
// mid byte-offset JSONL tailer with L2 cache, slow GitHub GraphQL cache),
// read-only host navigation, and strict IPC byte budgets.

import { attributeItems, forSpec } from './attribution.ts'
import { buildCollaboration, activityOverlap, brief, buildReplay } from './collaboration.ts'
import { type CollaborationScope, type CollaborationRef } from './protocol_collaboration.ts'
import { projectRuns, readThreads, restrictedBundle } from './collaborationSource.ts'
import { hashId } from './traceUtils.mjs'
import { median, p90 } from './stats.mjs'
import { projectTaskQuality } from './quality.ts'
import { resolveSnapshotTimezone } from './snapshotCore.ts'
import { join } from 'node:path'
import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  buildBotFolderMap,
  createDefaultOrcaCliRunner,
  discoverBotSpecs,
  inferBotRepo,
  listAgents,
  listBotItems,
  openBotItems,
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
  itemRuns,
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
import { createPanelTransport } from './panelTransport.ts'
import { buildOverview } from './overview.ts'
import { buildComparison } from './comparison.mjs'
import { buildComparisonTaskInputs } from './comparisonInput.ts'
import { buildRequirementDetail } from './requirementDetail.ts'
import { provenanceDetail } from './provenance.ts'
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

  function noUsage(): TokenCollectionResult {
    return {
      byDispatch: new Map(),
      byCoordinatorSessionRun: new Map(),
      coveragePct: 0,
      cacheHits: 0,
      totalSessions: 0,
      collectedAt: ''
    }
  }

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
    for (const [id, entry] of linkedSequences) if (!panelId || entry.owner === panelId) linkedSequences.delete(id)
    for (const [id, entry] of diagnoses) if (!panelId || entry.owner.id === panelId) diagnoses.delete(id)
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
    const origins = itemRuns(orchDbPath)
    return {
      runsForItem: (uid: string) => origins.get(uid) ?? [],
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
    metadataOnly?: boolean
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

      const discoveredBot = discoverBotSpecs(targetBot, openBotItems(items), runLookup, settings)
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
    const rawBundle = loadRunsBundle(orchDbPath, targetRunIds)
    const directory = entityKind === 'bot'
      ? cachedItemsByBot.get(entityName) ?? []
      : [...cachedItemsByBot.values()].flat()
    // 无来源列的老项目仍按已核验的项目会话发现，不用跨 Bot 的链接覆盖项目账单。
    const bundle = entityKind === 'project' && !rawBundle.hasOriginColumn
      ? rawBundle : attributeItems(rawBundle, directory, specs, cachedWorktrees)
    const coordWindows = buildCoordinatorWindows(rawBundle, asOf)
    const tokenResult = opts.metadataOnly
      ? noUsage()
      : await collectWorkerTokens({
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
    if (!opts.metadataOnly) lastContext = ctx
    return ctx
  }

  async function buildRunContext(opts: {
    metadataOnly?: boolean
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
    const tokenResult = opts.metadataOnly
      ? noUsage()
      : await collectWorkerTokens({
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
    if (!opts.metadataOnly) lastContext = ctx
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
  const transport = createPanelTransport(orca)
  disposables.push(orca.panels.handle('panel.response.next', transport.next))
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
      transport.clear(panelId)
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
        const disc = discoverBotSpecs(bot, openBotItems(items), runLookup, settings)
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
          activeItemCount: openBotItems(items).length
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
    transport.handle('dashboard.load', async (input): Promise<DashboardPayload> => {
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
    transport.handle('timeline.load', async (input): Promise<TimelinePayload> => {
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
    transport.handle('overview.load', async (input): Promise<OverviewPayload> => {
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
    transport.handle('comparison.load', async (input, context): Promise<ComparisonPayload> => {
      if (input.collaboration) {
        const data = getDiagnosis(input.collaboration.version, context.panel)
        if (!data.findings.some((f) => f.id === input.collaboration!.finding)) throw new Error('无法核对原发现')
        const { ctx, bundle, summary, settings } = data
        const { tasks, pendingTokens, pendingEvents } = buildComparisonTaskInputs({
          dashboard: ctx.dashboard,
          bundle,
          tokenResult: ctx.tokenResult,
          ghGraph: ctx.ghGraph,
          settings
        })
        const result = buildComparison({
          groupA: input.groupA,
          groupB: input.groupB,
          tasks,
          pendingTokens,
          pendingEvents,
          nowSec: summary.asOf,
          projectKey: ctx.projectKey,
          projectLabel: '当前诊断对象的历史样本',
          timezone: summary.timezone
        })
        for (const group of [result.groups.A, result.groups.B]) {
          const intervals = group.samples.flatMap((sample) => {
            if (!sample.qualityCounted) return []
            const ready = bundle.tasksByRun.get(sample.runId)?.find((t) => t.id === sample.taskId)?.readyAt
            const first = bundle.dispatchesByTask.get(sample.taskId)?.find((d) => d.runId === sample.runId)?.startTs
            if (
              ready == null ||
              first == null ||
              ready > first ||
              first < (group.windowStart ?? 0) ||
              first >= (group.windowEnd ?? summary.asOf)
            )
              return []
            return [first - ready]
          })
          group.readyWait = { count: intervals.length, median: median(intervals), p90: p90(intervals) }
        }
        return result
      }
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
      const nowSec = ctx.dashboard.asOf ?? Math.round(Date.now() / 1000)
      const { tasks, pendingTokens, pendingEvents } = buildComparisonTaskInputs({
        dashboard: ctx.dashboard,
        bundle: ctx.bundle,
        tokenResult: ctx.tokenResult,
        ghGraph: ctx.ghGraph,
        settings
      })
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
    transport.handle('requirement.detail', async (input): Promise<RequirementDetailPayload> => {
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
    transport.handle('spec.steps', async (input): Promise<SpecStepsPayload> => {
      const settings = await readPluginSettings(orca)
      if (input.mode === 'run' || input.specKey.startsWith('run:')) {
        if (input.slotNodeId !== undefined) throw new Error('单 Run 不存在未匹配子票分组')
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

      let slotTaskIds: Set<string> | undefined
      if (input.slotNodeId !== undefined) {
        const slot = ctx.dashboard.specs.find(s => s.specKey === spec.specKey)?.nodes
          .find(n => n.isSpecLevelSlot && n.id === input.slotNodeId)
        if (!slot?.taskIds || input.issueNumber != null) throw new Error('未匹配子票分组已变化，请刷新')
        slotTaskIds = new Set(slot.taskIds)
      }
      return projectSpecSteps({
        slotTaskIds,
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
    transport.handle('task.detail', async (input): Promise<TaskDetailPayload> => {
      const settings = await readPluginSettings(orca)
      const raw = loadTaskDetailRaw(orchDbPath, input.runId, input.taskId)
      if (!raw) {
        const err = new Error(`未找到任务详情：${input.runId} / ${input.taskId}`) as Error & { code: string }
        err.code = 'action_failed'
        throw err
      }

      if (input.specKey && !input.specKey.startsWith('run:')) {
        const ctx = lastContext?.mode === 'spec' &&
            (!input.botName || lastContext.botName === input.botName) &&
            (!input.projectKey || lastContext.projectKey === input.projectKey)
          ? lastContext : await buildSpecContext({ botName: input.botName, projectKey: input.projectKey })
        const view = forSpec(ctx.bundle, input.specKey)
        if (!ctx.specs.some(s => s.specKey === input.specKey && [s.currentRunId, ...s.historicalRunIds].includes(input.runId)) ||
            !view.tasksByRun.get(input.runId)?.some(t => t.id === input.taskId)) {
          throw new Error('该任务不在当前需求范围内，请刷新')
        }
        raw.dispatches = view.dispatchesByTask.get(input.taskId) ?? []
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
          attribution: d.attribution,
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
        provenanceDetail: provenanceDetail(provenance),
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

  // Only the creating panel can resolve a diagnosis. No prompt or log bodies in this cache.
  async function diagnose(scope: CollaborationScope) {
    const settings = await readPluginSettings(orca)
    const entityKind = scope.entityKind ?? (scope.projectKey ? 'project' : 'bot')
    const cached = lastContext
    const ctx = scope.runId
      ? cached?.bundle.runs.has(scope.runId)
        ? cached
        : await buildRunContext({ runId: scope.runId, metadataOnly: true })
      : cached?.mode === 'spec' &&
          cached.entityKind === entityKind &&
          (entityKind === 'project'
            ? scope.projectKey === cached.projectKey
            : !scope.botName || scope.botName === cached.botName)
        ? cached
        : await buildSpecContext({ ...scope, entityKind, allowBackgroundGh: false, metadataOnly: true })
    if (
      scope.runId
        ? !ctx.bundle.runs.has(scope.runId)
        : entityKind === 'project'
          ? !scope.projectKey || ctx.projectKey !== scope.projectKey
          : scope.botName && ctx.botName !== scope.botName
    )
      throw new Error('分析对象已失效，请重选范围')
    const extra =
      entityKind === 'project' && scope.projectKey && !scope.runId ? projectRuns(orchDbPath, scope.projectKey) : []
    const ids = scope.runId ? [scope.runId] : [...new Set([...ctx.bundle.runs.keys(), ...(extra ?? [])])]
    const excludedSessions = new Set(await analysisChat.sessionIds())
    const frozenAt = Date.now()
    let bundle = scope.specKey ? forSpec(ctx.bundle, scope.specKey) : ctx.bundle
    if (scope.runId) {
      bundle = loadRunsBundle(orchDbPath, ids)
    } else if (entityKind === 'project' && extra?.length) {
      // 额外 Run 只用于项目分母，不得使已被剔除的派发重回需求样本。
      const full = loadRunsBundle(orchDbPath, ids)
      const kept = new Set(bundle.allDispatches.map(d => d.dispatchId))
      for (const d of full.allDispatches) if (!ctx.bundle.runs.has(d.runId)) kept.add(d.dispatchId)
      bundle = restrictedBundle({ ...full, mixedRuns: bundle.mixedRuns }, kept, new Set(ids))
    }
    const threads = readThreads(orchDbPath, ids)
    const nowSec = frozenAt / 1000
    const frozenScope = { ...scope, entityKind }
    const model = buildCollaboration({
      scope: frozenScope,
      dashboard: ctx.dashboard,
      bundle,
      settings,
      tokenResult: ctx.tokenResult,
      nowSec,
      excludedSessions,
      threads
    })
    if (!extra) model.summary.denominator = null
    const selectedIds = new Set(model.dispatches.map(d => d.dispatchId))
    const subset = restrictedBundle(bundle, selectedIds)
    const units = new Map<string, string>()
    for (const lane of ctx.dashboard.specs) {
      if (scope.specKey && lane.specKey !== scope.specKey) continue
      const laneBundle = restrictedBundle(forSpec(bundle, lane.specKey), selectedIds)
      const taskList = [lane.currentRunId, ...lane.historicalRunIds].flatMap((r) =>
        r ? (laneBundle.tasksByRun.get(r) ?? []) : []
      )
      if (!taskList.length) continue
      const quality = projectTaskQuality({
        lane,
        tasks: taskList,
        bundle: laneBundle,
        settings,
        ghGraph: ctx.ghGraph,
        tokenResult: ctx.tokenResult
      })
      for (const u of quality.values()) units.set(u.unitKey, u.firstPass)
    }
    const quality = {
      total: units.size,
      known: [...units.values()].filter((v) => v !== 'excluded').length,
      passed: [...units.values()].filter((v) => v === 'passed').length
    }
    const summary = {
      ...model.summary,
      quality,
      timezone: resolveSnapshotTimezone(scope.timezone),
      rules: 'collaboration-v2',
      dataAt: ctx.tokenResult.collectedAt || null,
      version: 'collab-' + hashId(frozenAt + '-' + Math.random())
    }
    return { summary, findings: model.findings, scope: frozenScope, ctx, bundle: subset, settings, frozenAt }
  }

  type Diagnosis = Awaited<ReturnType<typeof diagnose>>
  const pendingDiagnosis = new Map<string, Promise<Diagnosis>>()
  const linkedSequences = new Map<
    string,
    {
      owner: string
      version: string
      core: import('./protocol.ts').SnapshotSequenceCore
      activity: ReturnType<typeof activityOverlap>
    }
  >()
  const diagnoses = new Map<string, { owner: ValidPluginPanel; data: Diagnosis; key: string }>()
  function getDiagnosis(version: string, panel: unknown) {
    const entry = diagnoses.get(version)
    const caller = validPluginPanel(panel)
    if (
      disposed ||
      !entry ||
      !caller ||
      caller.id !== entry.owner.id ||
      caller.surface !== entry.owner.surface ||
      caller.contributionId !== entry.owner.contributionId
    )
      throw new Error('诊断版本已失效或不属于当前面板，请重新诊断')
    return entry.data
  }

  disposables.push(
    transport.handle('collaboration.load', async (input, context) => {
      const guard = captureSnapshotCreateGuard(context)
      if (!guard.panel) throw new Error('无法核验当前面板')
      const id = JSON.stringify([guard, { ...input, forceRefresh: undefined }, rev])
      if (!input.forceRefresh) {
        for (const entry of [...diagnoses.values()].reverse()) {
          if (entry.key === id && Date.now() - entry.data.frozenAt < 3000) return entry.data.summary
        }
      }
      const job = pendingDiagnosis.get(id) ?? diagnose(input)
      pendingDiagnosis.set(id, job)
      try {
        const data = await job
        ensureSnapshotCreateFresh(guard)
        diagnoses.set(data.summary.version, {
          owner: guard.panel,
          data,
          key: JSON.stringify([guard, { ...input, forceRefresh: undefined }, rev])
        })
        while (diagnoses.size > 12) diagnoses.delete(diagnoses.keys().next().value!)
        return data.summary
      } finally {
        pendingDiagnosis.delete(id)
      }
    })
  )

  disposables.push(
    transport.handle('collaboration.replay', async (input, context) => {
      const { bundle, summary, findings } = getDiagnosis(input.version, context.panel)
      return buildReplay(bundle, summary, findings)
    })
  )

  disposables.push(
    transport.handle('collaboration.detail', async (input, context) => {
      const { findings } = getDiagnosis(input.version, context.panel)
      const f = findings.find((item) => item.id === input.finding)
      if (input.finding !== undefined && !f) throw new Error('所选发现不在此范围')
      const cursor = (index: number) => index + '-' + hashId(JSON.stringify([input.version, input.finding, index]))
      const index = input.cursor ? parseInt(input.cursor, 10) : 0
      if (!Number.isSafeInteger(index) || index < 0 || (input.cursor && cursor(index) !== input.cursor))
        throw new Error('分页范围已变化')
      const end = index + 50
      return {
        rows: f ? f.rows.slice(index, end) : [],
        findings: f ? [] : findings.slice(index, end).map(brief),
        next: end < (f ? f.rows.length : findings.length) ? cursor(end) : null
      }
    })
  )

  function findingSnapshot(ref: CollaborationRef, panel: unknown, row?: number) {
    const { ctx, scope, bundle, summary, findings, settings, frozenAt } = getDiagnosis(ref.version, panel)
    const finding = findings.find((f) => f.id === ref.finding)
    if (!finding) throw new Error('发现不存在或已过期')
    const chosen = row === undefined ? finding.rows : [finding.rows[row]]
    if (!chosen[0]) throw new Error('原链路已失效')
    const subset = restrictedBundle(bundle, new Set(chosen.flatMap((r) => r.ids)))
    const runIds = [...subset.runs.keys()]
    if (!runIds.length) throw new Error('派发范围不可用')
    const runId = runIds.length === 1 ? runIds[0] : null
    const specs = ctx.dashboard.specs
      .filter(
        (s) =>
          (!scope.specKey || s.specKey === scope.specKey) &&
          [s.currentRunId, ...s.historicalRunIds].some((r) => r && subset.runs.has(r))
      )
      .map((s) => ({
        ...s,
        currentRunId: s.currentRunId && subset.runs.has(s.currentRunId) ? s.currentRunId : null,
        historicalRunIds: s.historicalRunIds.filter((r) => subset.runs.has(r))
      }))
    const anchors = chosen.flatMap((r) => [r.at, r.until]).filter((t): t is number => t !== null)
    const start =
      row !== undefined && anchors.length ? Math.max(summary.start ?? 0, Math.min(...anchors) - 300) : summary.start
    const end = row !== undefined && anchors.length ? Math.min(summary.end, Math.max(...anchors) + 300) : summary.end
    if (start !== null && end <= start) throw new Error('事件在所选时段外，请扩大时段后重新核对')
    const allowed = new Set(subset.allDispatches.map((d) => d.assigneeSessionId).filter(Boolean))
    const shared = row === undefined ? [] : loadRelatedDispatchesBySessions(orchDbPath, [...allowed])
    for (const d of shared)
      if (!subset.allDispatches.some((s) => s.dispatchId === d.dispatchId)) allowed.delete(d.assigneeSessionId)
    const built = buildSnapshotData({
      scope: {
        kind: runId ? 'run' : 'project',
        runId,
        entityKind: scope.entityKind,
        botName: scope.botName,
        projectKey: scope.projectKey,
        timezone: summary.timezone
      },
      collaborationWindow: { start, end, label: '协作分析 · ' + finding.title },
      dashboard: { ...ctx.dashboard, specs },
      bundle: subset,
      settings,
      ghGraph: ctx.ghGraph,
      nowSec: summary.asOf,
      tokenResult: {
        ...ctx.tokenResult,
        coordinatorWindows: [],
        coordinatorPending: [],
        byCoordinatorSessionRun: new Map()
      },
      readTraceSources:
        row === undefined
          ? undefined
          : (ids) =>
              tailer.readTraceSources(
                ids.filter((id) => allowed.has(id)),
                frozenAt
              )
    })
    const samples = chosen
      .slice(0, 6)
      .map(
        (r, i) =>
          '事项 ' +
          (i + 1) +
          ' · ' +
          r.relation +
          ' · ' +
          r.outcome +
          ' · ' +
          (r.at === null ? '时间未知' : new Date(r.at * 1000).toISOString())
      )
    const notes = [
      finding.title,
      finding.fact,
      finding.gap,
      finding.action,
      '验证方法 · ' + finding.verify,
      '选定时段 ' +
        (start === null ? '起点不限' : new Date(start * 1000).toISOString()) +
        ' 至 ' +
        new Date(end * 1000).toISOString() +
        ' · ' +
        summary.rules,
      '流程依据（展示 ' + samples.length + ' / ' + chosen.length + '）',
      ...samples,
      '仅核对此项。请列出事实与反证、未知条件、一项试验和停止条件。',
      '引用 ' + ref.version + ' / ' + ref.finding
    ].join('\n')
    const windows = subset.allDispatches.map((d) => ({
      dispatchId: d.dispatchId,
      start: Math.max(start ?? 0, d.startTs ?? end),
      end: Math.min(end, d.endTs ?? end)
    }))
    return { built, notes, windows }
  }

  disposables.push(
    transport.handle('collaboration.evidence', async (input, context) => {
      const panel = validPluginPanel(context.panel)
      if (!panel || !Number.isSafeInteger(input.row) || input.row < 0) throw new Error('无法核验链路')
      const { built, windows } = findingSnapshot(input, panel, input.row)
      const created = persistSnapshot(snapshotIndexDir, built)
      rememberPanelBinding(created.meta.snapshotId, panel, created.meta)
      linkedSequences.set(created.meta.snapshotId, {
        owner: panel.id,
        version: built.dataVersion,
        core: built.sequence,
        activity: activityOverlap(windows, built.trace)
      })
      while (linkedSequences.size > 3) linkedSequences.delete(linkedSequences.keys().next().value!)
      return created
    })
  )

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
      const ctx = input.runId && (!input.specKey || input.specKey.startsWith('run:'))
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
        readTraceSources: (sessionIds) => tailer.readTraceSources(sessionIds)
      })
    }
    if (input.kind === 'requirement' || input.kind === 'project' ||
        ((input.kind === 'task' || input.kind === 'dispatch') && input.specKey && !input.specKey.startsWith('run:'))) {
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
        readTraceSources: (sessionIds) => tailer.readTraceSources(sessionIds)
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
      readTraceSources: (sessionIds) => tailer.readTraceSources(sessionIds)
    })
  }

  disposables.push(
    transport.handle('snapshot.create', async (input, context) => {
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
    transport.handle('snapshot.query', async (input, context) => {
      const guard = captureSnapshotCreateGuard(context)
      const caller: SnapshotAccessCaller = {
        panelId: context?.panel?.id ?? null,
        surface: context?.panel?.surface ?? null,
        contributionId: context?.panel?.contributionId ?? null
      }
      const result = await querySnapshot(snapshotIndexDir, input, {
        linkedSequence: linkedSequences.get(input.snapshotId),
        readTraceSources: (sessionIds) => tailer.readTraceSources(sessionIds),
        caller,
        verifyEvidenceAccess: (request) => queryTrust.verify(request)
      })
      ensureSnapshotCreateFresh(guard)
      return result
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
      transport.clear()
      forgetPanelBindings()
      return initializeSnapshotIndex(snapshotIndexDir)
    })
  )
  disposables.push(
    orca.panels.handle('snapshot.rebuild', async () => {
      snapshotEpoch += 1
      transport.clear()
      forgetPanelBindings()
      return rebuildSnapshotIndex(snapshotIndexDir)
    })
  )

  disposables.push(
    orca.panels.handle('analysis.chat.capabilities', async (input) => analysisChat.capabilities(input))
  )
  disposables.push(
    transport.handle('analysis.prepare', async (input, context): Promise<AnalysisPrepareResult> => {
      const scopeInput = input?.scope
      if (!scopeInput || typeof scopeInput !== 'object') {
        const err = new Error('缺少分析范围 scope') as Error & { code: string }
        err.code = 'invalid_params'
        throw err
      }
      if (disposed) throw staleSnapshotCreateError()
      const guard = captureSnapshotCreateGuard(context)
      if (input.collaboration) {
        const { scope } = getDiagnosis(input.collaboration.version, context.panel)
        const kind = scope.runId ? 'run' : scope.specKey ? 'requirement' : 'project'
        if (
          scopeInput.kind !== kind ||
          (scopeInput.runId ?? null) !== (scope.runId ?? null) ||
          (scopeInput.specKey ?? null) !== (scope.specKey ?? null) ||
          scopeInput.taskId ||
          scopeInput.dispatchId ||
          (scopeInput.entityKind && scopeInput.entityKind !== scope.entityKind) ||
          (scopeInput.botName ?? null) !== (scope.botName ?? null) ||
          (scopeInput.projectKey ?? null) !== (scope.projectKey ?? null) ||
          (scopeInput.windowStart != null && scopeInput.windowStart !== scope.windowStart) ||
          (scopeInput.windowEnd != null && scopeInput.windowEnd !== scope.windowEnd)
        )
          throw new Error('分析对象与原发现不匹配')
      }
      const finding = input.collaboration ? findingSnapshot(input.collaboration, context.panel) : null
      const built = finding?.built ?? (await resolveSnapshotContext(scopeInput))
      ensureSnapshotCreateFresh(guard)
      const created = persistSnapshot(snapshotIndexDir, built)
      const snapshotId = created.meta.snapshotId
      const revision = created.meta.versions.revision
      // 已固定的全量数据，不能用面板任务第一页代替整个分析范围。
      const summaryData = { ...built.summary, versions: created.meta.versions }
      const rawQuestionType = typeof input.questionType === 'string' ? input.questionType.trim() : ''
      const questionType = (ANALYSIS_QUESTION_TYPES as readonly string[]).includes(rawQuestionType)
        ? (rawQuestionType as AnalysisPrepareResult['questionType'])
        : '综合复盘'
      const rawQuestion = typeof input.question === 'string' && input.question.trim() ? input.question.trim().slice(0, 2000) : null
      const tasks = built.tasks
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
      const summary =
        (finding ? finding.notes + '\n' : '') +
        buildAnalysisSummaryText({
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
      transport.clear()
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
