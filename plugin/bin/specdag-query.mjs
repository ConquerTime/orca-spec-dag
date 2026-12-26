#!/usr/bin/env node
// Read-only query CLI over the plugin's private SQLite snapshot index.
// It never opens business databases writable, never rebuilds the index and never
// launches analysis; panel and CLI return the same envelope for the same scope + revision.
// Restricted trace/evidence reads cannot be authorized from this standalone process:
// caller-supplied IDs, analysis IDs, readable index rows and log roots are not trust.

import { existsSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { analyzeComponents, CLI_VERSION } from '../src/analysisComponents.mjs'
import { buildAnalysisReport } from '../src/analysisReport.mjs'
import { buildComparison } from '../src/comparison.mjs'
import { buildSelectionData, paginateSelectionResponse, selectionReportProjection } from '../src/selection.mjs'

const EXPECTED_SCHEMA_VERSION = 1
const EXPECTED_RULES_VERSION = 'metrics-2026-12.v1'
const PANEL_RESPONSE_BUDGET_BYTES = 500 * 1024
const PAGE_BYTES_RESERVE = 16
const DEFAULT_PAGE_LIMIT = 200
const MAX_PAGE_LIMIT = 5000
const INDEX_FILENAME = 'specdag-index.sqlite'
const TRACE_KINDS = ['tool', 'error', 'compaction', 'model_activity']
const HOST_VERIFICATION_MESSAGE =
  '当前宿主无法核验调用方会话与授权范围；仅提供已脱敏摘要、任务与逐轮用量，不开放追踪与证据正文'

const USAGE = `用法: specdag-query <summary|tasks|turns|trace|waterfall|sequence|selection|evidence|report|compare|components> [选项]
       specdag-query --version

说明:
  summary/tasks/turns 仅返回已脱敏的结构与数值查询，始终可用。
  selection 按固定快照与左闭右开 [--window-start, --window-end) 重算同一选区的用量、累计起点、
  模型价格来源与窗外背景（不改用量口径）；--granularity buckets --bucket <sec> 缩小时按桶汇总。
  独立 CLI 没有可核验的宿主调用身份，trace/waterfall/sequence 返回未核验空集合与缺口，evidence 拒绝正文，
  report 保留同类缺口且只输出脱敏报告；
  --requester、--analysis、--orca-dir、--claude-root、--codex-root 仅为兼容/诊断保留，
  不建立信任，也不读取任意日志根。

选项:
  --db <path>         私有索引 SQLite 文件（默认 <orcaAppData>/plugins-data/specdag-index.sqlite）
  --home <dir>        components：检查已安装 Skill 的主目录（默认当前用户 home）
  --index-dir <dir>   私有索引目录（其下读取 specdag-index.sqlite）
  --snapshot <id>     面板固定范围时返回的快照标识
  --revision <n>      固定版本号；版本不一致或过期会明确失败，不会静默改用新数据
  --limit <n>         分页大小（默认 200，最大 5000；响应超过 500 KiB 时自动分页）
  --cursor <cursor>   上一页返回的 nextCursor
  --dispatch <id>     turns/trace/waterfall/sequence 筛选单个派发；evidence 作为对象选区
  --agent <id>        waterfall：聚焦 Agent（含其后代）
  --session <id>      trace/sequence：筛选目标会话
  --participant <id>  sequence：筛选参与者（如 coordinator:会话、worker:派发）
  --tool-family <f>   sequence：按工具类别/服务筛选（shell、test、file、web、mcp:服务）
  --granularity <g>   selection：events（放大到用量事件，默认）或 buckets（缩小按桶汇总）
  --bucket <sec>      selection：按桶汇总时的桶宽（秒，最小 1）
  --turn <id>         trace：锚定可疑轮次；evidence：轮次选区
  --kind <k[,k]>      trace：筛选 tool、error、compaction、model_activity；sequence：筛选事件类型
  --around <sec>      trace：按时间锚定附近事件（秒）
  --radius <sec>      trace：附近窗口半径（秒，默认 60）
  --window-start <s>  选区左边界（含，秒）
  --window-end <s>    选区右边界（不含，秒）
  --ref <ref>         evidence：待回源的事件引用
  --question-type <t> report：问题类型（综合复盘 / 耗时 / Token / 编排 / 重复劳动 / 自定义）
  --a-label <label>   compare：A 组名称（默认 A 组）
  --b-label <label>   compare：B 组名称（默认 B 组）
  --a-window-start <s> compare：A 组左闭右开时段起点（秒）
  --a-window-end <s>   compare：A 组左闭右开时段终点（秒）
  --b-window-start <s> compare：B 组左闭右开时段起点（秒）
  --b-window-end <s>   compare：B 组左闭右开时段终点（秒）
  --a-model <m[,m]>   compare：A 组模型筛选（多选逗号分隔）
  --b-model <m[,m]>   compare：B 组模型筛选
  --a-agent <a[,a]>   compare：A 组 Agent 筛选
  --b-agent <a[,a]>   compare：B 组 Agent 筛选
  --a-strategy <s[,s]> compare：A 组编排策略筛选（single_pass/multi_dispatch/retry_rework/sync_collaboration/no_dispatch/unknown）
  --b-strategy <s[,s]> compare：B 组编排策略筛选
  --a-task <k[,k]>    compare：A 组多选任务 taskKey（runId::taskId）
  --b-task <k[,k]>    compare：B 组多选任务 taskKey
  --a-task-type <t[,t]> compare：A 组任务类型筛选
  --b-task-type <t[,t]> compare：B 组任务类型筛选
  --max-chars <n>     evidence：片段裁剪上限（默认 400，范围 40-2000）
  --requester <id>    兼容保留；自报身份不建立授权
  --analysis <id>     兼容保留；仅持有分析标识不建立授权
  --orca-dir <dir>    兼容保留；不从索引外读取授权
  --claude-root <dir> 兼容保留；不读取来源日志
  --codex-root <dir>  兼容保留；不读取来源日志
  --help              显示本帮助
`

function fail(code, message, hint) {
  const error = { code, message }
  if (hint) error.hint = hint
  writeSync(1, JSON.stringify({ ok: false, error }) + '\n')
  process.exit(1)
}

function parseArgs(argv) {
  const opts = { command: null, flags: {} }
  const valueFlags = new Set([
    'db',
    'index-dir',
    'home',
    'snapshot',
    'revision',
    'limit',
    'cursor',
    'dispatch',
    'agent',
    'requester',
    'analysis',
    'session',
    'participant',
    'tool-family',
    'granularity',
    'bucket',
    'turn',
    'kind',
    'around',
    'radius',
    'window-start',
    'window-end',
    'ref',
    'max-chars',
    'question-type',
    'a-label',
    'b-label',
    'a-window-start',
    'a-window-end',
    'b-window-start',
    'b-window-end',
    'a-model',
    'b-model',
    'a-agent',
    'b-agent',
    'a-strategy',
    'b-strategy',
    'a-task',
    'b-task',
    'a-task-type',
    'b-task-type',
    'orca-dir',
    'claude-root',
    'codex-root'
  ])
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      writeSync(1, USAGE)
      process.exit(0)
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2)
      let value
      if (eq > 0) {
        value = arg.slice(eq + 1)
      } else {
        if (!valueFlags.has(name)) fail('invalid_params', `未知参数：--${name}`)
        value = argv[i + 1]
        i += 1
      }
      if (!valueFlags.has(name)) fail('invalid_params', `未知参数：--${name}`)
      if (value === undefined) fail('invalid_params', `参数 --${name} 缺少取值`)
      opts.flags[name] = value
      continue
    }
    if (opts.command === null) {
      opts.command = arg
      continue
    }
    fail('invalid_params', `无法识别的参数：${arg}`)
  }
  return opts
}

