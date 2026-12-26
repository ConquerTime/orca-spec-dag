// Restricted trace/evidence evidence builder for four provider sessions
// (Claude / Codex / Antigravity / OMP). Parses tool round trips by call ID, errors,
// compaction records, delegation records and explicitly-marked model-activity estimates.
// Only structural metadata and content fingerprints enter the private index; raw evidence
// text is read on demand, clipped and redacted before returning.

import { createHash } from 'node:crypto'
import type { LocalDispatchRecord } from './localOrchestration.ts'
import { parseTsSec, sanitizeText } from './localOrchestration.ts'
import type {
  SnapshotCompactionDetail,
  SnapshotEvidenceBindingRow,
  SnapshotEvidenceData,
  SnapshotEvidenceSelectionInput,
  SnapshotEvidenceSnippet,
  SnapshotProviderCapability,
  SnapshotProviderCoverage,
  SnapshotResolvedScope,
  SnapshotTraceEvent,
  SnapshotTraceFilters,
  SnapshotTraceGap,
  SnapshotTraceKind,
  SnapshotTraceSessionRecord,
  SnapshotTraceUsageRecord
} from './protocol.ts'
import {
  buildProviderCoverage,
  canEstimateModelActivity,
  deepMissingCapabilities,
  detectProviderLog,
  isSupportedTraceProvider,
  providerTraceProfile,
  type ProviderCoverageStat,
  type ProviderLogDetection
} from './providerTrace.ts'
import type { SessionTraceSource, SessionTraceSourceFile, TokenCollectionResult } from './tokenTailer.ts'

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'circuit_broken', 'abandoned', 'stopped'])
const MAX_MODEL_ACTIVITY_GAP_SEC = 900
const DEFAULT_SNIPPET_CHARS = 400
const MAX_SNIPPET_CHARS = 2000
const MIN_SNIPPET_CHARS = 40
const ABSOLUTE_PATH_PATTERNS: RegExp[] = [
  /file:\/\/[^\s"'`,;)\]]+/gi,
  /(?<![A-Za-z0-9._-])(?:~|\.{1,2})?\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/g,
  /(?<![A-Za-z0-9._-])\/(?:Users|home|tmp|var|private|opt|etc|root|mnt|Volumes)\/[^\s"'`,;)\]]*/g,
  /[A-Za-z]:\\[^\s"'`,;)\]]+/g
]

function hashId(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 24)
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

/** Redact secrets and local absolute paths, then clip to maxLen. Raw text must never reach output. */
export function sanitizeEvidenceText(raw: unknown, maxLen = 200): string {
  const source = raw === null || raw === undefined ? '' : String(raw)
  let text = sanitizeText(source, source.length + 1)
  for (const pattern of ABSOLUTE_PATH_PATTERNS) {
    text = text.replace(pattern, '[LOCAL_PATH]')
  }
  text = text.replace(/\s+/g, ' ').trim()
  if (text.length > maxLen) return `${text.slice(0, maxLen)}…`
  return text
}

export function normalizeSnippetMaxChars(raw: unknown): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_SNIPPET_CHARS
  return Math.max(MIN_SNIPPET_CHARS, Math.min(MAX_SNIPPET_CHARS, Math.floor(n)))
}

function safeCallId(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  const clean = sanitizeEvidenceText(raw, 120)
  return clean || null
}

function safeErrorClass(raw: unknown, fallback: string): string {
  const clean = sanitizeEvidenceText(raw, 80)
  return clean || fallback
}

export function classifyToolFamily(name: string | null | undefined): string {
  const n = String(name ?? '').toLowerCase()
  if (!n) return 'unknown'
  if (/^(task|agent|subagent|spawn_agent|delegate|delegate_task|dispatch_agent)$/.test(n)) return 'delegate'
  if (n.startsWith('mcp__') || n.startsWith('mcp.') || n.includes('mcp')) return 'mcp'
  if (/(bash|shell|exec|command|terminal|local_shell|powershell)/.test(n)) return 'shell'
  if (/(web_search|web_fetch|fetch|browser|http)/.test(n)) return 'web'
  if (/(pytest|vitest|jest|npm_test|test|build|lint|tsc)/.test(n)) return 'test'
  if (/(read|write|edit|glob|grep|search|find|apply_patch|file|ls|notebook)/.test(n)) return 'file'
  return 'other'
}

export type ParsedRecord = {
  kind: 'tool_use' | 'tool_result' | 'error' | 'compaction' | 'usage' | 'boundary' | 'message'
  t: number | null
  fileIndex: number
  line: number
  callId?: string | null
  toolName?: string | null
  isError?: boolean
  errorClass?: string | null
  compaction?: SnapshotCompactionDetail
  model?: string
  nativeKey?: string
  /** Stable native record identity when the provider emits one (used to ignore duplicate imports). */
  recordKey?: string | null
  usageNativeKey?: string | null
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  /** Subagent identity carried by sidechain/nested records; never raw content. */
  agentId?: string | null
  parentAgentId?: string | null
  /** Safe delegate target hint (e.g. Claude Task subagent_type); never raw prompt text. */
  delegateType?: string | null
  message?: {
    messageId: string
    replyTo: string | null
    role: 'user' | 'assistant'
    explicitFrom: string | null
    explicitTo: string | null
    retryOf: string | null
  }
}

function textContents(raw: unknown): string[] {
  if (typeof raw === 'string') return raw.trim() ? [raw] : []
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const value of raw) {
    const item = asRecord(value)
    if (!item) continue
    if (item.type !== 'text' && item.type !== 'input_text' && item.type !== 'output_text') continue
    if (typeof item.text === 'string' && item.text.trim()) out.push(item.text)
  }
  return out
}

function optionalId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? safeCallId(value) : null
}

