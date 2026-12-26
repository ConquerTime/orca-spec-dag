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
  type SnapshotAccessCaller,
  type SnapshotCreateResponse,
  type SnapshotEvidenceBindingRow,
  type SnapshotEvidenceData,
  type SnapshotEvidenceSelectionInput,
  type SnapshotEvidenceTrustDecision,
  type SnapshotEvidenceTrustRequest,
  type SnapshotIndexStatus,
  type SnapshotMeta,
  type SnapshotPageInfo,
  type SnapshotQueryInput,
  type SnapshotQueryKind,
  type SnapshotProviderCoverage,
  type SnapshotQueryResponse,
  type SnapshotRebuildOutput,
  type SnapshotSummaryData,
  type SnapshotSequenceCore,
  type SnapshotSequenceData,
  type SnapshotSequenceEvent,
  type SnapshotSequenceFilters,
  type SnapshotSequenceParallelWindow,
  type SnapshotSequenceParticipant,
  type SnapshotSequenceToolGroup,
  type SnapshotTaskItem,
  type SnapshotTraceData,
  type SnapshotTraceEvent,
  type SnapshotTraceFilters,
  type SnapshotTraceGap,
  type SnapshotTraceSessionRecord,
  type SnapshotTurnItem,
  type SnapshotWaterfallAgent,
  type SnapshotWaterfallData,
  type SnapshotWaterfallFilters,
  type SnapshotWaterfallRow,
  type SnapshotWaterfallSummary
} from './protocol.ts'
import type { SessionTraceSource } from './tokenTailer.ts'
import {
  buildTraceAnchorWindow,
  denialEvidenceData,
  evidenceDataForMeta,
  extractEvidenceSnippet,
  normalizeSnippetMaxChars,
  normalizeTraceFilters,
  selectionMatchesBinding
} from './traceEvidence.ts'
import { emptyWaterfallSummary, focusFromAgent, type WaterfallBuildResult } from './waterfall.ts'
import {
  filterSequenceEvents,
  groupSuccessfulToolEvents,
  normalizeSequenceFilters
} from './communicationSequence.ts'
import { buildSelectionData, paginateSelectionResponse } from './selection.mjs'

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
  ensureTraceSchema(db)
}

const TRACE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS snapshot_trace (
    snapshot_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    ord INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    dispatch_id TEXT,
    at INTEGER,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, revision, ord)
  );
  CREATE TABLE IF NOT EXISTS snapshot_trace_gaps (
    snapshot_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    ord INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, revision, ord)
  );
  CREATE TABLE IF NOT EXISTS snapshot_evidence (
    snapshot_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    ref TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, revision, ref)
  );
  CREATE TABLE IF NOT EXISTS snapshot_trace_sessions (
    snapshot_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    ord INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    dispatch_id TEXT,
    run_id TEXT,
    provider TEXT NOT NULL,
    source_version TEXT,
    status TEXT NOT NULL,
    reason TEXT,
    PRIMARY KEY (snapshot_id, revision, ord)
  );
  CREATE TABLE IF NOT EXISTS snapshot_trace_coverage (
    snapshot_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    ord INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, revision, ord)
  );
  CREATE TABLE IF NOT EXISTS snapshot_waterfall_agents (
    snapshot_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    ord INTEGER NOT NULL,
    agent_id TEXT NOT NULL,
    parent_agent_id TEXT,
    dispatch_id TEXT,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, revision, ord)
  );
  CREATE TABLE IF NOT EXISTS snapshot_waterfall_rows (
    snapshot_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    ord INTEGER NOT NULL,
    row_id TEXT NOT NULL,
    dispatch_id TEXT,
    agent_id TEXT,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, revision, ord)
  );
  CREATE TABLE IF NOT EXISTS snapshot_waterfall_meta (
    snapshot_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, revision)
  );
  CREATE TABLE IF NOT EXISTS snapshot_sequence (
    snapshot_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, revision)
  );
