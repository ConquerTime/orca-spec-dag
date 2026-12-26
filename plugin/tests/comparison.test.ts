import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import { buildComparison, type ComparisonTaskInput } from '../src/comparison.mjs'
import type {
  ComparisonContinuousDelta,
  ComparisonCountDelta,
  ComparisonRateDelta
} from '../src/protocol.ts'

const BASE = 1_800_000_000

function dispatch(
  id: string,
  overrides: Partial<ComparisonTaskInput['dispatches'][number]> & { startSec: number; durationSec: number } = {
    startSec: BASE,
    durationSec: 600
  }
) {
  const { startSec, durationSec, ...rest } = overrides
  return {
    dispatchId: id,
    startTs: startSec,
    endTs: durationSec === null ? null : startSec + durationSec,
    status: 'completed',
    model: 'claude-m',
    agent: 'claude',
    isRework: false,
    retryOrFollowUp: false,
    tokens: 1000,
    tokensPartial: false,
    ...rest
  }
}

function task(
  key: string,
  overrides: Partial<ComparisonTaskInput> & { durationSec?: number; tokens?: number; startSec?: number } = {}
): ComparisonTaskInput {
  const { durationSec = 600, tokens = 1000, startSec = BASE, ...rest } = overrides
  const id = key.split('::')[1]
  return {
    taskKey: key,
    runId: key.split('::')[0],
    taskId: id,
    title: `${id} 任务`,
    status: 'completed',
    depsCount: 0,
    taskType: 'core_dev',
    isRework: false,
    dispatches: [
      dispatch(`${key}-d1`, {
        startSec,
        durationSec,
        tokens
      })
    ],
    ...rest
  }
}

function emptyFilter(overrides: Record<string, unknown> = {}) {
  return {
    windowStart: null,
    windowEnd: null,
    models: [],
    agents: [],
    strategies: [],
    taskKeys: [],
    taskTypes: [],
    ...overrides
  }
}

function group(label: string, filter: Record<string, unknown> = {}) {
  return { label, filter: emptyFilter(filter) as never }
}

test('comparison exposes filter conditions, actual samples, median and P90 per group', () => {
  const tasks: ComparisonTaskInput[] = [
    task('run_a::a1', { durationSec: 600, tokens: 1000, dispatches: [dispatch('a1-d', { startSec: BASE, durationSec: 600, tokens: 1000, model: 'claude-m', agent: 'claude' })] }),
    task('run_a::a2', { durationSec: 1200, tokens: 2000, dispatches: [dispatch('a2-d', { startSec: BASE, durationSec: 1200, tokens: 2000, model: 'claude-m', agent: 'claude' })] }),
    task('run_a::a3', { durationSec: 1800, tokens: 3000, dispatches: [dispatch('a3-d', { startSec: BASE, durationSec: 1800, tokens: 3000, model: 'claude-m', agent: 'claude' })] }),
    task('run_b::b1', { durationSec: 300, tokens: 500, dispatches: [dispatch('b1-d', { startSec: BASE, durationSec: 300, tokens: 500, model: 'codex-m', agent: 'codex' })] }),
    task('run_b::b2', { durationSec: 600, tokens: 700, dispatches: [dispatch('b2-d', { startSec: BASE, durationSec: 600, tokens: 700, model: 'codex-m', agent: 'codex' })] }),
    task('run_b::b3', { durationSec: 900, tokens: 900, dispatches: [dispatch('b3-d', { startSec: BASE, durationSec: 900, tokens: 900, model: 'codex-m', agent: 'codex' })] })
  ]
  const payload = buildComparison({
    groupA: group('优化前', { models: ['claude-m'] }),
    groupB: group('优化后', { models: ['codex-m'] }),
    tasks,
    nowSec: BASE + 4000
  })
  assert.equal(payload.statsVersion, 'comparison-2026-12.v1')
  assert.equal(payload.groups.A.label, '优化前')
  assert.equal(payload.groups.A.sampleCount, 3)
  assert.equal(payload.groups.A.includedCount, 3)
  assert.deepEqual(payload.groups.A.samples.map((s) => s.taskId).sort(), ['a1', 'a2', 'a3'])
  assert.deepEqual(payload.groups.A.filter.models, ['claude-m'])
  assert.ok(payload.groups.A.filterDescriptions.some((d) => d.includes('claude-m')))
  assert.ok(payload.groups.A.filterDescriptions.some((d) => d.includes('时段')))
  assert.equal(payload.groups.A.durationSec.median, 1200)
  assert.equal(payload.groups.A.durationSec.p90, 1800)
  assert.equal(payload.groups.A.tokens.median, 2000)
  assert.equal(payload.groups.A.tokens.p90, 3000)
  assert.equal(payload.groups.B.sampleCount, 3)
  assert.equal(payload.groups.B.durationSec.median, 600)
  assert.equal(payload.groups.B.durationSec.p90, 900)
  assert.equal(payload.groups.B.tokens.median, 700)
  assert.equal(payload.groups.B.tokens.p90, 900)
  assert.ok(payload.groups.B.samples.every((s) => s.models.includes('codex-m') && s.agents.includes('codex')))
  assert.ok(payload.available.models.includes('claude-m'))
  assert.ok(payload.available.models.includes('codex-m'))
  assert.ok(payload.available.agents.includes('codex'))
  assert.ok(payload.available.tasks.some((t) => t.taskKey === 'run_a::a1' && t.taskType === 'core_dev'))
})

