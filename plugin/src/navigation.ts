// Pure target/selection resolution shared by the panel store, narrow view and
// tests. No DOM or host access: explicit jumps win over saved preferences, and
// a missing target degrades only to its nearest known parent with a reason.

import type {
  AlertItem,
  DashboardPayload,
  PendingFocus,
  SnapshotScopeRequest,
  SpecSwimlane,
  SubTaskNode
} from './protocol.ts'

export type RequestedTarget = {
  specKey?: string | null
  nodeId?: string | null
  issueNumber?: number | null
  taskId?: string | null
  runId?: string | null
  dispatchId?: string | null
}

export type ResolvedSelection = {
  selectedKind: 'spec' | 'node' | null
  selectedSpecKey: string | null
  selectedNodeId: string | null
  /** True when the requested target or its identifiable parent is selectable. */
  valid: boolean
  /** Requested leaf is missing; selection stopped at this parent. */
  degraded: 'node' | 'spec' | null
  notice: string | null
}

export type StoredSelection = {
  selectedKind?: 'spec' | 'node' | 'step' | null
  selectedSpecKey?: string | null
  selectedNodeId?: string | null
  selectedStepId?: string | null
}

export type EntryTargetResolution = {
  selection: ResolvedSelection
  explicit: boolean
  source: 'pending' | 'prefs' | 'none'
}

const EMPTY_SELECTION: ResolvedSelection = {
  selectedKind: null,
  selectedSpecKey: null,
  selectedNodeId: null,
  valid: true,
  degraded: null,
  notice: null
}

function findNodeByTask(sp: SpecSwimlane, taskId: string): SubTaskNode | null {
  return (
    sp.nodes.find((n) => n.id === taskId) ||
    sp.nodes.find((n) => Array.isArray(n.taskIds) && n.taskIds.includes(taskId)) ||
    null
  )
}

function nodeLabel(sp: SpecSwimlane): string {
  return sp.shortLabel || sp.title || sp.specKey
}

export function hasExplicitTarget(focus: PendingFocus | null | undefined): boolean {
  if (!focus) return false
  return Boolean(
    focus.specKey ||
      focus.nodeId ||
      typeof focus.issueNumber === 'number' ||
      focus.taskId ||
      focus.runId ||
      focus.dispatchId
  )
}

export function resolveTargetSelection(
  dash: DashboardPayload | null,
  requested: RequestedTarget | null | undefined
): ResolvedSelection {
  if (!requested || !hasExplicitTarget(requested as PendingFocus)) return { ...EMPTY_SELECTION }
  if (!dash) {
    return {
      selectedKind: null,
      selectedSpecKey: requested.specKey ?? null,
      selectedNodeId: requested.nodeId ?? null,
      valid: false,
      degraded: null,
      notice: '目标数据尚未加载，无法确认目标'
    }
  }

  let specKey = requested.specKey ?? null
  let nodeId = requested.nodeId ?? null
  if (!nodeId && typeof requested.issueNumber === 'number') nodeId = `gh-${requested.issueNumber}`

  if (!specKey && requested.runId) {
    const runSpec = dash.specs.find(
      (sp) => sp.specKey === `run:${requested.runId}` || sp.currentRunId === requested.runId || sp.historicalRunIds.includes(requested.runId!)
    )
    if (runSpec) specKey = runSpec.specKey
    else {
      const missing = `run:${requested.runId}`
      return {
        selectedKind: null,
        selectedSpecKey: missing,
        selectedNodeId: null,
        valid: false,
        degraded: 'spec',
        notice: `目标 Run「${requested.runId}」已失效，已停留在当前项目，不会改用其他任务`
      }
    }
  }

  if (!specKey && (nodeId || requested.taskId)) {
    for (const sp of dash.specs) {
      const node = nodeId
        ? sp.nodes.find((n) => n.id === nodeId)
        : requested.taskId
          ? findNodeByTask(sp, requested.taskId)
          : null
      if (node) {
        specKey = sp.specKey
        nodeId = node.id
        break
      }
    }
    if (!specKey) {
      return {
        selectedKind: null,
        selectedSpecKey: null,
        selectedNodeId: null,
        valid: false,
        degraded: 'node',
        notice: '目标子任务已失效，已停留在当前项目，不会改用其他任务'
      }
    }
  }

  if (!specKey) return { ...EMPTY_SELECTION }

  const sp = dash.specs.find((s) => s.specKey === specKey)
  if (!sp) {
    return {
      selectedKind: null,
      // Keep the requested key so callers cannot auto-select another requirement.
      selectedSpecKey: specKey,
      selectedNodeId: null,
      valid: false,
      degraded: 'spec',
      notice: `目标需求「${specKey}」已失效，已停留在当前项目，不会改用其他需求`
    }
  }

  let node: SubTaskNode | null = null
  if (nodeId) node = sp.nodes.find((n) => n.id === nodeId) || null
  if (!node && requested.taskId) node = findNodeByTask(sp, requested.taskId)

  if (nodeId || requested.taskId) {
    if (!node) {
      return {
        selectedKind: 'spec',
        selectedSpecKey: sp.specKey,
        selectedNodeId: null,
        valid: true,
        degraded: 'node',
        notice: `目标子任务已失效，已停在需求「${nodeLabel(sp)}」，不会改用其他任务`
      }
    }
    return {
      selectedKind: 'node',
      selectedSpecKey: sp.specKey,
      selectedNodeId: node.id,
      valid: true,
      degraded: null,
      notice: null
    }
  }

  return {
    selectedKind: 'spec',
    selectedSpecKey: sp.specKey,
    selectedNodeId: null,
    valid: true,
    degraded: null,
    notice: null
  }
}