type PendingCall = {
  record: ParsedRecord
  usageTurnId: string | null
  turnId: string | null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function asNumber(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}

function firstNumber(...values: unknown[]): number | null {
  for (const v of values) {
    const n = asNumber(v)
    if (n !== null) return n
  }
  return null
}

function extractErrorCode(obj: Record<string, unknown>): string | null {
  const err = asRecord(obj.error)
  const code =
    obj.code ??
    obj.error_code ??
    obj.errorCode ??
    obj.errorClass ??
    obj.error_class ??
    err?.code ??
    err?.type ??
    (typeof obj.subtype === 'string' ? obj.subtype : null) ??
    (typeof obj.type === 'string' ? obj.type : null)
  return typeof code === 'string' && code ? code : null
}

function parseCompactionRecord(r: Record<string, unknown>, p: Record<string, unknown>): SnapshotCompactionDetail {
  const meta = asRecord(r.compactMetadata) ?? asRecord(r.compact_metadata) ?? asRecord(p.compactMetadata)
  const preTokens = firstNumber(
    meta?.preTokens,
    meta?.pre_tokens,
    meta?.pre_token_count,
    meta?.tokensBefore,
    meta?.tokens_before,
    p.pre_tokens,
    p.preTokens,
    p.token_count_before,
    p.pre_compaction_tokens,
    p.tokensBefore,
    p.tokens_before,
    r.pre_tokens,
    r.preTokens,
    r.tokensBefore,
    r.tokens_before,
    r.token_count_before
  )
  const postTokens = firstNumber(
    meta?.postTokens,
    meta?.post_tokens,
    meta?.post_token_count,
    meta?.tokensAfter,
    meta?.tokens_after,
    p.post_tokens,
    p.postTokens,
    p.token_count_after,
    p.post_compaction_tokens,
    p.tokensAfter,
    p.tokens_after,
    r.post_tokens,
    r.postTokens,
    r.tokensAfter,
    r.tokens_after,
    r.token_count_after
  )
  const triggerRaw = meta?.trigger ?? p.trigger ?? r.trigger ?? null
  const trigger = typeof triggerRaw === 'string' ? sanitizeEvidenceText(triggerRaw, 40) || null : null
  return { trigger, preTokens, postTokens }
}

function isCompactionClaude(r: Record<string, unknown>, msg: Record<string, unknown> | null): boolean {
  if (r.type === 'system') {
    const subtype = typeof r.subtype === 'string' ? r.subtype : ''
    if (subtype === 'compact_boundary' || subtype.includes('compact') || Boolean(r.compactMetadata || r.compact_metadata)) return true
  }
  if (r.type === 'summary' || r.type === 'context_compacted') return true
  if (r.isCompactSummary === true || r.is_compacted === true) return true
  if (msg?.isCompactSummary === true) return true
  return false
}

function parseClaudeContentResult(item: Record<string, unknown>): string | null {
  const err = asRecord(item.error)
  if (err) {
    const code = err.type ?? err.code
    if (typeof code === 'string' && code) return code
  }
  return null
}

function extractAgentInfo(
  r: Record<string, unknown>,
  msg: Record<string, unknown> | null
): { agentId: string | null; parentAgentId: string | null } {
  const pick = (...vals: unknown[]): string | null => {
    for (const v of vals) {
      if (typeof v === 'string' && v.trim()) return sanitizeEvidenceText(v, 80) || null
    }
    return null
  }
  const rawAgent = pick(r.agentId, r.agent_id, msg?.agentId, msg?.agent_id, r.subagentId, r.subagent_id)
  const rawParent = pick(r.parentAgentId, r.parent_agent_id, msg?.parentAgentId, msg?.parent_agent_id)
  return {
    agentId: rawAgent,
    parentAgentId: rawParent && rawParent !== rawAgent ? rawParent : null
  }
}

function parseClaudeLine(
  r: Record<string, unknown>,
  fileIndex: number,
  lineIdx: number
): ParsedRecord[] {
  const out: ParsedRecord[] = []
  const line = lineIdx + 1
  const t = parseTsSec(r.timestamp ?? r.ts)
  const msg = asRecord(r.message)
  const agent = extractAgentInfo(r, msg)
  const { agentId, parentAgentId } = agent
  const messageCommon = {
    agentId,
    parentAgentId,
    message: {
      replyTo: optionalId(r.parentUuid ?? r.replyTo ?? r.reply_to),
      explicitFrom: optionalId(r.from ?? r.sender),
      explicitTo: optionalId(r.to ?? r.recipient),
      retryOf: optionalId(r.retryOf ?? r.retry_of)
    }
  }

  if (isCompactionClaude(r, msg)) {
    out.push({ kind: 'compaction', t, fileIndex, line, compaction: parseCompactionRecord(r, {}), ...agent })
    return out
  }

  if (r.type === 'error') {
    out.push({ kind: 'error', t, fileIndex, line, errorClass: extractErrorCode(r) ?? 'provider_error', ...agent })
    return out
  }
  if (r.type === 'result' && r.is_error === true) {
    out.push({ kind: 'error', t, fileIndex, line, errorClass: extractErrorCode({ error: r.error, code: r.subtype }) ?? 'result_error', ...agent })
    return out
  }

  if (r.type === 'assistant' && msg) {
    const model = typeof msg.model === 'string' ? msg.model : ''
    const usage = asRecord(msg.usage)
    const mid = typeof msg.id === 'string' ? msg.id : ''
    const reqId = typeof r.requestId === 'string' ? r.requestId : ''
    const key = mid && reqId ? `${mid}:${reqId}` : mid || `line:${lineIdx}`
    const nativeKey = `claude:${key}`
    const usageValid = Boolean(usage && model && model !== '<synthetic>')
    if (usageValid) {
      out.push({
        kind: 'usage',
        t,
        fileIndex,
        line,
        model,
        nativeKey,
        input: firstNumber(usage?.input_tokens) ?? 0,
        output: firstNumber(usage?.output_tokens) ?? 0,
        cacheRead: firstNumber(usage?.cache_read_input_tokens) ?? 0,
        cacheWrite: firstNumber(usage?.cache_creation_input_tokens) ?? 0,
        ...agent
      })
    }
    if (textContents(msg.content).length > 0) {
      out.push({
        kind: 'message',
        t,
        fileIndex,
        line,
        ...messageCommon,
        message: {
          ...messageCommon.message,
          messageId: optionalId(r.uuid) ?? optionalId(msg.id) ?? `claude-assistant:${fileIndex}:${lineIdx}`,
          role: 'assistant'
        }
      })
    }
    const content = Array.isArray(msg.content) ? msg.content : []
    for (const rawItem of content) {
      const item = asRecord(rawItem)
      if (!item || item.type !== 'tool_use') continue
      const callId = safeCallId(item.id)
      if (!callId) continue
      const name = typeof item.name === 'string' ? sanitizeEvidenceText(item.name, 80) : null
      const input = asRecord(item.input)
      const delegateHint =
        name && /^(task|agent|subagent|delegate)$/i.test(name)
          ? optionalId(input?.subagent_type ?? input?.agentType ?? input?.agent_type ?? input?.agent)
          : null
      out.push({
        kind: 'tool_use',
        t,
        fileIndex,
        line,
        callId,
        toolName: name,
        delegateType: delegateHint ? sanitizeEvidenceText(delegateHint, 80) : null,
        usageNativeKey: usageValid ? nativeKey : null,
        ...agent
      })
    }
    return out
  }

  if (r.type === 'user' && msg) {
    const content = Array.isArray(msg.content) ? msg.content : []
    let sawToolResult = false
    for (const rawItem of content) {
      const item = asRecord(rawItem)
      if (!item || item.type !== 'tool_result') continue
      sawToolResult = true
      const callId = safeCallId(item.tool_use_id)
      if (!callId) continue
      const isError = item.is_error === true
      out.push({
        kind: 'tool_result',
        t,
        fileIndex,
        line,
        callId,
        isError,
        errorClass: isError ? safeErrorClass(parseClaudeContentResult(item), 'tool_error') : null,
        ...agent
      })
    }
    const hasText = textContents(msg.content).length > 0 || (typeof msg.content === 'string' && msg.content.trim().length > 0)
    if (hasText) {
      out.push({
        kind: 'message',
        t,
        fileIndex,
        line,
        ...messageCommon,
        message: {
          ...messageCommon.message,
          messageId: optionalId(r.uuid) ?? optionalId(msg.id) ?? `claude-user:${fileIndex}:${lineIdx}`,
          role: 'user'
        }
      })
    } else if (!sawToolResult) {
      out.push({ kind: 'boundary', t, fileIndex, line, ...agent })
    }
    return out
  }

  if (r.type === 'user' || r.type === 'human') {
    out.push({ kind: 'boundary', t, fileIndex, line, ...agent })
  }
  return out
}

function parseCodexLine(
  r: Record<string, unknown>,
  p: Record<string, unknown>,
  state: { model: string },
  fileIndex: number,
  lineIdx: number
): ParsedRecord[] {
  const out: ParsedRecord[] = []
  const line = lineIdx + 1
  const t = parseTsSec(r.timestamp ?? r.ts ?? p.timestamp)
  const agent = extractAgentInfo(r, p)
  const { agentId, parentAgentId } = agent
  const messageCommon = {
    agentId,
    parentAgentId,
    message: {
      replyTo: optionalId(p.reply_to ?? p.replyTo ?? p.parent_id ?? r.parentUuid ?? r.replyTo),
      explicitFrom: optionalId(p.from ?? p.sender),
      explicitTo: optionalId(p.to ?? p.recipient),
      retryOf: optionalId(p.retry_of ?? p.retryOf ?? r.retryOf)
    }
  }

  if (r.type === 'turn_context') {
    if (typeof p.model === 'string' && p.model) state.model = p.model
    out.push({ kind: 'boundary', t, fileIndex, line, ...agent })
    return out
  }

  if (r.type === 'compacted' || r.type === 'context_compacted') {
    out.push({ kind: 'compaction', t, fileIndex, line, compaction: parseCompactionRecord(r, p), ...agent })
    return out
  }
  if (r.type === 'error') {
    out.push({ kind: 'error', t, fileIndex, line, errorClass: extractErrorCode(p) ?? extractErrorCode(r) ?? 'provider_error', ...agent })
    return out
  }
  if (r.type === 'user_message') {
    const text = typeof r.message === 'string' ? r.message : typeof p.message === 'string' ? p.message : ''
    if (text.trim()) {
      out.push({
        kind: 'message',
        t,
        fileIndex,
        line,
        ...messageCommon,
        message: {
          ...messageCommon.message,
          messageId: optionalId(r.uuid) ?? optionalId(p.id) ?? `codex-user:${fileIndex}:${lineIdx}`,
          role: 'user'
        }
      })
    } else {
      out.push({ kind: 'boundary', t, fileIndex, line, ...agent })
    }
    return out
  }

  const ptype = typeof p.type === 'string' ? p.type : ''
  if (r.type === 'event_msg') {
    if (ptype === 'token_count') {
      const info = asRecord(p.info)
      const last = asRecord(info?.last_token_usage)
      if (last) {
        const cached = firstNumber(last.cached_input_tokens) ?? 0
        const rawIn = firstNumber(last.input_tokens) ?? 0
        out.push({
          kind: 'usage',
          t,
          fileIndex,
          line,
          model: state.model,
          nativeKey: `codex:${lineIdx}`,
          input: Math.max(0, rawIn - cached),
          output: firstNumber(last.output_tokens) ?? 0,
          cacheRead: cached,
          cacheWrite: firstNumber(last.cache_write_input_tokens, last.cache_creation_input_tokens) ?? 0,
          ...agent
        })
      }
      return out
    }
    if (ptype === 'error' || ptype === 'stream_error' || ptype === 'turn_failed') {
      out.push({ kind: 'error', t, fileIndex, line, errorClass: extractErrorCode(p) ?? ptype, ...agent })
      return out
    }
    if (ptype === 'context_compacted' || ptype === 'compacted') {
      out.push({ kind: 'compaction', t, fileIndex, line, compaction: parseCompactionRecord(r, p), ...agent })
      return out
    }
    if (ptype === 'task_started') {
      out.push({ kind: 'boundary', t, fileIndex, line, ...agent })
      return out
    }
    if (ptype === 'user_message' || ptype === 'agent_message') {
      const text = typeof p.message === 'string' ? p.message : ''
      if (!text.trim()) {
        out.push({ kind: 'boundary', t, fileIndex, line, ...agent })
        return out
      }
      out.push({
        kind: 'message',
        t,
        fileIndex,
        line,
        ...messageCommon,
        message: {
          ...messageCommon.message,
          messageId: optionalId(p.id ?? r.uuid) ?? `codex-${ptype}:${fileIndex}:${lineIdx}`,
          role: ptype === 'user_message' ? 'user' : 'assistant'
        }
      })
      return out
    }
    if (ptype === 'exec_command_begin' || ptype === 'patch_apply_begin' || ptype === 'mcp_tool_call_begin') {
      const callId = safeCallId(p.call_id ?? p.callId ?? p.id)
      if (callId) {
        const toolName = ptype === 'exec_command_begin' ? 'exec_command' : ptype === 'patch_apply_begin' ? 'apply_patch' : 'mcp_tool'
        out.push({ kind: 'tool_use', t, fileIndex, line, callId, toolName, usageNativeKey: null, ...agent })
      }
      return out
    }
    if (ptype === 'exec_command_end' || ptype === 'patch_apply_end' || ptype === 'mcp_tool_call_end') {
      const callId = safeCallId(p.call_id ?? p.callId ?? p.id)
      if (callId) {
        const exitCode = asNumber(p.exit_code)
        const isError =
          p.is_error === true ||
          p.success === false ||
          p.status === 'failed' ||
          (exitCode !== null && exitCode !== 0)
        out.push({
          kind: 'tool_result',
          t,
          fileIndex,
          line,
          callId,
          isError,
          errorClass: isError ? safeErrorClass(p.error_code ?? p.code, 'tool_error') : null,
          ...agent
        })
      }
      return out
    }
    return out
  }

  if (r.type === 'response_item') {
    if (ptype === 'function_call' || ptype === 'custom_tool_call' || ptype === 'local_shell_call' || ptype === 'web_search_call') {
      const callId = safeCallId(p.call_id ?? p.callId ?? p.id)
      if (callId) {
        const name =
          typeof p.name === 'string'
            ? p.name
            : ptype === 'local_shell_call'
              ? 'local_shell'
              : ptype === 'web_search_call'
                ? 'web_search'
                : ptype
        const delegateHint =
          /^(spawn_agent|delegate|task|agent)$/i.test(name)
            ? optionalId(asRecord(p.arguments)?.agent_id ?? asRecord(p.arguments)?.agentId)
            : null
        out.push({
          kind: 'tool_use',
          t,
          fileIndex,
          line,
          callId,
          toolName: sanitizeEvidenceText(name, 80),
          delegateType: delegateHint ? sanitizeEvidenceText(delegateHint, 80) : null,
          usageNativeKey: null,
          ...agent
        })
      }
      return out
    }
    if (
      ptype === 'function_call_output' ||
      ptype === 'custom_tool_call_output' ||
      ptype === 'local_shell_call_output' ||
      ptype === 'web_search_call_output'
    ) {
      const callId = safeCallId(p.call_id ?? p.callId ?? p.id)
      if (callId) {
        const exitCode = asNumber(p.exit_code)
        const isError =
          p.is_error === true ||
          p.success === false ||
          p.status === 'failed' ||
          (exitCode !== null && exitCode !== 0)
        out.push({
          kind: 'tool_result',
          t,
          fileIndex,
          line,
          callId,
          isError,
          errorClass: isError ? safeErrorClass(p.error_code ?? p.code, 'tool_error') : null,
          ...agent
        })
      }
      return out
    }
    if (ptype === 'message') {
      const role = p.role === 'assistant' ? 'assistant' : p.role === 'user' ? 'user' : null
      if (role && textContents(p.content).length > 0) {
        out.push({
          kind: 'message',
          t,
          fileIndex,
          line,
          ...messageCommon,
          message: {
            ...messageCommon.message,
            messageId: optionalId(r.uuid ?? p.id) ?? `codex-message:${fileIndex}:${lineIdx}`,
            role
          }
        })
      } else if (role === 'user') {
        out.push({ kind: 'boundary', t, fileIndex, line, ...agent })
      }
    }
    return out
  }

  if (r.type === 'response_item' || r.type === 'item') {
    // Unknown response item types stay out of the index instead of guessing semantics.
    return out
  }
  return out
}

function isDelegateToolName(name: string | null | undefined): boolean {
  if (!name) return false
  return (
    /^(task|agent|subagent|delegate|spawn|spawn_agent|dispatch_agent|delegate_task)$/i.test(name) ||
    /^delegate[_-]/i.test(name)
  )
}

function recordEventId(r: Record<string, unknown>, msg: Record<string, unknown> | null): string | null {
  return optionalId(
    r.uuid ??
      r.event_id ??
      r.eventId ??
      r.record_id ??
      r.recordId ??
      r.id ??
      msg?.id
  )
}

function toolCallError(
  r: Record<string, unknown>,
  nested: Record<string, unknown>,
  rawStatus: unknown
): { isError: boolean; errorClass: string | null } {
  const status = typeof rawStatus === 'string' ? rawStatus.toLowerCase() : ''
  const exitCode = firstNumber(r.exit_code, r.exitCode, nested.exit_code, nested.exitCode)
  const isError =
    r.is_error === true ||
    r.isError === true ||
    nested.is_error === true ||
    nested.isError === true ||
    status === 'error' ||
    status === 'failed' ||
    status === 'failure' ||
    r.success === false ||
    nested.success === false ||
    Boolean(r.error_code ?? r.errorCode ?? r.errorClass ?? r.error_class) ||
    (exitCode !== null && exitCode !== 0)
  if (!isError) return { isError: false, errorClass: null }
  const raw =
    extractErrorCode(r) ??
    extractErrorCode(nested) ??
    (status && status !== 'error' && status !== 'failed' && status !== 'failure' ? status : null)
  return { isError: true, errorClass: safeErrorClass(raw, 'tool_error') }
}

/**
 * Antigravity transcript lines (step_index based usage plus optional tool/compaction/delegation/error
 * records). Boundaries are only kept when the record has a timestamp; untimed records stay unknown.
 */
function parseAntigravityLine(
  r: Record<string, unknown>,
  state: { model: string },
  fileIndex: number,
  lineIdx: number
): ParsedRecord[] {
  const out: ParsedRecord[] = []
  const line = lineIdx + 1
  const t = parseTsSec(r.created_at ?? r.timestamp ?? r.ts ?? r.time)
  const msg = asRecord(r.message)
  const agent = extractAgentInfo(r, msg)
  if (typeof r.model === 'string' && r.model.trim()) state.model = r.model.trim()
  const rawType = typeof r.type === 'string' ? r.type : ''
  const type = rawType.toLowerCase()
  const recordKey = recordEventId(r, msg)

  const hasTokensNumber =
    typeof r.input_tokens === 'number' ||
    typeof r.output_tokens === 'number' ||
    typeof r.cache_read_tokens === 'number'
  const usageKey = r.step_index !== undefined && r.step_index !== null ? String(r.step_index) : `l${lineIdx}`
  const nativeKey = `agy:${usageKey}`
  let usageNativeKey: string | null = null
  if (hasTokensNumber) {
    usageNativeKey = nativeKey
    out.push({
      kind: 'usage',
      t,
      fileIndex,
      line,
      model: state.model,
      nativeKey,
      recordKey,
      input: firstNumber(r.input_tokens) ?? 0,
      output: (firstNumber(r.output_tokens) ?? 0) + (firstNumber(r.thinking_tokens) ?? 0),
      cacheRead: firstNumber(r.cache_read_tokens) ?? 0,
      cacheWrite: firstNumber(r.cache_creation_tokens, r.cache_write_tokens) ?? 0,
      ...agent
    })
  }

  if (type === 'meta' || type === 'session') return out

  const isCompaction =
    type === 'compaction' ||
    type === 'context_compaction' ||
    type === 'context_compacted' ||
    type === 'compact' ||
    type === 'compact_boundary' ||
    Boolean(r.compactMetadata || r.compact_metadata || r.compaction)
  if (isCompaction) {
    out.push({
      kind: 'compaction',
      t,
      fileIndex,
      line,
      recordKey,
      compaction: parseCompactionRecord(r, {}),
      ...agent
    })
    return out
  }

  const toolCall =
    asRecord(r.tool_call) ??
    asRecord(r.toolCall) ??
    asRecord(r.tool_use) ??
    asRecord(r.function_call) ??
    null
  const isToolResult =
    type === 'tool_result' ||
    type === 'toolresult' ||
    type === 'function_result' ||
    type === 'tool_response' ||
    type === 'delegate_result' ||
    type === 'subagent_end' ||
    Boolean(r.tool_result)
  if (isToolResult) {
    const nested = asRecord(r.tool_result) ?? r
    const callId = safeCallId(
      r.tool_call_id ??
        r.tool_callId ??
        r.toolCallId ??
        r.tool_use_id ??
        r.call_id ??
        r.callId ??
        nested.tool_call_id ??
        nested.call_id ??
        nested.tool_use_id
    )
    if (callId) {
      const outcome = toolCallError(r, nested, r.status ?? r.outcome ?? r.state)
      out.push({
        kind: 'tool_result',
        t,
        fileIndex,
        line,
        callId,
        recordKey,
        isError: outcome.isError,
        errorClass: outcome.errorClass,
        ...agent
      })
    }
    return out
  }

  if (type === 'error' || type === 'exception' || (r.error && !toolCall && type !== 'tool_call')) {
    out.push({
      kind: 'error',
      t,
      fileIndex,
      line,
      recordKey,
      errorClass: extractErrorCode(r) ?? 'provider_error',
      ...agent
    })
    return out
  }

  if (
    type === 'user_message' ||
    type === 'assistant_message' ||
    type === 'message' ||
    type === 'user' ||
    type === 'assistant'
  ) {
    const roleRaw = typeof r.role === 'string' ? r.role.toLowerCase() : type.startsWith('assistant') ? 'assistant' : 'user'
    const role: 'user' | 'assistant' = roleRaw === 'assistant' ? 'assistant' : 'user'
    const text =
      typeof r.text === 'string'
        ? r.text
        : typeof r.content === 'string'
          ? r.content
          : (msg && typeof msg.content === 'string' ? msg.content : '') || textContents(r.content ?? msg?.content).join('')
    if (text.trim()) {
      out.push({
        kind: 'message',
        t,
        fileIndex,
        line,
        recordKey,
        agentId: agent.agentId,
        parentAgentId: agent.parentAgentId,
        message: {
          messageId:
            recordKey ?? optionalId(r.message_id ?? r.messageId) ?? `agy-${role}:${fileIndex}:${lineIdx}`,
          replyTo: optionalId(r.parentUuid ?? r.replyTo ?? r.reply_to ?? r.reply_to_id),
          role,
          explicitFrom: optionalId(r.from ?? r.sender),
          explicitTo: optionalId(r.to ?? r.recipient),
          retryOf: optionalId(r.retry_of ?? r.retryOf)
        }
      })
    } else {
      out.push({ kind: 'boundary', t, fileIndex, line, ...agent })
    }
    return out
  }

  const isToolUse =
    type === 'tool_call' ||
    type === 'toolcall' ||
    type === 'tool_use' ||
    type === 'function_call' ||
    type === 'delegate' ||
    type === 'subagent_start' ||
    type === 'spawn_agent' ||
    Boolean(toolCall) ||
    (Boolean(r.tool_name || r.toolName) && Boolean(r.tool_call_id || r.call_id || r.id))
  if (isToolUse) {
    const callId = safeCallId(
      r.tool_call_id ??
        r.tool_callId ??
        r.toolCallId ??
        r.call_id ??
        r.callId ??
        r.tool_use_id ??
        toolCall?.tool_call_id ??
        toolCall?.id ??
        toolCall?.call_id ??
        r.id
    )
    if (callId) {
      const rawName =
        r.tool_name ??
        r.toolName ??
        toolCall?.tool_name ??
        toolCall?.toolName ??
        toolCall?.name ??
        r.name ??
        (type === 'delegate' || type === 'subagent_start' || type === 'spawn_agent' ? 'spawn_agent' : null)
      const toolName = typeof rawName === 'string' ? sanitizeEvidenceText(rawName, 80) || null : null
      const delegateRaw =
        r.delegate_type ??
        r.delegateType ??
        r.subagent_type ??
        r.subagentType ??
        r.agent_type ??
        toolCall?.delegate_type ??
        toolCall?.subagent_type ??
        toolCall?.agent_type
      const delegateType =
        isDelegateToolName(toolName) || type === 'delegate' || type === 'subagent_start'
          ? optionalId(delegateRaw)
          : null
      out.push({
        kind: 'tool_use',
        t,
        fileIndex,
        line,
        callId,
        toolName,
        delegateType,
        recordKey,
        usageNativeKey,
        ...agent
      })
    }
  }
  return out
}

/**
 * OMP session lines (message.usage + model_change + optional toolCall/toolResult, compaction,
 * error and sub-agent records). No reliable request boundary exists, so usage stays a point event.
 */
function parseOmpLine(
  r: Record<string, unknown>,
  state: { model: string },
  fileIndex: number,
  lineIdx: number
): ParsedRecord[] {
  const out: ParsedRecord[] = []
  const line = lineIdx + 1
  const rawType = typeof r.type === 'string' ? r.type : ''
  const type = rawType.toLowerCase()
  const msg = asRecord(r.message) ?? r
  const t = parseTsSec(r.timestamp ?? r.ts ?? r.time ?? msg.timestamp)
  const agent = extractAgentInfo(r, msg)
  const recordKey = recordEventId(r, msg)

  if (type === 'model_change' || type === 'modelchange') {
    if (typeof r.model === 'string' && r.model) state.model = r.model
    out.push({ kind: 'boundary', t, fileIndex, line, ...agent })
    return out
  }
  if (type === 'session' || type === 'meta' || type === 'header') return out

  const isCompaction =
    type === 'compaction' ||
    type === 'context_compaction' ||
    type === 'context_compacted' ||
    type === 'compact' ||
    type === 'compact_boundary' ||
    Boolean(r.compaction || r.compactMetadata || r.compact_metadata)
  if (isCompaction && !msg.usage && !msg.content) {
    out.push({
      kind: 'compaction',
      t,
      fileIndex,
      line,
      recordKey,
      compaction: parseCompactionRecord(r, msg),
      ...agent
    })
    return out
  }

  if (type === 'error' || type === 'exception') {
    out.push({
      kind: 'error',
      t,
      fileIndex,
      line,
      recordKey,
      errorClass: extractErrorCode(r) ?? extractErrorCode(msg) ?? 'provider_error',
      ...agent
    })
    return out
  }

  const topToolCall = asRecord(r.toolCall) ?? asRecord(r.tool_call) ?? asRecord(r.tool_use) ?? null
  const isTopToolUse =
    type === 'tool_call' ||
    type === 'toolcall' ||
    type === 'tool_use' ||
    type === 'tool_execution_start' ||
    type === 'toolexecutionstart' ||
    type === 'delegate' ||
    type === 'subagent_start'
  if (isTopToolUse || (!r.message && topToolCall)) {
    const callId = safeCallId(
      r.toolCallId ??
        r.tool_call_id ??
        r.call_id ??
        r.callId ??
        topToolCall?.toolCallId ??
        topToolCall?.tool_call_id ??
        topToolCall?.id ??
        r.id
    )
    if (callId) {
      const rawName =
        r.toolName ??
        r.tool_name ??
        topToolCall?.toolName ??
        topToolCall?.name ??
        r.name ??
        (type === 'delegate' || type === 'subagent_start' ? 'task' : null)
      const toolName = typeof rawName === 'string' ? sanitizeEvidenceText(rawName, 80) || null : null
      const args = asRecord(r.args ?? r.arguments ?? r.input) ?? asRecord(topToolCall?.args ?? topToolCall?.arguments ?? topToolCall?.input)
      const delegateRaw =
        r.agent_id ??
        r.agentId ??
        r.subagent_type ??
        r.delegate_type ??
        args?.agent_id ??
        args?.agentId ??
        args?.subagent_type ??
        args?.agent_type
      const delegateType = isDelegateToolName(toolName) ? optionalId(delegateRaw) : null
      out.push({
        kind: 'tool_use',
        t,
        fileIndex,
        line,
        callId,
        toolName,
        delegateType,
        recordKey,
        usageNativeKey: null,
        ...agent
      })
    }
    return out
  }

  const isTopToolResult =
    type === 'tool_result' ||
    type === 'toolresult' ||
    type === 'tool_execution_end' ||
    type === 'toolexecutionend' ||
    type === 'delegate_result' ||
    type === 'subagent_end'
  if (isTopToolResult) {
    const nested = asRecord(r.tool_result) ?? asRecord(r.result) ?? r
    const callId = safeCallId(
      r.toolCallId ??
        r.tool_call_id ??
        r.tool_use_id ??
        r.call_id ??
        r.callId ??
        nested.toolCallId ??
        nested.tool_call_id ??
        nested.tool_use_id
    )
    if (callId) {
      const outcome = toolCallError(r, nested, r.status ?? r.outcome ?? r.state)
      out.push({
        kind: 'tool_result',
        t,
        fileIndex,
        line,
        callId,
        recordKey,
        isError: outcome.isError,
        errorClass: outcome.errorClass,
        ...agent
      })
    }
    return out
  }

  const roleRaw = typeof msg.role === 'string' ? msg.role.toLowerCase() : type === 'message' ? '' : ''
  const role =
    roleRaw === 'toolresult' || roleRaw === 'tool_result' || roleRaw === 'tool'
      ? 'tool'
      : roleRaw === 'assistant'
        ? 'assistant'
        : roleRaw === 'user'
          ? 'user'
          : ''

  const usage = asRecord(msg.usage)
  const mid = typeof msg.id === 'string' && msg.id ? msg.id : typeof r.id === 'string' && r.id ? r.id : ''
  const nativeKeyRaw = mid || `l${lineIdx}`
  const nativeKey = `omp:${nativeKeyRaw}`
  let usageNativeKey: string | null = null
  if (usage && (usage.input || usage.output || usage.cacheRead || usage.totalTokens)) {
    usageNativeKey = nativeKey
    out.push({
      kind: 'usage',
      t,
      fileIndex,
      line,
      model: typeof msg.model === 'string' && msg.model ? msg.model : state.model,
      nativeKey,
      recordKey,
      input: firstNumber(usage.input) ?? 0,
      output: firstNumber(usage.output) ?? 0,
      cacheRead: firstNumber(usage.cacheRead) ?? 0,
      cacheWrite: firstNumber(usage.cacheWrite) ?? 0,
      ...agent
    })
  }

  const contentRaw = Array.isArray(msg.content) ? msg.content : Array.isArray(r.content) ? r.content : []
  const plainText =
    typeof msg.content === 'string'
      ? msg.content
      : typeof r.content === 'string'
        ? r.content
        : textContents(contentRaw).join('')

  if ((role === 'user' || role === 'assistant') && plainText.trim()) {
    out.push({
      kind: 'message',
      t,
      fileIndex,
      line,
      recordKey,
      agentId: agent.agentId,
      parentAgentId: agent.parentAgentId,
      message: {
        messageId: optionalId(msg.id ?? r.uuid ?? r.id) ?? `omp-${role}:${fileIndex}:${lineIdx}`,
        replyTo: optionalId(msg.replyTo ?? msg.parentUuid ?? r.replyTo ?? r.parentUuid ?? r.parent_id),
        role,
        explicitFrom: optionalId(msg.from ?? r.from ?? r.sender),
        explicitTo: optionalId(msg.to ?? r.to ?? r.recipient),
        retryOf: optionalId(msg.retryOf ?? r.retryOf ?? r.retry_of)
      }
    })
  }

  let sawResult = false
  for (const rawItem of contentRaw) {
    const item = asRecord(rawItem)
    if (!item) continue
    const rawItemType = typeof item.type === 'string' ? item.type : ''
    const itemType = rawItemType.toLowerCase()
    if (itemType === 'toolcall' || itemType === 'tool_use' || itemType === 'tool_call' || itemType === 'function_call') {
      const callId = safeCallId(
        item.toolCallId ?? item.tool_call_id ?? item.tool_use_id ?? item.id ?? item.call_id ?? item.callId
      )
      if (!callId) continue
      const rawName =
        item.toolName ??
        item.tool_name ??
        item.name ??
        asRecord(item.function)?.name
      const toolName = typeof rawName === 'string' ? sanitizeEvidenceText(rawName, 80) || null : null
      const args = asRecord(item.args ?? item.arguments ?? item.input)
      const delegateRaw =
        item.agent_id ??
        item.agentId ??
        item.subagent_type ??
        item.delegate_type ??
        args?.agent_id ??
        args?.agentId ??
        args?.subagent_type ??
        args?.agent_type
      const delegateType = isDelegateToolName(toolName) ? optionalId(delegateRaw) : null
      out.push({
        kind: 'tool_use',
        t,
        fileIndex,
        line,
        callId,
        toolName,
        delegateType,
        recordKey,
        usageNativeKey,
        ...agent
      })
      continue
    }
    if (
      itemType === 'tool_result' ||
      itemType === 'toolresult' ||
      itemType === 'tool_result_item' ||
      (item.tool_use_id && itemType.includes('result')) ||
      (item.toolCallId && itemType.includes('result'))
    ) {
      const callId = safeCallId(
        item.tool_use_id ?? item.toolCallId ?? item.tool_call_id ?? item.call_id ?? item.callId ?? item.id
      )
      if (!callId) continue
      sawResult = true
      const nested = asRecord(item.tool_result) ?? item
      const outcome = toolCallError(
        { ...r, is_error: item.is_error === true || item.isError === true || msg.is_error === true || msg.isError === true ? true : r.is_error, error_code: item.error_code ?? item.errorCode ?? msg.errorCode },
        nested,
        item.status ?? msg.status ?? r.status
      )
      out.push({
        kind: 'tool_result',
        t,
        fileIndex,
        line,
        callId,
        recordKey,
        isError: outcome.isError,
        errorClass: outcome.errorClass,
        ...agent
      })
    }
  }

  if (role === 'tool' && !sawResult) {
    const callId = safeCallId(msg.toolCallId ?? msg.tool_call_id ?? msg.tool_use_id ?? r.toolCallId ?? r.tool_call_id ?? r.tool_use_id)
    if (callId) {
      const nested = asRecord(msg.tool_result) ?? msg
      const outcome = toolCallError(msg, nested, msg.status ?? r.status)
      out.push({
        kind: 'tool_result',
        t,
        fileIndex,
        line,
        callId,
        recordKey,
        isError: msg.isError === true || msg.is_error === true || outcome.isError,
        errorClass: outcome.errorClass ?? (msg.isError === true || msg.is_error === true ? safeErrorClass(extractErrorCode(msg), 'tool_error') : null),
        ...agent
      })
    }
  }
  return out
}

type SourceFileInput = {
  fileIndex: number
  fileVersion: string
  content: string
  agentId?: string | null
  parentAgentId?: string | null
}

/** Parse raw Claude/Codex/Antigravity/OMP log text into structural records (never persisted raw). */
export function parseSessionTraceRecords(
  provider: string,
  files: SourceFileInput[]
): ParsedRecord[] {
  const out: ParsedRecord[] = []
  const state = {
    model: provider === 'codex' ? 'codex' : provider === 'antigravity' ? 'antigravity' : provider === 'omp' ? 'omp' : provider
  }
  files.forEach((file, fileIndex) => {
    const lines = file.content.split('\n')
    lines.forEach((rawLine, lineIdx) => {
      const trimmed = rawLine.trim()
      if (!trimmed) return
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        return
      }
      const obj = asRecord(parsed)
      if (!obj) return
      const parsedRecords =
        provider === 'claude'
          ? parseClaudeLine(obj, fileIndex, lineIdx)
          : provider === 'codex'
            ? parseCodexLine(obj, asRecord(obj.payload) ?? {}, state, fileIndex, lineIdx)
            : provider === 'antigravity'
              ? parseAntigravityLine(obj, state, fileIndex, lineIdx)
              : provider === 'omp'
                ? parseOmpLine(obj, state, fileIndex, lineIdx)
                : []
      for (const rec of parsedRecords) {
        if (!rec.agentId && file.agentId) {
          rec.agentId = file.agentId
          rec.parentAgentId = file.parentAgentId ?? null
        }
      }
      out.push(...parsedRecords)
    })
  })
  return out
}