function resolveAppDir() {
  const home = homedir()
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', 'orca')
  if (process.platform === 'win32') return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'orca')
  return join(home, '.config', 'orca')
}

function resolveDbPath(flags) {
  if (flags.db) return flags.db
  if (flags['index-dir']) return join(flags['index-dir'], INDEX_FILENAME)
  if (process.env.ORCA_SPEC_DAG_INDEX) return process.env.ORCA_SPEC_DAG_INDEX
  if (process.env.ORCA_SPEC_DAG_INDEX_DIR) return join(process.env.ORCA_SPEC_DAG_INDEX_DIR, INDEX_FILENAME)
  return join(resolveAppDir(), 'plugins-data', INDEX_FILENAME)
}

function getSqlite() {
  try {
    const get = process.getBuiltinModule
    if (typeof get === 'function') {
      const mod = get('node:sqlite')
      if (mod && typeof mod.DatabaseSync === 'function') return mod
    }
  } catch {
    // fall through
  }
  return null
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function incompatibleHint(currentSchema, currentRules) {
  const detail =
    currentSchema !== EXPECTED_SCHEMA_VERSION
      ? `现有 v${currentSchema ?? '未知'}，需要 v${EXPECTED_SCHEMA_VERSION}`
      : `现有规则 ${currentRules ?? '未知'}，需要 ${EXPECTED_RULES_VERSION}`
  return `索引版本不兼容（${detail}）：请重新初始化插件私有索引后再查询；不会静默改用新数据。`
}

function openIndex(dbPath) {
  if (!existsSync(dbPath)) {
    const hint = '插件私有索引尚未初始化：请先在面板固定范围或初始化索引后再查询。'
    fail('index_not_initialized', hint, hint)
  }
  const sqlite = getSqlite()
  if (!sqlite) fail('sqlite_unavailable', '当前 Node 运行环境不支持内置 node:sqlite，无法读取私有索引。')
  let db
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
  } catch (error) {
    fail('index_unreadable', `无法以只读方式打开私有索引：${error instanceof Error ? error.message : String(error)}`)
  }
  let meta = null
  try {
    const rows = db.prepare('SELECT key, value FROM meta').all()
    meta = {}
    for (const row of rows) meta[String(row.key)] = String(row.value ?? '')
  } catch {
    meta = null
  }
  const schema = meta && Number.isFinite(Number(meta.schema_version)) ? Number(meta.schema_version) : null
  const rules = meta?.rules_version ?? null
  if (!meta || schema !== EXPECTED_SCHEMA_VERSION || (rules !== null && rules !== EXPECTED_RULES_VERSION)) {
    try {
      db.close()
    } catch {
      // ignore
    }
    const hint = incompatibleHint(schema, rules)
    fail('index_version_incompatible', hint, hint)
  }
  return db
}

