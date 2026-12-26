import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import type { SnapshotResolvedScope, SnapshotTurnItem } from '../src/protocol.ts'
import { buildSelectionData } from '../src/selection.mjs'
import {
  MODEL_PRICING_VERIFIED_AT,
  lookupModelPrice
} from '../src/modelPricing.mjs'

function scope(): SnapshotResolvedScope {
  return {
    kind: 'selection',
    label: '时间选区',
    entityKind: null,
    botName: null,
    projectKey: null,
    specKey: null,
    runId: null,
    taskId: null,
    dispatchId: null,
    runIds: ['r1'],
    taskIds: ['t1'],
    dispatchIds: ['d1'],
    windowStart: null,
    windowEnd: null,
    range: 'all',
    selection: { start: 1000, end: 2000 }
  }
}

function turn(
  id: string,
  at: number,
  model: string,
  tokens: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
): SnapshotTurnItem {
  const input = tokens.input ?? 0
  const output = tokens.output ?? 0
  const cacheRead = tokens.cacheRead ?? 0
  const cacheWrite = tokens.cacheWrite ?? 0
  return {
    turnId: id,
    kind: 'worker',
    dispatchId: 'd1',
    taskId: 't1',
    runId: 'r1',
    provider: 'anthropic',
    model,
    at,
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
    provenance: 'exact_exclusive',
    attribution: 'exact_exclusive',
    reason: null,
    missing: false
  }
}

test('exact model ids and confirmed dated aliases use verified official prices, never prefix guesses', () => {
  const opus45 = lookupModelPrice('claude-opus-4-5')
  assert.equal(opus45.priced, true)
  assert.equal(opus45.currency, 'USD')
  assert.equal(opus45.unit, 'per_1M_tokens')
  const up45 = opus45.unitPrices!
  assert.ok(up45)
  assert.equal(up45.input, 5)
  assert.equal(up45.output, 25)
  assert.equal(up45.cacheRead, 0.5)
  // Cache write price depends on 5-minute vs 1-hour TTL; the usage event does not tell us which.
  assert.equal(up45.cacheWrite, null)
  assert.equal(up45.cacheWrite5m, 6.25)
  assert.equal(up45.cacheWrite1h, 10)
  assert.equal(opus45.sourceUrl, 'https://platform.claude.com/docs/en/about-claude/pricing')
  assert.equal(opus45.effectiveFrom, null)
  assert.equal(opus45.verifiedAt, '2026-12-26')
  assert.equal(opus45.verifiedAt, MODEL_PRICING_VERIFIED_AT)
  assert.equal(opus45.referenceEstimate, true)
  assert.ok(opus45.basis && opus45.basis.includes('标准'))

  const opus4 = lookupModelPrice('claude-opus-4')
  assert.equal(opus4.priced, true)
  const up4 = opus4.unitPrices!
  assert.ok(up4)
  assert.equal(up4.input, 15)
  assert.equal(up4.output, 75)
  assert.equal(up4.cacheRead, 1.5)
  assert.equal(up4.cacheWrite, null)
  assert.equal(up4.cacheWrite5m, 18.75)
  assert.equal(up4.cacheWrite1h, 30)
  // Opus 4 and 4.5 are not the same price.
  assert.notEqual(up4.input, up45.input)
  assert.notEqual(up4.output, up45.output)

  for (const alias of ['claude-opus-4-5-20251101', 'CLAUDE-OPUS-4-5-20251101']) {
    const hit = lookupModelPrice(alias)
    assert.equal(hit.priced, true, alias)
    assert.deepEqual(hit.unitPrices, up45, alias)
  }
  const opus41 = lookupModelPrice('claude-opus-4-1-20250805')
  assert.equal(opus41.priced, true)
  const up41 = opus41.unitPrices!
  assert.ok(up41)
  assert.equal(up41.input, 15)
  assert.equal(up41.cacheWrite5m, 18.75)
  assert.equal(up41.cacheWrite1h, 30)
  const sonnet45 = lookupModelPrice('claude-sonnet-4-5-20250929')
  assert.equal(sonnet45.priced, true)
  const upS45 = sonnet45.unitPrices!
  assert.ok(upS45)
  assert.equal(upS45.input, 3)
  assert.equal(upS45.output, 15)
  assert.equal(upS45.cacheRead, 0.3)
  assert.equal(upS45.cacheWrite5m, 3.75)
  assert.equal(upS45.cacheWrite1h, 6)

  // Unknown suffixes, unconfirmed dated snapshots and other families fail closed.
  for (const unknown of [
    'claude-opus-4-5-unknown',
    'claude-opus-4-5-99999999',
    'claude-opus-4-5:beta',
    'claude-opus-4-5x',
    'claude-opus-4-99999999',
    'claude-sonnet-4-5-20250101',
    'gpt-5-nano',
    'gpt-5-unknown',
    'gpt-5:beta',
    'mystery-model-x'
  ]) {
    const miss = lookupModelPrice(unknown)
    assert.equal(miss.priced, false, unknown)
    assert.equal(miss.reason, 'price_missing', unknown)
    assert.equal(miss.unitPrices, null, unknown)
    assert.equal(miss.source, null, unknown)
    assert.equal(miss.currency, null, unknown)
  }
  const gpt5 = lookupModelPrice('gpt-5')
  assert.equal(gpt5.priced, true)
  const upGpt5 = gpt5.unitPrices!
  assert.ok(upGpt5)
  assert.equal(upGpt5.input, 1.25)
})

