import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import { buildRequirementDetail } from '../src/requirementDetail.ts'
import { qualityFixture, qAt, qIso } from './requirementDetailFixture.ts'

const RAW_BODY_MARKER = 'RAW_SESSION_BODY_MUST_STAY_OFF_FIRST_SCREEN'
const SECRET = 'sk-1234567890abcdefghij'

test('requirement detail leads with plain language, shows running blockers and deadline, and expands tasks, dispatches and usage', () => {
  const fx = qualityFixture({
    itemStatus: 'waiting',
    itemQuestion: `需要确认权限策略 ${SECRET}`,
    dueAt: qIso(qAt(12, 0))
  })
  const detail = buildRequirementDetail({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: fx.ghGraph,
    settings: DEFAULT_SETTINGS,
    specKey: 'acme/alpha#100',
    entityKind: 'bot',
    timezone: 'UTC',
    nowSec: fx.nowSec,
    analyses: []
  })

  assert.equal(detail.specKey, 'acme/alpha#100')
  assert.equal(detail.title, 'Spec Alpha')
  assert.equal(detail.currentRunId, 'run_r1')
  assert.equal(detail.itemNumber, 10)
  assert.equal(detail.itemDueAt, qIso(qAt(12, 0)))

  const interp = detail.interpretation
  assert.equal(interp.phase, 'running')
  assert.ok(interp.headline.includes('进行') || interp.headline.includes('运行'))
  assert.ok(interp.plainLines.length >= 2)
  assert.ok(interp.plainLines.some((l) => l.includes('子任务')))
  assert.ok(interp.plainLines.some((l) => l.includes('一次通过')))
  assert.equal(interp.retrospective, null)
  assert.ok(interp.blockers.some((b) => b.kind === 'item_waiting' && b.summary.includes('权限策略')))
  assert.equal(interp.blockers.some((b) => b.summary.includes(SECRET)), false)
  assert.equal(interp.blockers.some((b) => b.summary.includes('sk-123456')), false)
  assert.equal(interp.deadline.state, 'known')
  assert.equal(interp.deadline.at, qAt(12, 0))
  assert.ok(interp.deadline.iso)
  // 首屏通俗解释不含原始正文或未脱敏密钥。
  const firstScreenText = JSON.stringify({ interp: detail.interpretation, quality: detail.quality, usage: detail.usage })
  assert.equal(firstScreenText.includes(RAW_BODY_MARKER), false)
  assert.equal(firstScreenText.includes(SECRET), false)

  // 质量：首次结果 / 最终状态 / 修复 / 重新打开分别呈现，未验收不进入分母。
  assert.equal(detail.quality.summary.denominator, 3)
  assert.equal(detail.quality.summary.numerator, 1)
  assert.equal(detail.quality.summary.unacceptedCount, 1)
  const unitA = detail.quality.units.find((u) => u.issueNumber === 101)!
  assert.equal(unitA.firstResult, 'passed')
  assert.equal(unitA.finalState, 'completed')
  assert.equal(unitA.fixes, 0)
  assert.equal(unitA.reopened, 'unknown')
  assert.ok(unitA.reopenNote.length > 0)
  const unitB = detail.quality.units.find((u) => u.issueNumber === 102)!
  assert.equal(unitB.firstResult, 'passed')
  assert.equal(unitB.fixes, 1)
  assert.equal(unitB.countedInNumerator, false)

  // 展开到任务与派发，保留分类依据与未知用量说明。
  assert.equal(detail.tasks.length, fx.tasks.length)
  const bFix = detail.tasks.find((t) => t.taskId === 'b_fix')!
  assert.equal(bFix.isRework, true)
  assert.equal(bFix.nodeId, 'gh-102')
  assert.equal(bFix.dispatches.length, 1)
  assert.equal(bFix.dispatches[0].dispatchId, 'ctx_b_fix')
  assert.equal(bFix.dispatches[0].isRework, true)
  assert.equal(bFix.dispatches[0].tokensTotal, 10000)
  assert.equal(bFix.dispatches[0].tokensKnown, true)
  assert.equal(bFix.dispatches[0].provenanceDetail, '独占会话直连本地日志（精确归因）')
  const dDev = detail.tasks.find((t) => t.taskId === 'd_dev')!
  assert.equal(dDev.dispatches[0].ongoing, true)
  assert.equal(dDev.dispatches[0].endTs, null)

  // 协调者与 Worker 分列，已知与未知用量明确。
  assert.equal(detail.usage.known.workerTotal, 217000)
  assert.equal(detail.usage.known.coordinatorTotal, 20000)
  assert.equal(detail.usage.known.combinedTotal, 237000)
  assert.equal(detail.usage.coordinatorSharePct, 8.4)
  assert.equal(detail.usage.unknown.dispatchMissing, 0)
  assert.equal(detail.usage.reworkTokens, 10000)
  assert.equal(detail.usage.reworkTokensPct, 4.6)
  assert.equal(detail.usage.coordinator?.estimated, true)

  // 每项异常提供可发起分析的脱敏问题。
  assert.ok(detail.attention.some((a) => a.kind === 'item_waiting' && a.analyzeQuestion && a.analyzeQuestion.includes('权限策略')))
  assert.equal(JSON.stringify(detail.attention).includes(SECRET), false)
  assert.equal(JSON.stringify(detail.attention).includes('sk-123456'), false)

  assert.equal(detail.analyses.length, 0)
})

