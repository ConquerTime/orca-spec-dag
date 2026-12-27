import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import { buildComparison, type ComparisonTaskInput } from '../src/comparison.mjs'
import type {
  ComparisonContinuousDelta,
  ComparisonCountDelta,
  ComparisonRateDelta
} from '../src/protocol.ts'

const BASE = 1_800_000_000

type DispatchOverrides = Partial<ComparisonTaskInput['dispatches'][number]> & {
  startSec?: number
  durationSec?: number | null
  /** 便捷写法：按默认事件把 tokens 放在派发中点；显式 tokenEvents/tokenDetail 优先。 */
  tokens?: number | null
}

function dispatch(id: string, overrides: DispatchOverrides = {}) {
  const { startSec = BASE, durationSec = 600, tokens = 1000, tokenDetail, tokenEvents, ...rest } = overrides
  const endTs = durationSec === null ? null : startSec + (durationSec as number)
  const detail = tokenDetail ?? (tokens === null ? 'missing' : 'events')
  const events =
    tokenEvents ??
    (detail === 'events' && tokens !== null
      ? [
          {
            key: `${id}-ev`,
            t: startSec + Math.min(1, Math.max(0, ((durationSec ?? 1) as number) / 2)),
            input: tokens,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0
          }
        ]
      : [])
  return {
    dispatchId: id,
    startTs: startSec,
    endTs,
    status: 'completed',
    model: 'claude-m',
    agent: 'claude',
    isRework: false,
    retryOrFollowUp: false,
    workload: 'normal' as const,
    tokenDetail: detail,
    tokenEvents: events,
    eventSessionKey: `${id}-session`,
    summaryTotal: detail === 'summary_only' && tokens !== null ? tokens : null,
    ...rest
  }
}

function unit(
  key: string,
  firstResult: 'passed' | 'failed' | 'unaccepted' | 'missing',
  firstPass: 'passed' | 'not_first_pass' | 'failed_first' | 'excluded',
  reopened: 'reopened' | 'none' | 'unknown' = 'unknown',
  reopenNote = '缺少重开事件记录，无法确认是否重新打开'
) {
  return { key, firstResult, firstPass, reopened, reopenNote }
}