type SessionEntry = {
  sessionId: string
  provider: string
  dispatchId: string | null
  runId: string | null
  windowStart: number | null
  windowEnd: number | null
  exclusive: boolean
  scopeWindowStart: number | null
  scopeWindowEnd: number | null
  knownTokens: number
}

export type TraceBuildContext = {
  scope: SnapshotResolvedScope
  dispatches: LocalDispatchRecord[]
  tokenResult: TokenCollectionResult
  traceSources: Map<string, SessionTraceSource>
  windowStart: number | null
  windowEnd: number | null
  nowSec: number
}

export type TraceBuildResult = {
  events: SnapshotTraceEvent[]
  gaps: SnapshotTraceGap[]
  evidence: SnapshotEvidenceBindingRow[]
  sessions: SnapshotTraceSessionRecord[]
  usage: SnapshotTraceUsageRecord[]
  coverage: SnapshotProviderCoverage[]
}

/** Stable de-duplication key for non-tool records; repeated imports keep the same key. */
export function recordDedupeKey(provider: string, rec: ParsedRecord): string {
  if (rec.recordKey) return `${provider}|${rec.kind}|${rec.recordKey}`
  if (rec.kind === 'usage') {
    return `${provider}|usage|${rec.nativeKey ?? `${rec.t ?? ''}|${rec.input ?? 0}|${rec.output ?? 0}|${rec.cacheRead ?? 0}|${rec.cacheWrite ?? 0}`}`
  }
  if (rec.kind === 'compaction') {
    return `${provider}|compaction|${rec.t ?? ''}|${rec.compaction?.preTokens ?? ''}|${rec.compaction?.postTokens ?? ''}|${rec.compaction?.trigger ?? ''}`
  }
  if (rec.kind === 'error') {
    return `${provider}|error|${rec.t ?? ''}|${rec.errorClass ?? ''}|${rec.callId ?? ''}`
  }
  if (rec.kind === 'message') {
    return `${provider}|message|${rec.message?.role ?? ''}|${rec.message?.messageId ?? ''}`
  }
  if (rec.kind === 'tool_use' || rec.kind === 'tool_result') {
    return `${provider}|${rec.kind}|${rec.callId ?? ''}`
  }
  return `${provider}|${rec.kind}|${rec.t ?? ''}|${rec.fileIndex}|${rec.line}`
}

