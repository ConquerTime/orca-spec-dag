import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mockHost, mountWorker, test, type MockHost, type TestWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createWorkerRuntime, type WorkerRuntimeController } from '../src/worker.ts'
import type { AnalysisCliResult, AnalysisCliRunner } from '../src/analysisChat.ts'
import type { AnalysisChatReadInput, AnalysisHistorySynthesizeResult, AnalysisReplyReadResult } from '../src/protocol.ts'

const VALID_PANEL = { panel: 'spec-dag' } as const
const SECRET = 'sk-1234567890abcdefghij'
const LOCAL_PATH = '/Users/alice/private/repo/config.env'
const COPY_TEXT = '$analyze-task 复盘'

type CliCall = { args: string[] }

function record(input: {
  analysisId: string
  specKey: string | null
  scopeLabel: string
  sessionId: string | null
  sessionAddress: string | null
  status?: string
  questionType?: string
  identityVerified?: boolean
  accepted?: boolean
  outcomeConfirmed?: boolean
  succeeded?: boolean
  fallbackAddress?: string | null
  botName?: string | null
  entityKind?: 'bot' | 'project' | null
  projectKey?: string | null
}) {
  return {
    analysisId: input.analysisId,
    createdAt: '2026-12-25T10:00:00.000Z',
    updatedAt: '2026-12-25T10:05:00.000Z',
    status: input.status ?? 'completed',
    statusLabel: '实际成功（等待回执为成功）',
    accepted: input.accepted ?? true,
    outcomeConfirmed: input.outcomeConfirmed ?? true,
    succeeded: input.succeeded ?? true,
    target: {
      agent: 'omp',
      model: 'mock/model',
      workspaceId: 'wt-safe',
      workspaceName: 'safe-wt',
      worktreeSelector: 'id:wt-safe',
      physicalWorktreeId: 'wt-safe',
      scopeLabel: input.scopeLabel,
      questionType: input.questionType ?? '综合复盘',
      question: null,
      focusRequested: true
    },
    scope: {
      kind: 'requirement',
      label: input.scopeLabel,
      specKey: input.specKey,
      runId: null,
      taskId: null,
      dispatchId: null,
      entityKind: input.entityKind ?? 'bot',
      botName: input.botName === undefined ? 'alpha-bot' : input.botName,
      projectKey: input.projectKey ?? null,
      snapshotId: 'snap-1',
      revision: 1,
      dataVersion: 'data-v1',
      rulesVersion: 'metrics-2026-12.v1',
      asOfIso: '2026-12-25T10:00:00.000Z'
    },
    snapshotStatus: { state: 'available', hint: null },
    analysisUsage: {
      status: 'known',
      total: 4000,
      input: 4000,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      turns: 1,
      model: 'mock/model',
      provider: 'omp',
      collectedAt: '2026-12-25T10:05:00.000Z',
      note: ''
    },
    sessionId: input.sessionId,
    sessionAddress: input.sessionAddress,
    requestId: 'req-1',
    operationId: 'op-1',
    retrySafe: false,
    retryKind: 'none',
    identity: { verified: input.identityVerified ?? true, method: 'test', detail: 'ok' },
    usage: { note: '' },
    error: null,
    result: { outcome: 'success', turn: 'own' },
    steps: [],
    copyText: COPY_TEXT,
    fallback: {
      available: true,
      reason: '成功',
      hint: '可回看',
      copyText: COPY_TEXT,
      sessionAddress: input.fallbackAddress === undefined ? input.sessionAddress : input.fallbackAddress,
      requestId: 'req-1',
      operationId: 'op-1'
    },
    limitations: []
  }
}

function replyResult(sessionId: string, items: string[]) {
  return {
    orcaSessionId: sessionId,
    kind: 'chat',
    agent: 'omp',
    source: 'chat',
    state: 'done',
    entries: [
      { kind: 'message', role: 'user', text: COPY_TEXT },
      {
        kind: 'message',
        role: 'assistant',
        text: items.join('\n')
      }
    ],
    limited: false
  }
}

function ok(result: unknown): AnalysisCliResult {
  return { exitCode: 0, stdout: JSON.stringify({ id: 'local', ok: true, result }), stderr: '' }
}

