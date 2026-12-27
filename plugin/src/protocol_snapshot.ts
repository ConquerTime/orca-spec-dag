// 固定范围快照、追踪、时序、瀑布与选区领域类型与请求（自 protocol.ts 按领域拆分，经 protocol.ts 重新导出以保持原有对外接口）。

import type {
  CoordinatorUsageLedger,
  DispatchReasonCode,
  DispatchAttribution,
  ItemCoverage,
  DispatchWorkload,
  EntityKind,
  NodeStatus,
  RequirementTimeMetrics,
  StepCategory,
  TimeMetrics,
  TimelineRange,
  TimelineTokenUsage,
  TokenBucket,
  TokenProvenance
} from './protocol.ts'
import type { QualityFirstPass, QualityFirstResult, QualityReopenState } from './protocol_overview.ts'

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
  itemAttribution?: ItemCoverage & { version: 'item-v1' }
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
  attribution?: DispatchAttribution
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
  activity?: { covered: number; total: number; overlap: number | null }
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

declare module 'orca' {
  interface PluginRequests {
    'snapshot.create': { input: SnapshotCreateInput; output: SnapshotCreateResponse }
    'snapshot.query': {
      input: SnapshotQueryInput
      output: SnapshotQueryResponse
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
}
