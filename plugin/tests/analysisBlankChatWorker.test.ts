import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createWorkerRuntime, type WorkerRuntimeController } from '../src/worker.ts'
import type { AnalysisCliResult, AnalysisCliRunner } from '../src/analysisChat.ts'

const CHAT_ID = '11111111-1111-4111-a111-111111111111'
const CHAT_ADDRESS = `orca_session_id:${CHAT_ID}`
const PHYSICAL_WORKTREE = 'wt-physical-safe'

const WORKSPACE = {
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
  const root = mkdtempSync(join(tmpdir(), 'specdag-blank-chat-'))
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

function jsonResult(result: unknown, exitCode = 0): AnalysisCliResult {
  return { exitCode, stdout: JSON.stringify({ id: 'local', ok: true, result }), stderr: '' }
}

function jsonError(code: string, message: string): AnalysisCliResult {
  return { exitCode: 1, stdout: JSON.stringify({ id: 'local', ok: false, error: { code, message } }), stderr: '' }
}

type ShowFn = (args: string[]) => AnalysisCliResult

function makeCli(show: ShowFn) {
  const calls: Array<{ args: string[] }> = []
  const runner: AnalysisCliRunner = {
    available: true,
    discovery: '测试注入',
    async run(args: string[]): Promise<AnalysisCliResult> {
      calls.push({ args })
      if (args.length === 1 && args[0] === '--version') return { exitCode: 0, stdout: '1.4.323-mock\n', stderr: '' }
      if (args[0] === 'agent' && args[1] === 'launch' && args.includes('--help')) {
        return { exitCode: 0, stdout: 'Usage: orca agent launch ... --model <id> --surface chat\n', stderr: '' }
      }
      if (args[0] === 'worktree' && args[1] === 'show') return jsonResult({ worktreeId: PHYSICAL_WORKTREE, worktree: { id: PHYSICAL_WORKTREE } })
      if (args[0] === 'agent' && args[1] === 'models') return jsonResult({ agent: 'omp', models: [{ id: 'mock/model' }] })
      if (args[0] === 'agent' && args[1] === 'list') return jsonResult({ agents: [], truncated: false })
      if (args[0] === 'agent' && args[1] === 'launch') {
        return jsonResult({
          outcome: {
            kind: 'structured',
            sessionId: CHAT_ID,
            handle: `structured-agent-session-${CHAT_ID}`
          },
          worktreeId: PHYSICAL_WORKTREE,
          receipt: { mode: 'structured', preferred: 'structured', reason: 'requested', detail: 'Started as native chat' },
          operationId: 'op-blank-1',
          prompt: { delivery: 'submit', outcome: 'not_requested' }
        })
      }
      if (args[0] === 'agent' && args[1] === 'show') return show(args)
      if (args[0] === 'agent' && args[1] === 'send') {
        return jsonResult({
          status: 'accepted',
          receipt: { v: 1, kind: 'chat', orcaSessionId: CHAT_ID, requestId: 'req-blank-1', delivery: 'admitted_submitted' }
        })
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return jsonResult({ requestId: 'req-blank-1', status: 'timed_out', stage: 'turn_running' }, 2)
      }
      return jsonError('unexpected_call', 'unexpected CLI call: ' + args.join(' '))
    }
  }
  return { runner, calls }
}

async function mountBlankWorker(options: {
  show: ShowFn
  showAttempts?: number
  sleep?: (ms: number) => Promise<void>
}): Promise<{ worker: TestWorker; env: ReturnType<typeof makeEnv>; calls: Array<{ args: string[] }> }> {
  const env = makeEnv()
  const cli = makeCli(options.show)
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write', 'agent:read'],
    results: {
      'agents.list': { agents: [] },
      'workspace.list': { workspaces: [WORKSPACE], truncated: false }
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
        analysisShowAttempts: options.showAttempts ?? 3,
        ...(options.sleep ? { analysisSleep: options.sleep } : {})
      })
      return runtime.current
    },
    deactivate() {
      runtime.current?.dispose()
    }
  }
  const worker = await mountWorker(customModule, { host })
  return { worker, env, calls: cli.calls }
}

