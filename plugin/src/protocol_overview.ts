// 项目总览、同类基准、优化前后对比与业务交付质量类型与请求（自 protocol.ts 按领域拆分，经 protocol.ts 重新导出以保持原有对外接口）。

import type {
  AlertKind,
  AlertSeverity,
  DurationState,
  EntityKind,
  GithubSyncStatus,
  NodeStatus,
  SpecCounts,
  StepCategory,
  SyncFreshness,
  TimelineRange
} from './protocol.ts'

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
  collaboration?: import('./protocol_collaboration.ts').CollaborationRef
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
  readyWait?: ComparisonDistribution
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
  mixedCoordinator?: boolean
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

declare module 'orca' {
  interface PluginRequests {
    'overview.load': { input: OverviewLoadInput | undefined; output: OverviewPayload }
    'comparison.load': { input: ComparisonLoadInput; output: ComparisonPayload }
  }
}