function task(
  key: string,
  overrides: Partial<ComparisonTaskInput> & { durationSec?: number; tokens?: number | null; startSec?: number } = {}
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
  assert.equal(payload.statsVersion, 'comparison-2026-12.v2')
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
    task('run_a::a1', { durationSec: 600, tokens: 1000, qualityUnit: unit('u_a1', 'passed', 'passed') }),
    task('run_a::a2', { durationSec: 1200, tokens: 2000, qualityUnit: unit('u_a2', 'passed', 'passed') }),
    task('run_a::a3', { durationSec: 1800, tokens: 3000, qualityUnit: unit('u_a3', 'passed', 'passed') }),
    task('run_a::a4', {
      durationSec: 2400,
      tokens: 4000,
      isRework: true,
      qualityUnit: unit('u_a4', 'passed', 'not_first_pass'),
      dispatches: [dispatch('a4-d', { startSec: BASE, durationSec: 2400, tokens: 4000, isRework: true, workload: 'rework' })]
    }),
    task('run_b::b1', {
      durationSec: 120,
      tokens: 300,
      status: 'failed',
      qualityUnit: unit('u_b1', 'failed', 'failed_first'),
      dispatches: [dispatch('b1-d', { startSec: BASE, durationSec: 120, tokens: 300, model: 'codex-m', agent: 'codex', status: 'failed' })]
    }),
    task('run_b::b2', {
      durationSec: 180,
      tokens: 400,
      status: 'failed',
      qualityUnit: unit('u_b2', 'failed', 'failed_first'),
      dispatches: [dispatch('b2-d', { startSec: BASE, durationSec: 180, tokens: 400, model: 'codex-m', agent: 'codex', status: 'failed' })]
    }),
    task('run_b::b3', {
      durationSec: 240,
      tokens: 500,
      qualityUnit: unit('u_b3', 'passed', 'not_first_pass'),
      dispatches: [dispatch('b3-d', { startSec: BASE, durationSec: 240, tokens: 500, model: 'codex-m', agent: 'codex', status: 'failed' })]
    }),
    task('run_b::b4', {
      durationSec: 360,
      tokens: 700,
      qualityUnit: unit('u_b4', 'passed', 'passed'),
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
      dispatches: [dispatch('b2-d', { startSec: BASE + 5200, durationSec: 400, tokens: 700, model: 'codex-m', agent: 'omp', isRework: true, workload: 'rework' })]
    }),
    task('run_b::b3', {
      durationSec: 500,
      tokens: 900,
      depsCount: 2,
      taskType: 'core_review',
      dispatches: [dispatch('b3-d', { startSec: BASE + 5400, durationSec: 500, tokens: 900, model: 'codex-m', agent: 'omp', isRework: true, workload: 'rework' })]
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
      qualityUnit: unit('u_a1', 'passed', 'passed'),
      dispatches: [dispatch('a1-d', { startSec: BASE, durationSec: 600, tokens: 1000, model: 'claude-m', agent: 'claude' })]
    }),
    task('run_a::a2', {
      durationSec: 900,
      tokens: 1500,
      depsCount: 0,
      taskType: 'core_dev',
      qualityUnit: unit('u_a2', 'passed', 'passed'),
      dispatches: [dispatch('a2-d', { startSec: BASE, durationSec: 900, tokens: 1500, model: 'claude-m', agent: 'claude' })]
    }),
    task('run_a::a3', {
      durationSec: 1200,
      tokens: 2000,
      depsCount: 0,
      taskType: 'core_dev',
      qualityUnit: unit('u_a3', 'passed', 'passed'),
      dispatches: [dispatch('a3-d', { startSec: BASE, durationSec: 1200, tokens: 2000, model: 'claude-m', agent: 'claude' })]
    }),
    task('run_b::b1', {
      durationSec: 400,
      tokens: 600,
      depsCount: 3,
      taskType: 'core_review',
      qualityUnit: unit('u_b1', 'passed', 'passed'),
      dispatches: [dispatch('b1-d', { startSec: BASE + 5000, durationSec: 400, tokens: 600, model: 'codex-m', agent: 'omp', workload: 'rework', isRework: true })]
    }),
    task('run_b::b2', {
      durationSec: 500,
      tokens: 800,
      depsCount: 3,
      taskType: 'core_review',
      qualityUnit: unit('u_b2', 'passed', 'passed'),
      dispatches: [dispatch('b2-d', { startSec: BASE + 5200, durationSec: 500, tokens: 800, model: 'codex-m', agent: 'omp', workload: 'rework', isRework: true })]
    }),
    task('run_b::b3', {
      durationSec: 700,
      tokens: 1000,
      depsCount: 3,
      taskType: 'core_review',
      status: 'failed',
      qualityUnit: unit('u_b3', 'failed', 'failed_first'),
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

test('comparison clips dedup token events to each group window, refuses to guess cross-boundary summaries, and separates actual elapsed from cumulative dispatch', () => {
  const cross: ComparisonTaskInput = {
    taskKey: 'run_x::cross',
    runId: 'run_x',
    taskId: 'cross',
    title: '跨窗任务',
    status: 'completed',
    depsCount: 0,
    taskType: 'core_dev',
    isRework: false,
    qualityUnit: unit('u_cross', 'passed', 'passed'),
    dispatches: [
      dispatch('cross-d', {
        startSec: BASE,
        durationSec: 3600,
        eventSessionKey: 'sess-cross',
        tokenEvents: [
          { key: 'evt-1', t: BASE + 300, input: 600, output: 0, cacheRead: 0, cacheWrite: 0 },
          { key: 'evt-2', t: BASE + 1800, input: 400, output: 0, cacheRead: 0, cacheWrite: 0 }
        ]
      })
    ]
  }
  const split = buildComparison({
    groupA: { label: '窗 A', filter: emptyFilter({ windowStart: BASE, windowEnd: BASE + 1800, taskKeys: ['run_x::cross'] }) as never },
    groupB: { label: '窗 B', filter: emptyFilter({ windowStart: BASE + 1800, windowEnd: BASE + 3600, taskKeys: ['run_x::cross'] }) as never },
    tasks: [cross],
    nowSec: BASE + 4000
  })
  assert.equal(split.groups.A.sampleCount, 1)
  assert.equal(split.groups.B.sampleCount, 1)
  assert.equal(split.groups.A.tokens.median, 600)
  assert.equal(split.groups.B.tokens.median, 400)
  assert.equal(split.groups.A.tokens.median! + split.groups.B.tokens.median!, 1000)
  assert.equal(split.groups.A.durationSec.median, 1800)
  assert.equal(split.groups.B.durationSec.median, 1800)

  // 同一派发/会话的重复事件只计一次：两份派发引用同一事件只得到 700 而非 1400。
  const dedup: ComparisonTaskInput = {
    taskKey: 'run_x::dedup',
    runId: 'run_x',
    taskId: 'dedup',
    title: '重复事件任务',
    status: 'completed',
    depsCount: 0,
    taskType: 'core_dev',
    isRework: false,
    qualityUnit: unit('u_dedup', 'passed', 'passed'),
    dispatches: [
      dispatch('dedup-d1', {
        startSec: BASE,
        durationSec: 100,
        eventSessionKey: 'sess-dedup',
        tokenEvents: [{ key: 'same-evt', t: BASE + 50, input: 700, output: 0, cacheRead: 0, cacheWrite: 0 }]
      }),
      dispatch('dedup-d2', {
        startSec: BASE + 110,
        durationSec: 100,
        eventSessionKey: 'sess-dedup',
        tokenEvents: [{ key: 'same-evt', t: BASE + 150, input: 700, output: 0, cacheRead: 0, cacheWrite: 0 }]
      })
    ]
  }
  const dedupPayload = buildComparison({
    groupA: { label: '去重组', filter: emptyFilter({ taskKeys: ['run_x::dedup'] }) as never },
    groupB: { label: '无样本组', filter: emptyFilter({ taskKeys: ['run_x::none'] }) as never },
    tasks: [cross, dedup],
    nowSec: BASE + 4000
  })
  assert.equal(dedupPayload.groups.A.tokens.median, 700)
  assert.equal(dedupPayload.groups.A.samples[0].dispatchSumSec, 200)
  assert.equal(dedupPayload.groups.A.samples[0].durationSec, 210)

  // 仅有会话汇总的派发：时段有界（跨界）不能猜，整段时间无限定时才可按全量账单计入。
  const summaryOnly: ComparisonTaskInput = {
    taskKey: 'run_x::summary',
    runId: 'run_x',
    taskId: 'summary',
    title: '仅有汇总任务',
    status: 'completed',
    depsCount: 0,
    taskType: 'core_dev',
    isRework: false,
    qualityUnit: unit('u_summary', 'passed', 'passed'),
    dispatches: [
      dispatch('summary-d', {
        startSec: BASE,
        durationSec: 3600,
        tokenDetail: 'summary_only',
        tokens: 1000
      })
    ]
  }
  const boundedSummary = buildComparison({
    groupA: { label: '有界', filter: emptyFilter({ windowStart: BASE, windowEnd: BASE + 1800, taskKeys: ['run_x::summary'] }) as never },
    groupB: { label: '有界二', filter: emptyFilter({ windowStart: BASE + 1800, windowEnd: BASE + 3600, taskKeys: ['run_x::summary'] }) as never },
    tasks: [summaryOnly],
    nowSec: BASE + 4000
  })
  const boundedSample = boundedSummary.groups.A.samples[0]
  assert.equal(boundedSample.tokens, null)
  assert.equal(boundedSample.tokensPartial, true)
  assert.equal(boundedSample.included, false)
  assert.ok(boundedSample.exclusionReasons.some((r) => r === 'usage_missing' || r === 'usage_partial'))
  assert.equal(boundedSummary.groups.A.tokens.median, null)
  assert.ok(boundedSummary.filterRules.some((r) => r.includes('汇总') && (r.includes('未知') || r.includes('不能'))))
  assert.ok(boundedSummary.report.markdown.includes('数据不足'))
  const unboundedSummary = buildComparison({
    groupA: { label: '全量', filter: emptyFilter({ taskKeys: ['run_x::summary'] }) as never },
    groupB: { label: '全量二', filter: emptyFilter({ taskKeys: ['run_x::none'] }) as never },
    tasks: [summaryOnly],
    nowSec: BASE + 4000
  })
  assert.equal(unboundedSummary.groups.A.samples[0].tokens, 1000)
  assert.equal(unboundedSummary.groups.A.samples[0].included, true)
  assert.equal(unboundedSummary.groups.A.tokens.median, 1000)

  // 实际历时取最早起点到最晚终点；累计派发另列，二者不同。
  const gapTask: ComparisonTaskInput = {
    taskKey: 'run_x::gap',
    runId: 'run_x',
    taskId: 'gap',
    title: '有间隔派发任务',
    status: 'completed',
    depsCount: 0,
    taskType: 'core_dev',
    isRework: false,
    qualityUnit: unit('u_gap', 'passed', 'passed'),
    dispatches: [
      dispatch('gap-d1', { startSec: BASE, durationSec: 600, tokens: 1000 }),
      dispatch('gap-d2', { startSec: BASE + 1200, durationSec: 600, tokens: 1000 })
    ]
  }
  const gapPayload = buildComparison({
    groupA: { label: '有间隔', filter: emptyFilter({ taskKeys: ['run_x::gap'] }) as never },
    groupB: { label: '无', filter: emptyFilter({ taskKeys: ['run_x::none'] }) as never },
    tasks: [gapTask],
    nowSec: BASE + 4000
  })
  const gapSample = gapPayload.groups.A.samples[0]
  assert.equal(gapSample.durationSec, 1800)
  assert.equal(gapSample.dispatchSumSec, 1200)
  assert.equal(gapPayload.groups.A.durationSec.median, 1800)
  assert.equal(gapPayload.groups.A.dispatchSumSec.median, 1200)
  assert.ok(gapPayload.filterRules.some((r) => r.includes('累计派发')))
  assert.ok(gapPayload.deltas.some((d) => d.metric === 'dispatchSumMedian'))

  // 多次派发不等于返工；只有已确认返工派发计为返工，协作为独立策略。
  const multiTask: ComparisonTaskInput = {
    taskKey: 'run_x::multi',
    runId: 'run_x',
    taskId: 'multi',
    title: '多次派发任务',
    status: 'completed',
    depsCount: 0,
    taskType: 'core_dev',
    isRework: true,
    qualityUnit: unit('u_multi', 'passed', 'passed'),
    dispatches: [
      dispatch('multi-d1', { startSec: BASE, durationSec: 100, tokens: 100, workload: 'normal' }),
      dispatch('multi-d2', { startSec: BASE + 110, durationSec: 100, tokens: 100, workload: 'normal' })
    ]
  }
  const syncTask: ComparisonTaskInput = {
    taskKey: 'run_x::sync',
    runId: 'run_x',
    taskId: 'sync',
    title: '同步任务',
    status: 'completed',
    depsCount: 0,
    taskType: 'sync_wave',
    isRework: false,
    qualityUnit: unit('u_sync', 'passed', 'passed'),
    dispatches: [dispatch('sync-d', { startSec: BASE, durationSec: 100, tokens: 100, workload: 'sync' })]
  }
  const confirmedReworkTask: ComparisonTaskInput = {
    taskKey: 'run_x::fix',
    runId: 'run_x',
    taskId: 'fix',
    title: '确认返工任务',
    status: 'completed',
    depsCount: 0,
    taskType: 'rework_fix',
    isRework: true,
    qualityUnit: unit('u_fix', 'passed', 'not_first_pass'),
    dispatches: [dispatch('fix-d', { startSec: BASE, durationSec: 100, tokens: 100, workload: 'rework', isRework: true })]
  }
  const strategyPayload = buildComparison({
    groupA: { label: '全部', filter: emptyFilter() as never },
    groupB: { label: '无', filter: emptyFilter({ taskKeys: ['run_x::none'] }) as never },
    tasks: [multiTask, syncTask, confirmedReworkTask],
    nowSec: BASE + 4000
  })
  const byTask = new Map(strategyPayload.groups.A.samples.map((s) => [s.taskId, s]))
  assert.equal(byTask.get('multi')?.rework, false)
  assert.equal(byTask.get('multi')?.strategy, 'multi_dispatch')
  assert.equal(byTask.get('sync')?.rework, false)
  assert.equal(byTask.get('sync')?.strategy, 'sync_collaboration')
  assert.equal(byTask.get('fix')?.rework, true)
  assert.equal(byTask.get('fix')?.strategy, 'retry_rework')
  assert.equal(strategyPayload.groups.A.rework.count, 1)
  assert.equal(strategyPayload.groups.A.rework.rate.denominator, 3)
})

test('comparison quality uses confirmed business-unit acceptance, counts known failures without usage, and blocks efficiency for insufficient, incomparable or all-failed groups', () => {
  const a1 = task('run_a::a1', { durationSec: 600, tokens: 1000, qualityUnit: unit('u1', 'passed', 'passed') })
  const a2 = task('run_a::a2', { durationSec: 1200, tokens: 2000, qualityUnit: unit('u2', 'passed', 'passed') })
  const a3 = task('run_a::a3', { durationSec: 1800, tokens: 3000, qualityUnit: unit('u3', 'passed', 'passed') })
  const a4 = task('run_a::a4', { durationSec: 2400, tokens: 4000, qualityUnit: unit('u4', 'missing', 'excluded') })
  const b1 = task('run_b::b1', {
    durationSec: 40,
    tokens: 200,
    status: 'failed',
    qualityUnit: unit('ub1', 'failed', 'failed_first'),
    dispatches: [dispatch('b1-d', { startSec: BASE, durationSec: 40, tokens: 200, model: 'codex-m', agent: 'codex', status: 'failed' })]
  })
  const b2 = task('run_b::b2', {
    durationSec: 50,
    tokens: 300,
    status: 'failed',
    qualityUnit: unit('ub2', 'failed', 'failed_first'),
    dispatches: [dispatch('b2-d', { startSec: BASE, durationSec: 50, tokens: 300, model: 'codex-m', agent: 'codex', status: 'failed' })]
  })
  const b3Missing = task('run_b::b3', {
    durationSec: 60,
    tokens: null,
    status: 'failed',
    qualityUnit: unit('ub3', 'failed', 'failed_first'),
    dispatches: [dispatch('b3-d', { startSec: BASE, durationSec: 60, model: 'codex-m', agent: 'codex', status: 'failed', tokenDetail: 'missing', tokens: null })]
  })
  const payload = buildComparison({
    groupA: { label: '基线', filter: emptyFilter({ models: ['claude-m'] }) as never },
    groupB: { label: '候选', filter: emptyFilter({ models: ['codex-m'] }) as never },
    tasks: [a1, a2, a3, a4, b1, b2, b3Missing],
    nowSec: BASE + 5000
  })
  const a = payload.groups.A
  const b = payload.groups.B
  // 未验收/历史缺失的业务单元不进入一次通过分母，也不被当作通过。
  assert.equal(a.firstPass.numerator, 3)
  assert.equal(a.firstPass.denominator, 3)
  assert.equal(a.firstPass.pct, 100)
  assert.ok(a.firstPass.note?.includes('未验收') || a.firstPass.note?.includes('缺失'))
  const a4Sample = a.samples.find((s) => s.taskId === 'a4')!
  assert.equal(a4Sample.firstPass, null)
  assert.equal(a4Sample.qualityFirstResult, 'missing')
  assert.equal(a4Sample.qualityCounted, true)
  assert.ok(a4Sample.firstPassReason.includes('验收') || a4Sample.firstPassReason.includes('未知'))
  // 重开缺少记录时显示未知，而非未重开。
  assert.equal(a.reopen.recorded, 0)
  assert.equal(a.reopen.reopened, null)
  assert.equal(a.reopen.rate, null)
  assert.ok(a.reopen.note.includes('缺少重开事件记录'))
  assert.equal(a4Sample.reopened, null)

  // 失败任务即使缺日志也计入已确认失败与失败率，只是不进入 Token 分布。
  assert.equal(b.failed.count, 3)
  assert.equal(b.failed.rate.numerator, 3)
  assert.equal(b.failed.rate.denominator, 3)
  assert.equal(b.failed.rate.pct, 100)
  assert.equal(b.qualityTaskCount, 3)
  assert.equal(b.tokens.count, 2)
  assert.equal(b.tokens.median, 250)
  const b3Sample = b.samples.find((s) => s.taskId === 'b3')!
  assert.equal(b3Sample.tokens, null)
  assert.equal(b3Sample.included, false)
  assert.equal(b3Sample.qualityCounted, true)
  assert.equal(b3Sample.failed, true)
  assert.ok(b3Sample.exclusionReasons.includes('usage_missing'))
  // 候选组全部失败，即使更快也不能判为高效。
  assert.equal(payload.qualityGuard.candidateFaster, true)
  assert.equal(payload.qualityGuard.efficiencyClaimAllowed, false)
  assert.ok(payload.qualityGuard.reasons.some((r) => r.includes('全部失败') && r.includes('不能判定为高效')))

  // 基线样本不足：任一组不足都不能判高效。
  const insufficient = buildComparison({
    groupA: { label: '基线少', filter: emptyFilter({ taskKeys: ['run_a::a1', 'run_a::a2'] }) as never },
    groupB: {
      label: '候选正常',
      filter: emptyFilter({ taskKeys: ['run_a::a1', 'run_a::a2', 'run_a::a3'] }) as never
    },
    tasks: [
      task('run_a::a1', { durationSec: 600, tokens: 1000, qualityUnit: unit('u1', 'passed', 'passed') }),
      task('run_a::a2', { durationSec: 1200, tokens: 2000, qualityUnit: unit('u2', 'passed', 'passed') }),
      task('run_a::a3', { durationSec: 120, tokens: 500, qualityUnit: unit('u3', 'passed', 'passed') })
    ],
    nowSec: BASE + 5000,
    minSamples: 3
  })
  assert.equal(insufficient.qualityGuard.candidateFaster, true)
  assert.equal(insufficient.qualityGuard.efficiencyClaimAllowed, false)
  assert.ok(insufficient.qualityGuard.reasons.some((r) => r.includes('样本不足') && r.includes('不能判定为高效')))

  // 统计版本/口径不一致：即使两组质量未恶化也不能判高效。
  const incomparable = buildComparison({
    groupA: { label: '基线', filter: emptyFilter({ taskKeys: ['run_a::a1', 'run_a::a2', 'run_a::a3', 'run_a::old'] }) as never },
    groupB: { label: '候选', filter: emptyFilter({ taskKeys: ['run_b::b1', 'run_b::b2', 'run_b::b3', 'run_b::b4'] }) as never },
    tasks: [
      task('run_a::a1', { durationSec: 600, tokens: 1000, qualityUnit: unit('u1', 'passed', 'passed') }),
      task('run_a::a2', { durationSec: 1200, tokens: 2000, qualityUnit: unit('u2', 'passed', 'passed') }),
      task('run_a::a3', { durationSec: 1800, tokens: 3000, qualityUnit: unit('u3', 'passed', 'passed') }),
      task('run_a::old', { durationSec: 600, tokens: 1000, statsVersion: 'comparison-2025-01.v0', qualityUnit: unit('uold', 'passed', 'passed') }),
      task('run_b::b1', { durationSec: 120, tokens: 500, qualityUnit: unit('v1', 'passed', 'passed') }),
      task('run_b::b2', { durationSec: 180, tokens: 600, qualityUnit: unit('v2', 'passed', 'passed') }),
      task('run_b::b3', { durationSec: 240, tokens: 700, qualityUnit: unit('v3', 'passed', 'passed') }),
      task('run_b::b4', { durationSec: 300, tokens: 800, qualityUnit: unit('v4', 'passed', 'passed') })
    ],
    nowSec: BASE + 5000
  })
  assert.equal(incomparable.confounders.find((c) => c.code === 'stats_version')?.detected, true)
  assert.ok(incomparable.groups.A.samples.find((s) => s.taskId === 'old')?.exclusionReasons.includes('version_mismatch'))
  assert.equal(incomparable.qualityGuard.efficiencyClaimAllowed, false)
  assert.ok(incomparable.qualityGuard.reasons.some((r) => (r.includes('版本') || r.includes('口径')) && r.includes('不能判定为高效')))
})

test('comparison failed dispatch count uses the same selected window dispatches as rework and usage', () => {
  const crossFail: ComparisonTaskInput = {
    taskKey: 'run_x::crossfail',
    runId: 'run_x',
    taskId: 'crossfail',
    title: '跨窗失败派发',
    status: 'completed',
    depsCount: 0,
    taskType: 'core_dev',
    isRework: false,
    qualityUnit: unit('u_crossfail', 'passed', 'passed'),
    dispatches: [
      dispatch('cf-in', { startSec: BASE, durationSec: 100, tokens: 1000, status: 'completed' }),
      dispatch('cf-out', { startSec: BASE + 1000, durationSec: 100, tokens: 1000, status: 'failed' })
    ]
  }
  const bounded = buildComparison({
    groupA: {
      label: '窗内',
      filter: emptyFilter({ windowStart: BASE - 10, windowEnd: BASE + 500, taskKeys: ['run_x::crossfail'] }) as never
    },
    groupB: { label: '空组', filter: emptyFilter({ taskKeys: ['run_x::none'] }) as never },
    tasks: [crossFail],
    nowSec: BASE + 4000
  })
  assert.equal(bounded.groups.A.sampleCount, 1)
  assert.equal(bounded.groups.A.samples[0].failedDispatchCount, 0)
  assert.equal(bounded.groups.A.failedDispatches, 0)

  const full = buildComparison({
    groupA: { label: '全量', filter: emptyFilter({ taskKeys: ['run_x::crossfail'] }) as never },
    groupB: { label: '空组', filter: emptyFilter({ taskKeys: ['run_x::none'] }) as never },
    tasks: [crossFail],
    nowSec: BASE + 4000
  })
  assert.equal(full.groups.A.samples[0].failedDispatchCount, 1)
  assert.equal(full.groups.A.failedDispatches, 1)
})

test('quality guard descriptions match the actual duration comparison and align reopen-unknown with efficiencyClaimAllowed', () => {
  const mkGroup = (prefix: string, durationSec: number, status: string, reopened: 'reopened' | 'none' | 'unknown') => {
    const model = prefix === 'run_a' ? 'claude-m' : 'codex-m'
    const agent = prefix === 'run_a' ? 'claude' : 'codex'
    return task(`${prefix}::${prefix}${durationSec}`, {
      durationSec,
      tokens: 1000,
      status,
      qualityUnit:
        status === 'failed'
          ? unit(`u_${prefix}${durationSec}`, 'failed', 'failed_first', reopened)
          : unit(`u_${prefix}${durationSec}`, 'passed', 'passed', reopened),
      dispatches: [
        dispatch(`${prefix}-${durationSec}`, {
          startSec: BASE,
          durationSec,
          tokens: 1000,
          status,
          model,
          agent
        })
      ]
    })
  }

  // Candidate B is slower (1500s vs 600s median) and has a quality regression: the reason must not claim B is shorter.
  const slower = buildComparison({
    groupA: { label: '基线', filter: emptyFilter({ models: ['claude-m'] }) as never },
    groupB: { label: '候选', filter: emptyFilter({ models: ['codex-m'] }) as never },
    tasks: [
      mkGroup('run_a', 300, 'completed', 'none'),
      { ...mkGroup('run_a', 600, 'completed', 'none'), taskKey: 'run_a::a600' },
      { ...mkGroup('run_a', 900, 'completed', 'none'), taskKey: 'run_a::a900' },
      { ...mkGroup('run_b', 1200, 'failed', 'none'), taskKey: 'run_b::b1200' },
      { ...mkGroup('run_b', 1500, 'failed', 'none'), taskKey: 'run_b::b1500' },
      { ...mkGroup('run_b', 1800, 'failed', 'none'), taskKey: 'run_b::b1800' }
    ],
    nowSec: BASE + 5000
  })
  const slowerGuard = slower.qualityGuard
  assert.equal(slowerGuard.fasterGroup, 'A')
  assert.equal(slowerGuard.candidateFaster, false)
  assert.equal(slowerGuard.efficiencyClaimAllowed, false)
  assert.ok(slowerGuard.qualityRegressions.length > 0)
  assert.equal(slowerGuard.reasons.some((r) => r.includes('更短')), false)
  assert.ok(slowerGuard.reasons.some((r) => r.includes('未观察到候选组（B）实际历时中位数下降')))
  assert.ok(slowerGuard.reasons.some((r) => r.includes('失败率上升') && r.includes('不能判定为高效')))
  assert.equal(slower.report.markdown.includes('候选组（B）实际历时中位数更短'), false)
  assert.ok(slower.report.conclusion.some((c) => c.text.includes('未观察到候选组（B）实际历时中位数下降')))

  // Equal medians with a quality regression also never describe B as shorter.
  const tie = buildComparison({
    groupA: { label: '基线', filter: emptyFilter({ models: ['claude-m'] }) as never },
    groupB: { label: '候选', filter: emptyFilter({ models: ['codex-m'] }) as never },
    tasks: [
      mkGroup('run_a', 600, 'completed', 'none'),
      { ...mkGroup('run_a', 1200, 'completed', 'none'), taskKey: 'run_a::a1200' },
      { ...mkGroup('run_a', 1800, 'completed', 'none'), taskKey: 'run_a::a1800' },
      mkGroup('run_b', 600, 'completed', 'none'),
      { ...mkGroup('run_b', 1200, 'failed', 'none'), taskKey: 'run_b::b1200' },
      { ...mkGroup('run_b', 1800, 'completed', 'none'), taskKey: 'run_b::b1800' }
    ],
    nowSec: BASE + 5000
  })
  assert.equal(tie.qualityGuard.fasterGroup, null)
  assert.equal(tie.qualityGuard.efficiencyClaimAllowed, false)
  assert.equal(tie.qualityGuard.reasons.some((r) => r.includes('更短')), false)
  assert.ok(tie.qualityGuard.qualityRegressions.some((r) => r.includes('失败率上升')))

  // Clean eligible comparison with known reopen records allows the descriptive efficiency claim.
  const eligibleA = [
    mkGroup('run_a', 600, 'completed', 'none'),
    { ...mkGroup('run_a', 1200, 'completed', 'none'), taskKey: 'run_a::a1200' },
    { ...mkGroup('run_a', 1800, 'completed', 'none'), taskKey: 'run_a::a1800' }
  ]
  const eligibleB = [
    mkGroup('run_b', 300, 'completed', 'none'),
    { ...mkGroup('run_b', 600, 'completed', 'none'), taskKey: 'run_b::b600' },
    { ...mkGroup('run_b', 900, 'completed', 'none'), taskKey: 'run_b::b900' }
  ]
  const eligible = buildComparison({
    groupA: { label: '优化前', filter: emptyFilter({ models: ['claude-m'] }) as never },
    groupB: { label: '优化后', filter: emptyFilter({ models: ['codex-m'] }) as never },
    tasks: [...eligibleA, ...eligibleB],
    nowSec: BASE + 5000
  })
  assert.equal(eligible.qualityGuard.efficiencyClaimAllowed, true)
  assert.equal(eligible.qualityGuard.reasons.length, 0)

  // If any business unit has unknown reopen status, the same comparison cannot claim efficiency.
  const unknownReopenB = eligibleB.map((t, i) =>
    i === 1 ? { ...t, qualityUnit: unit('u_run_b600', 'passed', 'passed', 'unknown') } : t
  )
  const blocked = buildComparison({
    groupA: { label: '优化前', filter: emptyFilter({ models: ['claude-m'] }) as never },
    groupB: { label: '优化后', filter: emptyFilter({ models: ['codex-m'] }) as never },
    tasks: [...eligibleA, ...unknownReopenB],
    nowSec: BASE + 5000
  })
  assert.equal(blocked.qualityGuard.efficiencyClaimAllowed, false)
  assert.ok(blocked.qualityGuard.reasons.some((r) => r.includes('重开') && r.includes('不能判定为高效')))
  assert.ok(blocked.qualityGuard.note.includes('重开未知'))
})

test('comparison redacts cross-platform local paths and secrets while preserving URLs, model IDs and task keys', () => {
  const url = 'https://github.com/acme/alpha/issues/100'
  const t = task('run_x::p1', {
    title: url + ' 实现 /Users/张三/我的 项目/密钥.txt D:\\work\\客户 数据\\app.env ~/repo file:///srv/我的 项目/x.txt sk-1234567890abcdefghij Bearer super-secret-token-123',
    dispatches: [
      dispatch('p1-d', {
        startSec: BASE,
        durationSec: 600,
        tokens: 1000,
        model: 'deepseek/provider-model-1',
        agent: 'omp',
        status: 'failed'
      })
    ]
  })
  const payload = buildComparison({
    groupA: { label: 'repo1::/work/alpha 优化前 /Users/alice/我的 项目/plan.txt', filter: emptyFilter({ models: ['deepseek/provider-model-1'] }) as never },
    groupB: { label: '优化后', filter: emptyFilter({ taskKeys: ['run_x::none'] }) as never },
    tasks: [t],
    nowSec: BASE + 5000,
    projectLabel: url + ' /Users/alice/我的 项目/plan.txt'
  })
  const serialized = JSON.stringify(payload)
  for (const fragment of [
    '/Users/张三',
    '我的 项目/密钥',
    'D:\\work',
    '客户 数据',
    '~/repo',
    'file:///srv',
    'sk-1234567890abcdefghij',
    'super-secret-token-123',
    '/Users/alice'
  ]) {
    assert.equal(serialized.includes(fragment), false, `不得泄露 ${fragment}`)
  }
  const sampleTitle = payload.groups.A.samples[0].title
  assert.ok(sampleTitle.includes('[LOCAL_PATH]'))
  assert.ok(sampleTitle.includes('[REDACTED]'))
  assert.ok(sampleTitle.includes(url))
  assert.ok(payload.groups.A.label.includes('[LOCAL_PATH]'))
  assert.ok(payload.groups.A.label.includes('repo1::/work/alpha'))
  assert.ok(payload.ai.summary.includes(url))
  assert.equal(payload.available.tasks[0].taskKey, 'run_x::p1')
  assert.equal(payload.groups.A.samples[0].models[0], 'deepseek/provider-model-1')
  assert.ok(payload.report.markdown.includes('deepseek/provider-model-1'))
})

test('comparison redacts full Authorization credentials and URL embedded auth while preserving clean URLs and repo prefixes', () => {
  const normalUrl = 'https://github.com/acme/alpha/issues/100'
  const tasks: ComparisonTaskInput[] = [
    task('run_x::auth1', {
      title: 'Authorization: Bearer fake-bearer-token-1234567890 Authorization: Basic ZmFrZXVzZXI6ZmFrZXBhc3M=',
      dispatches: [dispatch('auth1-d', { startSec: BASE, durationSec: 600, tokens: 1000, model: 'm', agent: 'a' })]
    }),
    task('run_x::auth2', {
      title: 'Proxy-Authorization: Basic ZmFrZXByb3h5OnBhc3M= https://fuser:fpass@example.com/x',
      dispatches: [dispatch('auth2-d', { startSec: BASE, durationSec: 600, tokens: 1000, model: 'm', agent: 'a' })]
    }),
    task('run_x::auth3', {
      title: `${normalUrl} 工作区 repo1::/Users/alice/private/repo/app`,
      dispatches: [dispatch('auth3-d', { startSec: BASE, durationSec: 600, tokens: 1000, model: 'm', agent: 'a' })]
    })
  ]
  const payload = buildComparison({
    groupA: {
      label: normalUrl,
      filter: emptyFilter({ models: ['m'] }) as never
    },
    groupB: {
      label: '工作区 repo1::/work/alpha',
      filter: emptyFilter({ taskKeys: ['run_x::none'] }) as never
    },
    tasks,
    nowSec: BASE + 5000,
    projectLabel: '项目 https://fuser:fpass@example.com/x'
  })
  const serialized = JSON.stringify(payload)
  for (const fragment of [
    'fake-bearer-token-1234567890',
    'ZmFrZXVzZXI6ZmFrZXBhc3M=',
    'ZmFrZXByb3h5OnBhc3M=',
    'fuser',
    'fpass',
    '/Users/alice/private/repo/app'
  ]) {
    assert.equal(serialized.includes(fragment), false, `不得泄露 ${fragment}`)
  }
  const titles = payload.groups.A.samples.map((s) => s.title)
  assert.ok(titles.some((t) => t.includes('[REDACTED]')))
  assert.ok(titles.some((t) => t.includes(normalUrl)))
  assert.ok(titles.some((t) => t.includes('repo1::[LOCAL_PATH]')))
  assert.ok(payload.ai.summary.includes(normalUrl))
  assert.ok(payload.ai.summary.includes('https://[REDACTED]@example.com/x'))
  assert.ok(payload.groups.B.label.includes('repo1::/work/alpha'))
})