function fail(code: string, message: string): AnalysisCliResult {
  return {
    exitCode: 1,
    stdout: JSON.stringify({ id: 'local', ok: false, error: { code, message } }),
    stderr: ''
  }
}

type Mounted = {
  worker: TestWorker
  host: MockHost
  runtime: { current: WorkerRuntimeController | null }
  env: { root: string }
  cliCalls: CliCall[]
}

async function mountHistoryWorker(records: unknown[]): Promise<Mounted> {
  const root = mkdtempSync(join(tmpdir(), 'specdag-history-worker-'))
  const orcaDir = join(root, 'orca')
  const home = join(root, 'home')
  const indexDir = join(orcaDir, 'plugins-data')
  mkdirSync(orcaDir, { recursive: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(indexDir, { recursive: true })
  const cliCalls: CliCall[] = []
  const cli: AnalysisCliRunner = {
    available: true,
    discovery: '测试注入',
    async run(args: string[]): Promise<AnalysisCliResult> {
      cliCalls.push({ args })
      if (args[0] === 'agent' && args[1] === 'read') {
        const address = args[2]
        if (address === 'orca_session_id:chat-a1') {
          return ok(
            replyResult('chat-a1', [
              '## 结论',
              '- [已验证事实] 交付历时 90 分钟。',
              '## 原因',
              `- [已验证事实] 返工派发重复发生，密钥 ${SECRET} 路径 ${LOCAL_PATH}。`,
              '- [合理推断] 评审可能需要等待后端完成。',
              '- [已验证事实] Token 用量集中在输入突增的轮次。',
              '- [已验证事实] 宿主未核验，存在数据缺口。',
              '- [数据不足] 缺少依赖明细，无法判断关键路径。'
            ])
          )
        }
        if (address === 'orca_session_id:chat-b1') {
          return ok(
            replyResult('chat-b1', [
              '## 结论',
              '- [已验证事实] 交付历时 120 分钟。',
              '## 原因',
              '- [已验证事实] 返工修复在验收后再次发生。',
              '- [合理推断] 评审可能存在等待后端的情况。',
              '- [已验证事实] Token 用量集中在压缩后的输入突增。',
              '- [已验证事实] 宿主未核验，缺少工具缺口。',
              '- [数据不足] 缺少任务时长，无法判断关键路径。'
            ])
          )
        }
        if (address === 'orca_session_id:chat-c1') {
          return fail('agent_unavailable', "Orca can't verify agent after /clear")
        }
        if (address === 'orca_session_id:chat-d1') {
          return ok(replyResult('chat-d1', ['## 结论', '- [已验证事实] 仅有结论。']))
        }
        if (
          address === 'orca_session_id:chat-u1' ||
          address === 'orca_session_id:chat-u2' ||
          address === 'orca_session_id:chat-u3'
        ) {
          const sid = address.slice('orca_session_id:'.length)
          return ok(replyResult(sid, ['## 结论', '- [已验证事实] 针对错误状态的读取必须被拒绝。']))
        }
        if (address === 'orca_session_id:chat-x1' || address === 'orca_session_id:chat-l1') {
          const sid = address.slice('orca_session_id:'.length)
          return ok(replyResult(sid, ['## 结论', '- [已验证事实] 范围外记录不得读取。']))
        }
        return fail('agent_unknown', 'No agent on this Orca')
      }
      return fail('unexpected_call', 'unexpected CLI call: ' + args.join(' '))
    }
  }
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'workspace:read', 'workspace:write', 'agent:read'],
    storage: { 'analysisChatRecords.v1': { records } as never },
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'agents.list': { agents: [] }
    }
  })
  const runtime: { current: WorkerRuntimeController | null } = { current: null }
  const customModule = {
    default(orca: OrcaWorkerApi) {
      runtime.current = createWorkerRuntime(orca, {
        orcaAppDir: orcaDir,
        gh: { async graphql() { return null } },
        cli: {
          async runJson<T>(): Promise<T | null> {
            return null
          }
        },
        analysisCli: cli,
        analysisHomeDir: home,
        analysisIndexDir: indexDir,
        analysisSleep: async () => undefined
      })
      return runtime.current
    },
    deactivate() {
      runtime.current?.dispose()
    }
  }
  const worker = await mountWorker(customModule, { host })
  return { worker, host, runtime, env: { root }, cliCalls }
}

