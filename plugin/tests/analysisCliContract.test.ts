import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createWorkerRuntime, type WorkerRuntimeController } from '../src/worker.ts'
import type { AnalysisCliResult, AnalysisCliRunner } from '../src/analysisChat.ts'

const CHAT_ID = '11111111-2222-4333-8444-555555555555'
const CHAT_ADDRESS = `orca_session_id:${CHAT_ID}`
const PHYSICAL_WORKTREE = 'wt-physical-safe'
const OMP_MODEL = 'deepseek/provider-model-1'

const IDENTITY_WORKSPACE = {
  id: 'identity:github.com/acme/alpha',
  kind: 'worktree',
  name: 'safe-wt',
  projectId: 'repo1',
  path: '/tmp/safe-wt',
  branch: 'refs/heads/main',
  hostId: 'local',
  status: { state: 'active', unread: false, terminalCount: 1, lastActivityAt: null }
}

function makeEnv() {
  const root = mkdtempSync(join(tmpdir(), 'specdag-cli-contract-'))
  const orcaDir = join(root, 'orca')
  const home = join(root, 'home')
  mkdirSync(orcaDir, { recursive: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(join(orcaDir, 'plugins-data'), { recursive: true })
  const skillDir = join(home, '.agents', 'skills', 'analyze-task')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: analyze-task\nversion: 1.0.0\n---\n# test\n', 'utf8')
  return { root, orcaDir, home, indexDir: join(orcaDir, 'plugins-data') }
}

type CliCall = { args: string[]; at: number; timeoutMs: number | undefined }
type CliHandler = (args: string[], timeoutMs?: number) => AnalysisCliResult | Promise<AnalysisCliResult>

function jsonResult(result: unknown, exitCode = 0): AnalysisCliResult {
  return { exitCode, stdout: JSON.stringify({ id: 'local', ok: true, result }), stderr: '' }
}

function jsonError(code: string, message: string, data?: unknown, exitCode = 1): AnalysisCliResult {
  return {
    exitCode,
    stdout: JSON.stringify({ id: 'local', ok: false, error: { code, message, ...(data ? { data } : {}) } }),
    stderr: ''
  }
}

type Overrides = {
  models?: CliHandler
  launch?: CliHandler
  show?: CliHandler
  send?: CliHandler
  wait?: CliHandler
  worktreeShow?: CliHandler
  agentList?: CliHandler
}

type Harness = { runner: AnalysisCliRunner; calls: CliCall[] }

function realCli(overrides?: Overrides): Harness {
  const calls: CliCall[] = []
  const runner: AnalysisCliRunner = {
    available: true,
    discovery: '测试注入',
    async run(args: string[], options?: { timeoutMs?: number }): Promise<AnalysisCliResult> {
      calls.push({ args, at: Date.now(), timeoutMs: options?.timeoutMs })
      if (args.length === 1 && args[0] === '--version') return { exitCode: 0, stdout: '1.4.323-mock\n', stderr: '' }
      if (args[0] === 'agent' && args[1] === 'launch' && args.includes('--help')) {
        return { exitCode: 0, stdout: 'Usage: orca agent launch ... --model <id> --surface chat|terminal --worktree <selector>\n', stderr: '' }
      }
      if (args[0] === 'worktree' && args[1] === 'show') {
        if (overrides?.worktreeShow) return overrides.worktreeShow(args)
        return jsonResult({ worktreeId: PHYSICAL_WORKTREE, worktree: { id: PHYSICAL_WORKTREE } })
      }
      if (args[0] === 'agent' && args[1] === 'models') {
        if (overrides?.models) return overrides.models(args)
        return jsonResult({ agent: 'omp', models: [{ id: OMP_MODEL, label: 'Mock OMP model' }] })
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        if (overrides?.agentList) return overrides.agentList(args)
        return jsonResult({ agents: [] })
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        if (overrides?.launch) return overrides.launch(args)
        return jsonResult({
          outcome: {
            kind: 'structured',
            sessionId: CHAT_ID,
            handle: `structured-agent-session-${CHAT_ID}`
          },
          worktreeId: PHYSICAL_WORKTREE,
          receipt: { mode: 'structured', preferred: 'structured', reason: 'requested', detail: 'Started as native chat' },
          operationId: 'op-real-1',
          prompt: { delivery: 'submit', outcome: 'not_requested' }
        })
      }
      if (args[0] === 'agent' && args[1] === 'show') {
        if (overrides?.show) return overrides.show(args)
        return jsonResult({
          orcaSessionId: CHAT_ID,
          kind: 'chat',
          places: [
            {
              orcaSessionId: CHAT_ID,
              kind: 'chat',
              agent: 'omp',
              state: 'waiting',
              worktreeId: PHYSICAL_WORKTREE,
              workspace: 'safe-wt',
              hostId: 'local',
              paneKey: 'pane-1',
              title: 'AI 分析',
              updatedAt: Date.now()
            }
          ]
        })
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        if (overrides?.send) return overrides.send(args)
        return jsonResult({
          status: 'accepted',
          receipt: {
            v: 1,
            kind: 'chat',
            orcaSessionId: CHAT_ID,
            requestId: 'req-real-1',
            delivery: 'admitted_submitted',
            chat: { sessionId: CHAT_ID, operationId: 'op-send-1', fingerprint: 'fp', epoch: '1' }
          }
        })
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        if (overrides?.wait) return overrides.wait(args)
        return jsonResult({ requestId: 'req-real-1', status: 'timed_out', stage: 'turn_running' }, 2)
      }
      return jsonError('unexpected_call', 'unexpected CLI call: ' + args.join(' '))
    }
  }
  return { runner, calls }
}

function assertLocalJson(call: CliCall, label: string) {
  const idx = call.args.indexOf('--environment')
  assert.ok(idx >= 0, `${label} 缺少 --environment`)
  assert.equal(call.args[idx + 1], 'local', `${label} 必须强制 --environment local`)
  assert.equal(call.args.filter((a) => a === '--environment').length, 1, `${label} 不得重复 --environment`)
  assert.equal(call.args.filter((a) => a === '--json').length, 1, `${label} 必须恰好一个 --json`)
}

function launchCall(calls: CliCall[]): CliCall {
  const call = calls.find((c) => c.args[0] === 'agent' && c.args[1] === 'launch' && !c.args.includes('--help'))
  assert.ok(call, 'expected one launch call')
  return call
}

type MountOptions = {
  env?: ReturnType<typeof makeEnv>
  cli?: Harness
  workspaces?: Array<Record<string, unknown>>
  showAttempts?: number
  hostResults?: Record<string, unknown>
  sleep?: (ms: number) => Promise<void>
}

async function mountContractWorker(options?: MountOptions) {
  const env = options?.env ?? makeEnv()
  const cli = options?.cli ?? realCli()
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write', 'agent:read'],
    results: {
      'agents.list': { agents: [] },
      'workspace.list': { workspaces: options?.workspaces ?? [IDENTITY_WORKSPACE], truncated: false },
      ...(options?.hostResults ?? {})
    }
  })
  const runtime: { current: WorkerRuntimeController | null } = { current: null }
  const customModule = {
    default(orca: OrcaWorkerApi) {
      runtime.current = createWorkerRuntime(orca, {
        orcaAppDir: env.orcaDir,
        cli: {
          async runJson<T>(): Promise<T | null> {
            return null
          }
        },
        analysisCli: cli.runner,
        analysisHomeDir: env.home,
        analysisIndexDir: env.indexDir,
        analysisShowAttempts: options?.showAttempts ?? 1,
        ...(options?.sleep ? { analysisSleep: options.sleep } : {})
      })
      return runtime.current
    },
    deactivate() {
      runtime.current?.dispose()
    }
  }
  const worker = await mountWorker(customModule, { host })
  return { worker, host, env, cli }
}

