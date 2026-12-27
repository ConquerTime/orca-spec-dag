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
export type NavigationMode = 'overview' | 'spec' | 'run' | 'timeline' | 'sequence' | 'collaboration'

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
  | 'mixed_items'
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

export type DispatchAttribution = {
  item: number | null
  basis: 'origin' | 'link' | 'inherited' | 'run' | 'conflict' | 'unknown'
  issue: number | null
  inferredIssue?: number
  pr: number | null
}
export type ItemCoverage = Record<'origin' | 'link' | 'inherited' | 'run' | 'other' | 'pending', number>

export type SpecSwimlane = {
  attribution?: ItemCoverage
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
  attribution?: DispatchAttribution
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
  collaborationId?: string
  collaborationRange?: TimelineRange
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
  /** 未匹配子票的汇总节点需显式指定，缺省保留整轮查询。 */
  slotNodeId?: string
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
  specKey?: string | null
  botName?: string
  projectKey?: string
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
  /** 分组成员、计数和计时按同一个投影版本更新。 */
  title?: string
  taskIds?: string[]
  time?: TimeMetrics
  reworkCount?: number
  pendingCount?: number
  maxTurns?: number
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

export * from './protocol_collaboration.ts'
export * from './protocol_overview.ts'
export * from './protocol_requirement.ts'
export * from './protocol_analysis.ts'
export * from './protocol_snapshot.ts'
export * from './protocol_report.ts'

declare module 'orca' {
  interface PluginRequests {
    'panel.response.next': {
      input: { responseId: string; offset: number }
      output: import('./panelResponse.ts').ResponsePart
    }
    'panel.hello': { input: PanelHelloInput; output: PanelHelloOutput }
    'panel.bye': { input: Record<string, never> | undefined; output: { ok: true } }
    'projects.list': { input: Record<string, never> | undefined; output: ProjectsListResponse }
    'dashboard.load': { input: DashboardLoadInput; output: DashboardPayload }
    'timeline.load': { input: TimelineLoadInput; output: TimelinePayload }
    'spec.steps': { input: SpecStepsInput; output: SpecStepsPayload }
    'task.detail': { input: TaskDetailInput; output: TaskDetailPayload }
    'sync.refresh': { input: SyncRefreshInput; output: SyncRefreshOutput }
    'nav.openTab': { input: PendingFocus | undefined; output: NavResult }
    'nav.openTarget': { input: NavTargetInput; output: NavResult }
    'settings.get': { input: Record<string, never> | undefined; output: PluginSettings }
    'settings.update': { input: SettingsUpdateInput; output: PluginSettings }
  }
  interface PluginPanelEvents {
    'sync.patch': SyncPatchEvent
  }
}