function seedRecords() {
  return [
    record({ analysisId: 'analysis-a1', specKey: 'acme/alpha#100', scopeLabel: '需求 #100', sessionId: 'chat-a1', sessionAddress: 'orca_session_id:chat-a1' }),
    record({ analysisId: 'analysis-b1', specKey: 'acme/alpha#200', scopeLabel: '需求 #200', sessionId: 'chat-b1', sessionAddress: 'orca_session_id:chat-b1' }),
    record({ analysisId: 'analysis-c1', specKey: 'acme/alpha#300', scopeLabel: '需求 #300', sessionId: 'chat-c1', sessionAddress: 'orca_session_id:chat-c1' }),
    record({ analysisId: 'analysis-d1', specKey: 'acme/alpha#400', scopeLabel: '需求 #400', sessionId: null, sessionAddress: null, status: 'blocked' })
  ]
}

test('analysis chat read requires host-attested panel context and shows redacted reply only when turns verify', async () => {
  const mounted = await mountHistoryWorker(seedRecords())
  try {
    // 未获宿主核验：拒绝读取，不调用 CLI，不泄露关联或摘要。
    await assert.rejects(
      () => mounted.worker.request('analysis.chat.read', { analysisId: 'analysis-a1' } satisfies AnalysisChatReadInput),
      (err: unknown) => (err as { code?: string }).code === 'caller_not_attested'
    )
    assert.equal(mounted.cliCalls.length, 0)

    // 获准读取且对话、会话 ID 与回复轮次可核对：展示脱敏摘要和证据引用。
    const read = (await mounted.worker.request(
      'analysis.chat.read',
      { analysisId: 'analysis-a1', limit: 20, onDemand: true } satisfies AnalysisChatReadInput,
      VALID_PANEL
    )) as AnalysisReplyReadResult
    assert.equal(read.status, 'available')
    assert.equal(read.reason, null)
    assert.ok(read.summary)
    assert.equal(read.summary!.turnRef, 'analysis-a1#turn-1')
    assert.ok(read.summary!.conclusion?.includes('交付历时 90 分钟'))
    assert.ok(read.summary!.evidenceRefs.includes('analysis-a1#turn-1'))
    assert.ok(read.summary!.items.some((item) => item.label === '已验证事实' && item.text.includes('返工派发')))
    assert.equal(JSON.stringify(read).includes(SECRET), false)
    assert.equal(JSON.stringify(read).includes(LOCAL_PATH), false)
    const readCall = mounted.cliCalls[0]
    assert.ok(readCall)
    assert.deepEqual(readCall.args.slice(0, 3), ['agent', 'read', 'orca_session_id:chat-a1'])
    assert.equal(readCall.args.filter((a) => a === '--environment').length, 1)
    assert.equal(readCall.args[readCall.args.indexOf('--environment') + 1], 'local')
    assert.equal(readCall.args[readCall.args.indexOf('--limit') + 1], '20')
    assert.ok(readCall.args.includes('--json'))

    // 对话已清空或归属无法核对：仅保留关联，不展示摘要。
    const cleared = (await mounted.worker.request(
      'analysis.chat.read',
      { analysisId: 'analysis-c1', onDemand: true } satisfies AnalysisChatReadInput,
      VALID_PANEL
    )) as AnalysisReplyReadResult
    assert.equal(cleared.status, 'association_only')
    assert.equal(cleared.reason?.code, 'agent_unavailable')
    assert.equal(cleared.summary, null)
    assert.equal(cleared.association.analysisId, 'analysis-c1')
    assert.equal(cleared.association.sessionAddress, 'orca_session_id:chat-c1')
    assert.equal(cleared.association.copyId, 'orca_session_id:chat-c1')

    // 从未建立会话：不调用 CLI，仅保留关联。
    const callsBefore = mounted.cliCalls.length
    const noSession = (await mounted.worker.request(
      'analysis.chat.read',
      { analysisId: 'analysis-d1', onDemand: true } satisfies AnalysisChatReadInput,
      VALID_PANEL
    )) as AnalysisReplyReadResult
    assert.equal(noSession.status, 'association_only')
    assert.equal(noSession.reason?.code, 'no_session')
    assert.equal(noSession.summary, null)
    assert.equal(noSession.association.copyId, 'analysis-d1')
    assert.equal(mounted.cliCalls.length, callsBefore)

    await assert.rejects(
      () => mounted.worker.request('analysis.chat.read', { analysisId: 'analysis-missing' }, VALID_PANEL),
      /未找到该分析请求的会话关联/
    )

    // 只读：不写存储、不启动会话、不发送消息、不改设置。
    assert.equal(mounted.host.callsOf('storage.set').length, 0)
    assert.equal(mounted.host.callsOf('settings.set').length, 0)
    assert.equal(mounted.cliCalls.some((call) => call.args.includes('send') || call.args.includes('launch')), false)
  } finally {
    await mounted.worker.deactivate()
    mounted.runtime.current?.dispose()
    rmSync(mounted.env.root, { recursive: true, force: true })
  }
})

