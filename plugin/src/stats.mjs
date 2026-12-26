// Shared deterministic numeric/statistical helpers used by Worker projections, comparisons and CLI.

export function round1(value) {
  return Math.round(value * 10) / 10
}

export function round3(value) {
  return Math.round(value * 1000) / 1000
}

/** Median: even counts average the two middle values, rounded to 1 decimal. */
export function median(values) {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  const raw = s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid]
  return round1(raw)
}

/** P90 = ascending item at 1-based rank ceil(0.9 × n). */
export function p90(values) {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil(0.9 * s.length) - 1))
  return s[idx]
}

const FAILED_STATUSES = {
  failed: true,
  error: true,
  cancelled: true,
  canceled: true,
  aborted: true,
  timed_out: true,
  timeout: true
}

export function isFailedStatus(status) {
  return Boolean(FAILED_STATUSES[(status || '').trim().toLowerCase()])
}

export function normalizeCompletionCondition(status) {
  const s = (status || '').trim().toLowerCase()
  if (!s) return 'unknown'
  if (s === 'completed' || s === 'complete' || s === 'done' || s === 'success' || s === 'succeeded') return 'completed'
  if (FAILED_STATUSES[s]) return 'failed'
  if (s === 'in_progress' || s === 'running' || s === 'dispatched' || s === 'working') return 'in_progress'
  return s
}
