import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createWorkerRuntime } from '../src/worker.ts'

type SqliteDb = { exec(sql: string): void; prepare(sql: string): { run(...args: unknown[]): void }; close(): void }
type SqliteMod = { DatabaseSync: new (path: string) => SqliteDb }

function getSqlite(): SqliteMod | null {
  const get = process.getBuiltinModule
  if (typeof get !== 'function') return null
  return (get('node:sqlite') as SqliteMod | undefined) ?? null
}

test('worker project view: projects.list groups, project specs/inference, communication sessions, timeline & steps', async () => {
  const sqlite = getSqlite()
  if (!sqlite) return
  const root = mkdtempSync(join(tmpdir(), 'specdag-project-'))
  const orcaDir = join(root, 'orca')
  mkdirSync(orcaDir, { recursive: true })
  try {
    const oconn = new sqlite.DatabaseSync(join(orcaDir, 'orchestration.db'))
    oconn.exec(`
      CREATE TABLE runs (id TEXT PRIMARY KEY, objective TEXT NOT NULL, coordinator_orca_session_id TEXT,
        coordinator_orca_session_id_generation INTEGER, consumer_generation INTEGER,
        created_at TEXT, updated_at TEXT);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, parent_id TEXT, task_title TEXT, display_name TEXT,
        spec TEXT NOT NULL, status TEXT NOT NULL, deps TEXT NOT NULL, result TEXT, created_at TEXT, completed_at TEXT);
      CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, task_id TEXT NOT NULL,
        assignee_orca_session_id TEXT, creator_orca_session_id TEXT, status TEXT, dispatched_at TEXT, completed_at TEXT,
        retry_of_dispatch_id TEXT, follow_up_of_dispatch_id TEXT, last_failure TEXT);
      CREATE TABLE worker_dispatches (dispatch_id TEXT PRIMARY KEY, worktree_id TEXT, agent_terminal_handle TEXT,
        last_error TEXT, updated_at TEXT);
      CREATE TABLE worker_dock_facts (dispatch_id TEXT PRIMARY KEY, model TEXT);
      CREATE TABLE worker_bound_terminals (terminal_handle TEXT PRIMARY KEY, dispatch_id TEXT NOT NULL, pane_key TEXT NOT NULL);
    `)
    const insRun = oconn.prepare('INSERT INTO runs VALUES (?,?,?,?,?,?,?)')
    insRun.run('run_proj', 'Spec #100 delivery', 'sess-proj', 1, 1, '2026-12-25 01:00:00', '2026-12-25 02:00:00')
    insRun.run('run_fb', 'Fallback #101', null, null, null, '2026-12-24 01:00:00', '2026-12-24 02:00:00')
    // Mismatched generation must be treated as no coordinator and not attached to the project session.
    insRun.run('run_badcoord', 'Spec #100 stale binding', 'sess-proj', 1, 2, '2026-12-23 01:00:00', '2026-12-23 02:00:00')
    const insTask = oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    insTask.run('task_p1', 'run_proj', null, 'Build proj API', null, 'Implement Spec #100', 'dispatched', '[]', null, '2026-12-25 01:05:00', null)
    insTask.run('task_fb1', 'run_fb', null, 'Fallback task', null, 'Do fallback work', 'completed', '[]', 'ok', '2026-12-24 01:05:00', '2026-12-24 01:30:00')
    const insDisp = oconn.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    insDisp.run('ctx_p1', 'run_proj', 'task_p1', 'sid-w', null, 'dispatched', '2026-12-25 01:10:00', null, null, null, null)
    insDisp.run('ctx_fb1', 'run_fb', 'task_fb1', 'sid-w', null, 'completed', '2026-12-24 01:05:00', '2026-12-24 01:30:00', null, null, null)
    oconn.prepare('INSERT INTO worker_dispatches VALUES (?,?,?,?,?)').run(
      'ctx_p1', 'repo1::/tmp/wt-p1', 'term-p1', null, '2026-12-25 01:10:00'
    )
    oconn.prepare('INSERT INTO worker_dispatches VALUES (?,?,?,?,?)').run(
      'ctx_fb1', 'repo1::/tmp/wt-fb', 'term-fb', null, '2026-12-24 01:05:00'
    )
    oconn.prepare('INSERT INTO worker_dock_facts VALUES (?,?)').run('ctx_p1', 'model-a')
    oconn.prepare('INSERT INTO worker_dock_facts VALUES (?,?)').run('ctx_fb1', 'model-a')
    oconn.close()

    const sconn = new sqlite.DatabaseSync(join(orcaDir, 'agent-session-domain.db'))
    sconn.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
    sconn.prepare('INSERT INTO agent_session_records VALUES (?,?)').run(
      'sid-w',
      JSON.stringify({ provider: 'claude', location: { workspaceId: 'repo1::/tmp/wt-p1', workspaceKind: 'git-worktree' }, providerHandleChain: [] })
    )
    sconn.prepare('INSERT INTO agent_session_records VALUES (?,?)').run(
      'sess-proj',
      JSON.stringify({ provider: 'claude', location: { workspaceId: 'repo1::/path/proj', workspaceKind: 'git-worktree' }, launchDirectory: '/path/proj', providerHandleChain: [] })
    )
    sconn.close()

    const nowMs = Date.now()
    const fakeCli = {
      async runJson<T>(args: string[]): Promise<T | null> {
        if (args[0] === 'bot' && args[1] === 'list') {
          return { bots: [{ id: 'b1', name: 'alpha-bot', specialty: 'Maintains acme/proj' }] } as T
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          return { items: [] } as T
        }
        if (args[0] === 'agent' && args[1] === 'list') {
          return {
            agents: [
              {
                orcaSessionId: 'sess-proj',
                worktreeId: 'repo1::/path/proj',
                workspace: 'main',
                repo: 'proj',
                state: 'working',
                title: '项目 Spec 会话',
                agent: 'claude',
                updatedAt: nowMs - 60_000
              },
              {
                orcaSessionId: 'sess-chat',
                worktreeId: 'repo1::/path/chat',
                workspace: 'chat',
                repo: 'proj',
                state: 'working',
                title: '沟通中的需求会话',
                agent: 'claude',
                updatedAt: nowMs - 120_000
              },
              {
                orcaSessionId: 'sess-bot',
                worktreeId: 'folder:f-bot',
                workspace: 'alpha-bot',
                repo: null,
                state: 'working',
                title: 'alpha-bot',
                agent: 'antigravity',
                updatedAt: nowMs - 30_000
              }
            ]
          } as T
        }
        if (args[0] === 'repo' && args[1] === 'list') {
          return {
            repos: [
              { id: 'repo1', displayName: 'proj', gitRemoteIdentity: { canonicalKey: 'github.com/acme/proj' } },
              { id: 'repo2', displayName: 'local-only', gitRemoteIdentity: null }
            ]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'list') {
          return {
            worktrees: [
              { id: 'repo1::/path/proj', repoId: 'repo1', displayName: 'main', branch: 'refs/heads/main' },
              { id: 'repo1::/path/chat', repoId: 'repo1', displayName: 'chat', branch: 'refs/heads/feat/chat' }
            ]
          } as T
        }
        return null
      }
    }

    const fakeGh = {
      async graphql(query: string): Promise<unknown> {
        if (query.includes('parent {')) {
          return {
            repository: {
              i_100: { number: 100, title: 'Epic 100', state: 'OPEN', url: 'https://github.com/acme/proj/issues/100', parent: null },
              i_101: { number: 101, title: 'Fallback 101', state: 'OPEN', url: 'https://github.com/acme/proj/issues/101', parent: null }
            }
          }
        }
        return {
          repository: {
            i_100: {
              number: 100,
              title: 'Epic 100',
              state: 'OPEN',
              url: 'https://github.com/acme/proj/issues/100',
              updatedAt: '2026-12-25T02:00:00Z',
              subIssues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
            },
            i_101: {
              number: 101,
              title: 'Fallback 101',
              state: 'OPEN',
              url: 'https://github.com/acme/proj/issues/101',
              updatedAt: '2026-12-24T02:00:00Z',
              subIssues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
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
        return createWorkerRuntime(orca, {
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
        // disposed by harness
      }
    }
    const worker = await mountWorker(customModule, { host })

    const projects = await worker.request('projects.list', undefined)
    assert.equal(projects.bots[0].name, 'alpha-bot')
    const projEntry = (projects.projects || []).find((p) => p.projectKey === 'repo1')
    assert.ok(projEntry)
    assert.equal(projEntry!.repo, 'acme/proj')
    assert.equal(projEntry!.activeRunCount, 1)
    assert.equal(projEntry!.activeSessionCount, 2)
    assert.ok((projects.projects || []).some((p) => p.name === 'local-only' && p.githubMode === 'none'))

    const dash = await worker.request('dashboard.load', {
      mode: 'spec',
      entityKind: 'project',
      projectKey: 'repo1',
      forceRefresh: true
    })
    assert.equal(dash.entityKind, 'project')
    assert.equal(dash.projectKey, 'repo1')
    const epic = dash.specs.find((s: { specKey: string }) => s.specKey === 'acme/proj#100')
    assert.ok(epic)
    assert.ok(dash.specs.some((s: { specKey: string }) => s.specKey === 'acme/proj#101'))
    assert.equal(dash.specs.some((s: { specKey: string }) => s.specKey.includes('run_badcoord')), false)
    assert.deepEqual(
      (dash.communicationSessions || []).map((s: { sessionId: string }) => s.sessionId),
      ['sess-chat']
    )

    const timeline = await worker.request('timeline.load', {
      entityKind: 'project',
      projectKey: 'repo1',
      range: 'all'
    })
    assert.equal(timeline.lanes.length, 2)
    assert.ok(timeline.summary.nodeCount >= 2)

    const steps = await worker.request('spec.steps', {
      specKey: 'acme/proj#100',
      scope: 'current',
      entityKind: 'project',
      projectKey: 'repo1',
      botName: 'proj'
    })
    assert.ok(steps.nodes.length >= 1)

    const mixed = new sqlite.DatabaseSync(join(orcaDir, 'orchestration.db'))
    mixed.exec(`
      ALTER TABLE dispatch_contexts ADD COLUMN origin_ref TEXT;
      UPDATE dispatch_contexts SET origin_ref='bot-item:outside' WHERE id='ctx_p1';
    `)
    mixed.close()
    const filtered = await worker.request('dashboard.load', {
      mode: 'spec', entityKind: 'project', projectKey: 'repo1', forceRefresh: true
    })
    assert.equal(filtered.specs.find(s => s.specKey === epic!.specKey)?.tokens.dispatchCountTotal ?? 0, 0)
    assert.equal(filtered.specs.find(s => s.specKey === 'acme/proj#101')?.tokens.dispatchCountTotal, 1)
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