test('real CLI skeleton: identity selector is not double-prefixed, local environment is forced, OMP model is passed explicitly and Chat is sent once', async () => {
  const cli = realCli()
  const mounted = await mountContractWorker({ cli })
  try {
    const { worker } = mounted
    // selector mapping table: identity:/folder: keep their own prefix; raw worktree id gets id:.
    const caps = await worker.request('analysis.chat.capabilities', { workspaceId: IDENTITY_WORKSPACE.id, agent: 'omp' })
    assert.deepEqual(
      caps.workspaces.map((w) => ({ id: w.id, selector: w.selector })),
      [
        { id: 'identity:github.com/acme/alpha', selector: 'identity:github.com/acme/alpha' }
      ]
    )
    assert.deepEqual(caps.models.ids, [OMP_MODEL])

    const modelsCall = cli.calls.find((c) => c.args[0] === 'agent' && c.args[1] === 'models')
    assert.ok(modelsCall)
    assertLocalJson(modelsCall!, 'agent models')
    assert.equal(modelsCall!.args[modelsCall!.args.indexOf('--worktree') + 1], 'identity:github.com/acme/alpha')
    assert.ok((modelsCall!.timeoutMs ?? 0) >= 95_000, 'agent models timeout must cover 90s catalog budget')

    const record = await worker.request('analysis.chat.start', {
      analysisId: 'analysis-real-1',
      agent: 'omp',
      model: OMP_MODEL,
      workspaceId: IDENTITY_WORKSPACE.id,
      prompt: '$analyze-task 分析耗时',
      summary: '脱敏摘要：耗时 90 分钟',
      questionType: '耗时'
    })
    assert.equal(record.status, 'accepted')
    assert.equal(record.accepted, true)
    assert.equal(record.succeeded, false)
    assert.equal(record.sessionId, CHAT_ID)
    assert.equal(record.sessionAddress, CHAT_ADDRESS)
    assert.equal(record.requestId, 'req-real-1')
    assert.equal(record.target.physicalWorktreeId, PHYSICAL_WORKTREE)
    assert.equal(record.target.model, OMP_MODEL)
    assert.equal(record.target.worktreeSelector, 'identity:github.com/acme/alpha')

    const launch = launchCall(cli.calls)
    assertLocalJson(launch, 'agent launch')
    assert.equal(launch.args[launch.args.indexOf('--agent') + 1], 'omp')
    assert.equal(launch.args[launch.args.indexOf('--model') + 1], OMP_MODEL)
    assert.equal(launch.args[launch.args.indexOf('--worktree') + 1], 'identity:github.com/acme/alpha')
    assert.equal(launch.args[launch.args.indexOf('--surface') + 1], 'chat')
    assert.ok(launch.args.includes('--focus'))

    const wtShow = cli.calls.find((c) => c.args[0] === 'worktree' && c.args[1] === 'show')
    assert.ok(wtShow)
    assertLocalJson(wtShow!, 'worktree show')
    assert.equal(wtShow!.args[wtShow!.args.indexOf('--worktree') + 1], 'identity:github.com/acme/alpha')

    const agentList = cli.calls.find((c) => c.args[0] === 'agent' && c.args[1] === 'list')
    assert.ok(agentList, 'preflight must read Orca session IDs via agent list')
    assertLocalJson(agentList!, 'agent list')
    assert.equal(agentList!.args[agentList!.args.indexOf('--worktree') + 1], 'identity:github.com/acme/alpha')

    const show = cli.calls.find((c) => c.args[0] === 'agent' && c.args[1] === 'show')
    assert.ok(show)
    assertLocalJson(show!, 'agent show')
    assert.equal(show!.args[2], CHAT_ADDRESS)

    const sends = cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send')
    assert.equal(sends.length, 1)
    assertLocalJson(sends[0], 'agent send')
    assert.equal(sends[0].args[2], CHAT_ADDRESS)
    assert.ok(sends[0].args[3].includes('$analyze-task'))

    assert.equal(mounted.host.calls.some((c) => c.method === 'agent.launch' || c.method === 'terminal.sendText' || c.method === 'terminal.create'), false)
  } finally {
    await mounted.worker.deactivate()
    rmSync(mounted.env.root, { recursive: true, force: true })
  }
})

