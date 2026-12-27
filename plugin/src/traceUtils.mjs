// Shared trace/evidence helpers: stable hashed IDs, dispatch windows and delegate tool detection.

import { createHash } from 'node:crypto'

const TRACE_TERMINAL_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'circuit_broken',
  'abandoned',
  'stopped'
])

export function hashId(input) {
  return createHash('sha256').update(input).digest('hex').slice(0, 24)
}

/** Dispatch window shared by trace projection and waterfall rows; terminal missing end stays open-ended null. */
export function traceDispatchWindow(d, nowSec) {
  if (typeof d?.startTs !== 'number' || !Number.isFinite(d.startTs)) return { start: null, end: null }
  if (typeof d.endTs === 'number' && Number.isFinite(d.endTs)) return { start: d.startTs, end: d.endTs }
  const status = String(d.status ?? '').trim().toLowerCase()
  if (status && TRACE_TERMINAL_STATUSES.has(status)) return { start: d.startTs, end: null }
  return { start: d.startTs, end: Math.max(d.startTs, nowSec) }
}

export function isDelegateToolName(name) {
  if (!name) return false
  const n = String(name)
  return (/^(task|agent|subagent|delegate|spawn|spawn_agent|dispatch_agent|delegate_task)$/i.test(n) || /^delegate[_-]/i.test(n))
}
