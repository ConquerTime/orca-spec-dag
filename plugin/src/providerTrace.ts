// Per-provider trace capability profiles and coverage accounting.
// Different providers expose different log fields and versions. This module records what is
// recognizable, what the current scope actually covered, and what stays missing/unsupported
// instead of letting an empty chart imply "no activity".

import type {
  SnapshotProviderCapability,
  SnapshotProviderCapabilityCoverage,
  SnapshotProviderCapabilityStatus,
  SnapshotProviderCoverage
} from './protocol.ts'

export const TRACE_CAPABILITIES: SnapshotProviderCapability[] = [
  'usage',
  'tool',
  'error',
  'compaction',
  'delegation',
  'message',
  'model_activity',
  'subagent'
]

type ProviderProfile = {
  provider: string
  baseVersion: string
  recognizedFields: string[]
  supported: SnapshotProviderCapability[]
  missingReason: Partial<Record<SnapshotProviderCapability, string>>
  notes: string[]
  deepCapabilities: SnapshotProviderCapability[]
}

const PROFILES: Record<string, ProviderProfile> = {
  claude: {
    provider: 'claude',
    baseVersion: 'claude-transcript',
    recognizedFields: [
      'type',
      'timestamp',
      'uuid',
      'parentUuid',
      'requestId',
      'message',
      'id',
      'model',
      'role',
      'usage',
      'content',
      'tool_use',
      'tool_result',
      'tool_use_id',
      'is_error',
      'compactMetadata',
      'isSidechain',
      'agentId',
      'subagent_type'
    ],
    supported: ['usage', 'tool', 'error', 'compaction', 'delegation', 'message', 'model_activity', 'subagent'],
    missingReason: {},
    notes: [
      'Claude：新增输入取 input_tokens，缓存读/写取 cache_read_input_tokens / cache_creation_input_tokens；忽略合成消息',
      'Claude：工具按 tool_use.id ↔ tool_result.tool_use_id 配对；模型活动仅为相邻记录估算'
    ],
    deepCapabilities: ['tool', 'error', 'compaction', 'delegation']
  },
  codex: {
    provider: 'codex',
    baseVersion: 'codex-rollout',
    recognizedFields: [
      'timestamp',
      'type',
      'payload',
      'turn_context',
      'model',
      'response_item',
      'function_call',
      'call_id',
      'name',
      'arguments',
      'function_call_output',
      'output',
      'event_msg',
      'token_count',
      'info',
      'last_token_usage',
      'total_token_usage',
      'context_compacted',
      'compacted',
      'pre_tokens',
      'error',
      'code'
    ],
    supported: ['usage', 'tool', 'error', 'compaction', 'delegation', 'message', 'model_activity'],
    missingReason: {},
    notes: [
      'Codex：原始 input_tokens 扣除 cached_input_tokens 得新增输入；重复 total_token_usage 签名已忽略',
      'Codex：工具按 call_id 配对；模型活动仅为相邻记录估算'
    ],
    deepCapabilities: ['tool', 'error', 'compaction', 'delegation']
  },
  antigravity: {
    provider: 'antigravity',
    baseVersion: 'antigravity-transcript',
    recognizedFields: [
      'created_at',
      'timestamp',
      'model',
      'step_index',
      'input_tokens',
      'output_tokens',
      'thinking_tokens',
      'cache_read_tokens',
      'cache_creation_tokens',
      'type',
      'schema_version',
      'version',
      'tool_call_id',
      'tool_name',
      'call_id',
      'tool_call',
      'status',
      'is_error',
      'error_code',
      'pre_tokens',
      'post_tokens',
      'tokens_before',
      'tokens_after',
      'trigger',
      'compact_metadata',
      'agent_id',
      'subagent_id',
      'parent_agent_id',
      'delegate_type',
      'id',
      'role'
    ],
    supported: ['usage', 'tool', 'error', 'compaction', 'delegation', 'message', 'subagent'],
    missingReason: {
      model_activity: 'no_reliable_request_boundary'
    },
    notes: [
      'Antigravity：按 step_index 覆盖去重；输出含 thinking_tokens；缓存读/写取 cache_read_tokens / cache_creation_tokens',
      'Antigravity：工具/压缩/委派仅在日志含对应记录时展示；缺少可靠请求边界，保留用量事件点而不估算模型活动区间'
    ],
    deepCapabilities: ['tool', 'error', 'compaction', 'delegation']
  },
  omp: {
    provider: 'omp',
    baseVersion: 'omp-session',
    recognizedFields: [
      'version',
      'schema_version',
      'type',
      'timestamp',
      'message',
      'id',
      'role',
      'model',
      'usage',
      'input',
      'output',
      'cacheRead',
      'cacheWrite',
      'totalTokens',
      'content',
      'toolCall',
      'tool_use',
      'toolCallId',
      'tool_call_id',
      'tool_result',
      'tool_use_id',
      'toolName',
      'name',
      'isError',
      'is_error',
      'errorCode',
      'tokensBefore',
      'tokensAfter',
      'pre_tokens',
      'post_tokens',
      'trigger',
      'compaction',
      'model_change',
      'agent_id',
      'subagent_id',
      'parent_agent_id'
    ],
    supported: ['usage', 'tool', 'error', 'compaction', 'delegation', 'message', 'subagent'],
    missingReason: {
      model_activity: 'no_reliable_request_boundary'
    },
    notes: [
      'OMP：读取 message.usage 的新增输入、输出、缓存读写；随 message 记录模型',
      'OMP：工具按 toolCallId 配对；无可靠请求边界时保留用量事件点；缺少边界的事件保留点或未知'
    ],
    deepCapabilities: ['tool', 'error', 'compaction', 'delegation']
  }
}

