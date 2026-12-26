// Shared TypeScript contract between the orca-spec-dag worker and its HTML frames.
// Contains zero project-specific identifiers and strictly bounded IPC payloads.

export type NodeStatus =
  | 'completed'
  | 'in_progress'
  | 'ready'
  | 'failed'
  | 'blocked'
  | 'pending'

export type StepCategory =
  | 'core_dev'
  | 'core_review'
  | 'core_accept'
  | 'rework_fix'
  | 'rework_review'
  | 'sync_wave'
  | 'isolated_wave'
  | 'cross_check'
  | 'unclassified'

export type ReworkReason = 'none' | 'structural' | 'rule' | 'both'

/** Mutually exclusive main workload class for one dispatch. */
export type DispatchWorkload = 'normal' | 'quality' | 'rework' | 'sync' | 'unknown'

/** Overlay facts/rules shown in task detail; never rework on their own. */
export type DispatchSignalCode =
  | 'retry'
  | 'follow_up'
  | 'failed'
  | 'cancelled'
  | 'high_turns'
  | 'wordlist'
  | 'repeated_dispatch'

export type DispatchReasonCode =
  | 'retry_of'
  | 'explicit_fix'
  | 'quality_review'
  | 'collaboration_sync'
  | 'first_dev'
  | 'follow_up'
  | 'normal_repeat'
  | 'unclassified'

export type DispatchClassification = {
  dispatchId: string | null
  workload: DispatchWorkload
  category: StepCategory
  isRework: boolean
  reasonCode: DispatchReasonCode
  reason: string
  signals: DispatchSignalCode[]
}

export type TokenProvenance =
  | 'exact_exclusive'
  | 'exact_window_split'
  | 'interval_approx'
  | 'unknown_missing'
  | 'unassigned'

export type GithubSyncStatus =
  | 'live'
  | 'cached'
  | 'stale'
  | 'offline'
  | 'unauthenticated'
  | 'none'

export type AlertSeverity = 'P0' | 'P1' | 'P2'

export type AlertKind =
  | 'task_failed'
  | 'cross_spec_block'
  | 'item_waiting'
  | 'agent_waiting'
  | 'dangling_ready'
  | 'pr_conflict'
  | 'pr_ready_merge'
  | 'high_rework'
  | 'high_turns'

export type ViewMode = 'spec' | 'run'

/** 面板视角；用于显式跳转和上次视角恢复，兼容旧入口的 mode 字段。 */
export type NavigationMode = 'overview' | 'spec' | 'run' | 'timeline' | 'sequence'

export type PluginSettings = {
  botRepoMap: Record<string, string>
  reworkPattern: string
  highTurnsThreshold: number
  githubRefreshIntervalMin: number
}

export const DEFAULT_REWORK_PATTERN =
  '@(?:fix|sync|rework|isolated|final|preview)|返工|修复|同步主干|复审|重跑|隔离'

export const DEFAULT_SETTINGS: PluginSettings = {
  botRepoMap: {},
  reworkPattern: DEFAULT_REWORK_PATTERN,
  highTurnsThreshold: 80,
  githubRefreshIntervalMin: 5
}

export type TokenBucket = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  nonCache: number
  turns: number
  cacheHitRate: number
  primaryModel: string | null
}

export type DualTokenLedger = {
  currentRun: TokenBucket
  historicalTotal: TokenBucket
  provenance: TokenProvenance
  dispatchCountCurrent: number
  dispatchCountTotal: number
  reworkTokensTotal: number
  reworkStepsTotal: number
  /** Separate confirmed classes; unknown is never folded into normal. */
  normalTokensTotal?: number
  reviewTokensTotal?: number
  syncTokensTotal?: number
  unknownTokensTotal?: number
}

export type PrSummary = {
  number: number
  title: string
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  isDraft: boolean
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
  checkState: string | null
  headRefName: string
  baseRefName: string
  remoteHeadSha: string
  localHeadSha: string | null
  headDiff: boolean
  url: string
}

export type CrossSpecLink = {
  peerSpecKey: string | null
  peerNodeId: string
  peerIssueNumber: number
  peerRepo: string | null
  peerState: 'OPEN' | 'CLOSED' | null
  label: string
  active: boolean
}

export type TimeMetrics = {
  /** 执行历时：首次有效派发 → 最后一段有效派发结束（`totalSec` 为兼容旧字段名）。 */
  totalSec: number | null
  /** 活跃执行：派发区间并集，并行不重复计时。 */
  activeSec: number | null
  /** 派发间空窗 = 执行历时 − 活跃执行；不含首派前等待或验收等待。 */
  waitSec: number | null
  /** 累计派发时长：去重派发区间裁剪后求和，允许并行重叠。 */
  dispatchSumSec: number | null
  /** 派发峰值：同一时刻活跃派发的最大数量，同一时刻先结束再开始。 */
  dispatchPeak: number
  /** 派发平均并行度 = 累计派发时长 ÷ 执行历时。 */
  avgParallelism: number | null
  reworkSec: number | null
  reworkPct: number | null
  /** Confirmed dispatch classes kept separate from rework; unknown is not normal. */
  normalSec?: number | null
  reviewSec?: number | null
  syncSec?: number | null
  unknownSec?: number | null
  dispatchCount: number
  firstStart: number | null
  lastEnd: number | null
  /** 统计截止时刻；进行中的派发固定以此收尾。 */
  asOf: number
  ongoing: boolean
  unknown: boolean
  /** 存在缺失或逆序时间戳；逆序时长记 0 且不参与关键路径。 */
  anomalous?: boolean
}

export type DurationKey = 'delivery' | 'processing' | 'orchestration' | 'execution'

export type DurationState = 'complete' | 'ongoing' | 'partial' | 'missing' | 'anomalous'

export type NamedDuration = {
  key: DurationKey
  label: string
  start: number | null
  end: number | null
  startLabel: string
  endLabel: string
  durationSec: number | null
  state: DurationState
  asOf: number | null
  reason: string | null
}

export type TimeBoundaryKey =
  | 'proposed'
  | 'processingStart'
  | 'runCreated'
  | 'firstDispatch'
  | 'lastDispatchEnd'
  | 'accepted'

export type TimeBoundary = {
  key: TimeBoundaryKey
  label: string
  at: number | null
  missingReason: string | null
}

/** 可核实的需求时间记录（秒或可解析时间字符串）；缺失时不得猜测或回退到 GitHub 创建/关闭时间。 */
export type SpecTimeEvidence = {
  proposedAt?: string | number | null
  processingStartedAt?: string | number | null
  acceptedAt?: string | number | null
}

export type RequirementTimeMetrics = {
  scope: 'requirement' | 'run'
  asOf: number
  primaryKey: DurationKey | null
  durations: Record<DurationKey, NamedDuration>
  boundaries: TimeBoundary[]
  dispatch: {
    count: number
    activeSec: number | null
    totalSec: number | null
    gapSec: number | null
    cumulativeSec: number | null
    peak: number
    avgParallelism: number | null
    firstStart: number | null
    lastEnd: number | null
    ongoing: boolean
  }
}

export type CriticalPathStatus = 'complete' | 'partial' | 'unavailable'

export type CriticalPathGapKind =
  | 'cycle'
  | 'missing_dependency'
  | 'missing_duration'
  | 'anomalous_time'
  | 'time_conflict'
  | 'external_dependency'

export type CriticalPathGap = {
  kind: CriticalPathGapKind
  nodeIds: string[]
  message: string
}

export type CriticalPathNodeEntry = {
  nodeId: string
  label: string
  title: string
  critical: boolean
  durationSec: number
  earliestStartSec: number
  earliestFinishSec: number
  latestStartSec: number
  latestFinishSec: number
  slackSec: number
  /** 当前路径长度减去把本任务权重归零后重算的路径长度。 */
  impactSec: number
}

export type CriticalPathParallelCandidate = {
  beforeNodeId: string
  afterNodeId: string
  beforeLabel: string
  afterLabel: string
  gapSec: number
  reason: string
}

export type CriticalPathAnalysis = {
  status: CriticalPathStatus
  provisional: boolean
  pathLengthSec: number | null
  measuredElapsedSec: number | null
  /** 实测历时 − 路径长度；负值表示数据与依赖关系冲突。 */
  unexplainedGapSec: number | null
  criticalNodeIds: string[]
  criticalPaths: string[][]
  nodes: CriticalPathNodeEntry[]
  slackByNode: Record<string, number | null>
  excludedNodeIds: string[]
  parallelCandidates: CriticalPathParallelCandidate[]
  gaps: CriticalPathGap[]
  asOf: number
}

export type SubTaskFlags = {
  prConflict: boolean
  headDiff: boolean
  highRework: boolean
  waitingHuman: boolean
  cycleWarning: boolean
}

export type SubTaskNode = {
  id: string
  specKey: string
  issueNumber: number | null
  title: string
  status: NodeStatus
  githubState: 'OPEN' | 'CLOSED' | null
  localState: string | null
  url: string | null
  deps: string[]
  crossDepsIn: CrossSpecLink[]
  crossDepsOut: CrossSpecLink[]
  prs: PrSummary[]
  workspaceId: string | null
  workspaceName: string | null
  terminalId: string | null
  branch: string | null
  agentState: 'working' | 'blocked' | 'waiting' | 'done' | null
  tokens: DualTokenLedger
  currentStepCount: number
  historyStepCount: number
  flags: SubTaskFlags
  reworkCount: number
  pendingCount?: number
  maxTurns: number
  isSpecLevelSlot?: boolean
  /** 该业务子任务关联的执行任务 ID；用于把告警/跳转定位到具体子任务。 */
  taskIds?: string[]
  time?: TimeMetrics
}

export type SpecCounts = {
  total: number
  completed: number
  inProgress: number
  ready: number
  failed: number
  blocked: number
  pending: number
  openPrs: number
  conflictingPrs: number
  progressPct: number
}

export type CoordinatorApproxSummary = {
  bucket: TokenBucket
  provider: string
  model: string | null
  runId: string
}

export type CoordinatorGapReason =
  | 'missing_start'
  | 'missing_end'
  | 'missing_source'
  | 'missing_event_time'
  | 'overlapping_runs'
  | 'outside_window'

export type CoordinatorGap = {
  reason: CoordinatorGapReason
  runId: string | null
  sessionId: string | null
  events: number
  tokens: number
  /** False when the source log/record is missing and the gap amount is unknown. */
  amountKnown: boolean
}

export type CoordinatorRunUsage = {
  runId: string
  sessionId: string
  startTs: number | null
  endTs: number | null
  /** Window ends at the fixed as-of cutoff because work in this Run is still active. */
  extendedToAsOf: boolean
  estimated: boolean
  bucket: TokenBucket
  events: number
  provider: string
  model: string | null
  gapReason: CoordinatorGapReason | null
}

/**
 * Requirement-level coordinator bill, kept separate from the Worker ledger.
 * `bucket` = unique events inside valid Run windows (cross-Run overlaps counted once).
 * `unidentifiable` = events that cannot be assigned to one Run (overlap / no match / untimed / missing start).
 */
export type CoordinatorUsageLedger = {
  workerTotal: number
  bucket: TokenBucket
  combinedTotal: number
  /** coordinator ÷ (Worker + coordinator), 1 decimal; null when combinedTotal is 0. */
  sharePct: number | null
  estimated: boolean
  windowStart: number | null
  windowEnd: number | null
  asOf: number
  status: 'ok' | 'partial' | 'unknown' | 'unassigned'
  runs: CoordinatorRunUsage[]
  unidentifiable: TokenBucket
  unidentifiableEvents: number
  gaps: CoordinatorGap[]
  notes: string[]
}

export type FoldMeta = {
  autoFold: boolean
  completedBaselineIds: string[]
  pendingQueueIds: string[]
}

