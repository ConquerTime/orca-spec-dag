import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import type { DashboardPayload, SpecSwimlane, SubTaskNode } from '../src/protocol.ts'
import {
  resolveAlertJumpTarget,
  resolveEntryTarget,
  resolveSelectionAnalysisScope,
  resolveTargetSelection
} from '../src/navigation.ts'

function makeNode(specKey: string, id: string, title: string, taskIds?: string[]): SubTaskNode {
  return {
    id,
    specKey,
    issueNumber: id.startsWith('gh-') ? Number(id.slice(3)) : null,
    title,
    status: 'in_progress',
    githubState: 'OPEN',
    localState: 'dispatched',
    url: null,
    deps: [],
    crossDepsIn: [],
    crossDepsOut: [],
    prs: [],
    workspaceId: null,
    workspaceName: null,
    terminalId: null,
    branch: null,
    agentState: null,
    tokens: {
      currentRun: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, nonCache: 0, turns: 0, cacheHitRate: 0, primaryModel: null },
      historicalTotal: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, nonCache: 0, turns: 0, cacheHitRate: 0, primaryModel: null },
      provenance: 'unknown_missing',
      dispatchCountCurrent: 0,
      dispatchCountTotal: 0,
      reworkTokensTotal: 0,
      reworkStepsTotal: 0
    },
    currentStepCount: 0,
    historyStepCount: 0,
    flags: { prConflict: false, headDiff: false, highRework: false, waitingHuman: false, cycleWarning: false },
    reworkCount: 0,
    maxTurns: 0,
    ...(taskIds ? { taskIds } : {})
  }
}

function makeSpec(specKey: string, shortLabel: string, nodes: SubTaskNode[]): SpecSwimlane {
  return {
    specKey,
    title: `${shortLabel} 交付`,
    shortLabel,
    color: '#5B8DEF',
    repo: 'acme/alpha',
    parentIssueNumber: Number(specKey.split('#')[1] || 100),
    parentIssueUrl: null,
    parentIssueState: 'OPEN',
    itemNumber: null,
    itemStatus: null,
    itemWaitText: null,
    itemQuestion: null,
    ownerName: null,
    chatId: null,
    currentRunId: null,
    currentRunObjective: null,
    historicalRunIds: [],
    counts: { total: nodes.length, completed: 0, inProgress: nodes.length, ready: 0, failed: 0, blocked: 0, pending: 0, openPrs: 0, conflictingPrs: 0, progressPct: 0 },
    tokens: {
      currentRun: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, nonCache: 0, turns: 0, cacheHitRate: 0, primaryModel: null },
      historicalTotal: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, nonCache: 0, turns: 0, cacheHitRate: 0, primaryModel: null },
      provenance: 'unknown_missing',
      dispatchCountCurrent: 0,
      dispatchCountTotal: 0,
      reworkTokensTotal: 0,
      reworkStepsTotal: 0
    },
    coordinatorApprox: null,
    nodes,
    intraEdges: [],
    foldMeta: { autoFold: false, completedBaselineIds: [], pendingQueueIds: [] },
    hasCycle: false
  }
}

