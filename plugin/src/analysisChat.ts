// Safe native-Chat launch for AI analysis:
// capability detection, explicit-workspace launch, identity confirmation,
// single submission, receipt status distinction and copy fallback.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { resolveOrcaBinary } from './discovery.ts'
import { sanitizeText } from './localOrchestration.ts'
import { analyzeComponents, ANALYSIS_SKILL_NAME, type AnalyzeComponentsOptions } from './analysisComponents.mjs'
import {
  buildHistorySynthesis,
  buildReplyReadResult,
  deniedHistorySynthesis,
  type HistoryReadingAssociation,
  type HistoryReadingEntry
} from './analysisHistory.ts'
import {
  ANALYSIS_QUESTION_TYPES,
  type AnalysisChatCapabilities,
  type AnalysisChatInput,
  type AnalysisChatListOutput,
  type AnalysisChatReadInput,
  type AnalysisChatRecord,
  type AnalysisChatStatus,
  type AnalysisChatStep,
  type AnalysisFrozenScope,
  type AnalysisHistorySynthesizeInput,
  type AnalysisHistorySynthesizeResult,
  type AnalysisModelList,
  type AnalysisQuestionType,
  type AnalysisReplyAssociation,
  type AnalysisReplyReadResult,
  type AnalysisScopeRef,
  type AnalysisSnapshotStatus,
  type AnalysisUsageSummary,
  type AnalysisWorkspaceOption,
  type SnapshotMeta
} from './protocol.ts'

export const ANALYSIS_INDEX_KEY = 'analysisIndex.v1'
export const ANALYSIS_RECORDS_KEY = 'analysisChatRecords.v1'
export { ANALYSIS_SKILL_NAME }

export type AnalysisCliResult = {
  exitCode: number | null
  stdout: string
  stderr: string
}

export type AnalysisCliRunOptions = {
  /** 传给底层执行器的超时预算；未提供时使用命令默认值。 */
  timeoutMs?: number
}

export type AnalysisCliRunner = {
  available: boolean
  discovery: string
  run(args: string[], options?: AnalysisCliRunOptions): Promise<AnalysisCliResult>
}

export type SnapshotVersionLookup = {
  available: boolean
  meta: SnapshotMeta | null
  hint: string | null
}

export type AnalysisChatServiceOptions = {
  cli?: AnalysisCliRunner | null
  orcaAppDir: string
  homeDir?: string
  indexDir?: string
  skillPaths?: string[]
  pluginRoot?: string
  showAttempts?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** 检查点击时固定的快照版本是否仍可用（索引重建后旧版本不可用，但关联保留）。 */
  snapshotLookup?: (snapshotId: string, revision: number) => SnapshotVersionLookup
  /** 独立读取分析会话自身日志用量，不进入原任务/沟通/项目基准。 */
  readUsage?: (sessionIds: string[]) => Promise<Map<string, AnalysisUsageSummary>>
}

export type AnalysisChatService = {
  capabilities(input?: { workspaceId?: string | null; agent?: string | null }): Promise<AnalysisChatCapabilities>
  start(input: AnalysisChatInput): Promise<AnalysisChatRecord>
  wait(input: { analysisId: string; timeoutSec?: number }): Promise<AnalysisChatRecord>
  replay(input: { analysisId: string }): Promise<AnalysisChatRecord>
  list(): Promise<AnalysisChatListOutput>
  sessionIds(): Promise<string[]>
  readReply(
    input: AnalysisChatReadInput,
    options: { callerAttested?: boolean }
  ): Promise<AnalysisReplyReadResult>
  synthesizeHistory(
    input: AnalysisHistorySynthesizeInput | undefined,
    options: { callerAttested?: boolean }
  ): Promise<AnalysisHistorySynthesizeResult>
}

export const ANALYSIS_LIMITATIONS = [
  '原生对话聚焦未实测：仅通过独立参数传递 --focus，实际聚焦结果待受控验收。',
  '原生对话按 ID 重开与回看未实测：当前仅保存会话关联与可复制 ID，不抓取终端屏幕。',
  '空白原生对话限制：Orca 1.4.323 在首条消息（首个 turn）前不发布 agent show.places 与 agent list 行；插件保持未核验零发送、不自动重放，不凭空数组、工作区同名或启动回执放行。',
  '提示词无法限制 Agent 的其他工具权限；宿主无法隔离工具权限时，不承诺系统级只读保护。'
]

const FOCUS_NOTE = '发起时仅向 CLI 传递 --focus；原生对话聚焦未在受控环境实测。'
const UNKNOWN_LAUNCH_CODES: Record<string, true> = {
  agent_session_operation_unknown: true,
  runtime_timeout: true,
  runtime_unavailable: true,
  operation_unknown: true
}
const DEFINITE_SEND_REJECT_CODES: Record<string, true> = {
  invalid_argument: true,
  agent_terminal_unsupported: true,
  agent_unknown: true,
  agent_invalid_id: true,
  agent_provider_id: true,
  agent_unavailable: true,
  incompatible_runtime: true,
  method_not_found: true,
  agent_send_unkeyed: true,
  // 真实 CLI 1.4.323 把宿主 refused 抛成 ok:false；这些拒绝码表示消息未发送。
  send_refused: true,
  agent_session_not_ready: true,
  agent_terminal_handle: true,
  agent_no_transcript: true
}
const CLI_LOCAL_ENV = ['--environment', 'local'] as const
const DEFAULT_CLI_TIMEOUT_MS = 15_000
const MODEL_CATALOG_TIMEOUT_MS = 105_000
const SHOW_RETRY_BASE_MS = 120
function cliLocalArgs(args: string[]): string[] {
  const out = [...args]
  const jsonIdx = out.lastIndexOf('--json')
  if (jsonIdx >= 0) out.splice(jsonIdx, 0, ...CLI_LOCAL_ENV)
  else out.push(...CLI_LOCAL_ENV)
  return out
}
function workspaceSelectorFor(id: string): string {
  if (id.startsWith('identity:') || id.startsWith('folder:')) return id
  return `id:${id}`
}
function normalizeWorktreeId(raw: unknown): string | null {
  const s = asString(raw)
  return s && /^[^\u0000-\u001f\u007f]{1,512}$/.test(s) ? s : null
}
const STATUS_LABELS: Record<AnalysisChatStatus, string> = {
  blocked: '已阻止：条件未满足',
  launching: '正在准备独立对话',
  launch_rejected: '宿主拒绝启动（未发送）',
  launch_unexpected_terminal: '已阻止：宿主意外打开终端',
  launch_unconfirmed: '结果未确认：目标无法确认',
  sending: '正在提交一次请求',
  send_rejected: '发送被拒绝（未提交）',
  send_unconfirmed: '结果未确认：发送回执缺失',
  accepted: '已接收（尚未证明完成）',
  running: '已接收，等待完成',
  completed: '实际成功（等待回执为成功）',
  failed: '已接收但回合失败',
  unconfirmed: '结果未确认（无法核对完成）'
}

