// Fast-track read-only orchestration.db loader, Host API snapshot reader,
// local git HEAD SHA probe, and debounced WAL watcher.

import { execFile } from 'node:child_process'
import { existsSync, watch, type FSWatcher } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { RunOption, DispatchAttribution, ItemCoverage } from './protocol.ts'
import type { SessionLocation } from './discovery.ts'

export type SqliteRow = Record<string, unknown>
export type SqliteStatement = {
  all(...params: unknown[]): SqliteRow[]
  get(...params: unknown[]): SqliteRow | undefined
  run(...params: unknown[]): unknown
}
export type SqliteDatabase = {
  prepare(sql: string): SqliteStatement
  exec(sql: string): void
  close(): void
}
export type SqliteModule = {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase
}

export type LocalRunRecord = {
  id: string
  objective: string
  coordinatorSessionId: string | null
  createdAt: string | null
  updatedAt: string | null
}

export type LocalTaskRecord = {
  id: string
  runId: string
  readyAt?: number | null
  parentId: string | null
  title: string
  status: string
  deps: string[]
  specHint: string
  resultPrNumbers: number[]
  createdAt: string | null
  completedAt: string | null
  /** 可选：该任务用量样本生成时的统计规则版本；缺省按当前版本处理。 */
  statsVersion?: string | null
}

export type LocalDispatchRecord = {
  attribution?: DispatchAttribution
  originRef?: string | null
  creatorDispatchId?: string | null
  dispatchId: string
  taskId: string
  runId: string
  assigneeSessionId: string
  creatorSessionId: string | null
  status: string
  dispatchedAt: string | null
  completedAt: string | null
  startTs: number | null
  endTs: number | null
  retryOfDispatchId: string | null
  followUpOfDispatchId: string | null
  worktreeId: string | null
  worktreeName: string | null
  terminalHandle: string | null
  dockModel: string | null
  lastFailure: string
}

export type LocalRunsBundle = {
  hasOriginColumn?: boolean
  coverage?: ItemCoverage
  bySpec?: Map<string, LocalRunsBundle>
  mixedRuns?: Set<string>
  available: boolean
  note: string
  runs: Map<string, LocalRunRecord>
  tasksByRun: Map<string, LocalTaskRecord[]>
  dispatchesByRun: Map<string, LocalDispatchRecord[]>
  dispatchesByTask: Map<string, LocalDispatchRecord[]>
  allDispatches: LocalDispatchRecord[]
  boundTerminalByDispatch: Map<string, { terminalHandle: string; paneKey: string }>
}

export type LocalTaskDetailRaw = {
  runId: string
  taskId: string
  title: string
  status: string
  spec: string
  resultSubject: string
  resultBody: string
  dispatches: LocalDispatchRecord[]
}

export type HostWorkspaceEntry = {
  id: string
  name: string
  kind: 'worktree' | 'folder'
  path: string // Kept strictly in worker memory, never serialized to IPC
  branch: string | null
  state: string | null
  terminalCount: number
}

export type HostAgentEntry = {
  terminalId: string | null
  workspaceId: string | null
  title: string | null
  agent: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  sessionId: string | null
  taskTitle: string | null
}

export type HostSnapshot = {
  workspaces: HostWorkspaceEntry[]
  agents: HostAgentEntry[]
  workspaceAvailable: boolean
  agentAvailable: boolean
  note: string
}

export function getSqliteModule(): SqliteModule | null {
  try {
    const getBuiltin = process.getBuiltinModule
    if (typeof getBuiltin !== 'function') return null
    const mod = getBuiltin('node:sqlite') as SqliteModule | undefined
    return mod && typeof mod.DatabaseSync === 'function' ? mod : null
  } catch {
    return null
  }
}

export function resolveOrcaAppDir(override?: string): string {
  if (override) return override
  const home = homedir()
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', 'orca')
  if (process.platform === 'win32') return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'orca')
  return join(home, '.config', 'orca')
}

import { sanitizeText } from './textSanitize.mjs'
export { sanitizeText } from './textSanitize.mjs'

