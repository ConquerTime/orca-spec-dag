import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import { buildOverview } from '../src/overview.ts'
import { sampleFixture, at, iso, makeTask, makeDisp, event } from './snapshotFixture.ts'
import { sumTokenEvents } from '../src/tokenTailer.ts'

type Fixture = ReturnType<typeof sampleFixture>

function addTask(
  fx: Fixture,
  def: { taskId: string; title: string; status?: string; tokens?: number | null; t?: number; dispatches?: number; statsVersion?: string }
) {
  const t = def.t ?? at(10, 15)
  const runId = 'run_r1'
  const task = makeTask({
    id: def.taskId,
    runId,
    title: def.title,
    status: def.status ?? 'completed',
    createdAt: iso(t),
    completedAt: def.status === 'in_progress' ? null : iso(t + 300)
  })
  if (def.statsVersion) (task as unknown as Record<string, unknown>).statsVersion = def.statsVersion
  fx.bundle.tasksByRun.get(runId)!.push(task)
  const count = def.dispatches ?? 1
  const ds = []
  for (let i = 0; i < count; i++) {
    const d = makeDisp({
      dispatchId: `${def.taskId}_d${i + 1}`,
      taskId: def.taskId,
      runId,
      startTs: t + i * 60,
      endTs: (def.status === 'in_progress' && i === count - 1 ? null : t + i * 60 + 30) as unknown as number,
      status: def.status === 'in_progress' && i === count - 1 ? 'dispatched' : 'completed'
    })
    ds.push(d)
    fx.bundle.dispatchesByRun.get(runId)!.push(d)
    fx.bundle.allDispatches.push(d)
  }
  fx.bundle.dispatchesByTask.set(def.taskId, ds)
  ds.forEach((d, i) => {
    const tokens = def.tokens === undefined ? 0 : def.tokens
    // When `tokens` is null the dispatch has no usable metric at all; with multiple dispatches only the first carries events.
    if (tokens === null) return
    if (count > 1 && i > 0) return
    if (tokens === 0) {
      // Still create a real zero-token event so the dispatch is known-complete rather than missing.
      const evs = [event(`ev-${d.dispatchId}`, t + 5, 0)]
      fx.tokenResult.byDispatch.set(d.dispatchId, {
        dispatchId: d.dispatchId,
        sessionId: `sid-${d.dispatchId}`,
        provider: 'claude',
        model: 'claude-m',
        provenance: 'exact_exclusive',
        usage: sumTokenEvents(evs),
        events: evs,
        detail: 'events',
        durationSec: 0
      })
      return
    }
    const evs = [event(`ev-${d.dispatchId}`, t + 5, tokens)]
    fx.tokenResult.byDispatch.set(d.dispatchId, {
      dispatchId: d.dispatchId,
      sessionId: `sid-${d.dispatchId}`,
      provider: 'claude',
      model: 'claude-m',
      provenance: 'exact_exclusive',
      usage: sumTokenEvents(evs),
      events: evs,
      detail: 'events',
      durationSec: 0
    })
  })
  return { task, ds }
}

function peerFixture(): Fixture {
  const fx = sampleFixture()
  // Same project, same task type (@dev -> core_dev) five completed samples.
  addTask(fx, { taskId: 'task_p1', title: '#1@dev 接口', tokens: 10000 })
  addTask(fx, { taskId: 'task_p2', title: '#2@dev 前端', tokens: 20000 })
  addTask(fx, { taskId: 'task_p3', title: '#3@dev 存储', tokens: 30000 })
  addTask(fx, { taskId: 'task_p4', title: '#4@dev 报表', tokens: 40000 })
  addTask(fx, { taskId: 'task_p5', title: '#5@dev 异常慢任务', tokens: 100000 })
  return fx
}

function build(fx: Fixture, range: 'all' | '1h' | '7d' | '30d' = 'all') {
  return buildOverview({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    range,
    timezone: 'UTC',
    entityKind: 'bot',
    nowSec: fx.nowSec
  })
}

