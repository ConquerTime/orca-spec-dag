import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import type { AnalysisReplyAssociation, AnalysisReplyReadResult } from '../src/protocol.ts'
import { buildHistorySynthesis, buildReplyReadResult, type HistoryReadingEntry } from '../src/analysisHistory.ts'

const SECRET = 'sk-1234567890abcdefghij'
const LOCAL_PATH = '/Users/alice/private/repo/config.env'
const COPY_TEXT = '$analyze-task 需求 #100 综合复盘'

function association(overrides?: Partial<AnalysisReplyAssociation>): AnalysisReplyAssociation {
  return {
    analysisId: 'analysis-a1',
    sessionId: 'chat-a1',
    sessionAddress: 'orca_session_id:chat-a1',
    copyId: 'orca_session_id:chat-a1',
    statusLabel: '实际成功（等待回执为成功）',
    questionType: '综合复盘',
    scopeLabel: '需求 #100',
    specKey: 'acme/alpha#100',
    updatedAt: '2026-12-25T10:05:00.000Z',
    ...overrides
  }
}

function replyText(lines: string[]): string {
  return lines.join('\n')
}

function chatReadResult(text: string, overrides?: Record<string, unknown>) {
  return {
    orcaSessionId: 'chat-a1',
    kind: 'chat',
    agent: 'omp',
    source: 'chat',
    state: 'done',
    entries: [
      { kind: 'message', role: 'user', text: COPY_TEXT },
      { kind: 'message', role: 'assistant', text }
    ],
    limited: false,
    ...overrides
  }
}

test('verified reply turn renders redacted conclusion, evidence and fact labels with a turn reference', () => {
  const text = replyText([
    '## 结论',
    '- [已验证事实] 交付历时 90 分钟，后端是关键环节。',
    '',
    '## 耗时',
    '- [已验证事实] 执行历时 55 分钟。',
    '',
    '## Token',
    '- [已验证事实] Worker 合计 170,000 Token。',
    '',
    '## 原因',
    `- [已验证事实] 返工派发重复发生，记录了密钥 ${SECRET} 与路径 ${LOCAL_PATH}。`,
    '- [合理推断] 评审可能需要等待后端完成。',
    '',
    '## 建议',
    '- [合理推断] 先检查后端最长工具调用。',
    '',
    '## 证据',
    `- [已验证事实] 派发 R1/A 09:15–09:45；来源 ${LOCAL_PATH}；令牌 ${SECRET}。`
  ])
  const result = buildReplyReadResult({
    association: association(),
    requestText: COPY_TEXT,
    checkedAt: '2026-12-26T01:02:03.000Z',
    source: { kind: 'cli', result: chatReadResult(text) }
  })

  assert.equal(result.status, 'available')
  assert.equal(result.reason, null)
  assert.equal(result.checkedAt, '2026-12-26T01:02:03.000Z')
  assert.equal(result.association.analysisId, 'analysis-a1')
  assert.equal(result.association.copyId, 'orca_session_id:chat-a1')
  assert.ok(result.summary)

  const summary = result.summary
  assert.equal(summary.turnRef, 'analysis-a1#turn-1')
  assert.equal(summary.turnIndex, 1)
  assert.equal(summary.completedTurns, 1)
  assert.equal(summary.redacted, true)
  assert.equal(summary.truncated, false)
  assert.ok(summary.conclusion && summary.conclusion.includes('交付历时 90 分钟'))
  // 结论取「结论」章节的首条，不混入其他章节。
  assert.equal(summary.conclusion?.includes('执行历时'), false)
  assert.ok(summary.evidence.some((line) => line.includes('R1/A 09:15–09:45')))
  assert.ok(summary.evidenceRefs.includes('analysis-a1#turn-1'))

  const causeFact = summary.items.find((item) => item.section === 'causes' && item.label === '已验证事实')
  assert.ok(causeFact)
  assert.ok(causeFact!.text.includes('返工派发重复发生'))
  assert.deepEqual(causeFact!.evidenceRefs, ['analysis-a1#turn-1'])
  assert.ok(summary.items.some((item) => item.section === 'causes' && item.label === '合理推断'))
  assert.ok(summary.items.some((item) => item.section === 'evidence'))

  const serialized = JSON.stringify(result)
  assert.equal(serialized.includes(SECRET), false, 'reply summary must redact secrets')
  assert.equal(serialized.includes(LOCAL_PATH), false, 'reply summary must redact local paths')
  assert.equal(serialized.includes('sk-123456'), false)
})

