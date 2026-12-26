// Private SQLite index for fixed-scope snapshots. Reads/writes only the plugin's own
// plugins-data database; business SQLite stays strictly read-only. The index stores
// structural IDs, timestamps, numeric usage and fixed reason codes — never task bodies,
// absolute paths or secrets.

import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { getSqliteModule, type SqliteDatabase } from './localOrchestration.ts'
import {
  PANEL_RESPONSE_BUDGET_BYTES,
  SNAPSHOT_RULES_VERSION,
  SNAPSHOT_SCHEMA_VERSION,
  type SnapshotCreateResponse,
  type SnapshotIndexStatus,
  type SnapshotMeta,
  type SnapshotPageInfo,
  type SnapshotQueryInput,
  type SnapshotQueryKind,
  type SnapshotQueryResponse,
  type SnapshotRebuildOutput,
  type SnapshotSummaryData,
  type SnapshotTaskItem,
  type SnapshotTurnItem
} from './protocol.ts'

const INDEX_FILENAME = 'specdag-index.sqlite'
const INDEX_LOCATION_LABEL = 'plugins-data/<pluginKey>/specdag-index.sqlite'
const DEFAULT_PAGE_LIMIT = 200
const MAX_PAGE_LIMIT = 5000
const PAGE_BYTES_RESERVE = 16
const INIT_HINT_MISSING =
  '插件私有索引尚未初始化：首次固定范围时会自动创建，也可点击初始化创建 plugins-data 下的私有 SQLite 索引。'

export type SnapshotIndexError = Error & { code: string; hint?: string }

function snapshotError(code: string, message: string, hint?: string): SnapshotIndexError {
  const err = new Error(message) as SnapshotIndexError
  err.code = code
  if (hint) err.hint = hint
  return err
}

export function snapshotIndexDbPath(indexDir: string): string {
  return join(indexDir, INDEX_FILENAME)
}

function incompatibleHint(currentSchema: number | null, currentRules: string | null): string {
  const detail =
    currentSchema !== SNAPSHOT_SCHEMA_VERSION
      ? `现有 v${currentSchema ?? '未知'}，需要 v${SNAPSHOT_SCHEMA_VERSION}`
      : `现有规则 ${currentRules ?? '未知'}，需要 ${SNAPSHOT_RULES_VERSION}`
  return `索引版本不兼容（${detail}）：请重新初始化插件私有索引后再查询；不会静默改用新数据。`
}

function openSqlite(path: string, options?: { readOnly?: boolean }): SqliteDatabase {
  const mod = getSqliteModule()
  if (!mod) {
    throw snapshotError(
      'sqlite_unavailable',
      '当前运行环境不支持内置 SQLite（node:sqlite）：无法读写插件私有索引。'
    )
  }
  return options ? new mod.DatabaseSync(path, options) : new mod.DatabaseSync(path)
}

function readMeta(db: SqliteDatabase): Record<string, string> | null {
  try {
    const rows = db.prepare('SELECT key, value FROM meta').all()
    const out: Record<string, string> = {}
    for (const row of rows) out[String(row.key)] = String(row.value ?? '')
    return out
  } catch {
    return null
  }
}

function compatibleMeta(meta: Record<string, string> | null): { compatible: boolean; hint: string | null } {
  if (!meta) {
    return { compatible: false, hint: incompatibleHint(null, null) }
  }
  const schema = Number(meta.schema_version)
  const rules = meta.rules_version ?? null
  if (!Number.isFinite(schema) || schema !== SNAPSHOT_SCHEMA_VERSION) {
    return { compatible: false, hint: incompatibleHint(Number.isFinite(schema) ? schema : null, rules) }
  }
  if (rules !== null && rules !== SNAPSHOT_RULES_VERSION) {
    return { compatible: false, hint: incompatibleHint(schema, rules) }
  }
  return { compatible: true, hint: null }
}

function createSchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS snapshots (
      snapshot_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      schema_version INTEGER NOT NULL,
      rules_version TEXT NOT NULL,
      data_version TEXT NOT NULL,
      data_at TEXT NOT NULL,
      as_of INTEGER NOT NULL,
      tz TEXT NOT NULL,
      created_at TEXT NOT NULL,
      scope_kind TEXT NOT NULL,
      scope_json TEXT NOT NULL,
      meta_json TEXT NOT NULL,
      summary_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS snapshot_tasks (
      snapshot_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      ord INTEGER NOT NULL,
      task_key TEXT NOT NULL,
      run_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (snapshot_id, revision, ord)
    );
    CREATE TABLE IF NOT EXISTS snapshot_turns (
      snapshot_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      ord INTEGER NOT NULL,
      dispatch_id TEXT,
      at INTEGER,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (snapshot_id, revision, ord)
    );
  `)
}

function setMeta(db: SqliteDatabase, key: string, value: string): void {
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value)
}

function hasAnyTable(db: SqliteDatabase): boolean {
  try {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get()
    return Boolean(row)
  } catch {
    return false
  }
}

function openWritable(indexDir: string): SqliteDatabase {
  if (!existsSync(indexDir)) mkdirSync(indexDir, { recursive: true })
  const dbPath = snapshotIndexDbPath(indexDir)
  if (!existsSync(dbPath)) {
    const db = openSqlite(dbPath)
    createSchema(db)
    setMeta(db, 'schema_version', String(SNAPSHOT_SCHEMA_VERSION))
    setMeta(db, 'rules_version', SNAPSHOT_RULES_VERSION)
    setMeta(db, 'snapshot_seq', '0')
    return db
  }
  const db = openSqlite(dbPath)
  const meta = readMeta(db)
  if (!meta) {
    if (!hasAnyTable(db)) {
      createSchema(db)
      setMeta(db, 'schema_version', String(SNAPSHOT_SCHEMA_VERSION))
      setMeta(db, 'rules_version', SNAPSHOT_RULES_VERSION)
      setMeta(db, 'snapshot_seq', '0')
      return db
    }
    db.close()
    const hint = incompatibleHint(null, null)
    throw snapshotError('index_version_incompatible', hint, hint)
  }
  const { compatible, hint } = compatibleMeta(meta)
  if (!compatible) {
    db.close()
    throw snapshotError('index_version_incompatible', hint ?? incompatibleHint(null, null), hint ?? undefined)
  }
  return db
}

function openReadOnly(indexDir: string): SqliteDatabase {
  const dbPath = snapshotIndexDbPath(indexDir)
  if (!existsSync(dbPath)) {
    throw snapshotError('index_not_initialized', INIT_HINT_MISSING, INIT_HINT_MISSING)
  }
  const db = openSqlite(dbPath, { readOnly: true })
  const meta = readMeta(db)
  const { compatible, hint } = compatibleMeta(meta)
  if (!compatible) {
    db.close()
    throw snapshotError('index_version_incompatible', hint ?? incompatibleHint(null, null), hint ?? undefined)
  }
  return db
}

export function snapshotIndexStatus(indexDir: string): SnapshotIndexStatus {
  const dbPath = snapshotIndexDbPath(indexDir)
  if (!existsSync(dbPath)) {
    return {
      available: false,
      compatible: false,
      location: INDEX_LOCATION_LABEL,
      schemaVersion: null,
      expectedSchemaVersion: SNAPSHOT_SCHEMA_VERSION,
      rulesVersion: null,
      hint: INIT_HINT_MISSING
    }
  }
  let db: SqliteDatabase | null = null
  try {
    db = openSqlite(dbPath, { readOnly: true })
    const meta = readMeta(db)
    const schemaVersion = meta && Number.isFinite(Number(meta.schema_version)) ? Number(meta.schema_version) : null
    const rulesVersion = meta?.rules_version ?? null
    const { compatible, hint } = compatibleMeta(meta)
    return {
      available: true,
      compatible,
      location: INDEX_LOCATION_LABEL,
      schemaVersion,
      expectedSchemaVersion: SNAPSHOT_SCHEMA_VERSION,
      rulesVersion,
      hint
    }
  } catch (error) {
    const hint = `插件私有索引无法读取：${error instanceof Error ? error.message : String(error)}；请重新初始化索引。`
    return {
      available: true,
      compatible: false,
      location: INDEX_LOCATION_LABEL,
      schemaVersion: null,
      expectedSchemaVersion: SNAPSHOT_SCHEMA_VERSION,
      rulesVersion: null,
      hint
    }
  } finally {
    db?.close()
  }
}

export function initializeSnapshotIndex(indexDir: string): SnapshotIndexStatus {
  if (!existsSync(indexDir)) mkdirSync(indexDir, { recursive: true })
  const dbPath = snapshotIndexDbPath(indexDir)
  const db = openSqlite(dbPath)
  try {
    db.exec('DROP TABLE IF EXISTS snapshot_turns; DROP TABLE IF EXISTS snapshot_tasks; DROP TABLE IF EXISTS snapshots; DROP TABLE IF EXISTS meta;')
    createSchema(db)
    setMeta(db, 'schema_version', String(SNAPSHOT_SCHEMA_VERSION))
    setMeta(db, 'rules_version', SNAPSHOT_RULES_VERSION)
    setMeta(db, 'snapshot_seq', '0')
    setMeta(db, 'initialized_at', new Date().toISOString())
  } finally {
    db.close()
  }
  return snapshotIndexStatus(indexDir)
}

export function persistSnapshot(
  indexDir: string,
  built: {
    scope: SnapshotMeta['scope']
    tz: string
    asOf: number
    asOfIso: string
    dataAt: string
    dataVersion: string
    summary: SnapshotSummaryData
    tasks: SnapshotTaskItem[]
    turns: SnapshotTurnItem[]
  }
): SnapshotCreateResponse {
  const db = openWritable(indexDir)
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      const seqRow = db.prepare("SELECT value FROM meta WHERE key = 'snapshot_seq'").get()
      const previous = Number(seqRow?.value ?? 0)
      const revision = (Number.isFinite(previous) ? previous : 0) + 1
      const snapshotId = `snap-${revision}-${built.dataVersion.slice(0, 8)}`
      const versions = {
        revision,
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        rulesVersion: SNAPSHOT_RULES_VERSION,
        dataVersion: built.dataVersion
      }
      const createdAt = new Date().toISOString()
      const meta: SnapshotMeta = {
        snapshotId,
        scope: built.scope,
        tz: built.tz,
        asOf: built.asOf,
        asOfIso: built.asOfIso,
        dataAt: built.dataAt,
        versions,
        createdAt
      }
      const summary: SnapshotSummaryData = { ...built.summary, versions }
      const metaJson = JSON.stringify(meta)
      const summaryJson = JSON.stringify(summary)
      db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(String(revision), 'snapshot_seq')
      db.prepare(
        `INSERT INTO snapshots
          (snapshot_id, revision, schema_version, rules_version, data_version, data_at, as_of, tz, created_at, scope_kind, scope_json, meta_json, summary_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        snapshotId,
        revision,
        SNAPSHOT_SCHEMA_VERSION,
        SNAPSHOT_RULES_VERSION,
        built.dataVersion,
        built.dataAt,
        built.asOf,
        built.tz,
        createdAt,
        built.scope.kind,
        JSON.stringify(built.scope),
        metaJson,
        summaryJson
      )
      const insertTask = db.prepare(
        `INSERT INTO snapshot_tasks (snapshot_id, revision, ord, task_key, run_id, task_id, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      built.tasks.forEach((task, ord) => {
        insertTask.run(snapshotId, revision, ord, task.taskKey, task.runId, task.taskId, JSON.stringify(task))
      })
      const insertTurn = db.prepare(
        `INSERT INTO snapshot_turns (snapshot_id, revision, ord, dispatch_id, at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      built.turns.forEach((turn, ord) => {
        insertTurn.run(snapshotId, revision, ord, turn.dispatchId, turn.at, JSON.stringify(turn))
      })
      db.exec('COMMIT')
      return { meta, index: snapshotIndexStatus(indexDir) }
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // ignore rollback failure
      }
      throw error
    }
  } finally {
    db.close()
  }
}

