// 需求详情领域类型与请求（自 protocol.ts 按领域拆分，经 protocol.ts 重新导出以保持原有对外接口）。

import type {
  AlertKind,
  AlertSeverity,
  CoordinatorGap,
  CoordinatorUsageLedger,
  DispatchAttribution,
  DispatchSignalCode,
  DispatchWorkload,
  EntityKind,
  NodeStatus,
  RequirementTimeMetrics,
  SpecCounts,
  StepCategory,
  TimeMetrics,
  TimelineTokenUsage,
  TokenProvenance
} from './protocol.ts'
import type {
  AnalysisChatStatus,
  AnalysisSnapshotStatus,
  AnalysisUsageSummary
} from './protocol_analysis.ts'
import type { RequirementQuality } from './protocol_overview.ts'

// ── 需求详情：通俗解释、质量、任务/派发、用量构成与分析历史 ──────────────

export type RequirementDetailLoadInput = {
  specKey: string
  entityKind?: EntityKind
  botName?: string
  projectKey?: string
  timezone?: string | null
}

export type RequirementDetailTaskDispatch = {
  attribution?: DispatchAttribution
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

declare module 'orca' {
  interface PluginRequests {
    'requirement.detail': { input: RequirementDetailLoadInput; output: RequirementDetailPayload }
  }
}