test('cleared, expired, incomplete or mismatched conversations keep association only', () => {
  const cases: Array<{
    name: string
    source: { kind: 'cli'; result: unknown } | { kind: 'error'; code: string; message: string }
    code: string
  }> = [
    {
      name: 'cleared after reset',
      source: { kind: 'error', code: 'agent_unavailable', message: "Orca can't verify agent after /clear" },
      code: 'agent_unavailable'
    },
    {
      name: 'unknown or expired session',
      source: { kind: 'error', code: 'agent_unknown', message: 'No agent on this Orca' },
      code: 'agent_unknown'
    },
    {
      name: 'unreadable receipt',
      source: { kind: 'cli', result: null },
      code: 'receipt_unreadable'
    },
    {
      name: 'terminal instead of chat',
      source: { kind: 'cli', result: chatReadResult('## 结论\n- ok', { kind: 'terminal' }) },
      code: 'not_chat'
    },
    {
      name: 'session mismatch',
      source: { kind: 'cli', result: chatReadResult('## 结论\n- ok', { orcaSessionId: 'chat-other' }) },
      code: 'conversation_mismatch'
    },
    {
      name: 'latest turn still working',
      source: { kind: 'cli', result: chatReadResult('## 结论\n- ok', { state: 'working' }) },
      code: 'turn_incomplete'
    },
    {
      name: 'unknown conversation state',
      source: { kind: 'cli', result: chatReadResult('## 结论\n- ok', { state: undefined }) },
      code: 'state_unknown'
    },
    {
      name: 'unanswered user turn',
      source: {
        kind: 'cli',
        result: {
          orcaSessionId: 'chat-a1',
          kind: 'chat',
          state: 'done',
          entries: [{ kind: 'message', role: 'user', text: COPY_TEXT }],
          limited: false
        }
      },
      code: 'turn_incomplete'
    },
    {
      name: 'empty conversation after clear',
      source: {
        kind: 'cli',
        result: { orcaSessionId: 'chat-a1', kind: 'chat', state: 'done', entries: [], limited: false }
      },
      code: 'anchor_missing'
    }
  ]
  for (const item of cases) {
    const result = buildReplyReadResult({
      association: association(),
      requestText: COPY_TEXT,
      checkedAt: '2026-12-26T01:02:03.000Z',
      source: item.source
    })
    assert.equal(result.status, 'association_only', item.name)
    assert.equal(result.reason?.code, item.code, item.name)
    assert.equal(result.summary, null, item.name)
    assert.equal(result.association.analysisId, 'analysis-a1', item.name)
    assert.equal(result.association.sessionAddress, 'orca_session_id:chat-a1', item.name)
    assert.equal(result.association.copyId, 'orca_session_id:chat-a1', item.name)
  }
})