function capabilityLabel(cap: SnapshotProviderCapability): string {
  switch (cap) {
    case 'usage':
      return '用量'
    case 'tool':
      return '工具'
    case 'error':
      return '错误'
    case 'compaction':
      return '压缩'
    case 'delegation':
      return '委派'
    case 'message':
      return '消息'
    case 'model_activity':
      return '模型活动'
    case 'subagent':
      return '子 Agent'
  }
}

function scopeObjectKey(scope: SnapshotResolvedScope, dispatchId: string | null, runId: string | null): string {
  if (dispatchId) return `dispatch:${dispatchId}`
  if (runId) return `run:${runId}`
  if (scope.kind === 'requirement' && scope.specKey) return `requirement:${scope.specKey}`
  if (scope.kind === 'run' && scope.runId) return `run:${scope.runId}`
  if (scope.kind === 'task' && scope.runId && scope.taskId) return `task:${scope.runId}::${scope.taskId}`
  return `${scope.kind}:${scope.label}`
}

function dispatchWindow(d: LocalDispatchRecord, nowSec: number): { start: number | null; end: number | null } {
  if (d.startTs === null || !Number.isFinite(d.startTs)) return { start: null, end: null }
  if (d.endTs !== null && Number.isFinite(d.endTs)) return { start: d.startTs, end: d.endTs }
  if (!TERMINAL_STATUSES.has(d.status)) return { start: d.startTs, end: Math.max(d.startTs, nowSec) }
  return { start: d.startTs, end: null }
}

