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

const AT = (h: number, m: number): string =>
  new Date(Date.UTC(2026, 11, 25, h, m, 0)).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '')

test('worker dashboard.load returns critical path, slack and impact ranking for the Spec #3 sample', async () => {
  const sqlite = getSqlite()
  if (!sqlite) return
  const root = mkdtempSync(join(tmpdir(), 'specdag-critical-'))
  const orcaDir = join(root, 'orca')
  mkdirSync(orcaDir, { recursive: true })
  const runtimeHolder: { current: ReturnType<typeof createWorkerRuntime> | null } = { current: null }
  try {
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
    insRun.run('run_r1', 'Spec #100 R1 build', null, AT(9, 10), AT(9, 45))
    insRun.run('run_r2', 'Spec #100 R2 review and fix', 'sess-r2', AT(9, 40), AT(10, 10))
    const insTask = oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    insTask.run('tA', 'run_r1', null, '#101@dev A 后端', null, 'Implement A', 'completed', '[]', 'ok', AT(9, 12), AT(9, 45))
    insTask.run('tB', 'run_r1', null, '#102@dev B 前端', null, 'Implement B', 'completed', '[]', 'ok', AT(9, 12), AT(9, 35))
    insTask.run('tC', 'run_r2', null, '#103@review C 审查', null, 'Review A and B', 'completed', '[]', 'ok', AT(9, 42), AT(10, 0))
    insTask.run('tD', 'run_r2', null, '#104@fix D 修复', null, 'Fix found issue', 'completed', '[]', 'ok', AT(9, 58), AT(10, 10))
    const insDisp = oconn.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    insDisp.run('ctx_a1', 'run_r1', 'tA', 'sid-a', null, 'completed', AT(9, 15), AT(9, 45), null, null, null)
    insDisp.run('ctx_b1', 'run_r1', 'tB', 'sid-b', null, 'completed', AT(9, 15), AT(9, 35), null, null, null)
    insDisp.run('ctx_c1', 'run_r2', 'tC', 'sid-c', null, 'completed', AT(9, 45), AT(10, 0), null, null, null)
    insDisp.run('ctx_d1', 'run_r2', 'tD', 'sid-d', null, 'completed', AT(10, 0), AT(10, 10), null, null, null)
    for (const [id, wt, term] of [
      ['ctx_a1', 'repo1::/masked/wt-a', 'term-a'],
      ['ctx_b1', 'repo1::/masked/wt-b', 'term-b'],
      ['ctx_c1', 'repo1::/masked/wt-c', 'term-c'],
      ['ctx_d1', 'repo1::/masked/wt-d', 'term-d']
    ]) {
      oconn.prepare('INSERT INTO worker_dispatches VALUES (?,?,?,?,?)').run(id, wt, term, null, AT(9, 15))
    }
    oconn.close()

    const sconn = new sqlite.DatabaseSync(join(orcaDir, 'agent-session-domain.db'))
    sconn.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
    sconn.close()

    const fakeCli = {
      async runJson<T>(args: string[]): Promise<T | null> {
        if (args[0] === 'bot' && args[1] === 'list') {
          return { bots: [{ id: 'b1', name: 'alpha-bot', specialty: 'Maintains acme/alpha' }] } as T
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          return {
            items: [
              {
                number: 1,
                title: 'Alpha delivery（母票 #100）',
                status: 'in_progress',
                chat: { id: 'sess-r2', kind: 'chat' },
                links: [
                  { kind: 'url', ref: 'https://github.com/acme/alpha/issues/100' },
                  { kind: 'dispatch', ref: 'ctx_a1' }
                ]
              }
            ]
          } as T
        }
        return null
      }
    }

    const sub = (number: number, title: string, blockedBy: number[]) => ({
      number,
      title,
      state: 'OPEN',
      url: `https://github.com/acme/alpha/issues/${number}`,
      labels: { nodes: [] },
      blockedBy: {
        nodes: blockedBy.map((n) => ({ number: n, state: 'OPEN', repository: { nameWithOwner: 'acme/alpha' } }))
      },
      closedByPullRequestsReferences: { nodes: [] }
    })

    const fakeGh = {
      async graphql(): Promise<unknown> {
        return {
          repository: {
            i_100: {
              number: 100,
              title: '[Epic] Alpha delivery',
              state: 'OPEN',
              url: 'https://github.com/acme/alpha/issues/100',
              updatedAt: '2026-12-25T10:10:00Z',
              subIssues: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  sub(101, 'A 后端', []),
                  sub(102, 'B 前端', []),
                  sub(103, 'C 审查', [101, 102]),
                  sub(104, 'D 修复', [103])
                ]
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
    const dash = await worker.request('dashboard.load', { mode: 'spec', botName: 'alpha-bot', forceRefresh: true })
    const lane = dash.specs[0]
    assert.ok(lane)
    const cp = lane.criticalPath
    assert.ok(cp, 'dashboard.load must carry per-lane criticalPath analysis')
    assert.equal(cp.status, 'complete')
    assert.equal(cp.provisional, false)
    assert.equal(cp.pathLengthSec, 3300)
    assert.equal(cp.measuredElapsedSec, 3300)
    assert.equal(cp.unexplainedGapSec, 0)
    assert.deepEqual(cp.criticalNodeIds, ['gh-101', 'gh-103', 'gh-104'])
    assert.deepEqual(cp.criticalPaths, [['gh-101', 'gh-103', 'gh-104']])
    assert.equal(cp.slackByNode['gh-101'], 0)
    assert.equal(cp.slackByNode['gh-102'], 600)
    assert.equal(cp.slackByNode['gh-103'], 0)
    assert.equal(cp.slackByNode['gh-104'], 0)
    assert.equal(cp.nodes.find((n: { nodeId: string }) => n.nodeId === 'gh-103')?.impactSec, 900)
    assert.equal(cp.nodes.find((n: { nodeId: string }) => n.nodeId === 'gh-101')?.impactSec, 600)
    assert.equal(cp.nodes.find((n: { nodeId: string }) => n.nodeId === 'gh-102')?.critical, false)
    assert.deepEqual(
      cp.nodes.map((n: { nodeId: string }) => n.nodeId),
      ['gh-103', 'gh-101', 'gh-104', 'gh-102']
    )
    assert.deepEqual(cp.gaps, [])
    assert.deepEqual(cp.parallelCandidates, [])
    assert.ok(Buffer.byteLength(JSON.stringify(dash), 'utf8') < 500 * 1024)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    runtimeHolder.current?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
