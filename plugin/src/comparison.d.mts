import type {
  ComparisonGroupInput,
  ComparisonPayload,
  ComparisonStrategy,
  StepCategory
} from './protocol.ts'

export declare const COMPARISON_STATS_VERSION: string
export declare const COMPARISON_MIN_SAMPLES: number
export declare const COMPARISON_STRATEGY_LABELS: Record<ComparisonStrategy, string>
export declare const COMPARISON_STRATEGIES: ComparisonStrategy[]

export type ComparisonDispatchInput = {
  dispatchId: string
  startTs: number | null
  endTs: number | null
  status: string
  tokens: number | null
  tokensPartial: boolean
  model: string | null
  agent: string | null
  isRework: boolean
  retryOrFollowUp: boolean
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