function buildSessionEntries(opts: TraceBuildContext): Map<string, SessionEntry[]> {
  const { scope, dispatches, tokenResult, windowStart, windowEnd } = opts
  const bySession = new Map<string, SessionEntry[]>()
  const push = (entry: SessionEntry): void => {
    const list = bySession.get(entry.sessionId) ?? []
    list.push(entry)
    bySession.set(entry.sessionId, list)
  }

  const sessionDispatchCount = new Map<string, number>()
  for (const metric of tokenResult.byDispatch.values()) {
    if (!metric.sessionId) continue
    sessionDispatchCount.set(metric.sessionId, (sessionDispatchCount.get(metric.sessionId) ?? 0) + 1)
  }

  for (const d of dispatches) {
    const metric = tokenResult.byDispatch.get(d.dispatchId)
    const sessionId = metric?.sessionId || d.assigneeSessionId
    if (!sessionId) continue
    const source = opts.traceSources.get(sessionId)
    const provider = metric?.provider || source?.provider || 'unknown'
    const win = dispatchWindow(d, opts.nowSec)
    const exclusive = metric?.provenance === 'exact_exclusive' && (sessionDispatchCount.get(sessionId) ?? 1) <= 1
    push({
      sessionId,
      provider,
      dispatchId: d.dispatchId,
      runId: d.runId,
      windowStart: exclusive ? null : win.start,
      windowEnd: exclusive ? null : win.end,
      exclusive,
      scopeWindowStart: windowStart,
      scopeWindowEnd: windowEnd,
      knownTokens: metric?.usage.total ?? 0
    })
  }

  const scopeRuns = new Set(scope.runIds)
  for (const w of tokenResult.coordinatorWindows ?? []) {
    if (!scopeRuns.has(w.runId) || !w.sessionId) continue
    const metric = tokenResult.byCoordinatorSessionRun.get(`${w.runId}:${w.sessionId}`)
    const source = opts.traceSources.get(w.sessionId)
    push({
      sessionId: w.sessionId,
      provider: metric?.provider || source?.provider || 'unknown',
      dispatchId: null,
      runId: w.runId,
      windowStart: w.startTs,
      windowEnd: w.endTs,
      exclusive: false,
      scopeWindowStart: windowStart,
      scopeWindowEnd: windowEnd,
      knownTokens: metric?.bucket.total ?? 0
    })
  }
  return bySession
}

function resolveTurnIdForUsage(
  sessionId: string,
  nativeKey: string | undefined,
  entries: SessionEntry[],
  tokenResult: TokenCollectionResult
): string | null {
  if (!nativeKey) return null
  for (const entry of entries) {
    if (entry.dispatchId) {
      const metric = tokenResult.byDispatch.get(entry.dispatchId)
      if (!metric || metric.sessionId !== sessionId) continue
      const ev = (metric.events ?? []).find((e) => e.key === nativeKey)
      if (ev) return hashId(`worker|${entry.dispatchId}|${sessionId}|${ev.key ?? nativeKey}`)
    } else if (entry.runId) {
      const metric = tokenResult.byCoordinatorSessionRun.get(`${entry.runId}:${sessionId}`)
      if (!metric) continue
      const ev = (metric.events ?? []).find((e) => e.key === nativeKey)
      if (ev) return hashId(`coord|${entry.runId}|${sessionId}|${ev.key ?? nativeKey}`)
    }
  }
  return null
}

function withinScopeWindow(entry: SessionEntry, anchor: number | null): boolean {
  if (anchor === null) return false
  if (entry.scopeWindowStart !== null && anchor < entry.scopeWindowStart) return false
  if (entry.scopeWindowEnd !== null && anchor >= entry.scopeWindowEnd) return false
  return true
}

function chooseEntry(
  entries: SessionEntry[],
  anchor: number | null
): { entry: SessionEntry | null; ambiguous: boolean } {
  const exclusive = entries.filter((e) => e.exclusive)
  if (exclusive.length === 1) {
    const entry = exclusive[0]
    if (anchor === null) return { entry, ambiguous: false }
    if (!withinScopeWindow(entry, anchor)) return { entry: null, ambiguous: false }
    if (entry.windowStart !== null && anchor !== null && anchor < entry.windowStart) return { entry: null, ambiguous: false }
    if (entry.windowEnd !== null && anchor !== null && anchor >= entry.windowEnd) return { entry: null, ambiguous: false }
    return { entry, ambiguous: false }
  }
  if (anchor === null) return { entry: null, ambiguous: false }
  const matches = entries.filter((e) => {
    if (e.windowStart === null || e.windowEnd === null) return false
    if (anchor < e.windowStart || anchor >= e.windowEnd) return false
    return withinScopeWindow(e, anchor)
  })
  if (matches.length === 1) return { entry: matches[0], ambiguous: false }
  if (matches.length > 1) return { entry: null, ambiguous: true }
  return { entry: null, ambiguous: false }
}

