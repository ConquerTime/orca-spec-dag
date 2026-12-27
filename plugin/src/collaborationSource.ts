import { openReadOnlyDb, parseTsSec, type LocalRunsBundle } from './localOrchestration.ts'
import type { Thread } from './collaboration.ts'

// Project denominator includes work dispatched outside the currently linked Runs.
export function projectRuns(path: string, project: string) {
  const db = openReadOnlyDb(path)
  if (!db) return null
  try {
    return db
      .prepare(
        `SELECT DISTINCT dc.run_id FROM worker_dispatches wd
      JOIN dispatch_contexts dc ON dc.id=wd.dispatch_id
      WHERE instr(wd.worktree_id,?)=1`
      )
      .all(project + '::')
      .map((r) => String(r.run_id))
  } catch {
    return null
  } finally {
    db.close()
  }
}

export function readThreads(path: string, runs: string[]): Thread[] | null {
  const db = openReadOnlyDb(path)
  if (!db) return null
  try {
    const result: Thread[] = []
    const columns = new Set(
      db
        .prepare('PRAGMA table_info(question_threads)')
        .all()
        .map((c) => String(c.name))
    )
    const block =
      columns.has('blocked_at') && columns.has('unblocked_at')
        ? 'blocked_at,unblocked_at'
        : 'NULL AS blocked_at,NULL AS unblocked_at'
    const query = db.prepare(`SELECT message_id,run_id,dispatch_id,created_at,answered_at,closed_at,status,${block}
      FROM question_threads WHERE run_id=? AND dispatch_id IS NOT NULL`)
    for (const run of runs)
      for (const q of query.all(run)) {
        const created = parseTsSec(q.created_at)
        if (!q.message_id || !q.dispatch_id || created === null) continue
        result.push({
          id: String(q.message_id),
          run,
          dispatch: String(q.dispatch_id),
          created,
          blockedStart: parseTsSec(q.blocked_at),
          blockedEnd: parseTsSec(q.unblocked_at),
          answered: parseTsSec(q.answered_at),
          closed: !!q.closed_at || q.status === 'closed'
        })
      }
    return result
  } catch {
    return null
  } finally {
    db.close()
  }
}

export function restrictedBundle(bundle: LocalRunsBundle, ids: Set<string>, retainRuns?: Set<string>): LocalRunsBundle {
  const allDispatches = bundle.allDispatches.filter((d) => ids.has(d.dispatchId))
  const taskKeys = new Set(allDispatches.map((d) => d.runId + '::' + d.taskId))
  const relevantRuns = retainRuns ?? new Set(allDispatches.map((d) => d.runId))
  const runs = new Map([...bundle.runs].filter(([id]) => relevantRuns.has(id)))
  const tasksByRun = new Map(
    [...runs.keys()].map((id) => [id, (bundle.tasksByRun.get(id) ?? []).filter((t) => taskKeys.has(id + '::' + t.id) ||
      (retainRuns && !bundle.dispatchesByTask.has(t.id) && !bundle.mixedRuns?.has(id)))])
  )
  const dispatchesByRun: LocalRunsBundle['dispatchesByRun'] = new Map()
  const dispatchesByTask: LocalRunsBundle['dispatchesByTask'] = new Map()
  for (const d of allDispatches) {
    for (const [map, id] of [
      [dispatchesByRun, d.runId],
      [dispatchesByTask, d.taskId]
    ] as const) {
      if (!map.has(id)) map.set(id, [])
      map.get(id)!.push(d)
    }
  }
  return { ...bundle, bySpec: undefined, runs, tasksByRun, dispatchesByRun, dispatchesByTask, allDispatches }
}