test('cross-requirement synthesis locates common issues to analysis records and separates verified, inferred, missing and drafts', () => {
  const makeReply = (analysisId: string, sessionId: string, specKey: string, label: string, text: string): AnalysisReplyReadResult =>
    buildReplyReadResult({
      association: association({
        analysisId,
        sessionId,
        sessionAddress: `orca_session_id:${sessionId}`,
        copyId: `orca_session_id:${sessionId}`,
        specKey,
        scopeLabel: label
      }),
      requestText: COPY_TEXT,
      checkedAt: '2026-12-26T01:02:03.000Z',
      source: {
        kind: 'cli',
        result: chatReadResult(text, { orcaSessionId: sessionId })
      }
    })

  const commonText = replyText([
    '## 结论',
    '- [已验证事实] 交付历时 90 分钟。',
    '## 原因',
    '- [已验证事实] 返工派发重复发生，重复执行相同操作。',
    '- [合理推断] 评审可能需要等待后端完成。',
    '- [已验证事实] Token 用量集中在输入突增的轮次。',
    '- [已验证事实] 验收测试反复失败后重新派发。',
    '- [已验证事实] 宿主未核验，存在数据缺口。',
    '- [合理推断] 评审可能需要等待并行分支。',
    `- [已验证事实] 同一文件被重复读取，附密钥 ${SECRET}。`,
    '- [数据不足] 缺少依赖明细，无法判断关键路径。'
  ])
  const secondText = replyText([
    '## 结论',
    '- [已验证事实] 交付历时 120 分钟。',
    '## 原因',
    '- [已验证事实] 返工修复在验收后再次发生。',
    '- [合理推断] 评审可能存在等待后端的情况。',
    '- [已验证事实] Token 用量集中在压缩后的输入突增。',
    '- [已验证事实] 验收测试再次失败并重试。',
    '- [已验证事实] 宿主未核验，缺少工具缺口。',
    `- [已验证事实] 同一文件被重复读取，带路径 ${LOCAL_PATH}。`,
    '- [数据不足] 缺少任务时长，无法判断关键路径。'
  ])

  const entries: HistoryReadingEntry[] = [
    {
      association: {
        ...association({
          analysisId: 'analysis-a1',
          sessionId: 'chat-a1',
          sessionAddress: 'orca_session_id:chat-a1',
          specKey: 'acme/alpha#100',
          scopeLabel: '需求 #100'
        }),
        requirementKey: 'acme/alpha#100',
        requirementLabel: '需求 #100'
      },
      read: makeReply('analysis-a1', 'chat-a1', 'acme/alpha#100', '需求 #100', commonText)
    },
    {
      association: {
        ...association({
          analysisId: 'analysis-b1',
          sessionId: 'chat-b1',
          sessionAddress: 'orca_session_id:chat-b1',
          specKey: 'acme/alpha#200',
          scopeLabel: '需求 #200'
        }),
        requirementKey: 'acme/alpha#200',
        requirementLabel: '需求 #200'
      },
      read: makeReply('analysis-b1', 'chat-b1', 'acme/alpha#200', '需求 #200', secondText)
    },
    {
      association: {
        ...association({
          analysisId: 'analysis-c1',
          sessionId: 'chat-c1',
          sessionAddress: 'orca_session_id:chat-c1',
          specKey: 'acme/alpha#300',
          scopeLabel: '需求 #300'
        }),
        requirementKey: 'acme/alpha#300',
        requirementLabel: '需求 #300'
      },
      read: {
        status: 'association_only',
        reason: { code: 'agent_unavailable', message: '对话已清空或当前无法核对会话归属，仅保留关联。' },
        checkedAt: '2026-12-26T01:02:03.000Z',
        association: association({
          analysisId: 'analysis-c1',
          sessionId: 'chat-c1',
          sessionAddress: 'orca_session_id:chat-c1',
          specKey: 'acme/alpha#300',
          scopeLabel: '需求 #300'
        }),
        summary: null,
        limitations: []
      }
    }
  ]

  const out = buildHistorySynthesis({ generatedAt: '2026-12-26T02:00:00.000Z', entries })

  assert.equal(out.generatedAt, '2026-12-26T02:00:00.000Z')
  assert.equal(out.counts.requested, 3)
  assert.equal(out.counts.readable, 2)
  assert.equal(out.counts.missing, 3) // 1 个不可读分析 + 2 条 [数据不足]
  assert.ok(out.counts.commonIssues >= 4)

  for (const issue of out.commonIssues) {
    assert.ok(issue.requirementCount >= 2, `${issue.id} 必须跨至少 2 个需求`)
    assert.ok(issue.analysisIds.length >= 2)
    for (const occurrence of [...issue.verified, ...issue.inferred]) {
      assert.ok(occurrence.evidenceRefs.some((ref) => ref.includes('#turn-1')), '每个共性问题可定位到分析记录与轮次')
    }
    // 已验证事实与合理推断分开列出。
    assert.equal(issue.verified.some((o) => issue.inferred.includes(o)), false)
  }

  const rework = out.commonIssues.find((issue) => issue.kind === 'rework')!
  assert.ok(rework)
  assert.equal(rework.requirementCount, 2)
  assert.deepEqual(new Set(rework.analysisIds), new Set(['analysis-a1', 'analysis-b1']))
  assert.ok(rework.verified.length >= 2)
  assert.ok(rework.requirements.includes('需求 #100') && rework.requirements.includes('需求 #200'))

  const wait = out.commonIssues.find((issue) => issue.kind === 'wait')!
  assert.ok(wait)
  assert.equal(wait.verified.length, 0, '等待推断不应混入已验证事实')
  assert.ok(wait.inferred.length >= 2)

  // 不可读取的分析与回复内 [数据不足] 分开列入缺失，不进入共性问题。
  const missingAnalysis = out.missing.find((item) => item.kind === 'analysis' && item.analysisId === 'analysis-c1')
  assert.ok(missingAnalysis)
  assert.equal(missingAnalysis!.reasonCode, 'agent_unavailable')
  assert.equal(missingAnalysis!.sessionAddress, 'orca_session_id:chat-c1')
  const missingItems = out.missing.filter((item) => item.kind === 'item')
  assert.equal(missingItems.length, 2)
  assert.ok(missingItems.every((item) => item.text.includes('缺少') && item.evidenceRefs.length > 0))

  // 草案覆盖流程、提示词与 Skill，只输出需人工评估的草案，不改配置、不自动执行。
  const draftKinds = new Set(out.drafts.map((draft) => draft.kind))
  assert.ok(draftKinds.has('process'))
  assert.ok(draftKinds.has('prompt'))
  assert.ok(draftKinds.has('skill'))
  for (const draft of out.drafts) {
    assert.equal(draft.autoApplied, false)
    assert.equal(draft.requiresHumanReview, true)
    assert.ok(draft.body.length > 10)
    assert.ok(draft.basedOnAnalysisIds.length >= 2)
    assert.ok(draft.evidenceRefs.length > 0)
    assert.ok(draft.validation.metrics.length > 0)
    assert.ok(draft.validation.guardrails.length > 0)
  }
  assert.equal(out.safety.readOnly, true)
  assert.equal(out.safety.autoApplied, false)
  assert.equal(out.safety.autoExecutes, false)
  assert.equal(out.safety.modifiesConfig, false)
  assert.equal(out.access.verified, true)

  const serialized = JSON.stringify(out)
  assert.equal(serialized.includes(SECRET), false)
  assert.equal(serialized.includes(LOCAL_PATH), false)
})