test('selector mapping keeps identity:/folder: prefixes and launch receipt must be result.outcome, not result.launch.outcome', async () => {
  const folderWs = { ...IDENTITY_WORKSPACE, id: 'folder:folder-1', name: 'folder-ws', kind: 'folder' }
  const rawWs = { ...IDENTITY_WORKSPACE, id: 'repo1::/work/raw', name: 'raw-wt' }
  const cli = realCli()
  const mounted = await mountContractWorker({ cli, workspaces: [IDENTITY_WORKSPACE, folderWs, rawWs] })
  try {
    const caps = await mounted.worker.request('analysis.chat.capabilities', { agent: 'omp' })
    assert.deepEqual(
      caps.workspaces.map((w) => ({ id: w.id, selector: w.selector })),
      [
        { id: 'identity:github.com/acme/alpha', selector: 'identity:github.com/acme/alpha' },
        { id: 'folder:folder-1', selector: 'folder:folder-1' },
        { id: 'repo1::/work/raw', selector: 'id:repo1::/work/raw' }
      ]
    )
  } finally {
    await mounted.worker.deactivate()
    rmSync(mounted.env.root, { recursive: true, force: true })
  }

  // 真实 CLI 只有 result.outcome；若错误地读到 result.launch.outcome，必须停在未确认、不能发送。
  const nestedCli = realCli({
    launch: () =>
      jsonResult({
        launch: { outcome: { kind: 'structured', sessionId: CHAT_ID, handle: `structured-agent-session-${CHAT_ID}` } },
        worktreeId: PHYSICAL_WORKTREE,
        receipt: { detail: 'nested wrong shape' }
      })
  })
  const nested = await mountContractWorker({ cli: nestedCli })
  try {
    const record = await nested.worker.request('analysis.chat.start', {
      analysisId: 'analysis-nested-outcome',
      agent: 'omp',
      model: OMP_MODEL,
      workspaceId: IDENTITY_WORKSPACE.id,
      prompt: '$analyze-task',
      summary: '脱敏摘要'
    })
    assert.equal(record.status, 'launch_unconfirmed')
    assert.equal(record.error?.code, 'launch_receipt_malformed')
    assert.equal(record.sessionId, null)
    assert.equal(nestedCli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length, 0)
    assert.equal(nestedCli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'show').length, 0)
  } finally {
    await nested.worker.deactivate()
    rmSync(nested.env.root, { recursive: true, force: true })
  }
})