function parseCursor(raw: unknown): number {
  if (raw === null || raw === undefined || raw === '') return 0
  const text = String(raw)
  const match = /^o:(\d+)$/.exec(text)
  if (!match) {
    throw snapshotError('invalid_params', `分页游标无效：${text.slice(0, 40)}`)
  }
  const offset = Number(match[1])
  if (!Number.isInteger(offset) || offset < 0) {
    throw snapshotError('invalid_params', '分页游标无效')
  }
  return offset
}

function normalizeLimit(raw: unknown): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_PAGE_LIMIT
  return Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(n)))
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function buildPage(kind: SnapshotQueryKind, limit: number, offset: number, returned: number, total: number): SnapshotPageInfo {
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

function finalizeBytes<T extends SnapshotQueryResponse>(response: T): T {
  const page = response.page
  // Stable two-pass byte calculation: bytes measured with page.bytes = 0.
  const measured = jsonBytes({ ...response, page: { ...page, bytes: 0 } })
  const final = { ...response, page: { ...page, bytes: measured } } as T
  return final
}

function paginateItems<T>(opts: {
  meta: SnapshotMeta
  kind: 'tasks' | 'turns'
  items: T[]
  input: SnapshotQueryInput
}): SnapshotQueryResponse {
  const limit = normalizeLimit(opts.input.limit)
  const offset = parseCursor(opts.input.cursor)
  const total = opts.items.length
  const capped = opts.items.slice(offset, offset + limit)
  const emptyData = opts.kind === 'tasks' ? { tasks: [] } : { turns: [] }
  const basePage = buildPage(opts.kind, limit, offset, 0, total)
  const baseBytes = jsonBytes({ meta: opts.meta, kind: opts.kind, page: basePage, data: emptyData })
  const chosen: T[] = []
  let extra = 0
  for (const item of capped) {
    const itemBytes = jsonBytes(item)
    const nextExtra = extra + (chosen.length > 0 ? 1 : 0) + itemBytes
    if (chosen.length > 0 && baseBytes + nextExtra + PAGE_BYTES_RESERVE > PANEL_RESPONSE_BUDGET_BYTES) break
    if (chosen.length === 0 && baseBytes + nextExtra + PAGE_BYTES_RESERVE > PANEL_RESPONSE_BUDGET_BYTES) {
      throw snapshotError(
        'response_too_large',
        '单条记录超过 500 KiB 响应预算，无法分页返回；请缩小范围或升级索引格式。'
      )
    }
    chosen.push(item)
    extra = nextExtra
  }
  const page = buildPage(opts.kind, limit, offset, chosen.length, total)
  const data = opts.kind === 'tasks' ? { tasks: chosen } : { turns: chosen }
  const response = finalizeBytes({
    meta: opts.meta,
    kind: opts.kind,
    page,
    data
  } as SnapshotQueryResponse)
  if (response.page.bytes > PANEL_RESPONSE_BUDGET_BYTES) {
    throw snapshotError('response_too_large', '单次面板响应超过 500 KiB 预算，请缩小分页大小。')
  }
  return response
}

export async function querySnapshot(
  indexDir: string,
  input: SnapshotQueryInput
): Promise<SnapshotQueryResponse> {
  const snapshotId = typeof input?.snapshotId === 'string' ? input.snapshotId.trim() : ''
  if (!snapshotId) throw snapshotError('invalid_params', '缺少快照标识 snapshotId')
  const kind = input?.kind
  if (kind !== 'summary' && kind !== 'tasks' && kind !== 'turns') {
    throw snapshotError('invalid_params', '查询类型必须为 summary、tasks 或 turns')
  }
  const revision = input?.revision
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) {
    throw snapshotError('invalid_params', '缺少固定版本 revision：旧版本不会被静默替换为最新数据，请重新固定范围。')
  }
  const db = openReadOnly(indexDir)
  try {
    const row = db.prepare('SELECT * FROM snapshots WHERE snapshot_id = ?').get(snapshotId)
    if (!row) {
      throw snapshotError(
        'snapshot_not_found',
        `未找到已固定的快照 ${snapshotId.slice(0, 80)}：旧版本可能已过期或已重建，请重新固定范围（不会静默改用新数据）。`
      )
    }
    const storedRevision = Number(row.revision)
    if (storedRevision !== revision) {
      throw snapshotError(
        'snapshot_version_mismatch',
        `快照版本已过期：固定版本为 rev ${storedRevision}，请求 rev ${revision}；不会静默改用新数据，请重新固定范围。`
      )
    }
    const meta = JSON.parse(String(row.meta_json)) as SnapshotMeta
    if (kind === 'summary') {
      const data = JSON.parse(String(row.summary_json)) as SnapshotSummaryData
      const page = buildPage('summary', 1, 0, 1, 1)
      const response = finalizeBytes({ meta, kind: 'summary', page, data } as SnapshotQueryResponse)
      if (response.page.bytes > PANEL_RESPONSE_BUDGET_BYTES) {
        throw snapshotError('response_too_large', '摘要响应超过 500 KiB 预算，无法返回。')
      }
      return response
    }
    if (kind === 'tasks') {
      const rows = db
        .prepare('SELECT payload_json FROM snapshot_tasks WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC')
        .all(snapshotId, storedRevision)
      const items = rows.map((r) => JSON.parse(String(r.payload_json)) as SnapshotTaskItem)
      return paginateItems({ meta, kind: 'tasks', items, input })
    }
    const dispatchId = typeof input.dispatchId === 'string' && input.dispatchId.trim() ? input.dispatchId.trim() : null
    const rows = dispatchId
      ? db
          .prepare(
            'SELECT payload_json FROM snapshot_turns WHERE snapshot_id = ? AND revision = ? AND dispatch_id = ? ORDER BY ord ASC'
          )
          .all(snapshotId, storedRevision, dispatchId)
      : db
          .prepare('SELECT payload_json FROM snapshot_turns WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC')
          .all(snapshotId, storedRevision)
    const items = rows.map((r) => JSON.parse(String(r.payload_json)) as SnapshotTurnItem)
    return paginateItems({ meta, kind: 'turns', items, input })
  } finally {
    db.close()
  }
}

export function rebuildSnapshotIndex(indexDir: string): SnapshotRebuildOutput {
  let db: SqliteDatabase
  if (!existsSync(snapshotIndexDbPath(indexDir))) {
    initializeSnapshotIndex(indexDir)
    return {
      ok: true,
      clearedSnapshots: 0,
      message: '私有索引已初始化；业务库保持只读且未修改，请重新固定范围重建快照。'
    }
  }
  db = openWritable(indexDir)
  try {
    const countRow = db.prepare('SELECT COUNT(*) AS c FROM snapshots').get()
    const cleared = Number(countRow?.c ?? 0)
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec('DELETE FROM snapshot_turns; DELETE FROM snapshot_tasks; DELETE FROM snapshots;')
      db.prepare("UPDATE meta SET value = '0' WHERE key = 'snapshot_seq'").run()
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // ignore
      }
      throw error
    }
    return {
      ok: true,
      clearedSnapshots: cleared,
      message: '已清空派生快照索引；业务库保持只读且未修改，旧快照标识已失效，请重新固定范围重建。'
    }
  } finally {
    db.close()
  }
}
