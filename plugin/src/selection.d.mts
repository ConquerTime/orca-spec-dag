import type {
  SnapshotMeta,
  SnapshotQueryResponse,
  SnapshotResolvedScope,
  SnapshotSelectionData,
  SnapshotSelectionGranularity,
  SnapshotSelectionReport,
  SnapshotTraceEvent,
  SnapshotTraceGap,
  SnapshotTurnItem
} from './protocol.ts'

export type SelectionBuildInput = {
  scope: SnapshotResolvedScope
  asOf: number
  asOfIso: string
  turns: SnapshotTurnItem[]
  traceEvents?: SnapshotTraceEvent[] | null
  markersAccess?: 'verified' | 'unverified' | null
  markersGap?: SnapshotTraceGap | null
  filters: {
    dispatchId?: string | null
    windowStart?: number | null
    windowEnd?: number | null
    granularity?: SnapshotSelectionGranularity | null
    bucketSec?: number | null
  }
}

export function buildSelectionData(input: SelectionBuildInput): SnapshotSelectionData
export function selectionReportProjection(data: SnapshotSelectionData): SnapshotSelectionReport
export function paginateSelectionResponse(
  meta: SnapshotMeta,
  data: SnapshotSelectionData,
  opts: { limit?: number; offset?: number; budgetBytes?: number }
): SnapshotQueryResponse<SnapshotSelectionData>