export function providerTraceProfile(provider: string): ProviderProfile | null {
  return PROFILES[provider] ?? null
}

export function isSupportedTraceProvider(provider: string): boolean {
  return provider in PROFILES
}

/** Only Claude/Codex expose adjacent record boundaries accepted for model activity estimates. */
export function canEstimateModelActivity(provider: string): boolean {
  return provider === 'claude' || provider === 'codex'
}

export type ProviderLogDetection = {
  logVersion: string
  versionBasis: 'declared' | 'inferred' | 'unknown'
  observedFields: string[]
  parsedLines: number
}

function cleanVersionToken(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const cleaned = trimmed.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 16)
  return cleaned || null
}

function collectKeys(value: unknown, keys: Set<string>, depth: number): void {
  if (depth > 4 || keys.size > 400) return
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys, depth + 1)
    return
  }
  if (!value || typeof value !== 'object') return
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    keys.add(key)
    collectKeys(child, keys, depth + 1)
  }
}

/** Inspect source files for a declared version and the recognizable fields that actually appear. */
export function detectProviderLog(provider: string, files: Array<{ content: string }>): ProviderLogDetection {
  const profile = providerTraceProfile(provider)
  const keys = new Set<string>()
  let parsedLines = 0
  let declared: string | null = null
  for (const file of files) {
    for (const rawLine of file.content.split('\n')) {
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        continue
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      parsedLines++
      const record = parsed as Record<string, unknown>
      if (!declared) {
        for (const key of ['schema_version', 'schemaVersion', 'format_version', 'formatVersion', 'log_version', 'logVersion', 'version']) {
          const token = cleanVersionToken(record[key])
          if (token) {
            declared = token
            break
          }
        }
      }
      collectKeys(record, keys, 0)
    }
  }
  const base = profile?.baseVersion ?? 'unknown'
  let logVersion = `${base}/unknown`
  let versionBasis: ProviderLogDetection['versionBasis'] = 'unknown'
  if (declared) {
    logVersion = `${base}/v${declared}`
    versionBasis = 'declared'
  } else if (parsedLines > 0) {
    logVersion = `${base}/v1`
    versionBasis = 'inferred'
  }
  const observedFields = (profile?.recognizedFields ?? []).filter((field) => keys.has(field))
  return { logVersion, versionBasis, observedFields, parsedLines }
}

export type ProviderCoverageStat = {
  provider: string
  logVersion: string
  versionBasis: 'declared' | 'inferred' | 'unknown'
  observedFields: string[]
  sessions: number
  files: number
  unavailable: boolean
  sourceReason: string | null
  counts: Partial<Record<SnapshotProviderCapability, number>>
  eventCount: number
  usageEventCount: number
  knownTokens: number
}

/** Aggregate per-provider stats into queryable coverage records. */
export function buildProviderCoverage(stats: ProviderCoverageStat[]): SnapshotProviderCoverage[] {
  return stats
    .slice()
    .sort((a, b) => a.provider.localeCompare(b.provider))
    .map((stat) => {
      const profile = providerTraceProfile(stat.provider)
      const capabilities: SnapshotProviderCapabilityCoverage[] = TRACE_CAPABILITIES.map((capability) => {
        const count = stat.counts[capability] ?? 0
        if (count > 0) {
          return { capability, status: 'covered' as SnapshotProviderCapabilityStatus, count, reason: null }
        }
        if (!profile) {
          return { capability, status: 'unsupported', count: 0, reason: 'provider_trace_unsupported' }
        }
        if (!profile.supported.includes(capability)) {
          return {
            capability,
            status: 'unsupported',
            count: 0,
            reason: profile.missingReason[capability] ?? 'provider_field_not_exposed'
          }
        }
        if (stat.unavailable) {
          return {
            capability,
            status: 'missing',
            count: 0,
            reason: stat.sourceReason ?? 'source_unavailable'
          }
        }
        return { capability, status: 'missing', count: 0, reason: 'not_observed_in_source' }
      })
      const missing = capabilities
        .filter((c) => c.status !== 'covered')
        .map((c) => ({ capability: c.capability, reason: c.reason ?? 'unknown' }))
      const notes = [...(profile?.notes ?? ['未知来源：缺少会话记录或日志，无法核对分项（显示未知）'])]
      if (stat.versionBasis === 'inferred') notes.push('日志未声明版本，按可识别字段推断为默认版本')
      if (stat.versionBasis === 'unknown') notes.push('未解析到可识别的日志版本')
      return {
        provider: stat.provider,
        logVersion: stat.logVersion,
        versionBasis: stat.versionBasis,
        recognizedFields: [...(profile?.recognizedFields ?? [])],
        observedFields: stat.observedFields,
        capabilities,
        scope: {
          sessions: stat.sessions,
          files: stat.files,
          events: stat.eventCount,
          usageEvents: stat.usageEventCount
        },
        knownTokens: stat.knownTokens,
        missing,
        notes
      }
    })
}

export function deepMissingCapabilities(provider: string): SnapshotProviderCapability[] {
  return [...(providerTraceProfile(provider)?.deepCapabilities ?? [])]
}