test('selection pricing uses fixed official amounts, excludes unknown suffixes and keeps TTL-dependent cache writes unpriced', () => {
  const turns: SnapshotTurnItem[] = [
    // Opus 4.5: $5 input, $25 output, $0.50 cache read per 1M tokens.
    // 1M input + 0.1M output + 0.2M cache read = 5 + 2.5 + 0.1 = $7.6 (no cache write).
    turn('t-opus45', 1100, 'claude-opus-4-5', { input: 1_000_000, output: 100_000, cacheRead: 200_000 }),
    // Opus 4: $15 input, $75 output, $1.50 cache read per 1M tokens.
    // 1M input + 0.1M output + 0.2M cache read = 15 + 7.5 + 0.3 = $22.8.
    turn('t-opus4', 1200, 'claude-opus-4', { input: 1_000_000, output: 100_000, cacheRead: 200_000 }),
    // Unknown suffix must not borrow the claude-opus-4-5 or claude-opus-4 price.
    turn('t-unknown-suffix', 1300, 'claude-opus-4-5-unknown', { input: 1_000_000, output: 10_000 }),
    // gpt-5-nano must not fall into gpt-5.
    turn('t-gpt-nano', 1350, 'gpt-5-nano', { input: 500_000 }),
    // Cache write TTL is unknown: price cannot be confirmed, so input/output are not counted as priced either.
    turn('t-cache-ttl', 1400, 'claude-sonnet-4-5', { input: 1_000_000, cacheWrite: 100_000 })
  ]
  const data = buildSelectionData({
    scope: scope(),
    asOf: 3000,
    asOfIso: new Date(3000 * 1000).toISOString(),
    turns,
    filters: { granularity: 'events' },
    markersAccess: 'unverified'
  })
  const pricing = data.pricing
  assert.equal(pricing.currency, 'USD')
  assert.equal(pricing.unit, 'per_1M_tokens')
  assert.equal(pricing.effectiveFrom, null)
  assert.equal(pricing.verifiedAt, '2026-12-26')
  assert.equal(pricing.referenceEstimate, true)
  assert.ok(pricing.source.includes('Anthropic'))
  assert.equal(pricing.sourceUrl, 'https://platform.claude.com/docs/en/about-claude/pricing')
  assert.ok(pricing.basis.includes('标准'))
  // Fixed expected amount: 7.6 + 22.8 = 30.4, independent of unknown-suffix and TTL-unconfirmed models.
  assert.equal(pricing.pricedSubtotal, 30.4)
  // Models are listed deterministically by total tokens descending, then model id.
  assert.deepEqual(pricing.pricedModels, ['claude-opus-4', 'claude-opus-4-5'])
  assert.deepEqual(pricing.unpricedModels, ['claude-sonnet-4-5', 'claude-opus-4-5-unknown', 'gpt-5-nano'])

  const opus45 = pricing.models.find((m) => m.model === 'claude-opus-4-5')!
  assert.equal(opus45.priced, true)
  assert.equal(opus45.cost, 7.6)
  assert.equal(opus45.currency, 'USD')
  assert.equal(opus45.sourceUrl, 'https://platform.claude.com/docs/en/about-claude/pricing')
  assert.equal(opus45.verifiedAt, '2026-12-26')
  assert.equal(opus45.effectiveFrom, null)
  assert.equal(opus45.referenceEstimate, true)
  assert.ok(opus45.basis && opus45.basis.includes('标准'))
  const opus4 = pricing.models.find((m) => m.model === 'claude-opus-4')!
  assert.equal(opus4.priced, true)
  assert.equal(opus4.cost, 22.8)

  const unknown = pricing.models.find((m) => m.model === 'claude-opus-4-5-unknown')!
  assert.equal(unknown.priced, false)
  assert.equal(unknown.cost, null)
  assert.equal(unknown.reason, 'price_missing')
  assert.equal(unknown.unitPrices, null)
  const nano = pricing.models.find((m) => m.model === 'gpt-5-nano')!
  assert.equal(nano.priced, false)
  assert.equal(nano.reason, 'price_missing')
  assert.equal(nano.cost, null)

  const ttl = pricing.models.find((m) => m.model === 'claude-sonnet-4-5')!
  assert.equal(ttl.priced, false)
  assert.equal(ttl.cost, null)
  assert.equal(ttl.reason, 'cache_write_ttl_unconfirmed')
  assert.ok(ttl.verifiedAt === '2026-12-26')
  const upTtl = ttl.unitPrices!
  assert.ok(upTtl)
  assert.equal(upTtl.input, 3)
  assert.equal(upTtl.cacheWrite, null)
  assert.equal(upTtl.cacheWrite5m, 3.75)
  assert.equal(upTtl.cacheWrite1h, 6)

  // Uncovered = 1.01M unknown suffix + 0.5M gpt-5-nano + 1.1M TTL-unconfirmed = 2.61M tokens, 3 turns.
  assert.equal(pricing.uncoveredTokens, 2_610_000)
  assert.equal(pricing.uncoveredTurns, 3)
  assert.ok(pricing.note.includes('已定价'))
})