function makeDashboard(): DashboardPayload {
  const specA = makeSpec('acme/alpha#100', 'Alpha', [
    makeNode('acme/alpha#100', 'gh-101', 'Build API', ['task_1']),
    makeNode('acme/alpha#100', 'gh-102', 'Review API', ['task_2'])
  ])
  const specB = makeSpec('acme/alpha#200', 'Beta', [makeNode('acme/alpha#200', 'gh-201', 'Beta task', ['task_b'])])
  return {
    mode: 'spec',
    entityKind: 'bot',
    botName: 'alpha-bot',
    repo: 'acme/alpha',
    selectedRunId: null,
    availableRuns: [],
    summary: {
      totalTasks: 3,
      completed: 0,
      inProgress: 3,
      ready: 0,
      failed: 0,
      blocked: 0,
      pending: 0,
      progressPct: 0,
      currentRunTokens: 0,
      historicalTotalTokens: 0,
      nonCacheTokens: 0,
      workerTurns: 0,
      reworkTokens: 0,
      reworkSteps: 0,
      totalSteps: 0,
      reworkTokensPct: 0,
      reworkStepsPct: 0,
      coordinatorApproxTokens: 0,
      coordinatorApproxTurns: 0,
      conflictingPrs: 0,
      headDiffPrs: 0,
      waitingHumanCount: 0,
      specCount: 2,
      coordinationCount: 0
    },
    specs: [specA, specB],
    crossSpecEdges: [],
    coordinationItems: [],
    alerts: [],
    freshness: {
      localAt: '2026-12-26T00:00:00Z',
      localAvailable: true,
      localNote: 'ok',
      tokensAt: null,
      tokenCoveragePct: 0,
      tokenCacheHits: 0,
      tokenTotalSessions: 0,
      githubStatus: 'live',
      githubSyncedAt: null,
      githubNote: 'ok',
      watching: false,
      rev: 1
    },
    emptyMessage: null
  }
}

test('legacy requirement-only entry still opens the requirement and issue entry opens its task', () => {
  const dash = makeDashboard()
  const specOnly = resolveTargetSelection(dash, { specKey: 'acme/alpha#200' })
  assert.equal(specOnly.valid, true)
  assert.equal(specOnly.selectedKind, 'spec')
  assert.equal(specOnly.selectedSpecKey, 'acme/alpha#200')
  assert.equal(specOnly.selectedNodeId, null)
  assert.equal(specOnly.notice, null)

  const legacyIssue = resolveTargetSelection(dash, { specKey: 'acme/alpha#100', issueNumber: 102 })
  assert.equal(legacyIssue.valid, true)
  assert.equal(legacyIssue.selectedKind, 'node')
  assert.equal(legacyIssue.selectedNodeId, 'gh-102')
})

test('explicit task/node target selects the concrete task and taskId resolves to its node', () => {
  const dash = makeDashboard()
  const byNode = resolveTargetSelection(dash, { specKey: 'acme/alpha#100', nodeId: 'gh-101' })
  assert.equal(byNode.selectedKind, 'node')
  assert.equal(byNode.selectedNodeId, 'gh-101')

  const byTask = resolveTargetSelection(dash, { specKey: 'acme/alpha#100', taskId: 'task_1' })
  assert.equal(byTask.valid, true)
  assert.equal(byTask.selectedKind, 'node')
  assert.equal(byTask.selectedNodeId, 'gh-101')
})

test('explicit jump overrides the last preferred target, and an invalid explicit target never falls back to another task', () => {
  const dash = makeDashboard()
  const prefs = { selectedKind: 'node' as const, selectedSpecKey: 'acme/alpha#200', selectedNodeId: 'gh-201' }

  const explicit = resolveEntryTarget({
    dashboard: dash,
    pendingFocus: { specKey: 'acme/alpha#100', nodeId: 'gh-102' },
    prefs
  })
  assert.equal(explicit.source, 'pending')
  assert.equal(explicit.selection.selectedSpecKey, 'acme/alpha#100')
  assert.equal(explicit.selection.selectedNodeId, 'gh-102')

  const missingSpec = resolveEntryTarget({
    dashboard: dash,
    pendingFocus: { specKey: 'acme/alpha#999', nodeId: 'gh-999' },
    prefs
  })
  assert.equal(missingSpec.source, 'pending')
  assert.equal(missingSpec.selection.valid, false)
  assert.equal(missingSpec.selection.selectedSpecKey, 'acme/alpha#999')
  assert.equal(missingSpec.selection.selectedNodeId, null)
  assert.ok(missingSpec.selection.notice && missingSpec.selection.notice.includes('失效'))
  // Never substitute the preferred spec or the first spec.
  assert.notEqual(missingSpec.selection.selectedSpecKey, 'acme/alpha#200')
  assert.notEqual(missingSpec.selection.selectedSpecKey, 'acme/alpha#100')
})

