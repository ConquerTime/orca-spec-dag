// Worker-side deterministic report service over the fixed private snapshot index.
// Uses the same safe summary/tasks/turns queries as the panel and read-only CLI, and
// only reads restricted trace metadata when the host side verifier accepts the caller.

import { buildAnalysisReport } from './analysisReport.mjs'
import {
  PANEL_RESPONSE_BUDGET_BYTES,
  type SnapshotMeta,
  type SnapshotQueryResponse,
  type SnapshotReportInput,
  type SnapshotReportResponse,
  type SnapshotSummaryData,
  type SnapshotTaskItem,
  type SnapshotTasksData,
  type SnapshotTraceData,
  type SnapshotTurnsData
} from './protocol.ts'
import { querySnapshot, type SnapshotQueryOptions } from './snapshotIndex.ts'

function pagingError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = 'response_too_large'
  return err
}

export async function buildSnapshotReport(
  indexDir: string,
  input: SnapshotReportInput,
  options?: SnapshotQueryOptions
): Promise<SnapshotReportResponse> {
  const snapshotId = typeof input?.snapshotId === 'string' ? input.snapshotId.trim() : ''
  if (!snapshotId) {
    const err = new Error('缺少快照标识 snapshotId') as Error & { code: string }
    err.code = 'invalid_params'
    throw err
  }
  const revision = input?.revision
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) {
    const err = new Error('缺少固定版本 revision：旧版本不会被静默替换为最新数据，请重新固定范围。') as Error & { code: string }
    err.code = 'invalid_params'
    throw err
  }
  const summaryResp = (await querySnapshot(indexDir, {
    snapshotId,
    revision,
    kind: 'summary'
  })) as SnapshotQueryResponse<SnapshotSummaryData>
  const meta = summaryResp.meta as SnapshotMeta

  const tasks: SnapshotTaskItem[] = []
  let cursor: string | null = null
  let pages = 0
  do {
    const res = (await querySnapshot(indexDir, {
      snapshotId,
      revision,
      kind: 'tasks',
      limit: 5000,
      ...(cursor ? { cursor } : {})
    })) as SnapshotQueryResponse<SnapshotTasksData>
    tasks.push(...res.data.tasks)
    cursor = res.page.nextCursor
    pages += 1
    if (pages > 100) throw pagingError('任务明细分页超过上限，无法生成完整报告；请缩小范围。')
  } while (cursor)

  const turns: SnapshotQueryResponse<SnapshotTurnsData>['data']['turns'] = []
  cursor = null
  pages = 0
  do {
    const res = (await querySnapshot(indexDir, {
      snapshotId,
      revision,
      kind: 'turns',
      limit: 5000,
      ...(cursor ? { cursor } : {})
    })) as SnapshotQueryResponse<SnapshotTurnsData>
    turns.push(...res.data.turns)
    cursor = res.page.nextCursor
    pages += 1
    if (pages > 100) throw pagingError('逐轮用量分页超过上限，无法生成完整报告；请缩小范围。')
  } while (cursor)

  const traceResp = (await querySnapshot(
    indexDir,
    {
      snapshotId,
      revision,
      kind: 'trace'
    },
    options
  )) as SnapshotQueryResponse<SnapshotTraceData>

  const report = buildAnalysisReport({
    meta,
    summary: summaryResp.data,
    tasks,
    turns,
    trace: {
      access: traceResp.data.access,
      events: traceResp.data.events,
      gaps: traceResp.data.gaps
    },
    questionType: input?.questionType ?? null
  })

  const response = {
    meta,
    kind: 'report',
    page: {
      kind: 'report',
      limit: 1,
      offset: 0,
      returned: 1,
      total: 1,
      hasMore: false,
      nextCursor: null,
      bytes: 0,
      budgetBytes: PANEL_RESPONSE_BUDGET_BYTES,
      paged: false,
      note: null
    },
    data: report
  } as SnapshotReportResponse
  const measured = Buffer.byteLength(JSON.stringify(response), 'utf8')
  if (measured > PANEL_RESPONSE_BUDGET_BYTES) {
    throw pagingError('报告响应超过 500 KiB 预算，无法返回；请缩小范围。')
  }
  response.page.bytes = measured
  return response
}
