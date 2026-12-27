import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createWorkerRuntime } from '../src/worker.ts'
import * as workerModule from '../src/worker.ts'

type SqliteDb = { exec(sql: string): void; prepare(sql: string): { run(...args: unknown[]): void }; close(): void }
type SqliteMod = { DatabaseSync: new (path: string) => SqliteDb }

function getSqlite(): SqliteMod | null {
  const get = process.getBuiltinModule
  if (typeof get !== 'function') return null
  return (get('node:sqlite') as SqliteMod | undefined) ?? null
}

function seedFixtureEnv() {
  const root = mkdtempSync(join(tmpdir(), 'specdag-worker-'))
  const orcaDir = join(root, 'orca')
  const claudeDir = join(root, 'claude', 'p')
  mkdirSync(orcaDir, { recursive: true })
  mkdirSync(claudeDir, { recursive: true })

  const sqlite = getSqlite()
  if (sqlite) {
    const oconn = new sqlite.DatabaseSync(join(orcaDir, 'orchestration.db'))
    oconn.exec(`
      CREATE TABLE runs (id TEXT PRIMARY KEY, objective TEXT NOT NULL, coordinator_orca_session_id TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, parent_id TEXT, task_title TEXT, display_name TEXT, spec TEXT NOT NULL, status TEXT NOT NULL, deps TEXT NOT NULL, result TEXT, created_at TEXT, completed_at TEXT);
      CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, task_id TEXT NOT NULL, assignee_orca_session_id TEXT, creator_orca_session_id TEXT, status TEXT, dispatched_at TEXT, completed_at TEXT, retry_of_dispatch_id TEXT, follow_up_of_dispatch_id TEXT, last_failure TEXT);
      CREATE TABLE worker_dispatches (dispatch_id TEXT PRIMARY KEY, worktree_id TEXT, agent_terminal_handle TEXT, last_error TEXT, updated_at TEXT);
      CREATE TABLE worker_dock_facts (dispatch_id TEXT PRIMARY KEY, model TEXT);
      CREATE TABLE worker_bound_terminals (terminal_handle TEXT PRIMARY KEY, dispatch_id TEXT NOT NULL, pane_key TEXT NOT NULL);
    `)
    oconn.prepare('INSERT INTO runs VALUES (?,?,?,?,?)').run('run_active', 'Alpha Spec Run', 'sess-spec-1', '2026-12-25 01:00:00', '2026-12-25 02:00:00')
    oconn.prepare('INSERT INTO runs VALUES (?,?,?,?,?)').run('run_old', 'Alpha Hist Run', null, '2026-12-20 01:00:00', '2026-12-21 02:00:00')
    oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
      'task_1', 'run_active', null, '#101@dev Build API', null,
      'Secret token Bearer supersecret123456 at /home/alice/project/secret.env',
      'dispatched', '[]', JSON.stringify({ subject: 'ok', body: 'done path /home/alice/out.log' }),
      '2026-12-25 01:05:00', null
    )
    oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
      'task_h1', 'run_old', null, '#101@dev Prototype API', null,
      'Initial prototype', 'completed', '[]', 'completed',
      '2026-12-20 01:05:00', '2026-12-20 02:00:00'
    )
    oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
      'task_2', 'run_active', null, '#101@dev Finish API', null,
      'Finish API', 'completed', '[]', 'completed',
      '2026-12-25 01:20:00', '2026-12-25 01:30:00'
    )
    oconn.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
      'ctx_1', 'run_active', 'task_1', 'sid-1', null, 'dispatched', '2026-12-25 01:05:00', null, null, null, null
    )
    oconn.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
      'ctx_h1', 'run_old', 'task_h1', 'sid-1', null, 'completed', '2026-12-20 01:05:00', '2026-12-20 01:55:00', null, null, null
    )
    oconn.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
      'ctx_2a', 'run_active', 'task_2', 'sid-1', null, 'completed', '2026-12-25 01:20:00', '2026-12-25 01:25:00', null, null, null
    )
    oconn.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
      'ctx_2b', 'run_active', 'task_2', 'sid-1', null, 'completed', '2026-12-25 01:25:00', '2026-12-25 01:27:00', 'ctx_2a', null, null
    )
    oconn.prepare('INSERT INTO worker_dispatches VALUES (?,?,?,?,?)').run('ctx_1', 'proj::/masked/wt-101', 'term-101', null, '2026-12-25 01:05:00')
    oconn.prepare('INSERT INTO worker_bound_terminals VALUES (?,?,?)').run('term-101', 'ctx_1', 'pane-1')
    for (const rid of ['run_active', 'run_old']) {
      oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
        'extra_' + rid, rid, null, '集中核验', null, 'Spec #100', 'completed', '[]', '', '2026-12-25 01:25:00', '2026-12-25 01:26:00'
      )
    }
    oconn.close()

    const sconn = new sqlite.DatabaseSync(join(orcaDir, 'agent-session-domain.db'))
    sconn.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
    sconn.prepare('INSERT INTO agent_session_records VALUES (?,?)').run(
      'sid-1',
      JSON.stringify({ provider: 'claude', options: { model: 'claude-x' }, providerHandleChain: [{ handle: { sessionId: 'c-uuid-1' } }] })
    )
    sconn.close()
  }

  writeFileSync(
    join(claudeDir, 'c-uuid-1.jsonl'),
    [
      JSON.stringify({ type: 'assistant', requestId: 'r1', timestamp: '2026-12-20T01:10:00Z', message: { id: 'm1', model: 'claude-x', usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 200 } } }),
      JSON.stringify({ type: 'assistant', requestId: 'r2', timestamp: '2026-12-25T01:10:00Z', message: { id: 'm2', model: 'claude-x', usage: { input_tokens: 200, output_tokens: 80, cache_read_input_tokens: 400 } } })
    ].join('\n') + '\n',
    'utf8'
  )

  return { root, orcaDir, claudeRoot: join(root, 'claude') }
}