test('overview peer benchmark ranks confirmed tokens and historical deviation separately with traceable scope and samples', () => {
  const fx = peerFixture()
  const ov = build(fx)
  const pb = ov.peerBenchmarks
  assert.ok(pb, 'peer benchmark payload is present')
  assert.ok(pb.statsVersion.length > 0)
  assert.equal(pb.minSamples, 3)
  assert.ok(pb.scopeLabel.includes('alpha-bot'))
  assert.ok(pb.scopeLabel.includes('全部'))
  assert.ok(pb.filterRules.some((r) => r.includes('统计版本')))
  assert.ok(pb.filterRules.some((r) => r.includes('中位数')))
  assert.ok(pb.filterRules.some((r) => r.includes('待定')))

  const dev = pb.groups.find((g) => g.taskType === 'core_dev')
  assert.ok(dev)
  assert.equal(dev!.sampleCount, 5)
  assert.equal(dev!.missingCount, 0)
  assert.equal(dev!.median, 30000)
  assert.equal(dev!.p90, 100000)
  assert.equal(dev!.sufficient, true)
  assert.equal(dev!.baselineZero, false)
  assert.deepEqual([...dev!.samples].map((s) => s.tokens).sort((a, b) => (a ?? 0) - (b ?? 0)), [10000, 20000, 30000, 40000, 100000])
  assert.ok(dev!.samples.every((s) => s.included && s.taskType === 'core_dev' && s.statsVersion === pb.statsVersion))
  assert.ok(dev!.samples.every((s) => s.specKey === 'acme/alpha#100' && s.runId === 'run_r1' && s.specLabel === '#100 Spec Alpha'))

  const abs = pb.absolute
  assert.equal(abs.metric, 'peer_absolute')
  assert.equal(abs.unit, 'tokens')
  assert.equal(abs.items[0].taskId, 'task_p5')
  assert.equal(abs.items[0].rank, 1)
  assert.equal(abs.items[0].value, 100000)
  assert.equal(abs.items[0].tokens, 100000)
  const absP4 = abs.items.find((i) => i.taskId === 'task_p4')
  assert.equal(absP4?.tokens, 40000)
  assert.equal(absP4?.taskType, 'core_dev')
  assert.equal(absP4?.sampleCount, 5)
  assert.equal(absP4?.median, 30000)

  const devRanking = pb.deviation
  assert.equal(devRanking.metric, 'peer_deviation')
  assert.equal(devRanking.unit, 'pct')
  assert.equal(devRanking.items[0].taskId, 'task_p5')
  assert.equal(devRanking.items[0].rank, 1)
  assert.equal(devRanking.items[0].value, 233.3)
  assert.equal(devRanking.items[0].deviationPct, 233.3)
  assert.equal(devRanking.items[0].absoluteDelta, 70000)
  assert.ok((devRanking.items[0].note || '').includes('不判定异常'))
  const byId = new Map(devRanking.items.map((i) => [i.taskId, i]))
  assert.equal(byId.get('task_p4')?.deviationPct, 33.3)
  assert.equal(byId.get('task_p3')?.deviationPct, 0)
  assert.equal(byId.get('task_p2')?.deviationPct, -33.3)
  assert.equal(byId.get('task_p1')?.deviationPct, -66.7)
  // Same-type peers rank against each other: p4 (+33.3) ahead of p3 (0) ahead of p2 (-33.3).
  assert.ok((byId.get('task_p4')?.rank ?? 0) < (byId.get('task_p3')?.rank ?? 0))
  assert.ok((byId.get('task_p3')?.rank ?? 0) < (byId.get('task_p2')?.rank ?? 0))
  assert.ok((byId.get('task_p2')?.rank ?? 0) < (byId.get('task_p1')?.rank ?? 0))
})