export function resolveEntryTarget(opts: {
  dashboard: DashboardPayload | null
  pendingFocus?: PendingFocus | null
  prefs?: StoredSelection | null
}): EntryTargetResolution {
  const { dashboard, pendingFocus, prefs } = opts
  if (hasExplicitTarget(pendingFocus)) {
    return {
      selection: resolveTargetSelection(dashboard, pendingFocus),
      explicit: true,
      source: 'pending'
    }
  }
  if (prefs && (prefs.selectedSpecKey || prefs.selectedNodeId)) {
    return {
      selection: resolveTargetSelection(dashboard, {
        specKey: prefs.selectedSpecKey ?? null,
        nodeId: prefs.selectedNodeId ?? null
      }),
      explicit: false,
      source: 'prefs'
    }
  }
  return { selection: { ...EMPTY_SELECTION }, explicit: false, source: 'none' }
}

export function resolveSelectionAnalysisScope(
  dash: DashboardPayload | null,
  selection: StoredSelection | null | undefined
): SnapshotScopeRequest | null {
  if (!dash || !selection) return null
  const specKey = selection.selectedSpecKey ?? null
  if (!specKey) return null
  const sp = dash.specs.find((s) => s.specKey === specKey)
  if (!sp) return null
  if (selection.selectedKind === 'node') {
    if (!selection.selectedNodeId) return null
    if (!sp.nodes.some((n) => n.id === selection.selectedNodeId)) return null
  }
  return { kind: 'requirement', specKey: sp.specKey }
}

export function resolveAlertJumpTarget(
  alert: AlertItem | null | undefined,
  dash: DashboardPayload | null
): PendingFocus | null {
  if (!alert || !alert.specKey) return null
  const sp = dash?.specs.find((s) => s.specKey === alert.specKey) ?? null
  let nodeId = alert.nodeId ?? null
  if (!nodeId && alert.taskId && sp) {
    const node = findNodeByTask(sp, alert.taskId)
    if (node) nodeId = node.id
  }
  const isRun = alert.specKey.startsWith('run:')
  const target: PendingFocus = {
    mode: isRun ? 'run' : 'spec',
    appMode: isRun ? 'run' : 'spec',
    specKey: alert.specKey,
    targetFrom: 'narrow-alert'
  }
  if (nodeId) target.nodeId = nodeId
  if (alert.taskId) target.taskId = alert.taskId
  if (alert.runId) target.runId = alert.runId
  if (alert.dispatchId) target.dispatchId = alert.dispatchId
  return target
}