export function parseTsSec(v: unknown): number | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v > 1e12 ? v / 1000 : v
  }
  let s = String(v).trim()
  if (!s) return null
  s = s.replace('Z', '+00:00')
  if (s.includes(' ') && !s.includes('T')) s = s.replace(' ', 'T')
  if (!/[+-]\d{2}:?\d{2}$/.test(s)) s += '+00:00'
  const ms = Date.parse(s)
  return Number.isFinite(ms) ? ms / 1000 : null
}

function parseDeps(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === 'string')
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function parseWorktreeName(wid: unknown): string | null {
  if (typeof wid !== 'string' || !wid) return null
  const idx = wid.lastIndexOf('/')
  return idx >= 0 ? wid.slice(idx + 1) : wid
}

function extractPrNumbersFromText(text: string): number[] {
  const out = new Set<number>()
  for (const m of text.matchAll(/\/pull\/(\d+)\b/g)) {
    const n = Number(m[1])
    if (Number.isInteger(n) && n > 0) out.add(n)
  }
  for (const m of text.matchAll(/\bPR\s*#(\d+)\b/gi)) {
    const n = Number(m[1])
    if (Number.isInteger(n) && n > 0) out.add(n)
  }
  return [...out]
}

export function parseResultSummary(raw: unknown): { subject: string; body: string } {
  if (!raw) return { subject: '', body: '' }
  const str = String(raw)
  try {
    const obj = JSON.parse(str) as Record<string, unknown>
    if (obj && typeof obj === 'object') {
      const subj = typeof obj.subject === 'string' ? obj.subject : typeof obj.outcome === 'string' ? obj.outcome : ''
      const body = typeof obj.body === 'string' ? obj.body : typeof obj.summary === 'string' ? obj.summary : ''
      return { subject: sanitizeText(subj, 220), body: sanitizeText(body, 1800) }
    }
  } catch {
    // Plain text fallback
  }
  const clean = sanitizeText(str, 1800)
  return { subject: clean.split('\n')[0]?.slice(0, 180) ?? '', body: clean }
}

export function openReadOnlyDb(dbPath: string): SqliteDatabase | null {
  const mod = getSqliteModule()
  if (!mod || !existsSync(dbPath)) return null
  try {
    return new mod.DatabaseSync(dbPath, { readOnly: true })
  } catch {
    return null
  }
}

export function getDbFingerprint(dbPath: string): string | null {
  const conn = openReadOnlyDb(dbPath)
  if (!conn) return null
  try {
    const r = conn.prepare('SELECT COUNT(*) AS c, MAX(updated_at) AS u FROM runs').get()
    const t = conn.prepare('SELECT COUNT(*) AS c, MAX(rowid) AS m, MAX(completed_at) AS u FROM tasks').get()
    const d = conn.prepare('SELECT COUNT(*) AS c, MAX(rowid) AS m, MAX(completed_at) AS u FROM dispatch_contexts').get()
    const w = conn.prepare('SELECT COUNT(*) AS c, MAX(updated_at) AS u FROM worker_dispatches').get()
    return [
      r?.c ?? 0, r?.u ?? '',
      t?.c ?? 0, t?.m ?? 0, t?.u ?? '',
      d?.c ?? 0, d?.m ?? 0, d?.u ?? '',
      w?.c ?? 0, w?.u ?? ''
    ].join('|')
  } catch {
    return null
  } finally {
    conn.close()
  }
}

function tableHasColumn(conn: SqliteDatabase, table: string, column: string): boolean {
  try {
    const rows = conn.prepare(`PRAGMA table_info(${table})`).all()
    return rows.some((r) => String(r.name ?? '') === column)
  } catch {
    return false
  }
}

function validCoordinatorExpr(hasGeneration: boolean): string {
  if (!hasGeneration) return 'r.coordinator_orca_session_id'
  return `CASE WHEN r.coordinator_orca_session_id IS NOT NULL AND (
            r.coordinator_orca_session_id_generation IS NULL OR r.consumer_generation IS NULL OR
            r.coordinator_orca_session_id_generation = r.consumer_generation)
          THEN r.coordinator_orca_session_id ELSE NULL END`
}

export function listRunsSummary(dbPath: string): RunOption[] {
  const conn = openReadOnlyDb(dbPath)
  if (!conn) return []
  try {
    const hasGen =
      tableHasColumn(conn, 'runs', 'coordinator_orca_session_id_generation') &&
      tableHasColumn(conn, 'runs', 'consumer_generation')
    const coordExpr = validCoordinatorExpr(hasGen)
    const rows = conn
      .prepare(
        `SELECT r.id, r.objective, ${coordExpr} AS coordinator_orca_session_id, r.created_at, r.updated_at,
                (SELECT COUNT(*) FROM tasks t WHERE t.run_id = r.id) AS task_count,
                (SELECT COUNT(*) FROM dispatch_contexts dc WHERE dc.run_id = r.id) AS dispatch_count
         FROM runs r
         WHERE r.id != 'run_unbound'
         ORDER BY r.updated_at DESC`
      )
      .all()
    return rows.map((row) => ({
      id: String(row.id),
      objective: sanitizeText(row.objective ?? row.id, 160),
      taskCount: Number(row.task_count ?? 0),
      dispatchCount: Number(row.dispatch_count ?? 0),
      createdAt: typeof row.created_at === 'string' ? row.created_at : null,
      updatedAt: typeof row.updated_at === 'string' ? row.updated_at : null,
      coordinatorSessionId: typeof row.coordinator_orca_session_id === 'string' ? row.coordinator_orca_session_id : null
    }))
  } catch {
    return []
  } finally {
    conn.close()
  }
}

export function findRunIdsByDispatchIds(dbPath: string, dispatchIds: string[]): string[] {
  const unique = [...new Set(dispatchIds.filter(Boolean))]
  if (unique.length === 0) return []
  const conn = openReadOnlyDb(dbPath)
  if (!conn) return []
  const found = new Set<string>()
  try {
    for (let i = 0; i < unique.length; i += 200) {
      const chunk = unique.slice(i, i + 200)
      const ph = chunk.map(() => '?').join(',')
      const rows = conn
        .prepare(`SELECT DISTINCT run_id FROM dispatch_contexts WHERE id IN (${ph})`)
        .all(...chunk)
      for (const r of rows) {
        if (typeof r.run_id === 'string' && r.run_id) found.add(r.run_id)
      }
    }
  } catch {
    return []
  } finally {
    conn.close()
  }
  return [...found]
}

// A follow-up may have an origin without its own Item link. Index all origins once per discovery.
export function itemRuns(dbPath: string): Map<string, string[]> {
  const out = new Map<string, string[]>()
  const db = openReadOnlyDb(dbPath)
  if (!db) return out
  try {
    if (!tableHasColumn(db, 'dispatch_contexts', 'origin_ref')) return out
    const rows = db.prepare(
      "SELECT DISTINCT origin_ref, run_id FROM dispatch_contexts WHERE origin_ref GLOB 'bot-item:*' AND run_id != 'run_unbound'"
    ).all()
    for (const row of rows) {
      const uid = String(row.origin_ref).slice('bot-item:'.length)
      const ids = out.get(uid) ?? []
      ids.push(String(row.run_id))
      out.set(uid, ids)
    }
  } finally {
    db.close()
  }
  return out
}

function mapDispatchRow(row: SqliteRow): LocalDispatchRecord {
  const dispatchedAt = typeof row.dispatched_at === 'string' ? row.dispatched_at : null
  const completedAt = typeof row.completed_at === 'string' ? row.completed_at : null
  return {
    originRef: typeof row.origin_ref === 'string' ? row.origin_ref : null,
    creatorDispatchId: typeof row.creator_dispatch_id === 'string' ? row.creator_dispatch_id : null,
    dispatchId: String(row.dispatch_id ?? row.id ?? ''),
    taskId: String(row.task_id ?? ''),
    runId: String(row.run_id ?? ''),
    assigneeSessionId: typeof row.assignee_orca_session_id === 'string' ? row.assignee_orca_session_id : '',
    creatorSessionId: typeof row.creator_orca_session_id === 'string' ? row.creator_orca_session_id : null,
    status: String(row.status ?? 'pending'),
    dispatchedAt,
    completedAt,
    startTs: parseTsSec(dispatchedAt),
    endTs: parseTsSec(completedAt),
    retryOfDispatchId: typeof row.retry_of_dispatch_id === 'string' ? row.retry_of_dispatch_id : null,
    followUpOfDispatchId: typeof row.follow_up_of_dispatch_id === 'string' ? row.follow_up_of_dispatch_id : null,
    worktreeId: typeof row.worktree_id === 'string' ? row.worktree_id : null,
    worktreeName: parseWorktreeName(row.worktree_id),
    terminalHandle: typeof row.agent_terminal_handle === 'string' ? row.agent_terminal_handle : null,
    dockModel: typeof row.dock_model === 'string' ? row.dock_model : null,
    lastFailure: sanitizeText(row.last_failure ?? row.last_error ?? '', 300)
  }
}

export function loadRunsBundle(dbPath: string, runIds: string[]): LocalRunsBundle {
  const out: LocalRunsBundle = {
    available: false,
    note: '',
    runs: new Map(),
    tasksByRun: new Map(),
    dispatchesByRun: new Map(),
    dispatchesByTask: new Map(),
    allDispatches: [],
    boundTerminalByDispatch: new Map()
  }

  const uniqueIds = [...new Set(runIds.filter((id) => Boolean(id) && id !== 'run_unbound'))]
  const conn = openReadOnlyDb(dbPath)
  if (!conn) {
    out.note = existsSync(dbPath) ? '缺少 node:sqlite 只读接口' : '未发现本机 orchestration.db'
    return out
  }

  out.available = true
  if (uniqueIds.length === 0) {
    out.note = '无可查询的目标 Run'
    conn.close()
    return out
  }

  try {
    for (let i = 0; i < uniqueIds.length; i += 100) {
      const chunk = uniqueIds.slice(i, i + 100)
      const ph = chunk.map(() => '?').join(',')

      const hasGen =
        tableHasColumn(conn, 'runs', 'coordinator_orca_session_id_generation') &&
        tableHasColumn(conn, 'runs', 'consumer_generation')
      const coordExpr = validCoordinatorExpr(hasGen)
      const runRows = conn
        .prepare(
          `SELECT r.id, r.objective, ${coordExpr} AS coordinator_orca_session_id, r.created_at, r.updated_at
           FROM runs r WHERE r.id IN (${ph})`
        )
        .all(...chunk)
      for (const r of runRows) {
        const id = String(r.id)
        out.runs.set(id, {
          id,
          objective: sanitizeText(r.objective ?? id, 200),
          coordinatorSessionId: typeof r.coordinator_orca_session_id === 'string' ? r.coordinator_orca_session_id : null,
          createdAt: typeof r.created_at === 'string' ? r.created_at : null,
          updatedAt: typeof r.updated_at === 'string' ? r.updated_at : null
        })
      }

      const readyColumn = tableHasColumn(conn, 'tasks', 'ready_at') ? 'ready_at' : 'NULL'
      const taskRows = conn
        .prepare(
          `SELECT id, run_id, parent_id, task_title, display_name, substr(spec, 1, 600) AS spec_hint,
                  status, deps, substr(result, 1, 1200) AS result_hint, created_at, completed_at, ${readyColumn} AS ready_at
           FROM tasks WHERE run_id IN (${ph}) ORDER BY created_at ASC`
        )
        .all(...chunk)
      for (const t of taskRows) {
        const runId = String(t.run_id)
        const title = sanitizeText(t.task_title ?? t.display_name ?? t.id, 220)
        const specHint = typeof t.spec_hint === 'string' ? t.spec_hint : ''
        const resultHint = typeof t.result_hint === 'string' ? t.result_hint : ''
        const rec: LocalTaskRecord = {
          id: String(t.id),
          runId,
          readyAt: parseTsSec(t.ready_at),
          parentId: typeof t.parent_id === 'string' ? t.parent_id : null,
          title,
          status: String(t.status ?? 'pending'),
          deps: parseDeps(t.deps),
          specHint,
          resultPrNumbers: extractPrNumbersFromText(`${title}\n${specHint}\n${resultHint}`),
          createdAt: typeof t.created_at === 'string' ? t.created_at : null,
          completedAt: typeof t.completed_at === 'string' ? t.completed_at : null
        }
        const arr = out.tasksByRun.get(runId) ?? []
        arr.push(rec)
        out.tasksByRun.set(runId, arr)
      }

      out.hasOriginColumn = tableHasColumn(conn, 'dispatch_contexts', 'origin_ref')
      const origin = out.hasOriginColumn ? 'dc.origin_ref' : 'NULL'
      const creator = tableHasColumn(conn, 'dispatch_contexts', 'creator_dispatch_id') ? 'dc.creator_dispatch_id' : 'NULL'
      const dispRows = conn
        .prepare(
          `SELECT dc.id AS dispatch_id, dc.task_id, dc.run_id, dc.assignee_orca_session_id,
                  ${origin} AS origin_ref, ${creator} AS creator_dispatch_id,
                  dc.creator_orca_session_id, dc.status, dc.dispatched_at, dc.completed_at,
                  dc.retry_of_dispatch_id, dc.follow_up_of_dispatch_id,
                  wd.worktree_id, wd.agent_terminal_handle, wd.last_error,
                  dc.last_failure, wdf.model AS dock_model
           FROM dispatch_contexts dc
           LEFT JOIN worker_dispatches wd ON wd.dispatch_id = dc.id
           LEFT JOIN worker_dock_facts wdf ON wdf.dispatch_id = dc.id
           WHERE dc.run_id IN (${ph})
           ORDER BY dc.dispatched_at ASC`
        )
        .all(...chunk)

      const seenDispIds = new Set<string>()
      const dispIdsForTerms: string[] = []
      for (const dr of dispRows) {
        const rec = mapDispatchRow(dr)
        if (!rec.dispatchId || seenDispIds.has(rec.dispatchId)) continue
        seenDispIds.add(rec.dispatchId)
        dispIdsForTerms.push(rec.dispatchId)
        out.allDispatches.push(rec)
        const rArr = out.dispatchesByRun.get(rec.runId) ?? []
        rArr.push(rec)
        out.dispatchesByRun.set(rec.runId, rArr)
        const tArr = out.dispatchesByTask.get(rec.taskId) ?? []
        tArr.push(rec)
        out.dispatchesByTask.set(rec.taskId, tArr)
      }

      for (let j = 0; j < dispIdsForTerms.length; j += 200) {
        const dChunk = dispIdsForTerms.slice(j, j + 200)
        const dph = dChunk.map(() => '?').join(',')
        const termRows = conn
          .prepare(
            `SELECT terminal_handle, dispatch_id, pane_key
             FROM worker_bound_terminals WHERE dispatch_id IN (${dph})`
          )
          .all(...dChunk)
        for (const tr of termRows) {
          const did = String(tr.dispatch_id ?? '')
          const handle = String(tr.terminal_handle ?? '')
          if (did && handle && !out.boundTerminalByDispatch.has(did)) {
            out.boundTerminalByDispatch.set(did, {
              terminalHandle: handle,
              paneKey: String(tr.pane_key ?? '')
            })
          }
        }
      }
    }
    out.note = `只读加载 ${out.runs.size} 个 Run / ${out.allDispatches.length} 条 Dispatch`
  } catch (err) {
    out.note = `SQLite 查询失败：${err instanceof Error ? err.message : 'unknown'}`
  } finally {
    conn.close()
  }

  return out
}

/**
 * Loads every dispatch that references any of the given sessions, across all Runs.
 * Attribution must see the complete related set so narrowing the visible scope
 * (single Run, task or dispatch) never turns a shared session into an exclusive one.
 */
export function loadRelatedDispatchesBySessions(dbPath: string, sessionIds: string[]): LocalDispatchRecord[] {
  const unique = [...new Set(sessionIds.filter(Boolean))]
  if (unique.length === 0) return []
  const conn = openReadOnlyDb(dbPath)
  if (!conn) return []
  const out: LocalDispatchRecord[] = []
  const seen = new Set<string>()
  try {
    for (let i = 0; i < unique.length; i += 200) {
      const chunk = unique.slice(i, i + 200)
      const ph = chunk.map(() => '?').join(',')
      const rows = conn
        .prepare(
          `SELECT dc.id AS dispatch_id, dc.task_id, dc.run_id, dc.assignee_orca_session_id,
                  dc.creator_orca_session_id, dc.status, dc.dispatched_at, dc.completed_at,
                  dc.retry_of_dispatch_id, dc.follow_up_of_dispatch_id,
                  wd.worktree_id, wd.agent_terminal_handle, wd.last_error,
                  dc.last_failure, wdf.model AS dock_model
           FROM dispatch_contexts dc
           LEFT JOIN worker_dispatches wd ON wd.dispatch_id = dc.id
           LEFT JOIN worker_dock_facts wdf ON wdf.dispatch_id = dc.id
           WHERE dc.assignee_orca_session_id IN (${ph})
           ORDER BY dc.dispatched_at ASC`
        )
        .all(...chunk)
      for (const dr of rows) {
        const rec = mapDispatchRow(dr)
        if (!rec.dispatchId || seen.has(rec.dispatchId)) continue
        seen.add(rec.dispatchId)
        out.push(rec)
      }
    }
  } catch {
    // return whatever was loaded
  } finally {
    conn.close()
  }
  return out
}

export function loadTaskDetailRaw(dbPath: string, runId: string, taskId: string): LocalTaskDetailRaw | null {
  const conn = openReadOnlyDb(dbPath)
  if (!conn) return null
  try {
    const t = conn
      .prepare(
        `SELECT id, run_id, task_title, display_name, spec, status, result
         FROM tasks WHERE run_id = ? AND id = ?`
      )
      .get(runId, taskId)
    if (!t) return null

    const dispRows = conn
      .prepare(
        `SELECT dc.id AS dispatch_id, dc.task_id, dc.run_id, dc.assignee_orca_session_id,
                dc.creator_orca_session_id, dc.status, dc.dispatched_at, dc.completed_at,
                dc.retry_of_dispatch_id, dc.follow_up_of_dispatch_id,
                wd.worktree_id, wd.agent_terminal_handle, wd.last_error,
                dc.last_failure, wdf.model AS dock_model
         FROM dispatch_contexts dc
         LEFT JOIN worker_dispatches wd ON wd.dispatch_id = dc.id
         LEFT JOIN worker_dock_facts wdf ON wdf.dispatch_id = dc.id
         WHERE dc.run_id = ? AND dc.task_id = ?
         ORDER BY dc.dispatched_at ASC`
      )
      .all(runId, taskId)

    const { subject, body } = parseResultSummary(t.result)
    return {
      runId: String(t.run_id),
      taskId: String(t.id),
      title: sanitizeText(t.task_title ?? t.display_name ?? t.id, 240),
      status: String(t.status ?? 'pending'),
      spec: sanitizeText(t.spec ?? '', 2400),
      resultSubject: subject,
      resultBody: body,
      dispatches: dispRows.map(mapDispatchRow)
    }
  } catch {
    return null
  } finally {
    conn.close()
  }
}

export async function queryHostSnapshot(orca: OrcaWorkerApi): Promise<HostSnapshot> {
  const snap: HostSnapshot = {
    workspaces: [],
    agents: [],
    workspaceAvailable: false,
    agentAvailable: false,
    note: ''
  }
  const notes: string[] = []

  if (orca.host.has('workspace.list')) {
    try {
      const wsRes = await orca.host.call('workspace.list', { includeStatus: true })
      snap.workspaceAvailable = true
      snap.workspaces = wsRes.workspaces.map((w) => ({
        id: w.id,
        name: w.name,
        kind: w.kind,
        path: w.path,
        branch: w.branch ? w.branch.replace(/^refs\/heads\//, '') : null,
        state: w.status?.state ?? null,
        terminalCount: w.status?.terminalCount ?? 0
      }))
      notes.push(`工作区 ${snap.workspaces.length}`)
    } catch {
      notes.push('workspace.list 不可用')
    }
  }

  if (orca.host.has('agents.list')) {
    try {
      const focused = await orca.host.call('agents.list')
      snap.agentAvailable = true
      for (const a of focused.agents) {
        snap.agents.push({
          terminalId: a.terminalId ?? null,
          workspaceId: null,
          title: a.title ?? null,
          agent: a.agent ?? null,
          state: a.state,
          sessionId: a.sessionId ?? null,
          taskTitle: a.task?.title ?? null
        })
      }
      // Best-effort probe of up to 12 active worktrees (host API >= 1.10)
      const activeWorktrees = snap.workspaces
        .filter((w) => w.kind === 'worktree' && (w.state === 'working' || w.state === 'permission' || w.state === 'active'))
        .slice(0, 12)
      const seenTerms = new Set(snap.agents.map((a) => a.terminalId).filter(Boolean))
      for (const wt of activeWorktrees) {
        try {
          const wtRes = await orca.host.call('agents.list', { workspaceId: wt.id })
          for (const a of wtRes.agents) {
            if (a.terminalId && seenTerms.has(a.terminalId)) continue
            if (a.terminalId) seenTerms.add(a.terminalId)
            snap.agents.push({
              terminalId: a.terminalId ?? null,
              workspaceId: wt.id,
              title: a.title ?? null,
              agent: a.agent ?? null,
              state: a.state,
              sessionId: a.sessionId ?? null,
              taskTitle: a.task?.title ?? null
            })
          }
        } catch {
          // Older host API without workspaceId param — ignore gracefully
          break
        }
      }
      notes.push(`Agent ${snap.agents.length}`)
    } catch {
      notes.push('agents.list 不可用')
    }
  }

  snap.note = notes.join(' · ') || '宿主只读状态不可用'
  return snap
}

export type GitShaRunner = (repoPath: string) => Promise<string | null>

function defaultGitRevParse(repoPath: string): Promise<string | null> {
  if (!repoPath || !existsSync(repoPath)) return Promise.resolve(null)
  return new Promise((done) => {
    execFile('git', ['-C', repoPath, 'rev-parse', 'HEAD'], { timeout: 2500, maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err || !stdout) {
        done(null)
        return
      }
      const sha = stdout.trim()
      done(/^[0-9a-f]{7,40}$/i.test(sha) ? sha : null)
    })
  })
}

export async function readLocalHeadShas(
  workspaces: HostWorkspaceEntry[],
  targetBranches: Set<string>,
  gitRunner: GitShaRunner = defaultGitRevParse
): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  const jobs: Array<{ branch: string; path: string }> = []
  const seen = new Set<string>()
  for (const ws of workspaces) {
    if (!ws.branch || !ws.path || seen.has(ws.branch)) continue
    if (!targetBranches.has(ws.branch)) continue
    seen.add(ws.branch)
    jobs.push({ branch: ws.branch, path: ws.path })
  }

  const concurrency = 6
  let idx = 0
  async function worker() {
    while (idx < jobs.length) {
      const job = jobs[idx++]
      const sha = await gitRunner(job.path)
      if (sha) result.set(job.branch, sha)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()))
  return result
}