export type SpecSwimlane = {
  specKey: string
  title: string
  shortLabel: string
  color: string
  repo: string | null
  parentIssueNumber: number | null
  parentIssueUrl: string | null
  parentIssueState: 'OPEN' | 'CLOSED' | null
  itemNumber: number | null
  itemStatus: string | null
  itemWaitText: string | null
  itemQuestion: string | null
  itemDueAt?: string | null
  ownerName: string | null
  chatId: string | null
  currentRunId: string | null
  currentRunObjective: string | null
  historicalRunIds: string[]
  counts: SpecCounts
  tokens: DualTokenLedger
  coordinatorApprox: CoordinatorApproxSummary | null
  coordinatorUsage?: CoordinatorUsageLedger
  nodes: SubTaskNode[]
  intraEdges: Array<{ from: string; to: string; isCycle?: boolean }>
  foldMeta: FoldMeta
  hasCycle: boolean
  time?: TimeMetrics
  timeEvidence?: SpecTimeEvidence
  durationMetrics?: RequirementTimeMetrics
  criticalPath?: CriticalPathAnalysis
}

export type CrossSpecEdge = {
  id: string
  fromSpecKey: string
  fromNodeId: string
  fromLabel: string
  toSpecKey: string
  toNodeId: string
  toLabel: string
  active: boolean
  externalRepo?: string | null
  externalState?: string | null
}

export type CoordinationItem = {
  number: number
  title: string
  status: string
  botId: string | null
  botName: string | null
  chatId: string | null
  waitText: string | null
  question: string | null
  updatedAt: string | null
}

export type AlertItem = {
  id: string
  severity: AlertSeverity
  kind: AlertKind
  anchor: string
  summary: string
  tooltip: string
  specKey?: string
  nodeId?: string
  runId?: string
  taskId?: string
  dispatchId?: string
  itemNumber?: number
  workspaceId?: string
  terminalId?: string
  url?: string
}

export type StepNode = {
  id: string
  runId: string
  title: string
  status: NodeStatus
  rawStatus: string
  category: StepCategory
  isRework: boolean
  reworkReason: ReworkReason
  workload?: DispatchWorkload
  classificationBasis?: string
  role: string | null
  issueNumber: number | null
  deps: string[]
  dependents: string[]
  providers: string[]
  models: string[]
  dispatchCount: number
  durationSec: number | null
  tokens: TokenBucket
  provenance: TokenProvenance
  workspaceId: string | null
  terminalId: string | null
  branch: string | null
  createdAt: string | null
  completedAt: string | null
  flags: {
    highTurns: boolean
    repeatedDispatch: boolean
    cycleWarning: boolean
  }
}

export type StepEdgeKind = 'normal' | 'review' | 'rework' | 'sync' | 'failed'

export type SpecStepsPayload = {
  specKey: string
  scope: 'current' | 'history'
  runIds: string[]
  activeRunId: string | null
  availableHistoryRuns: Array<{
    runId: string
    objective: string
    taskCount: number
    createdAt: string | null
  }>
  issueNumber: number | null
  nodes: StepNode[]
  edges: Array<{
    from: string
    to: string
    kind: StepEdgeKind
    isCycle?: boolean
  }>
  externalIn: Array<{
    id: string
    runId: string
    title: string
    targetIds: string[]
    specKey?: string
  }>
  externalOut: Array<{
    id: string
    runId: string
    title: string
    sourceIds: string[]
    specKey?: string
  }>
  hasCycle: boolean
  emptyReason: string | null
}

export type TaskDetailDispatch = {
  dispatchId: string
  status: string
  provider: string
  model: string
  provenance: TokenProvenance
  dispatchedAt: string | null
  completedAt: string | null
  durationSec: number | null
  retryOf: string | null
  followUpOf: string | null
  workload: DispatchWorkload
  isRework: boolean
  reasonCode: DispatchReasonCode
  classificationReason: string
  signals: DispatchSignalCode[]
  tokens: TokenBucket
  lastFailure: string
}

export type TaskDetailPayload = {
  /** 详情统计的固定截止时刻（秒），进行中派发以此收尾。 */
  asOf?: number
  runId: string
  taskId: string
  title: string
  status: string
  category: StepCategory
  isRework: boolean
  reworkReason: ReworkReason
  workload: DispatchWorkload
  classificationBasis: string
  specExcerpt: string
  resultSubject: string
  resultBody: string
  provenance: TokenProvenance
  provenanceDetail: string
  tokens: TokenBucket
  dispatches: TaskDetailDispatch[]
}

export type SyncFreshness = {
  localAt: string | null
  localAvailable: boolean
  localNote: string
  tokensAt: string | null
  tokenCoveragePct: number
  tokenCacheHits: number
  tokenTotalSessions: number
  githubStatus: GithubSyncStatus
  githubSyncedAt: string | null
  githubNote: string
  watching: boolean
  rev: number
}

export type DashboardSummary = {
  totalTasks: number
  completed: number
  inProgress: number
  ready: number
  failed: number
  blocked: number
  pending: number
  progressPct: number
  currentRunTokens: number
  historicalTotalTokens: number
  nonCacheTokens: number
  workerTurns: number
  reworkTokens: number
  reworkSteps: number
  totalSteps: number
  reworkTokensPct: number
  reworkStepsPct: number
  reviewTokens?: number
  syncTokens?: number
  unknownTokens?: number
  normalTokens?: number
  coordinatorApproxTokens: number
  coordinatorApproxTurns: number
  conflictingPrs: number
  headDiffPrs: number
  waitingHumanCount: number
  specCount: number
  coordinationCount: number
}

export type RunOption = {
  id: string
  objective: string
  taskCount: number
  dispatchCount: number
  updatedAt: string | null
  createdAt: string | null
  coordinatorSessionId: string | null
}

export type EntityKind = 'bot' | 'project'

export type CommunicationSession = {
  sessionId: string
  title: string
  agent: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  updatedAt: string | null
  worktreeName: string | null
  branch: string | null
}

export type DashboardPayload = {
  /** 本次统计的固定截止时刻（秒）。 */
  asOf?: number
  mode: ViewMode
  entityKind?: EntityKind
  projectKey?: string | null
  botName: string | null
  repo: string | null
  selectedRunId: string | null
  availableRuns: RunOption[]
  summary: DashboardSummary
  specs: SpecSwimlane[]
  crossSpecEdges: CrossSpecEdge[]
  coordinationItems: CoordinationItem[]
  alerts: AlertItem[]
  freshness: SyncFreshness
  emptyMessage: string | null
  communicationSessions?: CommunicationSession[]
}

export type ProjectEntry = {
  kind?: EntityKind
  botId: string
  projectKey?: string | null
  name: string
  repo: string | null
  githubMode: 'repo' | 'none'
  repoSource: 'settings' | 'item_links' | 'text' | 'project' | 'none'
  paused: boolean
  activeRunCount: number
  activeItemCount: number
  activeSessionCount?: number
  latestActivityAt?: string | null
}

export type ProjectsListResponse = {
  bots: ProjectEntry[]
  projects?: ProjectEntry[]
  defaultBotName: string | null
  defaultProjectKey?: string | null
  runsCount: number
  recentRuns: RunOption[]
}

export type PendingFocus = {
  /** 旧入口只含 specKey / issueNumber 时继续等价于 spec 视角与 gh-<issueNumber> 节点。 */
  mode?: ViewMode
  appMode?: NavigationMode
  entityKind?: EntityKind
  botName?: string
  projectKey?: string
  runId?: string
  specKey?: string
  issueNumber?: number
  nodeId?: string
  taskId?: string
  dispatchId?: string
  /** 显式跳转保留筛选重建：旧入口缺省由目标面板按目标展开，不静默替换目标。 */
  targetFrom?: 'narrow-alert' | 'narrow-spec' | 'tab'
}

export type PanelHelloInput = {
  surface: 'panel' | 'editor'
}

export type PanelHelloOutput = {
  ok: true
  panelId: string
  rev: number
  pendingFocus: PendingFocus | null
}

export type DashboardLoadInput = {
  mode: ViewMode
  entityKind?: EntityKind
  botName?: string
  projectKey?: string
  runId?: string
  forceRefresh?: boolean
}

export type SpecStepsInput = {
  specKey: string
  scope: 'current' | 'history'
  issueNumber?: number | null
  historyRunId?: string | null
  entityKind?: EntityKind
  botName?: string | null
  projectKey?: string | null
  mode?: ViewMode
  runId?: string | null
}

export type TaskDetailInput = {
  runId: string
  taskId: string
}

export type SyncRefreshInput = {
  scope: 'local' | 'github' | 'all'
  entityKind?: EntityKind
  botName?: string
  projectKey?: string
  mode?: ViewMode
  runId?: string
}

export type SyncRefreshOutput = {
  ok: boolean
  rev: number
  freshness: SyncFreshness
  message: string
}

export type NavTargetInput =
  | { kind: 'workspace'; workspaceId?: string | null; branch?: string | null }
  | { kind: 'terminal'; terminalId?: string | null; workspaceId?: string | null; branch?: string | null }
  | { kind: 'item'; itemNumber?: number | null; botName?: string | null; chatId?: string | null; branch?: string | null }

export type NavResult = {
  ok: boolean
  opened: boolean
  via: 'editor' | 'workspace' | 'terminal' | 'bot_link' | 'none'
  message: string
}

export type SettingsUpdateInput = Partial<{
  botRepoMap: Record<string, string>
  reworkPattern: string
  highTurnsThreshold: number
  githubRefreshIntervalMin: number
}>

export type SyncPatchNodeUpdate = {
  specKey: string
  nodeId: string
  status: NodeStatus
  localState: string | null
  agentState: 'working' | 'blocked' | 'waiting' | 'done' | null
  workspaceId: string | null
  terminalId: string | null
  flags: SubTaskFlags
  currentStepCount: number
  historyStepCount: number
  tokens: DualTokenLedger
}

export type SyncPatchEvent = {
  rev: number
  freshness: SyncFreshness
  summary?: DashboardSummary
  changedNodes?: SyncPatchNodeUpdate[]
  changedAlerts?: AlertItem[]
  reloadRequired?: boolean
}

export type TimelineRange = '1h' | '7d' | '30d' | 'all'

export type TokenAttributionReason =
  | 'overlapping_dispatches'
  | 'no_matching_dispatch'
  | 'missing_event_time'
  | 'missing_source'
  | 'summary_only'

export type TokenPendingReason = {
  reason: TokenAttributionReason
  events: number
  tokens: number
}

export type TimelineTokenCoverage = {
  dispatchTotal: number
  dispatchWithEvents: number
  dispatchSummaryOnly: number
  dispatchMissing: number
  notes: string[]
}

export type TimelineTokenUsage = {
  windowStart: number | null
  windowEnd: number | null
  bucket: TokenBucket
  pending: TokenBucket
  pendingEvents: number
  pendingReasons: TokenPendingReason[]
  untimed: TokenBucket
  untimedEvents: number
  coverage: TimelineTokenCoverage
  status: 'ok' | 'partial' | 'unknown'
}

export type TimelineDispatch = {
  id: string
  start: number | null
  end: number | null
  ongoing: boolean
  anomalous: boolean
  invalid: boolean
  status: string
  workload: DispatchWorkload
  isRework: boolean
  classificationReason: string
  signals: DispatchSignalCode[]
  tokensTotal: number
  turns: number
  model: string | null
  tokens?: TimelineTokenUsage
}

export type TimelineTask = {
  runId: string
  taskId: string
  title: string
  status: NodeStatus
  rawStatus: string
  category: StepCategory
  isRework: boolean
  workload: DispatchWorkload
  classificationBasis: string
  isCurrentRun: boolean
  dispatches: TimelineDispatch[]
  tokens?: TimelineTokenUsage
}

export type TimelineNode = {
  id: string
  specKey: string
  label: string
  title: string
  status: NodeStatus
  issueNumber: number | null
  isSpecLevelSlot?: boolean
  metrics: TimeMetrics
  taskKeys: string[]
  tokens?: TimelineTokenUsage
}