test('completed requirement shows a factual retrospective and linked analysis history with copyable identifiers', () => {
  const fx = qualityFixture({ closeD: true })
  const record = {
    analysisId: 'analysis-1',
    createdAt: qIso(qAt(10, 0)),
    updatedAt: qIso(qAt(10, 5)),
    status: 'accepted',
    statusLabel: '已接收（尚未证明完成）',
    accepted: true,
    outcomeConfirmed: false,
    succeeded: false,
    target: {
      agent: 'omp',
      model: 'mock/model',
      workspaceId: 'wt-safe',
      workspaceName: 'safe-wt',
      worktreeSelector: 'id:wt-safe',
      scopeLabel: '需求 #100',
      questionType: '综合复盘',
      question: null,
      focusRequested: true
    },
    scope: {
      kind: 'requirement',
      label: '需求 #100',
      specKey: 'acme/alpha#100',
      runId: null,
      taskId: null,
      dispatchId: null,
      snapshotId: 'snap-1',
      revision: 1,
      dataVersion: 'data-v1',
      rulesVersion: 'metrics-2026-12.v1',
      asOfIso: qIso(qAt(10, 0))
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
      collectedAt: qIso(qAt(10, 5)),
      note: '独立核算'
    },
    sessionId: null,
    sessionAddress: 'orca_session_id:chat-abc',
    requestId: 'req-1',
    operationId: 'op-1',
    retrySafe: false,
    retryKind: 'none',
    identity: { verified: true, method: 'test', detail: 'ok' },
    usage: { note: '独立核算' },
    error: null,
    result: { outcome: 'timed_out', turn: null, stage: 'turn_running' },
    steps: [],
    copyText: '脱敏摘要',
    fallback: {
      available: true as const,
      reason: '已接收',
      hint: '可稍后回看',
      copyText: '脱敏摘要',
      sessionAddress: 'orca_session_id:chat-abc',
      requestId: 'req-1',
      operationId: 'op-1'
    },
    limitations: []
  }
  const unrelated = {
    ...record,
    analysisId: 'analysis-other',
    scope: { ...record.scope, specKey: 'acme/alpha#999', label: '需求 #999' },
    sessionAddress: 'orca_session_id:chat-other'
  }
  const detail = buildRequirementDetail({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: fx.ghGraph,
    settings: DEFAULT_SETTINGS,
    specKey: 'acme/alpha#100',
    entityKind: 'bot',
    timezone: 'UTC',
    nowSec: fx.nowSec,
    analyses: [record as never, unrelated as never]
  })

  assert.equal(detail.interpretation.phase, 'completed')
  assert.ok(detail.interpretation.headline.includes('完成'))
  const retro = detail.interpretation.retrospective
  assert.ok(retro && retro.available)
  assert.ok(retro.facts.some((f) => f.includes('交付历时')))
  assert.ok(retro.facts.some((f) => f.includes('Worker')))
  assert.ok(retro.facts.some((f) => f.includes('一次通过')))
  assert.equal(JSON.stringify(retro).includes(RAW_BODY_MARKER), false)

  // 分析历史仅关联当前需求，并保留可复制会话标识与独立用量。
  assert.equal(detail.analyses.length, 1)
  const link = detail.analyses[0]
  assert.equal(link.analysisId, 'analysis-1')
  assert.equal(link.sessionAddress, 'orca_session_id:chat-abc')
  assert.equal(link.copyId, 'orca_session_id:chat-abc')
  assert.equal(link.analysisUsage.total, 4000)
  assert.equal(link.questionType, '综合复盘')
  assert.equal(link.statusLabel.length > 0, true)
  // 分析用量不计入原任务。
  assert.equal(detail.usage.known.workerTotal, 217000)
})

test('requirement detail separates known usage from missing logs and pending attribution', () => {
  const fx = qualityFixture()
  const byDispatch = new Map(fx.tokenResult.byDispatch)
  byDispatch.delete('ctx_b_fix')
  const tokenResult = {
    ...fx.tokenResult,
    byDispatch,
    pending: [
      {
        key: 'pending-1',
        t: null,
        model: 'claude-m',
        input: 600,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        sessionId: 'sid-ctx_shared',
        reason: 'overlapping_dispatches' as const
      }
    ],
    coordinatorWindowGaps: [
      { runId: 'run_r1', sessionId: 'sess-coord', reason: 'missing_end' as const, events: 0, tokens: 0 }
    ]
  }
  const detail = buildRequirementDetail({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: tokenResult as never,
    ghGraph: fx.ghGraph,
    settings: DEFAULT_SETTINGS,
    specKey: 'acme/alpha#100',
    entityKind: 'bot',
    timezone: 'UTC',
    nowSec: fx.nowSec,
    analyses: []
  })
  assert.equal(detail.usage.unknown.dispatchMissing, 1)
  assert.equal(detail.usage.known.workerTotal, 207000)
  assert.equal(detail.usage.known.combinedTotal, 227000)
  const bFix = detail.tasks.find((t) => t.taskId === 'b_fix')!
  assert.equal(bFix.dispatches[0].tokensKnown, false)
  assert.ok(bFix.dispatches[0].missingReason && bFix.dispatches[0].missingReason.includes('缺少'))
  assert.ok(detail.interpretation.plainLines.some((l) => l.includes('缺口') && l.includes('Token')))
  // 缺日志不把确认修复改写为未返工。
  const unitB = detail.quality.units.find((u) => u.issueNumber === 102)!
  assert.equal(unitB.fixes, 1)
})
