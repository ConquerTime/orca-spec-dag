// AI 分析与可核验历史领域类型与请求（自 protocol.ts 按领域拆分，经 protocol.ts 重新导出以保持原有对外接口）。

import type { EntityKind } from './protocol.ts'
import type {
  SnapshotResolvedScope,
  SnapshotScopeKind,
  SnapshotScopeRequest,
  SnapshotVersions
} from './protocol_snapshot.ts'

// ── AI 分析对话：能力检测、单次提交、回执区分与复制回退 ─────────────────

export const ANALYSIS_QUESTION_TYPES = ['综合复盘', '耗时', 'Token', '编排', '重复劳动', '自定义问题'] as const
export type AnalysisQuestionType = (typeof ANALYSIS_QUESTION_TYPES)[number]

/** 从详情页发起分析时冻结的对象范围；与快照版本一起写入分析关联，后续不随页面刷新变化。 */
export type AnalysisScopeRef = {
  kind: SnapshotScopeKind
  label?: string | null
  specKey?: string | null
  runId?: string | null
  taskId?: string | null
  dispatchId?: string | null
  entityKind?: EntityKind | null
  botName?: string | null
  projectKey?: string | null
  windowStart?: number | null
  windowEnd?: number | null
}

export type AnalysisPrepareInput = {
  collaboration?: import('./protocol_collaboration.ts').CollaborationRef
  scope: SnapshotScopeRequest
  questionType?: string | null
  question?: string | null
  agent?: string | null
  model?: string | null
}

export type AnalysisPrepareResult = {
  analysisId: string
  snapshotId: string
  revision: number
  versions: SnapshotVersions
  scope: SnapshotResolvedScope
  scopeLabel: string
  asOf: string
  asOfIso: string
  timezone: string
  questionType: AnalysisQuestionType
  question: string | null
  prompt: string
  summary: string
  missingCount: number
  createdAt: string
}

export type AnalysisModelList = {
  agent: string | null
  ids: string[]
  source: string
  hint: string | null
}

export type AnalysisUsageSummary = {
  status: 'unavailable' | 'missing' | 'known'
  total: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  turns: number
  model: string | null
  provider: string | null
  collectedAt: string | null
  note: string
}

export type AnalysisFrozenScope = {
  kind: SnapshotScopeKind | null
  label: string | null
  specKey: string | null
  runId: string | null
  taskId: string | null
  dispatchId: string | null
  entityKind?: EntityKind | null
  botName?: string | null
  projectKey?: string | null
  windowStart?: number | null
  windowEnd?: number | null
  snapshotId: string | null
  revision: number | null
  dataVersion: string | null
  rulesVersion: string | null
  asOfIso: string | null
}

export type AnalysisSnapshotStatus = {
  state: 'not_bound' | 'available' | 'unavailable'
  hint: string | null
}

export type AnalysisWorkspaceOption = {
  id: string
  name: string
  kind: 'worktree' | 'folder'
  branch: string | null
  /** 显式传给 `--worktree` 的本地工作区选择器，禁止依赖当前目录推断。 */
  selector: string
  hostId: string
}

export type AnalysisComponentCheck = {
  available: boolean
  version: string | null
  compatible: boolean
  location: string
  hint: string | null
}

export type AnalysisSkillInstalledCheck = AnalysisComponentCheck & {
  checked: string[]
}

export type AnalysisComponentsStatus = {
  expectedVersion: string
  plugin: AnalysisComponentCheck
  cli: AnalysisComponentCheck
  skill: {
    name: string
    hint: string | null
    bundled: AnalysisComponentCheck
    installed: AnalysisSkillInstalledCheck
    checked: string[]
    copy: {
      source: string
      destinations: string[]
      instruction: string
    }
  }
  sameVersion: boolean
  allAvailable: boolean
  hints: string[]
}

export type AnalysisChatCapabilities = {
  checkedAt: string
  models: AnalysisModelList
  host: {
    apiMajor: number
    apiMinor: number
    /** 宿主 CLI 版本；未取得时为 null。 */
    version: string | null
    versionSource: string
  }
  cli: {
    available: boolean
    discovery: string
    version: string | null
    supportsChatSurface: boolean | null
    hint: string | null
  }
  skill: {
    available: boolean
    name: string
    checked: string[]
    hint: string | null
    version?: string | null
    compatible?: boolean
    bundled?: AnalysisComponentCheck
    installed?: AnalysisSkillInstalledCheck
    copy?: {
      source: string
      destinations: string[]
      instruction: string
    }
  }
  privateIndex: {
    available: boolean
    location: string
    storageKey: string
    hint: string | null
  }
  workspaces: AnalysisWorkspaceOption[]
  identityVerification: {
    method: string
    available: boolean | null
    note: string
  }
  focus: {
    requested: boolean
    tested: boolean
    supported: boolean | null
    note: string
  }
  review: {
    tested: boolean
    supported: boolean | null
    note: string
  }
  controlled: {
    state: 'not_run' | 'simulated' | 'verified'
    hostVersion: string | null
    workspace: string | null
    identityVerifiable: boolean | null
    note: string
  }
  initializationHints: string[]
}