export type TimelineLane = {
  specKey: string
  title: string
  shortLabel: string
  color: string
  parentIssueNumber: number | null
  currentRunId: string | null
  metrics: TimeMetrics
  activeSegments: Array<{ s: number; e: number }>
  nodes: TimelineNode[]
  tokens?: TimelineTokenUsage
  coordinator?: CoordinatorUsageLedger
  timeEvidence?: SpecTimeEvidence
  durations?: RequirementTimeMetrics
}

export type TimelineSummary = {
  activeSec: number
  /** 兼容旧字段名；当前统计对象为派发，口径等同 `dispatchPeak`。 */
  peakConcurrency: number
  dispatchSumSec: number
  dispatchPeak: number
  avgParallelism: number | null
  avgCycleSec: number | null
  reworkSec: number
  reworkPct: number | null
  normalSec?: number
  reviewSec?: number
  syncSec?: number
  unknownSec?: number
  completedCount: number
  dispatchCount: number
  nodeCount: number
  ongoingCount: number
}

export type TimelinePayload = {
  range: TimelineRange
  runId: string | null
  botName: string | null
  generatedAt: string
  nowSec: number
  startSec: number | null
  endSec: number | null
  summary: TimelineSummary
  completions: number[]
  /** Shared task pool keyed by `${runId}::${taskId}` so tasks matched to multiple nodes stay deduplicated. */
  tasks: Record<string, TimelineTask>
  lanes: TimelineLane[]
  /** Deduplicated window-scoped Worker token usage for all dispatches in the selected scope. */
  tokens?: TimelineTokenUsage
  /** Deduplicated coordinator estimate over the same Run scope and window. */
  coordinator?: CoordinatorUsageLedger
  emptyMessage: string | null
}

export type TimelineLoadInput = {
  entityKind?: EntityKind
  botName?: string
  projectKey?: string
  runId?: string | null
  range: TimelineRange
}

// ── 项目总览：首次打开首页，按项目与窗口汇总本地事实（不调用模型） ──

export type OverviewState =
  | 'loading'
  | 'ready'
  | 'empty'
  | 'partial_coverage'
  | 'no_logs'
  | 'offline_cache'

export type OverviewCoverageState = 'complete' | 'partial' | 'no_logs' | 'none'

export type OverviewCoverage = {
  state: OverviewCoverageState
  tokenCoveragePct: number
  dispatchTotal: number
  dispatchWithEvents: number
  dispatchSummaryOnly: number
  dispatchMissing: number
  knownTokens: number
  pendingTokens: number
  pendingEvents: number
  untimedEvents: number
  missingReasons: string[]
}

export type OverviewHintKind =
  | 'pending_human'
  | 'anomaly'
  | 'rework'
  | 'token_top'
  | 'coverage'
  | 'offline_cache'
  | 'no_activity'
  | 'empty'
  | 'local_mode'

export type OverviewHintSeverity = 'info' | 'success' | 'warning' | 'critical'

export type OverviewHint = {
  id: string
  kind: OverviewHintKind
  severity: OverviewHintSeverity
  text: string
  detail: string
  specKey?: string | null
  nodeId?: string | null
}

export type OverviewAnomaly = {
  id: string
  severity: AlertSeverity
  kind: AlertKind
  summary: string
  nodeId?: string | null
  runId?: string | null
  taskId?: string | null
  url?: string | null
}

export type OverviewAttention = {
  id: string
  severity: AlertSeverity
  kind: AlertKind
  anchor: string
  summary: string
  tooltip: string
  pendingHuman: boolean
  specKey?: string | null
  specLabel?: string | null
  nodeId?: string | null
  runId?: string | null
  taskId?: string | null
  itemNumber?: number | null
  workspaceId?: string | null
  terminalId?: string | null
  url?: string | null
  /** 脱敏后的专项分析问题；用于从异常直接发起分析。 */
  analyzeQuestion: string
}

export type OverviewRankMetric = 'duration' | 'tokens' | 'rework' | 'wait' | 'coordinator' | 'repeated'

export type OverviewRankItem = {
  specKey: string
  shortLabel: string
  title: string
  color: string
  rank: number | null
  value: number | null
  basis: string | null
  unknown: boolean
  partial: boolean
  note: string | null
}

export type OverviewRanking = {
  metric: OverviewRankMetric
  label: string
  unit: 'sec' | 'tokens' | 'count'
  scopeLabel: string
  scopeNote: string
  note: string
  unknownCount: number
  partialCount: number
  items: OverviewRankItem[]
}

export type OverviewRankings = Record<OverviewRankMetric, OverviewRanking>

// ── 同类历史基准：绝对消耗与相对历史偏离 ────────────────────────────────

export type PeerBenchmarkMetric = 'absolute' | 'deviation'

export type PeerBenchmarkLimitKind =
  | 'no_samples'
  | 'insufficient_samples'
  | 'zero_baseline'
  | 'version_incomparable'
  | 'completion_incomparable'
  | 'usage_unknown'
  | 'usage_partial'

export type PeerSampleExclusion = 'not_completed' | 'version_mismatch' | 'usage_missing' | 'usage_partial'

export type PeerBenchmarkSample = {
  taskId: string
  runId: string
  specKey: string | null
  specLabel: string | null
  title: string
  taskType: StepCategory
  taskTypeLabel: string
  /** 已确认的窗口内 Worker Token；待定用量不在此列。缺失时为 null。 */
  tokens: number | null
  completionCondition: string
  model: string | null
  statsVersion: string
  included: boolean
  exclusionReason: PeerSampleExclusion | null
  exclusionNote: string | null
}

export type PeerBaselineGroup = {
  key: string
  projectKey: string | null
  taskType: StepCategory
  taskTypeLabel: string
  scopeLabel: string
  minSamples: number
  sampleCount: number
  missingCount: number
  median: number | null
  p90: number | null
  baselineZero: boolean
  sufficient: boolean
  models: string[]
  limitKinds: PeerBenchmarkLimitKind[]
  limits: string[]
  samples: PeerBenchmarkSample[]
}

export type PeerBenchmarkRankItem = {
  taskId: string
  runId: string
  specKey: string | null
  specLabel: string | null
  title: string
  taskType: StepCategory
  taskTypeLabel: string
  groupKey: string
  rank: number | null
  /** absolute：已确认 Worker Token；deviation：相对同类型中位数的偏离百分比。 */
  value: number | null
  tokens: number | null
  tokensPartial: boolean
  deviationPct: number | null
  absoluteDelta: number | null
  aboveP90: boolean | null
  sampleCount: number
  missingCount: number
  median: number | null
  p90: number | null
  unknown: boolean
  limited: boolean
  limitKinds: PeerBenchmarkLimitKind[]
  limits: string[]
  note: string | null
}

export type PeerBenchmarkRanking = {
  metric: 'peer_absolute' | 'peer_deviation'
  label: string
  unit: 'tokens' | 'pct'
  scopeLabel: string
  scopeNote: string
  note: string
  unknownCount: number
  partialCount: number
  limitedCount: number
  items: PeerBenchmarkRankItem[]
}

export type PeerBenchmarksPayload = {
  projectKey: string | null
  statsVersion: string
  minSamples: number
  scopeLabel: string
  scopeNote: string
  filterRules: string[]
  pendingTokens: number
  pendingEvents: number
  groups: PeerBaselineGroup[]
  absolute: PeerBenchmarkRanking
  deviation: PeerBenchmarkRanking
  note: string
}

// ── 优化前后对比：两组筛选、实际样本、分布与质量差异 ──────────────────────

export type ComparisonStrategy =
  | 'single_pass'
  | 'multi_dispatch'
  | 'retry_rework'
  | 'sync_collaboration'
  | 'no_dispatch'
  | 'unknown'

export type ComparisonGroupFilter = {
  /** 左闭右开时段 [windowStart, windowEnd)，秒；null 表示不限。 */
  windowStart: number | null
  windowEnd: number | null
  /** 空数组表示不限；多选时取交集（任务任一值命中即可）。 */
  models: string[]
  agents: string[]
  strategies: ComparisonStrategy[]
  /** 多选任务 taskKey（runId::taskId）；为空表示按其他条件筛选。 */
  taskKeys: string[]
  taskTypes: StepCategory[]
}

export type ComparisonGroupInput = {
  label: string
  filter: ComparisonGroupFilter
}

export type ComparisonLoadInput = {
  entityKind?: EntityKind
  botName?: string
  projectKey?: string
  timezone?: string | null
  forceRefresh?: boolean
  groupA: ComparisonGroupInput
  groupB: ComparisonGroupInput
}

export type ComparisonSample = {
  taskKey: string
  runId: string
  taskId: string
  title: string
  taskType: StepCategory
  taskTypeLabel: string
  depsCount: number
  completionCondition: string
  incomplete: boolean
  included: boolean
  exclusionReasons: string[]
  /** 组内所选派发的最早开始到最晚结束（实际执行历时）；累计派发单独列在 dispatchSumSec。 */
  durationSec: number | null
  dispatchSumSec: number | null
  tokens: number | null
  tokensPartial: boolean
  models: string[]
  agents: string[]
  strategy: ComparisonStrategy
  strategyLabel: string
  failed: boolean
  failedDispatchCount: number
  rework: boolean
  reworkDispatches: number
  /** 业务单元首轮验收结果；null 表示未验收/历史缺失，不能当作通过。 */
  firstPass: boolean | null
  firstPassReason: string
  qualityUnitKey: string | null
  qualityFirstResult: QualityFirstResult | null
  qualityFirstPass: QualityFirstPass | null
  /** 是否进入任务级质量比率（失败/返工）分母：终态且统计版本一致，与用量是否缺失无关。 */
  qualityCounted: boolean
  /** null 表示缺少重开事件记录（未知），不得当作未重开。 */
  reopened: boolean | null
  reopenNote: string
}

export type ComparisonDistribution = {
  count: number
  median: number | null
  p90: number | null
}

export type ComparisonRate = {
  numerator: number
  denominator: number
  pct: number | null
  note: string | null
}

export type ComparisonGroupResult = {
  key: 'A' | 'B'
  label: string
  filter: ComparisonGroupFilter
  filterDescriptions: string[]
  scopeLabel: string
  windowStart: number | null
  windowEnd: number | null
  sampleCount: number
  includedCount: number
  incompleteCount: number
  excludedCount: number
  missingCount: number
  durationSec: ComparisonDistribution
  dispatchSumSec: ComparisonDistribution
  tokens: ComparisonDistribution
  firstPass: ComparisonRate
  firstPassUnknownUnits: number
  qualityTaskCount: number
  failed: { count: number; rate: ComparisonRate }
  failedDispatches: number
  rework: { count: number; rate: ComparisonRate }
  reopen: {
    reopened: number | null
    recorded: number
    unknown: number
    rate: ComparisonRate | null
    note: string
  }
  models: string[]
  agents: string[]
  strategies: Array<{ strategy: ComparisonStrategy; label: string; count: number }>
  taskTypes: Array<{ taskType: StepCategory; label: string; count: number }>
  depsMedian: number | null
  limits: string[]
  missingReasons: string[]
  samples: ComparisonSample[]
}

export type ComparisonContinuousDelta = {
  metric: 'durationMedian' | 'durationP90' | 'dispatchSumMedian' | 'dispatchSumP90' | 'tokensMedian' | 'tokensP90'
  kind: 'pct_change'
  unit: 'sec' | 'tokens'
  baseline: number | null
  candidate: number | null
  absoluteDelta: number | null
  /** 百分比变化 (后 − 前) ÷ 前 × 100；前值为零或缺失时为 null，仅展示绝对变化。 */
  deltaPct: number | null
  note: string | null
}

export type ComparisonRateDelta = {
  metric: 'firstPass' | 'failedRate' | 'reworkRate' | 'reopenRate'
  kind: 'pp_diff'
  unit: 'pct'
  baseline: number | null
  candidate: number | null
  /** 百分点差（后 − 前），不是百分比变化。 */
  deltaPp: number | null
  note: string | null
}

