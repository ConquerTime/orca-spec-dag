// Built-in reference price catalog for model cost estimates.
// Prices are USD per 1M tokens from the provider public list price pages; a model
// without a matching entry is reported as missing and never silently treated as free.

export const MODEL_PRICING_CATALOG_VERSION = '2026-12.v1'
export const MODEL_PRICING_SOURCE = '内置参考价格目录（模型提供方公开列表价）'
export const MODEL_PRICING_SOURCE_URL = 'https://docs.anthropic.com/en/docs/about-claude/pricing'
export const MODEL_PRICING_EFFECTIVE_FROM = '2026-01-01'

const ENTRIES = [
  {
    match: 'claude-opus-4-1',
    provider: 'anthropic',
    input: 15,
    output: 75,
    cacheRead: 1.5,
    cacheWrite: 18.75,
    source: 'Anthropic API 公开价格',
    sourceUrl: 'https://docs.anthropic.com/en/docs/about-claude/pricing',
    effectiveFrom: '2026-01-01'
  },
  {
    match: 'claude-opus-4',
    provider: 'anthropic',
    input: 15,
    output: 75,
    cacheRead: 1.5,
    cacheWrite: 18.75,
    source: 'Anthropic API 公开价格',
    sourceUrl: 'https://docs.anthropic.com/en/docs/about-claude/pricing',
    effectiveFrom: '2026-01-01'
  },
  {
    match: 'claude-sonnet-4-5',
    provider: 'anthropic',
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    source: 'Anthropic API 公开价格',
    sourceUrl: 'https://docs.anthropic.com/en/docs/about-claude/pricing',
    effectiveFrom: '2026-01-01'
  },
  {
    match: 'claude-sonnet-4',
    provider: 'anthropic',
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    source: 'Anthropic API 公开价格',
    sourceUrl: 'https://docs.anthropic.com/en/docs/about-claude/pricing',
    effectiveFrom: '2026-01-01'
  },
  {
    match: 'claude-haiku-4-5',
    provider: 'anthropic',
    input: 1,
    output: 5,
    cacheRead: 0.1,
    cacheWrite: 1.25,
    source: 'Anthropic API 公开价格',
    sourceUrl: 'https://docs.anthropic.com/en/docs/about-claude/pricing',
    effectiveFrom: '2026-01-01'
  },
  {
    match: 'claude-3-7-sonnet',
    provider: 'anthropic',
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    source: 'Anthropic API 公开价格',
    sourceUrl: 'https://docs.anthropic.com/en/docs/about-claude/pricing',
    effectiveFrom: '2026-01-01'
  },
  {
    match: 'claude-3-5-sonnet',
    provider: 'anthropic',
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    source: 'Anthropic API 公开价格',
    sourceUrl: 'https://docs.anthropic.com/en/docs/about-claude/pricing',
    effectiveFrom: '2026-01-01'
  },
  {
    match: 'gpt-5-mini',
    provider: 'openai',
    input: 0.25,
    output: 2,
    cacheRead: 0.025,
    cacheWrite: null,
    source: 'OpenAI API 公开价格',
    sourceUrl: 'https://openai.com/api/pricing/',
    effectiveFrom: '2026-01-01'
  },
  {
    match: 'gpt-5',
    provider: 'openai',
    input: 1.25,
    output: 10,
    cacheRead: 0.125,
    cacheWrite: null,
    source: 'OpenAI API 公开价格',
    sourceUrl: 'https://openai.com/api/pricing/',
    effectiveFrom: '2026-01-01'
  },
  {
    match: 'o4-mini',
    provider: 'openai',
    input: 1.1,
    output: 4.4,
    cacheRead: 0.275,
    cacheWrite: null,
    source: 'OpenAI API 公开价格',
    sourceUrl: 'https://openai.com/api/pricing/',
    effectiveFrom: '2026-01-01'
  },
  {
    match: 'o3',
    provider: 'openai',
    input: 2,
    output: 8,
    cacheRead: 0.5,
    cacheWrite: null,
    source: 'OpenAI API 公开价格',
    sourceUrl: 'https://openai.com/api/pricing/',
    effectiveFrom: '2026-01-01'
  },
  {
    match: 'gemini-2.5-pro',
    provider: 'google',
    input: 1.25,
    output: 10,
    cacheRead: 0.3125,
    cacheWrite: null,
    source: 'Google AI 公开价格',
    sourceUrl: 'https://ai.google.dev/pricing',
    effectiveFrom: '2026-01-01'
  },
  {
    match: 'gemini-2.5-flash',
    provider: 'google',
    input: 0.3,
    output: 2.5,
    cacheRead: 0.075,
    cacheWrite: null,
    source: 'Google AI 公开价格',
    sourceUrl: 'https://ai.google.dev/pricing',
    effectiveFrom: '2026-01-01'
  }
]

function normalizeModel(model) {
  return typeof model === 'string' ? model.trim().toLowerCase() : ''
}

function matchEntry(model) {
  const id = normalizeModel(model)
  if (!id) return null
  let best = null
  for (const entry of ENTRIES) {
    if (id === entry.match || id.startsWith(`${entry.match}-`) || id.startsWith(`${entry.match}:`)) {
      if (!best || entry.match.length > best.match.length) best = entry
    }
  }
  return best
}

export function lookupModelPrice(model) {
  const entry = matchEntry(model)
  if (!entry) {
    return {
      priced: false,
      currency: null,
      unit: 'per_1M_tokens',
      unitPrices: null,
      source: null,
      sourceUrl: null,
      effectiveFrom: null,
      catalogVersion: MODEL_PRICING_CATALOG_VERSION,
      reason: 'price_missing'
    }
  }
  return {
    priced: true,
    currency: 'USD',
    unit: 'per_1M_tokens',
    unitPrices: {
      input: entry.input,
      output: entry.output,
      cacheRead: entry.cacheRead,
      cacheWrite: entry.cacheWrite
    },
    source: entry.source,
    sourceUrl: entry.sourceUrl,
    effectiveFrom: entry.effectiveFrom,
    catalogVersion: MODEL_PRICING_CATALOG_VERSION,
    reason: null
  }
}

export function listModelPriceEntries() {
  return ENTRIES.map((entry) => ({
    match: entry.match,
    provider: entry.provider,
    currency: 'USD',
    unit: 'per_1M_tokens',
    unitPrices: {
      input: entry.input,
      output: entry.output,
      cacheRead: entry.cacheRead,
      cacheWrite: entry.cacheWrite
    },
    source: entry.source,
    sourceUrl: entry.sourceUrl,
    effectiveFrom: entry.effectiveFrom
  }))
}