export type AnalysisChatStatus =
  | 'blocked'
  | 'launching'
  | 'launch_rejected'
  | 'launch_unexpected_terminal'
  | 'launch_unconfirmed'
  | 'sending'
  | 'send_rejected'
  | 'send_unconfirmed'
  | 'accepted'
  | 'running'
  | 'completed'
  | 'failed'
  | 'unconfirmed'

export type AnalysisChatStep = {
  at: string
  phase: 'capability' | 'launch' | 'identify' | 'send' | 'wait' | 'replay'
  result: string
  detail: string
}

export type AnalysisChatInput = {
  /** 同一分析对象重复点击必须复用；为空时由 Worker 生成。 */
  analysisId?: string | null
  agent: string
  /** 所选模型 ID；必须显式提供并原样传给 `agent launch --model`，不静默改用默认模型。 */
  model?: string | null
  workspaceId?: string | null
  prompt: string
  summary: string
  questionType?: string | null
  /** 自定义问题或专项补充说明。 */
  question?: string | null
  scopeLabel?: string | null
  /** 点击时冻结的对象范围；与 snapshotId/revision 一起固定报告版本。 */
  scope?: AnalysisScopeRef | null
  snapshotId?: string | null
  revision?: number | null
  focus?: boolean
}

export type AnalysisChatRecord = {
  analysisId: string
  createdAt: string
  updatedAt: string
  status: AnalysisChatStatus
  statusLabel: string
  /** CLI 回执已受理发送请求（不等于 agent 实际完成）。 */
  accepted: boolean
  /** 已取得完成或失败证据。 */
  outcomeConfirmed: boolean
  /** 仅当 wait 返回 done + success 时为 true。 */
  succeeded: boolean
  target: {
    agent: string
    model: string | null
    workspaceId: string | null
    workspaceName: string | null
    worktreeSelector: string | null
    /** launch/show 精确核对用的物理工作区 ID；旧记录可能为 null。 */
    physicalWorktreeId: string | null
    scopeLabel: string | null
    questionType: string | null
    question: string | null
    focusRequested: boolean
  }
  /** 点击时冻结的范围与快照版本，运行中报告沿用该版本。 */
  scope: AnalysisFrozenScope
  snapshotStatus: AnalysisSnapshotStatus
  /** 独立核算的分析会话用量；不计入原任务、沟通列表或项目基准。 */
  analysisUsage: AnalysisUsageSummary
  sessionId: string | null
  sessionAddress: string | null
  requestId: string | null
  operationId: string | null
  retrySafe: boolean
  retryKind: 'launch' | 'send' | 'none'
  identity: {
    verified: boolean
    method: string
    detail: string
    /** 未验证时的独立原因码（空白无位置/位置冲突/非 Chat/身份缺失或不一致/其他）。 */
    code?: string | null
    kindMatched?: boolean | null
    placeVerified?: boolean | null
  } | null
  usage: { note: string }
  error: { code: string; message: string } | null
  result: {
    outcome: string
    turn: 'own' | 'shared' | null
    stage?: string | null
    reason?: string | null
  } | null
  steps: AnalysisChatStep[]
  copyText: string
  fallback: {
    available: true
    reason: string
    hint: string
    copyText: string
    sessionAddress: string | null
    requestId: string | null
    operationId: string | null
  }
  limitations: string[]
}

export type AnalysisChatListOutput = {
  records: AnalysisChatRecord[]
}

// ── 可核验的分析历史：按需读取指定回复、脱敏摘要与跨需求共性问题 ─────────────

export type AnalysisReplyReadStatus = 'available' | 'association_only'

export type AnalysisReplyReason = {
  code: string
  message: string
}

export type AnalysisReplyFactLabel = '已验证事实' | '合理推断' | '数据不足' | '未标注'

export type AnalysisReplyItem = {
  section: string
  label: AnalysisReplyFactLabel
  text: string
  evidenceRefs: string[]
}

