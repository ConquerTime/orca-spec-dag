export function hashId(input: string): string
export function traceDispatchWindow(
  d: { startTs?: number | null; endTs?: number | null; status?: string | null },
  nowSec: number
): { start: number | null; end: number | null }
export function isDelegateToolName(name: string | null | undefined): boolean
