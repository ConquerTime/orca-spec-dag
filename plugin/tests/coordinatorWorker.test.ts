import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createWorkerRuntime, type WorkerRuntimeController } from '../src/worker.ts'

type SqliteDb = { exec(sql: string): void; prepare(sql: string): { run(...args: unknown[]): void }; close(): void }
type SqliteMod = { DatabaseSync: new (path: string) => SqliteDb }

function getSqlite(): SqliteMod | null {
  const get = process.getBuiltinModule
  if (typeof get !== 'function') return null
  return (get('node:sqlite') as SqliteMod | undefined) ?? null
}

test('worker bills Worker and coordinator separately from the parent-ticket sample and never double-claims a Bot session in project view', async () => {
  const sqlite = getSqlite()
  if (!sqlite) return
  const root = mkdtempSync(join(tmpdir(), 'specdag-coord-worker-'))
  const orcaDir = join(root, 'orca')
  const claudeDir = join(root, 'claude', 'p')
  mkdirSync(orcaDir, { recursive: true })
  mkdirSync(claudeDir, { recursive: true })
  const runtimeHolder: { current: WorkerRuntimeController | null } = { current: null }
  try {
    const at = (h: number, m: number) => Date.UTC(2026, 11, 25, h, m) / 1000
    const iso = (sec: number) => new Date(sec * 1000).toISOString()

    const oconn = new sqlite.DatabaseSync(join(orcaDir, 'orchestration.db'))
    oconn.exec(`
      CREATE TABLE runs (id TEXT PRIMARY KEY, objective TEXT NOT NULL, coordinator_orca_session_id TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, parent_id TEXT, task_title TEXT, display_name TEXT, spec TEXT NOT NULL, status TEXT NOT NULL, deps TEXT NOT NULL, result TEXT, created_at TEXT, completed_at TEXT);
      CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, task_id TEXT NOT NULL, assignee_orca_session_id TEXT, creator_orca_session_id TEXT, status TEXT, dispatched_at TEXT, completed_at TEXT, retry_of_dispatch_id TEXT, follow_up_of_dispatch_id TEXT, last_failure TEXT);
      CREATE TABLE worker_dispatches (dispatch_id TEXT PRIMARY KEY, worktree_id TEXT, agent_terminal_handle TEXT, last_error TEXT, updated_at TEXT);
      CREATE TABLE worker_dock_facts (dispatch_id TEXT PRIMARY KEY, model TEXT);
      CREATE TABLE worker_bound_terminals (terminal_handle TEXT PRIMARY KEY, dispatch_id TEXT NOT NULL, pane_key TEXT NOT NULL);
    `)
    const insRun = oconn.prepare('INSERT INTO runs VALUES (?,?,?,?,?)')
    insRun.run('run_r1', 'Alpha R1 delivery', 'sess-coord', iso(at(9, 10)), iso(at(9, 50)))
    insRun.run('run_r2', 'Alpha R2 review', 'sess-coord', iso(at(9, 45)), iso(at(10, 15)))
    const insTask = oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    insTask.run('task_a', 'run_r1', null, 'A 后端', null, 'Spec #100', 'completed', '[]', 'ok', iso(at(9, 12)), iso(at(9, 45)))
    insTask.run('task_b', 'run_r1', null, 'B 前端', null, 'Spec #100', 'completed', '[]', 'ok', iso(at(9, 12)), iso(at(9, 35)))
    insTask.run('task_c', 'run_r2', null, 'C 审查', null, 'Spec #100', 'completed', '[]', 'ok', iso(at(9, 44)), iso(at(10, 0)))
    insTask.run('task_d', 'run_r2', null, 'D 权限修复', null, 'Spec #100', 'completed', '[]', 'ok', iso(at(9, 58)), iso(at(10, 10)))
    const insDisp = oconn.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    insDisp.run('ctx_a', 'run_r1', 'task_a', 'sid-worker-a', null, 'completed', iso(at(9, 15)), iso(at(9, 45)), null, null, null)
    insDisp.run('ctx_b', 'run_r1', 'task_b', 'sid-worker-b', null, 'completed', iso(at(9, 15)), iso(at(9, 35)), null, null, null)
    insDisp.run('ctx_c', 'run_r2', 'task_c', 'sid-worker-c', null, 'completed', iso(at(9, 45)), iso(at(10, 0)), null, null, null)
    insDisp.run('ctx_d', 'run_r2', 'task_d', 'sid-worker-d', null, 'completed', iso(at(10, 0)), iso(at(10, 10)), null, null, null)
    oconn.close()

    const sconn = new sqlite.DatabaseSync(join(orcaDir, 'agent-session-domain.db'))
    sconn.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
    const insSession = sconn.prepare('INSERT INTO agent_session_records VALUES (?,?)')
    for (const sid of ['sid-worker-a', 'sid-worker-b', 'sid-worker-c', 'sid-worker-d', 'sess-coord']) {
      insSession.run(
        sid,
        JSON.stringify({
          provider: 'claude',
          options: { model: 'claude-m' },
          providerHandleChain: [{ handle: { sessionId: `csid-${sid}` } }]
        })
      )
    }
    sconn.close()

    const claudeRows = (csid: string, events: Array<{ id: string; at: number; input: number }>) =>
      events
        .map((e) =>
          JSON.stringify({
            type: 'assistant',
            requestId: `req-${e.id}`,
            timestamp: iso(e.at),
            message: {
              id: e.id,
              model: 'claude-m',
              usage: { input_tokens: e.input, output_tokens: 0, cache_read_input_tokens: 0 }
            }
          })
        )
        .join('\n') + '\n'
    writeFileSync(join(claudeDir, 'csid-sid-worker-a.jsonl'), claudeRows('csid-sid-worker-a', [{ id: 'wa', at: at(9, 20), input: 90000 }]), 'utf8')
    writeFileSync(join(claudeDir, 'csid-sid-worker-b.jsonl'), claudeRows('csid-sid-worker-b', [{ id: 'wb', at: at(9, 20), input: 50000 }]), 'utf8')
    writeFileSync(join(claudeDir, 'csid-sid-worker-c.jsonl'), claudeRows('csid-sid-worker-c', [{ id: 'wc', at: at(9, 50), input: 20000 }]), 'utf8')
    writeFileSync(join(claudeDir, 'csid-sid-worker-d.jsonl'), claudeRows('csid-sid-worker-d', [{ id: 'wd', at: at(10, 5), input: 10000 }]), 'utf8')
    writeFileSync(
      join(claudeDir, 'csid-sess-coord.jsonl'),
      claudeRows('csid-sess-coord', [
        { id: 'coord-1', at: at(9, 20), input: 12000 },
        { id: 'coord-2', at: at(9, 55), input: 10000 },
        { id: 'coord-3', at: at(10, 5), input: 8000 }
      ]),
      'utf8'
    )

    let mixed = false
    const fakeCli = {
      async runJson<T>(args: string[]): Promise<T | null> {
        if (args[0] === 'bot' && args[1] === 'list') {
          return { bots: [{ id: 'b1', name: 'alpha-bot', specialty: 'Maintains acme/alpha' }] } as T
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          if (mixed && args.includes('--cursor')) {
            return { items: [
              { uid: 'closed', number: 3, status: 'done', title: '母票 #300', links: [{ kind: 'dispatch', ref: 'ctx_d' }] }
            ] } as T
          }
          return {
            ...(mixed && args.includes('--all') ? { nextCursor: 'more' } : {}),
            items: [
              {
                uid: 'alpha',
                number: 1,
                title: 'Alpha delivery（母票 #100）',
                status: 'in_progress',
                chat: { id: 'sess-coord', kind: 'chat' },
                links: [
                  { kind: 'url', ref: 'https://github.com/acme/alpha/issues/100' },
                  { kind: 'dispatch', ref: 'ctx_a' },
                  { kind: 'dispatch', ref: 'ctx_c' }
                ]
              },
              ...(mixed ? [{ uid: 'beta', number: 2, title: '母票 #200', status: 'in_progress' }] : [])
            ]
          } as T
        }
        if (args[0] === 'agent' && args[1] === 'list') {
          return {
            agents: [
              {
                orcaSessionId: 'sess-coord',
                worktreeId: 'repo1::/work/alpha',
                workspace: 'alpha-bot',
                repo: 'alpha',
                state: 'working',
                title: 'Spec 协调会话',
                agent: 'claude',
                updatedAt: iso(at(10, 15))
              }
            ]
          } as T
        }
        if (args[0] === 'repo' && args[1] === 'list') {
          return {
            repos: [{ id: 'repo1', displayName: 'alpha', gitRemoteIdentity: { canonicalKey: 'github.com/acme/alpha' } }]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'list') {
          return { worktrees: [{ id: 'repo1::/work/alpha', linkedIssue: 101, repoId: 'repo1', displayName: 'alpha', branch: 'refs/heads/spec/100' }] } as T
        }
        return null
      }
    }
    const fakeGh = {
      async graphql(): Promise<unknown> {
        return {
          repository: {
            i_100: {
              number: 100,
              title: '[Epic] Alpha delivery',
              state: 'OPEN',
              url: 'https://github.com/acme/alpha/issues/100',
              updatedAt: iso(at(10, 15)),
              subIssues: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: []
              }
            },
            pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
          }
        }
      }
    }
    const host = mockHost({
      capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write', 'agent:read'],
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'agents.list': { agents: [] }
      }
    })
    const customModule = {
      default(orca: OrcaWorkerApi) {
        runtimeHolder.current = createWorkerRuntime(orca, {
          orcaAppDir: orcaDir,
          cli: fakeCli,
          gh: fakeGh,
          tailerEnv: {
            orcaAppDir: orcaDir,
            claudeRoot: join(root, 'claude'),
            codexBase: join(root, 'codex'),
            agyCliRoot: join(root, 'agy'),
            ompBase: join(root, 'omp')
          },
          gitRunner: async () => 'abc1234',
          watchDebounceMs: 40,
          idleTeardownMs: 40
        })
      },
      deactivate() {
        runtimeHolder.current?.dispose()
      }
    }
    const worker = await mountWorker(customModule, { host })

    // Open project view first: the coordinator session is also a Bot item chat and must not be claimed here.
    const projectDash = await worker.request('dashboard.load', {
      mode: 'spec',
      entityKind: 'project',
      projectKey: 'repo1',
      forceRefresh: true
    })
    assert.equal(projectDash.entityKind, 'project')
    assert.equal(projectDash.specs.length, 0)

    const dash = await worker.request('dashboard.load', {
      mode: 'spec',
      entityKind: 'bot',
      botName: 'alpha-bot',
      forceRefresh: true
    })
    assert.equal(dash.entityKind, 'bot')
    const spec = dash.specs.find((s) => s.specKey === 'acme/alpha#100')
    assert.ok(spec)
    assert.equal(spec!.tokens.historicalTotal.total, 170000)
    const coord = spec!.coordinatorUsage
    assert.ok(coord)
    assert.equal(coord!.workerTotal, 170000)
    assert.equal(coord!.bucket.total, 30000)
    assert.equal(coord!.combinedTotal, 200000)
    assert.equal(coord!.sharePct, 15)
    assert.equal(coord!.estimated, true)
    assert.equal(coord!.windowStart, at(9, 10))
    assert.equal(coord!.windowEnd, at(10, 10))
    assert.deepEqual(coord!.runs.map((r) => r.runId), ['run_r1', 'run_r2'])
    assert.deepEqual(coord!.runs.map((r) => r.bucket.total), [12000, 18000])
    assert.equal(coord!.unidentifiable.total, 0)
    assert.equal(coord!.status, 'ok')
    // Summary counts the same coordinator session once, never per-Run duplicates.
    assert.equal(dash.summary.coordinatorApproxTokens, 30000)
    assert.equal(dash.summary.historicalTotalTokens, 170000)

    const timeline = await worker.request('timeline.load', { entityKind: 'bot', botName: 'alpha-bot', range: 'all' })
    assert.equal(timeline.tokens?.bucket.total, 170000)
    assert.equal(timeline.coordinator?.bucket.total, 30000)
    assert.equal(timeline.coordinator?.sharePct, 15)
    assert.equal(timeline.lanes[0].coordinator?.bucket.total, 30000)

    // Project timeline still does not claim the Bot coordinator session.
    const projectTimeline = await worker.request('timeline.load', {
      entityKind: 'project',
      projectKey: 'repo1',
      range: 'all'
    })
    assert.equal(projectTimeline.lanes.length, 0)
    assert.equal(projectTimeline.coordinator?.bucket.total ?? 0, 0)

    // A shared Run must not charge another Item just because its task text references #100.
    mixed = true
    const db = new sqlite.DatabaseSync(join(orcaDir, 'orchestration.db'))
    db.exec(`
      ALTER TABLE dispatch_contexts ADD COLUMN origin_ref TEXT;
      ALTER TABLE dispatch_contexts ADD COLUMN creator_dispatch_id TEXT;
      UPDATE dispatch_contexts SET origin_ref='bot-item:alpha' WHERE id='ctx_a';
      UPDATE dispatch_contexts SET origin_ref='bot-item:beta' WHERE id='ctx_b';
      UPDATE dispatch_contexts SET creator_dispatch_id='ctx_c' WHERE id='ctx_d';
      UPDATE tasks SET parent_id='task_c' WHERE id='task_d';
    `)
    db.close()
    const target = { entityKind: 'bot' as const, botName: 'alpha-bot' }
    const board = await worker.request('dashboard.load', { ...target, mode: 'spec', forceRefresh: true })
    const alpha = board.specs.find(s => s.itemNumber === 1)!
    assert.equal(alpha.tokens.historicalTotal.total, 110000)
    assert.equal(board.specs.find(s => s.itemNumber === 2)?.tokens.historicalTotal.total, 50000)
    assert.equal(board.specs.some(s => s.itemNumber === 3), false)
    assert.equal(board.summary.historicalTotalTokens, 160000)
    const scope = { ...target, specKey: alpha.specKey, range: 'all' as const }
    const time = await worker.request('timeline.load', scope)
    assert.equal(time.lanes.find(l => l.specKey === scope.specKey)?.tokens?.bucket.total, 110000)
    assert.equal(time.tokens?.bucket.total, 160000)
    const overview = await worker.request('overview.load', scope)
    assert.equal(overview.requirements.find(r => r.itemNumber === 1)?.dispatchCount, 2)
    const detail = await worker.request('requirement.detail', scope)
    assert.equal(detail.usage.known.workerTotal, 110000)
    const steps = await worker.request('spec.steps', { ...scope, scope: 'history' })
    assert.deepEqual(steps.nodes.map(n => n.id), ['task_a'])
    const snap = await worker.request('snapshot.create', { ...scope, kind: 'requirement' })
    assert.deepEqual(snap.meta.scope.dispatchIds, ['ctx_a', 'ctx_c'])
    const report = await worker.request('snapshot.report', { snapshotId: snap.meta.snapshotId, revision: snap.meta.versions.revision })
    assert.match(report.data.sections.conclusion.items.map(i => i.text).join(' '), /已排除其他事项 2 次/)
    const selection = await worker.request('snapshot.create', {
      ...scope, kind: 'selection', windowStart: at(9, 0), windowEnd: at(10, 15)
    })
    assert.deepEqual(selection.meta.scope.dispatchIds, ['ctx_a', 'ctx_c'])
    const collab = await worker.request('collaboration.load', scope, { panel: 'spec-dag' })
    assert.equal(collab.included, 2)
    assert.equal(collab.usage.bucket.total, 110000)
    assert.equal(alpha.coordinatorUsage?.bucket.total, 0)
    assert.equal(alpha.coordinatorUsage?.status, 'unknown')
    assert.equal(board.summary.coordinatorApproxTokens, 30000)
    assert.equal(collab.coordinator, null)
    const raw = await worker.request('timeline.load', { runId: 'run_r1', range: 'all' })
    assert.equal(raw.tokens?.bucket.total, 140000)

    // The same task can change owner. The original owner must not see its other dispatch.
    const split = new sqlite.DatabaseSync(join(orcaDir, 'orchestration.db'))
    split.exec(`
      UPDATE dispatch_contexts SET task_id='task_a' WHERE id='ctx_b';
      DELETE FROM tasks WHERE id='task_b';
      UPDATE dispatch_contexts SET origin_ref='bot-item:alpha' WHERE id='ctx_d';
      INSERT INTO worker_dispatches(dispatch_id,worktree_id) VALUES ('ctx_a','repo1::/work/alpha');
      INSERT INTO dispatch_contexts(id,task_id,run_id,creator_dispatch_id)
        VALUES ('ctx_review','task_d','run_r2','ctx_c');
    `)
    split.close()
    const updated = await worker.request('dashboard.load', { ...target, mode: 'spec', forceRefresh: true })
    assert.deepEqual(updated.specs.find(s => s.itemNumber === 1)?.attribution,
      { origin: 1, link: 1, inherited: 1, run: 0, other: 1, pending: 1 })
    const selected = { ...scope, runId: 'run_r1', taskId: 'task_a' }
    const task = await worker.request('task.detail', selected)
    assert.deepEqual(task.dispatches.map(d => d.dispatchId), ['ctx_a'])
    assert.equal(task.dispatches[0].attribution?.issue, 101)
    const pinned = await worker.request('snapshot.create', { ...selected, kind: 'task' })
    assert.deepEqual(pinned.meta.scope.dispatchIds, ['ctx_a'])
    await assert.rejects(worker.request('snapshot.create', { ...selected, kind: 'dispatch', dispatchId: 'ctx_b' }))
    await assert.rejects(worker.request('snapshot.create', { ...selected, kind: 'task', specKey: 'stale' }))
    await worker.deactivate()
  } finally {
    runtimeHolder.current?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('worker coordinator window extends to the fixed as-of cutoff while another task stays active', async () => {
  const sqlite = getSqlite()
  if (!sqlite) return
  const root = mkdtempSync(join(tmpdir(), 'specdag-coord-ongoing-'))
  const orcaDir = join(root, 'orca')
  const claudeDir = join(root, 'claude', 'p')
  mkdirSync(orcaDir, { recursive: true })
  mkdirSync(claudeDir, { recursive: true })
  const runtimeHolder: { current: WorkerRuntimeController | null } = { current: null }
  try {
    const now = Math.floor(Date.now() / 1000)
    const iso = (sec: number) => new Date(sec * 1000).toISOString()
    const oconn = new sqlite.DatabaseSync(join(orcaDir, 'orchestration.db'))
    oconn.exec(`
      CREATE TABLE runs (id TEXT PRIMARY KEY, objective TEXT NOT NULL, coordinator_orca_session_id TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, parent_id TEXT, task_title TEXT, display_name TEXT, spec TEXT NOT NULL, status TEXT NOT NULL, deps TEXT NOT NULL, result TEXT, created_at TEXT, completed_at TEXT);
      CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, task_id TEXT NOT NULL, assignee_orca_session_id TEXT, creator_orca_session_id TEXT, status TEXT, dispatched_at TEXT, completed_at TEXT, retry_of_dispatch_id TEXT, follow_up_of_dispatch_id TEXT, last_failure TEXT);
      CREATE TABLE worker_dispatches (dispatch_id TEXT PRIMARY KEY, worktree_id TEXT, agent_terminal_handle TEXT, last_error TEXT, updated_at TEXT);
      CREATE TABLE worker_dock_facts (dispatch_id TEXT PRIMARY KEY, model TEXT);
      CREATE TABLE worker_bound_terminals (terminal_handle TEXT PRIMARY KEY, dispatch_id TEXT NOT NULL, pane_key TEXT NOT NULL);
    `)
    oconn.prepare('INSERT INTO runs VALUES (?,?,?,?,?)').run(
      'run_ongoing',
      'Ongoing delivery',
      'sess-coord-ongoing',
      iso(now - 3600),
      iso(now - 60)
    )
    const insTask = oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    insTask.run('task_done', 'run_ongoing', null, 'Finished task', null, 'Spec #200', 'completed', '[]', 'ok', iso(now - 3500), iso(now - 1800))
    insTask.run('task_active', 'run_ongoing', null, 'Still active task', null, 'Spec #200', 'dispatched', '[]', null, iso(now - 3500), null)
    const insDisp = oconn.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    insDisp.run('ctx_done', 'run_ongoing', 'task_done', 'sid-worker-x', null, 'completed', iso(now - 3500), iso(now - 1800), null, null, null)
    insDisp.run('ctx_active', 'run_ongoing', 'task_active', 'sid-worker-x', null, 'dispatched', iso(now - 600), null, null, null, null)
    oconn.close()

    const sconn = new sqlite.DatabaseSync(join(orcaDir, 'agent-session-domain.db'))
    sconn.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
    sconn.prepare('INSERT INTO agent_session_records VALUES (?,?)').run(
      'sess-coord-ongoing',
      JSON.stringify({
        provider: 'claude',
        options: { model: 'claude-m' },
        providerHandleChain: [{ handle: { sessionId: 'csid-coord-ongoing' } }]
      })
    )
    sconn.close()

    const row = (id: string, at: number, input: number) =>
      JSON.stringify({
        type: 'assistant',
        requestId: `req-${id}`,
        timestamp: iso(at),
        message: {
          id,
          model: 'claude-m',
          usage: { input_tokens: input, output_tokens: 0, cache_read_input_tokens: 0 }
        }
      })
    writeFileSync(
      join(claudeDir, 'csid-coord-ongoing.jsonl'),
      [row('before-done', now - 2400, 1000), row('after-done', now - 600, 2000)].join('\n') + '\n',
      'utf8'
    )

    const host = mockHost({
      capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write', 'agent:read'],
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'agents.list': { agents: [] }
      }
    })
    const customModule = {
      default(orca: OrcaWorkerApi) {
        runtimeHolder.current = createWorkerRuntime(orca, {
          orcaAppDir: orcaDir,
          cli: { async runJson<T>(): Promise<T | null> { return null } },
          gh: { async graphql(): Promise<unknown> { return null } },
          tailerEnv: {
            orcaAppDir: orcaDir,
            claudeRoot: join(root, 'claude'),
            codexBase: join(root, 'codex'),
            agyCliRoot: join(root, 'agy'),
            ompBase: join(root, 'omp')
          },
          gitRunner: async () => 'abc1234',
          watchDebounceMs: 40,
          idleTeardownMs: 40
        })
      },
      deactivate() {
        runtimeHolder.current?.dispose()
      }
    }
    const worker = await mountWorker(customModule, { host })

    const dash = await worker.request('dashboard.load', { mode: 'run', runId: 'run_ongoing' })
    const spec = dash.specs[0]
    assert.ok(spec)
    const coord = spec.coordinatorUsage
    assert.ok(coord)
    const asOf = dash.asOf as number
    assert.ok(Math.abs(asOf - now) < 30)
    assert.equal(coord!.bucket.total, 3000)
    assert.equal(coord!.windowEnd, asOf)
    assert.equal(coord!.runs[0].endTs, asOf)
    assert.equal(coord!.runs[0].extendedToAsOf, true)
    assert.ok(coord!.notes.some((n) => n.includes('固定截止点')))

    const timeline = await worker.request('timeline.load', { runId: 'run_ongoing', range: 'all' })
    assert.equal(timeline.nowSec, asOf)
    assert.equal(timeline.coordinator?.bucket.total, 3000)
    assert.equal(timeline.coordinator?.windowEnd, asOf)

    await worker.deactivate()
  } finally {
    runtimeHolder.current?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