test('reply summary anchors on the unique original request even with follow-ups, clear, truncation or duplicate anchors', () => {
  const original = replyText([
    '## 结论',
    '- [已验证事实] 原始复盘报告：交付历时 90 分钟。',
    '## 证据',
    '- [已验证事实] 派发 R1/A。'
  ])
  const followUp = replyText(['## 结论', '- [合理推断] 追问回复：这不应被当作原始报告。'])
  const base = {
    association: association(),
    requestText: COPY_TEXT,
    checkedAt: '2026-12-26T01:02:03.000Z'
  }

  // 多轮：后续追问不能覆盖原始分析请求对应的回复。
  const multi = buildReplyReadResult({
    ...base,
    source: {
      kind: 'cli',
      result: {
        orcaSessionId: 'chat-a1',
        kind: 'chat',
        state: 'done',
        limited: false,
        entries: [
          { kind: 'message', role: 'user', text: COPY_TEXT },
          { kind: 'message', role: 'assistant', text: original },
          { kind: 'message', role: 'user', text: '追问：再看一下 Token' },
          { kind: 'message', role: 'assistant', text: followUp }
        ]
      }
    }
  })
  assert.equal(multi.status, 'available')
  assert.equal(multi.summary?.conclusion, '原始复盘报告：交付历时 90 分钟。')
  assert.equal(multi.summary?.turnRef, 'analysis-a1#turn-1')
  assert.equal(multi.summary?.items.some((item) => item.text.includes('追问回复')), false)

  const negativeCases: Array<{ name: string; result: unknown; code?: string }> = [
    {
      name: 'cleared as same ID but different conversation',
      result: {
        orcaSessionId: 'chat-a1',
        kind: 'chat',
        state: 'done',
        limited: false,
        entries: [
          { kind: 'message', role: 'user', text: '另一个对话的问题' },
          { kind: 'message', role: 'assistant', text: followUp }
        ]
      },
      code: 'anchor_missing'
    },
    {
      name: 'truncated entries without the original anchor',
      result: {
        orcaSessionId: 'chat-a1',
        kind: 'chat',
        state: 'done',
        limited: true,
        entries: [
          { kind: 'message', role: 'user', text: '追问：再看一下 Token' },
          { kind: 'message', role: 'assistant', text: followUp }
        ]
      },
      code: 'anchor_missing'
    },
    {
      name: 'unknown state',
      result: {
        orcaSessionId: 'chat-a1',
        kind: 'chat',
        limited: false,
        entries: [
          { kind: 'message', role: 'user', text: COPY_TEXT },
          { kind: 'message', role: 'assistant', text: original }
        ]
      },
      code: 'state_unknown'
    },
    {
      name: 'duplicate identical anchors',
      result: {
        orcaSessionId: 'chat-a1',
        kind: 'chat',
        state: 'done',
        limited: false,
        entries: [
          { kind: 'message', role: 'user', text: COPY_TEXT },
          { kind: 'message', role: 'assistant', text: original },
          { kind: 'message', role: 'user', text: COPY_TEXT },
          { kind: 'message', role: 'assistant', text: followUp }
        ]
      },
      code: 'anchor_ambiguous'
    },
    {
      name: 'missing original request context',
      result: chatReadResult(original)
    }
  ]
  for (const item of negativeCases) {
    const res = buildReplyReadResult({
      ...base,
      requestText: item.name === 'missing original request context' ? null : COPY_TEXT,
      source: { kind: 'cli', result: item.result }
    })
    assert.equal(res.status, 'association_only', item.name)
    assert.equal(res.summary, null, item.name)
    assert.equal(res.reason?.code, item.code ?? 'anchor_missing', item.name)
  }

  // ID 恒等：缺少关联会话 ID 或读取结果缺少 ID 时不得展示正文。
  for (const idCase of [
    { assoc: association({ sessionId: null }), result: { ...(chatReadResult(original) as Record<string, unknown>) } },
    {
      assoc: association(),
      result: { ...(chatReadResult(original) as Record<string, unknown>), orcaSessionId: undefined }
    }
  ]) {
    const res = buildReplyReadResult({
      ...base,
      association: idCase.assoc,
      source: { kind: 'cli', result: idCase.result }
    })
    assert.equal(res.status, 'association_only')
    assert.equal(res.summary, null)
    assert.equal(res.reason?.code, 'conversation_mismatch')
  }
})