export type ComparisonCountDelta = {
  metric: 'failedCount' | 'reworkCount' | 'reopenCount' | 'incompleteCount'
  kind: 'count_diff'
  unit: 'count'
  baseline: number | null
  candidate: number | null
  delta: number | null
  note: string | null
}

export type ComparisonDelta = ComparisonContinuousDelta | ComparisonRateDelta | ComparisonCountDelta

export type ComparisonQualityGuard = {
  fasterGroup: 'A' | 'B' | null
  candidateFaster: boolean
  qualityRegressions: string[]
  efficiencyClaimAllowed: boolean
  reasons: string[]
  note: string
}

export type ComparisonConfounderCode =
  | 'complexity'
  | 'sample_selection'
  | 'strategy_change'
  | 'model_change'
  | 'agent_change'
  | 'stats_version'
  | 'sample_size'
  | 'incomplete_samples'

export type ComparisonConfounder = {
  code: ComparisonConfounderCode
  detected: boolean
  label: string
  message: string
}

export type ComparisonReportItem = {
  label: '已验证事实' | '合理推断' | '数据不足'
  confidence: 'verified' | 'inferred' | 'unknown'
  text: string
  evidence: string[]
}

export type ComparisonReport = {
  schemaVersion: 1
  language: 'zh-CN'
  title: string
  conclusion: ComparisonReportItem[]
  confounders: ComparisonConfounder[]
  causalityNote: string
  verificationSuggestions: string[]
  markdown: string
}

export type ComparisonAiHandoff = {
  summary: string
  question: string
  prompt: string
}

export type ComparisonAvailableTask = {
  taskKey: string
  runId: string
  taskId: string
  title: string
  taskType: StepCategory
  taskTypeLabel: string
  status: string
  dispatchCount: number
}

export type ComparisonAvailable = {
  models: string[]
  agents: string[]
  strategies: Array<{ value: ComparisonStrategy; label: string }>
  taskTypes: Array<{ value: StepCategory; label: string }>
  tasks: ComparisonAvailableTask[]
}

export type ComparisonPayload = {
  projectKey: string | null
  statsVersion: string
  minSamples: number
  scopeLabel: string
  scopeNote: string
  filterRules: string[]
  pendingTokens: number
  pendingEvents: number
  available: ComparisonAvailable
  groups: { A: ComparisonGroupResult; B: ComparisonGroupResult }
  deltas: ComparisonDelta[]
  qualityGuard: ComparisonQualityGuard
  confounders: ComparisonConfounder[]
  report: ComparisonReport
  ai: ComparisonAiHandoff
  note: string
}

export type OverviewTrendPoint = {
  key: string
  startSec: number
  endSec: number
  label: string
  completed: number
  tokens: number
  reworkSec: number
}

export type QualityFirstResult = 'passed' | 'failed' | 'unaccepted' | 'missing'

export type QualityFirstPass = 'passed' | 'not_first_pass' | 'failed_first' | 'excluded'

export type QualityTestState = 'passed' | 'failed' | 'unknown' | 'none'

export type QualityReopenState = 'reopened' | 'none' | 'unknown'

export type QualityStepItem = {
  ref: string
  kind: 'test' | 'review' | 'fix' | 'reopen'
  title: string
  status: string
  at: number | null
  basis: string
}

export type DeliveryUnitQuality = {
  nodeId: string
  label: string
  issueNumber: number | null
  finalState: NodeStatus
  githubState: 'OPEN' | 'CLOSED' | null
  firstResult: QualityFirstResult
  firstResultAt: number | null
  firstResultEvidence: string | null
  firstPass: QualityFirstPass
  firstPassReason: string
  countedInDenominator: boolean
  countedInNumerator: boolean
  excludedReason: string | null
  fixes: number
  fixesAfterAcceptance: number
  fixItems: QualityStepItem[]
  testState: QualityTestState
  testItems: QualityStepItem[]
  reviewRounds: number
  reviewItems: QualityStepItem[]
  reopened: QualityReopenState
  reopenNote: string
  reworkDispatches: number
  reworkSec: number | null
}

export type QualitySummary = {
  unitCount: number
  denominator: number
  numerator: number
  firstPassPct: number | null
  unacceptedCount: number
  missingAcceptanceCount: number
  fixes: number
  fixesAfterAcceptance: number
  reviewRounds: number
  tests: { passed: number; failed: number; unknown: number; none: number }
  reopenUnknown: number
  reopenRecorded: number
  note: string
}

export type RequirementQuality = {
  summary: QualitySummary
  units: DeliveryUnitQuality[]
}

export type OverviewRequirement = {
  specKey: string
  title: string
  shortLabel: string
  color: string
  parentIssueNumber: number | null
  itemNumber: number | null
  itemStatus: string | null
  itemWaitText: string | null
  itemQuestion: string | null
  currentRunId: string | null
  historicalRunIds: string[]
  progressPct: number
  counts: SpecCounts
  deliverySec: number | null
  deliveryState: DurationState
  executionSec: number | null
  activeSec: number | null
  waitSec: number | null
  dispatchSumSec: number | null
  reworkSec: number | null
  reworkPct: number | null
  workerTokens: number
  coordinatorTokens: number
  reworkTokens: number
  reworkTokensPct: number | null
  turns: number
  coverageState: OverviewCoverageState
  dispatchCount: number
  windowDispatchCount: number
  completedSubtasksInWindow: number
  pendingHuman: boolean
  pendingHumanReasons: string[]
  anomalyCount: number
  anomalies: OverviewAnomaly[]
  deliveredInWindow: boolean
  quality: QualitySummary
}

export type OverviewSummary = {
  specCount: number
  requirementsCompleted: number
  deliveredInWindow: number
  subtasksTotal: number
  subtasksCompleted: number
  progressPct: number
  completedSubtasksInWindow: number
  avgDeliverySec: number | null
  activeSec: number
  dispatchSumSec: number
  reworkSec: number
  reworkPct: number | null
  dispatchCount: number
  windowDispatchCount: number
  ongoingCount: number
  workerTokens: number
  coordinatorTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  workerNonCacheTokens: number
  reworkTokens: number
  reworkTokensPct: number | null
  turns: number
  waitingHumanCount: number
  anomalyCount: number
  coverage: OverviewCoverage
  quality: QualitySummary
}

export type OverviewRun = {
  id: string
  objective: string
  taskCount: number
  dispatchCount: number
  updatedAt: string | null
  createdAt: string | null
  coordinatorSessionId: string | null
  linkedSpecKeys: string[]
}

export type OverviewPayload = {
  entityKind: EntityKind
  botName: string | null
  projectKey: string | null
  repo: string | null
  githubMode: 'repo' | 'none'
  range: TimelineRange
  timezone: string
  asOf: number
  generatedAt: string
  windowStart: number | null
  windowEnd: number | null
  states: OverviewState[]
  primaryState: OverviewState
  summary: OverviewSummary
  requirements: OverviewRequirement[]
  rankings: OverviewRankings
  peerBenchmarks: PeerBenchmarksPayload
  attention: OverviewAttention[]
  hints: OverviewHint[]
  trend: OverviewTrendPoint[]
  runs: OverviewRun[]
  emptyMessage: string | null
  offlineCache: {
    active: boolean
    status: GithubSyncStatus
    syncedAt: string | null
    note: string
  }
  freshness: SyncFreshness
}

export type OverviewLoadInput = {
  entityKind?: EntityKind
  botName?: string
  projectKey?: string
  range?: TimelineRange
  timezone?: string | null
  forceRefresh?: boolean
}

// ── 需求详情：通俗解释、质量、任务/派发、用量构成与分析历史 ──────────────

export type RequirementDetailLoadInput = {
  specKey: string
  entityKind?: EntityKind
  botName?: string
  projectKey?: string
  timezone?: string | null
}

export type RequirementDetailTaskDispatch = {
  dispatchId: string
  runId: string
  status: string
  workload: DispatchWorkload
  isRework: boolean
  classificationBasis: string
  signals: DispatchSignalCode[]
  model: string | null
  provenance: TokenProvenance
  provenanceDetail: string
  startTs: number | null
  endTs: number | null
  durationSec: number | null
  ongoing: boolean
  tokensTotal: number
  turns: number
  tokensKnown: boolean
  missingReason: string | null
}

export type RequirementDetailTask = {
  taskId: string
  runId: string
  title: string
  status: NodeStatus
  rawStatus: string
  nodeId: string | null
  nodeLabel: string | null
  category: StepCategory
  workload: DispatchWorkload
  isRework: boolean
  classificationBasis: string
  deps: string[]
  createdAt: number | null
  completedAt: number | null
  durationSec: number | null
  dispatches: RequirementDetailTaskDispatch[]
}

export type RequirementDetailRun = {
  runId: string
  objective: string
  isCurrent: boolean
  taskCount: number
  dispatchCount: number
  createdAt: string | null
}

export type RequirementDetailAttentionKind = AlertKind | 'node_blocked'

export type RequirementDetailAttention = {
  id: string
  severity: AlertSeverity
  kind: RequirementDetailAttentionKind
  summary: string
  tooltip: string
  nodeId: string | null
  runId: string | null
  taskId: string | null
  pendingHuman: boolean
  url: string | null
  analyzeQuestion: string
}

export type RequirementDetailDeadline = {
  state: 'known' | 'unknown'
  at: number | null
  iso: string | null
  source: string
  note: string
}

export type RequirementDetailRetrospective = {
  available: boolean
  headline: string
  facts: string[]
}

export type RequirementDetailInterpretation = {
  phase: 'completed' | 'running' | 'failed' | 'pending'
  phaseLabel: string
  headline: string
  plainLines: string[]
  blockers: RequirementDetailAttention[]
  deadline: RequirementDetailDeadline
  retrospective: RequirementDetailRetrospective | null
}

export type RequirementDetailUsage = {
  worker: TimelineTokenUsage
  coordinator: CoordinatorUsageLedger | null
  combinedTotal: number
  coordinatorSharePct: number | null
  known: {
    workerTotal: number
    coordinatorTotal: number
    combinedTotal: number
  }
  unknown: {
    dispatchMissing: number
    dispatchSummaryOnly: number
    pendingTokens: number
    pendingEvents: number
    untimedTokens: number
    untimedEvents: number
    coordinatorGaps: CoordinatorGap[]
    coordinatorGapTokens: number
    notes: string[]
  }
  reworkTokens: number
  reworkTokensPct: number | null
}

export type RequirementAnalysisLink = {
  analysisId: string
  createdAt: string
  updatedAt: string
  status: AnalysisChatStatus
  statusLabel: string
  questionType: string | null
  question: string | null
  scopeLabel: string | null
  sessionId: string | null
  sessionAddress: string | null
  copyId: string
  requestId: string | null
  operationId: string | null
  snapshotStatus: AnalysisSnapshotStatus
  analysisUsage: AnalysisUsageSummary
  agent: string | null
  model: string | null
  error: { code: string; message: string } | null
}

export type RequirementDetailPayload = {
  entityKind: EntityKind
  botName: string | null
  projectKey: string | null
  generatedAt: string
  asOf: number
  timezone: string
  specKey: string
  title: string
  shortLabel: string
  color: string
  repo: string | null
  parentIssueNumber: number | null
  parentIssueUrl: string | null
  parentIssueState: 'OPEN' | 'CLOSED' | null
  itemNumber: number | null
  itemStatus: string | null
  itemDueAt: string | null
  currentRunId: string | null
  historicalRunIds: string[]
  counts: SpecCounts
  durations: RequirementTimeMetrics
  execution: TimeMetrics
  interpretation: RequirementDetailInterpretation
  quality: RequirementQuality
  runs: RequirementDetailRun[]
  tasks: RequirementDetailTask[]
  attention: RequirementDetailAttention[]
  usage: RequirementDetailUsage
  analyses: RequirementAnalysisLink[]
}

// ── AI 分析对话：能力检测、单次提交、回执区分与复制回退 ─────────────────