function parseCursor(raw) {
  if (raw === undefined || raw === null || raw === '') return 0
  const match = /^o:(\d+)$/.exec(String(raw))
  if (!match) fail('invalid_params', `分页游标无效：${String(raw).slice(0, 40)}`)
  const offset = Number(match[1])
  if (!Number.isInteger(offset) || offset < 0) fail('invalid_params', '分页游标无效')
  return offset
}

function normalizeLimit(raw) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_PAGE_LIMIT
  return Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(n)))
}

function buildPage(kind, limit, offset, returned, total) {
  const nextOffset = offset + returned
  const hasMore = nextOffset < total
  return {
    kind,
    limit,
    offset,
    returned,
    total,
    hasMore,
    nextCursor: hasMore ? `o:${nextOffset}` : null,
    bytes: 0,
    budgetBytes: PANEL_RESPONSE_BUDGET_BYTES,
    paged: hasMore,
    note: hasMore ? '单次响应不超过 500 KiB，本页已截断；请使用 nextCursor 继续分页' : null
  }
}

function finalizeBytes(response) {
  const measured = jsonBytes({ ...response, page: { ...response.page, bytes: 0 } })
  response.page.bytes = measured
  return response
}

function paginateItems(meta, kind, items, flags) {
  const limit = normalizeLimit(flags.limit)
  const offset = parseCursor(flags.cursor)
  const total = items.length
  const capped = items.slice(offset, offset + limit)
  const emptyData = kind === 'tasks' ? { tasks: [] } : { turns: [] }
  const basePage = buildPage(kind, limit, offset, 0, total)
  const baseBytes = jsonBytes({ meta, kind, page: basePage, data: emptyData })
  const chosen = []
  let extra = 0
  for (const item of capped) {
    const itemBytes = jsonBytes(item)
    const nextExtra = extra + (chosen.length > 0 ? 1 : 0) + itemBytes
    if (chosen.length > 0 && baseBytes + nextExtra + PAGE_BYTES_RESERVE > PANEL_RESPONSE_BUDGET_BYTES) break
    if (chosen.length === 0 && baseBytes + nextExtra + PAGE_BYTES_RESERVE > PANEL_RESPONSE_BUDGET_BYTES) {
      fail('response_too_large', '单条记录超过 500 KiB 响应预算，无法分页返回；请缩小范围。')
    }
    chosen.push(item)
    extra = nextExtra
  }
  const page = buildPage(kind, limit, offset, chosen.length, total)
  const data = kind === 'tasks' ? { tasks: chosen } : { turns: chosen }
  const response = finalizeBytes({ meta, kind, page, data })
  if (response.page.bytes > PANEL_RESPONSE_BUDGET_BYTES) {
    fail('response_too_large', '单次响应超过 500 KiB 预算，请缩小分页大小。')
  }
  return response
}

