import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mockHost, mountWorker, test, type MockHost, type TestWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createWorkerRuntime, type WorkerRuntimeController } from '../src/worker.ts'
import type { AnalysisCliResult, AnalysisCliRunner } from '../src/analysisChat.ts'

type CliCall = { args: string[]; at: number }

type TestEnv = { root: string; orcaDir: string; home: string; indexDir: string }

function makeEnv(options?: { withSkill?: boolean; withIndexRoot?: boolean }): TestEnv {
  const root = mkdtempSync(join(tmpdir(), 'specdag-analysis-chat-'))
  const orcaDir = join(root, 'orca')
  const home = join(root, 'home')
  mkdirSync(orcaDir, { recursive: true })
  mkdirSync(home, { recursive: true })
  if (options?.withIndexRoot !== false) {
    mkdirSync(join(orcaDir, 'plugins-data'), { recursive: true })
  }
  if (options?.withSkill !== false) {
    const skillDir = join(home, '.agents', 'skills', 'analyze-task')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), '# analyze-task 测试材料\n', 'utf8')
  }
  return { root, orcaDir, home, indexDir: join(orcaDir, 'plugins-data') }
}

type CliHandler = (args: string[]) => AnalysisCliResult | Promise<AnalysisCliResult>

function routedCli(handler: CliHandler, options?: { discovery?: string; available?: boolean }) {
  const calls: CliCall[] = []
  const runner: AnalysisCliRunner = {
    available: options?.available ?? true,
    discovery: options?.discovery ?? '测试注入',
    async run(args: string[]): Promise<AnalysisCliResult> {
      calls.push({ args, at: Date.now() })
      return await handler(args)
    }
  }
  return { runner, calls }
}

function jsonResult(result: unknown, exitCode = 0): AnalysisCliResult {
  return { exitCode, stdout: JSON.stringify({ id: 'local', ok: true, result }), stderr: '' }
}

function jsonError(code: string, message: string, data?: unknown, exitCode = 1): AnalysisCliResult {
  return {
    exitCode,
    stdout: JSON.stringify({ id: 'local', ok: false, error: { code, message, ...(data !== undefined ? { data } : {}) } }),
    stderr: ''
  }
}

function workspaceListResult(workspaces: Array<Record<string, unknown>>) {
  return {
    'workspace.list': {
      workspaces,
      truncated: false
    }
  }
}

const SAFE_WORKSPACE = {
  id: 'wt-safe',
  kind: 'worktree',
  name: 'safe-wt',
  projectId: 'repo1',
  path: '/tmp/safe-wt',
  branch: 'refs/heads/main',
  hostId: 'local',
  status: { state: 'active', unread: false, terminalCount: 1, lastActivityAt: null }
}

type Mounted = {
  worker: TestWorker
  host: MockHost
  runtime: { current: WorkerRuntimeController | null }
  env: TestEnv
}

async function mountAnalysisWorker(options: {
  env?: TestEnv
  cli?: AnalysisCliRunner
  workspaces?: Array<Record<string, unknown>>
  capabilities?: string[]
  hostResults?: Record<string, unknown>
  showAttempts?: number
  host?: MockHost
}): Promise<Mounted> {
  const env = options.env ?? makeEnv()
  const host =
    options.host ??
    mockHost({
      capabilities: options.capabilities ?? ['storage:own', 'settings:own', 'workspace:read', 'workspace:write', 'agent:read'],
      results: {
        'agents.list': { agents: [] },
        ...workspaceListResult(options.workspaces ?? [SAFE_WORKSPACE]),
        ...(options.hostResults ?? {})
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
        analysisCli: options.cli,
        analysisHomeDir: env.home,
        analysisIndexDir: env.indexDir,
        analysisShowAttempts: options.showAttempts ?? 1,
        analysisSleep: async () => undefined
      })
      return runtime.current
    },
    deactivate() {
      runtime.current?.dispose()
    }
  }
  const worker = await mountWorker(customModule, { host })
  return { worker, host, runtime, env }
}

