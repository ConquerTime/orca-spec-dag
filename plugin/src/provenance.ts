import type { TokenProvenance } from './protocol.ts'

/** Shared Chinese label for the five token-attribution provenance levels. */
export function provenanceDetail(provenance: TokenProvenance | string): string {
  switch (provenance) {
    case 'exact_exclusive':
      return '独占会话直连本地日志（精确归因）'
    case 'exact_window_split':
      return '共享会话按时间窗去重切分（精确归因）'
    case 'interval_approx':
      return '协调者主聊天区间估算（不混入 Worker 账单）'
    case 'unknown_missing':
      return '未找到本地日志或会话记录（数据缺口）'
    default:
      return '尚未派发或人工验收'
  }
}