export type AnalysisReplySummary = {
  /** 可定位到分析记录与回复轮次的引用，如 analysis-1#turn-1。 */
  turnRef: string
  turnIndex: number
  completedTurns: number
  conclusion: string | null
  evidence: string[]
  evidenceRefs: string[]
  items: AnalysisReplyItem[]
  truncated: boolean
  redacted: true
}

export type AnalysisReplyAssociation = {
  analysisId: string
  sessionId: string | null
  sessionAddress: string | null
  copyId: string
  statusLabel: string
  questionType: string | null
  scopeLabel: string | null
  specKey: string | null
  updatedAt: string
}

export type AnalysisReplyReadResult = {
  status: AnalysisReplyReadStatus
  reason: AnalysisReplyReason | null
  checkedAt: string
  association: AnalysisReplyAssociation
  summary: AnalysisReplySummary | null
  limitations: string[]
}

export type AnalysisChatReadInput = {
  analysisId: string
  limit?: number | null
  /** 用户明确触发按需读取；缺失时 Worker 在调用 agent read 前拒绝并只保留关联。 */
  onDemand?: boolean
}

export type AnalysisCommonIssueKind =
  | 'critical_path'
  | 'wait'
  | 'rework'
  | 'token_peak'
  | 'test_loop'
  | 'evidence_gap'
  | 'repeated_statement'

export type AnalysisIssueOccurrence = {
  analysisId: string
  requirementKey: string
  requirementLabel: string
  section: string
  text: string
  evidenceRefs: string[]
}

export type AnalysisMissingItem = {
  kind: 'analysis' | 'item'
  analysisId: string
  requirementLabel: string | null
  sessionAddress: string | null
  reasonCode: string
  text: string
  evidenceRefs: string[]
}

export type AnalysisCommonIssue = {
  id: string
  kind: AnalysisCommonIssueKind
  title: string
  requirementCount: number
  requirements: string[]
  analysisIds: string[]
  verified: AnalysisIssueOccurrence[]
  inferred: AnalysisIssueOccurrence[]
}

export type AnalysisReflectionDraft = {
  id: string
  kind: 'process' | 'prompt' | 'skill'
  title: string
  target: string
  body: string
  issueIds: string[]
  basedOnAnalysisIds: string[]
  evidenceRefs: string[]
  validation: {
    metrics: string[]
    guardrails: string[]
  }
  autoApplied: false
  requiresHumanReview: true
}

export type AnalysisHistoryScope = {
  entityKind: EntityKind
  botName: string | null
  projectKey: string | null
}

export type AnalysisHistorySynthesizeInput = {
  /** 用户显式选定或明确确认的当前项目分析 ID 清单；不再省略遍历全部历史。 */
  analysisIds: string[]
  scope: AnalysisHistoryScope
}

export type AnalysisHistorySynthesizeResult = {
  generatedAt: string
  access: {
    verified: boolean
    reason: string | null
    message: string | null
  }
  counts: {
    requested: number
    readable: number
    missing: number
    commonIssues: number
  }
  commonIssues: AnalysisCommonIssue[]
  missing: AnalysisMissingItem[]
  drafts: AnalysisReflectionDraft[]
  safety: {
    readOnly: true
    autoApplied: false
    autoExecutes: false
    modifiesConfig: false
    note: string
  }
}

declare module 'orca' {
  interface PluginRequests {
    'analysis.components': {
      input: Record<string, never> | undefined
      output: AnalysisComponentsStatus
    }
    'analysis.prepare': {
      input: AnalysisPrepareInput
      output: AnalysisPrepareResult
    }
    'analysis.chat.capabilities': {
      input: { workspaceId?: string | null; agent?: string | null } | undefined
      output: AnalysisChatCapabilities
    }
    'analysis.chat.start': { input: AnalysisChatInput; output: AnalysisChatRecord }
    'analysis.chat.wait': {
      input: { analysisId: string; timeoutSec?: number }
      output: AnalysisChatRecord
    }
    'analysis.chat.replay': {
      input: { analysisId: string }
      output: AnalysisChatRecord
    }
    'analysis.chat.list': {
      input: Record<string, never> | undefined
      output: AnalysisChatListOutput
    }
    'analysis.chat.read': {
      input: AnalysisChatReadInput
      output: AnalysisReplyReadResult
    }
    'analysis.history.synthesize': {
      input: AnalysisHistorySynthesizeInput | undefined
      output: AnalysisHistorySynthesizeResult
    }
  }
}