function numFlag(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

function strFlag(raw) {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
}

function normalizeKinds(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : []
  const out = []
  for (const item of list) {
    const k = String(item).trim()
    if (TRACE_KINDS.includes(k) && !out.includes(k)) out.push(k)
  }
  return out
}

const SEQUENCE_KINDS = ['dispatch', 'ask', 'reply', 'delegate', 'return', 'tool', 'error', 'compaction']

function normalizeSequenceKinds(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : []
  const out = []
  for (const item of list) {
    const k = String(item).trim()
    if (SEQUENCE_KINDS.includes(k) && !out.includes(k)) out.push(k)
  }
  return out
}

function normalizeSequenceFilters(flags) {
  return {
    participantId: strFlag(flags.participant),
    sessionId: strFlag(flags.session),
    dispatchId: strFlag(flags.dispatch),
    toolFamily: strFlag(flags['tool-family']),
    kinds: normalizeSequenceKinds(flags.kind),
    windowStart: numFlag(flags['window-start']),
    windowEnd: numFlag(flags['window-end'])
  }
}

function unverifiedSequenceResponse(meta, flags) {
  const filters = normalizeSequenceFilters(flags)
  const limit = normalizeLimit(flags.limit)
  const offset = parseCursor(flags.cursor)
  const page = buildPage('sequence', limit, offset, 0, 0)
  const response = finalizeBytes({
    meta,
    kind: 'sequence',
    page,
    data: {
      participants: [],
      events: [],
      toolGroups: [],
      parallelWindows: [],
      gaps: [{ code: 'host_verification_unavailable', message: HOST_VERIFICATION_MESSAGE }],
      filters,
      access: 'unverified',
      notes: [],
      window: { start: filters.windowStart, end: filters.windowEnd },
      coverage: []
    }
  })
  if (response.page.bytes > PANEL_RESPONSE_BUDGET_BYTES) {
    fail('response_too_large', '单次面板响应超过 500 KiB 预算，请缩小分页大小。')
  }
  return response
}

function normalizeTraceFilters(flags) {
  return {
    sessionId: strFlag(flags.session),
    dispatchId: strFlag(flags.dispatch),
    kinds: normalizeKinds(flags.kind),
    turnId: strFlag(flags.turn),
    aroundTs: numFlag(flags.around),
    radiusSec: numFlag(flags.radius),
    windowStart: numFlag(flags['window-start']),
    windowEnd: numFlag(flags['window-end'])
  }
}

function normalizeMaxChars(raw) {
  if (raw === undefined || raw === null || raw === '') return 400
  const n = Number(raw)
  if (!Number.isFinite(n)) return 400
  return Math.max(40, Math.min(2000, Math.floor(n)))
}

function unverifiedTraceResponse(meta, flags) {
  const filters = normalizeTraceFilters(flags)
  const limit = normalizeLimit(flags.limit)
  const offset = parseCursor(flags.cursor)
  const page = buildPage('trace', limit, offset, 0, 0)
  const response = finalizeBytes({
    meta,
    kind: 'trace',
    page,
    data: {
      events: [],
      gaps: [{ code: 'host_verification_unavailable', message: HOST_VERIFICATION_MESSAGE }],
      filters,
      access: 'unverified',
      coverage: []
    }
  })
  if (response.page.bytes > PANEL_RESPONSE_BUDGET_BYTES) {
    fail('response_too_large', '单次面板响应超过 500 KiB 预算，请缩小分页大小。')
  }
  return response
}

function emptyWaterfallSummary() {
  return {
    activeSec: 0,
    selfActiveSec: 0,
    delegationWaitSec: 0,
    idleWaitSec: 0,
    waitSec: 0,
    tokens: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
      nonCache: 0,
      turns: 0,
      cacheHitRate: 0,
      primaryModel: null
    },
    agentCount: 0,
    intervalCount: 0,
    pointCount: 0,
    headerCount: 0,
    openCount: 0,
    unknownCount: 0,
    estimatedCount: 0,
    rowCount: 0
  }
}