test('missing node stops at the same requirement parent with a reason instead of selecting another task', () => {
  const dash = makeDashboard()
  const missingNode = resolveEntryTarget({
    dashboard: dash,
    pendingFocus: { specKey: 'acme/alpha#100', nodeId: 'gh-missing' },
    prefs: { selectedKind: 'spec', selectedSpecKey: 'acme/alpha#200', selectedNodeId: null }
  })
  assert.equal(missingNode.source, 'pending')
  assert.equal(missingNode.selection.valid, true)
  assert.equal(missingNode.selection.selectedKind, 'spec')
  assert.equal(missingNode.selection.selectedSpecKey, 'acme/alpha#100')
  assert.equal(missingNode.selection.selectedNodeId, null)
  assert.equal(missingNode.selection.degraded, 'node')
  assert.ok(missingNode.selection.notice && missingNode.selection.notice.includes('目标子任务已失效'))
})

test('valid preferred target is restored when there is no explicit jump; invalid preference reports reason without another task', () => {
  const dash = makeDashboard()
  const restored = resolveEntryTarget({
    dashboard: dash,
    pendingFocus: null,
    prefs: { selectedKind: 'node', selectedSpecKey: 'acme/alpha#100', selectedNodeId: 'gh-102' }
  })
  assert.equal(restored.source, 'prefs')
  assert.equal(restored.selection.valid, true)
  assert.equal(restored.selection.selectedNodeId, 'gh-102')

  const invalidPrefs = resolveEntryTarget({
    dashboard: dash,
    pendingFocus: null,
    prefs: { selectedKind: 'spec', selectedSpecKey: 'acme/alpha#404', selectedNodeId: null }
  })
  assert.equal(invalidPrefs.source, 'prefs')
  assert.equal(invalidPrefs.selection.valid, false)
  assert.equal(invalidPrefs.selection.selectedSpecKey, 'acme/alpha#404')
  assert.equal(invalidPrefs.selection.notice?.includes('失效'), true)
})

test('analysis scope refuses an invalid target instead of substituting another requirement or node', () => {
  const dash = makeDashboard()
  const ok = resolveSelectionAnalysisScope(dash, { selectedKind: 'node', selectedSpecKey: 'acme/alpha#100', selectedNodeId: 'gh-101' })
  assert.deepEqual(ok, { kind: 'requirement', specKey: 'acme/alpha#100' })

  const missingSpec = resolveSelectionAnalysisScope(dash, { selectedKind: 'spec', selectedSpecKey: 'acme/alpha#404', selectedNodeId: null })
  assert.equal(missingSpec, null)

  const missingNode = resolveSelectionAnalysisScope(dash, { selectedKind: 'node', selectedSpecKey: 'acme/alpha#100', selectedNodeId: 'gh-404' })
  assert.equal(missingNode, null)
})

test('narrow alert jump resolves the concrete task node when the alert only names taskId', () => {
  const dash = makeDashboard()
  const alert = {
    id: 'p0:fail:run_cur:task_1',
    severity: 'P0' as const,
    kind: 'task_failed' as const,
    anchor: '#100',
    summary: 'Build API 失败',
    tooltip: '执行失败',
    specKey: 'acme/alpha#100',
    runId: 'run_cur',
    taskId: 'task_1'
  }
  const target = resolveAlertJumpTarget(alert, dash)
  assert.ok(target)
  assert.equal(target!.specKey, 'acme/alpha#100')
  assert.equal(target!.nodeId, 'gh-101')
  assert.equal(target!.taskId, 'task_1')
  assert.equal(target!.runId, 'run_cur')
  assert.equal(target!.mode, 'spec')

  const direct = resolveAlertJumpTarget({ ...alert, nodeId: 'gh-102', taskId: undefined }, dash)
  assert.equal(direct?.nodeId, 'gh-102')

  const external = resolveAlertJumpTarget(
    { id: 'p1:agent:1', severity: 'P1', kind: 'agent_waiting', anchor: 'Agent', summary: '等待', tooltip: '等待', terminalId: 't1' },
    dash
  )
  assert.equal(external, null)
})