test('comparison separates percentage change from percentage-point difference, marks incomplete samples, and never calls a fast failing group efficient', () => {
  const tasks: ComparisonTaskInput[] = [
    task('run_a::a1', { durationSec: 600, tokens: 1000 }),
    task('run_a::a2', { durationSec: 1200, tokens: 2000 }),
    task('run_a::a3', { durationSec: 1800, tokens: 3000 }),
    task('run_a::a4', {
      durationSec: 2400,
      tokens: 4000,
      isRework: true,
      dispatches: [dispatch('a4-d', { startSec: BASE, durationSec: 2400, tokens: 4000, isRework: true })]
    }),
    task('run_b::b1', {
      durationSec: 120,
      tokens: 300,
      status: 'failed',
      dispatches: [dispatch('b1-d', { startSec: BASE, durationSec: 120, tokens: 300, model: 'codex-m', agent: 'codex', status: 'failed' })]
    }),
    task('run_b::b2', {
      durationSec: 180,
      tokens: 400,
      status: 'failed',
      dispatches: [dispatch('b2-d', { startSec: BASE, durationSec: 180, tokens: 400, model: 'codex-m', agent: 'codex', status: 'failed' })]
    }),
    task('run_b::b3', {
      durationSec: 240,
      tokens: 500,
      dispatches: [dispatch('b3-d', { startSec: BASE, durationSec: 240, tokens: 500, model: 'codex-m', agent: 'codex', status: 'failed' })]
    }),
    task('run_b::b4', {
      durationSec: 360,
      tokens: 700,
      dispatches: [dispatch('b4-d', { startSec: BASE, durationSec: 360, tokens: 700, model: 'codex-m', agent: 'codex' })]
    }),
    task('run_b::b5', {
      durationSec: null as unknown as number,
      tokens: 50,
      status: 'in_progress',
      dispatches: [dispatch('b5-d', { startSec: BASE + 100, durationSec: null as unknown as number, tokens: 50, model: 'codex-m', agent: 'codex', status: 'in_progress' })]
    })
  ]
  const payload = buildComparison({
    groupA: group('优化前', { models: ['claude-m'] }),
    groupB: group('优化后', { models: ['codex-m'] }),
    tasks,
    nowSec: BASE + 4000
  })
  const a = payload.groups.A
  const b = payload.groups.B
  assert.equal(a.includedCount, 4)
  assert.equal(a.durationSec.median, 1500)
  assert.equal(a.durationSec.p90, 2400)
  assert.equal(a.tokens.median, 2500)
  assert.equal(a.tokens.p90, 4000)
  assert.equal(a.firstPass.pct, 75)
  assert.equal(a.firstPass.numerator, 3)
  assert.equal(a.firstPass.denominator, 4)
  assert.equal(a.failed.rate.pct, 0)
  assert.equal(a.rework.rate.pct, 25)
  assert.equal(a.reopen.reopened, null)
  assert.equal(a.reopen.recorded, 0)
  assert.equal(a.reopen.unknown, 4)
  assert.ok(a.reopen.note.includes('缺少重开事件记录'))

  assert.equal(b.sampleCount, 5)
  assert.equal(b.includedCount, 4)
  assert.equal(b.incompleteCount, 1)
  assert.equal(b.excludedCount, 1)
  assert.equal(b.durationSec.median, 210)
  assert.equal(b.durationSec.p90, 360)
  assert.equal(b.tokens.median, 450)
  assert.equal(b.tokens.p90, 700)
  assert.equal(b.firstPass.pct, 25)
  assert.equal(b.failed.rate.pct, 50)
  assert.equal(b.rework.rate.pct, 0)
  assert.equal(b.reopen.recorded, 0)
  assert.equal(b.reopen.unknown, 4)

  const incomplete = b.samples.find((s) => s.taskId === 'b5')!
  assert.equal(incomplete.incomplete, true)
  assert.equal(incomplete.included, false)
  assert.equal(incomplete.completionCondition, 'in_progress')
  assert.ok(incomplete.exclusionReasons.includes('incomplete'))
  assert.ok(b.limits.some((l) => l.includes('未完成样本')))

  const cont = (metric: ComparisonContinuousDelta['metric']): ComparisonContinuousDelta => {
    const d = payload.deltas.find((x) => x.metric === metric)
    assert.equal(d?.kind, 'pct_change')
    return d as ComparisonContinuousDelta
  }
  const rateDelta = (metric: ComparisonRateDelta['metric']): ComparisonRateDelta => {
    const d = payload.deltas.find((x) => x.metric === metric)
    assert.equal(d?.kind, 'pp_diff')
    return d as ComparisonRateDelta
  }
  const countDelta = (metric: ComparisonCountDelta['metric']): ComparisonCountDelta => {
    const d = payload.deltas.find((x) => x.metric === metric)
    assert.equal(d?.kind, 'count_diff')
    return d as ComparisonCountDelta
  }
  const durMedian = cont('durationMedian')
  assert.equal(durMedian.baseline, 1500)
  assert.equal(durMedian.candidate, 210)
  assert.equal(durMedian.deltaPct, -86)
  assert.equal((durMedian as unknown as Record<string, unknown>).deltaPp, undefined)
  assert.equal(cont('durationP90').deltaPct, -85)
  assert.equal(cont('tokensMedian').deltaPct, -82)
  assert.equal(cont('tokensP90').deltaPct, -82.5)

  const firstPass = rateDelta('firstPass')
  assert.equal(firstPass.baseline, 75)
  assert.equal(firstPass.candidate, 25)
  assert.equal(firstPass.deltaPp, -50)
  assert.equal((firstPass as unknown as Record<string, unknown>).deltaPct, undefined)
  assert.equal(rateDelta('failedRate').deltaPp, 50)
  assert.equal(rateDelta('reworkRate').deltaPp, -25)
  const reopen = rateDelta('reopenRate')
  assert.equal(reopen.deltaPp, null)
  assert.ok(reopen.note?.includes('缺少重开事件记录'))
  assert.equal(countDelta('incompleteCount').delta, 1)

  const guard = payload.qualityGuard
  assert.equal(guard.fasterGroup, 'B')
  assert.equal(guard.candidateFaster, true)
  assert.equal(guard.efficiencyClaimAllowed, false)
  assert.ok(guard.qualityRegressions.some((r) => r.includes('失败率上升 50 个百分点')))
  assert.ok(guard.qualityRegressions.some((r) => r.includes('一次通过下降 50 个百分点')))
  assert.ok(guard.reasons.some((r) => r.includes('不能判定为高效')))
  assert.ok(guard.note.includes('不合成单一效率总分'))
})