test('analysis chat read rejects unverified location, unconfirmed delivery, address conflicts and missing on-demand authorization before calling agent read', async () => {
  const records = [
    ...seedRecords(),
    record({
      analysisId: 'analysis-u1',
      specKey: 'acme/alpha#101',
      scopeLabel: '需求 #101',
      sessionId: 'chat-u1',
      sessionAddress: 'orca_session_id:chat-u1',
      status: 'launch_unconfirmed',
      identityVerified: false,
      accepted: false,
      outcomeConfirmed: false,
      succeeded: false
    }),
    record({
      analysisId: 'analysis-u2',
      specKey: 'acme/alpha#102',
      scopeLabel: '需求 #102',
      sessionId: 'chat-u2',
      sessionAddress: 'orca_session_id:chat-u2',
      status: 'running',
      accepted: true,
      outcomeConfirmed: false,
      succeeded: false
    }),
    record({
      analysisId: 'analysis-u3',
      specKey: 'acme/alpha#103',
      scopeLabel: '需求 #103',
      sessionId: 'chat-u3',
      sessionAddress: 'orca_session_id:chat-other'
    })
  ]
  const mounted = await mountHistoryWorker(records)
  try {
    // 无明确按需授权：不调用 agent read，只保留关联。
    const noConsent = (await mounted.worker.request(
      'analysis.chat.read',
      { analysisId: 'analysis-a1' },
      VALID_PANEL
    )) as AnalysisReplyReadResult
    assert.equal(noConsent.status, 'association_only')
    assert.equal(noConsent.reason?.code, 'on_demand_required')
    assert.equal(noConsent.summary, null)
    assert.equal(noConsent.association.analysisId, 'analysis-a1')
    assert.equal(noConsent.association.copyId, 'orca_session_id:chat-a1')
    assert.equal(mounted.cliCalls.length, 0)

    const cases: Array<{ id: string; code: string; address: string }> = [
      { id: 'analysis-u1', code: 'location_unverified', address: 'orca_session_id:chat-u1' },
      { id: 'analysis-u2', code: 'delivery_unconfirmed', address: 'orca_session_id:chat-u2' },
      { id: 'analysis-u3', code: 'address_conflict', address: 'orca_session_id:chat-other' }
    ]
    for (const item of cases) {
      const res = (await mounted.worker.request(
        'analysis.chat.read',
        { analysisId: item.id, onDemand: true },
        VALID_PANEL
      )) as AnalysisReplyReadResult
      assert.equal(res.status, 'association_only', item.id)
      assert.equal(res.reason?.code, item.code, item.id)
      assert.equal(res.summary, null, item.id)
      assert.equal(res.association.analysisId, item.id, item.id)
      assert.equal(res.association.copyId, item.address, item.id)
      assert.equal(
        mounted.cliCalls.some((call) => call.args[2] === item.address),
        false,
        `${item.id} 必须在调用 agent read 前拒绝`
      )
    }
    assert.equal(mounted.cliCalls.length, 0)
  } finally {
    await mounted.worker.deactivate()
    mounted.runtime.current?.dispose()
    rmSync(mounted.env.root, { recursive: true, force: true })
  }
})