function normalizeWaterfallFilters(flags) {
  return {
    dispatchId: strFlag(flags.dispatch),
    agentId: strFlag(flags.agent)
  }
}

function unverifiedWaterfallResponse(meta, flags) {
  const filters = normalizeWaterfallFilters(flags)
  const limit = normalizeLimit(flags.limit)
  const offset = parseCursor(flags.cursor)
  const page = buildPage('waterfall', limit, offset, 0, 0)
  const response = finalizeBytes({
    meta,
    kind: 'waterfall',
    page,
    data: {
      access: 'unverified',
      focus: null,
      agents: [],
      rows: [],
      summary: emptyWaterfallSummary(),
      gaps: [{ code: 'host_verification_unavailable', message: HOST_VERIFICATION_MESSAGE }],
      filters,
      coverage: []
    }
  })
  if (response.page.bytes > PANEL_RESPONSE_BUDGET_BYTES) {
    fail('response_too_large', '单次面板响应超过 500 KiB 预算，请缩小分页大小。')
  }
  return response
}

function deniedEvidenceResponse(meta, flags) {
  const maxChars = normalizeMaxChars(flags['max-chars'])
  const ref = typeof flags.ref === 'string' ? flags.ref.trim() : ''
  if (!ref) fail('invalid_params', '证据查询缺少引用 --ref')
  const page = buildPage('evidence', 1, 0, 1, 1)
  const response = finalizeBytes({
    meta,
    kind: 'evidence',
    page,
    data: {
      ref,
      status: 'denied',
      available: false,
      reason: 'host_verification_unavailable',
      snippet: null,
      known: null,
      binding: null,
      gaps: [{ code: 'host_verification_unavailable', message: HOST_VERIFICATION_MESSAGE }],
      maxChars
    }
  })
  if (response.page.bytes > PANEL_RESPONSE_BUDGET_BYTES) {
    fail('response_too_large', '证据响应超过 500 KiB 预算，无法返回。')
  }
  return response
}

const rawArgv = process.argv.slice(2)
if (rawArgv.length === 1 && (rawArgv[0] === '--version' || rawArgv[0] === '-v' || rawArgv[0] === 'version')) {
  writeSync(1, `specdag-query ${CLI_VERSION}\n`)
  process.exit(0)
}
const opts = parseArgs(rawArgv)
if (!opts.command) {
  writeSync(1, USAGE)
  process.exit(1)
}
const command = opts.command === 'usage' ? 'turns' : opts.command
if (command === 'components') {
  const home = typeof opts.flags.home === 'string' && opts.flags.home.trim() ? opts.flags.home.trim() : undefined
  const status = analyzeComponents({ homeDir: home })
  writeSync(1, JSON.stringify({ ok: true, result: status }) + '\n')
  process.exit(0)
}
if (
  command !== 'summary' &&
  command !== 'tasks' &&
  command !== 'turns' &&
  command !== 'trace' &&
  command !== 'waterfall' &&
  command !== 'sequence' &&
  command !== 'selection' &&
  command !== 'evidence' &&
  command !== 'report' &&
  command !== 'compare'
) {
  fail('invalid_params', `未知查询命令：${opts.command}（支持 summary、tasks、turns、trace、waterfall、sequence、selection、evidence、report、compare、components）`)
}
const snapshotId = (opts.flags.snapshot || '').trim()
if (!snapshotId) fail('invalid_params', '缺少 --snapshot <id>')
const revisionRaw = opts.flags.revision
const revision = revisionRaw === undefined ? NaN : Number(revisionRaw)
if (!Number.isInteger(revision) || revision < 1) {
  fail('invalid_params', '缺少固定版本 --revision <n>：旧版本不会被静默替换为最新数据，请重新固定范围。')
}
const dispatchId = opts.flags.dispatch !== undefined && String(opts.flags.dispatch).trim() ? String(opts.flags.dispatch).trim() : null
if (dispatchId && command !== 'turns' && command !== 'trace' && command !== 'waterfall' && command !== 'sequence' && command !== 'selection' && command !== 'evidence') {
  fail('invalid_params', '--dispatch 仅适用于 turns、trace、waterfall、sequence、selection 或 evidence 查询')
}
const agentId = opts.flags.agent !== undefined && String(opts.flags.agent).trim() ? String(opts.flags.agent).trim() : null
if (agentId && command !== 'waterfall') {
  fail('invalid_params', '--agent 仅适用于 waterfall 查询')
}
if (command === 'report' && (opts.flags.limit !== undefined || opts.flags.cursor !== undefined)) {
  fail('invalid_params', 'report 不接受 --limit/--cursor：报告始终基于完整固定快照生成')
}
if (command === 'compare' && (opts.flags.limit !== undefined || opts.flags.cursor !== undefined)) {
  fail('invalid_params', 'compare 不接受 --limit/--cursor：对比始终基于完整固定快照生成')
}