const START_INPUT = {
  analysisId: 'analysis-blank-regression',
  agent: 'omp',
  model: 'mock/model',
  workspaceId: WORKSPACE.id,
  prompt: '$analyze-task 请分析耗时',
  summary: '脱敏摘要：耗时 90 分钟',
  questionType: '耗时'
}

function sendCount(calls: Array<{ args: string[] }>): number {
  return calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'send').length
}

function showCount(calls: Array<{ args: string[] }>): number {
  return calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'show').length
}

function launchCount(calls: Array<{ args: string[] }>): number {
  return calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'launch' && !c.args.includes('--help')).length
}

test('blank native chat with kind=chat, matching ID and launch worktreeId but places=[] stays unconfirmed with independent reason code, zero send and no auto replay', async () => {
  const sleeps: number[] = []
  const mounted = await mountBlankWorker({
    show: () => jsonResult({ orcaSessionId: CHAT_ID, kind: 'chat', places: [] }),
    showAttempts: 3,
    sleep: async (ms) => {
      sleeps.push(ms)
    }
  })
  try {
    const record = await mounted.worker.request('analysis.chat.start', START_INPUT)
    assert.equal(record.status, 'launch_unconfirmed')
    assert.equal(record.error?.code, 'identity_places_unpublished')
    assert.equal(record.identity?.verified, false)
    assert.equal(record.identity?.code, 'identity_places_unpublished')
    assert.equal(record.identity?.kindMatched, true)
    assert.equal(record.identity?.placeVerified, false)
    assert.equal(record.accepted, false)
    assert.equal(record.outcomeConfirmed, false)
    assert.equal(record.succeeded, false)
    assert.equal(record.retryKind, 'none')
    assert.equal(record.retrySafe, false)

    // 明确传递：对话已创建、消息未发送、空白 Chat 平台限制、复制到核对后的新对话、避免重复创建。
    const message = record.error?.message || ''
    assert.ok(message.includes('已创建原生对话'), message)
    assert.ok(message.includes('消息未发送'), message)
    assert.ok(message.includes('首条消息'), message)
    assert.ok(message.includes('重试') && message.includes('不会'), message)
    assert.ok(message.includes('请勿') && message.includes('重复创建'), message)
    assert.ok(message.includes('复制脱敏摘要与提示词') && message.includes('核对后的新对话'), message)

    // 启动信息与回退仍保留，可用于人工核对与复制。
    assert.equal(record.sessionId, CHAT_ID)
    assert.equal(record.sessionAddress, CHAT_ADDRESS)
    assert.equal(record.operationId, 'op-blank-1')
    assert.equal(record.target.physicalWorktreeId, PHYSICAL_WORKTREE)
    assert.equal(record.fallback.available, true)
    assert.equal(record.fallback.sessionAddress, CHAT_ADDRESS)
    assert.equal(record.fallback.copyText.includes('脱敏摘要：耗时 90 分钟'), true)
    assert.equal(record.fallback.copyText.includes('$analyze-task'), true)
    assert.ok((record.fallback.hint || '').includes('首条消息'))
    assert.ok((record.fallback.hint || '').includes('未发送'))
    assert.ok((record.fallback.hint || '').includes('复制'))

    assert.equal(launchCount(mounted.calls), 1)
    assert.equal(showCount(mounted.calls), 3)
    assert.equal(sendCount(mounted.calls), 0)
    assert.deepEqual(sleeps, [120, 240])
    // 空白失败绝不靠 agent list 空数组或工作区名称通过；不误用 agent read/chat rename。
    assert.equal(mounted.calls.some((c) => c.args[0] === 'agent' && c.args[1] === 'read'), false)
    assert.equal(mounted.calls.some((c) => c.args[0] === 'chat' && c.args[1] === 'rename'), false)

    // 重复点击同一分析 ID 不重新启动、不重发；replay 不自动重放启动。
    const callsBefore = mounted.calls.length
    const again = await mounted.worker.request('analysis.chat.start', START_INPUT)
    assert.equal(again.analysisId, record.analysisId)
    assert.equal(again.error?.code, 'identity_places_unpublished')
    assert.equal(again.status, 'launch_unconfirmed')
    const replayed = await mounted.worker.request('analysis.chat.replay', { analysisId: record.analysisId })
    assert.equal(replayed.status, 'launch_unconfirmed')
    assert.equal(replayed.error?.code, 'identity_places_unpublished')
    assert.equal(replayed.retryKind, 'none')
    assert.equal(mounted.calls.length, callsBefore)
    assert.equal(launchCount(mounted.calls), 1)
    assert.equal(sendCount(mounted.calls), 0)
  } finally {
    await mounted.worker.deactivate()
    rmSync(mounted.env.root, { recursive: true, force: true })
  }
})