test('peer benchmark shows limits for zero baseline, insufficient samples, version and completion mismatch, and keeps pending usage out of confirmed numbers', () => {
  const fx = peerFixture()
  // Zero baseline: @accept group with zero-token completed samples plus one nonzero sample.
  addTask(fx, { taskId: 'task_acc1', title: '#1@accept 验收', tokens: 0 })
  addTask(fx, { taskId: 'task_acc2', title: '#2@accept 验收', tokens: 0 })
  addTask(fx, { taskId: 'task_acc3', title: '#3@accept 验收', tokens: 0 })
  addTask(fx, { taskId: 'task_acc4', title: '#4@accept 验收', tokens: 5000 })
  // Version incomparable: three comparable @review samples plus one from an older stats version.
  addTask(fx, { taskId: 'task_rv1', title: '#1@review 审查', tokens: 20000 })
  addTask(fx, { taskId: 'task_rv2', title: '#2@review 审查', tokens: 30000 })
  addTask(fx, { taskId: 'task_rv3', title: '#3@review 审查', tokens: 40000 })
  addTask(fx, { taskId: 'task_rv_old', title: '#9@review 旧版审查', tokens: 90000, statsVersion: 'peer-baseline-2025-01.v0' })
  // Completion incomparable: in-progress @dev task with confirmed usage so far.
  addTask(fx, { taskId: 'task_p6', title: '#6@dev 进行中', status: 'in_progress', tokens: 50000 })
  // Missing and partial usage.
  addTask(fx, { taskId: 'task_nolog', title: '#7@dev 缺日志', tokens: null })
  addTask(fx, { taskId: 'task_partial', title: '#8@dev 部分日志', tokens: 1000, dispatches: 2 })
  // Pending (unattributed) usage in task_p5's session must never be counted as confirmed.
  fx.tokenResult.pending = [
    {
      ...event('ev-pending', at(10, 16), 777000),
      sessionId: 'sid-task_p5_d1',
      provider: 'claude',
      reason: 'overlapping_dispatches'
    }
  ]

  const ov = build(fx)
  const pb = ov.peerBenchmarks
  assert.equal(pb.pendingTokens, 777000)
  assert.equal(pb.pendingEvents, 1)
  assert.equal(ov.summary.coverage.pendingTokens, 777000)
  assert.ok(pb.note.includes('待定'))

  const absById = new Map(pb.absolute.items.map((i) => [i.taskId, i]))
  const devById = new Map(pb.deviation.items.map((i) => [i.taskId, i]))
  const groupOf = (type: string) => pb.groups.find((g) => g.taskType === type)!

  // Pending tokens are excluded from confirmed tokens, group median/P90 and deviation.
  assert.equal(absById.get('task_p5')?.tokens, 100000)
  const dev = groupOf('core_dev')
  assert.equal(dev.sampleCount, 5)
  assert.equal(dev.missingCount, 3)
  assert.equal(dev.median, 30000)
  assert.equal(dev.p90, 100000)
  assert.equal(devById.get('task_p5')?.deviationPct, 233.3)
  assert.equal(devById.get('task_p5')?.value, 233.3)

  // Zero baseline: no percentage, absolute change only.
  const acc = groupOf('core_accept')
  assert.equal(acc.baselineZero, true)
  assert.equal(acc.median, 0)
  assert.equal(acc.p90, 5000)
  assert.equal(acc.sufficient, false)
  assert.ok(acc.limitKinds.includes('zero_baseline'))
  const acc4 = devById.get('task_acc4')!
  assert.equal(acc4.deviationPct, null)
  assert.equal(acc4.limited, true)
  assert.equal(acc4.absoluteDelta, 5000)
  assert.ok(acc4.limitKinds.includes('zero_baseline'))
  assert.ok(acc4.note?.includes('基线为零'))
  assert.ok(!(acc4.note || '').includes('%'))
  for (const i of pb.deviation.items.filter((x) => x.taskType === 'core_accept')) {
    assert.equal(i.deviationPct, null)
    assert.equal(i.rank, null)
  }

  // Insufficient samples: @rework_fix has one sample (base fixture D 权限修复).
  const fix = groupOf('rework_fix')
  assert.equal(fix.sampleCount, 1)
  assert.equal(fix.sufficient, false)
  assert.ok(fix.limitKinds.includes('insufficient_samples'))
  const dItem = devById.get('task_d')!
  assert.equal(dItem.tokens, 10000)
  assert.equal(dItem.median, 10000)
  assert.equal(dItem.p90, 10000)
  assert.equal(dItem.deviationPct, null)
  assert.equal(dItem.limited, true)
  assert.ok(dItem.limits.some((l) => l.includes('样本不足')))

  // Version incomparable: baseline is shown but no percentage anywhere in the group.
  const review = groupOf('core_review')
  assert.equal(review.sampleCount, 3)
  assert.equal(review.missingCount, 1)
  assert.equal(review.sufficient, true)
  assert.equal(review.median, 30000)
  assert.equal(review.p90, 40000)
  assert.ok(review.limitKinds.includes('version_incomparable'))
  assert.ok(review.limits.some((l) => l.includes('统计版本不可比')))
  const oldSample = review.samples.find((s) => s.taskId === 'task_rv_old')!
  assert.equal(oldSample.included, false)
  assert.equal(oldSample.exclusionReason, 'version_mismatch')
  assert.ok(oldSample.exclusionNote?.includes('peer-baseline-2025-01.v0'))
  for (const i of pb.deviation.items.filter((x) => x.taskType === 'core_review')) {
    assert.equal(i.deviationPct, null)
    assert.equal(i.limited, true)
    assert.ok(i.limitKinds.includes('version_incomparable'))
  }

  // Completion incomparable: in-progress task gets absolute value but no deviation.
  const p6 = devById.get('task_p6')!
  assert.equal(p6.tokens, 50000)
  assert.equal(p6.deviationPct, null)
  assert.equal(p6.limited, true)
  assert.ok(p6.limitKinds.includes('completion_incomparable'))
  assert.ok(p6.limits.some((l) => l.includes('完成条件不可比')))
  const p6Sample = dev.samples.find((s) => s.taskId === 'task_p6')!
  assert.equal(p6Sample.included, false)
  assert.equal(p6Sample.exclusionReason, 'not_completed')

  // Missing and partial usage.
  const nolog = absById.get('task_nolog')!
  assert.equal(nolog.tokens, null)
  assert.equal(nolog.unknown, true)
  assert.equal(nolog.rank, null)
  assert.ok(devById.get('task_nolog')!.limitKinds.includes('usage_unknown'))
  const partial = devById.get('task_partial')!
  assert.equal(partial.tokens, 1000)
  assert.equal(partial.tokensPartial, true)
  assert.equal(partial.deviationPct, null)
  assert.equal(partial.limited, true)
  assert.ok(partial.limitKinds.includes('usage_partial'))
  const partialSample = dev.samples.find((s) => s.taskId === 'task_partial')!
  assert.equal(partialSample.included, false)
  assert.equal(partialSample.exclusionReason, 'usage_partial')

  // Deviation ranking is sorted independently from absolute tokens: p5 leads both by deviation/token hotness,
  // while the in-progress/limited/unknown rows are not given a deviation rank or percentage.
  assert.equal(pb.deviation.limitedCount, pb.deviation.items.filter((i) => i.tokens !== null && i.deviationPct === null).length)
  assert.ok(pb.deviation.limitedCount > 0)
  assert.ok(pb.deviation.items.every((i, idx, arr) => idx === 0 || (arr[idx - 1].value ?? -Infinity) >= (i.value ?? -Infinity) || i.value === null))
  assert.ok(pb.deviation.items.every((i, idx, arr) => idx === 0 || arr[idx - 1].value !== null || i.value === null))

  // Sample inspection: each group carries the full sample list with inclusion status.
  assert.equal(dev.samples.length, dev.sampleCount + dev.missingCount)
  assert.equal(dev.samples.filter((s) => s.included).length, 5)
  assert.ok(dev.samples.every((s) => s.specKey !== null && typeof s.title === 'string' && s.statsVersion.length > 0))
})