test('worker end-to-end RPCs, redaction, IPC budgets, and watcher teardown', async () => {
  const env = seedFixtureEnv()
  const runtimeHolder: { current: ReturnType<typeof createWorkerRuntime> | null } = { current: null }
  try {
    const openedEditors: Array<{ workspaceId: string; path: string }> = []
    const focusedTerms: string[] = []
    const host = mockHost({
      capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write', 'agent:read'],
      results: {
        'workspace.list': {
          workspaces: [
            { id: 'folder:tab', kind: 'folder', name: 'orca-spec-dag', projectId: 'p-tab', path: `${process.env.HOME ?? ''}/Library/Application Support/orca-spec-dag`, branch: null, hostId: 'local' },
            { id: 'wt-101', kind: 'worktree', name: 'wt-101', path: '/masked/wt-101', branch: 'refs/heads/feat/101-api', hostId: 'local', status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: null } }
          ],
          truncated: false
        },
        'workspace.open': { opened: true },
        'editor.open': (params: { workspaceId: string; path: string }) => {
          openedEditors.push(params)
          return { opened: true }
        },
        'terminal.focus': (params: { terminalId: string }) => {
          focusedTerms.push(params.terminalId)
          return { focused: true }
        },
        'agents.list': { agents: [] }
      }
    })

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
                chat: { id: 'sess-spec-1', kind: 'chat' },
                links: [
                  { kind: 'url', ref: 'https://github.com/acme/alpha/issues/100' },
                  { kind: 'dispatch', ref: 'ctx_h1' }
                ]
              },
              {
                number: 2,
                title: 'Weekly sync',
                status: 'waiting',
                wait: { text: 'Need decision' },
                chat: { id: 'sess-home', kind: 'home' },
                links: []
              }
            ]
          } as T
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
              updatedAt: '2026-12-25T02:00:00Z',
              subIssues: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    number: 101,
                    title: 'Build API',
                    state: 'OPEN',
                    url: 'https://github.com/acme/alpha/issues/101',
                    labels: { nodes: [] },
                    blockedBy: { nodes: [] },
                    closedByPullRequestsReferences: {
                      nodes: [
                        { number: 50, title: 'feat: #101', state: 'OPEN', isDraft: true, mergeable: 'MERGEABLE', headRefOid: 'abc1234', headRefName: 'feat/101-api', baseRefName: 'main', url: 'https://github.com/acme/alpha/pull/50', statusCheckRollup: null }
                      ]
                    }
                  }
                ]
              }
            },
            pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
          }
        }
      }
    }

    const customModule = {
      default(orca: OrcaWorkerApi) {
        runtimeHolder.current = createWorkerRuntime(orca, {
          orcaAppDir: env.orcaDir,
          cli: fakeCli,
          gh: fakeGh,
          tailerEnv: { orcaAppDir: env.orcaDir, claudeRoot: env.claudeRoot, codexBase: join(env.root, 'codex'), agyCliRoot: join(env.root, 'agy'), ompBase: join(env.root, 'omp') },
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
    assert.equal(runtimeHolder.current!.isWatching(), false)

    // Panel hello activates fast-track watcher
    const hello = await worker.request('panel.hello', { surface: 'editor' }, { panel: 'spec-dag-tab' })
    assert.equal(hello.ok, true)
    assert.equal(runtimeHolder.current!.isWatching(), true)

    const projects = await worker.request('projects.list', undefined)
    assert.equal(projects.defaultBotName, 'alpha-bot')
    assert.equal(projects.bots[0].repo, 'acme/alpha')

    const dash = await worker.request('dashboard.load', { mode: 'spec', botName: 'alpha-bot', forceRefresh: true })
    assert.equal(dash.specs.length, 1)
    assert.equal(dash.coordinationItems.length, 1)
    assert.ok(Buffer.byteLength(JSON.stringify(dash), 'utf8') < 500 * 1024)
    // Named requirement durations use one fixed cutoff per response; missing acceptance stays missing.
    const dashSpec = dash.specs[0]
    assert.equal(typeof dash.asOf, 'number')
    assert.ok(dashSpec.durationMetrics)
    assert.equal(dashSpec.durationMetrics.asOf, dash.asOf)
    assert.equal(dashSpec.time?.asOf, dash.asOf)
    assert.equal(dashSpec.durationMetrics.durations.delivery.state, 'missing')
    assert.equal(
      dashSpec.durationMetrics.boundaries.find((b: { key: string }) => b.key === 'accepted')?.missingReason,
      '缺少验收记录'
    )
    assert.ok((dashSpec.durationMetrics.dispatch.cumulativeSec ?? 0) >= 3000)
    assert.ok(dashSpec.durationMetrics.primaryKey !== null)

    // Run mode works independently
    const runDash = await worker.request('dashboard.load', { mode: 'run', runId: 'run_active' })
    assert.equal(runDash.mode, 'run')
    assert.equal(runDash.specs.length, 1)

    // Timeline RPC: project-level (all Runs) and single-Run scopes
    const timeline = await worker.request('timeline.load', { botName: 'alpha-bot', range: 'all' })
    assert.equal(timeline.range, 'all')
    assert.equal(timeline.runId, null)
    assert.equal(timeline.lanes.length, 1)
    assert.ok(timeline.lanes[0].nodes.some((n: { id: string }) => n.id === 'gh-101'))
    assert.ok(timeline.summary.nodeCount >= 1)
    assert.ok(Buffer.byteLength(JSON.stringify(timeline), 'utf8') < 500 * 1024)
    assert.equal(typeof timeline.summary.dispatchSumSec, 'number')
    assert.equal(timeline.summary.dispatchPeak, timeline.summary.peakConcurrency)
    assert.ok(timeline.summary.dispatchPeak >= 1)
    assert.equal(typeof timeline.summary.avgParallelism, 'number')
    const tlLane = timeline.lanes[0]
    assert.equal(tlLane.metrics.asOf, timeline.nowSec)
    assert.equal(tlLane.durations?.asOf, timeline.nowSec)
    assert.equal(tlLane.durations?.scope, 'requirement')
    assert.equal(tlLane.durations?.durations.execution.state, 'ongoing')
    assert.equal(tlLane.durations?.durations.execution.end, timeline.nowSec)
    assert.equal(tlLane.durations?.durations.delivery.state, 'missing')

    const runTimeline = await worker.request('timeline.load', { runId: 'run_active', range: '7d' })
    assert.equal(runTimeline.runId, 'run_active')
    assert.equal(runTimeline.range, '7d')
    assert.equal(runTimeline.lanes[0].specKey, 'run:run_active')
    assert.equal(runTimeline.lanes[0].durations?.scope, 'run')
    assert.equal(runTimeline.lanes[0].durations?.asOf, runTimeline.nowSec)
    assert.equal(runTimeline.lanes[0].durations?.durations.execution.state, 'ongoing')
    assert.equal(runTimeline.lanes[0].durations?.durations.execution.end, runTimeline.nowSec)
    assert.equal(runTimeline.lanes[0].durations?.durations.delivery.state, 'missing')
    assert.equal(typeof runTimeline.summary.dispatchSumSec, 'number')
    assert.ok(runTimeline.summary.dispatchPeak >= 1)

    // Layer-2 steps (current & history)
    const curSteps = await worker.request('spec.steps', { specKey: dash.specs[0].specKey, scope: 'current', issueNumber: 101, botName: 'alpha-bot' })
    assert.equal(curSteps.nodes.length, 2)
    const retryStep = curSteps.nodes.find((n: { id: string }) => n.id === 'task_2')
    assert.ok(retryStep)
    assert.equal(retryStep.isRework, true)
    assert.equal(retryStep.reworkReason, 'structural')
    assert.equal(retryStep.workload, 'rework')
    assert.ok(retryStep.classificationBasis?.includes('确认失败重试关系'))
    assert.ok(Buffer.byteLength(JSON.stringify(curSteps), 'utf8') < 150 * 1024)

    const histSteps = await worker.request('spec.steps', { specKey: dash.specs[0].specKey, scope: 'history', issueNumber: 101, botName: 'alpha-bot' })
    assert.equal(histSteps.nodes.length, 1)

    const slot = dashSpec.nodes.find(n => n.isSpecLevelSlot)!
    const target = { specKey: dashSpec.specKey, slotNodeId: slot.id, issueNumber: null, botName: 'alpha-bot' }
    const slotSteps = await worker.request('spec.steps', { ...target, scope: 'current' })
    assert.deepEqual(slotSteps.nodes.map(n => n.id), ['extra_run_active'])
    assert.equal(slotSteps.availableHistoryRuns[0].taskCount, 1)
    const oldSlot = await worker.request('spec.steps', { ...target, scope: 'history', historyRunId: 'run_old' })
    assert.deepEqual(oldSlot.nodes.map(n => n.id), ['extra_run_old'])
    const allHistory = await worker.request('spec.steps', { ...target, scope: 'history' })
    assert.deepEqual(allHistory.nodes.map(n => n.id), ['extra_run_old'])
    const outside = await worker.request('spec.steps', { ...target, scope: 'history', historyRunId: 'run_active' })
    assert.equal(outside.nodes.length, 0)
    await assert.rejects(worker.request('spec.steps', { ...target, slotNodeId: 'slot-other', scope: 'current' }))
    const whole = await worker.request('spec.steps', { specKey: dashSpec.specKey, scope: 'current', botName: 'alpha-bot' })
    assert.equal(whole.nodes.length, 3)

    // Task detail redacts secrets and local paths
    const detail = await worker.request('task.detail', { runId: 'run_active', taskId: 'task_1' })
    assert.equal(detail.specExcerpt.includes('supersecret'), false)
    assert.equal(detail.specExcerpt.includes('/home/alice'), false)
    assert.equal(detail.resultBody.includes('/home/alice'), false)
    assert.ok(detail.specExcerpt.includes('[REDACTED]'))
    assert.ok(detail.specExcerpt.includes('[LOCAL_PATH]'))
    assert.ok(Buffer.byteLength(JSON.stringify(detail), 'utf8') < 30 * 1024)
    assert.equal(detail.isRework, false)
    assert.equal(detail.dispatches[0].workload, 'normal')
    assert.equal(detail.dispatches[0].isRework, false)
    assert.equal(detail.dispatches[0].reasonCode, 'first_dev')
    assert.ok(detail.dispatches[0].classificationReason.includes('首次开发'))

    // Task detail exposes why each dispatch was classified: first dev normal, confirmed retry rework.
    const retryDetail = await worker.request('task.detail', { runId: 'run_active', taskId: 'task_2' })
    assert.equal(retryDetail.isRework, true)
    assert.equal(retryDetail.reworkReason, 'structural')
    assert.equal(retryDetail.classificationBasis.includes('确认失败重试关系'), true)
    assert.equal(retryDetail.dispatches.length, 2)
    assert.equal(retryDetail.dispatches[0].dispatchId, 'ctx_2a')
    assert.equal(retryDetail.dispatches[0].workload, 'normal')
    assert.equal(retryDetail.dispatches[0].isRework, false)
    assert.equal(retryDetail.dispatches[1].dispatchId, 'ctx_2b')
    assert.equal(retryDetail.dispatches[1].workload, 'rework')
    assert.equal(retryDetail.dispatches[1].isRework, true)
    assert.equal(retryDetail.dispatches[1].reasonCode, 'retry_of')
    assert.ok(retryDetail.dispatches[1].classificationReason.includes('retry_of=ctx_2a'))
    assert.ok(retryDetail.dispatches[1].signals.includes('retry'))
    assert.ok(retryDetail.dispatches[1].signals.includes('repeated_dispatch'))

    // Read-only navigation
    const tabRes = await worker.request('nav.openTab', { specKey: dash.specs[0].specKey, issueNumber: 101 })
    assert.equal(tabRes.ok, true)
    assert.equal(openedEditors[0].path, '需求交付图.specdag')
    // Legacy entry with only requirement identity still opens; the new tab consumes it once.
    const legacyHello = await worker.request('panel.hello', { surface: 'editor' }, { panel: 'spec-dag-tab' })
    assert.equal(legacyHello.pendingFocus?.specKey, dash.specs[0].specKey)
    assert.equal(legacyHello.pendingFocus?.issueNumber, 101)
    const consumedHello = await worker.request('panel.hello', { surface: 'editor' }, { panel: 'spec-dag-tab' })
    assert.equal(consumedHello.pendingFocus, null)

    // Highlighting a concrete task from the narrow alert keeps the full target across the tab roundtrip.
    const narrowTarget = {
      mode: 'spec' as const,
      appMode: 'spec' as const,
      entityKind: 'bot' as const,
      botName: 'alpha-bot',
      specKey: dash.specs[0].specKey,
      nodeId: 'gh-101',
      taskId: 'task_1',
      runId: 'run_active',
      targetFrom: 'narrow-alert' as const
    }
    const narrowTabRes = await worker.request('nav.openTab', narrowTarget)
    assert.equal(narrowTabRes.ok, true)
    const narrowHello = await worker.request('panel.hello', { surface: 'editor' }, { panel: 'spec-dag-tab' })
    assert.deepEqual(narrowHello.pendingFocus, narrowTarget)
    assert.equal((await worker.request('panel.hello', { surface: 'editor' }, { panel: 'spec-dag-tab' })).pendingFocus, null)

    const termRes = await worker.request('nav.openTarget', { kind: 'terminal', terminalId: 'term-101', workspaceId: 'wt-101' })
    assert.equal(termRes.ok, true)
    assert.deepEqual(focusedTerms, ['term-101'])

    // Settings update roundtrip
    const updated = await worker.request('settings.update', { highTurnsThreshold: 120, botRepoMap: { 'alpha-bot': 'acme/alpha' } })
    assert.equal(updated.highTurnsThreshold, 120)

    // Closing last panel tears down watcher after idle delay
    await worker.request('panel.bye', {}, { panel: 'spec-dag-tab' })
    await new Promise((r) => setTimeout(r, 90))
    assert.equal(runtimeHolder.current!.isWatching(), false)
    assert.deepEqual(worker.refusals, [])

    await worker.deactivate()
  } finally {
    runtimeHolder.current?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('real worker module mounts and deactivates cleanly with zero refusals', async () => {
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write', 'agent:read'],
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'agents.list': { agents: [] }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  const hello = await worker.request('panel.hello', { surface: 'panel' })
  assert.equal(hello.ok, true)
  await worker.request('panel.bye', {})
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker timeline clips cross-run Worker tokens by window and keeps shared-session attribution stable across runs', async () => {
  const sqlite = getSqlite()
  if (!sqlite) return
  const root = mkdtempSync(join(tmpdir(), 'specdag-tokens-'))
  const orcaDir = join(root, 'orca')
  const claudeDir = join(root, 'claude', 'p')
  mkdirSync(orcaDir, { recursive: true })
  mkdirSync(claudeDir, { recursive: true })
  const runtimeHolder: { current: ReturnType<typeof createWorkerRuntime> | null } = { current: null }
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
    const insRun = oconn.prepare('INSERT INTO runs VALUES (?,?,?,?,?)')
    insRun.run('run_1', 'Alpha delivery run 1', 'sess-spec-1', iso(now - 9000), iso(now - 100))
    insRun.run('run_2', 'Alpha delivery run 2', null, iso(now - 8000), iso(now - 100))
    const insTask = oconn.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    const taskDefs: Array<[string, string, string]> = [
      ['task_1', 'run_1', '#101@dev Build API'],
      ['task_2', 'run_2', '#101@fix Repair API'],
      ['task_o1', 'run_1', '#101@dev Overlap one'],
      ['task_o2', 'run_2', '#101@dev Overlap two']
    ]
    for (const [id, runId, title] of taskDefs) {
      insTask.run(id, runId, null, title, null, 'Spec #100', 'completed', '[]', 'ok', iso(now - 9000), iso(now - 50))
    }
    const insDisp = oconn.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    // Shared session spans run_1 and run_2 with disjoint windows.
    insDisp.run('ctx_d1', 'run_1', 'task_1', 'sid-shared', null, 'completed', iso(now - 6000), iso(now - 3000), null, null, null)
    insDisp.run('ctx_d2', 'run_2', 'task_2', 'sid-shared', null, 'completed', iso(now - 3000), iso(now - 200), null, null, null)
    // Overlapping windows across runs for a second shared session.
    insDisp.run('ctx_o1', 'run_1', 'task_o1', 'sid-overlap', null, 'completed', iso(now - 9000), iso(now - 6500), null, null, null)
    insDisp.run('ctx_o2', 'run_2', 'task_o2', 'sid-overlap', null, 'completed', iso(now - 8000), iso(now - 6000), null, null, null)
    oconn.close()

    const sconn = new sqlite.DatabaseSync(join(orcaDir, 'agent-session-domain.db'))
    sconn.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
    sconn.prepare('INSERT INTO agent_session_records VALUES (?,?)').run(
      'sid-shared',
      JSON.stringify({ provider: 'claude', options: { model: 'claude-m' }, providerHandleChain: [{ handle: { sessionId: 'csid-shared' } }] })
    )
    sconn.prepare('INSERT INTO agent_session_records VALUES (?,?)').run(
      'sid-overlap',
      JSON.stringify({ provider: 'claude', options: { model: 'claude-m' }, providerHandleChain: [{ handle: { sessionId: 'csid-overlap' } }] })
    )
    sconn.close()

    const claudeRow = (id: string, reqId: string, t: number | null, input: number) =>
      JSON.stringify({
        type: 'assistant',
        requestId: reqId,
        ...(t !== null ? { timestamp: iso(t) } : {}),
        message: { id, model: 'claude-m', usage: { input_tokens: input, output_tokens: 0, cache_read_input_tokens: 0 } }
      })
    writeFileSync(
      join(claudeDir, 'csid-shared.jsonl'),
      [
        claudeRow('s1', 'sr1', now - 5400, 9000),
        claudeRow('s2', 'sr2', now - 600, 1000)
      ].join('\n') + '\n',
      'utf8'
    )
    writeFileSync(
      join(claudeDir, 'csid-overlap.jsonl'),
      [
        claudeRow('o1', 'or1', now - 8800, 300),
        claudeRow('o2', 'or2', now - 7000, 400),
        claudeRow('o3', 'or3', now - 3000, 500),
        claudeRow('o4', 'or4', null, 600)
      ].join('\n') + '\n',
      'utf8'
    )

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
                chat: { id: 'sess-spec-1', kind: 'chat' },
                links: [
                  { kind: 'url', ref: 'https://github.com/acme/alpha/issues/100' },
                  { kind: 'dispatch', ref: 'ctx_d2' },
                  { kind: 'dispatch', ref: 'ctx_o2' }
                ]
              }
            ]
          } as T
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
              updatedAt: iso(now - 60),
              subIssues: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    number: 101,
                    title: 'Build API',
                    state: 'OPEN',
                    url: 'https://github.com/acme/alpha/issues/101',
                    labels: { nodes: [] },
                    blockedBy: { nodes: [] },
                    closedByPullRequestsReferences: { nodes: [] }
                  }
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
    const dispatchesOf = (tl: { tasks: Record<string, { dispatches: Array<{ id: string; tokensTotal: number }> }> }) =>
      Object.values(tl.tasks).flatMap((t) => t.dispatches)
    const findDisp = (tl: { tasks: Record<string, { dispatches: Array<{ id: string; tokensTotal: number }> }> }, id: string) =>
      dispatchesOf(tl).find((d) => d.id === id)

    const all = await worker.request('timeline.load', { botName: 'alpha-bot', range: 'all' })
    assert.equal(findDisp(all, 'ctx_d1')?.tokensTotal, 9000)
    assert.equal(findDisp(all, 'ctx_d2')?.tokensTotal, 1000)
    assert.equal(findDisp(all, 'ctx_o1')?.tokensTotal, 300)
    assert.equal(findDisp(all, 'ctx_o2')?.tokensTotal, 0)
    assert.equal(all.tokens?.bucket.total, 10300)
    assert.equal(all.tokens?.pending.total, 1500)
    assert.equal(all.tokens?.pendingEvents, 3)

    const hour = await worker.request('timeline.load', { botName: 'alpha-bot', range: '1h' })
    assert.equal(hour.range, '1h')
    assert.equal(hour.tokens?.bucket.total, 1000)
    assert.ok(hour.tokens?.windowStart !== null && Math.abs((hour.tokens?.windowStart as number) - (now - 3600)) < 10)
    assert.equal(findDisp(hour, 'ctx_d2')?.tokensTotal, 1000)
    assert.equal(findDisp(hour, 'ctx_d1')?.tokensTotal, 0)

    // Selecting a single Run must not make the shared session exclusive to that Run's dispatch.
    const run1 = await worker.request('timeline.load', { runId: 'run_1', range: 'all' })
    assert.equal(findDisp(run1, 'ctx_d1')?.tokensTotal, 9000)
    assert.equal(findDisp(run1, 'ctx_o1')?.tokensTotal, 300)
    assert.equal(run1.tokens?.bucket.total, 9300)
    assert.equal(run1.tokens?.pending.total, 1500)

    const run2 = await worker.request('timeline.load', { runId: 'run_2', range: 'all' })
    assert.equal(findDisp(run2, 'ctx_d2')?.tokensTotal, 1000)
    assert.equal(findDisp(run2, 'ctx_o2')?.tokensTotal, 0)
    assert.equal(run2.tokens?.bucket.total, 1000)
    assert.equal(run2.tokens?.pending.total, 1500)

    await worker.deactivate()
  } finally {
    runtimeHolder.current?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
