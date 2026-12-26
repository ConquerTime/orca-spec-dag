import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mockHost, mountWorker, test, type MockHost, type TestWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { buildCopyText } from '../src/analysisMessage.ts'
import { createWorkerRuntime, type WorkerRuntimeController } from '../src/worker.ts'
import type { AnalysisCliResult, AnalysisCliRunner } from '../src/analysisChat.ts'

type CliCall = { args: string[] }

type TestEnv = { root: string; orcaDir: string; home: string; indexDir: string }

function makeEnv(): TestEnv {
  const root = mkdtempSync(join(tmpdir(), 'specdag-analysis-entry-'))
  const orcaDir = join(root, 'orca')
  const home = join(root, 'home')
  mkdirSync(join(orcaDir, 'plugins-data'), { recursive: true })
  mkdirSync(home, { recursive: true })
  const skillDir = join(home, '.agents', 'skills', 'analyze-task')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: analyze-task\nversion: 1.0.0\n---\n# test\n', 'utf8')
  return { root, orcaDir, home, indexDir: join(orcaDir, 'plugins-data') }
}

function jsonResult(result: unknown, exitCode = 0): AnalysisCliResult {
  return { exitCode, stdout: JSON.stringify({ id: 'local', ok: true, result }), stderr: '' }
}

function jsonError(code: string, message: string): AnalysisCliResult {
  return { exitCode: 1, stdout: JSON.stringify({ id: 'local', ok: false, error: { code, message } }), stderr: '' }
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

type CliOverrides = {
  launch?: (args: string[]) => AnalysisCliResult
  send?: (args: string[]) => AnalysisCliResult
  wait?: (args: string[]) => AnalysisCliResult
  show?: (args: string[]) => AnalysisCliResult
}

type CliHarness = { runner: AnalysisCliRunner; calls: CliCall[] }

function analysisCli(overrides?: CliOverrides): CliHarness {
  const calls: CliCall[] = []
  const runner: AnalysisCliRunner = {
    available: true,
    discovery: '测试注入',
    async run(args: string[]): Promise<AnalysisCliResult> {
      calls.push({ args })
      if (args.length === 1 && args[0] === '--version') return { exitCode: 0, stdout: '1.4.323-mock\n', stderr: '' }
      if (args[0] === 'agent' && args[1] === 'launch' && args.includes('--help')) {
        return { exitCode: 0, stdout: 'Usage: orca agent launch ... --model <id> [--surface chat|terminal] [--focus]\n', stderr: '' }
      }
      if (args[0] === 'worktree' && args[1] === 'show') {
        return jsonResult({ worktreeId: 'wt-safe' })
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return jsonResult({ agents: [] })
      }
      if (args[0] === 'agent' && args[1] === 'models') {
        return jsonResult({ models: [{ id: 'mock/analysis-model', name: 'Mock Analysis' }, { id: 'mock/other-model' }] })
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
              agent: 'omp',
              worktreeId: 'wt-safe',
              workspace: 'safe-wt',
              hostId: 'local'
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
            delivery: 'admitted_submitted'
          }
        })
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        if (overrides?.wait) return overrides.wait(args)
        return jsonResult({ requestId: 'req-send-1', status: 'timed_out', stage: 'turn_running' }, 2)
      }
      return jsonError('unexpected_call', 'unexpected CLI call: ' + args.join(' '))
    }
  }
  return { runner, calls }
}

type Mounted = { worker: TestWorker; host: MockHost; env: TestEnv; cli: CliHarness }

async function mountAnalysisWorker(options?: {
  env?: TestEnv
  overrides?: CliOverrides
  hostResults?: Record<string, unknown>
}): Promise<Mounted> {
  const env = options?.env ?? makeEnv()
  const cli = analysisCli(options?.overrides)
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write', 'agent:read'],
    results: {
      'agents.list': { agents: [] },
      'workspace.list': { workspaces: [SAFE_WORKSPACE], truncated: false },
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
        analysisShowAttempts: 1,
        analysisSleep: async () => undefined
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

test('analysis entry passes the selected agent, model ID and workspace to the new Chat launch and blocks when no model is selected', async () => {
  const mounted = await mountAnalysisWorker()
  try {
    // 未选择模型时明确阻止，不能静默改用默认模型。
    const blocked = await mounted.worker.request('analysis.chat.start', {
      analysisId: 'analysis-no-model',
      agent: 'omp',
      model: '',
      workspaceId: 'wt-safe',
      prompt: '$analyze-task 分析耗时',
      summary: '脱敏摘要：耗时 90 分钟',
      questionType: '耗时',
      scopeLabel: '需求 #3'
    })
    assert.equal(blocked.status, 'blocked')
    assert.ok((blocked.error?.message || '').includes('模型'))
    assert.equal(mounted.cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'launch' && !c.args.includes('--help')).length, 0)
    assert.equal(mounted.cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length, 0)

    const input = {
      analysisId: 'analysis-model-1',
      agent: 'omp',
      model: 'mock/analysis-model',
      workspaceId: 'wt-safe',
      prompt: '$analyze-task 只分析耗时',
      summary: '脱敏摘要：耗时 90 分钟，Token 170000',
      questionType: '耗时',
      scopeLabel: '需求 #3'
    }
    const record = await mounted.worker.request('analysis.chat.start', input)
    assert.equal(record.status, 'accepted')
    assert.equal(record.target.agent, 'omp')
    assert.equal(record.target.model, 'mock/analysis-model')
    assert.equal(record.target.workspaceId, 'wt-safe')
    assert.equal(record.target.worktreeSelector, 'id:wt-safe')
    assert.equal(record.target.questionType, '耗时')
    const preview = buildCopyText(input)
    assert.equal(record.fallback.copyText, preview)
    const send = mounted.cli.calls.find(c => c.args[0] === 'agent' && c.args[1] === 'send')
    assert.ok(send?.args.includes(preview))

    const launch = mounted.cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'launch' && !c.args.includes('--help'))
    assert.equal(launch.length, 1)
    const args = launch[0].args
    assert.equal(args[args.indexOf('--agent') + 1], 'omp')
    assert.equal(args[args.indexOf('--model') + 1], 'mock/analysis-model')
    assert.equal(args[args.indexOf('--worktree') + 1], 'id:wt-safe')
    assert.equal(args[args.indexOf('--surface') + 1], 'chat')
    assert.ok(args.includes('--focus'))

    // 同一分析 ID 重复点击（即使换了模型）返回原记录，不重新启动或发送。
    const again = await mounted.worker.request('analysis.chat.start', { ...input, model: 'mock/other-model' })
    assert.equal(again.target.model, 'mock/analysis-model')
    assert.equal(mounted.cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'launch' && !c.args.includes('--help')).length, 1)
    assert.equal(mounted.cli.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length, 1)
  } finally {
    await mounted.worker.deactivate()
    rmSync(mounted.env.root, { recursive: true, force: true })
  }
})

