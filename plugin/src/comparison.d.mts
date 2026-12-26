import type {
  ComparisonGroupInput,
  ComparisonPayload,
  ComparisonStrategy,
  DispatchWorkload,
  QualityFirstPass,
  QualityFirstResult,
  QualityReopenState,
  StepCategory
} from './protocol.ts'

export declare const COMPARISON_STATS_VERSION: string
export declare const COMPARISON_MIN_SAMPLES: number
export declare const COMPARISON_STRATEGY_LABELS: Record<ComparisonStrategy, string>
export declare const COMPARISON_STRATEGIES: ComparisonStrategy[]

export type ComparisonTokenEvent = {
  key?: string | null
  t: number | null
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type ComparisonDispatchInput = {
  dispatchId: string
  startTs: number | null
  endTs: number | null
  status: string
  model: string | null
  agent: string | null
  isRework: boolean
  retryOrFollowUp: boolean
  workload?: DispatchWorkload
  tokenDetail: 'events' | 'summary_only' | 'missing'
  tokenEvents?: ComparisonTokenEvent[]
  eventSessionKey?: string | null
  summaryTotal?: number | null
}

export type ComparisonQualityUnitInput = {
  key: string
  firstResult: QualityFirstResult
  firstPass: QualityFirstPass
  reopened: QualityReopenState
  reopenNote?: string | null
}

export type ComparisonTaskInput = {
  taskKey: string
  runId: string
  taskId: string
  title: string
  status: string
  depsCount: number
  taskType: StepCategory
  isRework: boolean
  qualityUnit?: ComparisonQualityUnitInput | null
  dispatches: ComparisonDispatchInput[]
  statsVersion?: string | null
  reopened?: boolean | null
}

export type ComparisonBuildInput = {
  groupA: ComparisonGroupInput
  groupB: ComparisonGroupInput
  tasks: ComparisonTaskInput[]
  nowSec: number
  projectKey?: string | null
  projectLabel?: string | null
  timezone?: string | null
  statsVersion?: string
  minSamples?: number
  pendingTokens?: number
  pendingEvents?: number
}

export declare function buildComparison(opts: ComparisonBuildInput): ComparisonPayload
