import type { SnapshotSelectionUnitPrices } from './protocol.ts'

export const MODEL_PRICING_CATALOG_VERSION: string
export const MODEL_PRICING_SOURCE: string
export const MODEL_PRICING_SOURCE_URL: string
export const MODEL_PRICING_EFFECTIVE_FROM: string

export type ModelPriceLookup =
  | {
      priced: true
      currency: 'USD'
      unit: 'per_1M_tokens'
      unitPrices: SnapshotSelectionUnitPrices
      source: string
      sourceUrl: string
      effectiveFrom: string
      catalogVersion: string
      reason: null
    }
  | {
      priced: false
      currency: null
      unit: 'per_1M_tokens'
      unitPrices: null
      source: null
      sourceUrl: null
      effectiveFrom: null
      catalogVersion: string
      reason: 'price_missing'
    }

export function lookupModelPrice(model: string | null | undefined): ModelPriceLookup
export function listModelPriceEntries(): Array<{
  match: string
  provider: string
  currency: 'USD'
  unit: 'per_1M_tokens'
  unitPrices: SnapshotSelectionUnitPrices
  source: string
  sourceUrl: string
  effectiveFrom: string
}>