test('analysis chat capabilities expose host version, CLI, Skill, private index, workspace and untested limits without launching or sending', async () => {
  const env = makeEnv()
  try {
    const cli = routedCli((args) => {
      if (args.length === 1 && args[0] === '--version') return { exitCode: 0, stdout: '1.4.323-mock\n', stderr: '' }
      if (args[0] === 'agent' && args[1] === 'launch' && args.includes('--help')) {
        return { exitCode: 0, stdout: 'Usage: orca agent launch ... [--surface chat|terminal] [--focus] ...\n', stderr: '' }
      }
      return jsonError('unexpected_call', 'unexpected CLI call: ' + args.join(' '))
    })
    const mounted = await mountAnalysisWorker({ env, cli: cli.runner })
    try {
      const caps = await mounted.worker.request('analysis.chat.capabilities', { workspaceId: 'wt-safe' })
      assert.equal(caps.host.apiMajor, 1)
      assert.equal(caps.host.version, '1.4.323-mock')
      assert.equal(caps.cli.available, true)
      assert.equal(caps.cli.version, '1.4.323-mock')
      assert.equal(caps.cli.supportsChatSurface, true)
      assert.equal(caps.skill.available, true)
      assert.equal(caps.skill.name, 'analyze-task')
      assert.equal(caps.privateIndex.available, true)
      assert.ok(caps.privateIndex.location.includes('analysis-index.sqlite'))
      assert.ok(caps.privateIndex.location.includes('plugins-data'))
      assert.deepEqual(
        caps.workspaces.map((w) => ({ id: w.id, selector: w.selector, hostId: w.hostId })),
        [{ id: 'wt-safe', selector: 'id:wt-safe', hostId: 'local' }]
      )
      assert.equal(
        caps.identityVerification.method,
        'orca worktree show + launch.worktreeId + agent show places[].worktreeId + hostId 精确匹配'
      )
      assert.equal(caps.focus.tested, false)
      assert.equal(caps.focus.supported, null)
      assert.equal(caps.review.tested, false)
      assert.equal(caps.review.supported, null)
      assert.equal(caps.controlled.state, 'not_run')
      assert.equal(caps.controlled.hostVersion, '1.4.323-mock')
      assert.equal(caps.controlled.workspace, 'safe-wt')
      assert.deepEqual(caps.initializationHints, [])

      // 能力探测只读：不触发 launch/send，也不调用宿主终端接口。
      assert.deepEqual(
        cli.calls.map((c) => c.args),
        [['--version'], ['agent', 'launch', '--help']]
      )
      assert.equal(mounted.host.calls.some((c) => c.method === 'agent.launch' || c.method === 'terminal.sendText'), false)
      assert.deepEqual(mounted.worker.refusals, [])
    } finally {
      await mounted.worker.deactivate()
    }
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

function forbiddenCalls(
  cliCalls: CliCall[],
  hostCalls: MockHost['calls'],
  existingWorkerId: string,
  allowedSendTargets: string[]
) {
  const forbidden = cliCalls.filter((c) => {
    const joined = c.args.join(' ')
    return (
      joined.includes(existingWorkerId) ||
      joined.includes('orchestration send') ||
      (c.args[0] === 'agent' && c.args[1] === 'send' && !allowedSendTargets.includes(c.args[2] ?? ''))
    )
  })
  assert.deepEqual(forbidden, [])
  const hostForbidden = hostCalls.filter(
    (c) => c.method === 'agent.launch' || c.method === 'terminal.sendText' || c.method === 'terminal.create'
  )
  assert.deepEqual(hostForbidden, [])
}

type CliOverrides = {
  worktreeShow?: CliHandler
  agentList?: CliHandler
  launch?: CliHandler
  show?: CliHandler
  send?: CliHandler
  wait?: CliHandler
}

function defaultCliRoute(overrides?: CliOverrides) {
  const runner = routedCli((args) => {
    if (args.length === 1 && args[0] === '--version') return { exitCode: 0, stdout: '1.4.323-mock\n', stderr: '' }
    if (args[0] === 'agent' && args[1] === 'launch' && args.includes('--help')) {
      return { exitCode: 0, stdout: 'Usage: orca agent launch ... [--surface chat|terminal] [--focus] ...\n', stderr: '' }
    }
    if (args[0] === 'worktree' && args[1] === 'show') {
      if (overrides?.worktreeShow) return overrides.worktreeShow(args)
      return jsonResult({ worktreeId: 'wt-safe' })
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      if (overrides?.agentList) return overrides.agentList(args)
      return jsonResult({ agents: [] })
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      if (overrides?.launch) return overrides.launch(args)
      return jsonResult({
        outcome: { kind: 'structured', handle: 'term-chat-1', sessionId: 'chat-session-1' },
        receipt: { detail: 'started as chat' },
        worktreeId: 'wt-safe',
        operationId: 'op-launch-1',
        prompt: { outcome: 'not_requested' }
      })
    }
    if (args[0] === 'agent' && args[1] === 'show') {
      if (overrides?.show) return overrides.show(args)
      return jsonResult({
        orcaSessionId: 'orca_session_id:chat-session-1',
        kind: 'chat',
        places: [
          {
            orcaSessionId: 'orca_session_id:chat-session-1',
            kind: 'chat',
            agent: 'claude',
            state: 'waiting',
            worktreeId: 'wt-safe',
            workspace: 'safe-wt',
            hostId: 'local',
            paneKey: 'pane-chat-1',
            title: '新分析对话',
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
          orcaSessionId: 'chat-session-1',
          requestId: 'req-send-1',
          delivery: 'admitted_submitted',
          chat: { sessionId: 'chat-session-1', operationId: 'op-send-1', fingerprint: 'fp', epoch: '1' }
        }
      })
    }
    if (args[0] === 'agent' && args[1] === 'wait') {
      if (overrides?.wait) return overrides.wait(args)
      return jsonResult({ requestId: 'req-send-1', status: 'timed_out', stage: 'turn_running' }, 2)
    }
    return jsonError('unexpected_call', 'unexpected CLI call: ' + args.join(' '))
  })
  return { runner: runner.runner, calls: runner.calls }
}

test('analysis chat blocks on host refusal, unexpected terminal, empty session ID and failed identity check without sending', async () => {
  const cases: Array<{ name: string; overrides: CliOverrides; expectedStatus: string; expectedCode: string }> = [
    {
      name: 'host refuses chat launch',
      overrides: { launch: () => jsonError('incompatible_runtime', 'This Orca host cannot start an agent as a chat') },
      expectedStatus: 'launch_rejected',
      expectedCode: 'incompatible_runtime'
    },
    {
      name: 'unexpected terminal outcome',
      overrides: { launch: () => jsonResult({ outcome: { kind: 'terminal', handle: 'term-unexpected' }, receipt: { detail: 'fallback terminal' }, worktreeId: 'wt-safe' }) },
      expectedStatus: 'launch_unexpected_terminal',
      expectedCode: 'unexpected_terminal'
    },
    {
      name: 'empty session ID',
      overrides: { launch: () => jsonResult({ outcome: { kind: 'structured', handle: 'term-chat-1', sessionId: '  ' }, receipt: { detail: 'empty' }, worktreeId: 'wt-safe' }) },
      expectedStatus: 'launch_unconfirmed',
      expectedCode: 'empty_session_id'
    },
    {
      name: 'show says terminal',
      overrides: { show: () => jsonResult({ orcaSessionId: 'orca_session_id:chat-session-1', kind: 'terminal', places: [] }) },
      expectedStatus: 'launch_unconfirmed',
      expectedCode: 'identity_not_chat'
    },
    {
      name: 'show points to another workspace',
      overrides: {
        show: () =>
          jsonResult({
            orcaSessionId: 'orca_session_id:chat-session-1',
            kind: 'chat',
            places: [{ kind: 'chat', worktreeId: 'wt-other', workspace: 'other-wt', orcaSessionId: 'orca_session_id:chat-session-1' }]
          })
      },
      expectedStatus: 'launch_unconfirmed',
      expectedCode: 'identity_place_conflict'
    }
  ]

  for (const c of cases) {
    const env = makeEnv()
    try {
      const cli = defaultCliRoute(c.overrides)
      const mounted = await mountAnalysisWorker({ env, cli: cli.runner, showAttempts: 1 })
      try {
        const input = { analysisId: 'analysis-fail', agent: 'claude', model: 'claude-mock', workspaceId: 'wt-safe', prompt: '$analyze-task', summary: '脱敏摘要' }
        const record = await mounted.worker.request('analysis.chat.start', input)
        assert.equal(record.status, c.expectedStatus, c.name)
        assert.equal(record.error?.code, c.expectedCode, c.name)
        assert.equal(record.accepted, false, c.name)
        assert.equal(record.outcomeConfirmed, false, c.name)
        assert.equal(record.succeeded, false, c.name)
        assert.equal(record.fallback.available, true, c.name)
        assert.equal(record.fallback.copyText.includes('脱敏摘要'), true, c.name)
        assert.equal(cli.calls.filter((x) => x.args[0] === 'agent' && x.args[1] === 'send').length, 0, c.name)
        assert.equal(
          cli.calls.some((x) => x.args.join(' ').includes('worker-sid-1')),
          false,
          c.name
        )
        assert.equal(
          mounted.host.calls.some((x) => x.method === 'agent.launch' || x.method === 'terminal.sendText' || x.method === 'terminal.create'),
          false,
          c.name
        )

        const again = await mounted.worker.request('analysis.chat.start', input)
        assert.equal(again.status, c.expectedStatus, c.name)
        assert.equal(cli.calls.filter((x) => x.args[0] === 'agent' && x.args[1] === 'launch' && !x.args.includes('--help')).length, 1, c.name)
      } finally {
        await mounted.worker.deactivate()
      }
    } finally {
      rmSync(env.root, { recursive: true, force: true })
    }
  }
})

test('analysis chat blocks when CLI, Skill, private index or workspace capability is missing and shows initialization hints', async () => {
  const env = makeEnv({ withSkill: false, withIndexRoot: false })
  try {
    const cli = routedCli(() => jsonError('unexpected_call', 'metadata probe should not run when CLI is unavailable'), {
      available: false,
      discovery: '未发现（测试）'
    })
    const mounted = await mountAnalysisWorker({ env, cli: cli.runner, workspaces: [] })
    try {
      const caps = await mounted.worker.request('analysis.chat.capabilities', undefined)
      assert.equal(caps.cli.available, false)
      assert.equal(caps.skill.available, false)
      assert.equal(caps.privateIndex.available, false)
      assert.equal(caps.workspaces.length, 0)
      assert.equal(caps.cli.hint?.includes('ORCA_CLI_COMMAND'), true)
      assert.equal(caps.skill.hint?.includes('analyze-task'), true)
      assert.ok(caps.skill.hint?.includes('~/.agents/skills/analyze-task/SKILL.md'))
      assert.equal(caps.skill.bundled?.available, true)
      assert.equal(caps.skill.bundled?.version, '1.0.0')
      assert.equal(caps.skill.copy?.source, 'skills/analyze-task/SKILL.md')
      assert.ok(caps.skill.copy?.instruction.includes('复制'))
      assert.equal(caps.privateIndex.hint?.includes('plugins-data'), true)
      assert.ok(caps.initializationHints.length >= 4)

      const record = await mounted.worker.request('analysis.chat.start', {
        analysisId: 'analysis-blocked',
        agent: 'claude',
        model: 'claude-mock',
        workspaceId: 'wt-missing',
        prompt: '$analyze-task 分析',
        summary: '脱敏摘要：仅测试材料'
      })
      assert.equal(record.status, 'blocked')
      assert.equal(record.error?.code, 'preconditions_not_met')
      assert.ok((record.error?.message || '').includes('未启动对话、未发送消息'))
      assert.equal(record.sessionId, null)
      assert.equal(record.accepted, false)
      assert.equal(record.fallback.available, true)
      assert.equal(record.fallback.copyText.includes('仅测试材料'), true)
      assert.equal(cli.calls.length, 0)
      assert.equal(mounted.host.calls.some((x) => x.method === 'agent.launch' || x.method === 'terminal.sendText'), false)
    } finally {
      await mounted.worker.deactivate()
    }
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('lost launch and send receipts stay unconfirmed; repeated and concurrent clicks do not blind-retry or resend', async () => {
  // 启动回执丢失：不提交、不新建第二次启动。
  {
    const env = makeEnv()
    try {
      const cli = defaultCliRoute({
        launch: () =>
          jsonError('agent_session_operation_unknown', 'Orca could not confirm the launch outcome', {
            launchOutcome: 'unknown',
            retrySafe: true,
            operationId: 'op-lost-1'
          })
      })
      const mounted = await mountAnalysisWorker({ env, cli: cli.runner })
      try {
        const input = { analysisId: 'analysis-launch-lost', agent: 'claude', model: 'claude-mock', workspaceId: 'wt-safe', prompt: '$analyze-task', summary: '脱敏摘要' }
        const record = await mounted.worker.request('analysis.chat.start', input)
        assert.equal(record.status, 'launch_unconfirmed')
        assert.equal(record.accepted, false)
        assert.equal(record.outcomeConfirmed, false)
        assert.equal(record.succeeded, false)
        assert.equal(record.operationId, 'op-lost-1')
        assert.equal(record.retrySafe, true)
        assert.equal(record.retryKind, 'launch')
        assert.equal(record.sessionId, null)
        assert.equal(record.fallback.operationId, 'op-lost-1')
        assert.equal(cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'show').length, 0)
        assert.equal(cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length, 0)

        const again = await mounted.worker.request('analysis.chat.start', input)
        assert.equal(again.status, 'launch_unconfirmed')
        assert.equal(cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'launch' && !c.args.includes('--help')).length, 1)
        forbiddenCalls(cli.calls, mounted.host.calls, 'worker-sid-1', [])
      } finally {
        await mounted.worker.deactivate()
      }
    } finally {
      rmSync(env.root, { recursive: true, force: true })
    }
  }

  // 发送回执丢失：保留请求 ID，不自动重发；重复或并发点击都返回同一结果。
  {
    const env = makeEnv()
    try {
      const cli = defaultCliRoute({
        send: () =>
          jsonError('runtime_timeout', 'Agent send timed out; the message may have been accepted', {
            orchestrationRequestId: 'req-lost-1'
          })
      })
      const mounted = await mountAnalysisWorker({ env, cli: cli.runner })
      try {
        const input = { analysisId: 'analysis-send-lost', agent: 'claude', model: 'claude-mock', workspaceId: 'wt-safe', prompt: '$analyze-task', summary: '脱敏摘要' }
        const [record, concurrent] = await Promise.all([
          mounted.worker.request('analysis.chat.start', input),
          mounted.worker.request('analysis.chat.start', input)
        ])
        assert.equal(record.status, 'send_unconfirmed')
        assert.equal(concurrent.status, 'send_unconfirmed')
        assert.equal(record.accepted, false)
        assert.equal(record.outcomeConfirmed, false)
        assert.equal(record.succeeded, false)
        assert.equal(record.sessionId, 'chat-session-1')
        assert.equal(record.requestId, 'req-lost-1')
        assert.equal(record.retryKind, 'send')
        assert.equal(record.fallback.requestId, 'req-lost-1')
        assert.equal(record.fallback.sessionAddress, 'orca_session_id:chat-session-1')
        assert.equal(cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length, 1)
        assert.equal(cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'launch' && !c.args.includes('--help')).length, 1)

        const again = await mounted.worker.request('analysis.chat.start', input)
        assert.equal(again.status, 'send_unconfirmed')
        assert.equal(again.requestId, 'req-lost-1')
        assert.equal(cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length, 1)
        forbiddenCalls(cli.calls, mounted.host.calls, 'worker-sid-1', ['orca_session_id:chat-session-1'])
      } finally {
        await mounted.worker.deactivate()
      }
    } finally {
      rmSync(env.root, { recursive: true, force: true })
    }
  }

  // 发送被宿主明确拒绝：不算已接收，也不标记成功。
  {
    const env = makeEnv()
    try {
      const cli = defaultCliRoute({
        send: () => jsonResult({ status: 'refused', code: 'agent_terminal_unsupported', message: 'terminal agent refused' })
      })
      const mounted = await mountAnalysisWorker({ env, cli: cli.runner })
      try {
        const record = await mounted.worker.request('analysis.chat.start', {
          analysisId: 'analysis-send-refused',
          agent: 'claude',
          model: 'claude-mock',
          workspaceId: 'wt-safe',
          prompt: '$analyze-task',
          summary: '脱敏摘要'
        })
        assert.equal(record.status, 'send_rejected')
        assert.equal(record.accepted, false)
        assert.equal(record.succeeded, false)
        assert.equal(record.error?.code, 'agent_terminal_unsupported')
        assert.equal(record.retryKind, 'none')
      } finally {
        await mounted.worker.deactivate()
      }
    } finally {
      rmSync(env.root, { recursive: true, force: true })
    }
  }
})

test('waiting for a receipt distinguishes accepted, unconfirmed and actual success without sending again', async () => {
  const env = makeEnv()
  try {
    const waitResponses: AnalysisCliResult[] = [
      jsonResult({ requestId: 'req-send-1', status: 'timed_out', stage: 'turn_running' }, 2),
      jsonResult({ requestId: 'req-send-1', status: 'unproven', reason: 'unattributed' }, 1),
      jsonResult({ requestId: 'req-send-1', orcaSessionId: 'chat-session-1', status: 'done', turn: 'own', outcome: 'success' })
    ]
    let waitIndex = 0
    const cli = defaultCliRoute({
      wait: (args) => {
        assert.equal(args[2], 'req-send-1')
        const res = waitResponses[Math.min(waitIndex, waitResponses.length - 1)]
        waitIndex += 1
        return res
      }
    })
    const mounted = await mountAnalysisWorker({ env, cli: cli.runner })
    try {
      const input = { analysisId: 'analysis-wait-1', agent: 'claude', model: 'claude-mock', workspaceId: 'wt-safe', prompt: '$analyze-task', summary: '脱敏摘要' }
      const started = await mounted.worker.request('analysis.chat.start', input)
      assert.equal(started.status, 'accepted')
      assert.equal(started.accepted, true)
      assert.equal(started.outcomeConfirmed, false)
      assert.equal(started.succeeded, false)

      const running = await mounted.worker.request('analysis.chat.wait', { analysisId: 'analysis-wait-1', timeoutSec: 3 })
      assert.equal(running.status, 'running')
      assert.equal(running.statusLabel, '已接收，等待完成')
      assert.equal(running.accepted, true)
      assert.equal(running.outcomeConfirmed, false)
      assert.equal(running.succeeded, false)
      assert.equal(running.requestId, 'req-send-1')

      const unconfirmed = await mounted.worker.request('analysis.chat.wait', { analysisId: 'analysis-wait-1', timeoutSec: 3 })
      assert.equal(unconfirmed.status, 'unconfirmed')
      assert.equal(unconfirmed.accepted, true)
      assert.equal(unconfirmed.outcomeConfirmed, false)
      assert.equal(unconfirmed.succeeded, false)

      const completed = await mounted.worker.request('analysis.chat.wait', { analysisId: 'analysis-wait-1', timeoutSec: 3 })
      assert.equal(completed.status, 'completed')
      assert.equal(completed.statusLabel, '实际成功（等待回执为成功）')
      assert.equal(completed.accepted, true)
      assert.equal(completed.outcomeConfirmed, true)
      assert.equal(completed.succeeded, true)
      assert.equal(completed.result?.outcome, 'success')

      // 已完成后再查不会执行新命令，也不会发新消息。
      const waitsBefore = cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'wait').length
      const repeated = await mounted.worker.request('analysis.chat.wait', { analysisId: 'analysis-wait-1', timeoutSec: 3 })
      assert.equal(repeated.status, 'completed')
      assert.equal(cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'wait').length, waitsBefore)
      assert.equal(cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length, 1)
      const waitCall = cli.calls.find((c) => c.args[0] === 'agent' && c.args[1] === 'wait')
      assert.deepEqual(waitCall?.args, ['agent', 'wait', 'req-send-1', '--timeout', '3', '--environment', 'local', '--json'])
      forbiddenCalls(cli.calls, mounted.host.calls, 'worker-sid-1', ['orca_session_id:chat-session-1'])
    } finally {
      await mounted.worker.deactivate()
    }

    // 回合结束但失败：结果已确认，不算成功。
    const envFail = makeEnv()
    try {
      const cliFail = defaultCliRoute({
        wait: () => jsonResult({ requestId: 'req-send-1', orcaSessionId: 'chat-session-1', status: 'done', turn: 'shared', outcome: 'failure' })
      })
      const mountedFail = await mountAnalysisWorker({ env: envFail, cli: cliFail.runner })
      try {
        await mountedFail.worker.request('analysis.chat.start', {
          analysisId: 'analysis-wait-fail',
          agent: 'claude',
          model: 'claude-mock',
          workspaceId: 'wt-safe',
          prompt: '$analyze-task',
          summary: '脱敏摘要'
        })
        const failed = await mountedFail.worker.request('analysis.chat.wait', { analysisId: 'analysis-wait-fail' })
        assert.equal(failed.status, 'failed')
        assert.equal(failed.accepted, true)
        assert.equal(failed.outcomeConfirmed, true)
        assert.equal(failed.succeeded, false)
        assert.equal(failed.result?.outcome, 'failure')
        assert.equal(failed.result?.turn, 'shared')
      } finally {
        await mountedFail.worker.deactivate()
      }
    } finally {
      rmSync(envFail.root, { recursive: true, force: true })
    }

    // 发送回执丢失但保有请求 ID：可按原请求 ID 查询，不重发。
    const envLost = makeEnv()
    try {
      const cliLost = defaultCliRoute({
        send: () => jsonError('runtime_timeout', 'lost receipt', { orchestrationRequestId: 'req-lost-1' }),
        wait: () => jsonResult({ requestId: 'req-lost-1', orcaSessionId: 'chat-session-1', status: 'done', turn: 'own', outcome: 'success' })
      })
      const mountedLost = await mountAnalysisWorker({ env: envLost, cli: cliLost.runner })
      try {
        const started = await mountedLost.worker.request('analysis.chat.start', {
          analysisId: 'analysis-lost-wait',
          agent: 'claude',
          model: 'claude-mock',
          workspaceId: 'wt-safe',
          prompt: '$analyze-task',
          summary: '脱敏摘要'
        })
        assert.equal(started.status, 'send_unconfirmed')
        const completed = await mountedLost.worker.request('analysis.chat.wait', { analysisId: 'analysis-lost-wait' })
        assert.equal(completed.status, 'completed')
        assert.equal(completed.succeeded, true)
        assert.equal(cliLost.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length, 1)
        const waitCall = cliLost.calls.find((c) => c.args[0] === 'agent' && c.args[1] === 'wait')
        assert.equal(waitCall?.args[2], 'req-lost-1')
      } finally {
        await mountedLost.worker.deactivate()
      }
    } finally {
      rmSync(envLost.root, { recursive: true, force: true })
    }
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('explicit recovery replays only the original operation or request ID and never starts a fresh request', async () => {
  // 发送回执丢失：按原请求 ID 重放，不新建请求 ID。
  {
    const env = makeEnv()
    try {
      let sendCount = 0
      const cli = defaultCliRoute({
        send: (args) => {
          sendCount += 1
          if (args.includes('--retry-request')) {
            assert.equal(args[args.indexOf('--retry-request') + 1], 'req-lost-1')
            return jsonResult({
              status: 'accepted',
              receipt: {
                v: 1,
                kind: 'chat',
                orcaSessionId: 'chat-session-1',
                requestId: 'req-lost-1',
                delivery: 'admitted_submitted',
                chat: { sessionId: 'chat-session-1', operationId: 'op-send-1', fingerprint: 'fp', epoch: '1' }
              }
            })
          }
          return jsonError('runtime_timeout', 'lost receipt', { orchestrationRequestId: 'req-lost-1' })
        }
      })
      const mounted = await mountAnalysisWorker({ env, cli: cli.runner })
      try {
        const started = await mounted.worker.request('analysis.chat.start', {
          analysisId: 'analysis-replay-send',
          agent: 'claude',
          model: 'claude-mock',
          workspaceId: 'wt-safe',
          prompt: '$analyze-task',
          summary: '脱敏摘要'
        })
        assert.equal(started.status, 'send_unconfirmed')
        assert.equal(sendCount, 1)

        const replayed = await mounted.worker.request('analysis.chat.replay', { analysisId: 'analysis-replay-send' })
        assert.equal(replayed.status, 'accepted')
        assert.equal(replayed.requestId, 'req-lost-1')
        assert.equal(replayed.sessionAddress, 'orca_session_id:chat-session-1')
        assert.equal(sendCount, 2)
        const retryCall = cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send')[1]
        assert.deepEqual(retryCall.args.slice(4), ['--environment', 'local', '--json', '--retry-request', 'req-lost-1'])

        const again = await mounted.worker.request('analysis.chat.replay', { analysisId: 'analysis-replay-send' })
        assert.equal(again.status, 'accepted')
        assert.equal(sendCount, 2)
        forbiddenCalls(cli.calls, mounted.host.calls, 'worker-sid-1', ['orca_session_id:chat-session-1'])
      } finally {
        await mounted.worker.deactivate()
      }
    } finally {
      rmSync(env.root, { recursive: true, force: true })
    }
  }

  // 启动回执丢失且宿主声明可安全重放：仅带原操作 ID 重放；确认 Chat 后仍只提交一次。
  {
    const env = makeEnv()
    try {
      let launchCount = 0
      const cli = defaultCliRoute({
        launch: (args) => {
          launchCount += 1
          if (args.includes('--retry-launch')) {
            assert.equal(args[args.indexOf('--retry-launch') + 1], 'op-lost-1')
            return jsonResult({
              outcome: { kind: 'structured', handle: 'term-chat-1', sessionId: 'chat-session-1' },
              receipt: { detail: 'replayed chat launch' },
              worktreeId: 'wt-safe',
              operationId: 'op-lost-1',
              prompt: { outcome: 'not_requested' }
            })
          }
          return jsonError('agent_session_operation_unknown', 'lost launch receipt', {
            launchOutcome: 'unknown',
            retrySafe: true,
            operationId: 'op-lost-1'
          })
        }
      })
      const mounted = await mountAnalysisWorker({ env, cli: cli.runner })
      try {
        const input = { analysisId: 'analysis-replay-launch', agent: 'claude', model: 'claude-mock', workspaceId: 'wt-safe', prompt: '$analyze-task', summary: '脱敏摘要' }
        const started = await mounted.worker.request('analysis.chat.start', input)
        assert.equal(started.status, 'launch_unconfirmed')
        assert.equal(launchCount, 1)

        const replayed = await mounted.worker.request('analysis.chat.replay', { analysisId: 'analysis-replay-launch' })
        assert.equal(replayed.status, 'accepted')
        assert.equal(replayed.sessionId, 'chat-session-1')
        assert.equal(replayed.requestId, 'req-send-1')
        assert.equal(launchCount, 2)
        const retryLaunch = cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'launch' && !c.args.includes('--help'))[1]
        assert.ok(retryLaunch.args.includes('--retry-launch'))
        assert.equal(retryLaunch.args[retryLaunch.args.indexOf('--retry-launch') + 1], 'op-lost-1')
        assert.equal(retryLaunch.args.includes('--prompt'), false)
        assert.equal(retryLaunch.args[retryLaunch.args.indexOf('--worktree') + 1], 'id:wt-safe')
        assert.equal(retryLaunch.args[retryLaunch.args.indexOf('--model') + 1], 'claude-mock')
        assert.equal(cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length, 1)

        const again = await mounted.worker.request('analysis.chat.replay', { analysisId: 'analysis-replay-launch' })
        assert.equal(again.status, 'accepted')
        assert.equal(launchCount, 2)
        assert.equal(cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length, 1)
      } finally {
        await mounted.worker.deactivate()
      }
    } finally {
      rmSync(env.root, { recursive: true, force: true })
    }
  }

  // 旧宿主无法安全重放：不执行任何 CLI 调用。
  {
    const env = makeEnv()
    try {
      const cli = defaultCliRoute({
        launch: () =>
          jsonError('agent_session_operation_unknown', 'lost launch on old host', {
            launchOutcome: 'unknown',
            retrySafe: false
          })
      })
      const mounted = await mountAnalysisWorker({ env, cli: cli.runner })
      try {
        const input = { analysisId: 'analysis-no-replay', agent: 'claude', model: 'claude-mock', workspaceId: 'wt-safe', prompt: '$analyze-task', summary: '脱敏摘要' }
        const started = await mounted.worker.request('analysis.chat.start', input)
        assert.equal(started.status, 'launch_unconfirmed')
        assert.equal(started.retrySafe, false)
        const callsBefore = cli.calls.length
        const replayed = await mounted.worker.request('analysis.chat.replay', { analysisId: 'analysis-no-replay' })
        assert.equal(replayed.status, 'launch_unconfirmed')
        assert.equal(cli.calls.length, callsBefore)
      } finally {
        await mounted.worker.deactivate()
      }
    } finally {
      rmSync(env.root, { recursive: true, force: true })
    }
  }
})

test('launch receipt pointing at a pre-existing worker session is rejected without messaging it', async () => {
  const env = makeEnv()
  try {
    const cli = defaultCliRoute({
      launch: () =>
        jsonResult({
          outcome: { kind: 'structured', handle: 'term-existing', sessionId: 'worker-chat-1' },
          receipt: { detail: 'buggy host returned existing chat' },
          worktreeId: 'wt-safe'
        }),
      agentList: () =>
        jsonResult({
          agents: [{ orcaSessionId: 'orca_session_id:worker-chat-1', worktreeId: 'wt-safe', kind: 'chat' }]
        })
    })
    const mounted = await mountAnalysisWorker({
      env,
      cli: cli.runner,
      hostResults: {
        'agents.list': {
          agents: [
            {
              terminalId: 'term-worker-1',
              sessionId: 'worker-chat-1',
              title: '现有 Worker 会话',
              agent: 'claude',
              state: 'working',
              stateStartedAt: 0
            }
          ]
        }
      }
    })
    try {
      const record = await mounted.worker.request('analysis.chat.start', {
        analysisId: 'analysis-existing-session',
        agent: 'claude',
        model: 'claude-mock',
        workspaceId: 'wt-safe',
        prompt: '$analyze-task',
        summary: '脱敏摘要'
      })
      assert.equal(record.status, 'launch_unconfirmed')
      assert.equal(record.error?.code, 'existing_session_returned')
      assert.equal(record.sessionId, null)
      assert.equal(record.accepted, false)
      assert.equal(cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length, 0)
      assert.equal(cli.calls.some((c) => c.args.join(' ').includes('worker-chat-1') && c.args[1] === 'send'), false)
      assert.equal(mounted.host.calls.some((c) => c.method === 'agent.launch' || c.method === 'terminal.sendText'), false)
      forbiddenCalls(cli.calls, mounted.host.calls, 'worker-chat-1', [])
    } finally {
      await mounted.worker.deactivate()
    }
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('persisted association survives worker restart: list shows the link and repeated start does not relaunch or resend', async () => {
  const env = makeEnv()
  try {
    const host = mockHost({
      capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write', 'agent:read'],
      results: workspaceListResult([SAFE_WORKSPACE])
    })
    const firstCli = defaultCliRoute()
    const first = await mountAnalysisWorker({ env, cli: firstCli.runner, host })
    try {
      const input = { analysisId: 'analysis-persist-1', agent: 'claude', model: 'claude-mock', workspaceId: 'wt-safe', prompt: '$analyze-task', summary: '脱敏摘要' }
      const started = await first.worker.request('analysis.chat.start', input)
      assert.equal(started.status, 'accepted')
    } finally {
      await first.worker.deactivate()
    }

    const secondCli = defaultCliRoute()
    const second = await mountAnalysisWorker({ env, cli: secondCli.runner, host })
    try {
      const listed = await second.worker.request('analysis.chat.list', undefined)
      assert.equal(listed.records.length, 1)
      assert.equal(listed.records[0].analysisId, 'analysis-persist-1')
      assert.equal(listed.records[0].sessionAddress, 'orca_session_id:chat-session-1')
      assert.equal(listed.records[0].requestId, 'req-send-1')
      assert.equal(listed.records[0].status, 'accepted')
      const again = await second.worker.request('analysis.chat.start', {
        analysisId: 'analysis-persist-1',
        agent: 'claude',
        model: 'claude-mock',
        workspaceId: 'wt-safe',
        prompt: '$analyze-task',
        summary: '脱敏摘要'
      })
      assert.equal(again.status, 'accepted')
      assert.equal(secondCli.calls.length, 0)
    } finally {
      await second.worker.deactivate()
    }
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('starting analysis launches an empty chat in the chosen workspace, verifies identity and submits once with accepted status', async () => {
  const env = makeEnv()
  try {
    const cli = defaultCliRoute()
    const mounted = await mountAnalysisWorker({ env, cli: cli.runner })
    try {
      const input = {
        analysisId: 'analysis-a-1',
        agent: 'claude',
        model: 'claude-mock',
        workspaceId: 'wt-safe',
        prompt: '$analyze-task 分析这次交付',
        summary: '脱敏摘要：耗时 90 分钟，Token 170000。token sk-1234567890abcdefghij',
        scopeLabel: '需求交付图 #3',
        questionType: '综合复盘'
      }
      const record = await mounted.worker.request('analysis.chat.start', input)
      assert.equal(record.status, 'accepted')
      assert.equal(record.statusLabel, '已接收（尚未证明完成）')
      assert.equal(record.accepted, true)
      assert.equal(record.outcomeConfirmed, false)
      assert.equal(record.succeeded, false)
      assert.equal(record.sessionId, 'chat-session-1')
      assert.equal(record.sessionAddress, 'orca_session_id:chat-session-1')
      assert.equal(record.requestId, 'req-send-1')
      assert.equal(record.target.agent, 'claude')
      assert.equal(record.target.workspaceId, 'wt-safe')
      assert.equal(record.target.workspaceName, 'safe-wt')
      assert.equal(record.target.worktreeSelector, 'id:wt-safe')
      assert.equal(record.identity?.verified, true)
      assert.ok(record.copyText.includes('脱敏摘要'))
      assert.equal(record.copyText.includes('sk-1234567890abcdefghij'), false)
      assert.equal(record.fallback.available, true)
      assert.equal(record.fallback.sessionAddress, 'orca_session_id:chat-session-1')

      const launchCall = cli.calls.find((c) => c.args[0] === 'agent' && c.args[1] === 'launch' && !c.args.includes('--help'))
      assert.ok(launchCall)
      assert.equal(launchCall!.args.includes('--prompt'), false)
      assert.ok(launchCall!.args.includes('--surface'))
      assert.equal(launchCall!.args[launchCall!.args.indexOf('--surface') + 1], 'chat')
      assert.equal(launchCall!.args[launchCall!.args.indexOf('--worktree') + 1], 'id:wt-safe')
      assert.ok(launchCall!.args.includes('--focus'))

      const sendCalls = cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send')
      assert.equal(sendCalls.length, 1)
      assert.equal(sendCalls[0].args[2], 'orca_session_id:chat-session-1')
      assert.ok(sendCalls[0].args[3].includes('$analyze-task'))
      assert.ok(sendCalls[0].args[3].includes('脱敏摘要'))
      assert.equal(sendCalls[0].args[3].includes('sk-1234567890abcdefghij'), false)
      assert.equal(sendCalls.some((c) => c.args.join(' ').includes('orca orchestration send')), false)
      assert.equal(mounted.host.calls.some((c) => c.method === 'agent.launch' || c.method === 'terminal.sendText'), false)

      // 重复点击同一分析 ID：不新增启动或发送请求。
      const again = await mounted.worker.request('analysis.chat.start', input)
      assert.equal(again.sessionId, 'chat-session-1')
      assert.equal(again.status, 'accepted')
      assert.equal(cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'launch' && !c.args.includes('--help')).length, 1)
      assert.equal(cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length, 1)

      const listed = await mounted.worker.request('analysis.chat.list', undefined)
      assert.equal(listed.records.length, 1)
      assert.equal(listed.records[0].analysisId, 'analysis-a-1')
      assert.equal(listed.records[0].sessionAddress, 'orca_session_id:chat-session-1')
      forbiddenCalls(cli.calls, mounted.host.calls, 'worker-sid-1', ['orca_session_id:chat-session-1'])
      assert.deepEqual(mounted.worker.refusals, [])
    } finally {
      await mounted.worker.deactivate()
    }
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})