test('peer benchmark uses even-sample median, ceil(0.9n) P90, no-sample limits and window clipping', () => {
  const fx = peerFixture()
  // @sync -> sync_wave: ten samples 1k..10k.
  for (let i = 1; i <= 10; i++) {
    addTask(fx, { taskId: `task_sync${i}`, title: `#${i}@sync 同步`, tokens: i * 1000 })
  }
  // @isolated -> isolated_wave: a single failed task, so the group has no usable baseline sample.
  addTask(fx, { taskId: 'task_iso', title: '#1@isolated 隔离', status: 'failed', tokens: 5000 })

  const ov = build(fx)
  const pb = ov.peerBenchmarks
  const sync = pb.groups.find((g) => g.taskType === 'sync_wave')!
  assert.equal(sync.sampleCount, 10)
  assert.equal(sync.median, 5500)
  assert.equal(sync.p90, 9000)
  const max = pb.deviation.items.find((i) => i.taskId === 'task_sync10')!
  assert.equal(max.deviationPct, 81.8)
  assert.equal(max.aboveP90, true)
  assert.ok(max.note?.includes('高于 P90'))
  assert.ok(max.note?.includes('不判定异常'))

  const iso = pb.groups.find((g) => g.taskType === 'isolated_wave')!
  assert.equal(iso.sampleCount, 0)
  assert.equal(iso.missingCount, 1)
  assert.equal(iso.median, null)
  assert.equal(iso.p90, null)
  assert.ok(iso.limitKinds.includes('no_samples'))
  const isoItem = pb.deviation.items.find((i) => i.taskId === 'task_iso')!
  assert.equal(isoItem.tokens, 5000)
  assert.equal(isoItem.deviationPct, null)
  assert.equal(isoItem.limited, true)
  assert.ok(isoItem.limitKinds.includes('no_samples'))
  assert.ok(isoItem.limitKinds.includes('completion_incomparable'))

  // Narrow window [10:00, 11:00): 09:xx base tasks are excluded; base task_d starts at 10:00 and stays in scope.
  const narrow = buildOverview({
    dashboard: fx.dashboard,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: null,
    settings: DEFAULT_SETTINGS,
    range: '1h',
    timezone: 'UTC',
    entityKind: 'bot',
    nowSec: fx.nowSec
  })
  const npb = narrow.peerBenchmarks
  assert.ok(npb.scopeLabel.includes('最近 1 小时'))
  assert.ok(npb.absolute.items.every((i) => !['task_a', 'task_b', 'task_c'].includes(i.taskId)))
  assert.ok(npb.absolute.items.some((i) => i.taskId === 'task_d' && i.tokens === 10000))
  assert.ok(npb.absolute.items.some((i) => i.taskId === 'task_p5'))
  assert.equal(npb.groups.find((g) => g.taskType === 'unclassified'), undefined)
  assert.equal(npb.groups.find((g) => g.taskType === 'core_dev')?.sampleCount, 5)
})