test('specialised question types accept the five scopes and custom questions keep redacted prompt text', async () => {
  const mounted = await mountAnalysisWorker()
  try {
    for (const [idx, questionType] of ['耗时', 'Token', '编排', '重复劳动'].entries()) {
      const record = await mounted.worker.request('analysis.chat.start', {
        analysisId: `analysis-q-${idx}`,
        agent: 'omp',
        model: 'mock/analysis-model',
        workspaceId: 'wt-safe',
        prompt: `$analyze-task 专项 ${questionType}`,
        summary: `脱敏摘要：${questionType}`,
        questionType
      })
      assert.equal(record.status, 'accepted', questionType)
      assert.equal(record.target.questionType, questionType)
    }

    const noQuestion = await mounted.worker.request('analysis.chat.start', {
      analysisId: 'analysis-custom-empty',
      agent: 'omp',
      model: 'mock/analysis-model',
      workspaceId: 'wt-safe',
      prompt: '$analyze-task',
      summary: '脱敏摘要：自定义',
      questionType: '自定义问题'
    })
    assert.equal(noQuestion.status, 'blocked')
    assert.ok((noQuestion.error?.message || '').includes('自定义'))

    const custom = await mounted.worker.request('analysis.chat.start', {
      analysisId: 'analysis-custom-1',
      agent: 'omp',
      model: 'mock/analysis-model',
      workspaceId: 'wt-safe',
      prompt: '$analyze-task 为什么审查等待最久？',
      summary: '脱敏摘要：C 审查等待 A、B',
      questionType: '自定义问题',
      question: '为什么审查等待最久？ token sk-1234567890abcdefghij'
    })
    assert.equal(custom.status, 'accepted')
    assert.equal(custom.target.questionType, '自定义问题')
    assert.equal(custom.target.question, '为什么审查等待最久？ token [REDACTED]')
    assert.ok(custom.fallback.copyText.includes('为什么审查等待最久？'))
    assert.equal(custom.fallback.copyText.includes('sk-1234567890abcdefghij'), false)
  } finally {
    await mounted.worker.deactivate()
    rmSync(mounted.env.root, { recursive: true, force: true })
  }
})

test('capabilities list selectable model IDs for the chosen agent from the CLI without hardcoding models or paths', async () => {
  const mounted = await mountAnalysisWorker()
  try {
    const caps = await mounted.worker.request('analysis.chat.capabilities', { workspaceId: 'wt-safe', agent: 'omp' })
    assert.deepEqual(caps.models.ids, ['mock/analysis-model', 'mock/other-model'])
    assert.equal(caps.models.agent, 'omp')
    const modelCall = mounted.cli.calls.find((c) => c.args[0] === 'agent' && c.args[1] === 'models')
    assert.ok(modelCall)
    assert.equal(modelCall!.args[modelCall!.args.indexOf('--agent') + 1], 'omp')
    assert.equal(modelCall!.args[modelCall!.args.indexOf('--worktree') + 1], 'id:wt-safe')
    assert.equal(modelCall!.args.includes('--json'), true)
    assert.equal(JSON.stringify(caps).includes(mounted.env.root), false)
  } finally {
    await mounted.worker.deactivate()
    rmSync(mounted.env.root, { recursive: true, force: true })
  }
})

test('分析材料预览在复制前脱敏，保留固定版本并限制正文长度', () => {
  const message = buildCopyText({
    agent: 'omp', scopeLabel: '需求 #3', questionType: '自定义问题',
    question: '检查 /Users/example/private/app.ts', snapshotId: 'snap-01', revision: 2,
    prompt: 'Authorization: Bearer test-placeholder-123456789',
    summary: '任务摘要 ' + '测'.repeat(17000)
  })
  assert.ok(message.includes('【分析范围】需求 #3'))
  assert.ok(message.includes('【固定版本】snap-01 rev 2'))
  assert.ok(message.includes('[LOCAL_PATH]') && !message.includes('private/app.ts'))
  assert.ok(message.includes('[REDACTED]') && !message.includes('test-placeholder-123456789'))
  const summary = message.split('【脱敏摘要】\n')[1]
  assert.equal(summary.length, 16001)
  assert.ok(summary.endsWith('…'))
})