test('analysis history synthesis reads authorized replies, links common issues to analysis records and lists missing separately with drafts', async () => {
  const mounted = await mountHistoryWorker(seedRecords())
  try {
    const denied = (await mounted.worker.request(
      'analysis.history.synthesize',
      {
        analysisIds: ['analysis-a1'],
        scope: { entityKind: 'bot', botName: 'alpha-bot', projectKey: null }
      },
      undefined
    )) as AnalysisHistorySynthesizeResult
    assert.equal(denied.access.verified, false)
    assert.equal(denied.access.reason, 'caller_not_attested')
    assert.deepEqual(denied.commonIssues, [])
    assert.deepEqual(denied.missing, [])
    assert.deepEqual(denied.drafts, [])
    assert.equal(mounted.cliCalls.length, 0)

    const out = (await mounted.worker.request(
      'analysis.history.synthesize',
      {
        analysisIds: ['analysis-a1', 'analysis-b1', 'analysis-c1', 'analysis-d1'],
        scope: { entityKind: 'bot', botName: 'alpha-bot', projectKey: null }
      },
      VALID_PANEL
    )) as AnalysisHistorySynthesizeResult
    assert.equal(out.access.verified, true)
    assert.ok(out.counts.readable >= 2)
    const rework = out.commonIssues.find((issue) => issue.kind === 'rework')
    const wait = out.commonIssues.find((issue) => issue.kind === 'wait')
    assert.ok(rework)
    assert.ok(wait)
    assert.equal(rework!.requirementCount, 2)
    assert.deepEqual(new Set(rework!.analysisIds), new Set(['analysis-a1', 'analysis-b1']))
    assert.ok(rework!.verified.length >= 2)
    assert.ok(rework!.verified.every((occ) => occ.analysisId === 'analysis-a1' || occ.analysisId === 'analysis-b1'))
    assert.ok(rework!.verified.every((occ) => occ.evidenceRefs.some((ref) => ref.includes('#turn-1'))))
    assert.equal(wait!.verified.length, 0)
    assert.ok(wait!.inferred.length >= 2)

    const missingCleared = out.missing.find((item) => item.kind === 'analysis' && item.analysisId === 'analysis-c1')
    assert.ok(missingCleared)
    assert.equal(missingCleared!.reasonCode, 'agent_unavailable')
    assert.equal(missingCleared!.sessionAddress, 'orca_session_id:chat-c1')
    const missingNoSession = out.missing.find((item) => item.kind === 'analysis' && item.analysisId === 'analysis-d1')
    assert.ok(missingNoSession)
    assert.equal(missingNoSession!.reasonCode, 'no_session')
    assert.equal(out.missing.filter((item) => item.kind === 'item').length, 2)

    const draftKinds = new Set(out.drafts.map((draft) => draft.kind))
    assert.ok(draftKinds.has('process'))
    assert.ok(draftKinds.has('prompt'))
    assert.ok(draftKinds.has('skill'))
    assert.ok(out.drafts.every((draft) => draft.autoApplied === false && draft.requiresHumanReview === true))
    assert.equal(out.safety.modifiesConfig, false)
    assert.equal(out.safety.autoExecutes, false)
    assert.equal(out.safety.autoApplied, false)

    const serialized = JSON.stringify(out)
    assert.equal(serialized.includes(SECRET), false)
    assert.equal(serialized.includes(LOCAL_PATH), false)

    // 仅调用只读 `agent read`，不写配置/存储、不发送、不派发。
    assert.ok(mounted.cliCalls.length >= 3)
    assert.ok(mounted.cliCalls.every((call) => call.args[0] === 'agent' && call.args[1] === 'read'))
    assert.ok(mounted.cliCalls.every((call) => call.args.includes('--json')))
    assert.equal(mounted.host.callsOf('storage.set').length, 0)
    assert.equal(mounted.host.callsOf('settings.set').length, 0)
  } finally {
    await mounted.worker.deactivate()
    mounted.runtime.current?.dispose()
    rmSync(mounted.env.root, { recursive: true, force: true })
  }
})