test('blank-chat regression distinguishes place conflict, non-chat, identity missing and identity mismatch with distinct codes and plain text', async () => {
  const cases: Array<{ name: string; show: ShowFn; code: string; messageIncludes: string[] }> = [
    {
      name: 'place conflict: same workspace name, wrong physical worktreeId',
      show: () =>
        jsonResult({
          orcaSessionId: CHAT_ID,
          kind: 'chat',
          places: [{ kind: 'chat', worktreeId: 'wt-other', workspace: 'safe-wt', hostId: 'local', orcaSessionId: CHAT_ID }]
        }),
      code: 'identity_place_conflict',
      messageIncludes: ['位置', '冲突', '消息未发送', '复制脱敏摘要与提示词']
    },
    {
      name: 'place conflict: matching worktreeId but wrong host',
      show: () =>
        jsonResult({
          orcaSessionId: CHAT_ID,
          kind: 'chat',
          places: [{ kind: 'chat', worktreeId: PHYSICAL_WORKTREE, workspace: 'safe-wt', hostId: 'remote', orcaSessionId: CHAT_ID }]
        }),
      code: 'identity_place_conflict',
      messageIncludes: ['位置', '冲突', '消息未发送']
    },
    {
      name: 'non-chat: agent show kind=terminal',
      show: () => jsonResult({ orcaSessionId: CHAT_ID, kind: 'terminal', places: [] }),
      code: 'identity_not_chat',
      messageIncludes: ['不是原生对话', '消息未发送']
    },
    {
      name: 'non-chat: only non-chat places',
      show: () =>
        jsonResult({
          orcaSessionId: CHAT_ID,
          kind: 'chat',
          places: [{ kind: 'terminal', worktreeId: PHYSICAL_WORKTREE, workspace: 'safe-wt', hostId: 'local' }]
        }),
      code: 'identity_not_chat',
      messageIncludes: ['不是原生对话', '消息未发送']
    },
    {
      name: 'identity missing: orcaSessionId missing',
      show: () => jsonResult({ kind: 'chat', places: [] }),
      code: 'identity_missing',
      messageIncludes: ['身份信息', '消息未发送']
    },
    {
      name: 'identity missing: kind missing',
      show: () => jsonResult({ orcaSessionId: CHAT_ID, places: [] }),
      code: 'identity_missing',
      messageIncludes: ['身份信息', '消息未发送']
    },
    {
      name: 'identity missing: places missing',
      show: () => jsonResult({ orcaSessionId: CHAT_ID, kind: 'chat' }),
      code: 'identity_missing',
      messageIncludes: ['places', '消息未发送']
    },
    {
      name: 'identity missing: places null',
      show: () => jsonResult({ orcaSessionId: CHAT_ID, kind: 'chat', places: null }),
      code: 'identity_missing',
      messageIncludes: ['places', '消息未发送']
    },
    {
      name: 'identity missing: places non-array',
      show: () => jsonResult({ orcaSessionId: CHAT_ID, kind: 'chat', places: { kind: 'chat' } }),
      code: 'identity_missing',
      messageIncludes: ['places', '消息未发送']
    },
    {
      name: 'identity mismatch: show id differs from launch sessionId',
      show: () => jsonResult({ orcaSessionId: 'another-session-id', kind: 'chat', places: [] }),
      code: 'identity_mismatch',
      messageIncludes: ['不一致', '消息未发送']
    }
  ]
  for (const c of cases) {
    const mounted = await mountBlankWorker({ show: c.show, showAttempts: 1 })
    try {
      const record = await mounted.worker.request('analysis.chat.start', { ...START_INPUT, analysisId: 'analysis-case-' + c.name })
      assert.equal(record.status, 'launch_unconfirmed', c.name)
      assert.equal(record.error?.code, c.code, c.name)
      assert.equal(record.identity?.code, c.code, c.name)
      assert.equal(record.accepted, false, c.name)
      assert.equal(record.outcomeConfirmed, false, c.name)
      assert.equal(record.succeeded, false, c.name)
      assert.equal(record.retryKind, 'none', c.name)
      assert.equal(record.retrySafe, false, c.name)
      assert.equal(record.fallback.available, true, c.name)
      assert.equal(record.fallback.copyText.includes('脱敏摘要'), true, c.name)
      const message = record.error?.message || ''
      for (const part of c.messageIncludes) assert.ok(message.includes(part), `${c.name}: ${message}`)
      assert.equal(sendCount(mounted.calls), 0, c.name)
      assert.equal(launchCount(mounted.calls), 1, c.name)
      // replay 不自动重放未确认启动
      const callsBefore = mounted.calls.length
      const replayed = await mounted.worker.request('analysis.chat.replay', { analysisId: record.analysisId })
      assert.equal(replayed.status, 'launch_unconfirmed', c.name)
      assert.equal(replayed.error?.code, c.code, c.name)
      assert.equal(mounted.calls.length, callsBefore, c.name)
      assert.equal(sendCount(mounted.calls), 0, c.name)
    } finally {
      await mounted.worker.deactivate()
      rmSync(mounted.env.root, { recursive: true, force: true })
    }
  }
})