export const ANALYSIS_QUESTION_TYPES = ['综合复盘', '耗时', 'Token', '编排', '重复劳动', '自定义问题'] as const
export type AnalysisQuestionType = (typeof ANALYSIS_QUESTION_TYPES)[number]

/** 从详情页发起分析时冻结的对象范围；与快照版本一起写入分析关联，后续不随页面刷新变化。 */
export type AnalysisScopeRef = {
  kind: SnapshotScopeKind
  label?: string | null
  specKey?: string | null
  runId?: string | null
  taskId?: string | null
  dispatchId?: string | null
  entityKind?: EntityKind | null
  botName?: string | null
  projectKey?: string | null
  windowStart?: number | null
  windowEnd?: number | null
}

export type AnalysisPrepareInput = {
  scope: SnapshotScopeRequest
  questionType?: string | null
  question?: string | null
  agent?: string | null
  model?: string | null
}

export type AnalysisPrepareResult = {
  analysisId: string
  snapshotId: string
  revision: number
  versions: SnapshotVersions
  scope: SnapshotResolvedScope
  scopeLabel: string
  asOf: string
  asOfIso: string
  timezone: string
  questionType: AnalysisQuestionType
  question: string | null
  prompt: string
  summary: string
  missingCount: number
  createdAt: string
}

export type AnalysisModelList = {
  agent: string | null
  ids: string[]
  source: string
  hint: string | null
}

export type AnalysisUsageSummary = {
  status: 'unavailable' | 'missing' | 'known'
  total: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  turns: number
  model: string | null
  provider: string | null
  collectedAt: string | null
  note: string
}

export type AnalysisFrozenScope = {
  kind: SnapshotScopeKind | null
  label: string | null
  specKey: string | null
  runId: string | null
  taskId: string | null
  dispatchId: string | null
  entityKind?: EntityKind | null
  botName?: string | null
  projectKey?: string | null
  windowStart?: number | null
  windowEnd?: number | null
  snapshotId: string | null
  revision: number | null
  dataVersion: string | null
  rulesVersion: string | null
  asOfIso: string | null
}

export type AnalysisSnapshotStatus = {
  state: 'not_bound' | 'available' | 'unavailable'
  hint: string | null
}

export type AnalysisWorkspaceOption = {
  id: string
  name: string
  kind: 'worktree' | 'folder'
  branch: string | null
  /** 显式传给 `--worktree` 的本地工作区选择器，禁止依赖当前目录推断。 */
  selector: string
  hostId: string
}

export type AnalysisComponentCheck = {
  available: boolean
  version: string | null
  compatible: boolean
  location: string
  hint: string | null
}

export type AnalysisSkillInstalledCheck = AnalysisComponentCheck & {
  checked: string[]
}

export type AnalysisComponentsStatus = {
  expectedVersion: string
  plugin: AnalysisComponentCheck
  cli: AnalysisComponentCheck
  skill: {
    name: string
    hint: string | null
    bundled: AnalysisComponentCheck
    installed: AnalysisSkillInstalledCheck
    checked: string[]
    copy: {
      source: string
      destinations: string[]
      instruction: string
    }
  }
  sameVersion: boolean
  allAvailable: boolean
  hints: string[]
}

export type AnalysisChatCapabilities = {
  checkedAt: string
  models: AnalysisModelList
  host: {
    apiMajor: number
    apiMinor: number
    /** 宿主 CLI 版本；未取得时为 null。 */
    version: string | null
    versionSource: string
  }
  cli: {
    available: boolean
    discovery: string
    version: string | null
    supportsChatSurface: boolean | null
    hint: string | null
  }
  skill: {
    available: boolean
    name: string
    checked: string[]
    hint: string | null
    version?: string | null
    compatible?: boolean
    bundled?: AnalysisComponentCheck
    installed?: AnalysisSkillInstalledCheck
    copy?: {
      source: string
      destinations: string[]
      instruction: string
    }
  }
  privateIndex: {
    available: boolean
    location: string
    storageKey: string
    hint: string | null
  }
  workspaces: AnalysisWorkspaceOption[]
  identityVerification: {
    method: string
    available: boolean | null
    note: string
  }
  focus: {
    requested: boolean
    tested: boolean
    supported: boolean | null
    note: string
  }
  review: {
    tested: boolean
    supported: boolean | null
    note: string
  }
  controlled: {
    state: 'not_run' | 'simulated' | 'verified'
    hostVersion: string | null
    workspace: string | null
    identityVerifiable: boolean | null
    note: string
  }
  initializationHints: string[]
}

export type AnalysisChatStatus =
  | 'blocked'
  | 'launching'
  | 'launch_rejected'
  | 'launch_unexpected_terminal'
  | 'launch_unconfirmed'
  | 'sending'
  | 'send_rejected'
  | 'send_unconfirmed'
  | 'accepted'
  | 'running'
  | 'completed'
  | 'failed'
  | 'unconfirmed'

export type AnalysisChatStep = {
  at: string
  phase: 'capability' | 'launch' | 'identify' | 'send' | 'wait' | 'replay'
  result: string
  detail: string
}

export type AnalysisChatInput = {
  /** 同一分析对象重复点击必须复用；为空时由 Worker 生成。 */
  analysisId?: string | null
  agent: string
  /** 所选模型 ID；必须显式提供并原样传给 `agent launch --model`，不静默改用默认模型。 */
  model?: string | null
  workspaceId?: string | null
  prompt: string
  summary: string
  questionType?: string | null
  /** 自定义问题或专项补充说明。 */
  question?: string | null
  scopeLabel?: string | null
  /** 点击时冻结的对象范围；与 snapshotId/revision 一起固定报告版本。 */
  scope?: AnalysisScopeRef | null
  snapshotId?: string | null
  revision?: number | null
  focus?: boolean
}

export type AnalysisChatRecord = {
  analysisId: string
  createdAt: string
  updatedAt: string
  status: AnalysisChatStatus
  statusLabel: string
  /** CLI 回执已受理发送请求（不等于 agent 实际完成）。 */
  accepted: boolean
  /** 已取得完成或失败证据。 */
  outcomeConfirmed: boolean
  /** 仅当 wait 返回 done + success 时为 true。 */
  succeeded: boolean
  target: {
    agent: string
    model: string | null
    workspaceId: string | null
    workspaceName: string | null
    worktreeSelector: string | null
    /** launch/show 精确核对用的物理工作区 ID；旧记录可能为 null。 */
    physicalWorktreeId: string | null
    scopeLabel: string | null
    questionType: string | null
    question: string | null
    focusRequested: boolean
  }
  /** 点击时冻结的范围与快照版本，运行中报告沿用该版本。 */
  scope: AnalysisFrozenScope
  snapshotStatus: AnalysisSnapshotStatus
  /** 独立核算的分析会话用量；不计入原任务、沟通列表或项目基准。 */
  analysisUsage: AnalysisUsageSummary
  sessionId: string | null
  sessionAddress: string | null
  requestId: string | null
  operationId: string | null
  retrySafe: boolean
  retryKind: 'launch' | 'send' | 'none'
  identity: {
    verified: boolean
    method: string
    detail: string
    /** 未验证时的独立原因码（空白无位置/位置冲突/非 Chat/身份缺失或不一致/其他）。 */
    code?: string | null
    kindMatched?: boolean | null
    placeVerified?: boolean | null
  } | null
  usage: { note: string }
  error: { code: string; message: string } | null
  result: {
    outcome: string
    turn: 'own' | 'shared' | null
    stage?: string | null
    reason?: string | null
  } | null
  steps: AnalysisChatStep[]
  copyText: string
  fallback: {
    available: true
    reason: string
    hint: string
    copyText: string
    sessionAddress: string | null
    requestId: string | null
    operationId: string | null
  }
  limitations: string[]
}

export type AnalysisChatListOutput = {
  records: AnalysisChatRecord[]
}

// ── 可核验的分析历史：按需读取指定回复、脱敏摘要与跨需求共性问题 ─────────────

export type AnalysisReplyReadStatus = 'available' | 'association_only'

export type AnalysisReplyReason = {
  code: string
  message: string
}

export type AnalysisReplyFactLabel = '已验证事实' | '合理推断' | '数据不足' | '未标注'

export type AnalysisReplyItem = {
  section: string
  label: AnalysisReplyFactLabel
  text: string
  evidenceRefs: string[]
}

export type AnalysisReplySummary = {
  /** 可定位到分析记录与回复轮次的引用，如 analysis-1#turn-1。 */
  turnRef: string
  turnIndex: number
  completedTurns: number
  conclusion: string | null
  evidence: string[]
  evidenceRefs: string[]
  items: AnalysisReplyItem[]
  truncated: boolean
  redacted: true
}

export type AnalysisReplyAssociation = {
  analysisId: string
  sessionId: string | null
  sessionAddress: string | null
  copyId: string
  statusLabel: string
  questionType: string | null
  scopeLabel: string | null
  specKey: string | null
  updatedAt: string
}

export type AnalysisReplyReadResult = {
  status: AnalysisReplyReadStatus
  reason: AnalysisReplyReason | null
  checkedAt: string
  association: AnalysisReplyAssociation
  summary: AnalysisReplySummary | null
  limitations: string[]
}

export type AnalysisChatReadInput = {
  analysisId: string
  limit?: number | null
  /** 用户明确触发按需读取；缺失时 Worker 在调用 agent read 前拒绝并只保留关联。 */
  onDemand?: boolean
}

export type AnalysisCommonIssueKind =
  | 'critical_path'
  | 'wait'
  | 'rework'
  | 'token_peak'
  | 'test_loop'
  | 'evidence_gap'
  | 'repeated_statement'

export type AnalysisIssueOccurrence = {
  analysisId: string
  requirementKey: string
  requirementLabel: string
  section: string
  text: string
  evidenceRefs: string[]
}

export type AnalysisMissingItem = {
  kind: 'analysis' | 'item'
  analysisId: string
  requirementLabel: string | null
  sessionAddress: string | null
  reasonCode: string
  text: string
  evidenceRefs: string[]
}

export type AnalysisCommonIssue = {
  id: string
  kind: AnalysisCommonIssueKind
  title: string
  requirementCount: number
  requirements: string[]
  analysisIds: string[]
  verified: AnalysisIssueOccurrence[]
  inferred: AnalysisIssueOccurrence[]
}

export type AnalysisReflectionDraft = {
  id: string
  kind: 'process' | 'prompt' | 'skill'
  title: string
  target: string
  body: string
  issueIds: string[]
  basedOnAnalysisIds: string[]
  evidenceRefs: string[]
  validation: {
    metrics: string[]
    guardrails: string[]
  }
  autoApplied: false
  requiresHumanReview: true
}

export type AnalysisHistoryScope = {
  entityKind: EntityKind
  botName: string | null
  projectKey: string | null
}

export type AnalysisHistorySynthesizeInput = {
  /** 用户显式选定或明确确认的当前项目分析 ID 清单；不再省略遍历全部历史。 */
  analysisIds: string[]
  scope: AnalysisHistoryScope
}

export type AnalysisHistorySynthesizeResult = {
  generatedAt: string
  access: {
    verified: boolean
    reason: string | null
    message: string | null
  }
  counts: {
    requested: number
    readable: number
    missing: number
    commonIssues: number
  }
  commonIssues: AnalysisCommonIssue[]
  missing: AnalysisMissingItem[]
  drafts: AnalysisReflectionDraft[]
  safety: {
    readOnly: true
    autoApplied: false
    autoExecutes: false
    modifiesConfig: false
    note: string
  }
}

// ── 固定范围与只读复查：面板与只读 CLI 共用同一份私有 SQLite 索引快照 ──

export const SNAPSHOT_SCHEMA_VERSION = 1
export const SNAPSHOT_RULES_VERSION = 'metrics-2026-12.v1'
export const PANEL_RESPONSE_BUDGET_BYTES = 500 * 1024
export const PUSH_BUDGET_BYTES = 200 * 1024