export type RunSpecSignals = {
  runId: string
  objective: string
  taskCount: number
  taskTexts: string[]
  taskStatuses: string[]
  dispatchWorktreeIds: string[]
  dispatchRepoIds: string[]
}

export function loadRunSpecSignals(dbPath: string, runIds: string[]): Map<string, RunSpecSignals> {
  const out = new Map<string, RunSpecSignals>()
  const unique = [...new Set(runIds.filter(Boolean))]
  const conn = openReadOnlyDb(dbPath)
  if (!conn) return out
  try {
    for (let i = 0; i < unique.length; i += 100) {
      const chunk = unique.slice(i, i + 100)
      const ph = chunk.map(() => '?').join(',')
      const runRows = conn.prepare(`SELECT id, objective FROM runs WHERE id IN (${ph})`).all(...chunk)
      for (const r of runRows) {
        const id = String(r.id)
        out.set(id, {
          runId: id,
          objective: String(r.objective ?? ''),
          taskCount: 0,
          taskTexts: [],
          taskStatuses: [],
          dispatchWorktreeIds: [],
          dispatchRepoIds: []
        })
      }
      const taskRows = conn
        .prepare(
          `SELECT run_id, task_title, display_name, substr(spec, 1, 4000) AS spec_hint,
                  substr(result, 1, 1200) AS result_hint, status
           FROM tasks WHERE run_id IN (${ph}) ORDER BY created_at ASC`
        )
        .all(...chunk)
      for (const t of taskRows) {
        const rec = out.get(String(t.run_id))
        if (!rec) continue
        rec.taskCount++
        const title = String(t.task_title ?? t.display_name ?? '')
        rec.taskTexts.push(`${title}\n${String(t.spec_hint ?? '')}\n${String(t.result_hint ?? '')}`)
        rec.taskStatuses.push(String(t.status ?? 'pending'))
      }
      const dispRows = conn
        .prepare(
          `SELECT DISTINCT dc.run_id, wd.worktree_id
           FROM dispatch_contexts dc
           LEFT JOIN worker_dispatches wd ON wd.dispatch_id = dc.id
           WHERE dc.run_id IN (${ph}) AND wd.worktree_id IS NOT NULL`
        )
        .all(...chunk)
      for (const d of dispRows) {
        const rec = out.get(String(d.run_id))
        const wid = typeof d.worktree_id === 'string' ? d.worktree_id : ''
        if (!rec || !wid) continue
        if (!rec.dispatchWorktreeIds.includes(wid)) rec.dispatchWorktreeIds.push(wid)
        const repoId = !wid.startsWith('folder:') && wid.includes('::') ? wid.slice(0, wid.indexOf('::')) : ''
        if (repoId && !rec.dispatchRepoIds.includes(repoId)) rec.dispatchRepoIds.push(repoId)
      }
    }
  } catch {
    // tolerate partial/legacy schemas
  } finally {
    conn.close()
  }
  return out
}