test('workspace identity requires exact launch worktreeId and agent show place worktreeId; same display name never passes', async () => {
  const cases: Array<{
    name: string
    launch?: CliHandler
    show?: CliHandler
    code: string
    sendBlocked?: boolean
    sessionId?: string | null
  }> = [
    {
      name: 'launch worktreeId differs from resolved target',
      launch: () => jsonResult({ outcome: { kind: 'structured', sessionId: CHAT_ID }, worktreeId: 'wt-other', receipt: { detail: 'other' } }),
      code: 'launch_workspace_mismatch',
      sessionId: null
    },
    {
      name: 'launch worktreeId missing',
      launch: () => jsonResult({ outcome: { kind: 'structured', sessionId: CHAT_ID }, receipt: { detail: 'missing' } }),
      code: 'launch_workspace_missing',
      sessionId: null
    },
    {
      name: 'show place has same workspace name but different physical worktreeId',
      show: () =>
        jsonResult({
          orcaSessionId: CHAT_ID,
          kind: 'chat',
          places: [{ kind: 'chat', worktreeId: 'wt-other', workspace: 'safe-wt', hostId: 'local', orcaSessionId: CHAT_ID }]
        }),
      code: 'identity_place_conflict'
    },
    {
      name: 'show place has expected worktreeId but wrong host',
      show: () =>
        jsonResult({
          orcaSessionId: CHAT_ID,
          kind: 'chat',
          places: [{ kind: 'chat', worktreeId: PHYSICAL_WORKTREE, workspace: 'safe-wt', hostId: 'remote', orcaSessionId: CHAT_ID }]
        }),
      code: 'identity_place_conflict'
    },
    {
      name: 'show places empty',
      show: () => jsonResult({ orcaSessionId: CHAT_ID, kind: 'chat', places: [] }),
      code: 'identity_places_unpublished'
    },
    {
      name: 'show place is terminal',
      show: () =>
        jsonResult({
          orcaSessionId: CHAT_ID,
          kind: 'chat',
          places: [{ kind: 'terminal', worktreeId: PHYSICAL_WORKTREE, workspace: 'safe-wt', hostId: 'local' }]
        }),
      code: 'identity_not_chat'
    }
  ]
  for (const c of cases) {
    const env = makeEnv()
    const cli = realCli({ launch: c.launch, show: c.show })
    const mounted = await mountContractWorker({ env, cli, showAttempts: 1 })
    try {
      const record = await mounted.worker.request('analysis.chat.start', {
        analysisId: 'analysis-identity-case',
        agent: 'omp',
        model: OMP_MODEL,
        workspaceId: IDENTITY_WORKSPACE.id,
        prompt: '$analyze-task',
        summary: '脱敏摘要'
      })
      assert.equal(record.status, 'launch_unconfirmed', c.name)
      assert.equal(record.error?.code, c.code, c.name)
      assert.equal(record.sessionId, c.sessionId === undefined ? CHAT_ID : c.sessionId, c.name)
      assert.equal(record.accepted, false, c.name)
      assert.equal(cli.calls.filter((x) => x.args[0] === 'agent' && x.args[1] === 'send').length, 0, c.name)
    } finally {
      await mounted.worker.deactivate()
      rmSync(env.root, { recursive: true, force: true })
    }
  }
})

