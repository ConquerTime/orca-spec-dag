#!/usr/bin/env node
// Read-only query CLI over the plugin's private SQLite snapshot index.
// It never opens business databases writable, never rebuilds the index and never
// launches analysis; panel and CLI return the same envelope for the same scope + revision.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const EXPECTED_SCHEMA_VERSION = 1
const EXPECTED_RULES_VERSION = 'metrics-2026-12.v1'
const PANEL_RESPONSE_BUDGET_BYTES = 500 * 1024
const PAGE_BYTES_RESERVE = 16
const DEFAULT_PAGE_LIMIT = 200
const MAX_PAGE_LIMIT = 5000
const INDEX_FILENAME = 'specdag-index.sqlite'

const USAGE = `用法: specdag-query <summary|tasks|turns|trace|evidence> --snapshot <id> --revision <n> [选项]

选项:
  --db <path>         私有索引 SQLite 文件（默认 <orcaAppData>/plugins-data/specdag-index.sqlite）
  --index-dir <dir>   私有索引目录（其下读取 specdag-index.sqlite）
  --snapshot <id>     面板固定范围时返回的快照标识
  --revision <n>      固定版本号；版本不一致或过期会明确失败，不会静默改用新数据
  --limit <n>         分页大小（默认 200，最大 5000；响应超过 500 KiB 时自动分页）
  --cursor <cursor>   上一页返回的 nextCursor
  --dispatch <id>     turns/trace 筛选单个派发；evidence 作为对象选区
  --requester <id>    trace/evidence 必需的已获准调用会话身份（与 snapshot.create 绑定身份一致）
  --session <id>      trace：筛选目标会话
  --turn <id>         trace：锚定可疑轮次并返回附近事件；evidence：轮次选区
  --kind <k[,k]>      trace：筛选 tool、error、compaction、model_activity
  --around <sec>      trace：按时间锚定附近事件（秒）
  --radius <sec>      trace：附近窗口半径（秒，默认 60）
  --window-start <s>  选区左边界（含，秒）
  --window-end <s>    选区右边界（不含，秒）
  --ref <ref>         evidence：待回源的事件引用
  --max-chars <n>     evidence：片段裁剪上限（默认 400，范围 40-2000）
  --orca-dir <dir>    evidence：Orca 应用数据目录（用于只读查询会话记录）
  --claude-root <dir> evidence：Claude 日志根目录（默认 ~/.claude/projects）
  --codex-root <dir>  evidence：Codex 日志根目录（默认 ~/.codex）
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
    'snapshot',
    'revision',
    'limit',
    'cursor',
    'dispatch',
    'requester',
    'session',
    'turn',
    'kind',
    'around',
    'radius',
    'window-start',
    'window-end',
    'ref',
    'max-chars',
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

const TRACE_KINDS = ['tool', 'error', 'compaction', 'model_activity']
const ABSOLUTE_PATH_PATTERNS = [
  /file:\/\/[^\s"'`,;)\]]+/gi,
  /(?<![A-Za-z0-9._-])(?:~|\.{1,2})?\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/g,
  /(?<![A-Za-z0-9._-])\/(?:Users|home|tmp|var|private|opt|etc|root|mnt|Volumes)\/[^\s"'`,;)\]]*/g,
  /[A-Za-z]:\\[^\s"'`,;)\]]+/g
]

function hash16(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

function sanitizeEvidenceText(raw, maxLen = 200) {
  const source = raw === null || raw === undefined ? '' : String(raw)
  let text = source
  text = text.replace(
    /(bearer\s+[a-z0-9._\-]{10,}|sk-[a-z0-9_\-]{12,}|ghp_[a-z0-9]{12,}|gho_[a-z0-9]{12,}|github_pat_[a-z0-9_]{12,}|cookie:\s*[^\n]+|(?:api[_-]?key|secret|access[_-]?token|password)\s*[:=]\s*[^\s,;]+)/gi,
    '[REDACTED]'
  )
  text = text.replace(/\/Users\/[^/\s"'`]+(?:\/[^\s"'`,;)\]]*)?/g, '[LOCAL_PATH]')
  text = text.replace(/\/home\/[^/\s"'`]+(?:\/[^\s"'`,;)\]]*)?/g, '[LOCAL_PATH]')
  text = text.replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+(?:\\[^\s"'`,;)\]]*)?/g, '[LOCAL_PATH]')
  for (const pattern of ABSOLUTE_PATH_PATTERNS) text = text.replace(pattern, '[LOCAL_PATH]')
  text = text.replace(/\s+/g, ' ').trim()
  if (text.length > maxLen) return `${text.slice(0, maxLen)}…`
  return text
}

function normalizeMaxChars(raw) {
  if (raw === undefined || raw === null || raw === '') return 400
  const n = Number(raw)
  if (!Number.isFinite(n)) return 400
  return Math.max(40, Math.min(2000, Math.floor(n)))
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

function numFlag(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

function strFlag(raw) {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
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

function verifyRequesterCli(requester, grant) {
  if (!requester) return { ok: false, reason: 'identity_unknown' }
  if (!grant) return { ok: false, reason: 'identity_not_bound' }
  if (requester !== grant) return { ok: false, reason: 'identity_mismatch' }
  return { ok: true, reason: 'verified' }
}

function readGrantCli(db, snapshotId, revision) {
  try {
    const row = db
      .prepare('SELECT authorized_session_id FROM snapshot_grants WHERE snapshot_id = ? AND revision = ?')
      .get(snapshotId, revision)
    const value = row ? String(row.authorized_session_id ?? '').trim() : ''
    return value || null
  } catch {
    return null
  }
}

function readRowsCli(db, sql, ...params) {
  try {
    return db.prepare(sql).all(...params)
  } catch {
    return []
  }
}

function paginateTraceCli(meta, events, gaps, filters, access, flags) {
  const limit = normalizeLimit(flags.limit)
  const offset = parseCursor(flags.cursor)
  const total = events.length
  const capped = events.slice(offset, offset + limit)
  const basePage = buildPage('trace', limit, offset, 0, total)
  const baseBytes = jsonBytes({ meta, kind: 'trace', page: basePage, data: { events: [], gaps, filters, access } })
  const chosen = []
  let extra = 0
  for (const event of capped) {
    const itemBytes = jsonBytes(event)
    const nextExtra = extra + (chosen.length > 0 ? 1 : 0) + itemBytes
    if (chosen.length > 0 && baseBytes + nextExtra + PAGE_BYTES_RESERVE > PANEL_RESPONSE_BUDGET_BYTES) break
    if (chosen.length === 0 && baseBytes + nextExtra + PAGE_BYTES_RESERVE > PANEL_RESPONSE_BUDGET_BYTES) {
      fail('response_too_large', '单条记录超过 500 KiB 响应预算，无法分页返回；请缩小范围或升级索引格式。')
    }
    chosen.push(event)
    extra = nextExtra
  }
  const page = buildPage('trace', limit, offset, chosen.length, total)
  const response = finalizeBytes({ meta, kind: 'trace', page, data: { events: chosen, gaps, filters, access } })
  if (response.page.bytes > PANEL_RESPONSE_BUDGET_BYTES) {
    fail('response_too_large', '单次面板响应超过 500 KiB 预算，请缩小分页大小。')
  }
  return response
}

function singleEvidenceCli(meta, data) {
  const page = buildPage('evidence', 1, 0, 1, 1)
  const response = finalizeBytes({ meta, kind: 'evidence', page, data })
  if (response.page.bytes > PANEL_RESPONSE_BUDGET_BYTES) {
    fail('response_too_large', '证据响应超过 500 KiB 预算，无法返回。')
  }
  return response
}

function denialEvidenceCli(ref, status, reason, maxChars) {
  return { ref, status, available: false, reason, snippet: null, known: null, binding: null, gaps: [], maxChars }
}

function buildTraceAnchorWindowCli(filters, turns, bindingSessions) {
  if (filters.turnId) {
    const turn = turns.find((t) => t.turnId === filters.turnId)
    if (!turn) return { sessionId: null, start: null, end: null, gap: { code: 'turn_not_found', message: '未在快照中找到该轮次，无法定位附近事件' } }
    if (turn.at === null) {
      return { sessionId: null, start: null, end: null, gap: { code: 'turn_missing_time', message: '该轮次缺少时间戳，无法按附近窗口查询' } }
    }
    const radius = filters.radiusSec ?? 60
    const start = filters.windowStart ?? turn.at - radius
    const end = filters.windowEnd ?? turn.at + radius
    const sessionMatch = bindingSessions.find((b) => turn.dispatchId && b.dispatchId === turn.dispatchId)
    return { sessionId: sessionMatch?.sessionId ?? null, start, end, gap: null }
  }
  if (filters.aroundTs !== null) {
    const radius = filters.radiusSec ?? 60
    return { sessionId: null, start: filters.windowStart ?? filters.aroundTs - radius, end: filters.windowEnd ?? filters.aroundTs + radius, gap: null }
  }
  return { sessionId: null, start: filters.windowStart, end: filters.windowEnd, gap: null }
}

function queryTraceCli(db, meta, snapshotId, revision, flags) {
  const filters = normalizeTraceFilters(flags)
  const grant = readGrantCli(db, snapshotId, revision)
  const requester = typeof flags.requester === 'string' ? flags.requester.trim() : ''
  const identity = verifyRequesterCli(requester, grant)
  if (!identity.ok) {
    const gaps = [
      {
        code: identity.reason,
        message:
          identity.reason === 'identity_not_bound'
            ? '该快照未绑定可验证的调用会话，仅开放摘要/任务/逐轮数据，不开放追踪与证据'
            : '调用会话身份未验证，不返回追踪或证据片段'
      }
    ]
    return paginateTraceCli(meta, [], gaps, filters, 'unverified', flags)
  }
  const scope = meta.scope
  const storedGaps = readRowsCli(
    db,
    'SELECT payload_json FROM snapshot_trace_gaps WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC',
    snapshotId,
    revision
  ).map((r) => JSON.parse(String(r.payload_json)))
  const allEvents = readRowsCli(
    db,
    'SELECT payload_json FROM snapshot_trace WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC',
    snapshotId,
    revision
  ).map((r) => JSON.parse(String(r.payload_json)))
  const crossWindow =
    (filters.windowStart !== null && scope.windowStart !== null && filters.windowStart < scope.windowStart) ||
    (filters.windowEnd !== null && scope.windowEnd !== null && filters.windowEnd > scope.windowEnd)
  if (crossWindow) {
    return paginateTraceCli(
      meta,
      [],
      [...storedGaps, { code: 'cross_scope_window', message: '查询窗口超出固定范围，不返回范围外追踪事件' }],
      filters,
      'verified',
      flags
    )
  }
  const sessions = readRowsCli(
    db,
    'SELECT session_id, dispatch_id FROM snapshot_trace_sessions WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC',
    snapshotId,
    revision
  ).map((r) => ({
    sessionId: String(r.session_id ?? ''),
    dispatchId: r.dispatch_id === null || r.dispatch_id === undefined ? null : String(r.dispatch_id)
  }))
  let anchorSession = null
  let start = filters.windowStart
  let end = filters.windowEnd
  const extraGaps = []
  if (filters.turnId !== null || filters.aroundTs !== null) {
    const turns =
      filters.turnId !== null
        ? readRowsCli(
            db,
            'SELECT payload_json FROM snapshot_turns WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC',
            snapshotId,
            revision
          ).map((r) => {
            const t = JSON.parse(String(r.payload_json))
            return { turnId: t.turnId, dispatchId: t.dispatchId, at: t.at }
          })
        : []
    const anchor = buildTraceAnchorWindowCli(filters, turns, sessions)
    if (anchor.gap) extraGaps.push(anchor.gap)
    anchorSession = anchor.sessionId
    start = anchor.start
    end = anchor.end
  }
  const effectiveSession = filters.sessionId ?? anchorSession
  const filtered = allEvents.filter((event) => {
    if (effectiveSession !== null && event.sessionId !== effectiveSession) return false
    if (filters.dispatchId !== null && event.dispatchId !== filters.dispatchId) return false
    if (filters.kinds.length > 0 && !filters.kinds.includes(event.kind)) return false
    const linkedTurn = filters.turnId !== null && event.turnId === filters.turnId
    if (linkedTurn) return true
    if (start === null && end === null) return true
    const eventTime = event.at ?? event.start ?? event.end
    if (eventTime === null || eventTime === undefined) return false
    if (start !== null && eventTime < start) return false
    if (end !== null && eventTime >= end) return false
    return true
  })
  return paginateTraceCli(meta, filtered, [...storedGaps, ...extraGaps], { ...filters, sessionId: effectiveSession }, 'verified', flags)
}

function walkFilesCli(root, predicate, maxDepth = 8) {
  if (!existsSync(root)) return
  const stack = [{ dir: root, depth: 0 }]
  while (stack.length) {
    const cur = stack.pop()
    let entries
    try {
      entries = readdirSync(cur.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (cur.depth < maxDepth) stack.push({ dir: join(cur.dir, ent.name), depth: cur.depth + 1 })
      } else if (ent.isFile()) {
        predicate(cur.dir, ent.name)
      }
    }
  }
}

function lookupSessionRecordCli(orcaDir, sessionId) {
  const dbPath = join(orcaDir, 'agent-session-domain.db')
  if (!existsSync(dbPath)) return null
  const sqlite = getSqlite()
  if (!sqlite) return null
  let db = null
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
    const row = db.prepare('SELECT record_json FROM agent_session_records WHERE session_id = ?').get(sessionId)
    if (!row || typeof row.record_json !== 'string') return null
    const parsed = JSON.parse(row.record_json)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  } finally {
    try {
      db?.close()
    } catch {
      // ignore
    }
  }
}

function resolveSessionSourceCli(orcaDir, flags, sessionId) {
  const rec = lookupSessionRecordCli(orcaDir, sessionId)
  if (!rec) return { provider: 'unknown', available: false, reason: 'missing_session_record', version: null, files: [] }
  const provider = typeof rec.provider === 'string' && rec.provider ? rec.provider : 'unknown'
  if (provider !== 'claude' && provider !== 'codex') {
    return { provider, available: false, reason: 'unsupported_provider', version: null, files: [] }
  }
  const chain = Array.isArray(rec.providerHandleChain) ? rec.providerHandleChain : []
  const paths = []
  const seen = new Set()
  const addPath = (p) => {
    if (p && !seen.has(p) && existsSync(p)) {
      seen.add(p)
      paths.push(p)
    }
  }
  if (provider === 'claude') {
    const claudeRoot = flags['claude-root'] || join(homedir(), '.claude', 'projects')
    const index = new Map()
    walkFilesCli(claudeRoot, (dir, name) => {
      if (!name.endsWith('.jsonl')) return
      index.set(name.slice(0, -6), join(dir, name))
    })
    for (const link of chain) {
      const handle = link && typeof link === 'object' && link.handle && typeof link.handle === 'object' ? link.handle : {}
      const csid = typeof handle.sessionId === 'string' ? handle.sessionId : ''
      if (csid) addPath(index.get(csid))
    }
  } else {
    const codexRoot = flags['codex-root'] || join(homedir(), '.codex')
    const index = new Map()
    let indexed = false
    const ensureIndex = () => {
      if (indexed) return
      indexed = true
      for (const sub of ['sessions', 'archived_sessions']) {
        walkFilesCli(join(codexRoot, sub), (dir, name) => {
          if (!name.endsWith('.jsonl')) return
          const stem = name.slice(0, -6)
          if (stem.length >= 36) index.set(stem.slice(-36), join(dir, name))
        })
      }
    }
    for (const link of chain) {
      const handle = link && typeof link === 'object' && link.handle && typeof link.handle === 'object' ? link.handle : {}
      const suffix = typeof link.codexRolloutSuffix === 'string' ? link.codexRolloutSuffix : ''
      const direct = suffix ? join(codexRoot, 'sessions', suffix) : null
      if (direct && existsSync(direct)) {
        addPath(direct)
        continue
      }
      const tid = typeof handle.threadId === 'string' ? handle.threadId : ''
      if (!tid) continue
      ensureIndex()
      addPath(index.get(tid))
    }
  }
  paths.sort()
  if (paths.length === 0) return { provider, available: false, reason: 'missing_source_file', version: null, files: [] }
  const files = []
  for (const p of paths) {
    try {
      const content = readFileSync(p, 'utf8')
      files.push({ version: hash16(content), content })
    } catch {
      return { provider, available: false, reason: 'read_error', version: null, files: [] }
    }
  }
  const version = hash16(files.map((f) => f.version).join('|'))
  return { provider, available: true, reason: null, version, files }
}

function selectionMatchesCli(binding, selection, scope, requestWindowStart, requestWindowEnd, requestDispatchId) {
  const ws = selection?.windowStart ?? requestWindowStart ?? null
  const we = selection?.windowEnd ?? requestWindowEnd ?? null
  if (!selection || (selection.dispatchId == null && selection.turnId == null && ws == null && we == null && requestDispatchId == null)) {
    return { ok: false, reason: 'selection_required' }
  }
  const reqDispatch = selection.dispatchId ?? requestDispatchId ?? null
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

function extractEvidenceSnippetCli(source, binding, maxChars) {
  const file = source.files[binding.fileIndex]
  if (!file) return { ok: false, status: 'unavailable', reason: 'source_file_missing' }
  if (binding.fileVersion && file.version !== binding.fileVersion) return { ok: false, status: 'expired', reason: 'source_file_changed' }
  const lines = file.content.split('\n')
  if (binding.lineStart < 1 || binding.lineEnd < binding.lineStart || binding.lineEnd > lines.length) {
    return { ok: false, status: 'expired', reason: 'source_line_out_of_range' }
  }
  const rawText = lines.slice(binding.lineStart - 1, binding.lineEnd).join('\n')
  const sanitizedFull = sanitizeEvidenceText(rawText, rawText.length + 1)
  const redacted = sanitizedFull !== rawText.replace(/\s+/g, ' ').trim()
  const truncated = sanitizedFull.length > maxChars
  const text = truncated ? `${sanitizedFull.slice(0, maxChars)}…` : sanitizedFull
  return {
    ok: true,
    snippet: {
      text,
      chars: text.length,
      maxChars,
      truncated,
      redacted,
      lineStart: binding.lineStart,
      lineEnd: binding.lineEnd
    }
  }
}

function evidenceDataCli(binding, status, reason, snippet, gaps, maxChars) {
  return {
    ref: binding.ref,
    status,
    available: status === 'ok' && snippet !== null,
    reason,
    snippet,
    known: binding.event,
    binding: {
      sessionId: binding.sessionId,
      dispatchId: binding.dispatchId,
      turnId: binding.turnId,
      objectKey: binding.objectKey,
      sourceVersion: binding.sourceVersion,
      selection: binding.selection
    },
    gaps,
    maxChars
  }
}

function queryEvidenceCli(db, meta, snapshotId, revision, flags, dbPath) {
  const maxChars = normalizeMaxChars(flags['max-chars'])
  const ref = typeof flags.ref === 'string' ? flags.ref.trim() : ''
  if (!ref) fail('invalid_params', '证据查询缺少引用 --ref')
  const grant = readGrantCli(db, snapshotId, revision)
  const requester = typeof flags.requester === 'string' ? flags.requester.trim() : ''
  const identity = verifyRequesterCli(requester, grant)
  if (!identity.ok) return singleEvidenceCli(meta, denialEvidenceCli(ref, 'denied', identity.reason, maxChars))
  const row = readRowsCli(
    db,
    'SELECT payload_json FROM snapshot_evidence WHERE snapshot_id = ? AND revision = ? AND ref = ?',
    snapshotId,
    revision,
    ref
  )[0]
  if (!row) return singleEvidenceCli(meta, denialEvidenceCli(ref, 'not_found', 'ref_not_found', maxChars))
  const binding = JSON.parse(String(row.payload_json))
  if (binding.dispatchId !== null) {
    if (!meta.scope.dispatchIds.includes(binding.dispatchId)) {
      return singleEvidenceCli(meta, denialEvidenceCli(ref, 'denied', 'cross_scope_dispatch', maxChars))
    }
  } else if (binding.scopeKind !== meta.scope.kind) {
    return singleEvidenceCli(meta, denialEvidenceCli(ref, 'denied', 'cross_scope_object', maxChars))
  }
  const sessions = readRowsCli(
    db,
    'SELECT session_id FROM snapshot_trace_sessions WHERE snapshot_id = ? AND revision = ?',
    snapshotId,
    revision
  ).map((r) => String(r.session_id ?? ''))
  if (!sessions.includes(binding.sessionId)) {
    return singleEvidenceCli(meta, denialEvidenceCli(ref, 'denied', 'cross_scope_session', maxChars))
  }
  const dispatchId = strFlag(flags.dispatch)
  const selection = {
    dispatchId,
    turnId: strFlag(flags.turn),
    windowStart: numFlag(flags['window-start']),
    windowEnd: numFlag(flags['window-end'])
  }
  const match = selectionMatchesCli(binding, selection, meta.scope, selection.windowStart, selection.windowEnd, dispatchId)
  if (!match.ok) return singleEvidenceCli(meta, denialEvidenceCli(ref, 'denied', match.reason, maxChars))
  const orcaDir = flags['orca-dir']
    ? flags['orca-dir']
    : flags['index-dir']
      ? dirname(flags['index-dir'])
      : process.env.ORCA_SPEC_DAG_INDEX_DIR
        ? dirname(process.env.ORCA_SPEC_DAG_INDEX_DIR)
        : dirname(dirname(dbPath))
  const source = resolveSessionSourceCli(orcaDir, flags, binding.sessionId)
  if (!source.available || source.files.length === 0) {
    return singleEvidenceCli(
      meta,
      evidenceDataCli(
        binding,
        'unavailable',
        source.reason || 'source_unavailable',
        null,
        [
          {
            code: 'evidence_source_unavailable',
            message: '来源不可读，保留已知事件数值与缺口，不返回原始片段',
            sessionId: binding.sessionId,
            dispatchId: binding.dispatchId
          }
        ],
        maxChars
      )
    )
  }
  if (source.version !== binding.sourceVersion) {
    return singleEvidenceCli(
      meta,
      evidenceDataCli(
        binding,
        'expired',
        'source_changed',
        null,
        [
          {
            code: 'evidence_expired',
            message: '来源版本已变化，旧引用失效，不返回片段；已知事件数值保留',
            sessionId: binding.sessionId,
            dispatchId: binding.dispatchId
          }
        ],
        maxChars
      )
    )
  }
  const snippetResult = extractEvidenceSnippetCli(source, binding, maxChars)
  if (!snippetResult.ok) {
    if (snippetResult.status === 'expired') {
      return singleEvidenceCli(
        meta,
        evidenceDataCli(
          binding,
          'expired',
          snippetResult.reason,
          null,
          [
            {
              code: 'evidence_expired',
              message: '来源内容与固定版本不一致，旧引用失效，不返回片段；已知事件数值保留',
              sessionId: binding.sessionId,
              dispatchId: binding.dispatchId
            }
          ],
          maxChars
        )
      )
    }
    return singleEvidenceCli(
      meta,
      evidenceDataCli(
        binding,
        'unavailable',
        snippetResult.reason,
        null,
        [
          {
            code: 'evidence_source_unavailable',
            message: '来源文件不可读，保留已知事件数值与缺口，不返回片段',
            sessionId: binding.sessionId,
            dispatchId: binding.dispatchId
          }
        ],
        maxChars
      )
    )
  }
  return singleEvidenceCli(meta, evidenceDataCli(binding, 'ok', 'ok', snippetResult.snippet, [], maxChars))
}

const opts = parseArgs(process.argv.slice(2))
if (!opts.command) {
  writeSync(1, USAGE)
  process.exit(1)
}
const command = opts.command === 'usage' ? 'turns' : opts.command
if (command !== 'summary' && command !== 'tasks' && command !== 'turns' && command !== 'trace' && command !== 'evidence') {
  fail('invalid_params', `未知查询命令：${opts.command}（支持 summary、tasks、turns、trace、evidence）`)
}
const snapshotId = (opts.flags.snapshot || '').trim()
if (!snapshotId) fail('invalid_params', '缺少 --snapshot <id>')
const revisionRaw = opts.flags.revision
const revision = revisionRaw === undefined ? NaN : Number(revisionRaw)
if (!Number.isInteger(revision) || revision < 1) {
  fail('invalid_params', '缺少固定版本 --revision <n>：旧版本不会被静默替换为最新数据，请重新固定范围。')
}
const dispatchId = opts.flags.dispatch !== undefined && String(opts.flags.dispatch).trim() ? String(opts.flags.dispatch).trim() : null
if (dispatchId && command !== 'turns' && command !== 'trace' && command !== 'evidence') {
  fail('invalid_params', '--dispatch 仅适用于 turns、trace 或 evidence 查询')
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
    response = queryTraceCli(db, meta, snapshotId, storedRevision, opts.flags)
  } else if (command === 'evidence') {
    response = queryEvidenceCli(db, meta, snapshotId, storedRevision, opts.flags, resolveDbPath(opts.flags))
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