test('pricing judges each event before aggregation, preserves priced subtotal for partial same-model coverage, and is order independent', () => {
  const complete = turn('t-opus45-complete', 1100, 'claude-opus-4-5', {
    input: 1_000_000,
    output: 100_000,
    cacheRead: 200_000
  })
  const ttlUnknown = turn('t-opus45-ttl', 1200, 'claude-opus-4-5', {
    input: 1_000_000,
    cacheWrite: 100_000
  })
  const build = (turns: SnapshotTurnItem[]) =>
    buildSelectionData({
      scope: scope(),
      asOf: 3000,
      asOfIso: new Date(3000 * 1000).toISOString(),
      turns,
      filters: { granularity: 'events' },
      markersAccess: 'unverified'
    })

  const forward = build([complete, ttlUnknown])
  const reversed = build([ttlUnknown, complete])
  // The complete event is $7.6; the same-model TTL-unknown event must not cancel it.
  assert.equal(forward.pricing.pricedSubtotal, 7.6)
  assert.equal(forward.pricing.pricedTurns, 1)
  assert.equal(forward.pricing.uncoveredTokens, 1_100_000)
  assert.equal(forward.pricing.uncoveredTurns, 1)
  assert.deepEqual(forward.pricing.pricedModels, [])
  assert.deepEqual(forward.pricing.partialModels, ['claude-opus-4-5'])
  assert.deepEqual(forward.pricing.unpricedModels, [])
  assert.equal(forward.pricing.models.length, 1)
  const model = forward.pricing.models[0]
  assert.equal(model.model, 'claude-opus-4-5')
  assert.equal(model.tokens.total, 2_400_000)
  assert.equal(model.priced, false)
  assert.equal(model.partiallyPriced, true)
  assert.equal(model.cost, 7.6)
  assert.equal(model.pricedTurns, 1)
  assert.equal(model.uncoveredTurns, 1)
  assert.equal(model.uncoveredTokens, 1_100_000)
  assert.equal(model.reason, 'cache_write_ttl_unconfirmed')
  assert.deepEqual(model.uncoveredReasons, ['cache_write_ttl_unconfirmed'])
  // Selected total usage is unchanged by pricing eligibility and equals the sum of model tokens once.
  assert.equal(forward.usage.total, 2_400_000)
  assert.equal(forward.usage.input, 2_000_000)
  assert.equal(forward.usage.output, 100_000)
  assert.equal(forward.usage.cacheRead, 200_000)
  assert.equal(forward.usage.cacheWrite, 100_000)
  assert.equal(forward.usage.turns, 2)
  assert.equal(
    forward.pricing.models.reduce((sum, m) => sum + m.tokens.total, 0),
    forward.usage.total
  )
  // Same-model record order must not change totals, subtotal, coverage or model entries.
  assert.deepEqual(reversed.usage, forward.usage)
  assert.deepEqual(reversed.pricing, forward.pricing)
})

test('all-unpriced selection reports missing coverage instead of a free zero subtotal', () => {
  const turns: SnapshotTurnItem[] = [
    turn('t-opus45-ttl', 1100, 'claude-opus-4-5', { input: 1_000_000, cacheWrite: 100_000 }),
    turn('t-unknown', 1200, 'claude-opus-4-5-unknown', { input: 500_000 })
  ]
  const data = buildSelectionData({
    scope: scope(),
    asOf: 3000,
    asOfIso: new Date(3000 * 1000).toISOString(),
    turns,
    filters: { granularity: 'events' },
    markersAccess: 'unverified'
  })
  const pricing = data.pricing
  assert.equal(data.usage.total, 1_600_000)
  assert.equal(pricing.pricedSubtotal, 0)
  assert.equal(pricing.pricedTurns, 0)
  assert.equal(pricing.uncoveredTokens, 1_600_000)
  assert.equal(pricing.uncoveredTurns, 2)
  assert.deepEqual(pricing.pricedModels, [])
  assert.deepEqual(pricing.partialModels, [])
  assert.deepEqual(pricing.unpricedModels, ['claude-opus-4-5', 'claude-opus-4-5-unknown'])
  const ttl = pricing.models.find((m) => m.model === 'claude-opus-4-5')!
  assert.equal(ttl.priced, false)
  assert.equal(ttl.partiallyPriced, false)
  assert.equal(ttl.cost, null)
  assert.equal(ttl.pricedTurns, 0)
  assert.equal(ttl.uncoveredTurns, 1)
  assert.equal(ttl.reason, 'cache_write_ttl_unconfirmed')
  assert.ok(pricing.note.includes('未覆盖') || pricing.note.includes('不计入'))
})