test('existing-session guard uses Orca IDs from agent list, never provider session ids from agents.list', async () => {
  // Provider 形式的 host sessionId 与启动返回的 Orca ID 相同也不能误判或漏判；只有 CLI agent list 的 orcaSessionId 是有效集合。
  {
    const env = makeEnv()
    const cli = realCli()
    const mounted = await mountContractWorker({
      env,
      cli,
      hostResults: {
        'agents.list': {
          agents: [{ terminalId: 'term-1', sessionId: CHAT_ID, providerSessionId: 'provider-1', title: 'provider id row' }]
        }
      }
    })
    try {
      const record = await mounted.worker.request('analysis.chat.start', {
        analysisId: 'analysis-provider-id',
        agent: 'omp',
        model: OMP_MODEL,
        workspaceId: IDENTITY_WORKSPACE.id,
        prompt: '$analyze-task',
        summary: '脱敏摘要'
      })
      assert.equal(record.status, 'accepted')
      assert.equal(record.sessionId, CHAT_ID)
    } finally {
      await mounted.worker.deactivate()
      rmSync(env.root, { recursive: true, force: true })
    }
  }
  {
    const env = makeEnv()
    const cli = realCli({
      agentList: () => jsonResult({ agents: [{ orcaSessionId: CHAT_ADDRESS, worktreeId: PHYSICAL_WORKTREE, kind: 'chat' }] })
    })
    const mounted = await mountContractWorker({ env, cli })
    try {
      const record = await mounted.worker.request('analysis.chat.start', {
        analysisId: 'analysis-existing-orca-id',
        agent: 'omp',
        model: OMP_MODEL,
        workspaceId: IDENTITY_WORKSPACE.id,
        prompt: '$analyze-task',
        summary: '脱敏摘要'
      })
      assert.equal(record.status, 'launch_unconfirmed')
      assert.equal(record.error?.code, 'existing_session_returned')
      assert.equal(record.sessionId, null)
      assert.equal(cli.calls.filter((x) => x.args[0] === 'agent' && x.args[1] === 'send').length, 0)
    } finally {
      await mounted.worker.deactivate()
      rmSync(env.root, { recursive: true, force: true })
    }
  }
})