/** Build trace events, gaps and evidence bindings for all in-scope sessions. */
export function buildTraceIndex(opts: TraceBuildContext): TraceBuildResult {
  const events: SnapshotTraceEvent[] = []
  const gaps: SnapshotTraceGap[] = []
  const evidence: SnapshotEvidenceBindingRow[] = []
  const sessionRecords: SnapshotTraceSessionRecord[] = []
  const usageRecords: SnapshotTraceUsageRecord[] = []
  const coverageByProvider = new Map<string, ProviderCoverageStat>()
  const bySession = buildSessionEntries(opts)

  const statFor = (provider: string): ProviderCoverageStat => {
    let stat = coverageByProvider.get(provider)
    if (!stat) {
      const profile = providerTraceProfile(provider)
      stat = {
        provider,
        logVersion: `${profile?.baseVersion ?? 'unknown'}/unknown`,
        versionBasis: 'unknown',
        observedFields: [],
        sessions: 0,
        files: 0,
        unavailable: false,
        sourceReason: null,
        counts: {},
        eventCount: 0,
        usageEventCount: 0,
        knownTokens: 0
      }
      coverageByProvider.set(provider, stat)
    }
    return stat
  }
  const bumpCount = (stat: ProviderCoverageStat, capability: SnapshotProviderCapability, amount = 1): void => {
    stat.counts[capability] = (stat.counts[capability] ?? 0) + amount
  }
  const mergeDetection = (stat: ProviderCoverageStat, detection: ProviderLogDetection): void => {
    const fields = new Set([...stat.observedFields, ...detection.observedFields])
    stat.observedFields = [...fields].sort()
    if (
      detection.versionBasis === 'declared' ||
      stat.versionBasis === 'unknown' ||
      (stat.versionBasis === 'inferred' && detection.versionBasis === 'inferred')
    ) {
      stat.logVersion = detection.logVersion
      stat.versionBasis = detection.versionBasis
    }
  }

  const sortedSessions = [...bySession.keys()].sort()
  for (const sessionId of sortedSessions) {
    const entries = bySession.get(sessionId)!.slice().sort((a, b) => {
      const ta = a.windowStart ?? Number.NEGATIVE_INFINITY
      const tb = b.windowStart ?? Number.NEGATIVE_INFINITY
      if (ta !== tb) return ta - tb
      return String(a.dispatchId ?? a.runId ?? '').localeCompare(String(b.dispatchId ?? b.runId ?? ''))
    })
    const firstEntry = entries[0]
    const provider = firstEntry.provider
    const knownTokens = entries.reduce((sum, e) => sum + e.knownTokens, 0)
    const source = opts.traceSources.get(sessionId)
    const providerStat = statFor(provider)
    providerStat.sessions++
    providerStat.knownTokens += knownTokens

    if (!isSupportedTraceProvider(provider)) {
      if (knownTokens > 0) bumpCount(providerStat, 'usage')
      sessionRecords.push({
        sessionId,
        dispatchId: firstEntry.dispatchId,
        runId: firstEntry.runId,
        provider,
        sourceVersion: null,
        status: 'unsupported',
        reason: 'provider_trace_unsupported'
      })
      gaps.push({
        code: 'provider_trace_unsupported',
        message: `${provider} 暂不提供工具、压缩与委派明细，保留任务、状态与已知用量（${knownTokens}）`,
        provider,
        sessionId,
        dispatchId: firstEntry.dispatchId,
        knownTokens
      })
      continue
    }

    if (!source || !source.available || source.files.length === 0) {
      const reason = source?.reason ?? 'source_not_collected'
      if (knownTokens > 0) bumpCount(providerStat, 'usage')
      providerStat.unavailable = true
      providerStat.sourceReason = reason
      sessionRecords.push({
        sessionId,
        dispatchId: firstEntry.dispatchId,
        runId: firstEntry.runId,
        provider,
        sourceVersion: source?.version ?? null,
        status: 'unavailable',
        reason
      })
      gaps.push({
        code: 'trace_source_unreadable',
        message: `来源不可读（${reason}），保留已知数值与汇总，工具/压缩明细缺失`,
        provider,
        sessionId,
        dispatchId: firstEntry.dispatchId,
        knownTokens
      })
      continue
    }

    const detection = detectProviderLog(provider, source.files)
    mergeDetection(providerStat, detection)
    providerStat.files += source.files.length

    sessionRecords.push({
      sessionId,
      dispatchId: firstEntry.dispatchId,
      runId: firstEntry.runId,
      provider,
      sourceVersion: source.version,
      status: 'indexed',
      reason: null
    })

    const files: SourceFileInput[] = source.files.map((f, idx) => ({
      fileIndex: idx,
      fileVersion: f.version,
      content: f.content,
      agentId: f.agentId ?? null,
      parentAgentId: f.parentAgentId ?? null
    }))
    const rawRecords = parseSessionTraceRecords(provider, files)
    const ordered = rawRecords.slice().sort((a, b) => {
      const ta = a.t ?? Number.POSITIVE_INFINITY
      const tb = b.t ?? Number.POSITIVE_INFINITY
      if (ta !== tb) return ta - tb
      if (a.fileIndex !== b.fileIndex) return a.fileIndex - b.fileIndex
      return a.line - b.line
    })

    const pending = new Map<string, PendingCall>()
    const modelBoundaryByAgent = new Map<string, number | null>()
    const boundaryKey = (rawAgentId: string | null | undefined): string =>
      rawAgentId && rawAgentId !== sessionId ? rawAgentId : 'root'
    let pendingMissing = 0
    let orphanReturns = 0
    let ambiguous = 0
    let duplicateCalls = 0
    let duplicateRecords = 0
    let sessionSeq = 0
    const eventsStart = events.length
    const seenRecordKeys = new Set<string>()
    const completedCalls = new Set<string>()
    const seenOrphanReturns = new Set<string>()
    let sessionMessageCount = 0
    let sessionUsageCount = 0
    const sessionSubagentIds = new Set<string>()

    const emit = (
      event: Omit<SnapshotTraceEvent, 'eventId' | 'evidenceRef' | 'sessionId' | 'dispatchId' | 'sourceVersion'>,
      locator: {
        fileIndex: number
        fileVersion: string
        lineStart: number
        lineEnd: number
        objectKey: string
        dispatchId: string | null
        runId: string | null
      }
    ): void => {
      const anchor = event.at ?? event.start ?? event.end
      const chosen = chooseEntry(entries, anchor)
      if (chosen.ambiguous) {
        ambiguous++
        return
      }
      if (!chosen.entry) return
      const entry = chosen.entry
      const objectKey = locator.objectKey || scopeObjectKey(opts.scope, entry.dispatchId, entry.runId)
      const selection = {
        dispatchId: entry.dispatchId,
        turnId: event.turnId,
        windowStart: entry.scopeWindowStart,
        windowEnd: entry.scopeWindowEnd
      }
      const refSource = JSON.stringify({
        scope: objectKey,
        sessionId,
        dispatchId: entry.dispatchId,
        turnId: event.turnId,
        kind: event.kind,
        callId: event.callId,
        lineStart: locator.lineStart,
        lineEnd: locator.lineEnd,
        sourceVersion: source.version,
        seq: sessionSeq++
      })
      const eventId = `trace-${hashId(refSource)}`
      const evidenceRef = `ev-${hashId(`ev|${refSource}`)}`
      const withBinding: SnapshotTraceEvent = {
        ...event,
        eventId,
        evidenceRef,
        provider,
        sessionId,
        dispatchId: entry.dispatchId,
        sourceVersion: source.version
      }
      events.push(withBinding)
      evidence.push({
        ref: evidenceRef,
        eventId,
        kind: withBinding.kind,
        provider,
        sessionId,
        dispatchId: entry.dispatchId,
        turnId: withBinding.turnId,
        objectKey,
        scopeKind: opts.scope.kind,
        sourceVersion: source.version ?? '',
        fileIndex: locator.fileIndex,
        fileVersion: locator.fileVersion,
        lineStart: locator.lineStart,
        lineEnd: locator.lineEnd,
        selection,
        event: withBinding
      })
    }

    const baseEvent = (): Omit<SnapshotTraceEvent, 'eventId' | 'evidenceRef' | 'sessionId' | 'dispatchId' | 'sourceVersion'> => ({
      kind: 'tool',
      provider,
      turnId: null,
      callId: null,
      toolFamily: null,
      toolName: null,
      state: 'point',
      outcome: null,
      confidence: 'observed',
      basis: '',
      at: null,
      start: null,
      end: null,
      durationSec: null,
      usageTurnId: null,
      errorClass: null,
      compaction: null,
      missing: false,
      reason: null,
      agentId: null,
      parentAgentId: null
    })

    const emitToolResultError = (
      callId: string,
      t: number | null,
      errorClass: string | null,
      usageTurnId: string | null,
      loc: { fileIndex: number; fileVersion: string; line: number },
      rawAgentId: string | null = null,
      rawParentId: string | null = null
    ): void => {
      if (t === null) return
      emit(
        {
          ...baseEvent(),
          kind: 'error',
          callId,
          state: 'point',
          outcome: 'error',
          at: t,
          basis: 'tool_result_error',
          usageTurnId,
          turnId: usageTurnId,
          errorClass: safeErrorClass(errorClass, 'tool_error'),
          agentId: rawAgentId && rawAgentId !== sessionId ? rawAgentId : null,
          parentAgentId: rawParentId
        },
        { fileIndex: loc.fileIndex, fileVersion: loc.fileVersion, lineStart: loc.line, lineEnd: loc.line, objectKey: '', dispatchId: null, runId: null }
      )
    }

    const rawAgentForRec = (r: { agentId?: string | null; parentAgentId?: string | null }) => {
      const aid = r.agentId && r.agentId !== sessionId ? r.agentId : null
      return {
        agentId: aid,
        parentAgentId: aid ? (r.parentAgentId ?? null) : null
      }
    }

    for (const rec of ordered) {
      const fileVersion = files[rec.fileIndex]?.fileVersion ?? ''
      if (rec.kind === 'boundary' || rec.kind === 'message' || rec.kind === 'usage' || rec.kind === 'compaction' || rec.kind === 'error') {
        const dedupeKey = recordDedupeKey(provider, rec)
        if (seenRecordKeys.has(dedupeKey)) {
          duplicateRecords++
          continue
        }
        seenRecordKeys.add(dedupeKey)
      }
      if (rec.kind === 'boundary') {
        if (rec.t !== null) modelBoundaryByAgent.set(boundaryKey(rec.agentId), rec.t)
        continue
      }
      if (rec.kind === 'message') {
        sessionMessageCount++
        if (rec.agentId) sessionSubagentIds.add(rec.agentId)
        if (rec.message?.role === 'user' && rec.t !== null) {
          modelBoundaryByAgent.set(boundaryKey(rec.agentId), rec.t)
        }
        continue
      }
      if (rec.kind === 'usage') {
        sessionUsageCount++
        if (rec.agentId) sessionSubagentIds.add(rec.agentId)
        const turnId = resolveTurnIdForUsage(sessionId, rec.nativeKey, entries, opts.tokenResult)
        const aKey = boundaryKey(rec.agentId)
        const modelBoundary = modelBoundaryByAgent.get(aKey) ?? null
        const agentMeta = rawAgentForRec(rec)
        if (
          canEstimateModelActivity(provider) &&
          modelBoundary !== null &&
          rec.t !== null &&
          rec.t > modelBoundary &&
          rec.t - modelBoundary <= MAX_MODEL_ACTIVITY_GAP_SEC
        ) {
          emit(
            {
              ...baseEvent(),
              kind: 'model_activity',
              state: 'interval',
              confidence: 'estimated',
              basis: 'adjacent_records_estimate',
              start: modelBoundary,
              end: rec.t,
              durationSec: round3(rec.t - modelBoundary),
              turnId,
              usageTurnId: turnId,
              ...agentMeta
            },
            { fileIndex: rec.fileIndex, fileVersion, lineStart: rec.line, lineEnd: rec.line, objectKey: '', dispatchId: null, runId: null }
          )
        }
        if (rec.t !== null) {
          const chosen = chooseEntry(entries, rec.t)
          if (!chosen.ambiguous && chosen.entry) {
            const anchor = rec.t ?? modelBoundary
            const seqKey = rec.nativeKey ?? `line:${rec.line}`
            usageRecords.push({
              usageId: `usage-${hashId(`usage|${sessionId}|${chosen.entry.dispatchId ?? chosen.entry.runId ?? ''}|${anchor ?? ''}|${seqKey}`)}`,
              sessionId,
              dispatchId: chosen.entry.dispatchId,
              agentId: agentMeta.agentId,
              parentAgentId: agentMeta.parentAgentId,
              turnId,
              at: rec.t,
              model: rec.model ?? null,
              input: rec.input ?? 0,
              output: rec.output ?? 0,
              cacheRead: rec.cacheRead ?? 0,
              cacheWrite: rec.cacheWrite ?? 0
            })
          }
        }
        if (rec.t !== null) modelBoundaryByAgent.set(aKey, rec.t)
        continue
      }
      if (rec.kind === 'compaction') {
        const detail = rec.compaction ?? { trigger: null, preTokens: null, postTokens: null }
        const agentMeta = rawAgentForRec(rec)
        if (rec.agentId) sessionSubagentIds.add(rec.agentId)
        emit(
          {
            ...baseEvent(),
            kind: 'compaction',
            state: 'point',
            at: rec.t,
            basis: 'raw_compaction_record',
            compaction: detail,
            ...agentMeta
          },
          { fileIndex: rec.fileIndex, fileVersion, lineStart: rec.line, lineEnd: rec.line, objectKey: '', dispatchId: null, runId: null }
        )
        if (rec.t !== null) modelBoundaryByAgent.set(boundaryKey(rec.agentId), rec.t)
        continue
      }
      if (rec.kind === 'error') {
        const agentMeta = rawAgentForRec(rec)
        if (rec.agentId) sessionSubagentIds.add(rec.agentId)
        emit(
          {
            ...baseEvent(),
            kind: 'error',
            state: 'point',
            outcome: 'error',
            at: rec.t,
            basis: 'raw_error_record',
            errorClass: safeErrorClass(rec.errorClass, 'provider_error'),
            ...agentMeta
          },
          { fileIndex: rec.fileIndex, fileVersion, lineStart: rec.line, lineEnd: rec.line, objectKey: '', dispatchId: null, runId: null }
        )
        if (rec.t !== null) modelBoundaryByAgent.set(boundaryKey(rec.agentId), rec.t)
        continue
      }
      if (rec.kind === 'tool_use') {
        const callId = rec.callId ?? ''
        if (!callId) continue
        if (rec.agentId) sessionSubagentIds.add(rec.agentId)
        const usageTurnId = resolveTurnIdForUsage(sessionId, rec.usageNativeKey ?? undefined, entries, opts.tokenResult)
        if (pending.has(callId) || completedCalls.has(callId)) {
          duplicateCalls++
          continue
        }
        pending.set(callId, { record: rec, usageTurnId, turnId: usageTurnId })
        continue
      }
      if (rec.kind === 'tool_result') {
        const callId = rec.callId ?? ''
        if (!callId) continue
        if (rec.agentId) sessionSubagentIds.add(rec.agentId)
        if (completedCalls.has(callId)) {
          duplicateCalls++
          continue
        }
        const open = pending.get(callId)
        if (open) {
          pending.delete(callId)
          completedCalls.add(callId)
          const start = open.record.t
          const end = rec.t
          const boundsMissing = start === null || end === null
          const sameFile = open.record.fileIndex === rec.fileIndex
          const lineStart = sameFile ? Math.min(open.record.line, rec.line) : rec.line
          const lineEnd = sameFile ? Math.max(open.record.line, rec.line) : rec.line
          const outcome: 'ok' | 'error' = rec.isError ? 'error' : 'ok'
          const toolName = open.record.toolName ?? null
          const toolAgent = rawAgentForRec(open.record)
          emit(
            {
              ...baseEvent(),
              kind: 'tool',
              callId,
              toolName,
              toolFamily: classifyToolFamily(toolName),
              state: 'paired',
              outcome,
              basis: 'call_id_roundtrip',
              at: end,
              start,
              end,
              durationSec: start !== null && end !== null ? round3(end - start) : null,
              turnId: open.turnId,
              usageTurnId: open.usageTurnId,
              missing: boundsMissing,
              reason: boundsMissing ? 'missing_time_bounds' : null,
              ...toolAgent
            },
            { fileIndex: rec.fileIndex, fileVersion, lineStart, lineEnd, objectKey: '', dispatchId: null, runId: null }
          )
          if (rec.isError) emitToolResultError(callId, end, rec.errorClass ?? 'tool_error', open.usageTurnId, { fileIndex: rec.fileIndex, fileVersion, line: rec.line }, open.record.agentId ?? null, open.record.parentAgentId ?? null)
        } else {
          if (seenOrphanReturns.has(callId)) {
            duplicateCalls++
            continue
          }
          seenOrphanReturns.add(callId)
          orphanReturns++
          const orphanAgent = rawAgentForRec(rec)
          emitToolResultError(callId, rec.t, rec.errorClass ?? 'tool_error', null, { fileIndex: rec.fileIndex, fileVersion, line: rec.line }, rec.agentId ?? null, rec.parentAgentId ?? null)
          emit(
            {
              ...baseEvent(),
              kind: 'tool',
              callId,
              state: 'orphan_return',
              outcome: rec.isError ? 'error' : 'unknown',
              basis: 'return_without_call',
              at: rec.t,
              start: null,
              end: null,
              durationSec: null,
              missing: true,
              reason: 'missing_call_start',
              ...orphanAgent
            },
            { fileIndex: rec.fileIndex, fileVersion, lineStart: rec.line, lineEnd: rec.line, objectKey: '', dispatchId: null, runId: null }
          )
        }
        if (rec.t !== null) modelBoundaryByAgent.set(boundaryKey(rec.agentId), rec.t)
      }
    }

    const pendingEntries = [...pending.entries()].sort((a, b) => {
      const ta = a[1].record.t ?? Number.POSITIVE_INFINITY
      const tb = b[1].record.t ?? Number.POSITIVE_INFINITY
      return ta - tb || a[0].localeCompare(b[0])
    })
    for (const [callId, open] of pendingEntries) {
      pendingMissing++
      const toolName = open.record.toolName ?? null
      const fileVersion = files[open.record.fileIndex]?.fileVersion ?? ''
      const openAgent = rawAgentForRec(open.record)
      emit(
        {
          ...baseEvent(),
          kind: 'tool',
          callId,
          toolName,
          toolFamily: classifyToolFamily(toolName),
          state: 'missing_return',
          outcome: 'unknown',
          basis: 'call_without_return',
          at: null,
          start: open.record.t,
          end: null,
          durationSec: null,
          turnId: open.turnId,
          usageTurnId: open.usageTurnId,
          missing: true,
          reason: 'missing_return',
          ...openAgent
        },
        {
          fileIndex: open.record.fileIndex,
          fileVersion,
          lineStart: open.record.line,
          lineEnd: open.record.line,
          objectKey: '',
          dispatchId: null,
          runId: null
        }
      )
    }

    if (pendingMissing > 0) {
      gaps.push({
        code: 'tool_return_missing',
        message: `${pendingMissing} 个工具调用缺少返回，未显示事件点，区间时长未知`,
        provider,
        sessionId,
        dispatchId: firstEntry.dispatchId,
        count: pendingMissing
      })
    }
    if (orphanReturns > 0) {
      gaps.push({
        code: 'tool_call_missing',
        message: `${orphanReturns} 个工具返回缺少调用起点，仅保留返回事件点`,
        provider,
        sessionId,
        dispatchId: firstEntry.dispatchId,
        count: orphanReturns
      })
    }
    if (ambiguous > 0) {
      gaps.push({
        code: 'trace_attribution_ambiguous',
        message: `${ambiguous} 个事件同时命中多个派发窗口，归属待定未展示`,
        provider,
        sessionId,
        dispatchId: firstEntry.dispatchId,
        count: ambiguous
      })
    }
    if (duplicateCalls > 0) {
      gaps.push({
        code: 'duplicate_call_id',
        message: `${duplicateCalls} 个重复调用 ID 未覆盖已有未闭合调用`,
        provider,
        sessionId,
        dispatchId: firstEntry.dispatchId,
        count: duplicateCalls
      })
    }
    if (duplicateRecords > 0) {
      gaps.push({
        code: 'duplicate_records_ignored',
        message: `已忽略 ${duplicateRecords} 条重复导入记录，不重复记账`,
        provider,
        sessionId,
        dispatchId: firstEntry.dispatchId,
        count: duplicateRecords
      })
    }

    const sessionEvents = events.slice(eventsStart)
    const sessionCounts: Record<string, number> = { tool: 0, delegation: 0, error: 0, compaction: 0, model_activity: 0 }
    for (const ev of sessionEvents) {
      if (ev.agentId && ev.agentId !== sessionId) sessionSubagentIds.add(ev.agentId)
      if (ev.kind === 'tool') {
        if (ev.toolFamily === 'delegate') sessionCounts.delegation++
        else sessionCounts.tool++
      } else if (ev.kind === 'error') {
        sessionCounts.error++
      } else if (ev.kind === 'compaction') {
        sessionCounts.compaction++
      } else if (ev.kind === 'model_activity') {
        sessionCounts.model_activity++
      }
    }
    const usageCounted = sessionUsageCount > 0 ? sessionUsageCount : knownTokens > 0 ? 1 : 0
    bumpCount(providerStat, 'usage', usageCounted)
    if (sessionMessageCount > 0) bumpCount(providerStat, 'message', sessionMessageCount)
    for (const cap of ['tool', 'delegation', 'error', 'compaction', 'model_activity'] as const) {
      if (sessionCounts[cap] > 0) bumpCount(providerStat, cap, sessionCounts[cap])
    }
    if (sessionSubagentIds.size > 0) bumpCount(providerStat, 'subagent', sessionSubagentIds.size)
    providerStat.eventCount += sessionEvents.length
    providerStat.usageEventCount += sessionUsageCount

    if (provider === 'antigravity' || provider === 'omp') {
      const profile = providerTraceProfile(provider)
      const missingDeep = deepMissingCapabilities(provider).filter((cap) => (sessionCounts[cap] ?? 0) === 0)
      if (profile && missingDeep.length > 0) {
        const labels = missingDeep.map((cap) => capabilityLabel(cap)).join('、')
        gaps.push({
          code: 'provider_trace_partial',
          message: `${profile.provider}（${detection.logVersion}）缺少 ${labels} 明细，已保留派发、状态与已知用量（${knownTokens}）；空明细不代表没有活动`,
          provider,
          sessionId,
          dispatchId: firstEntry.dispatchId,
          count: missingDeep.length,
          knownTokens
        })
      }
    }
  }

  const kindRank: Record<SnapshotTraceKind, number> = { tool: 0, error: 1, compaction: 2, model_activity: 3 }
  events.sort((a, b) => {
    const ta = a.at ?? a.start ?? a.end ?? Number.POSITIVE_INFINITY
    const tb = b.at ?? b.start ?? b.end ?? Number.POSITIVE_INFINITY
    if (ta !== tb) return ta - tb
    const kr = kindRank[a.kind] - kindRank[b.kind]
    if (kr !== 0) return kr
    return a.eventId.localeCompare(b.eventId)
  })
  return {
    events,
    gaps,
    evidence,
    sessions: sessionRecords,
    usage: usageRecords,
    coverage: buildProviderCoverage([...coverageByProvider.values()])
  }
}