export type SnapshotScopeKind = 'project' | 'requirement' | 'run' | 'task' | 'dispatch' | 'selection'

export type SnapshotScopeRequest = {
  kind: SnapshotScopeKind
  entityKind?: EntityKind
  botName?: string | null
  projectKey?: string | null
  specKey?: string | null
  runId?: string | null
  taskId?: string | null
  dispatchId?: string | null
  range?: TimelineRange
  timezone?: string | null
  /** Selection scope: frozen half-open window `[windowStart, windowEnd)` in epoch seconds. */
  windowStart?: number | null
  windowEnd?: number | null
}

export type SnapshotCreateInput = SnapshotScopeRequest

export type SnapshotIncludedObject = {
  kind: 'requirement' | 'run'
  id: string
  label: string
}

export type SnapshotResolvedScope = {
  kind: SnapshotScopeKind
  label: string
  entityKind: EntityKind | null
  botName: string | null
  projectKey: string | null
  specKey: string | null
  runId: string | null
  taskId: string | null
  dispatchId: string | null
  runIds: string[]
  taskIds: string[]
  dispatchIds: string[]
  /** 项目分析明确列出的纳入对象（需求与 Run）；其他范围可省略。 */
  included?: SnapshotIncludedObject[]
  windowStart: number | null
  windowEnd: number | null
  range: TimelineRange
  /** Frozen box-selection window when this snapshot fixes a time selection. */
  selection?: { start: number; end: number } | null
}

export type SnapshotVersions = {
  revision: number
  schemaVersion: number
  rulesVersion: string
  dataVersion: string
}

export type SnapshotMeta = {
  snapshotId: string
  scope: SnapshotResolvedScope
  tz: string
  asOf: number
  asOfIso: string
  dataAt: string
  versions: SnapshotVersions
  createdAt: string
}

export type SnapshotMissingReason = {
  code: string
  message: string
  tokens?: number
}

export type SnapshotWorkerRunUsage = {
  runId: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  turns: number
  status: TimelineTokenUsage['status']
  dispatchMissing: number
  dispatchSummaryOnly: number
}

export type SnapshotSummaryData = {
  scope: SnapshotResolvedScope
  timezone: string
  asOf: number
  asOfIso: string
  dataAt: string
  versions: SnapshotVersions
  durations: RequirementTimeMetrics
  execution: TimeMetrics
  worker: TimelineTokenUsage
  coordinator: CoordinatorUsageLedger | null
  tokens: {
    workerTotal: number
    coordinatorTotal: number
    combinedTotal: number
    coordinatorSharePct: number | null
    workerByRun: SnapshotWorkerRunUsage[]
    reworkTokens: number
    reworkTokensPct: number | null
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    nonCache: number
    turns: number
    cacheHitRate: number
    primaryModel: string | null
  }
  missingReasons: SnapshotMissingReason[]
}

export type SnapshotTaskDependency = {
  ref: string
  resolved: boolean
  taskKey: string | null
  runId: string | null
  crossRun: boolean
}

export type SnapshotTaskTokenEvent = {
  /** 脱敏哈希事件键，仅用于去重；不保存原生日志标识。 */
  key: string | null
  t: number | null
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type SnapshotTaskDispatch = {
  dispatchId: string
  status: string
  provider: string
  model: string
  provenance: TokenProvenance
  startTs: number | null
  endTs: number | null
  durationSec: number | null
  retryOf: string | null
  followUpOf: string | null
  workload: DispatchWorkload
  isRework: boolean
  reasonCode: DispatchReasonCode
  reason: string
  tokens: TokenBucket
  turns: number
  missingReason: string | null
  /** 脱敏哈希会话键，与 tokenEvents 一起支持按组时段重算与去重。 */
  sessionKey?: string | null
  tokenDetail?: 'events' | 'summary_only' | 'missing'
  tokenEvents?: SnapshotTaskTokenEvent[]
}

export type SnapshotTaskItem = {
  taskKey: string
  runId: string
  taskId: string
  label: string
  status: string
  nodeStatus: NodeStatus
  taskType?: StepCategory
  qualityUnitKey?: string | null
  qualityFirstResult?: QualityFirstResult | null
  qualityFirstPass?: QualityFirstPass | null
  qualityReopened?: QualityReopenState | null
  qualityReopenNote?: string | null
  deps: SnapshotTaskDependency[]
  parentId: string | null
  createdAt: number | null
  completedAt: number | null
  isRework: boolean
  workload: DispatchWorkload
  classificationBasis: string
  tokens: TimelineTokenUsage
  dispatches: SnapshotTaskDispatch[]
}

export type SnapshotTasksData = {
  tasks: SnapshotTaskItem[]
}

export type SnapshotTurnKind = 'worker' | 'coordinator' | 'pending'

export type SnapshotTurnItem = {
  turnId: string
  kind: SnapshotTurnKind
  dispatchId: string | null
  taskId: string | null
  runId: string | null
  provider: string
  model: string
  at: number | null
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  provenance: TokenProvenance | null
  attribution: string
  reason: string | null
  missing: boolean
}

export type SnapshotTurnsData = {
  turns: SnapshotTurnItem[]
}

export type SnapshotTraceKind = 'tool' | 'error' | 'compaction' | 'model_activity'

export type SnapshotTraceEventState =
  | 'paired'
  | 'open'
  | 'missing_return'
  | 'orphan_return'
  | 'point'
  | 'interval'

export type SnapshotTraceConfidence = 'observed' | 'estimated'

export type SnapshotCompactionDetail = {
  trigger: string | null
  preTokens: number | null
  postTokens: number | null
}

export type SnapshotTraceEvent = {
  eventId: string
  /** Opaque reference bound to snapshot, session, object, selection and source version. Never a credential. */
  evidenceRef: string | null
  kind: SnapshotTraceKind
  provider: string
  sessionId: string
  dispatchId: string | null
  turnId: string | null
  callId: string | null
  toolFamily: string | null
  toolName: string | null
  state: SnapshotTraceEventState
  outcome: 'ok' | 'error' | 'unknown' | null
  confidence: SnapshotTraceConfidence
  basis: string
  at: number | null
  start: number | null
  end: number | null
  durationSec: number | null
  usageTurnId: string | null
  errorClass: string | null
  compaction: SnapshotCompactionDetail | null
  missing: boolean
  reason: string | null
  sourceVersion: string | null
  /** Raw agent identity inside the session when the source marks a sub-agent; null/absent means root. */
  agentId?: string | null
  parentAgentId?: string | null
}

export type SnapshotTraceGap = {
  code: string
  message: string
  provider?: string | null
  sessionId?: string | null
  dispatchId?: string | null
  count?: number
  knownTokens?: number | null
}

export type SnapshotProviderCapability =
  | 'usage'
  | 'tool'
  | 'error'
  | 'compaction'
  | 'delegation'
  | 'message'
  | 'model_activity'
  | 'subagent'

export type SnapshotProviderCapabilityStatus = 'covered' | 'missing' | 'unsupported'

export type SnapshotProviderCapabilityCoverage = {
  capability: SnapshotProviderCapability
  status: SnapshotProviderCapabilityStatus
  count: number
  reason: string | null
}

/** Per-provider coverage contract: log version, recognizable fields, observed scope and missing items. */
export type SnapshotProviderCoverage = {
  provider: string
  logVersion: string
  versionBasis: 'declared' | 'inferred' | 'unknown'
  recognizedFields: string[]
  observedFields: string[]
  capabilities: SnapshotProviderCapabilityCoverage[]
  scope: {
    sessions: number
    files: number
    events: number
    usageEvents: number
  }
  knownTokens: number
  missing: Array<{ capability: SnapshotProviderCapability; reason: string }>
  notes: string[]
}

export type SnapshotTraceFilters = {
  sessionId: string | null
  dispatchId: string | null
  kinds: SnapshotTraceKind[]
  turnId: string | null
  aroundTs: number | null
  radiusSec: number | null
  windowStart: number | null
  windowEnd: number | null
}

export type SnapshotTraceData = {
  events: SnapshotTraceEvent[]
  gaps: SnapshotTraceGap[]
  filters: SnapshotTraceFilters
  access: 'verified' | 'unverified'
  coverage?: SnapshotProviderCoverage[]
}
/** One participant lane in the collaboration sequence view. */
export type SnapshotSequenceParticipantKind = 'human' | 'coordinator' | 'worker' | 'subagent' | 'unknown'

export type SnapshotSequenceParticipant = {
  participantId: string
  kind: SnapshotSequenceParticipantKind
  label: string
  sessionId: string | null
  dispatchId: string | null
  runId: string | null
  parentParticipantId: string | null
  agentName: string | null
  basis: string
}

export type SnapshotSequenceEndpoint = {
  participantId: string
  kind: SnapshotSequenceParticipantKind
  label: string
  confirmed: boolean
  sessionId: string | null
  dispatchId: string | null
}

export type SnapshotSequenceEventKind =
  | 'dispatch'
  | 'ask'
  | 'reply'
  | 'delegate'
  | 'return'
  | 'tool'
  | 'error'
  | 'compaction'

export type SnapshotSequenceEventStatus = 'ok' | 'error' | 'in_progress' | 'missing'

export type SnapshotSequenceAnchor = {
  start: number | null
  end: number | null
  participantIds: string[]
  sessionIds: string[]
  dispatchIds: string[]
  runIds: string[]
}

export type SnapshotSequenceEvent = {
  eventId: string
  kind: SnapshotSequenceEventKind
  from: SnapshotSequenceEndpoint
  to: SnapshotSequenceEndpoint
  at: number | null
  start: number | null
  end: number | null
  durationSec: number | null
  status: SnapshotSequenceEventStatus
  basis: string
  source: string
  sessionId: string | null
  dispatchId: string | null
  runId: string | null
  taskId: string | null
  callId: string | null
  messageId: string | null
  replyToEventId: string | null
  retry: boolean
  retryOf: string | null
  retryBasis: string | null
  followUpOf: string | null
  toolFamily: string | null
  toolCategory: string | null
  toolName: string | null
  standalone: boolean
  replyDelaySec: number | null
  gapKind: 'reply_interval_only' | null
  idleSec: null
  parallelWith: string[]
  delegateEventId: string | null
  confidence: 'observed' | 'inferred' | 'unknown'
  timelineAnchor: SnapshotSequenceAnchor
}

export type SnapshotSequenceToolGroup = {
  groupId: string
  participantId: string
  toolCategory: string
  toolFamily: string
  start: number | null
  end: number | null
  count: number
  eventIds: string[]
  defaultCollapsed: true
}

export type SnapshotSequenceParallelWindow = {
  parallelId: string
  start: number
  end: number
  durationSec: number
  participantIds: string[]
  dispatchIds: string[]
  basis: string
  detail: string
  timelineAnchor: SnapshotSequenceAnchor
}

export type SnapshotSequenceFilters = {
  participantId: string | null
  sessionId: string | null
  dispatchId: string | null
  toolFamily: string | null
  kinds: SnapshotSequenceEventKind[]
  windowStart: number | null
  windowEnd: number | null
}

export type SnapshotSequenceData = {
  participants: SnapshotSequenceParticipant[]
  events: SnapshotSequenceEvent[]
  toolGroups: SnapshotSequenceToolGroup[]
  parallelWindows: SnapshotSequenceParallelWindow[]
  gaps: SnapshotTraceGap[]
  filters: SnapshotSequenceFilters
  access: 'verified' | 'unverified'
  notes: string[]
  window: { start: number | null; end: number | null }
  coverage?: SnapshotProviderCoverage[]
}
export type SnapshotSequenceCore = {
  participants: SnapshotSequenceParticipant[]
  events: SnapshotSequenceEvent[]
  parallelWindows: SnapshotSequenceParallelWindow[]
  gaps: SnapshotTraceGap[]
  notes: string[]
  coverage?: SnapshotProviderCoverage[]
}

/** Structural usage record extracted from raw trace sources for waterfall agent attribution (no raw text). */
export type SnapshotTraceUsageRecord = {
  usageId: string
  sessionId: string
  dispatchId: string | null
  agentId: string | null
  parentAgentId: string | null
  turnId: string | null
  at: number | null
  model: string | null
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type SnapshotWaterfallRowKind =
  | 'session'
  | 'agent'
  | 'model'
  | 'tool'
  | 'test'
  | 'wait'
  | 'delegation'
  | 'error'
  | 'compaction'

export type SnapshotWaterfallRowState = 'header' | 'interval' | 'point' | 'open' | 'unknown'

export type SnapshotWaterfallTokens = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  turns: number
}

export type SnapshotWaterfallRow = {
  rowId: string
  dispatchId: string | null
  sessionId: string | null
  agentId: string | null
  parentAgentId: string | null
  kind: SnapshotWaterfallRowKind
  label: string
  toolFamily: string | null
  toolName: string | null
  model: string | null
  state: SnapshotWaterfallRowState
  start: number | null
  end: number | null
  at: number | null
  durationSec: number | null
  /** 0-based lane within the agent's tool/test pool; overlapping intervals never share a lane. */
  lane: number
  confidence: SnapshotTraceConfidence
  outcome: 'ok' | 'error' | 'unknown' | null
  eventId: string | null
  evidenceRef: string | null
  usageTurnId: string | null
  tokens: SnapshotWaterfallTokens | null
  reason: string | null
  missing: boolean
}

export type SnapshotWaterfallAgent = {
  agentId: string
  parentAgentId: string | null
  depth: number
  kind: 'root' | 'subagent'
  label: string
  provider: string
  sessionId: string
  dispatchId: string | null
  model: string | null
  /** 自身用量：只计该 Agent 自身、去重后的用量事件。 */
  selfTokens: TokenBucket
  /** 自身活动：模型活动/直接工具/测试区间并集，不含纯委派等待。 */
  selfActiveSec: number
  selfEventCount: number
  /** 委派等待：该 Agent 发起委派调用到返回的区间并集。 */
  delegationWaitSec: number
  idleWaitSec: number
  /** 子树汇总：自身与全部后代去重并集；多个节点引用同一事件只算一次。 */
  subtreeTokens: TokenBucket
  /** 子树累计活跃：各 Agent 自身活动并集求和（按 METRICS「累计 Agent 时长」口径）。 */
  subtreeActiveSec: number
  subtreeEventCount: number
  subtreeAgentCount: number
  descendants: string[]
  hasEstimatedActivity: boolean
}

export type SnapshotWaterfallFocus = {
  agentId: string
  label: string
  selfTokens: TokenBucket
  selfActiveSec: number
  selfEventCount: number
  delegationWaitSec: number
  idleWaitSec: number
  subtreeTokens: TokenBucket
  subtreeActiveSec: number
  subtreeEventCount: number
  subtreeAgentCount: number
  descendants: string[]
  hasEstimatedActivity: boolean
}

export type SnapshotWaterfallSummary = {
  /** 全部 Agent 非等待区间并集长度；测试与工具重叠只计一次。 */
  activeSec: number
  /** 各 Agent 自身活动并集求和（累计 Agent 时长）。 */
  selfActiveSec: number
  delegationWaitSec: number
  idleWaitSec: number
  waitSec: number
  tokens: TokenBucket
  agentCount: number
  intervalCount: number
  pointCount: number
  headerCount: number
  openCount: number
  unknownCount: number
  estimatedCount: number
  rowCount: number
}

export type SnapshotWaterfallFilters = {
  dispatchId: string | null
  agentId: string | null
}

export type SnapshotWaterfallData = {
  access: 'verified' | 'unverified'
  focus: SnapshotWaterfallFocus | null
  agents: SnapshotWaterfallAgent[]
  rows: SnapshotWaterfallRow[]
  summary: SnapshotWaterfallSummary
  gaps: SnapshotTraceGap[]
  filters: SnapshotWaterfallFilters
  coverage?: SnapshotProviderCoverage[]
}

export type SnapshotEvidenceSelectionInput = {
  dispatchId?: string | null
  turnId?: string | null
  windowStart?: number | null
  windowEnd?: number | null
}

export type SnapshotEvidenceSnippet = {
  text: string
  chars: number
  maxChars: number
  truncated: boolean
  redacted: boolean
  lineStart: number
  lineEnd: number
}

export type SnapshotEvidenceBindingView = {
  sessionId: string
  dispatchId: string | null
  turnId: string | null
  objectKey: string
  sourceVersion: string
  selection: {
    dispatchId: string | null
    turnId: string | null
    windowStart: number | null
    windowEnd: number | null
  }
}

export type SnapshotEvidenceStatus = 'ok' | 'denied' | 'expired' | 'not_found' | 'unavailable'

export type SnapshotEvidenceData = {
  ref: string
  status: SnapshotEvidenceStatus
  available: boolean
  reason: string
  snippet: SnapshotEvidenceSnippet | null
  known: SnapshotTraceEvent | null
  binding: SnapshotEvidenceBindingView | null
  gaps: SnapshotTraceGap[]
  maxChars: number
}

/**
 * Host-attested caller context for a panel/editor request. Comes from the host request
 * context, never from panel input payloads.
 */
export type SnapshotAccessCaller = {
  panelId: string | null
  surface: 'panel' | 'editor' | null
  contributionId: string | null
}

export type SnapshotEvidenceTrustTarget =
  | { kind: 'trace'; filters: SnapshotTraceFilters }
  | { kind: 'waterfall'; filters: SnapshotWaterfallFilters }
  | { kind: 'sequence'; filters: SnapshotSequenceFilters }
  | { kind: 'selection'; filters: SnapshotSelectionFilters }
  | { kind: 'evidence'; ref: string; selection: SnapshotEvidenceSelectionInput }

/**
 * Verification input handed to a trusted host/Worker-side access port. The port attests that
 * the caller may read restricted trace/evidence data for this snapshot scope. Panel input and
 * index contents are never authority; when no trusted port is available the Worker denies body.
 */
export type SnapshotEvidenceTrustRequest = {
  operation: 'trace' | 'waterfall' | 'sequence' | 'selection' | 'evidence'
  caller: SnapshotAccessCaller
  snapshot: {
    snapshotId: string
    revision: number
    dataVersion: string
    scope: SnapshotResolvedScope
  }
  target: SnapshotEvidenceTrustTarget
}

export type SnapshotEvidenceTrustDecision =
  | { verified: true; method: string; detail?: string }
  | { verified: false; reason: string; message: string }

export type SnapshotEvidenceTrustPort = {
  verify(request: SnapshotEvidenceTrustRequest): SnapshotEvidenceTrustDecision | Promise<SnapshotEvidenceTrustDecision>
}

/** Stored in the private index only: structural locator + sanitized event metadata, never raw text. */
export type SnapshotEvidenceBindingRow = {
  ref: string
  eventId: string
  kind: SnapshotTraceKind
  provider: string
  sessionId: string
  dispatchId: string | null
  turnId: string | null
  objectKey: string
  scopeKind: SnapshotScopeKind
  sourceVersion: string
  fileIndex: number
  fileVersion: string
  lineStart: number
  lineEnd: number
  selection: {
    dispatchId: string | null
    turnId: string | null
    windowStart: number | null
    windowEnd: number | null
  }
  event: SnapshotTraceEvent
}

export type SnapshotTraceSessionRecord = {
  sessionId: string
  dispatchId: string | null
  runId: string | null
  provider: string
  sourceVersion: string | null
  status: 'indexed' | 'unavailable' | 'unsupported'
  reason: string | null
}

export type SnapshotQueryKind = 'summary' | 'tasks' | 'turns' | 'trace' | 'waterfall' | 'sequence' | 'selection' | 'evidence'

/** Box-selection usage projection over deduped usage events; shared by panel, read-only CLI and report. */
export type SnapshotSelectionGranularity = 'events' | 'buckets'

export type SnapshotSelectionFilters = {
  dispatchId: string | null
  windowStart: number | null
  windowEnd: number | null
  granularity: SnapshotSelectionGranularity
  bucketSec: number | null
}

export type SnapshotSelectionUsage = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  nonCache: number
  turns: number
  cacheHitRate: number
}

