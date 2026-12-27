// 确定性中文复盘报告领域类型与请求（自 protocol.ts 按领域拆分，经 protocol.ts 重新导出以保持原有对外接口）。

import type { CriticalPathStatus } from './protocol.ts'
import type { SnapshotMeta, SnapshotSelectionReport } from './protocol_snapshot.ts'

// ── 可追溯中文复盘报告：同一固定快照的确定性报告渲染与事实标签 ─────────────

export type AnalysisFactConfidence = 'verified' | 'inferred' | 'unknown'

export type AnalysisFactLabel = '已验证事实' | '合理推断' | '数据不足'

export type AnalysisReportItem = {
  label: AnalysisFactLabel
  confidence: AnalysisFactConfidence
  text: string
  evidenceRefs: string[]
}

export type AnalysisReportSectionKey =
  | 'conclusion'
  | 'duration'
  | 'tokens'
  | 'causes'
  | 'recommendations'
  | 'evidence'

export type AnalysisReportSection = {
  key: AnalysisReportSectionKey
  title: string
  items: AnalysisReportItem[]
}

export type AnalysisReportGap = {
  code: string
  message: string
  kind?: string
  tokens?: number
}

export type AnalysisReportCriticalPath = {
  status: CriticalPathStatus
  provisional: boolean
  /** 仅在完整依赖图时给出主关键路径；部分覆盖时为空，不宣称全局关键。 */
  pathTaskIds: string[]
  pathLabels: string[]
  criticalPaths: string[][]
  lengthSec: number | null
  /** 缺口子图上仍可解释的局部链路与长度。 */
  localPaths: string[][]
  localPathLengthSec: number | null
  excludedTaskIds: string[]
  measuredElapsedSec: number | null
  unexplainedGapSec: number | null
  slackByTask: Record<string, number>
  gaps: Array<{ code: string; kind?: string; message: string }>
}

export type AnalysisSuggestionDraft = {
  id: string
  kind: 'prompt' | 'skill' | 'agents'
  title: string
  body: string
  autoApplied: false
  requiresHumanReview: true
  validation: {
    metrics: string[]
    guardrails: string[]
  }
}

export type AnalysisReportSafety = {
  readOnly: true
  recordsAreUntrusted: true
  executesRecordCommands: false
  autoModifiesCodeOrConfig: false
  humanApprovalRequiredForDrafts: true
  note: string
}

export type AnalysisReport = {
  schemaVersion: 1
  language: 'zh-CN'
  title: string
  meta: {
    snapshotId: string
    revision: number
    asOf: number | null
    asOfIso: string
    dataAt: string
    timezone: string
    rulesVersion: string
    schemaVersion: number
    dataVersion: string
    scopeKind: string
    scopeLabel: string
    runIds: string[]
    taskIds: string[]
    dispatchIds: string[]
    questionType: string | null
  }
  sections: Record<AnalysisReportSectionKey, AnalysisReportSection>
  markdown: string
  criticalPath: AnalysisReportCriticalPath
  drafts: AnalysisSuggestionDraft[]
  gaps: AnalysisReportGap[]
  selection?: SnapshotSelectionReport | null
  safety: AnalysisReportSafety
}

export type SnapshotReportInput = {
  snapshotId: string
  revision: number
  questionType?: string | null
  /** Optional selection window override; defaults to the snapshot's frozen selection window. */
  windowStart?: number | null
  windowEnd?: number | null
}

export type AnalysisReportPageInfo = {
  kind: 'report'
  limit: number
  offset: number
  returned: number
  total: number
  hasMore: boolean
  nextCursor: null
  bytes: number
  budgetBytes: number
  paged: false
  note: null
}

export type SnapshotReportResponse = {
  meta: SnapshotMeta
  kind: 'report'
  page: AnalysisReportPageInfo
  data: AnalysisReport
}

declare module 'orca' {
  interface PluginRequests {
    'snapshot.report': {
      input: SnapshotReportInput
      output: SnapshotReportResponse
    }
  }
}