function fallbackHint(status: AnalysisChatStatus, errorCode?: string | null): string {
  if (status === 'launch_unconfirmed') {
    switch (errorCode) {
      case 'identity_places_unpublished':
        return '对话已创建，但 Orca 1.4.323 在首条消息前不发布位置，无法独立确认；消息未发送，重试或等待不会解决，请勿重复创建对话；可复制脱敏摘要与提示词到人工核对后的新对话。'
      case 'identity_place_conflict':
        return '对话已创建但位置核对冲突；消息未发送，请勿重复创建对话；可复制脱敏摘要与提示词到人工核对后的新对话。'
      case 'identity_not_chat':
        return '返回的会话不是原生对话；消息未发送，不会自动重放或发送到终端；可复制脱敏摘要与提示词到人工核对后的新对话。'
      case 'identity_missing':
      case 'identity_mismatch':
        return '会话身份信息缺失或不一致；消息未发送，请勿重复创建对话；可复制脱敏摘要与提示词到人工核对后的新对话。'
    }
  }
  switch (status) {
    case 'accepted':
    case 'running':
      return '请求已被会话接收，尚未证明完成；可稍后查询回执，不会重复发送。'
    case 'completed':
      return '等待回执显示回合已成功结束。'
    case 'send_unconfirmed':
      return '发送回执丢失：不会自动重发；可按请求 ID 核对，或复制摘要与提示词手动继续。'
    case 'launch_unconfirmed':
      return '启动回执缺失或目标未确认：未提交任何消息；可复制摘要与提示词手动继续。'
    case 'launch_unexpected_terminal':
      return '宿主意外打开终端：未向该终端或任何现有 Worker 发送消息；请复制摘要与提示词手动继续。'
    case 'launch_rejected':
      return '宿主拒绝创建原生对话：未提交任何消息；请查看能力检测与初始化提示，或复制回退。'
    case 'send_rejected':
      return '宿主拒绝发送：未提交消息；可修正后新建分析，或复制回退。'
    case 'failed':
      return '回合已结束但未成功；不会自动重发，可复制摘要与提示词重新分析。'
    case 'unconfirmed':
      return '无法核对回合结果：不会重复发送；请到 Orca 查看该会话或复制回退。'
    default:
      return '条件未满足或目标不明确：未启动对话、未发送消息；请按初始化提示处理后重试，或复制回退。'
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function asString(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

function sanitizeMessage(raw: string, maxLen = 600): string {
  return sanitizeText(raw, maxLen)
}

type CliEnvelope =
  | { ok: true; result?: unknown; raw: Record<string, unknown> }
  | {
      ok: false
      error: { code: string | null; message: string | null; data: unknown; requestId: unknown }
      raw: Record<string, unknown>
    }

function parseEnvelope(stdout: string): CliEnvelope | null {
  const text = stdout.trim()
  if (!text) return null
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isObject(parsed)) return null
    if (parsed.ok === true) return { ok: true, result: parsed.result, raw: parsed }
    if (parsed.ok === false) {
      const err = isObject(parsed.error) ? parsed.error : {}
      return {
        ok: false,
        error: {
          code: asString(err.code),
          message: asString(err.message),
          data: err.data,
          requestId: err.requestId
        },
        raw: parsed
      }
    }
    return null
  } catch {
    return null
  }
}

function normalizeSessionId(raw: unknown): string | null {
  const s = asString(raw)
  if (!s) return null
  const id = s.startsWith('orca_session_id:') ? s.slice('orca_session_id:'.length).trim() : s
  if (!id || !/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) return null
  return id
}

function sessionAddressOf(sessionId: string): string {
  return `orca_session_id:${sessionId}`
}

function normalizeAnalysisId(raw: unknown): string {
  const s = asString(raw)
  if (s && /^[A-Za-z0-9._:-]{1,128}$/.test(s)) return s
  return `analysis-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function buildCopyText(input: AnalysisChatInput): string {
  const prompt = sanitizeText(String(input.prompt ?? '').trim(), 8000)
  const summary = sanitizeText(String(input.summary ?? '').trim(), 16000)
  const scope = asString(input.scopeLabel) ? sanitizeText(asString(input.scopeLabel)!, 200) : null
  const questionType = asString(input.questionType) ? sanitizeText(asString(input.questionType)!, 80) : null
  const question = asString(input.question) ? sanitizeText(asString(input.question)!, 2000) : null
  const parts: string[] = []
  const header: string[] = []
  if (scope) header.push(`【分析范围】${scope}`)
  if (questionType) header.push(`【问题类型】${questionType}`)
  if (question) header.push(`【问题】${question}`)
  const versions = asString(input.snapshotId)
    ? `【固定版本】${sanitizeText(input.snapshotId!, 160)} rev ${Number(input.revision) || 1}`
    : null
  if (versions) header.push(versions)
  if (header.length > 0) parts.push(header.join('\n'))
  if (prompt) parts.push(prompt)
  if (summary) parts.push(`【脱敏摘要】\n${summary}`)
  return parts.join('\n\n')
}

function normalizeAgent(raw: unknown): string | null {
  const s = asString(raw)?.toLowerCase() ?? ''
  return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(s) ? s : null
}

function normalizeModel(raw: unknown): string | null {
  const s = asString(raw) ?? ''
  if (!s || s.length > 128) return null
  // 模型 ID 原样透传；只拒绝空白、控制字符与前导 - 以免影响 CLI 参数解析。
  return /^[A-Za-z0-9][A-Za-z0-9._/@:+-]*$/.test(s) ? s : null
}

function normalizeQuestionType(raw: unknown): AnalysisQuestionType | null {
  const s = asString(raw)
  if (!s) return '综合复盘'
  return (ANALYSIS_QUESTION_TYPES as readonly string[]).includes(s) ? (s as AnalysisQuestionType) : null
}

function defaultPromptFor(questionType: AnalysisQuestionType, question: string | null, scopeLabel: string | null): string {
  const scope = scopeLabel ? `范围：${scopeLabel}。` : ''
  if (questionType === '自定义问题' && question) {
    return `$analyze-task ${scope}请围绕以下问题复盘：${question} 先给结论，再列证据并区分已验证事实、合理推断与数据不足。`
  }
  const focus: Record<AnalysisQuestionType, string> = {
    综合复盘: '综合复盘本次交付：先列结论，再解释耗时、Token 与原因，并给出可验证的建议。',
    耗时: '只分析耗时：区分交付、处理、编排、执行与累计派发，指出影响交付的最长环节。',
    Token: '只分析 Token：拆分新增输入、缓存读写、输出与协调开销，指出用量集中位置与证据。',
    编排: '只分析编排：检查依赖、并行机会、等待与协调瓶颈，给出可验证的调整建议。',
    重复劳动: '只分析重复劳动：列出有证据的重试、重复调用或返工线索，说明依据与不确定性。',
    自定义问题: '按分析范围复盘本次交付。'
  }
  return `$analyze-task ${scope}${focus[questionType]} 区分已验证事实、合理推断与数据不足。`
}

function sanitizeScopeRef(raw: unknown): AnalysisScopeRef | null {
  if (!isObject(raw)) return null
  const kind = asString(raw.kind)
  if (kind !== 'project' && kind !== 'requirement' && kind !== 'run' && kind !== 'task' && kind !== 'dispatch' && kind !== 'selection') return null
  const pick = (key: string, max = 160): string | null => {
    const v = asString(raw[key])
    return v ? sanitizeText(v, max) : null
  }
  const num = (key: string): number | null => {
    const v = raw[key]
    return typeof v === 'number' && Number.isFinite(v) ? v : null
  }
  return {
    kind,
    label: pick('label', 200),
    specKey: pick('specKey'),
    runId: pick('runId'),
    taskId: pick('taskId'),
    dispatchId: pick('dispatchId'),
    entityKind: raw.entityKind === 'project' || raw.entityKind === 'bot' ? raw.entityKind : null,
    botName: pick('botName'),
    projectKey: pick('projectKey'),
    windowStart: num('windowStart'),
    windowEnd: num('windowEnd')
  }
}

function emptyUsage(note: string): AnalysisUsageSummary {
  return {
    status: 'unavailable',
    total: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    turns: 0,
    model: null,
    provider: null,
    collectedAt: null,
    note
  }
}

const USAGE_NOTE = '分析会话独立核算：不计入原任务、沟通列表或项目基准；此处仅汇总该分析会话自身日志用量。'

function notBoundScope(inputScope: AnalysisScopeRef | null, input: AnalysisChatInput): AnalysisFrozenScope {
  const label = asString(input.scopeLabel) ? sanitizeText(asString(input.scopeLabel)!, 200) : null
  return {
    kind: inputScope?.kind ?? null,
    label: inputScope?.label ?? label,
    specKey: inputScope?.specKey ?? null,
    runId: inputScope?.runId ?? null,
    taskId: inputScope?.taskId ?? null,
    dispatchId: inputScope?.dispatchId ?? null,
    entityKind: inputScope?.entityKind ?? null,
    botName: inputScope?.botName ?? null,
    projectKey: inputScope?.projectKey ?? null,
    windowStart: inputScope?.windowStart ?? null,
    windowEnd: inputScope?.windowEnd ?? null,
    snapshotId: asString(input.snapshotId) ?? null,
    revision: typeof input.revision === 'number' && Number.isFinite(input.revision) ? Math.floor(input.revision) : null,
    dataVersion: null,
    rulesVersion: null,
    asOfIso: null
  }
}

function frozenScopeFromMeta(meta: SnapshotMeta): AnalysisFrozenScope {
  return {
    kind: meta.scope.kind,
    label: meta.scope.label,
    specKey: meta.scope.specKey,
    runId: meta.scope.runId,
    taskId: meta.scope.taskId,
    dispatchId: meta.scope.dispatchId,
    entityKind: meta.scope.entityKind ?? null,
    botName: meta.scope.botName ?? null,
    projectKey: meta.scope.projectKey ?? null,
    windowStart: meta.scope.selection?.start ?? null,
    windowEnd: meta.scope.selection?.end ?? null,
    snapshotId: meta.snapshotId,
    revision: meta.versions.revision,
    dataVersion: meta.versions.dataVersion,
    rulesVersion: meta.versions.rulesVersion,
    asOfIso: meta.asOfIso
  }
}

function unboundSnapshotStatus(scope: AnalysisFrozenScope): AnalysisSnapshotStatus {
  if (!scope.snapshotId || scope.revision === null) return { state: 'not_bound', hint: null }
  return { state: 'not_bound', hint: '未绑定固定快照版本；建议从详情页入口重新分析以沿用点击时版本。' }
}
const REVIEW_NOTE = '尚未实测按会话 ID 重开或回看原生对话；当前只保存会话关联与可复制 ID。'
const SHOW_METHOD = 'orca worktree show + launch.worktreeId + agent show places[].worktreeId + hostId 精确匹配'

function cliDiscoveryLabel(): string {
  const bin = resolveOrcaBinary()
  if (!bin) return '未发现（已检查 ORCA_CLI_COMMAND、应用包内置路径、~/.local/bin）'
  const envCmd = process.env.ORCA_CLI_COMMAND?.trim()
  if (envCmd && envCmd === bin) return 'ORCA_CLI_COMMAND 指定的 CLI'
  if (bin.includes('.app')) return '应用包内置 CLI'
  if (bin.startsWith(join(homedir(), '.local', 'bin'))) return '~/.local/bin/orca'
  return '已发现的 CLI'
}

export function createDefaultAnalysisCliRunner(): AnalysisCliRunner {
  const bin = resolveOrcaBinary()
  return {
    available: Boolean(bin),
    discovery: cliDiscoveryLabel(),
    run(args: string[], runOptions?: AnalysisCliRunOptions): Promise<AnalysisCliResult> {
      if (!bin) {
        return Promise.resolve({ exitCode: null, stdout: '', stderr: 'Orca CLI not found' })
      }
      return new Promise((done) => {
        execFile(
          bin,
          args,
          { timeout: runOptions?.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 },
          (err, stdout, stderr) => {
          const rawCode = (err as { code?: string | number } | null)?.code
          const exitCode = err === null ? 0 : typeof rawCode === 'number' ? rawCode : 1
            done({
              exitCode,
              stdout: typeof stdout === 'string' ? stdout : '',
              stderr: typeof stderr === 'string' ? stderr : ''
            })
          }
        )
      })
    }
  }
}

function parseVersion(stdout: string): string | null {
  const match = stdout.match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/)
  return match ? match[1] : null
}

async function safeCliRun(
  cli: AnalysisCliRunner,
  args: string[],
  options?: AnalysisCliRunOptions
): Promise<AnalysisCliResult> {
  try {
    return await cli.run(args, options)
  } catch (error) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error)
    }
  }
}

export async function listLocalWorkspaces(orca: OrcaWorkerApi): Promise<AnalysisWorkspaceOption[]> {
  if (!orca.host.has('workspace.list')) return []
  try {
    const res = await orca.host.call('workspace.list', { includeStatus: true })
    const out: AnalysisWorkspaceOption[] = []
    for (const w of res.workspaces) {
      const hostId = w.hostId ?? 'local'
      if (hostId !== 'local') continue
      out.push({
        id: w.id,
        name: w.name,
        kind: w.kind,
        branch: w.branch ? w.branch.replace(/^refs\/heads\//, '') : null,
        selector: workspaceSelectorFor(w.id),
        hostId
      })
    }
    return out
  } catch {
    return []
  }
}

async function listExistingAgentSessions(
  cli: AnalysisCliRunner,
  orca: OrcaWorkerApi,
  ws: AnalysisWorkspaceOption
): Promise<Set<string>> {
  const existing = new Set<string>()
  // 真实 agents.list 的 sessionId 是 provider 会话 ID，不能与启动返回的 Orca sessionId 比较；
  // 这里以 `orca agent list` 的 `orcaSessionId` 为唯一有效集合。
  try {
    const res = await safeCliRun(cli, cliLocalArgs(['agent', 'list', '--worktree', ws.selector, '--json']))
    const env = parseEnvelope(res.stdout)
    if (env && env.ok && isObject(env.result) && Array.isArray(env.result.agents)) {
      for (const agent of env.result.agents) {
        if (!isObject(agent)) continue
        const id = normalizeSessionId(agent.orcaSessionId)
        if (id) existing.add(id)
      }
    }
  } catch {
    // 查询失败时继续启动，但不会把 provider sessionId 误当 Orca ID。
  }
  if (orca.host.has('agents.list')) {
    try {
      const res = await orca.host.call('agents.list', { workspaceId: ws.id })
      for (const agent of res.agents) {
        const maybe = agent as unknown as { orcaSessionId?: unknown }
        const id = normalizeSessionId(maybe.orcaSessionId)
        if (id) existing.add(id)
      }
    } catch {
      // 宿主不支持该查询时忽略。
    }
  }
  return existing
}

async function resolvePhysicalWorktreeId(
  cli: AnalysisCliRunner,
  ws: AnalysisWorkspaceOption
): Promise<{ worktreeId: string | null; detail: string }> {
  const res = await safeCliRun(cli, cliLocalArgs(['worktree', 'show', '--worktree', ws.selector, '--json']))
  const env = parseEnvelope(res.stdout)
  if (!env || !env.ok || !isObject(env.result)) {
    const reason = !env
      ? res.stderr
        ? sanitizeText(res.stderr, 160)
        : 'worktree show 未返回可解析回执'
      : env.ok
        ? 'worktree show 缺少结果'
        : `${env.error.code ?? 'worktree_show_failed'}: ${sanitizeMessage(env.error.message ?? '')}`
    return { worktreeId: null, detail: reason }
  }
  const result = env.result
  const candidates: unknown[] = [result.worktreeId, result.id]
  if (isObject(result.worktree)) candidates.push(result.worktree.worktreeId, result.worktree.id)
  if (isObject(result.target)) candidates.push(result.target.worktreeId, result.target.id)
  if (isObject(result.resolved)) candidates.push(result.resolved.worktreeId, result.resolved.id)
  for (const candidate of candidates) {
    const id = normalizeWorktreeId(candidate)
    if (id) return { worktreeId: id, detail: `已解析目标工作区物理 ID ${id}` }
  }
  return { worktreeId: null, detail: 'worktree show 未返回物理 worktreeId' }
}

export function createAnalysisChatService(
  orca: OrcaWorkerApi,
  options: AnalysisChatServiceOptions
): AnalysisChatService {
  const nowFn = options.now ?? (() => Date.now())
  const cli = options.cli === undefined ? createDefaultAnalysisCliRunner() : options.cli

  async function capabilities(input?: { workspaceId?: string | null; agent?: string | null }): Promise<AnalysisChatCapabilities> {
    const home = options.homeDir ?? homedir()
    const hints: string[] = []

    let cliVersion: string | null = null
    let supportsChatSurface: boolean | null = null
    let cliHint: string | null = null
    const discovery = cli ? cli.discovery : '未配置 CLI'
    if (!cli || !cli.available) {
      cliHint = '未发现 Orca CLI：设置 ORCA_CLI_COMMAND 或将 orca 加入 PATH（~/.local/bin），然后重新加载插件。'
    } else {
      const versionRes = await safeCliRun(cli, ['--version'])
      cliVersion = parseVersion(versionRes.stdout)
      const helpRes = await safeCliRun(cli, ['agent', 'launch', '--help'])
      if (helpRes.exitCode === 0) {
        supportsChatSurface = /--surface\s+chat/.test(helpRes.stdout)
      } else {
        supportsChatSurface = null
      }
      if (!cliVersion) {
        cliHint = '无法读取 Orca CLI 版本：请确认 CLI 可执行并更新 Orca。'
      } else if (supportsChatSurface === false) {
        cliHint = '当前 Orca CLI 不支持 `agent launch --surface chat`：请升级 Orca 后重试。'
      } else if (supportsChatSurface === null) {
        cliHint = '无法确认 CLI 是否支持 Chat 启动（读取 help 失败）：保持复制回退，不要盲发。'
      }
    }
    if (cliHint) hints.push(cliHint)

    const componentOptions: AnalyzeComponentsOptions = { homeDir: home }
    if (options.pluginRoot) componentOptions.pluginRoot = options.pluginRoot
    if (options.skillPaths) componentOptions.skillPaths = options.skillPaths
    const components = analyzeComponents(componentOptions)
    const installedSkill = components.skill.installed
    const skillAvailable = installedSkill.available && installedSkill.compatible
    const skillHint = components.skill.hint
    for (const hint of components.hints) {
      if (!hints.includes(hint)) hints.push(hint)
    }

    let storageOk = true
    try {
      await orca.storage.get(ANALYSIS_INDEX_KEY)
    } catch {
      storageOk = false
    }
    const indexDir = options.indexDir ?? join(options.orcaAppDir, 'plugins-data')
    const indexDirOk = existsSync(indexDir)
    const indexAvailable = storageOk && indexDirOk
    const indexHint = !storageOk
      ? '插件私有存储不可用：请确认已授予 storage:own 权限并重新加载插件，索引与回看关联将无法保存。'
      : !indexDirOk
        ? '未找到 Orca 插件私有数据目录 plugins-data：请先完成插件初始化或检查 Orca 数据目录权限。'
        : null
    if (indexHint) hints.push(indexHint)

    const workspaces = await listLocalWorkspaces(orca)
    if (workspaces.length === 0) {
      hints.push('未发现本地 Orca 工作区：请先打开或创建工作区，再发起独立分析对话。')
    }

    const selected =
      input?.workspaceId && input.workspaceId.trim()
        ? workspaces.find((w) => w.id === input.workspaceId) ?? null
        : workspaces.length === 1
          ? workspaces[0]
          : null

    const agentId = normalizeAgent(input?.agent)
    const models: AnalysisModelList = { agent: agentId, ids: [], source: 'unavailable', hint: null }
    if (agentId && cli && cli.available && supportsChatSurface !== false) {
      const modelArgs = cliLocalArgs(
        ['agent', 'models', '--agent', agentId, ...(selected ? ['--worktree', selected.selector] : []), '--json']
      )
      const modelRes = await safeCliRun(cli, modelArgs, { timeoutMs: MODEL_CATALOG_TIMEOUT_MS })
      const env = parseEnvelope(modelRes.stdout)
      const result = env && env.ok ? env.result : null
      const list = isObject(result) && Array.isArray(result.models)
        ? result.models
        : Array.isArray(result)
          ? result
          : isObject(result) && Array.isArray(result.agents)
            ? result.agents.flatMap((entry) => (isObject(entry) && entry.agent === agentId && Array.isArray(entry.models) ? entry.models : []))
            : []
      const ids: string[] = []
      for (const item of list) {
        const id = isObject(item) ? asString(item.id) : asString(item)
        if (id && normalizeModel(id) && !ids.includes(id)) ids.push(id)
      }
      models.ids = ids
      models.source = ids.length > 0 ? 'orca agent models' : env && !env.ok ? 'error' : 'empty'
      if (ids.length === 0) {
        const code = env && !env.ok ? env.error.code : null
        models.hint = code
          ? `模型列表查询失败（${code}）：仍可手动填写模型 ID（会原样传给新建 Chat，不会静默使用默认模型）。`
          : '未取得可选模型列表：可在对话框中手动填写模型 ID（会原样传给新建 Chat）。'
      }
    } else if (!agentId) {
      models.hint = '选择 Agent 后读取可用模型列表；也可手动填写模型 ID。'
    }

    return {
      checkedAt: new Date(nowFn()).toISOString(),
      models,
      host: {
        apiMajor: orca.api?.major ?? 0,
        apiMinor: orca.api?.minor ?? 0,
        version: cliVersion,
        versionSource: cliVersion ? 'orca --version' : 'unavailable'
      },
      cli: {
        available: Boolean(cli && cli.available),
        discovery,
        version: cliVersion,
        supportsChatSurface,
        hint: cliHint
      },
      skill: {
        available: skillAvailable,
        name: ANALYSIS_SKILL_NAME,
        checked: components.skill.checked,
        hint: skillHint,
        version: installedSkill.version ?? components.skill.bundled.version,
        compatible: installedSkill.compatible,
        bundled: components.skill.bundled,
        installed: installedSkill,
        copy: components.skill.copy
      },
      privateIndex: {
        available: indexAvailable,
        location: 'plugins-data/<pluginKey>/analysis-index.sqlite',
        storageKey: ANALYSIS_INDEX_KEY,
        hint: indexHint
      },
      workspaces,
      identityVerification: {
        method: SHOW_METHOD,
        available: null,
        note: '先解析目标物理 worktreeId，再核对 launch.worktreeId 与 agent show places[].worktreeId/hostId；不使用显示名兜底；Orca 1.4.323 空白 Chat 在首条消息前 places 为空，将保持未独立确认与零发送；尚未在受控真实环境实测。'
      },
      focus: {
        requested: false,
        tested: false,
        supported: null,
        note: FOCUS_NOTE
      },
      review: {
        tested: false,
        supported: null,
        note: REVIEW_NOTE
      },
      controlled: {
        state: 'not_run',
        hostVersion: cliVersion,
        workspace: selected?.name ?? null,
        identityVerifiable: null,
        note: '当前仅为本地能力探针（只读），未启动真实 Chat、未发送真实消息；受控验收项需经授权后另行记录。'
      },
      initializationHints: hints
    }
  }

  const records = new Map<string, AnalysisChatRecord>()
  let recordsLoaded = false
  let recordsLoading: Promise<void> | null = null
  const startInFlight = new Map<string, Promise<AnalysisChatRecord>>()
  const replayInFlight = new Map<string, Promise<AnalysisChatRecord>>()

  function nowIso(): string {
    return new Date(nowFn()).toISOString()
  }

  function normalizeLoadedRecord(raw: unknown): AnalysisChatRecord | null {
    if (!isObject(raw)) return null
    const analysisId = asString(raw.analysisId)
    const status = asString(raw.status) as AnalysisChatStatus | null
    if (!analysisId || !status || !(status in STATUS_LABELS)) return null
    const record = raw as unknown as AnalysisChatRecord
    if (!record.target?.physicalWorktreeId) {
      record.target = { ...record.target, physicalWorktreeId: null }
    }
    // 上次进程在执行中途中断：不能重新启动或重发，只能视为结果未确认。
    if (status === 'launching' || status === 'sending') {
      const next: AnalysisChatStatus = status === 'sending' ? 'send_unconfirmed' : 'launch_unconfirmed'
      return {
        ...record,
        status: next,
        statusLabel: STATUS_LABELS[next],
        accepted: false,
        outcomeConfirmed: false,
        succeeded: false,
        retryKind: 'none',
        retrySafe: false,
        error: { code: 'interrupted', message: '上次请求在完成回执前中断，未自动重发。' }
      }
    }
    return record
  }

  async function ensureRecordsLoaded(): Promise<void> {
    if (recordsLoaded) return
    if (recordsLoading) return recordsLoading
    recordsLoading = (async () => {
      try {
        const raw = await orca.storage.get(ANALYSIS_RECORDS_KEY)
        const list = Array.isArray(raw) ? raw : isObject(raw) && Array.isArray(raw.records) ? raw.records : []
        for (const item of list) {
          const rec = normalizeLoadedRecord(item)
          if (rec) records.set(rec.analysisId, rec)
        }
      } catch {
        // storage unavailable: capabilities already reports it and start blocks.
      } finally {
        recordsLoaded = true
        recordsLoading = null
      }
    })()
    return recordsLoading
  }

  async function persistRecord(record: AnalysisChatRecord): Promise<AnalysisChatRecord> {
    records.set(record.analysisId, record)
    const sorted = [...records.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    for (const old of sorted.slice(50)) records.delete(old.analysisId)
    try {
      await orca.storage.set(ANALYSIS_RECORDS_KEY, {
        records: [...records.values()] as unknown as JsonValue
      })
    } catch {
      // start already blocks when private storage is unavailable.
    }
    return record
  }

  function makeRecord(
    analysisId: string,
    input: AnalysisChatInput,
    ws: AnalysisWorkspaceOption | null,
    agent: string | null,
    model: string | null,
    frozenScope: AnalysisFrozenScope,
    snapshotStatus: AnalysisSnapshotStatus,
    copyText: string
  ): AnalysisChatRecord {
    const at = nowIso()
    const status: AnalysisChatStatus = 'blocked'
    return {
      analysisId,
      createdAt: at,
      updatedAt: at,
      status,
      statusLabel: STATUS_LABELS[status],
      accepted: false,
      outcomeConfirmed: false,
      succeeded: false,
      target: {
        agent: agent ?? (asString(input.agent) ?? '').slice(0, 32),
        model,
        workspaceId: ws?.id ?? (asString(input.workspaceId) ?? null),
        workspaceName: ws?.name ?? null,
        worktreeSelector: ws?.selector ?? null,
        physicalWorktreeId: null,
        scopeLabel: frozenScope.label ?? (asString(input.scopeLabel) ? sanitizeText(asString(input.scopeLabel)!, 200) : null),
        questionType: asString(input.questionType) ? sanitizeText(asString(input.questionType)!, 80) : null,
        question: asString(input.question) ? sanitizeText(asString(input.question)!, 2000) : null,
        focusRequested: input.focus !== false
      },
      scope: frozenScope,
      snapshotStatus,
      analysisUsage: emptyUsage(USAGE_NOTE),
      sessionId: null,
      sessionAddress: null,
      requestId: null,
      operationId: null,
      retrySafe: false,
      retryKind: 'none',
      identity: null,
      usage: {
        note: '新分析对话独立计费；本页仅保存会话关联，不把分析用量归入原任务。'
      },
      error: null,
      result: null,
      steps: [],
      copyText,
      fallback: {
        available: true,
        reason: STATUS_LABELS[status],
        hint: fallbackHint(status),
        copyText,
        sessionAddress: null,
        requestId: null,
        operationId: null
      },
      limitations: [...ANALYSIS_LIMITATIONS]
    }
  }

  function withStatus(
    record: AnalysisChatRecord,
    status: AnalysisChatStatus,
    patch?: Partial<Omit<AnalysisChatRecord, 'status' | 'statusLabel' | 'updatedAt' | 'fallback'>> & {
      steps?: AnalysisChatStep[]
      error?: { code: string; message: string } | null
    }
  ): AnalysisChatRecord {
    const next: AnalysisChatRecord = {
      ...record,
      ...(patch ?? {}),
      status,
      statusLabel: STATUS_LABELS[status],
      updatedAt: nowIso()
    }
    next.fallback = {
      available: true,
      reason: next.statusLabel,
      hint: fallbackHint(status, next.error?.code),
      copyText: next.copyText,
      sessionAddress: next.sessionAddress,
      requestId: next.requestId,
      operationId: next.operationId
    }
    return next
  }

  function withStep(record: AnalysisChatRecord, step: AnalysisChatStep): AnalysisChatRecord {
    const steps = [...record.steps, { ...step, detail: sanitizeText(step.detail, 300) }].slice(-24)
    return { ...record, steps, updatedAt: nowIso() }
  }

  function currentSnapshotStatus(record: AnalysisChatRecord): AnalysisSnapshotStatus {
    const { snapshotId, revision } = record.scope
    if (!snapshotId || revision === null) return unboundSnapshotStatus(record.scope)
    if (!options.snapshotLookup) return { state: 'available', hint: null }
    const looked = options.snapshotLookup(snapshotId, revision)
    if (looked.available) return { state: 'available', hint: null }
    return { state: 'unavailable', hint: looked.hint || '固定快照版本已不可用；关联记录保留，请重新分析。' }
  }

  async function decorate(record: AnalysisChatRecord): Promise<AnalysisChatRecord> {
    const snapshotStatus = currentSnapshotStatus(record)
    let analysisUsage = record.analysisUsage ?? emptyUsage(USAGE_NOTE)
    if (record.sessionId && options.readUsage) {
      try {
        const map = await options.readUsage([record.sessionId])
        const found = map.get(record.sessionId)
        if (found) {
          analysisUsage = { ...found, note: USAGE_NOTE }
        } else {
          analysisUsage = { ...emptyUsage(USAGE_NOTE), status: 'missing' }
        }
      } catch {
        if (analysisUsage.status !== 'known') analysisUsage = { ...emptyUsage(USAGE_NOTE), status: 'unavailable' }
      }
    }
    return { ...record, snapshotStatus, analysisUsage }
  }

  async function verifyIdentity(
    sessionId: string,
    ws: AnalysisWorkspaceOption,
    address: string,
    expectedWorktreeId: string
  ): Promise<{
    verified: boolean
    method: string
    detail: string
    code: string | null
    kindMatched: boolean | null
    placeVerified: boolean
  }> {
    if (!cli || !cli.available) {
      return {
        verified: false,
        method: SHOW_METHOD,
        detail: 'Orca CLI 不可用，无法核对会话身份；消息未发送',
        code: 'identity_unverified',
        kindMatched: null,
        placeVerified: false
      }
    }
    const attempts = Math.max(1, Math.min(5, options.showAttempts ?? 3))
    const sleepFn =
      options.sleep ??
      ((ms: number) =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, ms)
        }))
    let lastDetail = '未取得 agent show 回执，无法确认会话身份；消息未发送'
    let lastCode = 'identity_unverified'
    let lastKindMatched: boolean | null = null
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0) await sleepFn(SHOW_RETRY_BASE_MS * attempt)
      const res = await safeCliRun(cli, cliLocalArgs(['agent', 'show', address, '--json']))
      const env = parseEnvelope(res.stdout)
      if (!env || !env.ok || !isObject(env.result)) {
        lastCode = 'identity_unverified'
        lastDetail = res.stderr
          ? `agent show 失败：${sanitizeText(res.stderr, 200)}；消息未发送`
          : 'agent show 未返回可解析的会话信息；消息未发送'
        continue
      }
      const result = env.result
      const kind = asString(result.kind)
      const shownId = normalizeSessionId(result.orcaSessionId)
      lastKindMatched = kind === 'chat' ? true : kind ? false : null
      if (kind === 'terminal') {
        return {
          verified: false,
          method: SHOW_METHOD,
          detail:
            '目标会话是终端 Agent，不是原生对话；消息未发送；不会自动重放或向终端发送；可复制脱敏摘要与提示词到核对后的新对话。',
          code: 'identity_not_chat',
          kindMatched: false,
          placeVerified: false
        }
      }
      if (!kind) {
        lastCode = 'identity_missing'
        lastDetail =
          'agent show 未返回完整的会话身份信息（缺少 kind）；消息未发送；请勿重复创建对话；可复制脱敏摘要与提示词到核对后的新对话。'
        continue
      }
      if (kind !== 'chat') {
        lastCode = 'identity_not_chat'
        lastDetail = `agent show 返回的会话不是原生对话（kind=${kind}）；消息未发送；不会自动重放或向终端发送；可复制脱敏摘要与提示词到核对后的新对话。`
        continue
      }
      if (!shownId) {
        lastCode = 'identity_missing'
        lastDetail =
          'agent show 未返回完整的会话身份信息（缺少 orcaSessionId）；消息未发送；请勿重复创建对话；可复制脱敏摘要与提示词到核对后的新对话。'
        continue
      }
      if (shownId !== sessionId) {
        lastCode = 'identity_mismatch'
        lastDetail =
          'agent show 返回的会话 ID 与启动回执不一致；消息未发送；请勿重复创建对话；可复制脱敏摘要与提示词到核对后的新对话。'
        continue
      }
      if (!Array.isArray(result.places)) {
        lastCode = 'identity_missing'
        lastDetail =
          'agent show 未返回 places 位置列表，无法独立确认工作区；消息未发送；请勿重复创建对话；可复制脱敏摘要与提示词到核对后的新对话。'
        continue
      }
      const places = result.places
      if (places.length === 0) {
        lastCode = 'identity_places_unpublished'
        lastDetail =
          `已创建原生对话（${address}），但 Orca 1.4.323 在首条消息（首个 turn）前不发布 agent show 的 places 与 agent list 行，` +
          '无法独立确认实际工作区/标签页。消息未发送；重试或等待不会让位置出现，请勿重复创建对话；' +
          '可复制脱敏摘要与提示词到人工核对后的新对话。'
        continue
      }
      const chatPlaces = places.filter((place): place is Record<string, unknown> => isObject(place) && place.kind === 'chat')
      if (chatPlaces.length === 0) {
        lastCode = 'identity_not_chat'
        lastDetail =
          'agent show 返回的位置不是原生对话（place.kind 非 chat）；消息未发送；不会自动重放或向终端发送；可复制脱敏摘要与提示词到核对后的新对话。'
        continue
      }
      // 只用精确物理 worktreeId + hostId 配对；显示名 workspace 同名不作为通过条件。
      const inWorkspace = chatPlaces.some((place) => {
        const placeWorktree = normalizeWorktreeId(place.worktreeId)
        const placeHost = asString(place.hostId)
        return placeWorktree === expectedWorktreeId && placeHost === ws.hostId
      })
      if (!inWorkspace) {
        lastCode = 'identity_place_conflict'
        lastDetail =
          `已创建原生对话（${address}），但 agent show 的位置与目标工作区物理 ID ${expectedWorktreeId}（hostId=${ws.hostId}）冲突；` +
          '不会凭工作区同名或启动回执放行。消息未发送；请勿重复创建对话；可复制脱敏摘要与提示词到人工核对后的新对话。'
        continue
      }
      return {
        verified: true,
        method: SHOW_METHOD,
        detail: `已确认 kind=chat、会话 ID 与目标工作区物理 ID ${expectedWorktreeId}（hostId=${ws.hostId}）一致`,
        code: null,
        kindMatched: true,
        placeVerified: true
      }
    }
    return {
      verified: false,
      method: SHOW_METHOD,
      detail: lastDetail,
      code: lastCode,
      kindMatched: lastKindMatched,
      placeVerified: false
    }
  }

  function applySendResult(
    record: AnalysisChatRecord,
    res: AnalysisCliResult,
    fallbackRequestId?: string | null
  ): AnalysisChatRecord {
    const env = parseEnvelope(res.stdout)
    if (!env) {
      const detail = res.stderr
        ? `发送回执无法解析：${sanitizeText(res.stderr, 200)}`
        : res.exitCode === null
          ? '无法启动 Orca CLI 发送请求'
          : '发送回执为空或无法解析'
      const keptRequestId = asString(fallbackRequestId)
      return withStatus(withStep(record, { at: nowIso(), phase: 'send', result: 'unconfirmed', detail }), 'send_unconfirmed', {
        error: { code: 'send_receipt_unreadable', message: detail },
        requestId: keptRequestId,
        retryKind: keptRequestId ? 'send' : 'none'
      })
    }
    if (!env.ok) {
      const code = env.error.code ?? 'send_error'
      const message = sanitizeMessage(env.error.message ?? '发送命令失败')
      const data = isObject(env.error.data) ? env.error.data : {}
      const requestId =
        asString(data.orchestrationRequestId) ??
        asString(data.requestId) ??
        asString(env.error.requestId) ??
        asString(fallbackRequestId)
      const step = { at: nowIso(), phase: 'send' as const, result: 'error', detail: `${code}: ${message}` }
      if (DEFINITE_SEND_REJECT_CODES[code] && !requestId) {
        return withStatus(withStep(record, step), 'send_rejected', {
          error: { code, message },
          retryKind: 'none',
          retrySafe: false
        })
      }
      return withStatus(withStep(record, step), 'send_unconfirmed', {
        requestId,
        retryKind: requestId ? 'send' : 'none',
        retrySafe: false,
        error: { code, message }
      })
    }
    const result = isObject(env.result) ? env.result : null
    const status = asString(result?.status)
    // 真实 CLI 1.4.323 会把 refused 抛成 ok:false；此分支保留为防御性兼容。
    if (status === 'refused') {
      const code = asString(result?.code) ?? 'send_refused'
      const message = sanitizeMessage(asString(result?.message) ?? '宿主拒绝发送')
      return withStatus(withStep(record, { at: nowIso(), phase: 'send', result: 'refused', detail: `${code}: ${message}` }), 'send_rejected', {
        error: { code, message },
        retryKind: 'none'
      })
    }
    if (status === 'accepted') {
      const receipt = isObject(result?.receipt) ? result.receipt : null
      const requestId = asString(receipt?.requestId)
      const delivery = asString(receipt?.delivery) ?? 'accepted'
      if (!requestId) {
        const detail = '发送回执缺少请求 ID，无法继续核对结果；未重发'
        const keptRequestId = asString(fallbackRequestId)
        return withStatus(withStep(record, { at: nowIso(), phase: 'send', result: 'unconfirmed', detail }), 'send_unconfirmed', {
          error: { code: 'receipt_missing_request_id', message: detail },
          requestId: keptRequestId,
          retryKind: keptRequestId ? 'send' : 'none'
        })
      }
      const receiptSession = normalizeSessionId(receipt?.orcaSessionId)
      if (receiptSession && receiptSession !== record.sessionId) {
        const detail = '发送回执的会话 ID 与已确认目标不一致；未重发'
        return withStatus(withStep(record, { at: nowIso(), phase: 'send', result: 'unconfirmed', detail }), 'send_unconfirmed', {
          error: { code: 'receipt_session_mismatch', message: detail },
          retryKind: 'none'
        })
      }
      return withStatus(
        withStep(record, { at: nowIso(), phase: 'send', result: 'accepted', detail: `已接收，请求 ID ${requestId}（${delivery}）` }),
        'accepted',
        {
          accepted: true,
          outcomeConfirmed: false,
          succeeded: false,
          requestId,
          retryKind: 'none',
          retrySafe: false,
          error: null,
          result: { outcome: delivery, turn: null }
        }
      )
    }
    const detail = '发送回执既未受理也未拒绝，结果未确认；未重发'
    const keptRequestId = asString(fallbackRequestId)
    return withStatus(withStep(record, { at: nowIso(), phase: 'send', result: 'unconfirmed', detail }), 'send_unconfirmed', {
      error: { code: 'send_receipt_unrecognized', message: detail },
      requestId: keptRequestId,
      retryKind: keptRequestId ? 'send' : 'none'
    })
  }

  async function completeAfterLaunch(
    record: AnalysisChatRecord,
    launchRes: AnalysisCliResult,
    ws: AnalysisWorkspaceOption,
    retained?: {
      operationId?: string | null
      retrySafe?: boolean
      existingSessionIds?: Set<string>
      expectedWorktreeId?: string | null
    }
  ): Promise<AnalysisChatRecord> {
    const retainedOp = retained?.operationId ?? record.operationId
    const launchEnv = parseEnvelope(launchRes.stdout)

    if (!launchEnv) {
      const detail = launchRes.stderr
        ? `启动回执无法解析：${sanitizeText(launchRes.stderr, 200)}`
        : '启动回执为空或无法解析，无法确认是否已创建对话'
      const retrySafe = Boolean(retained?.retrySafe && retainedOp)
      return persistRecord(
        withStatus(withStep(record, { at: nowIso(), phase: 'launch', result: 'unconfirmed', detail }), 'launch_unconfirmed', {
          operationId: retainedOp,
          retrySafe,
          retryKind: retrySafe ? 'launch' : 'none',
          error: { code: 'launch_receipt_unreadable', message: detail }
        })
      )
    }

    if (!launchEnv.ok) {
      const code = launchEnv.error.code ?? 'launch_error'
      const message = sanitizeMessage(launchEnv.error.message ?? '启动命令失败')
      const data = isObject(launchEnv.error.data) ? launchEnv.error.data : {}
      const operationId = asString(data.operationId) ?? retainedOp
      const unknownOutcome =
        Boolean(UNKNOWN_LAUNCH_CODES[code]) ||
        data.launchOutcome === 'unknown' ||
        data.retrySafe === true ||
        Boolean(retained?.retrySafe && operationId)
      if (unknownOutcome) {
        const retrySafe = (data.retrySafe === true || Boolean(retained?.retrySafe)) && Boolean(operationId)
        const detail = `${code}: ${message}${operationId ? `；操作 ID ${operationId}` : ''}`
        return persistRecord(
          withStatus(withStep(record, { at: nowIso(), phase: 'launch', result: 'unconfirmed', detail }), 'launch_unconfirmed', {
            operationId,
            retrySafe,
            retryKind: retrySafe ? 'launch' : 'none',
            error: { code, message: sanitizeMessage(message) }
          })
        )
      }
      return persistRecord(
        withStatus(
          withStep(record, { at: nowIso(), phase: 'launch', result: 'rejected', detail: `${code}: ${message}` }),
          'launch_rejected',
          {
            error: { code, message: sanitizeMessage(message) },
            retryKind: 'none',
            retrySafe: false
          }
        )
      )
    }

    const launchResult = isObject(launchEnv.result) ? launchEnv.result : null
    const outcome = launchResult && isObject(launchResult.outcome) ? launchResult.outcome : null
    const operationId = asString(launchResult?.operationId) ?? retainedOp
    if (!outcome) {
      const detail = '启动回执缺少 outcome，无法确认目标'
      return persistRecord(
        withStatus(withStep(record, { at: nowIso(), phase: 'launch', result: 'unconfirmed', detail }), 'launch_unconfirmed', {
          operationId,
          error: { code: 'launch_receipt_malformed', message: detail },
          retryKind: 'none'
        })
      )
    }
    const kind = asString(outcome.kind)
    if (kind === 'terminal') {
      const detail = '宿主未创建原生对话而是打开了终端；未向该终端或现有 Worker 发送任何消息'
      return persistRecord(
        withStatus(withStep(record, { at: nowIso(), phase: 'launch', result: 'unexpected_terminal', detail }), 'launch_unexpected_terminal', {
          operationId,
          error: { code: 'unexpected_terminal', message: detail },
          retryKind: 'none',
          retrySafe: false
        })
      )
    }
    if (kind !== 'structured') {
      const detail = `未知的启动结果类型（${kind ?? '缺失'}），无法确认目标`
      return persistRecord(
        withStatus(withStep(record, { at: nowIso(), phase: 'launch', result: 'unconfirmed', detail }), 'launch_unconfirmed', {
          operationId,
          error: { code: 'launch_outcome_unknown', message: detail },
          retryKind: 'none',
          retrySafe: false
        })
      )
    }
    const expectedWorktreeId = retained?.expectedWorktreeId ?? record.target.physicalWorktreeId
    const launchWorktreeId = normalizeWorktreeId(launchResult?.worktreeId)
    if (!launchWorktreeId) {
      const detail = '启动回执缺少顶层物理 worktreeId，无法确认新对话所在工作区；未提交消息'
      return persistRecord(
        withStatus(withStep(record, { at: nowIso(), phase: 'launch', result: 'unconfirmed', detail }), 'launch_unconfirmed', {
          operationId,
          error: { code: 'launch_workspace_missing', message: detail },
          retryKind: 'none',
          retrySafe: false
        })
      )
    }
    if (!expectedWorktreeId || launchWorktreeId !== expectedWorktreeId) {
      const detail = `启动回执工作区物理 ID（${launchWorktreeId}）与目标（${expectedWorktreeId ?? '未解析'}）不一致；未提交消息`
      return persistRecord(
        withStatus(withStep(record, { at: nowIso(), phase: 'launch', result: 'unconfirmed', detail }), 'launch_unconfirmed', {
          operationId,
          error: { code: 'launch_workspace_mismatch', message: detail },
          retryKind: 'none',
          retrySafe: false
        })
      )
    }
    const sessionId = normalizeSessionId(outcome.sessionId)
    if (!sessionId) {
      const detail = '启动回执返回了空会话 ID，未提交任何消息'
      return persistRecord(
        withStatus(withStep(record, { at: nowIso(), phase: 'launch', result: 'empty_session_id', detail }), 'launch_unconfirmed', {
          operationId,
          error: { code: 'empty_session_id', message: detail },
          retryKind: 'none',
          retrySafe: false
        })
      )
    }
    if (retained?.existingSessionIds?.has(sessionId)) {
      const detail = '启动回执指向启动前已存在的会话，不能视为新建原生对话；未提交任何消息'
      return persistRecord(
        withStatus(withStep(record, { at: nowIso(), phase: 'identify', result: 'existing_session', detail }), 'launch_unconfirmed', {
          operationId,
          error: { code: 'existing_session_returned', message: detail },
          retryKind: 'none',
          retrySafe: false
        })
      )
    }
    const address = sessionAddressOf(sessionId)
    // 身份未核验前也保留启动已创建的会话标识，便于人工核对与复制；状态仍保持未核验零发送。
    record = withStep(
      { ...record, sessionId, sessionAddress: address },
      {
        at: nowIso(),
        phase: 'launch',
        result: 'structured',
        detail: `已创建空原生对话 ${address}${operationId ? `，操作 ID ${operationId}` : ''}`
      }
    )

    const identity = await verifyIdentity(sessionId, ws, address, launchWorktreeId)
    if (!identity.verified) {
      return persistRecord(
        withStatus(withStep(record, { at: nowIso(), phase: 'identify', result: 'unverified', detail: identity.detail }), 'launch_unconfirmed', {
          operationId,
          identity,
          error: { code: identity.code ?? 'identity_unverified', message: identity.detail },
          retryKind: 'none',
          retrySafe: false
        })
      )
    }

    record = await persistRecord(
      withStatus(
        withStep(record, { at: nowIso(), phase: 'identify', result: 'verified', detail: identity.detail }),
        'sending',
        {
          sessionId,
          sessionAddress: address,
          operationId,
          identity,
          retrySafe: false,
          retryKind: 'none'
        }
      )
    )

    if (!cli || !cli.available) {
      return persistRecord(
        withStatus(
          withStep(record, { at: nowIso(), phase: 'send', result: 'unavailable', detail: 'Orca CLI 在提交前不可用，未发送消息' }),
          'send_rejected',
          {
            error: { code: 'cli_unavailable', message: 'Orca CLI 在提交前不可用，未发送消息。' },
            retryKind: 'none'
          }
        )
      )
    }

    const sendRes = await safeCliRun(cli, cliLocalArgs(['agent', 'send', address, record.copyText, '--json']))
    return persistRecord(applySendResult(record, sendRes))
  }

  async function executeStart(analysisId: string, input: AnalysisChatInput): Promise<AnalysisChatRecord> {
    const caps = await capabilities({ workspaceId: input.workspaceId })
    const agent = normalizeAgent(input.agent)
    const model = normalizeModel(input.model)
    const questionType = normalizeQuestionType(input.questionType)
    const question = asString(input.question) ? sanitizeText(asString(input.question)!, 2000) : null
    const effectivePrompt = asString(input.prompt)
      ? input.prompt
      : defaultPromptFor(questionType ?? '综合复盘', question, asString(input.scopeLabel) ?? null)
    const copyText = buildCopyText({ ...input, prompt: effectivePrompt })
    const ws = caps.workspaces.find((w) => w.id === input.workspaceId) ?? null
    const inputScope = sanitizeScopeRef(input.scope)
    const requestedSnapshotId = asString(input.snapshotId)
    const requestedRevision =
      typeof input.revision === 'number' && Number.isFinite(input.revision) ? Math.floor(input.revision) : null
    let frozenScope = notBoundScope(inputScope, input)
    let snapshotStatus: AnalysisSnapshotStatus = unboundSnapshotStatus(frozenScope)
    let snapshotBlocked: string | null = null
    if (requestedSnapshotId && requestedRevision !== null && requestedRevision >= 1) {
      const looked = options.snapshotLookup
        ? options.snapshotLookup(requestedSnapshotId, requestedRevision)
        : { available: true, meta: null, hint: null }
      if (looked.available) {
        frozenScope = looked.meta
          ? frozenScopeFromMeta(looked.meta)
          : {
              ...frozenScope,
              snapshotId: requestedSnapshotId,
              revision: requestedRevision,
              label: frozenScope.label ?? inputScope?.label ?? null
            }
        snapshotStatus = { state: 'available', hint: null }
      } else {
        snapshotStatus = {
          state: 'unavailable',
          hint: looked.hint || '固定快照版本已不可用；关联记录保留，请重新分析。'
        }
        snapshotBlocked = '分析所用固定快照版本不可用（索引已重建或版本不匹配）；未启动对话，请重新分析'
      }
    }
    const base = makeRecord(analysisId, input, ws, agent, model, frozenScope, snapshotStatus, copyText)
    const blockedReasons: string[] = []
    if (!caps.cli.available) blockedReasons.push('未发现 Orca CLI')
    else if (caps.cli.supportsChatSurface === false) blockedReasons.push('当前 CLI 不支持原生 Chat 启动')
    if (!caps.skill.available) blockedReasons.push(`缺少 ${ANALYSIS_SKILL_NAME} Skill`)
    if (!caps.privateIndex.available) blockedReasons.push('插件私有索引/存储不可用')
    if (!agent) blockedReasons.push('未指定有效的 Agent')
    if (!model) blockedReasons.push('未选择模型 ID（不会静默改用默认模型）')
    if (!ws) blockedReasons.push('未明确选择唯一的目标工作区')
    if (!questionType) blockedReasons.push('未选择受支持的问题类型')
    if (questionType === '自定义问题' && !question) blockedReasons.push('自定义问题需要填写具体问题')
    if (snapshotBlocked) blockedReasons.push(snapshotBlocked)
    if (!copyText.trim()) blockedReasons.push('缺少脱敏摘要或分析提示词')

    if (blockedReasons.length > 0 || !cli || !cli.available || !agent || !model || !ws || !questionType) {
      const detail = blockedReasons.length > 0 ? blockedReasons.join('；') : '能力条件未满足'
      return withStatus(
        withStep(base, { at: nowIso(), phase: 'capability', result: 'blocked', detail }),
        'blocked',
        {
          error: { code: 'preconditions_not_met', message: `${detail}。未启动对话、未发送消息。` }
        }
      )
    }

    const resolved = await resolvePhysicalWorktreeId(cli, ws)
    if (!resolved.worktreeId) {
      const detail = `无法解析目标工作区的精确物理 ID（${resolved.detail}）；未启动对话、未发送消息`
      return withStatus(
        withStep(base, { at: nowIso(), phase: 'capability', result: 'blocked', detail }),
        'blocked',
        { error: { code: 'workspace_unresolved', message: detail } }
      )
    }
    const launchArgs = cliLocalArgs([
      'agent',
      'launch',
      '--agent',
      agent,
      '--model',
      model,
      '--worktree',
      ws.selector,
      '--surface',
      'chat',
      ...(input.focus !== false ? ['--focus'] : []),
      '--json'
    ])

    const baseWithWorkspace: AnalysisChatRecord = {
      ...base,
      target: { ...base.target, physicalWorktreeId: resolved.worktreeId }
    }
    let record = withStatus(
      withStep(
        baseWithWorkspace,
        { at: nowIso(), phase: 'capability', result: 'ok', detail: `CLI ${caps.cli.version ?? '版本未知'}，Skill、私有索引与目标物理工作区 ${resolved.worktreeId} 可用` }
      ),
      'launching',
      {}
    )
    record = await persistRecord(record)
    const existingSessionIds = await listExistingAgentSessions(cli, orca, ws)
    const launchRes = await safeCliRun(cli, launchArgs)
    return completeAfterLaunch(record, launchRes, ws, { existingSessionIds, expectedWorktreeId: resolved.worktreeId })
  }

  async function start(input: AnalysisChatInput): Promise<AnalysisChatRecord> {
    const analysisId = normalizeAnalysisId(input?.analysisId)
    await ensureRecordsLoaded()
    const pending = startInFlight.get(analysisId)
    if (pending) return decorate(await pending)
    const existing = records.get(analysisId)
    if (existing) return decorate(existing)
    const task = executeStart(analysisId, input)
    startInFlight.set(analysisId, task)
    try {
      return decorate(await task)
    } finally {
      startInFlight.delete(analysisId)
    }
  }

  async function waitInner(input: { analysisId: string; timeoutSec?: number }): Promise<AnalysisChatRecord> {
    const analysisId = asString(input?.analysisId)
    if (!analysisId) {
      const err = new Error('缺少分析标识 analysisId') as Error & { code: string }
      err.code = 'invalid_params'
      throw err
    }
    await ensureRecordsLoaded()
    const existing = records.get(analysisId)
    if (!existing) {
      const err = new Error('未找到该分析请求的会话关联') as Error & { code: string }
      err.code = 'invalid_params'
      throw err
    }
    const queryable =
      Boolean(existing.requestId) &&
      (existing.status === 'accepted' ||
        existing.status === 'running' ||
        existing.status === 'send_unconfirmed' ||
        existing.status === 'unconfirmed')
    if (!queryable) return existing
    if (!cli || !cli.available) {
      return withStatus(
        withStep(existing, { at: nowIso(), phase: 'wait', result: 'unavailable', detail: 'Orca CLI 不可用，无法查询回执' }),
        'unconfirmed',
        { error: { code: 'wait_cli_unavailable', message: 'Orca CLI 不可用，无法查询该请求的回执；未重发。' } }
      )
    }
    const rawTimeout = Number(input?.timeoutSec)
    const timeoutSec = Number.isFinite(rawTimeout) ? Math.max(1, Math.min(600, Math.floor(rawTimeout))) : 5
    const requestId = existing.requestId!
    const res = await safeCliRun(cli, cliLocalArgs(['agent', 'wait', requestId, '--timeout', String(timeoutSec), '--json']), {
      timeoutMs: timeoutSec * 1000 + 15_000
    })
    const env = parseEnvelope(res.stdout)
    if (!env || !env.ok || !isObject(env.result)) {
      const detail = res.stderr
        ? `等待回执失败：${sanitizeText(res.stderr, 200)}`
        : '等待回执无法解析'
      return persistRecord(
        withStatus(withStep(existing, { at: nowIso(), phase: 'wait', result: 'failed', detail }), 'unconfirmed', {
          error: { code: 'wait_query_failed', message: `${detail}；未重发消息，可在 Orca 中查看该会话。` }
        })
      )
    }
    const result = env.result
    const waitStatus = asString(result.status)
    const reason = asString(result.reason)
    const stage = asString(result.stage)
    const replySessionId = normalizeSessionId(result.orcaSessionId)
    if (existing.sessionId && replySessionId && replySessionId !== existing.sessionId) {
      const detail = '等待回执的 Orca 会话 ID 与已确认目标不一致；未标记成功、未重发消息'
      return persistRecord(
        withStatus(
          withStep(existing, { at: nowIso(), phase: 'wait', result: 'session_mismatch', detail }),
          'unconfirmed',
          {
            outcomeConfirmed: false,
            succeeded: false,
            error: { code: 'wait_session_mismatch', message: detail },
            result: { outcome: waitStatus ?? 'unknown', turn: null, reason }
          }
        )
      )
    }
    if (waitStatus === 'done') {
      const outcome = asString(result.outcome) ?? 'unknown'
      const turn = result.turn === 'shared' ? 'shared' : 'own'
      if (outcome === 'success') {
        return persistRecord(
          withStatus(
            withStep(existing, { at: nowIso(), phase: 'wait', result: 'done', detail: `回合结束：success（${turn}）` }),
            'completed',
            {
              accepted: true,
              outcomeConfirmed: true,
              succeeded: true,
              error: null,
              result: { outcome, turn }
            }
          )
        )
      }
      return persistRecord(
        withStatus(
          withStep(existing, { at: nowIso(), phase: 'wait', result: 'done', detail: `回合结束：${outcome}（${turn}）` }),
          'failed',
          {
            accepted: true,
            outcomeConfirmed: true,
            succeeded: false,
            error: { code: 'turn_failed', message: `回合已结束但未成功：${outcome}` },
            result: { outcome, turn }
          }
        )
      )
    }
    if (waitStatus === 'timed_out') {
      return persistRecord(
        withStatus(
          withStep(existing, { at: nowIso(), phase: 'wait', result: 'timed_out', detail: `仍等待：${stage ?? 'unknown'}` }),
          'running',
          {
            accepted: true,
            outcomeConfirmed: false,
            succeeded: false,
            error: null,
            result: { outcome: 'timed_out', turn: null, stage }
          }
        )
      )
    }
    if (waitStatus === 'unproven') {
      return persistRecord(
        withStatus(
          withStep(existing, { at: nowIso(), phase: 'wait', result: 'unproven', detail: `无法证明回合归属：${reason ?? 'unknown'}` }),
          'unconfirmed',
          {
            outcomeConfirmed: false,
            succeeded: false,
            error: { code: 'unproven', message: `无法核对回合结果：${reason ?? 'unknown'}；未重发消息。` },
            result: { outcome: 'unproven', turn: null, reason }
          }
        )
      )
    }
    if (waitStatus === 'fenced') {
      return persistRecord(
        withStatus(
          withStep(existing, { at: nowIso(), phase: 'wait', result: 'fenced', detail: `会话已切换：${reason ?? 'unknown'}` }),
          'unconfirmed',
          {
            outcomeConfirmed: false,
            succeeded: false,
            error: { code: 'fenced', message: `会话内容已被替换，无法追踪该回合：${reason ?? 'unknown'}；未重发消息。` },
            result: { outcome: 'fenced', turn: null, reason }
          }
        )
      )
    }
    if (waitStatus === 'refused') {
      return persistRecord(
        withStatus(
          withStep(existing, { at: nowIso(), phase: 'wait', result: 'refused', detail: `发送被拒绝：${reason ?? 'unknown'}` }),
          'failed',
          {
            outcomeConfirmed: true,
            succeeded: false,
            error: { code: 'refused', message: `Agent 拒绝了该消息：${reason ?? 'unknown'}` },
            result: { outcome: 'refused', turn: null, reason }
          }
        )
      )
    }
    return persistRecord(
      withStatus(
        withStep(existing, { at: nowIso(), phase: 'wait', result: 'unconfirmed', detail: `未知等待状态：${waitStatus ?? '缺失'}` }),
        'unconfirmed',
        {
          outcomeConfirmed: false,
          succeeded: false,
          error: { code: 'wait_unrecognized', message: '等待回执状态未知，无法确认结果；未重发消息。' },
          result: { outcome: waitStatus ?? 'unknown', turn: null, reason }
        }
      )
    )
  }

  async function wait(input: { analysisId: string; timeoutSec?: number }): Promise<AnalysisChatRecord> {
    return decorate(await waitInner(input))
  }

  async function executeReplay(record: AnalysisChatRecord): Promise<AnalysisChatRecord> {
    if (!cli || !cli.available) return record
    if (record.status === 'send_unconfirmed' && record.requestId && record.sessionAddress) {
      const res = await safeCliRun(
        cli,
        cliLocalArgs([
          'agent',
          'send',
          record.sessionAddress,
          record.copyText,
          '--json',
          '--retry-request',
          record.requestId
        ])
      )
      const marked = withStep(record, {
        at: nowIso(),
        phase: 'replay',
        result: 'send_replay',
        detail: `按原请求 ID ${record.requestId} 重放发送，不生成新请求 ID`
      })
      return persistRecord(applySendResult(marked, res, record.requestId))
    }
    if (
      record.status === 'launch_unconfirmed' &&
      record.retrySafe &&
      record.operationId &&
      record.target.worktreeSelector
    ) {
      const ws: AnalysisWorkspaceOption = {
        id: record.target.workspaceId ?? record.target.workspaceName ?? '',
        name: record.target.workspaceName ?? record.target.workspaceId ?? '',
        kind: 'worktree',
        branch: null,
        selector: record.target.worktreeSelector,
        hostId: 'local'
      }
      let expectedWorktreeId = record.target.physicalWorktreeId
      if (!expectedWorktreeId) {
        const resolved = await resolvePhysicalWorktreeId(cli, ws)
        expectedWorktreeId = resolved.worktreeId
      }
      if (!expectedWorktreeId) {
        const detail = '重放启动前无法解析目标工作区物理 ID；未重放启动、未发送消息'
        return persistRecord(
          withStatus(withStep(record, { at: nowIso(), phase: 'replay', result: 'blocked', detail }), 'launch_unconfirmed', {
            error: { code: 'workspace_unresolved', message: detail },
            retryKind: 'none'
          })
        )
      }
      const args = cliLocalArgs([
        'agent',
        'launch',
        '--agent',
        record.target.agent,
        ...(record.target.model ? ['--model', record.target.model] : []),
        '--worktree',
        ws.selector,
        '--surface',
        'chat',
        ...(record.target.focusRequested ? ['--focus'] : []),
        '--retry-launch',
        record.operationId,
        '--json'
      ])
      const res = await safeCliRun(cli, args)
      const marked = withStep(
        {
          ...record,
          target: { ...record.target, physicalWorktreeId: expectedWorktreeId }
        },
        {
          at: nowIso(),
          phase: 'replay',
          result: 'launch_replay',
          detail: `按原操作 ID ${record.operationId} 重放启动，不新建启动`
        }
      )
      return completeAfterLaunch(marked, res, ws, {
        operationId: record.operationId,
        retrySafe: true,
        expectedWorktreeId
      })
    }
    return record
  }

  async function replay(input: { analysisId: string }): Promise<AnalysisChatRecord> {
    const analysisId = asString(input?.analysisId)
    if (!analysisId) {
      const err = new Error('缺少分析标识 analysisId') as Error & { code: string }
      err.code = 'invalid_params'
      throw err
    }
    await ensureRecordsLoaded()
    const existing = records.get(analysisId)
    if (!existing) {
      const err = new Error('未找到该分析请求的会话关联') as Error & { code: string }
      err.code = 'invalid_params'
      throw err
    }
    const pending = replayInFlight.get(analysisId)
    if (pending) return decorate(await pending)
    const task = executeReplay(existing)
    replayInFlight.set(analysisId, task)
    try {
      return decorate(await task)
    } finally {
      replayInFlight.delete(analysisId)
    }
  }

  async function list(): Promise<AnalysisChatListOutput> {
    await ensureRecordsLoaded()
    const sorted = [...records.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const out: AnalysisChatRecord[] = []
    for (const record of sorted) out.push(await decorate(record))
    return { records: out }
  }

  async function sessionIds(): Promise<string[]> {
    await ensureRecordsLoaded()
    const ids = new Set<string>()
    for (const record of records.values()) {
      if (record.sessionId) ids.add(record.sessionId)
    }
    return [...ids]
  }

  function replyAssociation(record: AnalysisChatRecord): AnalysisReplyAssociation {
    const rawSessionId = normalizeSessionId(record.sessionId ?? record.sessionAddress)
    const sessionAddress =
      asString(record.sessionAddress) ??
      asString(record.fallback?.sessionAddress) ??
      (rawSessionId ? sessionAddressOf(rawSessionId) : null)
    const scopeKey = asString(record.scope?.specKey)
    const scopeLabel = asString(record.target?.scopeLabel) ?? asString(record.scope?.label) ?? scopeKey
    return {
      analysisId: record.analysisId,
      sessionId: rawSessionId,
      sessionAddress,
      copyId: sessionAddress || record.analysisId,
      statusLabel: record.statusLabel || record.status,
      questionType: asString(record.target?.questionType),
      scopeLabel,
      specKey: scopeKey,
      updatedAt: record.updatedAt
    }
  }

  function normalizedReadLimit(raw: unknown): number {
    const n = Number(raw)
    if (!Number.isFinite(n)) return 100
    return Math.max(1, Math.min(100, Math.floor(n)))
  }

  async function readRecordReply(
    record: AnalysisChatRecord,
    limit: number,
    onDemand: boolean
  ): Promise<AnalysisReplyReadResult> {
    const checkedAt = nowIso()
    const association = replyAssociation(record)
    const refused = (code: string, message: string): AnalysisReplyReadResult =>
      buildReplyReadResult({ association, checkedAt, source: { kind: 'error', code, message } })
    if (!onDemand) {
      return refused('on_demand_required', '未收到用户明确的按需读取授权，仅保留关联。')
    }
    const fieldSessionId = normalizeSessionId(record.sessionId)
    const rawAddress = asString(record.sessionAddress)
    const fallbackAddress = asString(record.fallback?.sessionAddress)
    const address = rawAddress ?? fallbackAddress
    const addressSessionId = address ? normalizeSessionId(address) : null
    if (
      rawAddress &&
      fallbackAddress &&
      normalizeSessionId(rawAddress) !== normalizeSessionId(fallbackAddress)
    ) {
      return refused('address_conflict', '会话标识与备用地址不一致，仅保留关联。')
    }
    if (!fieldSessionId && !address) {
      return refused('no_session', '该分析尚未创建可读取的原生对话，仅保留关联。')
    }
    if (!fieldSessionId || (address && addressSessionId !== fieldSessionId)) {
      return refused('address_conflict', '会话标识与地址不一致，仅保留关联。')
    }
    if (record.identity?.verified !== true) {
      return refused('location_unverified', '未验证该分析对话所在位置，仅保留关联。')
    }
    if (
      record.status !== 'completed' ||
      record.accepted !== true ||
      record.outcomeConfirmed !== true ||
      record.succeeded !== true ||
      (record.result?.outcome && record.result.outcome !== 'success')
    ) {
      return refused('delivery_unconfirmed', '投递或成功回合尚未确认，仅保留关联。')
    }
    if (!cli || !cli.available) {
      return refused('cli_unavailable', 'Orca CLI 不可用，无法读取分析回复；仅保留关联。')
    }
    const readAddress = address ?? sessionAddressOf(fieldSessionId)
    const res = await safeCliRun(
      cli,
      cliLocalArgs(['agent', 'read', readAddress, '--limit', String(limit), '--json'])
    )
    const env = parseEnvelope(res.stdout)
    if (!env) {
      const message = res.stderr
        ? `读取回执无法解析：${sanitizeText(res.stderr, 200)}`
        : '读取回执为空或无法解析，仅保留关联。'
      return buildReplyReadResult({ association, checkedAt, source: { kind: 'error', code: 'receipt_unreadable', message } })
    }
    if (!env.ok) {
      return buildReplyReadResult({
        association,
        checkedAt,
        source: {
          kind: 'error',
          code: env.error.code ?? 'read_failed',
          message: sanitizeMessage(env.error.message ?? '读取分析对话失败', 220)
        }
      })
    }
    return buildReplyReadResult({
      association,
      requestText: typeof record.copyText === 'string' ? record.copyText : null,
      checkedAt,
      source: { kind: 'cli', result: env.result }
    })
  }

  function historyAssociation(record: AnalysisChatRecord): HistoryReadingAssociation {
    const base = replyAssociation(record)
    const requirementKey =
      base.specKey ?? asString(record.scope?.label) ?? asString(record.scope?.runId) ?? record.analysisId
    const requirementLabel =
      asString(record.target?.scopeLabel) ?? base.specKey ?? asString(record.scope?.label) ?? record.analysisId
    return { ...base, requirementKey, requirementLabel }
  }

  async function readReply(
    input: AnalysisChatReadInput,
    options: { callerAttested?: boolean }
  ): Promise<AnalysisReplyReadResult> {
    if (!options?.callerAttested) {
      const err = new Error('宿主未提供本插件有效的面板或编辑器调用上下文；未读取分析回复。') as Error & { code: string }
      err.code = 'caller_not_attested'
      throw err
    }
    const analysisId = asString(input?.analysisId)
    if (!analysisId) {
      const err = new Error('缺少分析标识 analysisId') as Error & { code: string }
      err.code = 'invalid_params'
      throw err
    }
    await ensureRecordsLoaded()
    const record = records.get(analysisId)
    if (!record) {
      const err = new Error('未找到该分析请求的会话关联') as Error & { code: string }
      err.code = 'invalid_params'
      throw err
    }
    return readRecordReply(record, normalizedReadLimit(input?.limit), input?.onDemand === true)
  }

  async function synthesizeHistory(
    input: AnalysisHistorySynthesizeInput | undefined,
    options: { callerAttested?: boolean }
  ): Promise<AnalysisHistorySynthesizeResult> {
    const generatedAt = nowIso()
    if (!options?.callerAttested) {
      return deniedHistorySynthesis(
        generatedAt,
        'caller_not_attested',
        '宿主未提供本插件有效的面板或编辑器调用上下文；未读取分析历史。'
      )
    }
    const invalid = (message: string): Error & { code: string } => {
      const err = new Error(message) as Error & { code: string }
      err.code = 'invalid_params'
      return err
    }
    if (!input || typeof input !== 'object') {
      throw invalid('必须明确提供当前项目的分析 ID 清单；不会遍历全部历史。')
    }
    if (!Array.isArray(input.analysisIds)) {
      throw invalid('analysisIds 必须是当前项目分析 ID 的显式数组；不会遍历全部历史。')
    }
    const ids: string[] = []
    for (const raw of input.analysisIds) {
      const id = asString(raw)
      if (id && !ids.includes(id)) ids.push(id)
    }
    if (ids.length === 0) {
      throw invalid('analysisIds 不能为空；请先选择当前项目的分析记录。')
    }
    const scope = input.scope
    if (
      !scope ||
      typeof scope !== 'object' ||
      (scope.entityKind !== 'bot' && scope.entityKind !== 'project')
    ) {
      throw invalid('缺少当前项目范围 scope。')
    }
    const botName = asString(scope.botName)
    const projectKey = asString(scope.projectKey)
    if (scope.entityKind === 'bot' && !botName) {
      throw invalid('Bot 范围缺少 botName。')
    }
    if (scope.entityKind === 'project' && !projectKey) {
      throw invalid('项目范围缺少 projectKey。')
    }
    await ensureRecordsLoaded()
    const placeholder = (analysisId: string, statusLabel: string): HistoryReadingAssociation => ({
      analysisId,
      sessionId: null,
      sessionAddress: null,
      copyId: analysisId,
      statusLabel,
      questionType: null,
      scopeLabel: null,
      specKey: null,
      updatedAt: '',
      requirementKey: analysisId,
      requirementLabel: analysisId
    })
    const entries: HistoryReadingEntry[] = []
    for (const id of ids) {
      const record = records.get(id)
      if (!record) {
        entries.push({
          association: placeholder(id, '未找到关联记录'),
          read: null,
          reason: { code: 'not_found', message: '未找到该分析请求的会话关联。' }
        })
        continue
      }
      const recordScope = record.scope
      const pageEntity = recordScope?.entityKind === 'bot' || recordScope?.entityKind === 'project'
      if (!pageEntity) {
        entries.push({
          association: placeholder(id, '范围未确认'),
          read: null,
          reason: { code: 'scope_unverified', message: '该分析记录缺少可核验的项目范围，未读取其对话。' }
        })
        continue
      }
      const inScope =
        recordScope?.entityKind === scope.entityKind &&
        (scope.entityKind === 'bot'
          ? asString(recordScope?.botName) === botName
          : asString(recordScope?.projectKey) === projectKey)
      if (!inScope) {
        entries.push({
          association: placeholder(id, '不属于当前项目范围'),
          read: null,
          reason: { code: 'scope_mismatch', message: '该分析不属于当前项目范围，未读取其对话。' }
        })
        continue
      }
      entries.push({
        association: historyAssociation(record),
        read: await readRecordReply(record, 100, true)
      })
    }
    return buildHistorySynthesis({ generatedAt, requestedCount: ids.length, entries })
  }

  return { capabilities, start, wait, replay, list, sessionIds, readReply, synthesizeHistory }
}