export type SnapshotSelectionCumulative = {
  total: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type SnapshotSelectionLocate = {
  dispatchId: string | null
  waterfallRowId: string
  eventId: string | null
}

export type SnapshotSelectionPoint = {
  turnId: string
  at: number
  kind: SnapshotTurnKind
  dispatchId: string | null
  taskId: string | null
  runId: string | null
  provider: string
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  nonCache: number
  cumulative: SnapshotSelectionCumulative
  missing: boolean
  provenance: TokenProvenance | null
  attribution: string
  reason: string | null
  isPeak: boolean
  locate: SnapshotSelectionLocate
}

export type SnapshotSelectionBucket = {
  index: number
  bucketStart: number
  bucketEnd: number
  usage: SnapshotSelectionUsage
  turns: number
  peakTurnId: string | null
  peakAt: number | null
  cumulativeStart: SnapshotSelectionCumulative
  cumulativeEnd: SnapshotSelectionCumulative
  hasEvents: boolean
}

export type SnapshotSelectionCallRelation = 'same_usage_record' | 'same_dispatch_nearby' | 'usage_only'

export type SnapshotSelectionCallLink = {
  eventId: string | null
  waterfallRowId: string
  kind: SnapshotTraceKind | 'usage'
  dispatchId: string | null
  sessionId: string | null
  toolName: string | null
  toolFamily: string | null
  errorClass: string | null
  at: number | null
  relation: SnapshotSelectionCallRelation
  causal: false
  note: string
}

export type SnapshotSelectionAdjacentTool = {
  eventId: string
  waterfallRowId: string
  toolName: string | null
  toolFamily: string | null
  outcome: 'ok' | 'error' | 'unknown' | null
  at: number | null
  deltaSec: number | null
  relation: 'time_adjacent'
  causal: false
  note: string
}

export type SnapshotSelectionPeak = {
  turnId: string
  at: number | null
  total: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  model: string | null
  dispatchId: string | null
  taskId: string | null
  runId: string | null
  locate: SnapshotSelectionLocate
  call: SnapshotSelectionCallLink | null
  adjacentToolReturns: SnapshotSelectionAdjacentTool[]
  causal: false
  note: string
}

export type SnapshotSelectionModelTokens = {
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  turns: number
}

export type SnapshotSelectionUnitPrices = {
  input: number | null
  output: number | null
  cacheRead: number | null
  /** Null when the price depends on an unobserved condition (e.g. cache write TTL). */
  cacheWrite: number | null
  /** Official 5-minute cache write price when the source distinguishes TTLs. */
  cacheWrite5m?: number | null
  /** Official 1-hour cache write price when the source distinguishes TTLs. */
  cacheWrite1h?: number | null
}

export type SnapshotSelectionModelPrice = {
  model: string
  /** All events for this model (selected usage total breakdown; counted once). */
  tokens: SnapshotSelectionModelTokens
  /** True only when every event of this model was priced. */
  priced: boolean
  /** True when some events were priced and some were unpriced (e.g. unresolved cache write TTL). */
  partiallyPriced: boolean
  currency: string | null
  unitPrices: SnapshotSelectionUnitPrices | null
  source: string | null
  sourceUrl: string | null
  basis: string | null
  effectiveFrom: string | null
  verifiedAt: string | null
  referenceEstimate: boolean
  catalogVersion: string | null
  /** Sum of priced events only; null when no event of this model was priced. */
  cost: number | null
  pricedTurns: number
  uncoveredTurns: number
  pricedTokens: number
  uncoveredTokens: number
  uncoveredReasons: string[]
  reason: string | null
}

export type SnapshotSelectionPricing = {
  currency: 'USD'
  unit: 'per_1M_tokens'
  catalogVersion: string
  source: string
  sourceUrl: string
  basis: string
  effectiveFrom: string | null
  verifiedAt: string
  referenceEstimate: true
  models: SnapshotSelectionModelPrice[]
  /** Sum of all priced events across fully priced and partially priced models. */
  pricedSubtotal: number
  /** Number of events included in pricedSubtotal. */
  pricedTurns: number
  pricedModels: string[]
  partialModels: string[]
  unpricedModels: string[]
  uncoveredTokens: number
  uncoveredTurns: number
  note: string
}

export type SnapshotSelectionMarker = {
  eventId: string
  kind: SnapshotTraceKind
  at: number | null
  start: number | null
  end: number | null
  durationSec: number | null
  state: SnapshotTraceEventState
  confidence: SnapshotTraceConfidence
  dispatchId: string | null
  sessionId: string
  toolFamily: string | null
  toolName: string | null
  errorClass: string | null
  outcome: 'ok' | 'error' | 'unknown' | null
  usageTurnId: string | null
  missing: boolean
}

export type SnapshotSelectionBackgroundUsage = {
  turnId: string
  kind: SnapshotTurnKind
  at: number | null
  dispatchId: string | null
  taskId: string | null
  runId: string | null
  provider: string
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  position: 'before' | 'after'
  deltaSec: number | null
  counted: false
  note: string
}

export type SnapshotSelectionBackgroundTrace = SnapshotSelectionMarker & {
  position: 'before' | 'after'
  deltaSec: number | null
  counted: false
  note: string
}

export type SnapshotSelectionCoordinatorUsage = {
  usage: SnapshotSelectionUsage
  events: number
  estimated: true
}

export type SnapshotSelectionPendingUsage = {
  total: number
  events: number
  reasons: Array<{ reason: string; events: number; tokens: number }>
}

export type SnapshotSelectionData = {
  filters: SnapshotSelectionFilters
  window: {
    start: number
    end: number
    asOf: number
    asOfIso: string
    clippedByAsOf: boolean
  }
  status: 'ok' | 'partial' | 'unknown'
  usage: SnapshotSelectionUsage
  coordinator: SnapshotSelectionCoordinatorUsage
  pending: SnapshotSelectionPendingUsage
  turns: number
  cumulativeStart: SnapshotSelectionCumulative
  cumulativeEnd: SnapshotSelectionCumulative
  granularity: SnapshotSelectionGranularity
  bucketSec: number | null
  bucketCount: number
  points: SnapshotSelectionPoint[]
  buckets: SnapshotSelectionBucket[]
  peak: SnapshotSelectionPeak | null
  pricing: SnapshotSelectionPricing
  markers: {
    access: 'verified' | 'unverified'
    events: SnapshotSelectionMarker[]
    total: number
    truncated: boolean
    gaps: SnapshotTraceGap[]
  }
  background: {
    usage: SnapshotSelectionBackgroundUsage[]
    trace: SnapshotSelectionBackgroundTrace[]
    note: string
  }
  gaps: SnapshotTraceGap[]
  notes: string[]
}

/** Safe projection embedded in deterministic reports; usage/cutoff/pricing match panel and CLI selection queries. */
export type SnapshotSelectionReport = {
  filters: SnapshotSelectionFilters
  window: SnapshotSelectionData['window']
  status: SnapshotSelectionData['status']
  usage: SnapshotSelectionUsage
  coordinator: SnapshotSelectionCoordinatorUsage
  pending: SnapshotSelectionPendingUsage
  cumulativeStart: SnapshotSelectionCumulative
  cumulativeEnd: SnapshotSelectionCumulative
  peak: SnapshotSelectionPeak | null
  pricing: SnapshotSelectionPricing
  background: SnapshotSelectionData['background']
  gaps: SnapshotTraceGap[]
  notes: string[]
}

export type SnapshotPageInfo = {
  kind: SnapshotQueryKind
  limit: number
  offset: number
  returned: number
  total: number
  hasMore: boolean
  nextCursor: string | null
  bytes: number
  budgetBytes: number
  paged: boolean
  note: string | null
}

export type SnapshotQueryInput = {
  snapshotId: string
  revision: number
  kind: SnapshotQueryKind
  limit?: number
  cursor?: string | null
  dispatchId?: string | null
  sessionId?: string | null
  /** waterfall：聚焦 Agent（含其后代）；其他查询忽略。 */
  agentId?: string | null
  turnId?: string | null
  kinds?: SnapshotTraceKind[] | null
  aroundTs?: number | null
  radiusSec?: number | null
  windowStart?: number | null
  windowEnd?: number | null
  participantId?: string | null
  toolFamily?: string | null
  sequenceKinds?: SnapshotSequenceEventKind[] | null
  /** selection：放大到原始用量事件或缩小按桶汇总。 */
  granularity?: SnapshotSelectionGranularity | null
  bucketSec?: number | null
  ref?: string | null
  selection?: SnapshotEvidenceSelectionInput | null
  maxChars?: number | null
}

export type SnapshotQueryData =
  | SnapshotSummaryData
  | SnapshotTasksData
  | SnapshotTurnsData
  | SnapshotTraceData
  | SnapshotWaterfallData
  | SnapshotSequenceData
  | SnapshotSelectionData
  | SnapshotEvidenceData

export type SnapshotQueryResponse<T extends SnapshotQueryData = SnapshotQueryData> = {
  meta: SnapshotMeta
  kind: SnapshotQueryKind
  page: SnapshotPageInfo
  data: T
}

export type SnapshotIndexStatus = {
  available: boolean
  compatible: boolean
  /** Relative display location only; the index never stores absolute paths. */
  location: string
  schemaVersion: number | null
  expectedSchemaVersion: number
  rulesVersion: string | null
  hint: string | null
}

export type SnapshotCreateResponse = {
  meta: SnapshotMeta
  index: SnapshotIndexStatus
}

export type SnapshotRebuildOutput = {
  ok: true
  clearedSnapshots: number
  message: string
}

// ── 可追溯中文复盘报告：同一固定快照的确定性报告渲染与事实标签 ─────────────

export type AnalysisFactConfidence = 'verified' | 'inferred' | 'unknown'

export type AnalysisFactLabel = '已验证事实' | '合理推断' | '数据不足'

export type AnalysisReportItem = {
  label: AnalysisFactLabel
  confidence: AnalysisFactConfidence
  text: string
  evidenceRefs: string[]
}

export type AnalysisReportSectionKey =
  | 'conclusion'
  | 'duration'
  | 'tokens'
  | 'causes'
  | 'recommendations'
  | 'evidence'

export type AnalysisReportSection = {
  key: AnalysisReportSectionKey
  title: string
  items: AnalysisReportItem[]
}

export type AnalysisReportGap = {
  code: string
  message: string
  kind?: string
  tokens?: number
}

export type AnalysisReportCriticalPath = {
  status: CriticalPathStatus
  pathTaskIds: string[]
  pathLabels: string[]
  lengthSec: number | null
  slackByTask: Record<string, number>
  gaps: Array<{ code: string; kind?: string; message: string }>
}

export type AnalysisSuggestionDraft = {
  id: string
  kind: 'prompt' | 'skill' | 'agents'
  title: string
  body: string
  autoApplied: false
  requiresHumanReview: true
  validation: {
    metrics: string[]
    guardrails: string[]
  }
}

export type AnalysisReportSafety = {
  readOnly: true
  recordsAreUntrusted: true
  executesRecordCommands: false
  autoModifiesCodeOrConfig: false
  humanApprovalRequiredForDrafts: true
  note: string
}

export type AnalysisReport = {
  schemaVersion: 1
  language: 'zh-CN'
  title: string
  meta: {
    snapshotId: string
    revision: number
    asOf: number | null
    asOfIso: string
    dataAt: string
    timezone: string
    rulesVersion: string
    schemaVersion: number
    dataVersion: string
    scopeKind: string
    scopeLabel: string
    runIds: string[]
    taskIds: string[]
    dispatchIds: string[]
    questionType: string | null
  }
  sections: Record<AnalysisReportSectionKey, AnalysisReportSection>
  markdown: string
  criticalPath: AnalysisReportCriticalPath
  drafts: AnalysisSuggestionDraft[]
  gaps: AnalysisReportGap[]
  selection?: SnapshotSelectionReport | null
  safety: AnalysisReportSafety
}

export type SnapshotReportInput = {
  snapshotId: string
  revision: number
  questionType?: string | null
  /** Optional selection window override; defaults to the snapshot's frozen selection window. */
  windowStart?: number | null
  windowEnd?: number | null
}

export type AnalysisReportPageInfo = {
  kind: 'report'
  limit: number
  offset: number
  returned: number
  total: number
  hasMore: boolean
  nextCursor: null
  bytes: number
  budgetBytes: number
  paged: false
  note: null
}

export type SnapshotReportResponse = {
  meta: SnapshotMeta
  kind: 'report'
  page: AnalysisReportPageInfo
  data: AnalysisReport
}

declare module 'orca' {
  interface PluginRequests {
    'panel.hello': { input: PanelHelloInput; output: PanelHelloOutput }
    'panel.bye': { input: Record<string, never> | undefined; output: { ok: true } }
    'projects.list': { input: Record<string, never> | undefined; output: ProjectsListResponse }
    'dashboard.load': { input: DashboardLoadInput; output: DashboardPayload }
    'timeline.load': { input: TimelineLoadInput; output: TimelinePayload }
    'overview.load': { input: OverviewLoadInput | undefined; output: OverviewPayload }
    'comparison.load': { input: ComparisonLoadInput; output: ComparisonPayload }
    'requirement.detail': { input: RequirementDetailLoadInput; output: RequirementDetailPayload }
    'spec.steps': { input: SpecStepsInput; output: SpecStepsPayload }
    'task.detail': { input: TaskDetailInput; output: TaskDetailPayload }
    'sync.refresh': { input: SyncRefreshInput; output: SyncRefreshOutput }
    'nav.openTab': { input: PendingFocus | undefined; output: NavResult }
    'nav.openTarget': { input: NavTargetInput; output: NavResult }
    'settings.get': { input: Record<string, never> | undefined; output: PluginSettings }
    'settings.update': { input: SettingsUpdateInput; output: PluginSettings }
    'analysis.components': {
      input: Record<string, never> | undefined
      output: AnalysisComponentsStatus
    }
    'analysis.prepare': {
      input: AnalysisPrepareInput
      output: AnalysisPrepareResult
    }
    'analysis.chat.capabilities': {
      input: { workspaceId?: string | null; agent?: string | null } | undefined
      output: AnalysisChatCapabilities
    }
    'analysis.chat.start': { input: AnalysisChatInput; output: AnalysisChatRecord }
    'analysis.chat.wait': {
      input: { analysisId: string; timeoutSec?: number }
      output: AnalysisChatRecord
    }
    'analysis.chat.replay': {
      input: { analysisId: string }
      output: AnalysisChatRecord
    }
    'analysis.chat.list': {
      input: Record<string, never> | undefined
      output: AnalysisChatListOutput
    }
    'analysis.chat.read': {
      input: AnalysisChatReadInput
      output: AnalysisReplyReadResult
    }
    'analysis.history.synthesize': {
      input: AnalysisHistorySynthesizeInput | undefined
      output: AnalysisHistorySynthesizeResult
    }
    'snapshot.create': { input: SnapshotCreateInput; output: SnapshotCreateResponse }
    'snapshot.query': {
      input: SnapshotQueryInput
      output: SnapshotQueryResponse
    }
    'snapshot.report': {
      input: SnapshotReportInput
      output: SnapshotReportResponse
    }
    'snapshot.status': {
      input: Record<string, never> | undefined
      output: SnapshotIndexStatus
    }
    'snapshot.initialize': {
      input: Record<string, never> | undefined
      output: SnapshotIndexStatus
    }
    'snapshot.rebuild': {
      input: Record<string, never> | undefined
      output: SnapshotRebuildOutput
    }
  }
  interface PluginPanelEvents {
    'sync.patch': SyncPatchEvent
  }
}