export function normalizeTraceKinds(raw: unknown): SnapshotTraceKind[] {
  const allowed: SnapshotTraceKind[] = ['tool', 'error', 'compaction', 'model_activity']
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : []
  const out: SnapshotTraceKind[] = []
  for (const item of list) {
    const k = String(item).trim() as SnapshotTraceKind
    if (allowed.includes(k) && !out.includes(k)) out.push(k)
  }
  return out
}

export function normalizeTraceFilters(input: {
  sessionId?: string | null
  dispatchId?: string | null
  kinds?: unknown
  turnId?: string | null
  aroundTs?: number | null
  radiusSec?: number | null
  windowStart?: number | null
  windowEnd?: number | null
}): SnapshotTraceFilters {
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  return {
    sessionId: typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : null,
    dispatchId: typeof input.dispatchId === 'string' && input.dispatchId.trim() ? input.dispatchId.trim() : null,
    kinds: normalizeTraceKinds(input.kinds),
    turnId: typeof input.turnId === 'string' && input.turnId.trim() ? input.turnId.trim() : null,
    aroundTs: num(input.aroundTs),
    radiusSec: num(input.radiusSec),
    windowStart: num(input.windowStart),
    windowEnd: num(input.windowEnd)
  }
}

/** Extract a clipped, redacted snippet from resolved source files. Never returns raw secrets/paths. */
export function extractEvidenceSnippet(opts: {
  files: SessionTraceSourceFile[]
  fileIndex: number
  fileVersion: string
  lineStart: number
  lineEnd: number
  maxChars: number
}): { ok: true; snippet: SnapshotEvidenceSnippet } | { ok: false; status: 'expired' | 'unavailable'; reason: string } {
  const file = opts.files[opts.fileIndex]
  if (!file) return { ok: false, status: 'unavailable', reason: 'source_file_missing' }
  if (opts.fileVersion && file.version !== opts.fileVersion) {
    return { ok: false, status: 'expired', reason: 'source_file_changed' }
  }
  const lines = file.content.split('\n')
  if (opts.lineStart < 1 || opts.lineEnd < opts.lineStart || opts.lineEnd > lines.length) {
    return { ok: false, status: 'expired', reason: 'source_line_out_of_range' }
  }
  const rawText = lines.slice(opts.lineStart - 1, opts.lineEnd).join('\n')
  const sanitizedFull = sanitizeEvidenceText(rawText, rawText.length + 1)
  const redacted = sanitizedFull !== rawText.replace(/\s+/g, ' ').trim()
  const truncated = sanitizedFull.length > opts.maxChars
  const text = truncated ? `${sanitizedFull.slice(0, opts.maxChars)}…` : sanitizedFull
  return {
    ok: true,
    snippet: {
      text,
      chars: text.length,
      maxChars: opts.maxChars,
      truncated,
      redacted,
      lineStart: opts.lineStart,
      lineEnd: opts.lineEnd
    }
  }
}