export function lookupSessionLocations(
  orchDbPath: string,
  sessionIds: string[]
): Map<string, SessionLocation> {
  const out = new Map<string, SessionLocation>()
  const unique = [...new Set(sessionIds.filter(Boolean))]
  if (unique.length === 0) return out
  const sessionDbPath = join(dirname(orchDbPath), 'agent-session-domain.db')
  const conn = openReadOnlyDb(sessionDbPath)
  if (!conn) return out
  try {
    for (let i = 0; i < unique.length; i += 200) {
      const chunk = unique.slice(i, i + 200)
      const ph = chunk.map(() => '?').join(',')
      const rows = conn
        .prepare(`SELECT session_id, record_json FROM agent_session_records WHERE session_id IN (${ph})`)
        .all(...chunk)
      for (const r of rows) {
        const sid = String(r.session_id ?? '')
        if (!sid || typeof r.record_json !== 'string') continue
        try {
          const rec = JSON.parse(r.record_json) as Record<string, unknown>
          const loc = rec.location && typeof rec.location === 'object' ? (rec.location as Record<string, unknown>) : {}
          out.set(sid, {
            workspaceId: typeof loc.workspaceId === 'string' ? loc.workspaceId : null,
            workspaceKind: typeof loc.workspaceKind === 'string' ? loc.workspaceKind : null,
            launchDirectory: typeof rec.launchDirectory === 'string' ? rec.launchDirectory : null,
            provider: typeof rec.provider === 'string' ? rec.provider : null
          })
        } catch {
          // ignore malformed record
        }
      }
    }
  } catch {
    // ignore
  } finally {
    conn.close()
  }
  return out
}

const WATCHED_FILES = new Set(['orchestration.db', 'orchestration.db-wal', 'orchestration.db-shm'])

export class LocalFastTrackWatcher {
  private readonly dirPath: string
  private readonly debounceMs: number
  private readonly onTrigger: () => void
  private watcher: FSWatcher | null = null
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(dirPath: string, onTrigger: () => void, debounceMs = 1500) {
    this.dirPath = dirPath
    this.onTrigger = onTrigger
    this.debounceMs = debounceMs
  }

  start(): void {
    if (this.watcher) return
    if (!existsSync(this.dirPath)) return
    try {
      this.watcher = watch(this.dirPath, { persistent: false }, (_eventType, filename) => {
        if (filename && !WATCHED_FILES.has(String(filename))) return
        this.schedule()
      })
    } catch {
      this.watcher = null
    }
  }

  triggerNow(): void {
    this.schedule()
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.onTrigger()
    }, this.debounceMs)
  }

  isWatching(): boolean {
    return this.watcher !== null
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.watcher) {
      try {
        this.watcher.close()
      } catch {
        // ignore
      }
      this.watcher = null
    }
  }
}
