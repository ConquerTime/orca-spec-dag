import type {
  AnalysisReport,
  SnapshotMeta,
  SnapshotSummaryData,
  SnapshotTaskItem,
  SnapshotTraceEvent,
  SnapshotTraceGap,
  SnapshotTurnItem
} from './protocol.ts'

export type AnalysisReportTraceInput = {
  access: 'verified' | 'unverified'
  events?: SnapshotTraceEvent[]
  gaps?: SnapshotTraceGap[]
}

export type AnalysisReportInput = {
  meta: SnapshotMeta
  summary: SnapshotSummaryData
  tasks: SnapshotTaskItem[]
  turns: SnapshotTurnItem[]
  trace?: AnalysisReportTraceInput
  questionType?: string | null
}

export function buildAnalysisReport(input: AnalysisReportInput): AnalysisReport
export function sanitizeReportText(raw: unknown, maxLen?: number): string
