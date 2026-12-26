#!/usr/bin/env node
// Read-only query CLI over the plugin's private SQLite snapshot index.
// It never opens business databases writable, never rebuilds the index and never
// launches analysis; panel and CLI return the same envelope for the same scope + revision.

import { existsSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const EXPECTED_SCHEMA_VERSION = 1
const EXPECTED_RULES_VERSION = 'metrics-2026-12.v1'
const PANEL_RESPONSE_BUDGET_BYTES = 500 * 1024
const PAGE_BYTES_RESERVE = 16
const DEFAULT_PAGE_LIMIT = 200
const MAX_PAGE_LIMIT = 5000
const INDEX_FILENAME = 'specdag-index.sqlite'

const USAGE = `用法: specdag-query <summary|tasks|turns> --snapshot <id> --revision <n> [选项]

选项:
  --db <path>         私有索引 SQLite 文件（默认 <orcaAppData>/plugins-data/specdag-index.sqlite）
  --index-dir <dir>   私有索引目录（其下读取 specdag-index.sqlite）
  --snapshot <id>     面板固定范围时返回的快照标识
  --revision <n>      固定版本号；版本不一致或过期会明确失败，不会静默改用新数据
  --limit <n>         分页大小（默认 200，最大 5000；响应超过 500 KiB 时自动分页）
  --cursor <cursor>   上一页返回的 nextCursor
  --dispatch <id>     仅 turns 查询：筛选单个派发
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
  const valueFlags = new Set(['db', 'index-dir', 'snapshot', 'revision', 'limit', 'cursor', 'dispatch'])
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

const opts = parseArgs(process.argv.slice(2))
if (!opts.command) {
  writeSync(1, USAGE)
  process.exit(1)
}
const command = opts.command === 'usage' ? 'turns' : opts.command
if (command !== 'summary' && command !== 'tasks' && command !== 'turns') {
  fail('invalid_params', `未知查询命令：${opts.command}（支持 summary、tasks、turns）`)
}
const snapshotId = (opts.flags.snapshot || '').trim()
if (!snapshotId) fail('invalid_params', '缺少 --snapshot <id>')
const revisionRaw = opts.flags.revision
const revision = revisionRaw === undefined ? NaN : Number(revisionRaw)
if (!Number.isInteger(revision) || revision < 1) {
  fail('invalid_params', '缺少固定版本 --revision <n>：旧版本不会被静默替换为最新数据，请重新固定范围。')
}
const dispatchId = opts.flags.dispatch !== undefined && String(opts.flags.dispatch).trim() ? String(opts.flags.dispatch).trim() : null
if (dispatchId && command !== 'turns') {
  fail('invalid_params', '--dispatch 仅适用于 turns 查询')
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
  if (command === 'summary') {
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