function listFlag(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return []
  return [...new Set(raw.split(',').map((x) => x.trim()).filter(Boolean))]
}

function groupFlags(flags, p, fallbackLabel) {
  const str = (name) => (typeof flags[`${p}-${name}`] === 'string' ? flags[`${p}-${name}`].trim() : '')
  const label = str('label') || fallbackLabel
  return {
    label,
    filter: {
      windowStart: numFlag(flags[`${p}-window-start`]),
      windowEnd: numFlag(flags[`${p}-window-end`]),
      models: listFlag(flags[`${p}-model`]),
      agents: listFlag(flags[`${p}-agent`]),
      strategies: listFlag(flags[`${p}-strategy`]),
      taskKeys: listFlag(flags[`${p}-task`]),
      taskTypes: listFlag(flags[`${p}-task-type`])
    }
  }
}

function comparisonTasksFromSnapshot(tasks) {
  return tasks.map((task) => {
    const qualityUnit =
      task.qualityUnitKey && task.qualityFirstResult
        ? {
            key: String(task.qualityUnitKey),
            firstResult: task.qualityFirstResult,
            firstPass: task.qualityFirstPass || 'excluded',
            reopened: task.qualityReopened || 'unknown',
            reopenNote: typeof task.qualityReopenNote === 'string' ? task.qualityReopenNote : null
          }
        : null
    return {
      taskKey: String(task.taskKey ?? `${task.runId}::${task.taskId}`),
      runId: String(task.runId ?? ''),
      taskId: String(task.taskId ?? ''),
      title: String(task.label ?? task.taskId ?? ''),
      status: String(task.status ?? ''),
      depsCount: Array.isArray(task.deps) ? task.deps.length : 0,
      taskType: task.taskType || 'unclassified',
      isRework: Boolean(task.isRework),
      qualityUnit,
      dispatches: (Array.isArray(task.dispatches) ? task.dispatches : []).map((d) => {
        const missingReason = typeof d.missingReason === 'string' ? d.missingReason : ''
        const legacyNoMetric =
          d.provenance === 'unknown_missing' || missingReason.includes('缺少可用日志') || missingReason.includes('用量未知')
        let tokenDetail = d.tokenDetail
        if (tokenDetail !== 'events' && tokenDetail !== 'summary_only' && tokenDetail !== 'missing') {
          // 旧快照未保存事件明细：无用量为 missing；其余按汇总处理（不限定时可用全量，时段有界时不猜跨界）。
          tokenDetail = legacyNoMetric ? 'missing' : 'summary_only'
        }
        const rawTotal = d.tokens && typeof d.tokens.total === 'number' && Number.isFinite(d.tokens.total) ? d.tokens.total : null
        const tokenEvents =
          tokenDetail === 'events' && Array.isArray(d.tokenEvents)
            ? d.tokenEvents.map((ev) => ({
                key: typeof ev.key === 'string' ? ev.key : null,
                t: typeof ev.t === 'number' && Number.isFinite(ev.t) ? ev.t : null,
                input: Number.isFinite(Number(ev.input)) ? Number(ev.input) : 0,
                output: Number.isFinite(Number(ev.output)) ? Number(ev.output) : 0,
                cacheRead: Number.isFinite(Number(ev.cacheRead)) ? Number(ev.cacheRead) : 0,
                cacheWrite: Number.isFinite(Number(ev.cacheWrite)) ? Number(ev.cacheWrite) : 0
              }))
            : []
        return {
          dispatchId: String(d.dispatchId ?? ''),
          startTs: typeof d.startTs === 'number' && Number.isFinite(d.startTs) ? d.startTs : null,
          endTs: typeof d.endTs === 'number' && Number.isFinite(d.endTs) ? d.endTs : null,
          status: String(d.status ?? ''),
          model: d.model && d.model !== 'unknown' ? String(d.model) : null,
          agent: d.provider && d.provider !== 'unknown' ? String(d.provider) : null,
          isRework: Boolean(d.isRework),
          retryOrFollowUp: Boolean(d.retryOf || d.followUp),
          workload: d.workload || 'unknown',
          tokenDetail,
          tokenEvents,
          eventSessionKey: typeof d.sessionKey === 'string' ? d.sessionKey : null,
          summaryTotal: tokenDetail === 'summary_only' ? rawTotal : null
        }
      }),
      statsVersion: typeof task.statsVersion === 'string' && task.statsVersion.trim() ? task.statsVersion.trim() : null
    }
  })
}
const db = openIndex(resolveDbPath(opts.flags))
let response
try {
  const row = db.prepare('SELECT * FROM snapshots WHERE snapshot_id = ?').get(snapshotId)
  if (!row) {
    fail(
      'snapshot_not_found',
      `未找到已固定的快照 ${snapshotId.slice(0, 80)}：旧版本可能已过期或已重建，请重新固定范围（不会静默改用新数据）。`
    )
  }
  const storedRevision = Number(row.revision)
  if (storedRevision !== revision) {
    fail(
      'snapshot_version_mismatch',
      `快照版本已过期：固定版本为 rev ${storedRevision}，请求 rev ${revision}；不会静默改用新数据，请重新固定范围。`
    )
  }
  const meta = JSON.parse(String(row.meta_json))
  if (command === 'trace') {
    response = unverifiedTraceResponse(meta, opts.flags)
  } else if (command === 'waterfall') {
    response = unverifiedWaterfallResponse(meta, opts.flags)
  } else if (command === 'sequence') {
    response = unverifiedSequenceResponse(meta, opts.flags)
  } else if (command === 'selection') {
    const turnRows = db
      .prepare('SELECT payload_json FROM snapshot_turns WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC')
      .all(snapshotId, storedRevision)
    const turns = turnRows.map((r) => JSON.parse(String(r.payload_json)))
    const granularityRaw = strFlag(opts.flags.granularity)
    if (granularityRaw && granularityRaw !== 'events' && granularityRaw !== 'buckets') {
      fail('invalid_params', '--granularity 仅支持 events 或 buckets')
    }
    const data = buildSelectionData({
      scope: meta.scope,
      asOf: meta.asOf,
      asOfIso: meta.asOfIso,
      turns,
      markersAccess: 'unverified',
      filters: {
        dispatchId,
        windowStart: numFlag(opts.flags['window-start']),
        windowEnd: numFlag(opts.flags['window-end']),
        granularity: granularityRaw === 'buckets' ? 'buckets' : 'events',
        bucketSec: numFlag(opts.flags.bucket)
      }
    })
    response = paginateSelectionResponse(meta, data, {
      limit: normalizeLimit(opts.flags.limit),
      offset: parseCursor(opts.flags.cursor),
      budgetBytes: PANEL_RESPONSE_BUDGET_BYTES
    })
  } else if (command === 'evidence') {
    response = deniedEvidenceResponse(meta, opts.flags)
  } else if (command === 'summary') {
    const data = JSON.parse(String(row.summary_json))
    const page = buildPage('summary', 1, 0, 1, 1)
    response = finalizeBytes({ meta, kind: 'summary', page, data })
    if (response.page.bytes > PANEL_RESPONSE_BUDGET_BYTES) {
      fail('response_too_large', '摘要响应超过 500 KiB 预算，无法返回。')
    }
  } else if (command === 'tasks') {
    const rows = db
      .prepare('SELECT payload_json FROM snapshot_tasks WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC')
      .all(snapshotId, storedRevision)
    const items = rows.map((r) => JSON.parse(String(r.payload_json)))
    response = paginateItems(meta, 'tasks', items, opts.flags)
  } else if (command === 'compare') {
    const taskRows = db
      .prepare('SELECT payload_json FROM snapshot_tasks WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC')
      .all(snapshotId, storedRevision)
    const tasks = taskRows.map((r) => JSON.parse(String(r.payload_json)))
    const scope = meta.scope || {}
    const projectLabel =
      scope.entityKind === 'project'
        ? `项目 ${scope.projectKey || scope.botName || '当前范围'}`
        : scope.entityKind === 'bot'
          ? `Bot ${scope.botName || '当前 Bot'}`
          : `固定范围 ${scope.label || scope.kind || '快照'}`
    const snapSummary = JSON.parse(String(row.summary_json))
    const data = buildComparison({
      groupA: groupFlags(opts.flags, 'a', 'A 组'),
      groupB: groupFlags(opts.flags, 'b', 'B 组'),
      tasks: comparisonTasksFromSnapshot(tasks),
      nowSec: Number(meta.asOf) || Math.round(Date.now() / 1000),
      projectKey: scope.projectKey ?? null,
      projectLabel,
      timezone: meta.tz ?? null,
      pendingTokens: Number(snapSummary?.worker?.pending?.total) || 0,
      pendingEvents: Number(snapSummary?.worker?.pendingEvents) || 0
    })
    const page = buildPage('compare', 1, 0, 1, 1)
    response = finalizeBytes({ meta, kind: 'compare', page, data })
    if (response.page.bytes > PANEL_RESPONSE_BUDGET_BYTES) {
      fail('response_too_large', '对比响应超过 500 KiB 预算，无法返回；请缩小筛选范围。')
    }
  } else if (command === 'report') {
    const summary = JSON.parse(String(row.summary_json))
    const taskRows = db
      .prepare('SELECT payload_json FROM snapshot_tasks WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC')
      .all(snapshotId, storedRevision)
    const turnRows = db
      .prepare('SELECT payload_json FROM snapshot_turns WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC')
      .all(snapshotId, storedRevision)
    const tasks = taskRows.map((r) => JSON.parse(String(r.payload_json)))
    const turns = turnRows.map((r) => JSON.parse(String(r.payload_json)))
    // Standalone CLI cannot attest the caller identity or scope: keep trace/evidence gaps explicit.
    const trace = {
      access: 'unverified',
      events: [],
      gaps: [{ code: 'host_verification_unavailable', message: HOST_VERIFICATION_MESSAGE }]
    }
    const questionType =
      typeof opts.flags['question-type'] === 'string' && opts.flags['question-type'].trim()
        ? opts.flags['question-type'].trim()
        : null
    let selection = null
    if (meta.scope?.kind === 'selection' || opts.flags['window-start'] !== undefined || opts.flags['window-end'] !== undefined) {
      const selectionData = buildSelectionData({
        scope: meta.scope,
        asOf: meta.asOf,
        asOfIso: meta.asOfIso,
        turns,
        markersAccess: 'unverified',
        filters: {
          dispatchId: null,
          windowStart: numFlag(opts.flags['window-start']),
          windowEnd: numFlag(opts.flags['window-end']),
          granularity: 'events',
          bucketSec: null
        }
      })
      selection = selectionReportProjection(selectionData)
    }
    const report = buildAnalysisReport({ meta, summary, tasks, turns, trace, questionType, selection })
    const page = buildPage('report', 1, 0, 1, 1)
    response = finalizeBytes({ meta, kind: 'report', page, data: report })
    if (response.page.bytes > PANEL_RESPONSE_BUDGET_BYTES) {
      fail('response_too_large', '报告响应超过 500 KiB 预算，无法返回；请缩小范围。')
    }
  } else {
    const rows = dispatchId
      ? db
          .prepare(
            'SELECT payload_json FROM snapshot_turns WHERE snapshot_id = ? AND revision = ? AND dispatch_id = ? ORDER BY ord ASC'
          )
          .all(snapshotId, storedRevision, dispatchId)
      : db
          .prepare('SELECT payload_json FROM snapshot_turns WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC')
          .all(snapshotId, storedRevision)
    const items = rows.map((r) => JSON.parse(String(r.payload_json)))
    response = paginateItems(meta, 'turns', items, opts.flags)
  }
} catch (error) {
  if (error && typeof error === 'object' && typeof error.code === 'string' && error.code.startsWith('snapshot_')) {
    fail(error.code, error.message || String(error))
  }
  fail('query_failed', error instanceof Error ? error.message : String(error))
} finally {
  try {
    db.close()
  } catch {
    // ignore
  }
}
writeSync(1, JSON.stringify(response) + '\n')