test('runner budgets cover wait grace and model catalog; refused errors classify as rejected; wait checks Orca session ID and replay keeps local env', async () => {
  const env = makeEnv()
  let waitCalls = 0
  const cli = realCli({
    wait: (args) => {
      waitCalls += 1
      return jsonResult({ requestId: 'req-real-1', orcaSessionId: CHAT_ID, status: 'timed_out', stage: 'turn_running' }, 2)
    }
  })
  const mounted = await mountContractWorker({ env, cli })
  try {
    const started = await mounted.worker.request('analysis.chat.start', {
      analysisId: 'analysis-timeouts',
      agent: 'omp',
      model: OMP_MODEL,
      workspaceId: IDENTITY_WORKSPACE.id,
      prompt: '$analyze-task',
      summary: '脱敏摘要'
    })
    assert.equal(started.status, 'accepted')

    const running3 = await mounted.worker.request('analysis.chat.wait', { analysisId: 'analysis-timeouts', timeoutSec: 3 })
    assert.equal(running3.status, 'running')
    const wait3 = cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'wait').at(-1)!
    assertLocalJson(wait3, 'agent wait 3s')
    assert.ok((wait3.timeoutMs ?? 0) >= 3_000 + 15_000, 'wait 3s must exceed CLI timeout+grace+margin')

    const running600 = await mounted.worker.request('analysis.chat.wait', { analysisId: 'analysis-timeouts', timeoutSec: 600 })
    assert.equal(running600.status, 'running')
    const wait600 = cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'wait').at(-1)!
    assertLocalJson(wait600, 'agent wait 600s')
    assert.ok((wait600.timeoutMs ?? 0) >= 600_000 + 15_000, 'wait 600s must exceed CLI timeout+grace+margin')
    assert.equal(waitCalls, 2)
  } finally {
    await mounted.worker.deactivate()
    rmSync(env.root, { recursive: true, force: true })
  }

  // 真实 CLI 把 refused 抛成 ok:false；明确拒绝码应归为 send_rejected。
  for (const code of ['send_refused', 'agent_session_not_ready', 'agent_terminal_handle', 'agent_no_transcript']) {
    const envRefused = makeEnv()
    const cliRefused = realCli({
      send: () => jsonError(code, 'Agent refused the message. Nothing was sent.')
    })
    const mountedRefused = await mountContractWorker({ env: envRefused, cli: cliRefused })
    try {
      const record = await mountedRefused.worker.request('analysis.chat.start', {
        analysisId: 'analysis-refused-' + code,
        agent: 'omp',
        model: OMP_MODEL,
        workspaceId: IDENTITY_WORKSPACE.id,
        prompt: '$analyze-task',
        summary: '脱敏摘要'
      })
      assert.equal(record.status, 'send_rejected', code)
      assert.equal(record.error?.code, code, code)
      assert.equal(record.retryKind, 'none', code)
      assert.equal(cliRefused.calls.filter((x) => x.args[0] === 'agent' && x.args[1] === 'send').length, 1, code)
    } finally {
      await mountedRefused.worker.deactivate()
      rmSync(envRefused.root, { recursive: true, force: true })
    }
  }

  // wait 回执中的 Orca 会话 ID 不一致时不得标记成功。
  {
    const envMismatch = makeEnv()
    const cliMismatch = realCli({
      wait: () => jsonResult({ requestId: 'req-real-1', orcaSessionId: 'other-session-id', status: 'done', turn: 'own', outcome: 'success' })
    })
    const mountedMismatch = await mountContractWorker({ env: envMismatch, cli: cliMismatch })
    try {
      await mountedMismatch.worker.request('analysis.chat.start', {
        analysisId: 'analysis-wait-mismatch',
        agent: 'omp',
        model: OMP_MODEL,
        workspaceId: IDENTITY_WORKSPACE.id,
        prompt: '$analyze-task',
        summary: '脱敏摘要'
      })
      const waited = await mountedMismatch.worker.request('analysis.chat.wait', { analysisId: 'analysis-wait-mismatch' })
      assert.equal(waited.status, 'unconfirmed')
      assert.equal(waited.succeeded, false)
      assert.equal(waited.error?.code, 'wait_session_mismatch')
    } finally {
      await mountedMismatch.worker.deactivate()
      rmSync(envMismatch.root, { recursive: true, force: true })
    }
  }

  // 模型目录失败不静默回退；保留真实错误码，手填模型仍可继续。
  {
    const envModel = makeEnv()
    const cliModel = realCli({
      models: () => jsonError('model_catalog_timeout', 'model catalog timed out')
    })
    const mountedModel = await mountContractWorker({ env: envModel, cli: cliModel })
    try {
      const caps = await mountedModel.worker.request('analysis.chat.capabilities', { workspaceId: IDENTITY_WORKSPACE.id, agent: 'omp' })
      assert.deepEqual(caps.models.ids, [])
      assert.ok((caps.models.hint || '').includes('model_catalog_timeout'))
      const record = await mountedModel.worker.request('analysis.chat.start', {
        analysisId: 'analysis-manual-model',
        agent: 'omp',
        model: OMP_MODEL,
        workspaceId: IDENTITY_WORKSPACE.id,
        prompt: '$analyze-task',
        summary: '脱敏摘要'
      })
      assert.equal(record.status, 'accepted')
      const launch = launchCall(cliModel.calls)
      assert.equal(launch.args[launch.args.indexOf('--model') + 1], OMP_MODEL)
    } finally {
      await mountedModel.worker.deactivate()
      rmSync(envModel.root, { recursive: true, force: true })
    }
  }

  // replay send 仍强制本地环境、只重放原请求 ID。
  {
    const envReplay = makeEnv()
    let sendCount = 0
    const cliReplay = realCli({
      send: (args) => {
        sendCount += 1
        if (args.includes('--retry-request')) {
          return jsonResult({
            status: 'accepted',
            receipt: { v: 1, kind: 'chat', orcaSessionId: CHAT_ID, requestId: 'req-lost-9', delivery: 'admitted_submitted' }
          })
        }
        return jsonError('runtime_timeout', 'send timed out', { orchestrationRequestId: 'req-lost-9' })
      }
    })
    const mountedReplay = await mountContractWorker({ env: envReplay, cli: cliReplay })
    try {
      const started = await mountedReplay.worker.request('analysis.chat.start', {
        analysisId: 'analysis-replay-local',
        agent: 'omp',
        model: OMP_MODEL,
        workspaceId: IDENTITY_WORKSPACE.id,
        prompt: '$analyze-task',
        summary: '脱敏摘要'
      })
      assert.equal(started.status, 'send_unconfirmed')
      assert.equal(started.retryKind, 'send')
      const replayed = await mountedReplay.worker.request('analysis.chat.replay', { analysisId: 'analysis-replay-local' })
      assert.equal(replayed.status, 'accepted')
      assert.equal(sendCount, 2)
      const replaySend = cliReplay.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').at(-1)!
      assertLocalJson(replaySend, 'agent send replay')
      assert.equal(replaySend.args.includes('--retry-request'), true)
      assert.equal(replaySend.args[replaySend.args.indexOf('--retry-request') + 1], 'req-lost-9')
    } finally {
      await mountedReplay.worker.deactivate()
      rmSync(envReplay.root, { recursive: true, force: true })
    }
  }
})