test('transient blank places then exact place still delivers exactly once; repeated blank attempts stop at configured budget', async () => {
  // 前两次空白，第三次出现精确 place：保留目标可核验后的一次投递。
  {
    const sleeps: number[] = []
    let shows = 0
    const mounted = await mountBlankWorker({
      show: () => {
        shows += 1
        if (shows < 3) return jsonResult({ orcaSessionId: CHAT_ID, kind: 'chat', places: [] })
        return jsonResult({
          orcaSessionId: CHAT_ID,
          kind: 'chat',
          places: [{ kind: 'chat', worktreeId: PHYSICAL_WORKTREE, workspace: 'safe-wt', hostId: 'local', orcaSessionId: CHAT_ID }]
        })
      },
      showAttempts: 3,
      sleep: async (ms) => {
        sleeps.push(ms)
      }
    })
    try {
      const record = await mounted.worker.request('analysis.chat.start', START_INPUT)
      assert.equal(record.status, 'accepted')
      assert.equal(record.identity?.verified, true)
      assert.equal(record.sessionAddress, CHAT_ADDRESS)
      assert.equal(sendCount(mounted.calls), 1)
      assert.equal(showCount(mounted.calls), 3)
      assert.deepEqual(sleeps, [120, 240])
    } finally {
      await mounted.worker.deactivate()
      rmSync(mounted.env.root, { recursive: true, force: true })
    }
  }

  // 始终 places=[]：showAttempts=5 也只查询 5 次，仍拒绝且零发送。
  {
    const sleeps: number[] = []
    const mounted = await mountBlankWorker({
      show: () => jsonResult({ orcaSessionId: CHAT_ID, kind: 'chat', places: [] }),
      showAttempts: 5,
      sleep: async (ms) => {
        sleeps.push(ms)
      }
    })
    try {
      const record = await mounted.worker.request('analysis.chat.start', START_INPUT)
      assert.equal(record.status, 'launch_unconfirmed')
      assert.equal(record.error?.code, 'identity_places_unpublished')
      assert.equal(showCount(mounted.calls), 5)
      assert.equal(sendCount(mounted.calls), 0)
      assert.deepEqual(sleeps, [120, 240, 360, 480])
    } finally {
      await mounted.worker.deactivate()
      rmSync(mounted.env.root, { recursive: true, force: true })
    }
  }
})

test('capabilities note and limitations expose the blank-chat platform limitation without blocking manual copy fallback', async () => {
  const mounted = await mountBlankWorker({
    show: () => jsonResult({ orcaSessionId: CHAT_ID, kind: 'chat', places: [] }),
    showAttempts: 1
  })
  try {
    const caps = await mounted.worker.request('analysis.chat.capabilities', { workspaceId: WORKSPACE.id, agent: 'omp' })
    const combined = `${caps.identityVerification.note || ''} ${JSON.stringify(caps)}`
    assert.ok(/空白|首条消息|places/.test(combined), combined.slice(0, 300))
  } finally {
    await mounted.worker.deactivate()
    rmSync(mounted.env.root, { recursive: true, force: true })
  }
})