export function selectionMatchesBinding(opts: {
  binding: SnapshotEvidenceBindingRow
  selection: SnapshotEvidenceSelectionInput | null | undefined
  scope: SnapshotResolvedScope
  requestWindowStart?: number | null
  requestWindowEnd?: number | null
  requestDispatchId?: string | null
}): { ok: boolean; reason: string } {
  const { binding, selection, scope } = opts
  const ws = selection?.windowStart ?? opts.requestWindowStart ?? null
  const we = selection?.windowEnd ?? opts.requestWindowEnd ?? null
  if (!selection || (selection.dispatchId == null && selection.turnId == null && ws == null && we == null && opts.requestDispatchId == null)) {
    return { ok: false, reason: 'selection_required' }
  }
  const reqDispatch = selection.dispatchId ?? opts.requestDispatchId ?? null
  if (binding.dispatchId !== null) {
    if (reqDispatch !== binding.dispatchId) return { ok: false, reason: 'selection_dispatch_mismatch' }
    if (!scope.dispatchIds.includes(binding.dispatchId)) return { ok: false, reason: 'cross_scope_dispatch' }
  } else if (reqDispatch !== null) {
    return { ok: false, reason: 'selection_dispatch_mismatch' }
  }
  if (selection.turnId != null) {
    if (!binding.turnId || binding.turnId !== selection.turnId) return { ok: false, reason: 'selection_turn_mismatch' }
  }
  const eventTime = binding.event.at ?? binding.event.start ?? binding.event.end
  if (ws !== null && eventTime !== null && eventTime < ws) return { ok: false, reason: 'selection_window_mismatch' }
  if (we !== null && eventTime !== null && eventTime >= we) return { ok: false, reason: 'selection_window_mismatch' }
  if (ws !== null && scope.windowStart !== null && ws < scope.windowStart) return { ok: false, reason: 'cross_scope_window' }
  if (we !== null && scope.windowEnd !== null && we > scope.windowEnd) return { ok: false, reason: 'cross_scope_window' }
  return { ok: true, reason: 'matched' }
}

export function buildTraceAnchorWindow(opts: {
  filters: SnapshotTraceFilters
  turns: Array<{ turnId: string; dispatchId: string | null; at: number | null }>
  bindingSessions: Array<{ dispatchId: string | null; sessionId: string }>
}): { sessionId: string | null; start: number | null; end: number | null; gap: SnapshotTraceGap | null } {
  const { filters } = opts
  if (filters.turnId) {
    const turn = opts.turns.find((t) => t.turnId === filters.turnId)
    if (!turn) {
      return { sessionId: null, start: null, end: null, gap: { code: 'turn_not_found', message: '未在快照中找到该轮次，无法定位附近事件' } }
    }
    if (turn.at === null) {
      return { sessionId: null, start: null, end: null, gap: { code: 'turn_missing_time', message: '该轮次缺少时间戳，无法按附近窗口查询' } }
    }
    const radius = filters.radiusSec ?? 60
    const start = filters.windowStart ?? turn.at - radius
    const end = filters.windowEnd ?? turn.at + radius
    const sessionMatch = opts.bindingSessions.find((b) => turn.dispatchId && b.dispatchId === turn.dispatchId)
    return { sessionId: sessionMatch?.sessionId ?? null, start, end, gap: null }
  }
  if (filters.aroundTs !== null) {
    const radius = filters.radiusSec ?? 60
    return {
      sessionId: null,
      start: filters.windowStart ?? filters.aroundTs - radius,
      end: filters.windowEnd ?? filters.aroundTs + radius,
      gap: null
    }
  }
  return { sessionId: null, start: filters.windowStart, end: filters.windowEnd, gap: null }
}

export function denialEvidenceData(
  ref: string,
  status: SnapshotEvidenceData['status'],
  reason: string,
  maxChars: number,
  gaps: SnapshotTraceGap[] = []
): SnapshotEvidenceData {
  return {
    ref,
    status,
    available: false,
    reason,
    snippet: null,
    known: null,
    binding: null,
    gaps,
    maxChars
  }
}

export function evidenceDataForMeta(opts: {
  binding: SnapshotEvidenceBindingRow
  status: SnapshotEvidenceData['status']
  reason: string
  snippet: SnapshotEvidenceSnippet | null
  gaps: SnapshotTraceGap[]
  maxChars: number
  includeBinding: boolean
}): SnapshotEvidenceData {
  const { binding } = opts
  return {
    ref: binding.ref,
    status: opts.status,
    available: opts.status === 'ok' && opts.snippet !== null,
    reason: opts.reason,
    snippet: opts.snippet,
    known: binding.event,
    binding: opts.includeBinding
      ? {
          sessionId: binding.sessionId,
          dispatchId: binding.dispatchId,
          turnId: binding.turnId,
          objectKey: binding.objectKey,
          sourceVersion: binding.sourceVersion,
          selection: binding.selection
        }
      : null,
    gaps: opts.gaps,
    maxChars: opts.maxChars
  }
}
