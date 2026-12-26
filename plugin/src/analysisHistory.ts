// 可核验的分析历史：解析 `orca agent read --json` 的对话轮次，生成脱敏摘要，
// 并汇总多个需求反复出现的问题与可人工评估的修改草案。纯数据变换，不执行记录中的指令，
// 不写配置、不启动会话、不发送消息。

import { sanitizeReportText } from './analysisReport.mjs'
import type {
  AnalysisCommonIssue,
  AnalysisCommonIssueKind,
  AnalysisHistorySynthesizeResult,
  AnalysisIssueOccurrence,
  AnalysisMissingItem,
  AnalysisReflectionDraft,
  AnalysisReplyAssociation,
  AnalysisReplyFactLabel,
  AnalysisReplyItem,
  AnalysisReplyReadResult,
  AnalysisReplySummary
} from './protocol.ts'

export type ReplyReadSource =
  | { kind: 'cli'; result: unknown }
  | { kind: 'error'; code: string; message: string }

export type ReplyReadInput = {
  association: AnalysisReplyAssociation
  requestText?: string | null
  checkedAt: string
  source: ReplyReadSource
}

export type HistoryReadingAssociation = AnalysisReplyAssociation & {
  requirementKey: string
  requirementLabel: string
}

export type HistoryReadingEntry =
  | {
      association: HistoryReadingAssociation
      read: AnalysisReplyReadResult
    }
  | {
      association: HistoryReadingAssociation
      read: null
      reason: { code: string; message: string }
    }

export type HistorySynthesisInput = {
  generatedAt: string
  requestedCount?: number
  entries: HistoryReadingEntry[]
}

type IssueRule = {
  kind: AnalysisCommonIssueKind
  title: string
  keywords: string[]
}

const ISSUE_RULES: IssueRule[] = [
  { kind: 'rework', title: '返工、重试与重复劳动', keywords: ['返工', '重复', '重试', '修复'] },
  { kind: 'wait', title: '等待、排队与协调瓶颈', keywords: ['等待', '排队', '空窗', '协调瓶颈', '串行', '阻塞'] },
  { kind: 'critical_path', title: '关键路径与依赖制约', keywords: ['关键路径', '最长环节', '最长链', '依赖', '关键任务'] },
  { kind: 'token_peak', title: 'Token 集中与上下文开销', keywords: ['token', '缓存', '压缩', '输入突增', '用量集中', '消耗集中'] },
  { kind: 'test_loop', title: '测试与验收循环', keywords: ['测试', '验收'] },
  { kind: 'evidence_gap', title: '数据缺口与取证受限', keywords: ['数据不足', '未核验', '无法核验', '数据缺口', '工具缺口', '缺口', '缺少'] }
]

const DRAFT_PLAN: Record<AnalysisCommonIssueKind, { kind: 'process' | 'prompt' | 'skill'; target: string; title: string; metrics: string[] }> = {
  critical_path: {
    kind: 'process',
    target: '交付流程 / 任务派发检查清单',
    title: '流程草案：优先处理关键路径与依赖',
    metrics: ['交付/执行历时', '关键路径长度', '可延迟时间', '一次通过率']
  },
  wait: {
    kind: 'process',
    target: '交付流程 / 并行与等待检查',
    title: '流程草案：减少等待与协调瓶颈',
    metrics: ['空窗与等待时长', '平均并行度', '累计派发耗时', '返工率']
  },
  rework: {
    kind: 'process',
    target: '交付流程 / 返工触发条件',
    title: '流程草案：把返工限制在有证据的阶段',
    metrics: ['返工耗时与 Token', '首次通过率', '重试次数', '验收通过率']
  },
  test_loop: {
    kind: 'process',
    target: '交付流程 / 测试与验收前置',
    title: '流程草案：前置测试反馈与验收核对',
    metrics: ['测试一次通过率', '验收通过率', '返工次数', '交付历时']
  },
  token_peak: {
    kind: 'prompt',
    target: '分析提示词 / Token 分项追问',
    title: '提示词草案：先核对 Token 分项再判断优化',
    metrics: ['Worker/协调者 Token 分列', '缓存读写与新增输入', '逐轮用量峰值', '交付历时']
  },
  evidence_gap: {
    kind: 'skill',
    target: 'analyze-task Skill / 取证顺序',
    title: 'Skill 草案：先核对数据缺口再下结论',
    metrics: ['缺口保留率', '事实标签完整率', '追踪与证据引用可核对率', '一次通过率']
  },
  repeated_statement: {
    kind: 'prompt',
    target: '分析提示词 / 共性问题追问',
    title: '提示词草案：对重复问题追加验证步骤',
    metrics: ['重复问题定位率', '分析记录引用完整率', '返工耗时与 Token', '验收通过率']
  }
}

