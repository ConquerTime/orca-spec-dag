import type { CriticalPathAnalysis, CriticalPathNodeEntry } from '../../../plugin/src/protocol'
import { fmtDurLong } from './format'

export type NodePathRole = 'critical' | 'slack' | 'excluded' | null

const entryMaps = new WeakMap<CriticalPathAnalysis, Map<string, CriticalPathNodeEntry>>()

export function criticalEntries(cp: CriticalPathAnalysis | null | undefined): Map<string, CriticalPathNodeEntry> | null {
  if (!cp) return null
  let map = entryMaps.get(cp)
  if (!map) {
    map = new Map(cp.nodes.map((n) => [n.nodeId, n]))
    entryMaps.set(cp, map)
  }
  return map
}

export function criticalEntry(
  cp: CriticalPathAnalysis | null | undefined,
  nodeId: string
): CriticalPathNodeEntry | null {
  return criticalEntries(cp)?.get(nodeId) ?? null
}

export function criticalRole(cp: CriticalPathAnalysis | null | undefined, nodeId: string): NodePathRole {
  if (!cp) return null
  const entry = criticalEntry(cp, nodeId)
  if (entry) return entry.critical ? 'critical' : 'slack'
  if (cp.excludedNodeIds.includes(nodeId)) return 'excluded'
  return null
}

export function isCriticalEdge(
  cp: CriticalPathAnalysis | null | undefined,
  fromId: string,
  toId: string
): boolean {
  if (!cp) return false
  const from = criticalEntry(cp, fromId)
  const to = criticalEntry(cp, toId)
  if (!from || !to || !from.critical || !to.critical) return false
  return Math.abs(from.earliestFinishSec - to.earliestStartSec) <= 0.11
}

export function criticalNodeTip(cp: CriticalPathAnalysis | null | undefined, nodeId: string): string {
  if (!cp) return ''
  const role = criticalRole(cp, nodeId)
  if (role === 'critical') {
    const e = criticalEntry(cp, nodeId)
    return `\n关键路径：是 · 可延迟 0m · 归零影响 ${fmtDurLong(e?.impactSec)} · 自身历时 ${fmtDurLong(e?.durationSec)}`
  }
  if (role === 'slack') {
    const e = criticalEntry(cp, nodeId)
    return `\n关键路径：否 · 可延迟 ${fmtDurLong(e?.slackSec)} · 归零影响 ${fmtDurLong(e?.impactSec)} · 自身历时 ${fmtDurLong(e?.durationSec)}`
  }
  if (role === 'excluded') return '\n关键路径：未参与（见关键路径缺口说明）'
  return ''
}

export function criticalStatusLabel(cp: CriticalPathAnalysis): string {
  if (cp.status === 'complete') return '完整依赖图'
  if (cp.status === 'partial') return '部分覆盖 · 仅可解释链路'
  return '无法计算关键路径'
}
