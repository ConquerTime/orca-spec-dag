import type { OverviewLoadInput, TimelineTokenUsage, TimeMetrics } from './protocol.ts'
export type CollaborationScope = OverviewLoadInput & {
  runId?: string | null
  specKey?: string | null
  windowStart?: number
  windowEnd?: number
}

export type FlowRow = {
  run: string
  label: string
  relation: string
  outcome: string
  note: string
  at: number | null
  until: number | null
  ids: string[]
  taskRef?: string
}

export type Finding = {
  kind: 'failure' | 'handoff' | 'schedule' | 'question'
  id: string
  title: string
  count: number
  rank: number
  time: number
  fact: string
  gap: string
  action: string
  verify: string
  rows: FlowRow[]
}

import type { SnapshotCreateResponse } from './protocol_snapshot.ts'

export type CollaborationRef = { version: string; finding: string }
export type CollaborationSummary = {
  metrics: TimeMetrics
  totalSolo: number
  usage: TimelineTokenUsage
  coordinator: number | null
  undated: number
  broken: number
  retries: number
  cancelled: number
  questions: { answered: number; closed: number; pending: number } | null
  keep: FindingBrief | null
  top: FindingBrief[]
  total: number
  requirements: number
  links: number
  runs: number
  included: number
  denominator: number | null
  omitted: { id: string; count: number }[]
  mixed: number
  unknown: number
  available: boolean
  start: number | null
  end: number
  asOf: number
  version: string
  timezone: string
  dataAt: string | null
  rules: string
  quality: { total: number; known: number; passed: number }
}
export type FindingBrief = Omit<Finding, 'rows'> & { total: number; hasEvidence: boolean }
export type CollaborationDetail = { rows: FlowRow[]; findings: FindingBrief[]; next: string | null }
declare module 'orca' {
  interface PluginRequests {
    'collaboration.load': { input: CollaborationScope; output: CollaborationSummary }
    'collaboration.detail': {
      input: { version: string; finding?: string; cursor?: string | null }
      output: CollaborationDetail
    }
    'collaboration.evidence': { input: CollaborationRef & { row: number }; output: SnapshotCreateResponse }
  }
}