const DRAFT_GUARDRAILS = ['验收通过率不下降', '测试一次通过率不下降', '返工与失败率不上升', '不自动修改代码、配置或派发状态']

type IssueBucket = {
  kind: AnalysisCommonIssueKind
  title: string
  key: string
  verified: AnalysisIssueOccurrence[]
  inferred: AnalysisIssueOccurrence[]
  requirementKeys: string[]
  requirementLabels: string[]
  analysisIds: string[]
}

function classifyIssue(text: string): { kind: AnalysisCommonIssueKind; title: string; key: string } | null {
  const lower = text.toLowerCase()
  for (const rule of ISSUE_RULES) {
    if (rule.keywords.some((keyword) => lower.includes(keyword))) {
      return { kind: rule.kind, title: rule.title, key: rule.kind }
    }
  }
  return null
}

function pushUnique(list: string[], value: string): void {
  if (value && !list.includes(value)) list.push(value)
}

/** 多个需求重复出现的问题按主题归并；缺失与推断分别列出，草案仅作人工评估。 */
export function buildHistorySynthesis(input: HistorySynthesisInput): AnalysisHistorySynthesizeResult {
  const buckets = new Map<string, IssueBucket>()
  const missing: AnalysisMissingItem[] = []
  const entries = Array.isArray(input?.entries) ? input.entries : []
  let readable = 0

  for (const entry of entries) {
    const assoc = entry.association
    const requirementLabel = sanitizeReportText(assoc.requirementLabel || assoc.scopeLabel || assoc.specKey || assoc.analysisId, 120)
    if (!entry.read) {
      const code = sanitizeReportText(entry.reason.code || 'unreadable', 80) || 'unreadable'
      missing.push({
        kind: 'analysis',
        analysisId: assoc.analysisId,
        requirementLabel,
        sessionAddress: assoc.sessionAddress,
        reasonCode: code,
        text: sanitizeReportText(entry.reason.message || '无法读取该分析回复，仅保留关联。', 220),
        evidenceRefs: []
      })
      continue
    }
    if (entry.read.status !== 'available' || !entry.read.summary) {
      const reason = entry.read.reason
      missing.push({
        kind: 'analysis',
        analysisId: assoc.analysisId,
        requirementLabel,
        sessionAddress: assoc.sessionAddress,
        reasonCode: sanitizeReportText(reason?.code || 'association_only', 80) || 'association_only',
        text: sanitizeReportText(reason?.message || '对话不可读取，仅保留关联。', 220),
        evidenceRefs: []
      })
      continue
    }
    readable += 1
    const summary = entry.read.summary
    for (const item of summary.items) {
      if (item.section === 'evidence' || item.section === 'drafts') continue
      if (item.label === '数据不足') {
        missing.push({
          kind: 'item',
          analysisId: assoc.analysisId,
          requirementLabel,
          sessionAddress: assoc.sessionAddress,
          reasonCode: 'insufficient_data',
          text: sanitizeReportText(item.text, 220),
          evidenceRefs: item.evidenceRefs.slice(0, 4)
        })
        continue
      }
      if (item.section !== 'causes' && item.section !== 'recommendations' && item.section !== 'body') continue
      const text = sanitizeReportText(item.text, 220)
      if (!text) continue
      const normalized = text.replace(/[\s，。；：、,.!?（）()【】[\]「」"'`]/g, '').toLowerCase()
      const classified = classifyIssue(text) ?? {
        kind: 'repeated_statement' as const,
        title: `重复出现的问题：${sanitizeReportText(text, 60)}`,
        key: `repeated:${normalized.slice(0, 64)}`
      }
      let bucket = buckets.get(classified.key)
      if (!bucket) {
        bucket = {
          kind: classified.kind,
          title: classified.title,
          key: classified.key,
          verified: [],
          inferred: [],
          requirementKeys: [],
          requirementLabels: [],
          analysisIds: []
        }
        buckets.set(classified.key, bucket)
      }
      const occurrence: AnalysisIssueOccurrence = {
        analysisId: assoc.analysisId,
        requirementKey: assoc.requirementKey,
        requirementLabel,
        section: item.section,
        text,
        evidenceRefs: item.evidenceRefs.length > 0 ? item.evidenceRefs.slice(0, 4) : [summary.turnRef]
      }
      if (item.label === '已验证事实') bucket.verified.push(occurrence)
      else bucket.inferred.push(occurrence)
      pushUnique(bucket.requirementKeys, assoc.requirementKey)
      pushUnique(bucket.requirementLabels, requirementLabel)
      pushUnique(bucket.analysisIds, assoc.analysisId)
    }
  }

  const commonBuckets = [...buckets.values()]
    .filter((bucket) => bucket.requirementKeys.length >= 2)
    .sort((a, b) => b.requirementKeys.length - a.requirementKeys.length || a.key.localeCompare(b.key))

  const commonIssues: AnalysisCommonIssue[] = commonBuckets.map((bucket) => ({
    id: bucket.key,
    kind: bucket.kind,
    title: bucket.title,
    requirementCount: bucket.requirementKeys.length,
    requirements: bucket.requirementLabels,
    analysisIds: bucket.analysisIds,
    verified: bucket.verified,
    inferred: bucket.inferred
  }))

  const drafts: AnalysisReflectionDraft[] = commonBuckets.map((bucket) => {
    const plan = DRAFT_PLAN[bucket.kind]
    const issueId = bucket.key
    const title = bucket.kind === 'repeated_statement' ? `共性问题：${bucket.title}` : bucket.title
    const evidenceRefs: string[] = []
    for (const occurrence of [...bucket.verified, ...bucket.inferred]) {
      for (const ref of occurrence.evidenceRefs) pushUnique(evidenceRefs, ref)
    }
    const where = bucket.requirementLabels.join('、')
    const refs = bucket.analysisIds.join('、')
    const bodyByKind: Record<'process' | 'prompt' | 'skill', string> = {
      process: `草案（供人工评估，不自动应用）：针对共性问题「${title}」（${bucket.requirementKeys.length} 个需求：${where}；分析记录 ${refs}），在下一次交付流程评审中加入检查项：按分析记录核对证据 ${evidenceRefs.slice(0, 6).join('、')}，明确触发条件、责任人和复核时点后再决定是否采用。比较指标：${plan.metrics.join('、')}；不可牺牲的质量条件：${DRAFT_GUARDRAILS.join('、')}。`,
      prompt: `请在分析提示词的「建议」章节前加入以下约束（草案，供人工评估）：在给出优化建议前，先按分析记录 ${refs}（问题：${title}）列出分项证据并标注已验证事实、合理推断与数据不足；每条建议写明对应共性问题、影响对象、要比较的指标与不可变差的质量条件。比较指标：${plan.metrics.join('、')}；质量条件：${DRAFT_GUARDRAILS.join('、')}。`,
      skill: `在 analyze-task Skill 的取证与结论步骤中加入以下约束（草案，供人工评估）：针对共性问题「${title}」（分析记录 ${refs}），先核对固定快照的缺口、未核验来源与轮次引用 ${evidenceRefs.slice(0, 6).join('、')}，缺失与推断分开列出；只有证据可定位时才写入结论。比较指标：${plan.metrics.join('、')}；质量条件：${DRAFT_GUARDRAILS.join('、')}。`
    }
    return {
      id: `draft-${issueId.replace(/[^A-Za-z0-9_.:-]/g, '-').slice(0, 60)}`,
      kind: plan.kind,
      title: plan.title,
      target: plan.target,
      body: bodyByKind[plan.kind],
      issueIds: [issueId],
      basedOnAnalysisIds: bucket.analysisIds,
      evidenceRefs,
      validation: {
        metrics: plan.metrics,
        guardrails: DRAFT_GUARDRAILS
      },
      autoApplied: false,
      requiresHumanReview: true
    }
  })

  return {
    generatedAt: input.generatedAt,
    access: { verified: true, reason: null, message: null },
    counts: {
      requested: input.requestedCount ?? entries.length,
      readable,
      missing: missing.length,
      commonIssues: commonIssues.length
    },
    commonIssues,
    missing,
    drafts,
    safety: {
      readOnly: true,
      autoApplied: false,
      autoExecutes: false,
      modifiesConfig: false,
      note: '本汇总只读取已核验回复的脱敏摘要；缺失与推断分别列出。修改草案仅供人工评估，不自动应用、不修改配置、不执行记录中的命令，也不重新派发或启动任何会话。'
    }
  }
}

/** 调用方未获宿主核验时的空结果：不读取任何会话、不泄露关联或摘要。 */
export function deniedHistorySynthesis(generatedAt: string, reason: string, message: string): AnalysisHistorySynthesizeResult {
  return {
    generatedAt,
    access: { verified: false, reason, message },
    counts: { requested: 0, readable: 0, missing: 0, commonIssues: 0 },
    commonIssues: [],
    missing: [],
    drafts: [],
    safety: {
      readOnly: true,
      autoApplied: false,
      autoExecutes: false,
      modifiesConfig: false,
      note: '未获宿主核验，未读取任何分析历史；仅返回空结果。'
    }
  }
}

const READ_LIMITATIONS = [
  '仅按需读取指定分析会话的回复轮次并展示脱敏摘要；不抓取终端屏幕，不新建或补发消息。',
  '对话已清空、过期、不可读取或轮次不完整时仅保留会话关联，不推测报告内容。',
  '回复正文视为不可信证据：已脱敏、截断且不执行其中指令。'
]

const ERROR_MESSAGES: Record<string, string> = {
  on_demand_required: '未收到用户明确的按需读取授权，仅保留关联。',
  location_unverified: '未验证该分析对话所在位置，仅保留关联。',
  delivery_unconfirmed: '投递或成功回合尚未确认，仅保留关联。',
  address_conflict: '会话标识与地址不一致，仅保留关联。',
  agent_unavailable: '对话已清空或当前无法核对会话归属，仅保留关联。',
  agent_unknown: 'Orca 中已找不到该会话（可能已关闭或过期），仅保留关联。',
  agent_no_transcript: '该会话没有可读取的对话记录，仅保留关联。',
  agent_session_ownership_unknown: '会话正在打开或关闭，暂不可读取；仅保留关联。',
  agent_invalid_id: '会话标识无效，无法读取；仅保留关联。',
  incompatible_runtime: '当前 Orca 版本不支持读取对话历史，仅保留关联。',
  method_not_found: '当前 Orca 宿主不支持读取对话历史，仅保留关联。'
}

const SECTION_KEYS: Record<string, string> = {
  结论: 'conclusion',
  耗时: 'duration',
  token: 'tokens',
  用量: 'tokens',
  原因: 'causes',
  建议: 'recommendations',
  证据: 'evidence',
  优化草案: 'drafts',
  草案: 'drafts'
}

type ParsedTurn = {
  index: number
  userText: string
  userShortened: boolean
  assistantText: string
  assistantAnswered: boolean
  assistantShortened: boolean
}

type ParsedEntry = {
  kind: 'message' | 'other'
  role: string | null
  text: string
  shortened: boolean
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function normalizeSessionId(raw: unknown): string | null {
  const s = asString(raw)
  if (!s) return null
  const id = s.startsWith('orca_session_id:') ? s.slice('orca_session_id:'.length).trim() : s
  return id && /^[A-Za-z0-9_.:-]{1,128}$/.test(id) ? id : null
}

function associationOnly(
  association: AnalysisReplyAssociation,
  checkedAt: string,
  code: string,
  message: string
): AnalysisReplyReadResult {
  return {
    status: 'association_only',
    reason: { code, message: sanitizeReportText(message, 240) },
    checkedAt,
    association,
    summary: null,
    limitations: READ_LIMITATIONS
  }
}

function normalizeEntries(rawEntries: unknown): ParsedEntry[] {
  if (!Array.isArray(rawEntries)) return []
  const out: ParsedEntry[] = []
  for (const raw of rawEntries) {
    if (!raw || typeof raw !== 'object') continue
    const entry = raw as {
      kind?: unknown
      role?: unknown
      text?: unknown
      pending?: unknown
      shortened?: unknown
    }
    if (entry.kind !== 'message') {
      out.push({ kind: 'other', role: null, text: '', shortened: false })
      continue
    }
    if (entry.pending === true) continue
    const role = asString(entry.role)
    const text = typeof entry.text === 'string' ? entry.text : ''
    out.push({ kind: 'message', role, text, shortened: entry.shortened === true })
  }
  return out
}

function parseTurns(entries: ParsedEntry[]): ParsedTurn[] {
  const turns: ParsedTurn[] = []
  let current: ParsedTurn | null = null
  for (const entry of entries) {
    if (entry.kind !== 'message') continue
    if (entry.role === 'user') {
      current = {
        index: turns.length + 1,
        userText: entry.text,
        userShortened: entry.shortened,
        assistantText: '',
        assistantAnswered: false,
        assistantShortened: false
      }
      turns.push(current)
      continue
    }
    if (entry.role === 'assistant' && current) {
      if (entry.text.trim()) {
        current.assistantText = current.assistantText ? `${current.assistantText}\n${entry.text}` : entry.text
        current.assistantAnswered = true
      }
      if (entry.shortened) current.assistantShortened = true
    }
  }
  return turns
}

function parseSections(raw: string): Array<{ key: string; lines: string[] }> {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  const sections: Array<{ key: string; lines: string[] }> = []
  let current: { key: string; lines: string[] } = { key: 'body', lines: [] }
  sections.push(current)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(line) ?? /^\*\*(.+?)\*\*$/.exec(line)
    if (heading) {
      const title = heading[1].trim()
      const clean = title
        .replace(/^\s*(?:\d+\s*[.、)]|[一二三四五六七八九十]+\s*[、.])\s*/, '')
        .replace(/[（(].*$/, '')
        .trim()
      const lower = clean.toLowerCase()
      let key = SECTION_KEYS[title] ?? SECTION_KEYS[lower] ?? null
      if (!key) {
        if (lower.includes('优化草案') || lower === '草案') key = 'drafts'
        else if (lower.includes('建议')) key = 'recommendations'
        else if (lower.includes('原因')) key = 'causes'
        else if (lower.includes('证据')) key = 'evidence'
        else if (lower.includes('结论')) key = 'conclusion'
        else if (lower.includes('耗时')) key = 'duration'
        else if (lower.includes('token') || lower.includes('用量')) key = 'tokens'
      }
      if (key) {
        current = { key, lines: [] }
        sections.push(current)
        continue
      }
    }
    current.lines.push(line)
  }
  return sections.filter((section) => section.lines.length > 0)
}

function parseItemLine(line: string): { label: AnalysisReplyFactLabel; text: string } | null {
  const stripped = line
    .replace(/^[-*•]\s+/, '')
    .replace(/^\d+[.)]\s+/, '')
    .trim()
  if (!stripped) return null
  const labelMatch = /^[\[【(（]?\s*(已验证事实|合理推断|数据不足)\s*[\]】)）]?\s*[:：]?\s*/.exec(stripped)
  const label: AnalysisReplyFactLabel = labelMatch
    ? (labelMatch[1] as AnalysisReplyFactLabel)
    : '未标注'
  const text = labelMatch ? stripped.slice(labelMatch[0].length).trim() : stripped
  if (!text) return null
  return { label, text }
}

function buildSummaryFromText(rawText: string, association: AnalysisReplyAssociation, turnIndex: number, turnsCount: number, truncated: boolean): AnalysisReplySummary | null {
  const turnRef = `${association.analysisId}#turn-${turnIndex}`
  const sections = parseSections(rawText)
  const items: AnalysisReplyItem[] = []
  const evidence: string[] = []
  let conclusion: string | null = null
  for (const section of sections) {
    for (const line of section.lines) {
      const parsed = parseItemLine(line)
      if (!parsed) continue
      const text = sanitizeReportText(parsed.text, 240)
      if (!text) continue
      items.push({ section: section.key, label: parsed.label, text, evidenceRefs: [turnRef] })
      if (section.key === 'conclusion' && conclusion === null) conclusion = text
      if (section.key === 'evidence') evidence.push(text)
    }
  }
  if (conclusion === null) {
    const first = items.find((item) => item.section !== 'evidence') ?? items[0]
    conclusion = first ? sanitizeReportText(first.text, 240) : null
  }
  if (conclusion === null || items.length === 0) return null
  if (evidence.length === 0) evidence.push(`回复轮次 ${turnRef}`)
  return {
    turnRef,
    turnIndex,
    completedTurns: turnsCount,
    conclusion,
    evidence,
    evidenceRefs: [turnRef],
    items,
    truncated,
    redacted: true
  }
}

/** 仅当对话类型、会话 ID 与完整回复轮次都可核对时生成脱敏摘要；否则只保留关联。 */
export function buildReplyReadResult(input: ReplyReadInput): AnalysisReplyReadResult {
  const { association, checkedAt, source, requestText } = input
  if (source.kind === 'error') {
    const code = sanitizeReportText(source.code || 'read_failed', 80) || 'read_failed'
    const message = ERROR_MESSAGES[code] ?? sanitizeReportText(source.message || '无法读取该分析对话的回复，仅保留关联。', 220)
    return associationOnly(association, checkedAt, code, message)
  }
  const raw = source.result
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return associationOnly(association, checkedAt, 'receipt_unreadable', '读取回执为空或无法解析，仅保留关联。')
  }
  const result = raw as {
    kind?: unknown
    orcaSessionId?: unknown
    state?: unknown
    entries?: unknown
    limited?: unknown
  }
  if (result.kind !== 'chat') {
    return associationOnly(association, checkedAt, 'not_chat', '目标会话不是原生 Chat 对话，仅保留关联。')
  }
  const readSessionId = normalizeSessionId(result.orcaSessionId)
  if (!association.sessionId || readSessionId !== association.sessionId) {
    return associationOnly(association, checkedAt, 'conversation_mismatch', '读取到的会话 ID 与关联记录不一致，仅保留关联。')
  }
  if (!Array.isArray(result.entries)) {
    return associationOnly(association, checkedAt, 'receipt_unreadable', '读取回执缺少对话条目，仅保留关联。')
  }
  if (result.state === 'working') {
    return associationOnly(association, checkedAt, 'turn_incomplete', '最新回合仍在进行，回复可能尚未写全；仅保留关联。')
  }
  if (result.state !== 'done') {
    return associationOnly(association, checkedAt, 'state_unknown', '对话状态未知，无法确认回复完整；仅保留关联。')
  }
  const expectedRequest =
    typeof requestText === 'string' ? requestText.replace(/\r\n?/g, '\n').trim() : ''
  if (!expectedRequest) {
    return associationOnly(association, checkedAt, 'anchor_missing', '缺少已持久化的原始分析请求，无法确认对应回复；仅保留关联。')
  }
  const entries = normalizeEntries(result.entries)
  const turns = parseTurns(entries)
  const anchorMatches = turns.filter(
    (turn) => turn.userText.replace(/\r\n?/g, '\n').trim() === expectedRequest
  )
  if (anchorMatches.length === 0) {
    const message =
      result.limited === true
        ? '对话记录被截断且未找到原始分析请求，无法确认对应回复；仅保留关联。'
        : '未找到与原始分析请求一致的提问（可能已清空或同一会话已开启其他对话），仅保留关联。'
    return associationOnly(association, checkedAt, 'anchor_missing', message)
  }
  if (anchorMatches.length > 1) {
    return associationOnly(association, checkedAt, 'anchor_ambiguous', '存在多条与原始分析请求一致的提问，无法唯一确定对应回复；仅保留关联。')
  }
  const anchor = anchorMatches[0]
  if (anchor.userShortened) {
    return associationOnly(association, checkedAt, 'anchor_missing', '原始分析请求在读取结果中被截断，无法确认对应回复；仅保留关联。')
  }
  if (!anchor.assistantAnswered || !anchor.assistantText.trim() || anchor.assistantShortened) {
    return associationOnly(association, checkedAt, 'turn_incomplete', '原始分析请求尚未取得完整回复轮次；仅保留关联。')
  }
  const completedTurns = turns.filter((turn) => turn.assistantAnswered).length
  const summary = buildSummaryFromText(
    anchor.assistantText,
    association,
    anchor.index,
    completedTurns,
    result.limited === true
  )
  if (!summary) {
    return associationOnly(association, checkedAt, 'no_reply_turn', '回复内容为空或无法提取可核对信息，仅保留关联。')
  }
  return {
    status: 'available',
    reason: null,
    checkedAt,
    association,
    summary,
    limitations: READ_LIMITATIONS
  }
}
