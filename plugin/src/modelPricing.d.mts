import type { SnapshotSelectionUnitPrices } from './protocol.ts'

export const MODEL_PRICING_CATALOG_VERSION: string
export const MODEL_PRICING_SOURCE: string
export const MODEL_PRICING_SOURCE_URL: string
export const MODEL_PRICING_VERIFIED_AT: string
export const MODEL_PRICING_EFFECTIVE_FROM: null
export const MODEL_PRICING_BASIS: string

export type ModelPriceLookup =
  | {
      priced: true
      provider: string
      currency: 'USD'
      unit: 'per_1M_tokens'
      unitPrices: SnapshotSelectionUnitPrices
      source: string
      sourceUrl: string
      basis: string
      effectiveFrom: null
      verifiedAt: string
      referenceEstimate: true
      catalogVersion: string
      cacheWriteTtlRequired: boolean
      reason: null
    }
  | {
      priced: false
      provider: null
      currency: null
      unit: 'per_1M_tokens'
      unitPrices: null
      source: null
      sourceUrl: null
      basis: null
      effectiveFrom: null
      verifiedAt: null
      referenceEstimate: false
      catalogVersion: string
      cacheWriteTtlRequired: false
      reason: 'price_missing'
    }

export function lookupModelPrice(model: string | null | undefined): ModelPriceLookup
export function listModelPriceEntries(): Array<{
  models: string[]
  provider: string
  currency: 'USD'
  unit: 'per_1M_tokens'
  unitPrices: SnapshotSelectionUnitPrices
  source: string
  sourceUrl: string
  basis: string
  effectiveFrom: null
  verifiedAt: string
  referenceEstimate: true
}>
