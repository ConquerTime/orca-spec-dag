// Built-in reference price catalog for model cost estimates.
// Only explicitly listed model IDs / confirmed dated aliases match. Prices are USD per
// 1M tokens with per-source scope, basis and verification date; no prefix guessing and no
// invented uniform effective date. A model or price component that cannot be confirmed
// is reported as missing and never silently treated as free.

export const MODEL_PRICING_CATALOG_VERSION = '2026-12.v2'
export const MODEL_PRICING_SOURCE = '模型提供方公开列表价（Anthropic / OpenAI，参考估算）'
export const MODEL_PRICING_SOURCE_URL = 'https://platform.claude.com/docs/en/about-claude/pricing'
export const MODEL_PRICING_VERIFIED_AT = '2026-12-26'
export const MODEL_PRICING_EFFECTIVE_FROM = null
export const MODEL_PRICING_BASIS =
  '公开列表价参考估算（USD / 每百万 Token）；仅覆盖标准 API 文本 Token 基础输入、输出、缓存命中与已标明期限的缓存写，不含 Batch、长上下文、数据驻留、Fast mode、云平台转售或阶梯/分层条件价格。来源未标明生效日期时使用核验日期；日志未标明缓存写期限（5 分钟或 1 小时）时按缺价处理。'

const ANTHROPIC_SOURCE = {
  provider: 'anthropic',
  currency: 'USD',
  unit: 'per_1M_tokens',
  source: 'Anthropic 官方 Model pricing（标准 API 价格）',
  sourceUrl: 'https://platform.claude.com/docs/en/about-claude/pricing',
  effectiveFrom: null,
  verifiedAt: '2026-12-26',
  referenceEstimate: true,
  basis:
    'Anthropic 官方 Model pricing 表：标准 API 基础输入、输出、缓存命中与 5 分钟/1 小时缓存写单价（USD / 每百万 Token）；不含 Batch、长上下文、数据驻留、Fast mode 或云平台转售；缓存写期限未知时无法确认缓存写单价。'
}

const OPENAI_SOURCE = {
  provider: 'openai',
  currency: 'USD',
  unit: 'per_1M_tokens',
  source: 'OpenAI API 公开价格（参考估算）',
  sourceUrl: 'https://openai.com/api/pricing/',
  effectiveFrom: null,
  verifiedAt: '2026-12-26',
  referenceEstimate: true,
  basis:
    'OpenAI API 公开价格页标准文本 Token 价格（USD / 每百万 Token）参考估算；不含 Batch、Flex、Priority、长上下文或缓存写入期限等条件价格。'
}

const ENTRIES = [
  {
    ...ANTHROPIC_SOURCE,
    models: ['claude-opus-4-5', 'claude-opus-4-5-20251101'],
    input: 5,
    output: 25,
    cacheRead: 0.5,
    cacheWrite: null,
    cacheWrite5m: 6.25,
    cacheWrite1h: 10,
    cacheWriteTtlRequired: true
  },
  {
    ...ANTHROPIC_SOURCE,
    models: ['claude-opus-4-1', 'claude-opus-4-1-20250805'],
    input: 15,
    output: 75,
    cacheRead: 1.5,
    cacheWrite: null,
    cacheWrite5m: 18.75,
    cacheWrite1h: 30,
    cacheWriteTtlRequired: true
  },
  {
    ...ANTHROPIC_SOURCE,
    models: ['claude-opus-4', 'claude-opus-4-20250514'],
    input: 15,
    output: 75,
    cacheRead: 1.5,
    cacheWrite: null,
    cacheWrite5m: 18.75,
    cacheWrite1h: 30,
    cacheWriteTtlRequired: true
  },
  {
    ...ANTHROPIC_SOURCE,
    models: ['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929'],
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: null,
    cacheWrite5m: 3.75,
    cacheWrite1h: 6,
    cacheWriteTtlRequired: true
  },
  {
    ...ANTHROPIC_SOURCE,
    models: ['claude-sonnet-4', 'claude-sonnet-4-20250514'],
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: null,
    cacheWrite5m: 3.75,
    cacheWrite1h: 6,
    cacheWriteTtlRequired: true
  },
  {
    ...ANTHROPIC_SOURCE,
    models: ['claude-haiku-4-5', 'claude-haiku-4-5-20251001'],
    input: 1,
    output: 5,
    cacheRead: 0.1,
    cacheWrite: null,
    cacheWrite5m: 1.25,
    cacheWrite1h: 2,
    cacheWriteTtlRequired: true
  },
  {
    ...OPENAI_SOURCE,
    models: ['gpt-5'],
    input: 1.25,
    output: 10,
    cacheRead: 0.125,
    cacheWrite: null,
    cacheWrite5m: null,
    cacheWrite1h: null,
    cacheWriteTtlRequired: false
  },
  {
    ...OPENAI_SOURCE,
    models: ['gpt-5-mini'],
    input: 0.25,
    output: 2,
    cacheRead: 0.025,
    cacheWrite: null,
    cacheWrite5m: null,
    cacheWrite1h: null,
    cacheWriteTtlRequired: false
  }
]

function normalizeModel(model) {
  return typeof model === 'string' ? model.trim().toLowerCase() : ''
}

function matchEntry(model) {
  const id = normalizeModel(model)
  if (!id) return null
  return ENTRIES.find((entry) => entry.models.includes(id)) ?? null
}

function entryUnitPrices(entry) {
  return {
    input: entry.input,
    output: entry.output,
    cacheRead: entry.cacheRead,
    cacheWrite: entry.cacheWriteTtlRequired ? null : entry.cacheWrite,
    cacheWrite5m: entry.cacheWrite5m,
    cacheWrite1h: entry.cacheWrite1h
  }
}

export function lookupModelPrice(model) {
  const entry = matchEntry(model)
  if (!entry) {
    return {
      priced: false,
      provider: null,
      currency: null,
      unit: 'per_1M_tokens',
      unitPrices: null,
      source: null,
      sourceUrl: null,
      basis: null,
      effectiveFrom: null,
      verifiedAt: null,
      referenceEstimate: false,
      catalogVersion: MODEL_PRICING_CATALOG_VERSION,
      cacheWriteTtlRequired: false,
      reason: 'price_missing'
    }
  }
  return {
    priced: true,
    provider: entry.provider,
    currency: entry.currency,
    unit: entry.unit,
    unitPrices: entryUnitPrices(entry),
    source: entry.source,
    sourceUrl: entry.sourceUrl,
    basis: entry.basis,
    effectiveFrom: entry.effectiveFrom,
    verifiedAt: entry.verifiedAt,
    referenceEstimate: entry.referenceEstimate,
    catalogVersion: MODEL_PRICING_CATALOG_VERSION,
    cacheWriteTtlRequired: entry.cacheWriteTtlRequired,
    reason: null
  }
}

export function listModelPriceEntries() {
  return ENTRIES.map((entry) => ({
    models: entry.models.slice(),
    provider: entry.provider,
    currency: entry.currency,
    unit: entry.unit,
    unitPrices: entryUnitPrices(entry),
    source: entry.source,
    sourceUrl: entry.sourceUrl,
    basis: entry.basis,
    effectiveFrom: entry.effectiveFrom,
    verifiedAt: entry.verifiedAt,
    referenceEstimate: entry.referenceEstimate
  }))
}