test('comparison applies time window, model/agent/strategy/task filters, shows zero-baseline limits and keeps reopen unknown', () => {
  const tasks: ComparisonTaskInput[] = [
    task('run_a::a1', {
      durationSec: 600,
      tokens: 0,
      depsCount: 0,
      dispatches: [dispatch('a1-d', { startSec: BASE, durationSec: 600, tokens: 0, model: 'claude-m', agent: 'claude' })]
    }),
    task('run_a::a2', {
      durationSec: 900,
      tokens: 0,
      depsCount: 0,
      dispatches: [dispatch('a2-d', { startSec: BASE + 10, durationSec: 900, tokens: 0, model: 'claude-m', agent: 'claude' })]
    }),
    task('run_a::a3', {
      durationSec: 1200,
      tokens: 0,
      depsCount: 0,
      dispatches: [dispatch('a3-d', { startSec: BASE + 20, durationSec: 1200, tokens: 0, model: 'claude-m', agent: 'claude' })]
    }),
    task('run_b::b1', {
      durationSec: 300,
      tokens: 500,
      depsCount: 2,
      taskType: 'core_review',
      dispatches: [dispatch('b1-d', { startSec: BASE + 5000, durationSec: 300, tokens: 500, model: 'codex-m', agent: 'omp' })]
    }),
    task('run_b::b2', {
      durationSec: 400,
      tokens: 700,
      depsCount: 2,
      taskType: 'core_review',
      dispatches: [dispatch('b2-d', { startSec: BASE + 5200, durationSec: 400, tokens: 700, model: 'codex-m', agent: 'omp', retryOrFollowUp: true })]
    }),
    task('run_b::b3', {
      durationSec: 500,
      tokens: 900,
      depsCount: 2,
      taskType: 'core_review',
      dispatches: [dispatch('b3-d', { startSec: BASE + 5400, durationSec: 500, tokens: 900, model: 'codex-m', agent: 'omp', retryOrFollowUp: true })]
    })
  ]
  const payload = buildComparison({
    groupA: {
      label: '时段一',
      filter: {
        windowStart: BASE - 10,
        windowEnd: BASE + 2000,
        models: [],
        agents: [],
        strategies: [],
        taskKeys: [],
        taskTypes: []
      }
    },
    groupB: {
      label: '时段二',
      filter: {
        windowStart: BASE + 4000,
        windowEnd: BASE + 8000,
        models: [],
        agents: ['omp'],
        strategies: ['retry_rework'],
        taskKeys: [],
        taskTypes: ['core_review']
      }
    },
    tasks,
    nowSec: BASE + 9000
  })
  const a = payload.groups.A
  const b = payload.groups.B
  assert.equal(a.sampleCount, 3)
  assert.equal(b.sampleCount, 2)
  assert.deepEqual(b.samples.map((s) => s.taskId), ['b2', 'b3'])
  assert.ok(b.filterDescriptions.some((d) => d.includes('时段') && d.includes('左闭右开')))
  assert.ok(b.filterDescriptions.some((d) => d.includes('omp')))
  assert.ok(b.filterDescriptions.some((d) => d.includes('重试/返工修复')))
  assert.ok(b.filterDescriptions.some((d) => d.includes('核心审查')))
  assert.ok(a.filterDescriptions.some((d) => d.includes('时段一') === false && d.includes('时段')))
  assert.equal(a.tokens.median, 0)
  const tokensDelta = payload.deltas.find((d) => d.metric === 'tokensMedian')!
  assert.equal(tokensDelta.kind, 'pct_change')
  if (tokensDelta.kind !== 'pct_change') return
  assert.equal(tokensDelta.deltaPct, null)
  assert.equal(tokensDelta.absoluteDelta, 800)
  assert.ok(tokensDelta.note?.includes('前值为零'))
  assert.ok(b.limits.some((l) => l.includes('样本不足')))
  const complexity = payload.confounders.find((c) => c.code === 'complexity')!
  assert.equal(complexity.detected, true)
  const strategy = payload.confounders.find((c) => c.code === 'strategy_change')!
  assert.equal(strategy.detected, true)
  assert.equal(payload.qualityGuard.efficiencyClaimAllowed, false)
})