test('agent show retries with backoff: first two empty places then valid place is accepted, and default production sleep waits', async () => {
  // injected sleep: verify retries wait.
  {
    const env = makeEnv()
    let showCount = 0
    const sleeps: number[] = []
    const cli = realCli({
      show: () => {
        showCount += 1
        if (showCount < 3) return jsonResult({ orcaSessionId: CHAT_ID, kind: 'chat', places: [] })
        return jsonResult({
          orcaSessionId: CHAT_ID,
          kind: 'chat',
          places: [{ kind: 'chat', worktreeId: PHYSICAL_WORKTREE, workspace: 'safe-wt', hostId: 'local', orcaSessionId: CHAT_ID }]
        })
      }
    })
    const mounted = await mountContractWorker({
      env,
      cli,
      showAttempts: 3,
      sleep: async (ms) => {
        sleeps.push(ms)
      }
    })
    try {
      const record = await mounted.worker.request('analysis.chat.start', {
        analysisId: 'analysis-show-backoff',
        agent: 'omp',
        model: OMP_MODEL,
        workspaceId: IDENTITY_WORKSPACE.id,
        prompt: '$analyze-task',
        summary: '脱敏摘要'
      })
      assert.equal(record.status, 'accepted')
      assert.equal(showCount, 3)
      assert.equal(sleeps.length, 2)
      assert.ok(sleeps.every((ms) => ms >= 100), 'retry sleeps must be real backoff')
      assert.equal(cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length, 1)
    } finally {
      await mounted.worker.deactivate()
      rmSync(env.root, { recursive: true, force: true })
    }
  }

  // no injected sleep: production path still has backoff (>150ms across two retries).
  {
    const env = makeEnv()
    let showCount = 0
    const cli = realCli({
      show: () => {
        showCount += 1
        if (showCount < 3) return jsonResult({ orcaSessionId: CHAT_ID, kind: 'chat', places: [] })
        return jsonResult({
          orcaSessionId: CHAT_ID,
          kind: 'chat',
          places: [{ kind: 'chat', worktreeId: PHYSICAL_WORKTREE, workspace: 'safe-wt', hostId: 'local', orcaSessionId: CHAT_ID }]
        })
      }
    })
    const mounted = await mountContractWorker({ env, cli, showAttempts: 3 })
    try {
      const startedAt = Date.now()
      const record = await mounted.worker.request('analysis.chat.start', {
        analysisId: 'analysis-show-default-backoff',
        agent: 'omp',
        model: OMP_MODEL,
        workspaceId: IDENTITY_WORKSPACE.id,
        prompt: '$analyze-task',
        summary: '脱敏摘要'
      })
      const elapsed = Date.now() - startedAt
      assert.equal(record.status, 'accepted')
      assert.equal(showCount, 3)
      assert.ok(elapsed >= 150, `default retry backoff should wait, elapsed=${elapsed}`)
    } finally {
      await mounted.worker.deactivate()
      rmSync(env.root, { recursive: true, force: true })
    }
  }
})