test('analysis history synthesis requires explicit current-project analysis IDs, dedupes and never falls back to all records or cross-project sessions', async () => {
  const base = seedRecords()
  const legacy = {
    ...record({
      analysisId: 'analysis-l1',
      specKey: 'acme/alpha#500',
      scopeLabel: '需求 #500',
      sessionId: 'chat-l1',
      sessionAddress: 'orca_session_id:chat-l1'
    }),
    scope: { ...base[0].scope, specKey: 'acme/alpha#500', label: '需求 #500', entityKind: null, botName: null, projectKey: null }
  }
  const crossProject = record({
    analysisId: 'analysis-x1',
    specKey: 'other/beta#1',
    scopeLabel: '其他项目需求 #1',
    sessionId: 'chat-x1',
    sessionAddress: 'orca_session_id:chat-x1',
    botName: 'other-bot'
  })
  const mounted = await mountHistoryWorker([...base, legacy, crossProject])
  const scope = { entityKind: 'bot' as const, botName: 'alpha-bot', projectKey: null }
  try {
    // 缺失、空列表、缺少当前项目范围都不得回退遍历全部历史。
    const invalidInputs: unknown[] = [
      undefined,
      {},
      { analysisIds: [], scope },
      { analysisIds: ['analysis-a1'] },
      { analysisIds: ['analysis-a1'], scope: { entityKind: 'project', botName: null, projectKey: null } },
      { analysisIds: ['analysis-a1'], scope: { entityKind: 'bot', botName: '', projectKey: null } }
    ]
    for (const input of invalidInputs) {
      await assert.rejects(
        () => mounted.worker.request('analysis.history.synthesize', input as never, VALID_PANEL),
        (err: unknown) => (err as { code?: string }).code === 'invalid_params'
      )
    }
    assert.equal(mounted.cliCalls.length, 0)

    const out = (await mounted.worker.request(
      'analysis.history.synthesize',
      {
        analysisIds: [
          'analysis-a1',
          'analysis-a1',
          'analysis-x1',
          'analysis-l1',
          'analysis-missing-id',
          'analysis-b1'
        ],
        scope
      },
      VALID_PANEL
    )) as AnalysisHistorySynthesizeResult
    assert.equal(out.access.verified, true)
    // 去重后的显式清单：a1, x1, l1, missing-id, b1。
    assert.equal(out.counts.requested, 5)
    assert.equal(out.counts.readable, 2)
    const readAddresses = mounted.cliCalls.map((call) => call.args[2])
    assert.equal(readAddresses.filter((address) => address === 'orca_session_id:chat-a1').length, 1, '重复 ID 只读取一次')
    assert.equal(readAddresses.filter((address) => address === 'orca_session_id:chat-b1').length, 1)
    assert.equal(readAddresses.includes('orca_session_id:chat-x1'), false, '跨项目会话不得读取')
    assert.equal(readAddresses.includes('orca_session_id:chat-l1'), false, '范围未确认的记录不得读取')
    assert.equal(mounted.cliCalls.length, 2)

    const crossMissing = out.missing.find((item) => item.kind === 'analysis' && item.analysisId === 'analysis-x1')
    assert.ok(crossMissing)
    assert.equal(crossMissing!.reasonCode, 'scope_mismatch')
    assert.equal(crossMissing!.sessionAddress, null)
    assert.equal(JSON.stringify(crossMissing).includes('other-bot'), false)
    const legacyMissing = out.missing.find((item) => item.kind === 'analysis' && item.analysisId === 'analysis-l1')
    assert.ok(legacyMissing)
    assert.equal(legacyMissing!.reasonCode, 'scope_unverified')
    const missingId = out.missing.find((item) => item.kind === 'analysis' && item.analysisId === 'analysis-missing-id')
    assert.ok(missingId)
    assert.equal(missingId!.reasonCode, 'not_found')
    assert.ok(out.commonIssues.some((issue) => issue.kind === 'rework' && issue.requirementCount === 2))
    assert.ok(out.commonIssues.every((issue) => issue.analysisIds.every((id) => id === 'analysis-a1' || id === 'analysis-b1')))
    assert.equal(mounted.host.callsOf('storage.set').length, 0)
  } finally {
    await mounted.worker.deactivate()
    mounted.runtime.current?.dispose()
    rmSync(mounted.env.root, { recursive: true, force: true })
  }
})