`

function ensureTraceSchema(db: SqliteDatabase): void {
  // Legacy versions stored caller-supplied grant IDs in the readable index; remove them.
  db.exec('DROP TABLE IF EXISTS snapshot_grants;')
  db.exec(TRACE_SCHEMA_SQL)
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
  ensureTraceSchema(db)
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

export function inspectSnapshotVersion(
  indexDir: string,
  snapshotId: string,
  revision: number
): { available: boolean; meta: SnapshotMeta | null; hint: string | null } {
  let db: SqliteDatabase | null = null
  try {
    db = openReadOnly(indexDir)
    const row = db.prepare('SELECT snapshot_id, revision, meta_json FROM snapshots WHERE snapshot_id = ?').get(snapshotId)
    if (!row) {
      return {
        available: false,
        meta: null,
        hint: '点击时固定的快照已被重建或清除，旧版本不可用；分析关联仍保留，请重新发起分析。'
      }
    }
    const storedRevision = Number(row.revision)
    if (!Number.isFinite(storedRevision) || storedRevision !== revision) {
      return {
        available: false,
        meta: null,
        hint: `点击时固定的快照版本 rev ${revision} 已失效（当前 rev ${Number.isFinite(storedRevision) ? storedRevision : '未知'}）；不会静默改用新数据，请重新发起分析。`
      }
    }
    const meta = JSON.parse(String(row.meta_json)) as SnapshotMeta
    return { available: true, meta, hint: null }
  } catch (error) {
    const code = (error as { code?: string } | null)?.code
    if (code === 'index_not_initialized') {
      return {
        available: false,
        meta: null,
        hint: '插件私有索引尚未初始化或已被清除；分析关联仍保留，请重新初始化并重新发起分析。'
      }
    }
    return {
      available: false,
      meta: null,
      hint: `固定快照版本当前不可读取（${code ?? 'index_unavailable'}）；分析关联仍保留，不会重复发送，请稍后查询或重新分析。`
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
    db.exec(
      'DROP TABLE IF EXISTS snapshot_turns; DROP TABLE IF EXISTS snapshot_tasks; DROP TABLE IF EXISTS snapshots; DROP TABLE IF EXISTS meta; DROP TABLE IF EXISTS snapshot_grants; DROP TABLE IF EXISTS snapshot_trace; DROP TABLE IF EXISTS snapshot_trace_gaps; DROP TABLE IF EXISTS snapshot_evidence; DROP TABLE IF EXISTS snapshot_trace_sessions; DROP TABLE IF EXISTS snapshot_trace_coverage; DROP TABLE IF EXISTS snapshot_waterfall_agents; DROP TABLE IF EXISTS snapshot_waterfall_rows; DROP TABLE IF EXISTS snapshot_waterfall_meta; DROP TABLE IF EXISTS snapshot_sequence;'
    )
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
    trace?: SnapshotTraceEvent[]
    traceGaps?: SnapshotTraceGap[]
    evidence?: SnapshotEvidenceBindingRow[]
    traceSessions?: SnapshotTraceSessionRecord[]
    traceCoverage?: SnapshotProviderCoverage[]
    waterfall?: WaterfallBuildResult
    sequence?: SnapshotSequenceCore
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
      const insertTrace = db.prepare(
        `INSERT INTO snapshot_trace (snapshot_id, revision, ord, session_id, dispatch_id, at, kind, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      ;(built.trace ?? []).forEach((event, ord) => {
        insertTrace.run(
          snapshotId,
          revision,
          ord,
          event.sessionId,
          event.dispatchId,
          event.at ?? event.start ?? event.end,
          event.kind,
          JSON.stringify(event)
        )
      })
      const insertGap = db.prepare(
        `INSERT INTO snapshot_trace_gaps (snapshot_id, revision, ord, payload_json) VALUES (?, ?, ?, ?)`
      )
      ;(built.traceGaps ?? []).forEach((gap, ord) => {
        insertGap.run(snapshotId, revision, ord, JSON.stringify(gap))
      })
      const insertEvidence = db.prepare(
        `INSERT OR REPLACE INTO snapshot_evidence (snapshot_id, revision, ref, payload_json) VALUES (?, ?, ?, ?)`
      )
      ;(built.evidence ?? []).forEach((binding) => {
        insertEvidence.run(snapshotId, revision, binding.ref, JSON.stringify(binding))
      })
      const insertSession = db.prepare(
        `INSERT INTO snapshot_trace_sessions
          (snapshot_id, revision, ord, session_id, dispatch_id, run_id, provider, source_version, status, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      ;(built.traceSessions ?? []).forEach((session, ord) => {
        insertSession.run(
          snapshotId,
          revision,
          ord,
          session.sessionId,
          session.dispatchId,
          session.runId,
          session.provider,
          session.sourceVersion,
          session.status,
          session.reason
        )
      })
      const insertCoverage = db.prepare(
        `INSERT INTO snapshot_trace_coverage (snapshot_id, revision, ord, payload_json) VALUES (?, ?, ?, ?)`
      )
      ;(built.traceCoverage ?? []).forEach((coverage, ord) => {
        insertCoverage.run(snapshotId, revision, ord, JSON.stringify(coverage))
      })
      const wf = built.waterfall
      const insertWfAgent = db.prepare(
        `INSERT INTO snapshot_waterfall_agents (snapshot_id, revision, ord, agent_id, parent_agent_id, dispatch_id, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      ;(wf?.agents ?? []).forEach((agent, ord) => {
        insertWfAgent.run(snapshotId, revision, ord, agent.agentId, agent.parentAgentId, agent.dispatchId, JSON.stringify(agent))
      })
      const insertWfRow = db.prepare(
        `INSERT INTO snapshot_waterfall_rows (snapshot_id, revision, ord, row_id, dispatch_id, agent_id, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      ;(wf?.rows ?? []).forEach((row, ord) => {
        insertWfRow.run(snapshotId, revision, ord, row.rowId, row.dispatchId, row.agentId, JSON.stringify(row))
      })
      db.prepare('INSERT INTO snapshot_waterfall_meta (snapshot_id, revision, payload_json) VALUES (?, ?, ?)').run(
        snapshotId,
        revision,
        JSON.stringify({
          summary: wf?.summary ?? emptyWaterfallSummary(),
          dispatchSummaries: wf?.dispatchSummaries ?? {},
          gaps: wf?.gaps ?? [],
          coverage: wf?.coverage ?? built.traceCoverage ?? []
        })
      )
      const sequenceCore: SnapshotSequenceCore = built.sequence
        ? { ...built.sequence, coverage: built.sequence.coverage ?? built.traceCoverage ?? [] }
        : {
            participants: [],
            events: [],
            parallelWindows: [],
            gaps: [],
            notes: [],
            coverage: built.traceCoverage ?? []
          }
      db.prepare(
        'INSERT OR REPLACE INTO snapshot_sequence (snapshot_id, revision, payload_json) VALUES (?, ?, ?)'
      ).run(snapshotId, revision, JSON.stringify(sequenceCore))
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

function paginateTrace(opts: {
  meta: SnapshotMeta
  events: SnapshotTraceEvent[]
  gaps: SnapshotTraceGap[]
  filters: SnapshotTraceFilters
  access: 'verified' | 'unverified'
  coverage?: SnapshotProviderCoverage[]
  input: SnapshotQueryInput
}): SnapshotQueryResponse {
  const limit = normalizeLimit(opts.input.limit)
  const offset = parseCursor(opts.input.cursor)
  const total = opts.events.length
  const capped = opts.events.slice(offset, offset + limit)
  const coverage = opts.coverage ?? []
  const emptyData: SnapshotTraceData = { events: [], gaps: opts.gaps, filters: opts.filters, access: opts.access, coverage }
  const basePage = buildPage('trace', limit, offset, 0, total)
  const baseBytes = jsonBytes({ meta: opts.meta, kind: 'trace', page: basePage, data: emptyData })
  const chosen: SnapshotTraceEvent[] = []
  let extra = 0
  for (const event of capped) {
    const itemBytes = jsonBytes(event)
    const nextExtra = extra + (chosen.length > 0 ? 1 : 0) + itemBytes
    if (chosen.length > 0 && baseBytes + nextExtra + PAGE_BYTES_RESERVE > PANEL_RESPONSE_BUDGET_BYTES) break
    if (chosen.length === 0 && baseBytes + nextExtra + PAGE_BYTES_RESERVE > PANEL_RESPONSE_BUDGET_BYTES) {
      throw snapshotError(
        'response_too_large',
        '单条记录超过 500 KiB 响应预算，无法分页返回；请缩小范围或升级索引格式。'
      )
    }
    chosen.push(event)
    extra = nextExtra
  }
  const page = buildPage('trace', limit, offset, chosen.length, total)
  const response = finalizeBytes({
    meta: opts.meta,
    kind: 'trace',
    page,
    data: { events: chosen, gaps: opts.gaps, filters: opts.filters, access: opts.access, coverage } satisfies SnapshotTraceData
  } as SnapshotQueryResponse)
  if (response.page.bytes > PANEL_RESPONSE_BUDGET_BYTES) {
    throw snapshotError('response_too_large', '单次面板响应超过 500 KiB 预算，请缩小分页大小。')
  }
  return response
}

function paginateSequence(opts: {
  meta: SnapshotMeta
  participants: SnapshotSequenceParticipant[]
  events: SnapshotSequenceEvent[]
  toolGroups: SnapshotSequenceToolGroup[]
  parallelWindows: SnapshotSequenceParallelWindow[]
  gaps: SnapshotTraceGap[]
  notes: string[]
  filters: SnapshotSequenceFilters
  access: 'verified' | 'unverified'
  coverage?: SnapshotProviderCoverage[]
  input: SnapshotQueryInput
}): SnapshotQueryResponse {
  const limit = normalizeLimit(opts.input.limit)
  const offset = parseCursor(opts.input.cursor)
  const total = opts.events.length
  const capped = opts.events.slice(offset, offset + limit)
  const baseData: SnapshotSequenceData = {
    participants: opts.participants,
    events: [],
    toolGroups: opts.toolGroups,
    parallelWindows: opts.parallelWindows,
    gaps: opts.gaps,
    filters: opts.filters,
    access: opts.access,
    notes: opts.notes,
    window: { start: opts.filters.windowStart, end: opts.filters.windowEnd },
    coverage: opts.coverage ?? []
  }
  const basePage = buildPage('sequence', limit, offset, 0, total)
  const baseBytes = jsonBytes({ meta: opts.meta, kind: 'sequence', page: basePage, data: baseData })
  const chosen: SnapshotSequenceEvent[] = []
  let extra = 0
  for (const event of capped) {
    const itemBytes = jsonBytes(event)
    const nextExtra = extra + (chosen.length > 0 ? 1 : 0) + itemBytes
    if (chosen.length > 0 && baseBytes + nextExtra + PAGE_BYTES_RESERVE > PANEL_RESPONSE_BUDGET_BYTES) break
    if (chosen.length === 0 && baseBytes + nextExtra + PAGE_BYTES_RESERVE > PANEL_RESPONSE_BUDGET_BYTES) {
      throw snapshotError(
        'response_too_large',
        '单条记录超过 500 KiB 响应预算，无法分页返回；请缩小范围或升级索引格式。'
      )
    }
    chosen.push(event)
    extra = nextExtra
  }
  const page = buildPage('sequence', limit, offset, chosen.length, total)
  const response = finalizeBytes({
    meta: opts.meta,
    kind: 'sequence',
    page,
    data: { ...baseData, events: chosen } satisfies SnapshotSequenceData
  } as SnapshotQueryResponse)
  if (response.page.bytes > PANEL_RESPONSE_BUDGET_BYTES) {
    throw snapshotError('response_too_large', '单次面板响应超过 500 KiB 预算，请缩小分页大小。')
  }
  return response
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

export const HOST_VERIFICATION_MESSAGE =
  '当前宿主无法核验调用方会话与授权范围；仅提供已脱敏摘要、任务与逐轮用量，不开放追踪与证据正文'

const EMPTY_CALLER: SnapshotAccessCaller = { panelId: null, surface: null, contributionId: null }

export type SnapshotQueryOptions = {
  /** Resolve raw session sources for restricted evidence reads; paths/content stay in memory. */
  readTraceSources?: (sessionIds: string[]) => Map<string, SessionTraceSource>
  /** Host-attested caller context (from PanelRequestContext); never supplied by panel input. */
  caller?: SnapshotAccessCaller
  /** Trusted host/Worker-side verifier; absent means host cannot verify and body stays denied. */
  verifyEvidenceAccess?: (request: SnapshotEvidenceTrustRequest) => Promise<SnapshotEvidenceTrustDecision> | SnapshotEvidenceTrustDecision
}

type TrustOutcome =
  | { verified: true; method: string; reason: 'verified'; message: '' }
  | { verified: false; method: null; reason: string; message: string }

async function verifySnapshotAccess(
  options: SnapshotQueryOptions | undefined,
  meta: SnapshotMeta,
  snapshotId: string,
  revision: number,
  target: SnapshotEvidenceTrustRequest['target']
): Promise<TrustOutcome> {
  if (!options?.verifyEvidenceAccess) {
    return { verified: false, method: null, reason: 'host_verification_unavailable', message: HOST_VERIFICATION_MESSAGE }
  }
  try {
    const decision = await options.verifyEvidenceAccess({
      operation: target.kind,
      caller: options.caller ?? EMPTY_CALLER,
      snapshot: {
        snapshotId,
        revision,
        dataVersion: meta.versions.dataVersion,
        scope: meta.scope
      },
      target
    })
    if (decision && decision.verified === true && typeof decision.method === 'string' && decision.method.trim()) {
      return { verified: true, method: decision.method.trim(), reason: 'verified', message: '' }
    }
    if (decision && decision.verified === false && typeof decision.reason === 'string' && decision.reason.trim()) {
      return {
        verified: false,
        method: null,
        reason: decision.reason.trim(),
        message: typeof decision.message === 'string' && decision.message.trim() ? decision.message.trim() : '宿主未确认调用方身份或授权范围'
      }
    }
    return { verified: false, method: null, reason: 'trust_decision_invalid', message: '宿主身份核验回执无效，不开放追踪与证据正文' }
  } catch {
    return { verified: false, method: null, reason: 'trust_check_failed', message: '宿主身份核验失败，不开放追踪与证据正文' }
  }
}

function readStoredTraceGaps(db: SqliteDatabase, snapshotId: string, revision: number): SnapshotTraceGap[] {
  try {
    const rows = db
      .prepare('SELECT payload_json FROM snapshot_trace_gaps WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC')
      .all(snapshotId, revision)
    return rows.map((r) => JSON.parse(String(r.payload_json)) as SnapshotTraceGap)
  } catch {
    return []
  }
}

function readStoredTraceEvents(db: SqliteDatabase, snapshotId: string, revision: number): SnapshotTraceEvent[] {
  try {
    const rows = db
      .prepare('SELECT payload_json FROM snapshot_trace WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC')
      .all(snapshotId, revision)
    return rows.map((r) => JSON.parse(String(r.payload_json)) as SnapshotTraceEvent)
  } catch {
    return []
  }
}

function readStoredTraceCoverage(db: SqliteDatabase, snapshotId: string, revision: number): SnapshotProviderCoverage[] {
  try {
    const rows = db
      .prepare('SELECT payload_json FROM snapshot_trace_coverage WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC')
      .all(snapshotId, revision)
    return rows.map((r) => JSON.parse(String(r.payload_json)) as SnapshotProviderCoverage)
  } catch {
    return []
  }
}

function readStoredTraceSessions(
  db: SqliteDatabase,
  snapshotId: string,
  revision: number
): Array<{ sessionId: string; dispatchId: string | null }> {
  try {
    const rows = db
      .prepare('SELECT session_id, dispatch_id FROM snapshot_trace_sessions WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC')
      .all(snapshotId, revision)
    return rows.map((r) => ({
      sessionId: String(r.session_id ?? ''),
      dispatchId: r.dispatch_id === null || r.dispatch_id === undefined ? null : String(r.dispatch_id)
    }))
  } catch {
    return []
  }
}

function readStoredSequence(
  db: SqliteDatabase,
  snapshotId: string,
  revision: number
): SnapshotSequenceCore | null {
  try {
    const row = db
      .prepare('SELECT payload_json FROM snapshot_sequence WHERE snapshot_id = ? AND revision = ?')
      .get(snapshotId, revision)
    if (!row) return null
    const parsed = JSON.parse(String(row.payload_json)) as SnapshotSequenceCore
    if (!parsed || !Array.isArray(parsed.events) || !Array.isArray(parsed.participants)) return null
    return {
      participants: parsed.participants,
      events: parsed.events,
      parallelWindows: Array.isArray(parsed.parallelWindows) ? parsed.parallelWindows : [],
      gaps: Array.isArray(parsed.gaps) ? parsed.gaps : [],
      notes: Array.isArray(parsed.notes) ? parsed.notes : [],
      coverage: Array.isArray(parsed.coverage) ? parsed.coverage : []
    }
  } catch {
    return null
  }
}

function readStoredTurns(db: SqliteDatabase, snapshotId: string, revision: number): SnapshotTurnItem[] {
  try {
    const rows = db
      .prepare('SELECT payload_json FROM snapshot_turns WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC')
      .all(snapshotId, revision)
    return rows.map((r) => JSON.parse(String(r.payload_json)) as SnapshotTurnItem)
  } catch {
    return []
  }
}

function readStoredEvidenceBinding(
  db: SqliteDatabase,
  snapshotId: string,
  revision: number,
  ref: string
): SnapshotEvidenceBindingRow | null {
  try {
    const row = db
      .prepare('SELECT payload_json FROM snapshot_evidence WHERE snapshot_id = ? AND revision = ? AND ref = ?')
      .get(snapshotId, revision, ref)
    if (!row) return null
    return JSON.parse(String(row.payload_json)) as SnapshotEvidenceBindingRow
  } catch {
    return null
  }
}

type StoredWaterfallMeta = {
  summary: SnapshotWaterfallSummary
  dispatchSummaries: Record<string, SnapshotWaterfallSummary>
  gaps: SnapshotTraceGap[]
  coverage: SnapshotProviderCoverage[]
}

function readStoredWaterfallMeta(db: SqliteDatabase, snapshotId: string, revision: number): StoredWaterfallMeta | null {
  try {
    const row = db
      .prepare('SELECT payload_json FROM snapshot_waterfall_meta WHERE snapshot_id = ? AND revision = ?')
      .get(snapshotId, revision)
    if (!row) return null
    const parsed = JSON.parse(String(row.payload_json)) as Partial<StoredWaterfallMeta>
    return {
      summary: parsed.summary ?? emptyWaterfallSummary(),
      dispatchSummaries: parsed.dispatchSummaries ?? {},
      gaps: Array.isArray(parsed.gaps) ? parsed.gaps : [],
      coverage: Array.isArray(parsed.coverage) ? parsed.coverage : []
    }
  } catch {
    return null
  }
}

function readStoredWaterfallAgents(db: SqliteDatabase, snapshotId: string, revision: number): SnapshotWaterfallAgent[] {
  try {
    const rows = db
      .prepare('SELECT payload_json FROM snapshot_waterfall_agents WHERE snapshot_id = ? AND revision = ? ORDER BY ord ASC')
      .all(snapshotId, revision)
    return rows.map((r) => JSON.parse(String(r.payload_json)) as SnapshotWaterfallAgent)
  } catch {
    return []
  }
}

function readStoredWaterfallRows(
  db: SqliteDatabase,
  snapshotId: string,
  revision: number,
  dispatchId: string | null,
  agentIds: string[] | null
): SnapshotWaterfallRow[] {
  try {
    const clauses = ['snapshot_id = ?', 'revision = ?']
    const args: unknown[] = [snapshotId, revision]
    if (dispatchId !== null) {
      clauses.push('dispatch_id = ?')
      args.push(dispatchId)
    }
    if (agentIds !== null) {
      if (agentIds.length === 0) return []
      clauses.push(`agent_id IN (${agentIds.map(() => '?').join(',')})`)
      args.push(...agentIds)
    }
    const rows = db
      .prepare(`SELECT payload_json FROM snapshot_waterfall_rows WHERE ${clauses.join(' AND ')} ORDER BY ord ASC`)
      .all(...args)
    return rows.map((r) => JSON.parse(String(r.payload_json)) as SnapshotWaterfallRow)
  } catch {
    return []
  }
}

function paginateWaterfall(opts: {
  meta: SnapshotMeta
  rows: SnapshotWaterfallRow[]
  agents: SnapshotWaterfallAgent[]
  focus: SnapshotWaterfallData['focus']
  summary: SnapshotWaterfallSummary
  gaps: SnapshotTraceGap[]
  filters: SnapshotWaterfallFilters
  access: 'verified' | 'unverified'
  coverage?: SnapshotProviderCoverage[]
  input: SnapshotQueryInput
}): SnapshotQueryResponse {
  const limit = normalizeLimit(opts.input.limit)
  const offset = parseCursor(opts.input.cursor)
  const total = opts.rows.length
  const capped = opts.rows.slice(offset, offset + limit)
  const emptyData: SnapshotWaterfallData = {
    access: opts.access,
    focus: opts.focus,
    agents: opts.agents,
    rows: [],
    summary: opts.summary,
    gaps: opts.gaps,
    filters: opts.filters,
    coverage: opts.coverage ?? []
  }
  const basePage = buildPage('waterfall', limit, offset, 0, total)
  const baseBytes = jsonBytes({ meta: opts.meta, kind: 'waterfall', page: basePage, data: emptyData })
  const chosen: SnapshotWaterfallRow[] = []
  let extra = 0
  for (const row of capped) {
    const itemBytes = jsonBytes(row)
    const nextExtra = extra + (chosen.length > 0 ? 1 : 0) + itemBytes
    if (chosen.length > 0 && baseBytes + nextExtra + PAGE_BYTES_RESERVE > PANEL_RESPONSE_BUDGET_BYTES) break
    if (chosen.length === 0 && baseBytes + nextExtra + PAGE_BYTES_RESERVE > PANEL_RESPONSE_BUDGET_BYTES) {
      throw snapshotError(
        'response_too_large',
        '单条记录超过 500 KiB 响应预算，无法分页返回；请缩小范围或升级索引格式。'
      )
    }
    chosen.push(row)
    extra = nextExtra
  }
  const page = buildPage('waterfall', limit, offset, chosen.length, total)
  const response = finalizeBytes({
    meta: opts.meta,
    kind: 'waterfall',
    page,
    data: {
      access: opts.access,
      focus: opts.focus,
      agents: opts.agents,
      rows: chosen,
      summary: opts.summary,
      gaps: opts.gaps,
      filters: opts.filters,
      coverage: opts.coverage ?? []
    } satisfies SnapshotWaterfallData
  } as SnapshotQueryResponse)
  if (response.page.bytes > PANEL_RESPONSE_BUDGET_BYTES) {
    throw snapshotError('response_too_large', '单次面板响应超过 500 KiB 预算，请缩小分页大小。')
  }
  return response
}

function singleEvidenceResponse(meta: SnapshotMeta, data: SnapshotEvidenceData): SnapshotQueryResponse {
  const page = buildPage('evidence', 1, 0, 1, 1)
  const response = finalizeBytes({ meta, kind: 'evidence', page, data } as SnapshotQueryResponse)
  if (response.page.bytes > PANEL_RESPONSE_BUDGET_BYTES) {
    throw snapshotError('response_too_large', '证据响应超过 500 KiB 预算，无法返回。')
  }
  return response
}

export async function querySnapshot(
  indexDir: string,
  input: SnapshotQueryInput,
  options?: SnapshotQueryOptions
): Promise<SnapshotQueryResponse> {
  const snapshotId = typeof input?.snapshotId === 'string' ? input.snapshotId.trim() : ''
  if (!snapshotId) throw snapshotError('invalid_params', '缺少快照标识 snapshotId')
  const kind = input?.kind
  if (
    kind !== 'summary' &&
    kind !== 'tasks' &&
    kind !== 'turns' &&
    kind !== 'trace' &&
    kind !== 'waterfall' &&
    kind !== 'sequence' &&
    kind !== 'selection' &&
    kind !== 'evidence'
  ) {
    throw snapshotError('invalid_params', '查询类型必须为 summary、tasks、turns、trace、waterfall、sequence、selection 或 evidence')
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
    if (kind === 'trace') {
      const filters = normalizeTraceFilters({
        sessionId: input.sessionId,
        dispatchId: input.dispatchId,
        kinds: input.kinds,
        turnId: input.turnId,
        aroundTs: input.aroundTs,
        radiusSec: input.radiusSec,
        windowStart: input.windowStart,
        windowEnd: input.windowEnd
      })
      const trust = await verifySnapshotAccess(options, meta, snapshotId, storedRevision, { kind: 'trace', filters })
      if (!trust.verified) {
        return paginateTrace({
          meta,
          events: [],
          gaps: [{ code: trust.reason, message: trust.message }],
          filters,
          access: 'unverified',
          input
        })
      }
      const scope = meta.scope
      const storedGaps = readStoredTraceGaps(db, snapshotId, storedRevision)
      const storedCoverage = readStoredTraceCoverage(db, snapshotId, storedRevision)
      const allEvents = readStoredTraceEvents(db, snapshotId, storedRevision)
      const crossWindow =
        (filters.windowStart !== null && scope.windowStart !== null && filters.windowStart < scope.windowStart) ||
        (filters.windowEnd !== null && scope.windowEnd !== null && filters.windowEnd > scope.windowEnd)
      if (crossWindow) {
        return paginateTrace({
          meta,
          events: [],
          gaps: [...storedGaps, { code: 'cross_scope_window', message: '查询窗口超出固定范围，不返回范围外追踪事件' }],
          filters,
          access: 'verified',
          coverage: storedCoverage,
          input
        })
      }
      const sessions = readStoredTraceSessions(db, snapshotId, storedRevision)
      let anchorSession: string | null = null
      let start: number | null = filters.windowStart
      let end: number | null = filters.windowEnd
      const extraGaps: SnapshotTraceGap[] = []
      if (filters.turnId !== null || filters.aroundTs !== null) {
        const turns = filters.turnId
          ? readStoredTurns(db, snapshotId, storedRevision).map((t) => ({
              turnId: t.turnId,
              dispatchId: t.dispatchId,
              at: t.at
            }))
          : []
        const anchor = buildTraceAnchorWindow({ filters, turns, bindingSessions: sessions })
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
        if (eventTime === null) return false
        if (start !== null && eventTime < start) return false
        if (end !== null && eventTime >= end) return false
        return true
      })
      return paginateTrace({
        meta,
        events: filtered,
        gaps: [...storedGaps, ...extraGaps],
        filters: { ...filters, sessionId: effectiveSession },
        access: 'verified',
        coverage: storedCoverage,
        input
      })
    }
    if (kind === 'waterfall') {
      const filters: SnapshotWaterfallFilters = {
        dispatchId: typeof input.dispatchId === 'string' && input.dispatchId.trim() ? input.dispatchId.trim() : null,
        agentId: typeof input.agentId === 'string' && input.agentId.trim() ? input.agentId.trim() : null
      }
      const trust = await verifySnapshotAccess(options, meta, snapshotId, storedRevision, { kind: 'waterfall', filters })
      if (!trust.verified) {
        return paginateWaterfall({
          meta,
          rows: [],
          agents: [],
          focus: null,
          summary: emptyWaterfallSummary(),
          gaps: [{ code: trust.reason, message: trust.message }],
          filters,
          access: 'unverified',
          input
        })
      }
      const stored = readStoredWaterfallMeta(db, snapshotId, storedRevision)
      if (!stored) {
        return paginateWaterfall({
          meta,
          rows: [],
          agents: [],
          focus: null,
          summary: emptyWaterfallSummary(),
          gaps: [{ code: 'waterfall_not_indexed', message: '该快照版本未包含执行瀑布索引，请重新固定范围生成' }],
          filters,
          access: 'verified',
          input
        })
      }
      const allAgents = readStoredWaterfallAgents(db, snapshotId, storedRevision)
      const dispatchAgents =
        filters.dispatchId !== null ? allAgents.filter((a) => a.dispatchId === filters.dispatchId) : allAgents
      const gaps = [...stored.gaps]
      if (filters.dispatchId !== null && !(filters.dispatchId in stored.dispatchSummaries)) {
        gaps.push({
          code: 'waterfall_dispatch_not_found',
          message: '固定快照范围内未找到该派发，不返回范围外瀑布明细'
        })
        return paginateWaterfall({
          meta,
          rows: [],
          agents: [],
          focus: null,
          summary: emptyWaterfallSummary(),
          gaps,
          filters,
          access: 'verified',
          input
        })
      }
      const summary =
        filters.dispatchId !== null
          ? stored.dispatchSummaries[filters.dispatchId] ?? emptyWaterfallSummary()
          : stored.summary
      let focus: SnapshotWaterfallData['focus'] = null
      let agentFilter: string[] | null = null
      if (filters.agentId !== null) {
        const hit = allAgents.find((a) => a.agentId === filters.agentId)
        if (!hit || (filters.dispatchId !== null && hit.dispatchId !== filters.dispatchId)) {
          gaps.push({ code: 'waterfall_agent_not_found', message: '固定快照范围内未找到该 Agent' })
          agentFilter = []
        } else {
          focus = focusFromAgent(hit)
          agentFilter = [hit.agentId, ...hit.descendants]
        }
      }
      const rows = readStoredWaterfallRows(db, snapshotId, storedRevision, filters.dispatchId, agentFilter)
      return paginateWaterfall({
        meta,
        rows,
        agents: dispatchAgents,
        focus,
        summary,
        gaps,
        filters,
        access: 'verified',
        coverage: stored.coverage,
        input
      })
    }
    if (kind === 'sequence') {
      const filters = normalizeSequenceFilters({
        participantId: input.participantId,
        sessionId: input.sessionId,
        dispatchId: input.dispatchId,
        toolFamily: input.toolFamily,
        sequenceKinds: input.sequenceKinds,
        windowStart: input.windowStart,
        windowEnd: input.windowEnd
      })
      const trust = await verifySnapshotAccess(options, meta, snapshotId, storedRevision, { kind: 'sequence', filters })
      if (!trust.verified) {
        return paginateSequence({
          meta,
          participants: [],
          events: [],
          toolGroups: [],
          parallelWindows: [],
          gaps: [{ code: trust.reason, message: trust.message }],
          notes: [],
          filters,
          access: 'unverified',
          input
        })
      }
      const stored = readStoredSequence(db, snapshotId, storedRevision)
      if (!stored) {
        return paginateSequence({
          meta,
          participants: [],
          events: [],
          toolGroups: [],
          parallelWindows: [],
          gaps: [{ code: 'sequence_unavailable', message: '该快照未保存通信时序数据，请重新固定范围' }],
          notes: [],
          filters,
          access: 'verified',
          input
        })
      }
      const scope = meta.scope
      const crossWindow =
        (filters.windowStart !== null && scope.windowStart !== null && filters.windowStart < scope.windowStart) ||
        (filters.windowEnd !== null && scope.windowEnd !== null && filters.windowEnd > scope.windowEnd)
      if (crossWindow) {
        return paginateSequence({
          meta,
          participants: stored.participants,
          events: [],
          toolGroups: [],
          parallelWindows: [],
          gaps: [...stored.gaps, { code: 'cross_scope_window', message: '查询窗口超出固定范围，不返回范围外时序事件' }],
          notes: stored.notes,
          filters,
          access: 'verified',
          coverage: stored.coverage,
          input
        })
      }
      const filtered = filterSequenceEvents(stored.events, filters)
      const toolGroups = groupSuccessfulToolEvents(filtered)
      const parallelWindows = stored.parallelWindows.filter((w) => {
        if (filters.participantId !== null && !w.participantIds.includes(filters.participantId)) return false
        if (filters.dispatchId !== null && !w.dispatchIds.includes(filters.dispatchId)) return false
        if (filters.windowStart !== null && w.end <= filters.windowStart) return false
        if (filters.windowEnd !== null && w.start >= filters.windowEnd) return false
        return true
      })
      return paginateSequence({
        meta,
        participants: stored.participants,
        events: filtered,
        toolGroups,
        parallelWindows,
        gaps: stored.gaps,
        notes: stored.notes,
        filters,
        access: 'verified',
        coverage: stored.coverage,
        input
      })
    }
    if (kind === 'selection') {
      const filters = {
        dispatchId: typeof input.dispatchId === 'string' && input.dispatchId.trim() ? input.dispatchId.trim() : null,
        windowStart: typeof input.windowStart === 'number' && Number.isFinite(input.windowStart) ? input.windowStart : null,
        windowEnd: typeof input.windowEnd === 'number' && Number.isFinite(input.windowEnd) ? input.windowEnd : null,
        granularity: input.granularity === 'buckets' ? ('buckets' as const) : ('events' as const),
        bucketSec: typeof input.bucketSec === 'number' && Number.isFinite(input.bucketSec) ? input.bucketSec : null
      }
      const trust = await verifySnapshotAccess(options, meta, snapshotId, storedRevision, { kind: 'selection', filters })
      const turns = readStoredTurns(db, snapshotId, storedRevision)
      const traceEvents = trust.verified ? readStoredTraceEvents(db, snapshotId, storedRevision) : null
      const data = buildSelectionData({
        scope: meta.scope,
        asOf: meta.asOf,
        asOfIso: meta.asOfIso,
        turns,
        traceEvents,
        markersAccess: trust.verified ? 'verified' : 'unverified',
        filters
      })
      try {
        return paginateSelectionResponse(meta, data, {
          limit: normalizeLimit(input.limit),
          offset: parseCursor(input.cursor),
          budgetBytes: PANEL_RESPONSE_BUDGET_BYTES
        })
      } catch (error) {
        const err = error as Error & { code?: string }
        if (err?.code === 'response_too_large') throw snapshotError('response_too_large', err.message)
        throw error
      }
    }
    if (kind === 'evidence') {
      const maxChars = normalizeSnippetMaxChars(input.maxChars)
      const ref = typeof input.ref === 'string' ? input.ref.trim() : ''
      if (!ref) throw snapshotError('invalid_params', '证据查询缺少引用 ref')
      const selection: SnapshotEvidenceSelectionInput = input.selection ?? {
        dispatchId: input.dispatchId ?? null,
        turnId: input.turnId ?? null,
        windowStart: input.windowStart ?? null,
        windowEnd: input.windowEnd ?? null
      }
      const trust = await verifySnapshotAccess(options, meta, snapshotId, storedRevision, {
        kind: 'evidence',
        ref,
        selection
      })
      if (!trust.verified) {
        return singleEvidenceResponse(
          meta,
          denialEvidenceData(ref, 'denied', trust.reason, maxChars, [{ code: trust.reason, message: trust.message }])
        )
      }
      const binding = readStoredEvidenceBinding(db, snapshotId, storedRevision, ref)
      if (!binding) {
        return singleEvidenceResponse(meta, denialEvidenceData(ref, 'not_found', 'ref_not_found', maxChars))
      }
      if (binding.dispatchId !== null) {
        if (!meta.scope.dispatchIds.includes(binding.dispatchId)) {
          return singleEvidenceResponse(meta, denialEvidenceData(ref, 'denied', 'cross_scope_dispatch', maxChars))
        }
      } else if (binding.scopeKind !== meta.scope.kind) {
        return singleEvidenceResponse(meta, denialEvidenceData(ref, 'denied', 'cross_scope_object', maxChars))
      }
      const sessions = readStoredTraceSessions(db, snapshotId, storedRevision)
      if (!sessions.some((s) => s.sessionId === binding.sessionId)) {
        return singleEvidenceResponse(meta, denialEvidenceData(ref, 'denied', 'cross_scope_session', maxChars))
      }
      const match = selectionMatchesBinding({
        binding,
        selection,
        scope: meta.scope,
        requestWindowStart: input.windowStart,
        requestWindowEnd: input.windowEnd,
        requestDispatchId: input.dispatchId
      })
      if (!match.ok) {
        return singleEvidenceResponse(meta, denialEvidenceData(ref, 'denied', match.reason, maxChars))
      }
      const includeBinding = true
      const unreadable = (reason: string): SnapshotQueryResponse =>
        singleEvidenceResponse(
          meta,
          evidenceDataForMeta({
            binding,
            status: 'unavailable',
            reason,
            snippet: null,
            gaps: [{ code: 'evidence_source_unavailable', message: '来源不可读，保留已知事件数值与缺口，不返回原始片段', sessionId: binding.sessionId, dispatchId: binding.dispatchId }],
            maxChars,
            includeBinding
          })
        )
      if (!options?.readTraceSources) {
        return unreadable('source_reader_unavailable')
      }
      const sources = options.readTraceSources([binding.sessionId])
      const source = sources.get(binding.sessionId)
      if (!source || !source.available || source.files.length === 0) {
        return unreadable(source?.reason ?? 'source_unavailable')
      }
      if (source.version !== binding.sourceVersion) {
        return singleEvidenceResponse(
          meta,
          evidenceDataForMeta({
            binding,
            status: 'expired',
            reason: 'source_changed',
            snippet: null,
            gaps: [{ code: 'evidence_expired', message: '来源版本已变化，旧引用失效，不返回片段；已知事件数值保留', sessionId: binding.sessionId, dispatchId: binding.dispatchId }],
            maxChars,
            includeBinding
          })
        )
      }
      const snippetResult = extractEvidenceSnippet({
        files: source.files,
        fileIndex: binding.fileIndex,
        fileVersion: binding.fileVersion,
        lineStart: binding.lineStart,
        lineEnd: binding.lineEnd,
        maxChars
      })
      if (!snippetResult.ok) {
        const data =
          snippetResult.status === 'expired'
            ? evidenceDataForMeta({
                binding,
                status: 'expired',
                reason: snippetResult.reason,
                snippet: null,
                gaps: [{ code: 'evidence_expired', message: '来源内容与固定版本不一致，旧引用失效，不返回片段；已知事件数值保留', sessionId: binding.sessionId, dispatchId: binding.dispatchId }],
                maxChars,
                includeBinding
              })
            : evidenceDataForMeta({
                binding,
                status: 'unavailable',
                reason: snippetResult.reason,
                snippet: null,
                gaps: [{ code: 'evidence_source_unavailable', message: '来源文件不可读，保留已知事件数值与缺口，不返回片段', sessionId: binding.sessionId, dispatchId: binding.dispatchId }],
                maxChars,
                includeBinding
              })
        return singleEvidenceResponse(meta, data)
      }
      return singleEvidenceResponse(
        meta,
        evidenceDataForMeta({
          binding,
          status: 'ok',
          reason: 'ok',
          snippet: snippetResult.snippet,
          gaps: [],
          maxChars,
          includeBinding
        })
      )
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
      db.exec(
        'DELETE FROM snapshot_turns; DELETE FROM snapshot_tasks; DELETE FROM snapshots; DELETE FROM snapshot_trace; DELETE FROM snapshot_trace_gaps; DELETE FROM snapshot_evidence; DELETE FROM snapshot_trace_sessions; DELETE FROM snapshot_trace_coverage; DELETE FROM snapshot_waterfall_agents; DELETE FROM snapshot_waterfall_rows; DELETE FROM snapshot_waterfall_meta; DELETE FROM snapshot_sequence;'
      )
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