test('comparison report explains confounders and verification suggestions without turning correlation into causation', () => {
  const tasks: ComparisonTaskInput[] = [
    task('run_a::a1', {
      durationSec: 600,
      tokens: 1000,
      depsCount: 0,
      taskType: 'core_dev',
      dispatches: [dispatch('a1-d', { startSec: BASE, durationSec: 600, tokens: 1000, model: 'claude-m', agent: 'claude' })]
    }),
    task('run_a::a2', {
      durationSec: 900,
      tokens: 1500,
      depsCount: 0,
      taskType: 'core_dev',
      dispatches: [dispatch('a2-d', { startSec: BASE, durationSec: 900, tokens: 1500, model: 'claude-m', agent: 'claude' })]
    }),
    task('run_a::a3', {
      durationSec: 1200,
      tokens: 2000,
      depsCount: 0,
      taskType: 'core_dev',
      dispatches: [dispatch('a3-d', { startSec: BASE, durationSec: 1200, tokens: 2000, model: 'claude-m', agent: 'claude' })]
    }),
    task('run_b::b1', {
      durationSec: 400,
      tokens: 600,
      depsCount: 3,
      taskType: 'core_review',
      dispatches: [dispatch('b1-d', { startSec: BASE + 5000, durationSec: 400, tokens: 600, model: 'codex-m', agent: 'omp', retryOrFollowUp: true })]
    }),
    task('run_b::b2', {
      durationSec: 500,
      tokens: 800,
      depsCount: 3,
      taskType: 'core_review',
      dispatches: [dispatch('b2-d', { startSec: BASE + 5200, durationSec: 500, tokens: 800, model: 'codex-m', agent: 'omp', retryOrFollowUp: true })]
    }),
    task('run_b::b3', {
      durationSec: 700,
      tokens: 1000,
      depsCount: 3,
      taskType: 'core_review',
      status: 'failed',
      dispatches: [dispatch('b3-d', { startSec: BASE + 5400, durationSec: 700, tokens: 1000, model: 'codex-m', agent: 'omp', retryOrFollowUp: true, status: 'failed' })]
    })
  ]
  const payload = buildComparison({
    groupA: { label: '优化前', filter: emptyFilter({ models: ['claude-m'], agents: ['claude'], strategies: ['single_pass'] }) as never },
    groupB: { label: '优化后', filter: emptyFilter({ windowStart: BASE + 4000, windowEnd: BASE + 8000, models: ['codex-m'], agents: ['omp'], strategies: ['retry_rework'] }) as never },
    tasks,
    nowSec: BASE + 9000,
    pendingTokens: 777,
    pendingEvents: 2
  })
  assert.equal(payload.pendingTokens, 777)
  assert.equal(payload.pendingEvents, 2)
  assert.ok(payload.filterRules.some((r) => r.includes('百分比变化')))
  assert.ok(payload.filterRules.some((r) => r.includes('百分点差')))
  assert.ok(payload.filterRules.some((r) => r.includes('未完成')))
  assert.ok(payload.filterRules.some((r) => r.includes('相关性')))

  const confCodes = new Map(payload.confounders.map((c) => [c.code, c]))
  assert.equal(confCodes.get('complexity')?.detected, true)
  assert.ok(confCodes.get('complexity')?.message.includes('复杂度'))
  assert.equal(confCodes.get('sample_selection')?.detected, true)
  assert.ok(confCodes.get('sample_selection')?.message.includes('样本'))
  assert.equal(confCodes.get('strategy_change')?.detected, true)
  assert.ok(confCodes.get('strategy_change')?.message.includes('策略'))
  assert.equal(confCodes.get('model_change')?.detected, true)
  assert.equal(confCodes.get('agent_change')?.detected, true)
  assert.equal(confCodes.get('stats_version')?.detected, false)
  assert.equal(confCodes.get('incomplete_samples')?.detected, false)

  const report = payload.report
  assert.equal(report.schemaVersion, 1)
  assert.equal(report.language, 'zh-CN')
  assert.equal(report.confounders.length, payload.confounders.length)
  assert.ok(report.causalityNote.includes('相关'))
  assert.ok(report.causalityNote.includes('因果'))
  assert.ok(report.causalityNote.includes('不构成因果'))
  assert.ok(report.conclusion.length >= 2)
  assert.ok(report.conclusion.some((i) => i.confidence === 'verified'))
  assert.ok(report.conclusion.some((i) => i.confidence === 'inferred'))
  assert.ok(report.conclusion.every((i) => ['已验证事实', '合理推断', '数据不足'].includes(i.label)))
  assert.ok(report.verificationSuggestions.length >= 3)
  assert.ok(report.verificationSuggestions.some((s) => s.includes('复杂度') || s.includes('任务类型')))
  assert.ok(report.verificationSuggestions.some((s) => s.includes('统计版本')))
  assert.ok(report.verificationSuggestions.some((s) => s.includes('质量')))
  assert.ok(report.verificationSuggestions.some((s) => s.includes('只读') || s.includes('复核')))
  assert.ok(report.markdown.includes('优化前') && report.markdown.includes('优化后'))
  assert.ok(report.markdown.includes('干扰因素'))
  assert.ok(report.markdown.includes('任务复杂度'))
  assert.ok(report.markdown.includes('样本选择'))
  assert.ok(report.markdown.includes('编排策略变化'))
  assert.ok(report.markdown.includes('不构成因果'))
  assert.ok(report.markdown.includes('百分点'))
  assert.ok(report.markdown.includes('不能判定为高效') || report.markdown.includes('不判定为高效'))
  assert.equal(report.markdown.includes('导致'), false)
  assert.equal(report.markdown.includes('证明了'), false)

  assert.ok(payload.ai.prompt.startsWith('$analyze-task'))
  assert.ok(payload.ai.prompt.includes('优化前') && payload.ai.prompt.includes('优化后'))
  assert.ok(payload.ai.prompt.includes('干扰因素'))
  assert.ok(payload.ai.prompt.includes('相关') && payload.ai.prompt.includes('因果'))
  assert.ok(payload.ai.prompt.includes('验证'))
  assert.ok(payload.ai.question.length <= 2000)
  assert.ok(payload.ai.question.includes('优化前') && payload.ai.question.includes('优化后'))
  assert.ok(payload.ai.question.includes('验证建议'))
  assert.ok(payload.ai.summary.includes('优化前') && payload.ai.summary.includes('优化后'))
  assert.ok(payload.ai.summary.includes('百分点'))
  assert.ok(payload.ai.summary.includes('重开'))
})
