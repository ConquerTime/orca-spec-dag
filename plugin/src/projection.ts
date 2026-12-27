// Pure, deterministic fusion projection engine for orca-spec-dag.
// Handles Kahn topological layering with cycle breaking, field sovereignty,
// cross-Run deduplicated Token ledgers, large-Spec auto-folding, and manager alerts.

import type { DiscoveredSpec } from './discovery.ts'
import { computeCoordinatorLedger } from './coordinatorUsage.ts'
import type { GhPrNode, GhRepoGraph, GhSubIssueNode } from './githubSync.ts'
import type {
  HostSnapshot,
  LocalDispatchRecord,
  LocalRunsBundle,
  LocalTaskRecord
} from './localOrchestration.ts'
import {
  DEFAULT_REWORK_PATTERN,
  type AlertItem,
  type CoordinationItem,
  type CoordinatorApproxSummary,
  type CriticalPathAnalysis,
  type CrossSpecEdge,
  type CrossSpecLink,
  type DashboardPayload,
  type DashboardSummary,
  type DispatchClassification,
  type DispatchReasonCode,
  type DispatchSignalCode,
  type DispatchWorkload,
  type DualTokenLedger,
  type FoldMeta,
  type NodeStatus,
  type PluginSettings,
  type PrSummary,
  type ReworkReason,
  type RunOption,
  type SpecCounts,
  type SpecStepsPayload,
  type SpecSwimlane,
  type StepCategory,
  type StepEdgeKind,
  type StepNode,
  type SubTaskNode,
  type SyncFreshness,
  type SyncPatchEvent,
  type SyncPatchNodeUpdate,
  type TokenBucket,
  type TokenProvenance
} from './protocol.ts'
import {
  emptyTokenBucket,
  mergeTokenBuckets,
  type DispatchTokenMetric,
  type TokenCollectionResult
} from './tokenTailer.ts'
import { computeCriticalPath } from './criticalPath.ts'
import { computeRequirementDurations, computeTimeMetrics, toTimedDispatchInput } from './timeStats.ts'

const SPEC_COLORS = [
  '#3B82F6', // blue
  '#A855F7', // violet
  '#06B6D4', // cyan
  '#F59E0B', // amber
  '#10B981', // emerald
  '#EC4899', // pink
  '#6366F1'  // indigo
]

const SYNC_PATCH_SAFE_BYTES = 180 * 1024 // strict safety margin under 200 KiB budget & 256 KiB host cap

function timeMetricsForDispatches(
  dispatches: LocalDispatchRecord[],
  dispatchWorkloads: Map<string, DispatchWorkload>,
  nowSec: number = Date.now() / 1000
) {
  return computeTimeMetrics(
    dispatches.map((d) => {
      const workload = dispatchWorkloads.get(d.dispatchId) ?? 'unknown'
      return toTimedDispatchInput(d, workload === 'rework', workload)
    }),
    { nowSec }
  )
}

function criticalPathForNodes(
  nodes: SubTaskNode[],
  missingDepsByNode: Map<string, string[]>,
  externalDepsByNode: Map<string, string[]>,
  nowSec: number
): CriticalPathAnalysis {
  return computeCriticalPath({
    nodes: nodes.map((n) => {
      const t = n.time
      const total = t?.totalSec
      const durationSec = typeof total === 'number' && Number.isFinite(total) ? total : null
      return {
        id: n.id,
        label: n.issueNumber !== null ? `#${n.issueNumber}` : n.isSpecLevelSlot ? '未归子票' : n.id.slice(0, 6),
        title: n.title,
        deps: n.deps,
        missingDeps: missingDepsByNode.get(n.id) ?? [],
        externalDeps: externalDepsByNode.get(n.id) ?? [],
        durationSec,
        startSec: t?.firstStart ?? null,
        endSec: t?.lastEnd ?? null,
        ongoing: Boolean(t?.ongoing),
        anomalous: Boolean(t?.anomalous && durationSec !== null)
      }
    }),
    asOf: nowSec
  })
}

export type TopoResult = {
  layers: string[][]
  preds: Map<string, string[]>
  succs: Map<string, string[]>
  layer: Map<string, number>
  cycleEdges: Set<string>
  hasCycle: boolean
}

export function layoutTopoDag(nodeIds: string[], edges: Array<[string, string]>): TopoResult {
  const uniqueIds = [...new Set(nodeIds)]
  const idSet = new Set(uniqueIds)
  const preds = new Map<string, string[]>()
  const succs = new Map<string, string[]>()
  const inDeg = new Map<string, number>()

  for (const id of uniqueIds) {
    preds.set(id, [])
    succs.set(id, [])
    inDeg.set(id, 0)
  }

  for (const [u, v] of edges) {
    if (!idSet.has(u) || !idSet.has(v) || u === v) continue
    const su = succs.get(u)!
    if (!su.includes(v)) {
      su.push(v)
      preds.get(v)!.push(u)
      inDeg.set(v, (inDeg.get(v) ?? 0) + 1)
    }
  }

  const cycleEdges = new Set<string>()
  const placed = new Set<string>()
  const order: string[] = []
  const layer = new Map<string, number>()
  for (const id of uniqueIds) layer.set(id, 0)

  const queue: string[] = uniqueIds.filter((id) => (inDeg.get(id) ?? 0) === 0)

  while (order.length < uniqueIds.length) {
    if (queue.length === 0) {
      // Break cycle deterministically: pick unplaced node with minimum remaining in-degree
      let candidate: string | null = null
      let bestDeg = Number.POSITIVE_INFINITY
      for (const id of uniqueIds) {
        if (placed.has(id)) continue
        const deg = inDeg.get(id) ?? 0
        if (deg < bestDeg) {
          bestDeg = deg
          candidate = id
        }
      }
      if (!candidate) break
      // Mark incoming edges from still-unplaced nodes as cycle-breaking edges
      for (const p of preds.get(candidate) ?? []) {
        if (!placed.has(p)) {
          cycleEdges.add(`${p}->${candidate}`)
        }
      }
      queue.push(candidate)
    }

    const u = queue.shift()!
    if (placed.has(u)) continue
    placed.add(u)
    order.push(u)
    const uLayer = layer.get(u) ?? 0
    for (const v of succs.get(u) ?? []) {
      if (cycleEdges.has(`${u}->${v}`) || placed.has(v)) continue
      layer.set(v, Math.max(layer.get(v) ?? 0, uLayer + 1))
      const nd = Math.max(0, (inDeg.get(v) ?? 1) - 1)
      inDeg.set(v, nd)
      if (nd === 0) queue.push(v)
    }
  }

  const maxLayer = Math.max(0, ...[...layer.values()])
  const layers: string[][] = Array.from({ length: maxLayer + 1 }, () => [])
  for (const id of order) {
    layers[layer.get(id) ?? 0].push(id)
  }

  // Barycenter heuristic ordering to minimize edge crossings
  for (let l = 1; l < layers.length; l++) {
    const prevIdx = new Map<string, number>()
    layers[l - 1].forEach((id, i) => prevIdx.set(id, i))
    layers[l].sort((a, b) => {
      const avg = (nid: string) => {
        const ps = (preds.get(nid) ?? []).filter((p) => prevIdx.has(p))
        if (ps.length === 0) return 999
        return ps.reduce((s, p) => s + (prevIdx.get(p) ?? 0), 0) / ps.length
      }
      return avg(a) - avg(b)
    })
  }

  return {
    layers,
    preds,
    succs,
    layer,
    cycleEdges,
    hasCycle: cycleEdges.size > 0
  }
}

export function compileReworkRegex(pattern: string): RegExp {
  try {
    if (pattern && pattern.trim()) return new RegExp(pattern, 'i')
  } catch {
    // Fallback to built-in default on invalid user regex
  }
  return new RegExp(DEFAULT_REWORK_PATTERN, 'i')
}

export function extractRoleFromTitle(title: string): string | null {
  const m = /#?\d+@([a-zA-Z0-9_-]+)/.exec(title)
  return m ? m[1] : null
}

export type StepClassification = {
  category: StepCategory
  role: string | null
  workload: DispatchWorkload
  isRework: boolean
  reworkReason: ReworkReason
  basis: string
  dispatchClasses: DispatchClassification[]
}

export function classifyStep(opts: {
  title: string
  status: string
  dispatches: LocalDispatchRecord[]
  turns: number
  turnsByDispatch?: Map<string, number>
  reworkRegex: RegExp
  highTurnsThreshold: number
}): StepClassification {
  const role = extractRoleFromTitle(opts.title)
  const rLow = (role ?? '').toLowerCase()
  const tLow = opts.title.toLowerCase()

  let category: StepCategory = 'unclassified'
  let explicitFix = false

  if (rLow === 'dev' || rLow === 'work') {
    category = 'core_dev'
  } else if (rLow === 'review') {
    category = 'core_review'
  } else if (rLow === 'accept') {
    category = 'core_accept'
  } else if (rLow.startsWith('sync') || /同步|合入最新|\bsync\b/i.test(tLow)) {
    category = 'sync_wave'
  } else if (rLow.startsWith('isolated') || /隔离|\bisolated\b/i.test(tLow)) {
    category = 'isolated_wave'
  } else if (rLow.startsWith('fix') || rLow.startsWith('rework') || /返工|修复|重跑|must-fix/i.test(tLow)) {
    category = 'rework_fix'
    explicitFix = true
  } else if (rLow.startsWith('review') || /复审|r[2-9]\b|增量审查/i.test(tLow)) {
    category = 'rework_review'
  } else if (/双轴审查|独立.*审查|独审|\breview\b/i.test(tLow)) {
    category = 'core_review'
  } else if (/核对|盘点|追溯|杂项|核查/.test(tLow) && !/归集|实现|开发/.test(tLow)) {
    category = 'cross_check'
  } else if (rLow.startsWith('final') || rLow.startsWith('preview')) {
    category = 'core_review'
  }

  const roleLocksRule =
    rLow === 'dev' || rLow === 'work' || rLow === 'review' || rLow === 'accept'
  const wordlistHit = !roleLocksRule && opts.reworkRegex.test(opts.title)
  const isQuality =
    category === 'core_review' ||
    category === 'core_accept' ||
    category === 'rework_review' ||
    category === 'cross_check'
  const isSync = category === 'sync_wave' || category === 'isolated_wave'

  const dispatchClasses: DispatchClassification[] = opts.dispatches.map((d, idx) => {
    const signals: DispatchSignalCode[] = []
    if (d.retryOfDispatchId) signals.push('retry')
    if (d.followUpOfDispatchId) signals.push('follow_up')
    if (d.status === 'failed') signals.push('failed')
    if (d.status === 'cancelled') signals.push('cancelled')
    const turnsForDispatch = opts.turnsByDispatch?.get(d.dispatchId)
    const highTurns =
      typeof turnsForDispatch === 'number'
        ? turnsForDispatch > opts.highTurnsThreshold
        : idx === 0 && opts.turns > opts.highTurnsThreshold
    if (highTurns) signals.push('high_turns')
    if (wordlistHit) signals.push('wordlist')
    if (opts.dispatches.length > 1) signals.push('repeated_dispatch')

    const base = {
      dispatchId: d.dispatchId || null,
      signals
    }

    if (d.retryOfDispatchId) {
      const reasonCode: DispatchReasonCode = 'retry_of'
      return {
        ...base,
        workload: 'rework' as const,
        category: 'rework_fix' as const,
        isRework: true,
        reasonCode,
        reason: `确认失败重试关系（retry_of=${d.retryOfDispatchId}）`
      }
    }

    if (isSync) {
      return {
        ...base,
        workload: 'sync' as const,
        category,
        isRework: false,
        reasonCode: 'collaboration_sync' as const,
        reason: category === 'isolated_wave' ? '协作投入：隔离补验，单列不计返工' : '协作投入：主干同步，单列不计返工'
      }
    }

    if (explicitFix) {
      return {
        ...base,
        workload: 'rework' as const,
        category: 'rework_fix' as const,
        isRework: true,
        reasonCode: 'explicit_fix' as const,
        reason: idx === 0 ? '首次派发即为明确修复任务' : '明确修复任务的后续派发'
      }
    }

    if (isQuality) {
      return {
        ...base,
        workload: 'quality' as const,
        category,
        isRework: false,
        reasonCode: 'quality_review' as const,
        reason: category === 'rework_review' ? '复审/质量保障，单列不计返工' : '质量保障（审查/验收/核查），单列不计返工'
      }
    }

    if (category === 'core_dev') {
      if (idx > 0) {
        return {
          ...base,
          workload: 'normal' as const,
          category: 'core_dev' as const,
          isRework: false,
          reasonCode: d.followUpOfDispatchId ? ('follow_up' as const) : ('normal_repeat' as const),
          reason: d.followUpOfDispatchId
            ? '后续跟进派发（follow_up），无确认失败重试关系，仅提示不计返工'
            : '重复派发但无确认失败重试关系，仅提示不计返工'
        }
      }
      return {
        ...base,
        workload: 'normal' as const,
        category: 'core_dev' as const,
        isRework: false,
        reasonCode: 'first_dev' as const,
        reason: '首次开发/正常推进'
      }
    }

    return {
      ...base,
      workload: 'unknown' as const,
      category: 'unclassified' as const,
      isRework: false,
      reasonCode: 'unclassified' as const,
      reason:
        signals.length > 0
          ? '无法从标题或角色确认分类；仅保留事实/规则提示，待判定且不计入正常投入'
          : '无法从标题或角色确认分类，待判定且不计入正常投入'
    }
  })

  const hasRetry = dispatchClasses.some((c) => c.isRework && c.reasonCode === 'retry_of')
  const hasExplicitFix = dispatchClasses.some((c) => c.isRework && c.reasonCode === 'explicit_fix')
  const reworkReason: ReworkReason =
    hasRetry && hasExplicitFix ? 'both' : hasRetry ? 'structural' : hasExplicitFix ? 'rule' : 'none'
  const isRework = dispatchClasses.some((c) => c.isRework)

  let workload: DispatchWorkload = 'normal'
  if (isRework) workload = 'rework'
  else if (dispatchClasses.some((c) => c.workload === 'sync')) workload = 'sync'
  else if (dispatchClasses.some((c) => c.workload === 'quality')) workload = 'quality'
  else if (dispatchClasses.length > 0 && dispatchClasses.every((c) => c.workload === 'unknown')) workload = 'unknown'
  else if (dispatchClasses.length === 0 && category === 'unclassified') workload = 'unknown'

  const firstRework = dispatchClasses.find((c) => c.isRework)
  const primary = firstRework ?? dispatchClasses[0]
  let basis = primary?.reason ?? '尚无派发记录'
  if (!primary) {
    if (explicitFix) basis = '明确修复任务（尚无派发记录）'
    else if (isSync) basis = '协作同步任务（尚无派发记录）'
    else if (isQuality) basis = '质量保障任务（尚无派发记录）'
    else basis = '无法从标题或角色确认分类，尚无派发记录'
  }
  if (dispatchClasses.length === 0 && opts.status === 'failed') {
    basis += '；终态失败仅作事实提示，不单独判定返工'
  } else if (opts.turns > opts.highTurnsThreshold && !dispatchClasses.some((c) => c.signals.includes('high_turns'))) {
    basis += '；超高轮次仅作事实提示，不单独判定返工'
  }

  return {
    category,
    role,
    workload,
    isRework,
    reworkReason,
    basis,
    dispatchClasses
  }
}

export function matchTaskToSubIssues(
  task: LocalTaskRecord,
  dispatches: LocalDispatchRecord[],
  subIssueNums: Set<number>,
  prToSubIssues: Map<number, number[]>,
  parentIssueNumber: number | null
): number[] {
  if (subIssueNums.size === 0) return []
  const matched = new Set<number>()

  // 1. Explicit #N in task title or specHint (ignoring parent issue number)
  for (const m of task.title.matchAll(/#(\d{1,6})\b/g)) {
    const n = Number(m[1])
    if (n !== parentIssueNumber && subIssueNums.has(n)) matched.add(n)
  }
  if (matched.size > 0) return [...matched]

  // 2. Leading bare issue numbers in task title, e.g. "286+287 · ..." or "338 · ..."
  const lead = /^\s*(\d{1,6}(?:\s*[+/&,、]\s*\d{1,6})*)\s*[·:\-—]/.exec(task.title)
  if (lead) {
    for (const part of lead[1].split(/[+/&,、]/)) {
      const n = Number(part.trim())
      if (n !== parentIssueNumber && subIssueNums.has(n)) matched.add(n)
    }
  }
  if (matched.size > 0) return [...matched]

  // 3. Explicit #N inside specHint
  for (const m of task.specHint.slice(0, 400).matchAll(/#(\d{1,6})\b/g)) {
    const n = Number(m[1])
    if (n !== parentIssueNumber && subIssueNums.has(n)) matched.add(n)
  }
  if (matched.size > 0) return [...matched]

  // 4. Reverse lookup from PR numbers referenced in title/spec/result
  for (const prNum of task.resultPrNumbers) {
    const targets = prToSubIssues.get(prNum)
    if (targets) {
      for (const n of targets) {
        if (n !== parentIssueNumber && subIssueNums.has(n)) matched.add(n)
      }
    }
  }
  if (matched.size > 0) return [...matched]

  // 5. Worktree name token
  for (const d of dispatches) {
    if (!d.worktreeName) continue
    for (const m of d.worktreeName.matchAll(/(?:^|[\/_-])(\d{2,6})(?=$|[\/_-])/g)) {
      const n = Number(m[1])
      if (n !== parentIssueNumber && subIssueNums.has(n)) matched.add(n)
    }
  }
  return [...matched]
}

export type AdjudicationInput = {
  githubState: 'OPEN' | 'CLOSED' | null
  prs: PrSummary[]
  currentTasks: LocalTaskRecord[]
  agentState: 'working' | 'blocked' | 'waiting' | 'done' | null
  hasUnclosedCrossSpecBlocker: boolean
  hasFailedOrBlockedIntraUpstream: boolean
  hasUnclosedIntraUpstream: boolean
}

export function adjudicateNodeStatus(input: AdjudicationInput): NodeStatus {
  // 1. completed: GitHub CLOSED or linked PR MERGED (or local-only completed)
  if (input.githubState === 'CLOSED' || input.prs.some((p) => p.state === 'MERGED')) {
    return 'completed'
  }
  if (input.githubState === null && input.currentTasks.length > 0 && input.currentTasks.every((t) => t.status === 'completed')) {
    return 'completed'
  }

  // 2. failed: latest current-run task is failed
  if (input.currentTasks.length > 0) {
    const latest = input.currentTasks[input.currentTasks.length - 1]
    if (latest.status === 'failed') return 'failed'
  }

  // 3. in_progress: active dispatched task or working host agent
  if (
    input.currentTasks.some((t) => t.status === 'dispatched' || t.status === 'in_progress') ||
    input.agentState === 'working'
  ) {
    return 'in_progress'
  }

  // 4. blocked: hard blocker (cross-Spec unclosed, upstream failed/blocked, PR conflict, waiting human agent, or local blocked)
  const hasPrConflict = input.prs.some((p) => p.state === 'OPEN' && p.mergeable === 'CONFLICTING')
  const hasLocalBlocked = input.currentTasks.some((t) => t.status === 'blocked')
  if (
    input.hasUnclosedCrossSpecBlocker ||
    input.hasFailedOrBlockedIntraUpstream ||
    hasPrConflict ||
    input.agentState === 'blocked' ||
    input.agentState === 'waiting' ||
    hasLocalBlocked
  ) {
    return 'blocked'
  }

  // 5. ready: prerequisites satisfied + (Open PR or local ready task)
  const prereqsSatisfied = !input.hasUnclosedIntraUpstream && !input.hasUnclosedCrossSpecBlocker
  const hasOpenPr = input.prs.some((p) => p.state === 'OPEN')
  const hasLocalReady = input.currentTasks.some((t) => t.status === 'ready')
  if (prereqsSatisfied && (hasOpenPr || hasLocalReady)) {
    return 'ready'
  }

  // 6. pending: normal sequential waiting or unstarted work
  return 'pending'
}

export function computeFoldMeta(
  nodes: SubTaskNode[],
  intraEdges: Array<{ from: string; to: string }>
): FoldMeta {
  if (nodes.length <= 12) {
    return { autoFold: false, completedBaselineIds: [], pendingQueueIds: [] }
  }
  const nodeById = new Map(nodes.map((n) => [n.id, n]))
  const failedDownstreamOf = new Set<string>()
  for (const e of intraEdges) {
    if (nodeById.get(e.to)?.status === 'failed') {
      failedDownstreamOf.add(e.from)
    }
  }

  const completedBaselineIds = nodes
    .filter((n) => n.status === 'completed' && !failedDownstreamOf.has(n.id))
    .map((n) => n.id)

  const pendingQueueIds = nodes
    .filter(
      (n) =>
        n.status === 'pending' &&
        !n.isSpecLevelSlot &&
        !n.prs.some((p) => p.state === 'OPEN') &&
        n.currentStepCount === 0 &&
        !n.crossDepsIn.some((c) => c.active)
    )
    .map((n) => n.id)

  const validDone = completedBaselineIds.length >= 2 ? completedBaselineIds : []
  const validPend = pendingQueueIds.length >= 2 ? pendingQueueIds : []
  return {
    autoFold: validDone.length > 0 || validPend.length > 0,
    completedBaselineIds: validDone,
    pendingQueueIds: validPend
  }
}

function mapRawTaskStatus(raw: string): NodeStatus {
  if (raw === 'completed') return 'completed'
  if (raw === 'failed') return 'failed'
  if (raw === 'dispatched' || raw === 'in_progress') return 'in_progress'
  if (raw === 'ready') return 'ready'
  if (raw === 'blocked') return 'blocked'
  return 'pending'
}

function shortSpecTitle(title: string, parentIssueNumber: number | null): string {
  const cleaned = title
    .replace(/^\[[^\]]+\]\s*/, '')
    .replace(/（母票\s*#\d+）|\(母票\s*#\d+\)/g, '')
    .trim()
  const prefix = parentIssueNumber ? `#${parentIssueNumber} ` : ''
  const body = cleaned.length > 14 ? cleaned.slice(0, 14) + '…' : cleaned
  return `${prefix}${body}`
}

function aggregateLedgerFromDispatches(opts: {
  currentDispatches: LocalDispatchRecord[]
  allDispatches: LocalDispatchRecord[]
  tokenResult: TokenCollectionResult
  dispatchWorkloads: Map<string, DispatchWorkload>
}): DualTokenLedger {
  const seenCur = new Set<string>()
  const curBuckets: TokenBucket[] = []
  for (const d of opts.currentDispatches) {
    if (!d.dispatchId || seenCur.has(d.dispatchId)) continue
    seenCur.add(d.dispatchId)
    const m = opts.tokenResult.byDispatch.get(d.dispatchId)
    if (m) curBuckets.push(m.usage)
  }

  const seenAll = new Set<string>()
  const allBuckets: TokenBucket[] = []
  const provSet = new Set<TokenProvenance>()
  let normalTokensTotal = 0
  let reviewTokensTotal = 0
  let syncTokensTotal = 0
  let unknownTokensTotal = 0
  let reworkTokensTotal = 0
  let reworkStepsTotal = 0

  for (const d of opts.allDispatches) {
    if (!d.dispatchId || seenAll.has(d.dispatchId)) continue
    seenAll.add(d.dispatchId)
    const m = opts.tokenResult.byDispatch.get(d.dispatchId)
    if (m) {
      allBuckets.push(m.usage)
      provSet.add(m.provenance)
      const workload = opts.dispatchWorkloads.get(d.dispatchId) ?? 'unknown'
      if (workload === 'rework') {
        reworkTokensTotal += m.usage.total
        reworkStepsTotal++
      } else if (workload === 'quality') reviewTokensTotal += m.usage.total
      else if (workload === 'sync') syncTokensTotal += m.usage.total
      else if (workload === 'unknown') unknownTokensTotal += m.usage.total
      else normalTokensTotal += m.usage.total
    }
  }

  let provenance: TokenProvenance = 'unassigned'
  if (seenAll.size > 0) {
    if (provSet.has('exact_window_split')) provenance = 'exact_window_split'
    else if (provSet.has('exact_exclusive')) provenance = 'exact_exclusive'
    else if (provSet.has('unknown_missing')) provenance = 'unknown_missing'
  }

  return {
    currentRun: curBuckets.length > 0 ? mergeTokenBuckets(curBuckets) : emptyTokenBucket(),
    historicalTotal: allBuckets.length > 0 ? mergeTokenBuckets(allBuckets) : emptyTokenBucket(),
    provenance,
    dispatchCountCurrent: seenCur.size,
    dispatchCountTotal: seenAll.size,
    reworkTokensTotal,
    reworkStepsTotal,
    normalTokensTotal,
    reviewTokensTotal,
    syncTokensTotal,
    unknownTokensTotal
  }
}

function buildPrSummary(
  pr: GhPrNode,
  localHeadShas: Map<string, string>
): PrSummary {
  const localSha = pr.headRefName ? (localHeadShas.get(pr.headRefName) ?? null) : null
  const headDiff = Boolean(
    localSha &&
    pr.headRefOid &&
    localSha.toLowerCase() !== pr.headRefOid.toLowerCase() &&
    !pr.headRefOid.toLowerCase().startsWith(localSha.toLowerCase()) &&
    !localSha.toLowerCase().startsWith(pr.headRefOid.toLowerCase())
  )
  return {
    number: pr.number,
    title: pr.title,
    state: pr.state,
    isDraft: pr.isDraft,
    mergeable: pr.mergeable,
    checkState: pr.checkState,
    headRefName: pr.headRefName,
    baseRefName: pr.baseRefName,
    remoteHeadSha: pr.headRefOid,
    localHeadSha: localSha,
    headDiff,
    url: pr.url
  }
}

function matchWorkspaceAndAgent(
  prs: PrSummary[],
  dispatches: LocalDispatchRecord[],
  host: HostSnapshot,
  boundTerminalByDispatch: Map<string, { terminalHandle: string; paneKey: string }>
): {
  workspaceId: string | null
  workspaceName: string | null
  terminalId: string | null
  branch: string | null
  agentState: 'working' | 'blocked' | 'waiting' | 'done' | null
} {
  let workspaceId: string | null = null
  let workspaceName: string | null = null
  let branch: string | null = null
  let terminalId: string | null = null

  // Match by dispatch terminal/worktree first (newest first)
  for (let i = dispatches.length - 1; i >= 0; i--) {
    const d = dispatches[i]
    if (!terminalId) {
      terminalId = boundTerminalByDispatch.get(d.dispatchId)?.terminalHandle ?? d.terminalHandle ?? null
    }
    if (!workspaceId && d.worktreeName) {
      const hit = host.workspaces.find((w) => w.name === d.worktreeName || w.id === d.worktreeId)
      if (hit) {
        workspaceId = hit.id
        workspaceName = hit.name
        branch = hit.branch
      }
    }
  }

  // Fallback: match by PR headRefName
  if (!workspaceId) {
    for (const pr of prs) {
      if (!pr.headRefName) continue
      const hit = host.workspaces.find((w) => w.branch === pr.headRefName)
      if (hit) {
        workspaceId = hit.id
        workspaceName = hit.name
        branch = hit.branch
        break
      }
    }
  }

  let agentState: 'working' | 'blocked' | 'waiting' | 'done' | null = null
  if (terminalId) {
    const ag = host.agents.find((a) => a.terminalId === terminalId)
    if (ag) agentState = ag.state
  }
  if (!agentState && workspaceId) {
    const wsAgents = host.agents.filter((a) => a.workspaceId === workspaceId)
    if (wsAgents.some((a) => a.state === 'blocked' || a.state === 'waiting')) {
      agentState = wsAgents.find((a) => a.state === 'blocked')?.state ?? 'waiting'
    } else if (wsAgents.some((a) => a.state === 'working')) {
      agentState = 'working'
    } else if (wsAgents.some((a) => a.state === 'done')) {
      agentState = 'done'
    }
  }

  return { workspaceId, workspaceName, terminalId, branch, agentState }
}

function summarizeCounts(nodes: SubTaskNode[]): SpecCounts {
  const realNodes = nodes.filter((n) => !n.isSpecLevelSlot)
  const target = realNodes.length > 0 ? realNodes : nodes
  let completed = 0
  let inProgress = 0
  let ready = 0
  let failed = 0
  let blocked = 0
  let pending = 0
  const openPrNums = new Set<number>()
  const conflictPrNums = new Set<number>()

  for (const n of target) {
    if (n.status === 'completed') completed++
    else if (n.status === 'in_progress') inProgress++
    else if (n.status === 'ready') ready++
    else if (n.status === 'failed') failed++
    else if (n.status === 'blocked') blocked++
    else pending++
    for (const pr of n.prs) {
      if (pr.state === 'OPEN') {
        openPrNums.add(pr.number)
        if (pr.mergeable === 'CONFLICTING') conflictPrNums.add(pr.number)
      }
    }
  }
  const total = target.length
  return {
    total,
    completed,
    inProgress,
    ready,
    failed,
    blocked,
    pending,
    openPrs: openPrNums.size,
    conflictingPrs: conflictPrNums.size,
    progressPct: total > 0 ? Math.round((completed / total) * 100) : 0
  }
}

export function buildManagerAlerts(opts: {
  specs: SpecSwimlane[]
  crossSpecEdges: CrossSpecEdge[]
  coordinationItems: CoordinationItem[]
  bundle: LocalRunsBundle
  tokenResult: TokenCollectionResult
  host: HostSnapshot
  settings: PluginSettings
  nowMs?: number
}): AlertItem[] {
  const alerts: AlertItem[] = []
  const seenIds = new Set<string>()
  const push = (a: AlertItem) => {
    if (seenIds.has(a.id)) return
    seenIds.add(a.id)
    alerts.push(a)
  }
  const now = opts.nowMs ?? Date.now()
  const danglingMs = 30 * 60_000

  // P0: failed tasks in current runs
  for (const spec of opts.specs) {
    if (!spec.currentRunId) continue
    for (const t of opts.bundle.tasksByRun.get(spec.currentRunId) ?? []) {
      if (t.status !== 'failed') continue
      const anchor = spec.parentIssueNumber ? `#${spec.parentIssueNumber}` : spec.shortLabel.slice(0, 8)
      const taskNode = spec.nodes.find((n) => n.id === t.id || n.taskIds?.includes(t.id))
      push({
        id: `p0:fail:${t.runId}:${t.id}`,
        severity: 'P0',
        kind: 'task_failed',
        anchor,
        summary: t.title.slice(0, 18),
        tooltip: `执行失败：${t.title}`,
        specKey: spec.specKey,
        ...(taskNode ? { nodeId: taskNode.id } : {}),
        runId: t.runId,
        taskId: t.id
      })
    }
  }

  // P0: active cross-Spec blocking edges
  for (const ce of opts.crossSpecEdges) {
    if (!ce.active) continue
    push({
      id: `p0:xblock:${ce.id}`,
      severity: 'P0',
      kind: 'cross_spec_block',
      anchor: ce.toLabel,
      summary: `阻塞于 ${ce.fromLabel}`.slice(0, 18),
      tooltip: `跨 Spec 硬阻塞：${ce.fromLabel}（未关闭）→ ${ce.toLabel}`,
      specKey: ce.toSpecKey,
      nodeId: ce.toNodeId
    })
  }

  // P1.1: waiting / question Items (both spec items and coordination items)
  for (const spec of opts.specs) {
    if (spec.itemStatus === 'waiting' || spec.itemQuestion || spec.itemWaitText) {
      const msg = spec.itemQuestion || spec.itemWaitText || '等待人工决策'
      push({
        id: `p1:item:${spec.itemNumber}`,
        severity: 'P1',
        kind: 'item_waiting',
        anchor: spec.itemNumber ? `Item#${spec.itemNumber}` : spec.shortLabel.slice(0, 8),
        summary: msg.slice(0, 18),
        tooltip: `等待人工：${msg}`,
        specKey: spec.specKey,
        itemNumber: spec.itemNumber ?? undefined
      })
    }
  }
  for (const ci of opts.coordinationItems) {
    if (ci.status === 'waiting' || ci.question || ci.waitText) {
      const msg = ci.question || ci.waitText || ci.title
      push({
        id: `p1:citem:${ci.number}`,
        severity: 'P1',
        kind: 'item_waiting',
        anchor: `Item#${ci.number}`,
        summary: msg.slice(0, 18),
        tooltip: `协调待办等待人工：${ci.title}\n${msg}`,
        itemNumber: ci.number
      })
    }
  }

  // P1.2: blocked / waiting host agents
  for (const ag of opts.host.agents) {
    if (ag.state !== 'blocked' && ag.state !== 'waiting') continue
    push({
      id: `p1:agent:${ag.terminalId ?? ag.title ?? Math.random()}`,
      severity: 'P1',
      kind: 'agent_waiting',
      anchor: ag.agent || 'Agent',
      summary: (ag.taskTitle || ag.title || '等待人工确认').slice(0, 18),
      tooltip: `Agent ${ag.state}：${ag.title ?? ag.taskTitle ?? '未知终端'}`,
      workspaceId: ag.workspaceId ?? undefined,
      terminalId: ag.terminalId ?? undefined
    })
  }

  // P1.3: dangling ready tasks (@accept or ready > 30min) in current Run
  for (const spec of opts.specs) {
    if (!spec.currentRunId) continue
    for (const t of opts.bundle.tasksByRun.get(spec.currentRunId) ?? []) {
      if (t.status !== 'ready') continue
      const isAccept = /@accept|验收|人工/i.test(t.title)
      const createdMs = t.createdAt ? Date.parse(t.createdAt.replace(' ', 'T') + (t.createdAt.includes('Z') ? '' : 'Z')) : NaN
      const aged = Number.isFinite(createdMs) && now - createdMs > danglingMs
      if (!isAccept && !aged) continue
      const taskNode = spec.nodes.find((n) => n.id === t.id || n.taskIds?.includes(t.id))
      push({
        id: `p1:ready:${t.runId}:${t.id}`,
        severity: 'P1',
        kind: 'dangling_ready',
        anchor: spec.parentIssueNumber ? `#${spec.parentIssueNumber}` : 'Ready',
        summary: `${isAccept ? '验收' : '悬空'} ${t.title}`.slice(0, 18),
        tooltip: `待人工/派发卡点：${t.title}`,
        specKey: spec.specKey,
        ...(taskNode ? { nodeId: taskNode.id } : {}),
        runId: t.runId,
        taskId: t.id
      })
    }
  }

  // P1.4: PR conflicts and ready-to-merge PRs
  const seenPrAlert = new Set<number>()
  for (const spec of opts.specs) {
    for (const node of spec.nodes) {
      for (const pr of node.prs) {
        if (pr.state !== 'OPEN' || seenPrAlert.has(pr.number)) continue
        if (pr.mergeable === 'CONFLICTING') {
          seenPrAlert.add(pr.number)
          push({
            id: `p1:prconf:${pr.number}`,
            severity: 'P1',
            kind: 'pr_conflict',
            anchor: `PR#${pr.number}`,
            summary: `冲突 ${node.issueNumber ? `#${node.issueNumber}` : pr.title}`.slice(0, 18),
            tooltip: `PR #${pr.number} 合并冲突：${pr.title}`,
            specKey: spec.specKey,
            nodeId: node.id,
            url: pr.url
          })
        } else if (!pr.isDraft && pr.checkState === 'SUCCESS' && pr.mergeable === 'MERGEABLE') {
          seenPrAlert.add(pr.number)
          push({
            id: `p1:prready:${pr.number}`,
            severity: 'P1',
            kind: 'pr_ready_merge',
            anchor: `PR#${pr.number}`,
            summary: `检查通过待合`.slice(0, 18),
            tooltip: `PR #${pr.number} 检查通过且无冲突，待合入：${pr.title}`,
            specKey: spec.specKey,
            nodeId: node.id,
            url: pr.url
          })
        }
      }
    }
  }

  // P2: rework surge (>=3) and high turns (> threshold)
  for (const spec of opts.specs) {
    for (const node of spec.nodes) {
      if (node.reworkCount >= 3) {
        push({
          id: `p2:rework:${spec.specKey}:${node.id}`,
          severity: 'P2',
          kind: 'high_rework',
          anchor: node.issueNumber ? `#${node.issueNumber}` : spec.shortLabel.slice(0, 6),
          summary: `返工 ${node.reworkCount} 次`,
          tooltip: `${node.title} 确认返工 ${node.reworkCount} 次派发（已排除首次开发、复审与同步）`,
          specKey: spec.specKey,
          nodeId: node.id
        })
      }
      if (node.maxTurns > opts.settings.highTurnsThreshold) {
        push({
          id: `p2:turns:${spec.specKey}:${node.id}`,
          severity: 'P2',
          kind: 'high_turns',
          anchor: node.issueNumber ? `#${node.issueNumber}` : spec.shortLabel.slice(0, 6),
          summary: `单步 ${node.maxTurns} 轮`,
          tooltip: `${node.title} 单步高达 ${node.maxTurns} 轮（阈值 ${opts.settings.highTurnsThreshold}）`,
          specKey: spec.specKey,
          nodeId: node.id
        })
      }
    }
  }

  const sevOrder = { P0: 0, P1: 1, P2: 2 }
  return alerts.sort((a, b) => sevOrder[a.severity] - sevOrder[b.severity]).slice(0, 60)
}

function buildDashboardSummary(opts: {
  specs: SpecSwimlane[]
  coordinationItems: CoordinationItem[]
  bundle: LocalRunsBundle
  tokenResult: TokenCollectionResult
  dispatchWorkloads: Map<string, DispatchWorkload>
  reworkTaskKeys: Set<string>
  totalTaskKeys: number
  nowSec: number
}): DashboardSummary {
  let totalTasks = 0
  let completed = 0
  let inProgress = 0
  let ready = 0
  let failed = 0
  let blocked = 0
  let pending = 0
  const conflictPrs = new Set<number>()
  const headDiffPrs = new Set<number>()
  let waitingHumanCount = 0

  for (const s of opts.specs) {
    totalTasks += s.counts.total
    completed += s.counts.completed
    inProgress += s.counts.inProgress
    ready += s.counts.ready
    failed += s.counts.failed
    blocked += s.counts.blocked
    pending += s.counts.pending
    if (s.itemStatus === 'waiting' || s.itemQuestion || s.itemWaitText) waitingHumanCount++
    for (const n of s.nodes) {
      if (n.flags.waitingHuman) waitingHumanCount++
      for (const p of n.prs) {
        if (p.state === 'OPEN' && p.mergeable === 'CONFLICTING') conflictPrs.add(p.number)
        if (p.state === 'OPEN' && p.headDiff) headDiffPrs.add(p.number)
      }
    }
  }
  for (const c of opts.coordinationItems) {
    if (c.status === 'waiting' || c.question || c.waitText) waitingHumanCount++
  }

  const currentRunIds = new Set(opts.specs.map((s) => s.currentRunId).filter((x): x is string => Boolean(x)))
  const seenDisp = new Set<string>()
  let currentRunTokens = 0
  let historicalTotalTokens = 0
  let nonCacheTokens = 0
  let workerTurns = 0
  let reworkTokens = 0
  let normalTokens = 0
  let reviewTokens = 0
  let syncTokens = 0
  let unknownTokens = 0

  for (const d of opts.bundle.allDispatches) {
    if (seenDisp.has(d.dispatchId)) continue
    seenDisp.add(d.dispatchId)
    const m = opts.tokenResult.byDispatch.get(d.dispatchId)
    if (!m) continue
    historicalTotalTokens += m.usage.total
    nonCacheTokens += m.usage.nonCache
    workerTurns += m.usage.turns
    if (currentRunIds.has(d.runId)) currentRunTokens += m.usage.total
    const workload = opts.dispatchWorkloads.get(d.dispatchId) ?? 'unknown'
    if (workload === 'rework') reworkTokens += m.usage.total
    else if (workload === 'quality') reviewTokens += m.usage.total
    else if (workload === 'sync') syncTokens += m.usage.total
    else if (workload === 'unknown') unknownTokens += m.usage.total
    else normalTokens += m.usage.total
  }

  const scopedRunIds = new Set<string>()
  for (const s of opts.specs) {
    if (s.currentRunId) scopedRunIds.add(s.currentRunId)
    for (const rid of s.historicalRunIds) scopedRunIds.add(rid)
  }
  const coordinatorLedger = computeCoordinatorLedger(opts.tokenResult, {
    runIds: scopedRunIds,
    workerTotal: historicalTotalTokens,
    asOf: opts.nowSec
  })
  const coordinatorApproxTokens = coordinatorLedger.bucket.total
  const coordinatorApproxTurns = coordinatorLedger.bucket.turns

  return {
    totalTasks,
    completed,
    inProgress,
    ready,
    failed,
    blocked,
    pending,
    progressPct: totalTasks > 0 ? Math.round((completed / totalTasks) * 100) : 0,
    currentRunTokens,
    historicalTotalTokens,
    nonCacheTokens,
    workerTurns,
    reworkTokens,
    reworkSteps: opts.reworkTaskKeys.size,
    totalSteps: opts.totalTaskKeys,
    reworkTokensPct: historicalTotalTokens > 0 ? Math.round((reworkTokens / historicalTotalTokens) * 1000) / 10 : 0,
    reworkStepsPct: opts.totalTaskKeys > 0 ? Math.round((opts.reworkTaskKeys.size / opts.totalTaskKeys) * 1000) / 10 : 0,
    normalTokens,
    reviewTokens,
    syncTokens,
    unknownTokens,
    coordinatorApproxTokens,
    coordinatorApproxTurns,
    conflictingPrs: conflictPrs.size,
    headDiffPrs: headDiffPrs.size,
    waitingHumanCount,
    specCount: opts.specs.length,
    coordinationCount: opts.coordinationItems.length
  }
}

export function projectSpecDashboard(opts: {
  botName: string
  repo: string | null
  specs: DiscoveredSpec[]
  coordinationItems: CoordinationItem[]
  ghGraph: GhRepoGraph | null
  bundle: LocalRunsBundle
  tokenResult: TokenCollectionResult
  host: HostSnapshot
  localHeadShas: Map<string, string>
  availableRuns: RunOption[]
  settings: PluginSettings
  freshness: SyncFreshness
  nowSec?: number
}): DashboardPayload {
  const reworkRegex = compileReworkRegex(opts.settings.reworkPattern)
  const nowSec = opts.nowSec ?? Date.now() / 1000

  // Map every GitHub sub-issue number -> owning specKey (for cross-Spec dependency resolution)
  const issueToSpecKey = new Map<number, string>()
  const issueStateByNum = new Map<number, 'OPEN' | 'CLOSED'>()
  if (opts.ghGraph) {
    for (const sp of opts.specs) {
      if (sp.parentIssueNumber === null) continue
      const parent = opts.ghGraph.parents[String(sp.parentIssueNumber)]
      if (!parent) continue
      issueStateByNum.set(parent.number, parent.state)
      for (const sub of parent.subIssues) {
        issueToSpecKey.set(sub.number, sp.specKey)
        issueStateByNum.set(sub.number, sub.state)
      }
    }
  }

  // Classify every task across involved runs once
  const globalDispatchWorkloads = new Map<string, DispatchWorkload>()
  const globalReworkTaskKeys = new Set<string>()
  let globalTotalTaskKeys = 0
  const taskClassMap = new Map<string, ReturnType<typeof classifyStep>>()
  const taskMaxTurns = new Map<string, number>()

  const countWorkload = (tasks: LocalTaskRecord[], workload: DispatchWorkload): number => {
    const seen = new Set<string>()
    let n = 0
    for (const t of tasks) {
      const cls = taskClassMap.get(t.id)
      if (!cls) continue
      for (const c of cls.dispatchClasses) {
        if (c.workload !== workload) continue
        if (c.dispatchId) {
          if (seen.has(c.dispatchId)) continue
          seen.add(c.dispatchId)
        }
        n++
      }
    }
    return n
  }

  for (const [, tasks] of opts.bundle.tasksByRun) {
    for (const t of tasks) {
      globalTotalTaskKeys++
      const ds = opts.bundle.dispatchesByTask.get(t.id) ?? []
      const turnsByDispatch = new Map<string, number>()
      let turns = 0
      for (const d of ds) {
        const m = opts.tokenResult.byDispatch.get(d.dispatchId)
        if (m) {
          turnsByDispatch.set(d.dispatchId, m.usage.turns)
          turns += m.usage.turns
        }
      }
      taskMaxTurns.set(t.id, turns)
      const cls = classifyStep({
        title: t.title,
        status: t.status,
        dispatches: ds,
        turns,
        turnsByDispatch,
        reworkRegex,
        highTurnsThreshold: opts.settings.highTurnsThreshold
      })
      taskClassMap.set(t.id, cls)
      for (const c of cls.dispatchClasses) {
        if (c.dispatchId) globalDispatchWorkloads.set(c.dispatchId, c.workload)
      }
      if (cls.isRework) globalReworkTaskKeys.add(`${t.runId}:${t.id}`)
    }
  }

  const swimlanes: SpecSwimlane[] = []
  const crossSpecEdges: CrossSpecEdge[] = []
  const crossOutByPeerKey = new Map<string, CrossSpecLink[]>()

  opts.specs.forEach((sp, specIdx) => {
    const color = SPEC_COLORS[specIdx % SPEC_COLORS.length]
    const parentGraph =
      sp.parentIssueNumber !== null && opts.ghGraph
        ? (opts.ghGraph.parents[String(sp.parentIssueNumber)] ?? null)
        : null

    const currentRunTasks = sp.currentRunId ? (opts.bundle.tasksByRun.get(sp.currentRunId) ?? []) : []
    const historyRunTasks: LocalTaskRecord[] = []
    for (const hrid of sp.historicalRunIds) {
      historyRunTasks.push(...(opts.bundle.tasksByRun.get(hrid) ?? []))
    }
    const allSpecTasks = [...currentRunTasks, ...historyRunTasks]

    const currentRunDispatches = sp.currentRunId ? (opts.bundle.dispatchesByRun.get(sp.currentRunId) ?? []) : []
    const allSpecDispatches: LocalDispatchRecord[] = [...currentRunDispatches]
    for (const hrid of sp.historicalRunIds) {
      allSpecDispatches.push(...(opts.bundle.dispatchesByRun.get(hrid) ?? []))
    }

    const nodes: SubTaskNode[] = []
    const intraEdgesRaw: Array<[string, string]> = []
    const missingDepsByNode = new Map<string, string[]>()
    const externalDepsByNode = new Map<string, string[]>()

    if (parentGraph && parentGraph.subIssues.length > 0) {
      const subIssueNums = new Set(parentGraph.subIssues.map((s) => s.number))
      const prToSubIssues = new Map<number, number[]>()
      for (const sub of parentGraph.subIssues) {
        for (const pr of sub.linkedPrs) {
          const arr = prToSubIssues.get(pr.number) ?? []
          if (!arr.includes(sub.number)) arr.push(sub.number)
          prToSubIssues.set(pr.number, arr)
        }
      }

      const curTasksByIssue = new Map<number, LocalTaskRecord[]>()
      const histTasksByIssue = new Map<number, LocalTaskRecord[]>()
      const specLevelCurTasks: LocalTaskRecord[] = []
      const specLevelHistTasks: LocalTaskRecord[] = []

      for (const t of currentRunTasks) {
        const ds = opts.bundle.dispatchesByTask.get(t.id) ?? []
        const hits = matchTaskToSubIssues(t, ds, subIssueNums, prToSubIssues, sp.parentIssueNumber)
        if (hits.length === 0) specLevelCurTasks.push(t)
        else {
          for (const h of hits) {
            const arr = curTasksByIssue.get(h) ?? []
            arr.push(t)
            curTasksByIssue.set(h, arr)
          }
        }
      }
      for (const t of historyRunTasks) {
        const ds = opts.bundle.dispatchesByTask.get(t.id) ?? []
        const hits = matchTaskToSubIssues(t, ds, subIssueNums, prToSubIssues, sp.parentIssueNumber)
        if (hits.length === 0) specLevelHistTasks.push(t)
        else {
          for (const h of hits) {
            const arr = histTasksByIssue.get(h) ?? []
            arr.push(t)
            histTasksByIssue.set(h, arr)
          }
        }
      }

      // First pass: construct nodes with raw metadata & cross-Spec links
      const subNodeByNum = new Map<number, GhSubIssueNode>()
      for (const sub of parentGraph.subIssues) subNodeByNum.set(sub.number, sub)

      for (const sub of parentGraph.subIssues) {
        const nodeId = `gh-${sub.number}`
        const curTs = curTasksByIssue.get(sub.number) ?? []
        const histTs = histTasksByIssue.get(sub.number) ?? []
        const allTs = [...curTs, ...histTs]

        const curDs: LocalDispatchRecord[] = []
        for (const t of curTs) curDs.push(...(opts.bundle.dispatchesByTask.get(t.id) ?? []))
        const allDs: LocalDispatchRecord[] = [...curDs]
        for (const t of histTs) allDs.push(...(opts.bundle.dispatchesByTask.get(t.id) ?? []))

        const prs = sub.linkedPrs.map((p) => buildPrSummary(p, opts.localHeadShas))
        const hostMatch = matchWorkspaceAndAgent(prs, allDs, opts.host, opts.bundle.boundTerminalByDispatch)

        const intraDeps: string[] = []
        const crossDepsIn: CrossSpecLink[] = []
        const missingDepsForNode: string[] = []
        const externalDepsForNode: string[] = []
        for (const b of sub.blockedBy) {
          const sameRepo = !sp.repo || b.repo.toLowerCase() === sp.repo.toLowerCase()
          if (sameRepo && subIssueNums.has(b.number)) {
            const depNodeId = `gh-${b.number}`
            intraDeps.push(depNodeId)
            intraEdgesRaw.push([depNodeId, nodeId])
          } else {
            const peerSpecKey = sameRepo ? (issueToSpecKey.get(b.number) ?? null) : null
            if (sameRepo && peerSpecKey) externalDepsForNode.push(`#${b.number}`)
            else missingDepsForNode.push(sameRepo ? `#${b.number}` : `${b.repo}#${b.number}`)
            const peerNodeId = `gh-${b.number}`
            const active = b.state !== 'CLOSED' && sub.state !== 'CLOSED'
            const link: CrossSpecLink = {
              peerSpecKey,
              peerNodeId,
              peerIssueNumber: b.number,
              peerRepo: sameRepo ? null : b.repo,
              peerState: b.state,
              label: `#${b.number}`,
              active
            }
            crossDepsIn.push(link)
            const ceId = `${b.repo}#${b.number}->${sp.specKey}:${nodeId}`
            crossSpecEdges.push({
              id: ceId,
              fromSpecKey: peerSpecKey ?? `ext:${b.repo}`,
              fromNodeId: peerNodeId,
              fromLabel: `#${b.number}`,
              toSpecKey: sp.specKey,
              toNodeId: nodeId,
              toLabel: `#${sub.number}`,
              active,
              externalRepo: sameRepo ? null : b.repo,
              externalState: b.state
            })
            if (peerSpecKey) {
              const outKey = `${peerSpecKey}:${peerNodeId}`
              const outArr = crossOutByPeerKey.get(outKey) ?? []
              outArr.push({
                peerSpecKey: sp.specKey,
                peerNodeId: nodeId,
                peerIssueNumber: sub.number,
                peerRepo: null,
                peerState: sub.state,
                label: `#${sub.number}`,
                active
              })
              crossOutByPeerKey.set(outKey, outArr)
            }
          }
        }

        const reworkCount = countWorkload(allTs, 'rework')
        const pendingCount = countWorkload(allTs, 'unknown')
        const maxTurns = Math.max(0, ...allTs.map((t) => taskMaxTurns.get(t.id) ?? 0))
        const ledger = aggregateLedgerFromDispatches({
          currentDispatches: curDs,
          allDispatches: allDs,
          tokenResult: opts.tokenResult,
          dispatchWorkloads: globalDispatchWorkloads
        })

        const hasUnclosedCrossSpecBlocker = crossDepsIn.some((c) => c.peerState !== 'CLOSED')
        const hasUnclosedIntraUpstream = sub.blockedBy.some(
          (b) => (!sp.repo || b.repo.toLowerCase() === sp.repo.toLowerCase()) && subIssueNums.has(b.number) && b.state !== 'CLOSED'
        )
        const latestCur = curTs.length > 0 ? curTs[curTs.length - 1] : null
        if (missingDepsForNode.length > 0) missingDepsByNode.set(nodeId, missingDepsForNode)
        if (externalDepsForNode.length > 0) externalDepsByNode.set(nodeId, externalDepsForNode)

        nodes.push({
          id: nodeId,
          specKey: sp.specKey,
          issueNumber: sub.number,
          title: sub.title,
          ...(allTs.length > 0 ? { taskIds: allTs.map((t) => t.id) } : {}),
          status: adjudicateNodeStatus({
            githubState: sub.state,
            prs,
            currentTasks: curTs,
            agentState: hostMatch.agentState,
            hasUnclosedCrossSpecBlocker,
            hasFailedOrBlockedIntraUpstream: false,
            hasUnclosedIntraUpstream
          }),
          githubState: sub.state,
          localState: latestCur?.status ?? null,
          url: sub.url,
          deps: intraDeps,
          crossDepsIn,
          crossDepsOut: [],
          prs,
          workspaceId: hostMatch.workspaceId,
          workspaceName: hostMatch.workspaceName,
          terminalId: hostMatch.terminalId,
          branch: hostMatch.branch ?? (prs[0]?.headRefName || null),
          agentState: hostMatch.agentState,
          tokens: ledger,
          currentStepCount: curTs.length,
          historyStepCount: histTs.length,
          flags: {
            prConflict: prs.some((p) => p.state === 'OPEN' && p.mergeable === 'CONFLICTING'),
            headDiff: prs.some((p) => p.state === 'OPEN' && p.headDiff),
            highRework: reworkCount >= 3 || maxTurns > opts.settings.highTurnsThreshold,
            waitingHuman: hostMatch.agentState === 'blocked' || hostMatch.agentState === 'waiting',
            cycleWarning: false
          },
          reworkCount,
          pendingCount,
          maxTurns,
          time: timeMetricsForDispatches(allDs, globalDispatchWorkloads, nowSec)
        })
      }

      // Second pass: propagate intra-Spec failed/blocked upstream onto non-active pending nodes
      const nodeById = new Map(nodes.map((n) => [n.id, n]))
      for (const n of nodes) {
        if (n.status !== 'pending') continue
        const failedUp = n.deps.some((depId) => {
          const up = nodeById.get(depId)
          return up?.status === 'failed'
        })
        if (failedUp) n.status = 'blocked'
      }

      // Optional Spec-level integration slot when unmapped Run tasks exist
      if (specLevelCurTasks.length > 0 || specLevelHistTasks.length > 0) {
        const slotCurDs: LocalDispatchRecord[] = []
        for (const t of specLevelCurTasks) slotCurDs.push(...(opts.bundle.dispatchesByTask.get(t.id) ?? []))
        const slotAllDs = [...slotCurDs]
        for (const t of specLevelHistTasks) slotAllDs.push(...(opts.bundle.dispatchesByTask.get(t.id) ?? []))
        const allSlotTs = [...specLevelCurTasks, ...specLevelHistTasks]
        const hostMatch = matchWorkspaceAndAgent([], slotAllDs, opts.host, opts.bundle.boundTerminalByDispatch)
        const reworkCount = countWorkload(allSlotTs, 'rework')
        const pendingCount = countWorkload(allSlotTs, 'unknown')
        const maxTurns = Math.max(0, ...allSlotTs.map((t) => taskMaxTurns.get(t.id) ?? 0))
        const latest = specLevelCurTasks[specLevelCurTasks.length - 1] ?? null
        nodes.push({
          id: `slot-${sp.specKey}`,
          specKey: sp.specKey,
          issueNumber: null,
          title: `当前 ${specLevelCurTasks.length} 项 · 累计 ${allSlotTs.length} 项`,
          ...(allSlotTs.length > 0 ? { taskIds: allSlotTs.map((t) => t.id) } : {}),
          status: adjudicateNodeStatus({
            githubState: null,
            prs: [],
            currentTasks: specLevelCurTasks,
            agentState: hostMatch.agentState,
            hasUnclosedCrossSpecBlocker: false,
            hasFailedOrBlockedIntraUpstream: false,
            hasUnclosedIntraUpstream: false
          }),
          githubState: null,
          localState: latest?.status ?? null,
          url: null,
          deps: [],
          crossDepsIn: [],
          crossDepsOut: [],
          prs: [],
          workspaceId: hostMatch.workspaceId,
          workspaceName: hostMatch.workspaceName,
          terminalId: hostMatch.terminalId,
          branch: hostMatch.branch,
          agentState: hostMatch.agentState,
          tokens: aggregateLedgerFromDispatches({
            currentDispatches: slotCurDs,
            allDispatches: slotAllDs,
            tokenResult: opts.tokenResult,
            dispatchWorkloads: globalDispatchWorkloads
          }),
          currentStepCount: specLevelCurTasks.length,
          historyStepCount: specLevelHistTasks.length,
          flags: {
            prConflict: false,
            headDiff: false,
            highRework: reworkCount >= 3 || maxTurns > opts.settings.highTurnsThreshold,
            waitingHuman: hostMatch.agentState === 'blocked' || hostMatch.agentState === 'waiting',
            cycleWarning: false
          },
          reworkCount,
          pendingCount,
          maxTurns,
          isSpecLevelSlot: true,
          time: timeMetricsForDispatches(slotAllDs, globalDispatchWorkloads, nowSec)
        })
      }
    } else {
      // Fallback: no GitHub sub-issues — project current Run tasks (or latest historical run) directly
      const sourceTasks = currentRunTasks.length > 0 ? currentRunTasks : historyRunTasks
      const idSet = new Set(sourceTasks.map((t) => t.id))
      for (const t of sourceTasks) {
        const ds = opts.bundle.dispatchesByTask.get(t.id) ?? []
        const hostMatch = matchWorkspaceAndAgent([], ds, opts.host, opts.bundle.boundTerminalByDispatch)
        const cls = taskClassMap.get(t.id)
        const turns = taskMaxTurns.get(t.id) ?? 0
        const deps = t.deps.filter((d) => idSet.has(d))
        const missingDeps = t.deps.filter((d) => !idSet.has(d))
        if (missingDeps.length > 0) missingDepsByNode.set(t.id, missingDeps)
        for (const dep of deps) intraEdgesRaw.push([dep, t.id])
        nodes.push({
          id: t.id,
          specKey: sp.specKey,
          issueNumber: null,
          title: t.title,
          taskIds: [t.id],
          status: mapRawTaskStatus(t.status),
          githubState: null,
          localState: t.status,
          url: null,
          deps,
          crossDepsIn: [],
          crossDepsOut: [],
          prs: [],
          workspaceId: hostMatch.workspaceId,
          workspaceName: hostMatch.workspaceName,
          terminalId: hostMatch.terminalId,
          branch: hostMatch.branch,
          agentState: hostMatch.agentState,
          tokens: aggregateLedgerFromDispatches({
            currentDispatches: sp.currentRunId === t.runId ? ds : [],
            allDispatches: ds,
            tokenResult: opts.tokenResult,
            dispatchWorkloads: globalDispatchWorkloads
          }),
          currentStepCount: sp.currentRunId === t.runId ? 1 : 0,
          historyStepCount: sp.currentRunId === t.runId ? 0 : 1,
          flags: {
            prConflict: false,
            headDiff: false,
            highRework: Boolean(cls?.isRework),
            waitingHuman: hostMatch.agentState === 'blocked' || hostMatch.agentState === 'waiting',
            cycleWarning: false
          },
          reworkCount: countWorkload([t], 'rework'),
          pendingCount: countWorkload([t], 'unknown'),
          maxTurns: turns,
          time: timeMetricsForDispatches(ds, globalDispatchWorkloads, nowSec)
        })
      }
    }

    const topo = layoutTopoDag(
      nodes.map((n) => n.id),
      intraEdgesRaw
    )
    const intraEdges = intraEdgesRaw.map(([from, to]) => ({
      from,
      to,
      ...(topo.cycleEdges.has(`${from}->${to}`) ? { isCycle: true } : {})
    }))
    if (topo.hasCycle) {
      for (const n of nodes) {
        if ([...topo.cycleEdges].some((ce) => ce.endsWith(`->${n.id}`))) {
          n.flags.cycleWarning = true
        }
      }
    }

    const criticalPath = criticalPathForNodes(nodes, missingDepsByNode, externalDepsByNode, nowSec)
    const counts = summarizeCounts(nodes)
    const specLedger = aggregateLedgerFromDispatches({
      currentDispatches: currentRunDispatches,
      allDispatches: allSpecDispatches,
      tokenResult: opts.tokenResult,
      dispatchWorkloads: globalDispatchWorkloads
    })
    const specRunIds = [sp.currentRunId, ...sp.historicalRunIds].filter((x): x is string => Boolean(x))
    const coordinatorUsage = computeCoordinatorLedger(opts.tokenResult, {
      runIds: specRunIds,
      workerTotal: specLedger.historicalTotal.total,
      asOf: nowSec
    })

    let coordinatorApprox: CoordinatorApproxSummary | null = null
    if (sp.currentRunId) {
      const r = opts.bundle.runs.get(sp.currentRunId)
      if (r?.coordinatorSessionId) {
        const cm = opts.tokenResult.byCoordinatorSessionRun.get(`${r.id}:${r.coordinatorSessionId}`)
        if (cm) {
          coordinatorApprox = {
            bucket: cm.bucket,
            provider: cm.provider,
            model: cm.model,
            runId: r.id
          }
        }
      }
    }

    const foldMeta = computeFoldMeta(nodes, intraEdges)
    const displayTitle = parentGraph?.title ?? sp.itemTitle
    const durationMetrics = computeRequirementDurations({
      scope: 'requirement',
      evidence: sp.timeEvidence,
      runCreatedAts: specRunIds.map((rid) => opts.bundle.runs.get(rid)?.createdAt ?? null),
      taskCompletedAts: allSpecTasks.map((t) => t.completedAt),
      dispatches: allSpecDispatches.map((d) => {
        const workload = globalDispatchWorkloads.get(d.dispatchId) ?? 'unknown'
        return toTimedDispatchInput(d, workload === 'rework', workload)
      }),
      nowSec
    })

    swimlanes.push({
      specKey: sp.specKey,
      title: displayTitle,
      shortLabel: shortSpecTitle(displayTitle, sp.parentIssueNumber),
      color,
      repo: sp.repo,
      parentIssueNumber: sp.parentIssueNumber,
      parentIssueUrl: parentGraph?.url ?? null,
      parentIssueState: parentGraph?.state ?? null,
      itemNumber: sp.itemNumber,
      itemStatus: sp.itemStatus,
      itemWaitText: sp.itemWaitText,
      itemQuestion: sp.itemQuestion,
      itemDueAt: sp.itemDueAt ?? null,
      ownerName: sp.ownerName,
      chatId: sp.chatId,
      currentRunId: sp.currentRunId,
      currentRunObjective: sp.currentRunId ? (opts.bundle.runs.get(sp.currentRunId)?.objective ?? null) : null,
      historicalRunIds: sp.historicalRunIds,
      counts,
      tokens: specLedger,
      coordinatorApprox,
      coordinatorUsage,
      nodes,
      intraEdges,
      foldMeta,
      hasCycle: topo.hasCycle,
      time: timeMetricsForDispatches(allSpecDispatches, globalDispatchWorkloads, nowSec),
      ...(sp.timeEvidence !== undefined ? { timeEvidence: sp.timeEvidence } : {}),
      durationMetrics,
      criticalPath
    })
  })

  // Attach crossDepsOut onto peer nodes
  for (const lane of swimlanes) {
    for (const node of lane.nodes) {
      const outs = crossOutByPeerKey.get(`${lane.specKey}:${node.id}`)
      if (outs) node.crossDepsOut = outs
    }
  }

  const alerts = buildManagerAlerts({
    specs: swimlanes,
    crossSpecEdges,
    coordinationItems: opts.coordinationItems,
    bundle: opts.bundle,
    tokenResult: opts.tokenResult,
    host: opts.host,
    settings: opts.settings
  })

  const summary = buildDashboardSummary({
    specs: swimlanes,
    coordinationItems: opts.coordinationItems,
    bundle: opts.bundle,
    tokenResult: opts.tokenResult,
    dispatchWorkloads: globalDispatchWorkloads,
    reworkTaskKeys: globalReworkTaskKeys,
    totalTaskKeys: globalTotalTaskKeys,
    nowSec
  })

  return {
    mode: 'spec',
    asOf: nowSec,
    botName: opts.botName,
    repo: opts.repo,
    selectedRunId: null,
    availableRuns: opts.availableRuns.slice(0, 40),
    summary,
    specs: swimlanes,
    crossSpecEdges,
    coordinationItems: opts.coordinationItems,
    alerts,
    freshness: opts.freshness,
    emptyMessage: swimlanes.length === 0 ? '该 Bot 暂无包含母票或执行任务的交付 Spec' : null
  }
}

export function projectRunDashboard(opts: {
  runId: string
  bundle: LocalRunsBundle
  tokenResult: TokenCollectionResult
  host: HostSnapshot
  availableRuns: RunOption[]
  settings: PluginSettings
  freshness: SyncFreshness
  nowSec?: number
}): DashboardPayload {
  const nowSec = opts.nowSec ?? Date.now() / 1000
  const run = opts.bundle.runs.get(opts.runId)
  const tasks = opts.bundle.tasksByRun.get(opts.runId) ?? []
  const dispatches = opts.bundle.dispatchesByRun.get(opts.runId) ?? []
  const reworkRegex = compileReworkRegex(opts.settings.reworkPattern)

  const dispatchWorkloads = new Map<string, DispatchWorkload>()
  const reworkTaskKeys = new Set<string>()
  const nodes: SubTaskNode[] = []
  const taskIds = new Set(tasks.map((t) => t.id))
  const intraEdgesRaw: Array<[string, string]> = []
  const missingDepsByNode = new Map<string, string[]>()
  const externalDepsByNode = new Map<string, string[]>()

  for (const t of tasks) {
    const ds = opts.bundle.dispatchesByTask.get(t.id) ?? []
    const turnsByDispatch = new Map<string, number>()
    let turns = 0
    for (const d of ds) {
      const m = opts.tokenResult.byDispatch.get(d.dispatchId)
      if (m) {
        turnsByDispatch.set(d.dispatchId, m.usage.turns)
        turns += m.usage.turns
      }
    }
    const cls = classifyStep({
      title: t.title,
      status: t.status,
      dispatches: ds,
      turns,
      turnsByDispatch,
      reworkRegex,
      highTurnsThreshold: opts.settings.highTurnsThreshold
    })
    for (const c of cls.dispatchClasses) {
      if (c.dispatchId) dispatchWorkloads.set(c.dispatchId, c.workload)
    }
    if (cls.isRework) reworkTaskKeys.add(`${t.runId}:${t.id}`)
    const hostMatch = matchWorkspaceAndAgent([], ds, opts.host, opts.bundle.boundTerminalByDispatch)
    const deps = t.deps.filter((d) => taskIds.has(d))
    const missingDeps = t.deps.filter((d) => !taskIds.has(d))
    if (missingDeps.length > 0) missingDepsByNode.set(t.id, missingDeps)
    for (const dep of deps) intraEdgesRaw.push([dep, t.id])

    nodes.push({
      id: t.id,
      specKey: `run:${opts.runId}`,
      issueNumber: null,
      title: t.title,
      taskIds: [t.id],
      status: mapRawTaskStatus(t.status),
      githubState: null,
      localState: t.status,
      url: null,
      deps,
      crossDepsIn: [],
      crossDepsOut: [],
      prs: [],
      workspaceId: hostMatch.workspaceId,
      workspaceName: hostMatch.workspaceName,
      terminalId: hostMatch.terminalId,
      branch: hostMatch.branch,
      agentState: hostMatch.agentState,
      tokens: aggregateLedgerFromDispatches({
        currentDispatches: ds,
        allDispatches: ds,
        tokenResult: opts.tokenResult,
        dispatchWorkloads
      }),
      currentStepCount: 1,
      historyStepCount: 0,
      flags: {
        prConflict: false,
        headDiff: false,
        highRework: cls.isRework || turns > opts.settings.highTurnsThreshold,
        waitingHuman: hostMatch.agentState === 'blocked' || hostMatch.agentState === 'waiting',
        cycleWarning: false
      },
      reworkCount: new Set(
        cls.dispatchClasses
          .map((c, i) => ({ ...c, key: c.dispatchId ?? `${t.id}-${i}` }))
          .filter((c) => c.isRework)
          .map((c) => c.key)
      ).size,
      pendingCount: new Set(
        cls.dispatchClasses
          .map((c, i) => ({ ...c, key: c.dispatchId ?? `${t.id}-${i}` }))
          .filter((c) => c.workload === 'unknown')
          .map((c) => c.key)
      ).size,
      maxTurns: turns,
      time: timeMetricsForDispatches(ds, dispatchWorkloads, nowSec)
    })
  }

  const topo = layoutTopoDag(nodes.map((n) => n.id), intraEdgesRaw)
  const intraEdges = intraEdgesRaw.map(([from, to]) => ({
    from,
    to,
    ...(topo.cycleEdges.has(`${from}->${to}`) ? { isCycle: true } : {})
  }))
  const criticalPath = criticalPathForNodes(nodes, missingDepsByNode, externalDepsByNode, nowSec)

  let coordinatorApprox: CoordinatorApproxSummary | null = null
  if (run?.coordinatorSessionId) {
    const cm = opts.tokenResult.byCoordinatorSessionRun.get(`${run.id}:${run.coordinatorSessionId}`)
    if (cm) {
      coordinatorApprox = {
        bucket: cm.bucket,
        provider: cm.provider,
        model: cm.model,
        runId: run.id
      }
    }
  }
  const runLedger = run
    ? aggregateLedgerFromDispatches({
        currentDispatches: dispatches,
        allDispatches: dispatches,
        tokenResult: opts.tokenResult,
        dispatchWorkloads
      })
    : null
  const coordinatorUsage = run
    ? computeCoordinatorLedger(opts.tokenResult, {
        runIds: [run.id],
        workerTotal: runLedger?.historicalTotal.total ?? 0,
        asOf: nowSec
      })
    : null

  const lane: SpecSwimlane | null = run
    ? {
        specKey: `run:${run.id}`,
        title: run.objective,
        shortLabel: run.objective.slice(0, 18),
        color: SPEC_COLORS[0],
        repo: null,
        parentIssueNumber: null,
        parentIssueUrl: null,
        parentIssueState: null,
        itemNumber: null,
        itemStatus: null,
        itemWaitText: null,
        itemQuestion: null,
        itemDueAt: null,
        ownerName: null,
        chatId: run.coordinatorSessionId,
        currentRunId: run.id,
        currentRunObjective: run.objective,
        historicalRunIds: [],
        counts: summarizeCounts(nodes),
        tokens: runLedger!,
        coordinatorApprox,
        ...(coordinatorUsage ? { coordinatorUsage } : {}),
        nodes,
        intraEdges,
        foldMeta: computeFoldMeta(nodes, intraEdges),
        hasCycle: topo.hasCycle,
        time: timeMetricsForDispatches(dispatches, dispatchWorkloads, nowSec),
        durationMetrics: computeRequirementDurations({
          scope: 'run',
          evidence: undefined,
          runCreatedAts: run ? [run.createdAt] : [],
          taskCompletedAts: tasks.map((t) => t.completedAt),
          dispatches: dispatches.map((d) => {
            const workload = dispatchWorkloads.get(d.dispatchId) ?? 'unknown'
            return toTimedDispatchInput(d, workload === 'rework', workload)
          }),
          nowSec
        }),
        criticalPath
      }
    : null

  const specs = lane ? [lane] : []
  const alerts = buildManagerAlerts({
    specs,
    crossSpecEdges: [],
    coordinationItems: [],
    bundle: opts.bundle,
    tokenResult: opts.tokenResult,
    host: opts.host,
    settings: opts.settings
  })

  const summary = buildDashboardSummary({
    specs,
    coordinationItems: [],
    bundle: opts.bundle,
    tokenResult: opts.tokenResult,
    dispatchWorkloads,
    reworkTaskKeys,
    totalTaskKeys: tasks.length,
    nowSec
  })

  return {
    mode: 'run',
    asOf: nowSec,
    botName: null,
    repo: null,
    selectedRunId: opts.runId,
    availableRuns: opts.availableRuns.slice(0, 40),
    summary,
    specs,
    crossSpecEdges: [],
    coordinationItems: [],
    alerts,
    freshness: opts.freshness,
    emptyMessage: lane ? null : `未找到底层 Run：${opts.runId}`
  }
}

export function projectSpecSteps(opts: {
  specKey: string
  slotTaskIds?: ReadonlySet<string>
  scope: 'current' | 'history'
  parentIssueNumber: number | null
  currentRunId: string | null
  historicalRunIds: string[]
  selectedHistoryRunId?: string | null
  issueNumber: number | null
  subIssueNums: Set<number>
  prToSubIssues: Map<number, number[]>
  bundle: LocalRunsBundle
  tokenResult: TokenCollectionResult
  host: HostSnapshot
  settings: PluginSettings
}): SpecStepsPayload {
  const reworkRegex = compileReworkRegex(opts.settings.reworkPattern)
  const slot = opts.slotTaskIds
  const belongs = (task: LocalTaskRecord) => !slot || slot.has(task.id)
  const availableHistoryRuns = opts.historicalRunIds
    .map((id) => {
      const r = opts.bundle.runs.get(id)
      const tasks = opts.bundle.tasksByRun.get(id) ?? []
      const tcnt = slot ? tasks.filter(belongs).length : tasks.length
      return r ? { runId: r.id, objective: r.objective, taskCount: tcnt, createdAt: r.createdAt } : null
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)

  const targetRunIds =
    opts.scope === 'current'
      ? (opts.currentRunId ? [opts.currentRunId] : [])
      : opts.selectedHistoryRunId
        ? opts.historicalRunIds.filter(id => id === opts.selectedHistoryRunId)
        : opts.historicalRunIds

  const rawTasks: LocalTaskRecord[] = []
  for (const rid of targetRunIds) {
    rawTasks.push(...(opts.bundle.tasksByRun.get(rid) ?? []))
  }

  const allTaskById = new Map(rawTasks.map((t) => [t.id, t]))
  const filterByIssue = opts.issueNumber !== null && opts.subIssueNums.size > 0
  const selectedTasks = filterByIssue
    ? rawTasks.filter((t) => {
        const ds = opts.bundle.dispatchesByTask.get(t.id) ?? []
        const hits = matchTaskToSubIssues(t, ds, opts.subIssueNums, opts.prToSubIssues, opts.parentIssueNumber)
        return hits.includes(opts.issueNumber!)
      })
    : rawTasks.filter(belongs)

  const activeSet = new Set(selectedTasks.map((t) => t.id))
  const edgesRaw: Array<[string, string]> = []
  const extInMap = new Map<string, { task: LocalTaskRecord; targets: Set<string> }>()
  const extOutMap = new Map<string, { task: LocalTaskRecord; sources: Set<string> }>()

  const dependentsMap = new Map<string, string[]>()
  for (const t of rawTasks) {
    for (const dep of t.deps) {
      const arr = dependentsMap.get(dep) ?? []
      arr.push(t.id)
      dependentsMap.set(dep, arr)
    }
  }

  for (const t of selectedTasks) {
    for (const dep of t.deps) {
      if (activeSet.has(dep)) {
        edgesRaw.push([dep, t.id])
      } else if (allTaskById.has(dep)) {
        const rec = extInMap.get(dep) ?? { task: allTaskById.get(dep)!, targets: new Set<string>() }
        rec.targets.add(t.id)
        extInMap.set(dep, rec)
      }
    }
    for (const nextId of dependentsMap.get(t.id) ?? []) {
      if (!activeSet.has(nextId) && allTaskById.has(nextId)) {
        const rec = extOutMap.get(nextId) ?? { task: allTaskById.get(nextId)!, sources: new Set<string>() }
        rec.sources.add(t.id)
        extOutMap.set(nextId, rec)
      }
    }
  }

  const topo = layoutTopoDag(selectedTasks.map((t) => t.id), edgesRaw)
  const nodes: StepNode[] = selectedTasks.map((t) => {
    const ds = opts.bundle.dispatchesByTask.get(t.id) ?? []
    const buckets: TokenBucket[] = []
    const providers = new Set<string>()
    const models = new Set<string>()
    const provs = new Set<TokenProvenance>()
    const turnsByDispatch = new Map<string, number>()
    let durSec = 0
    let hasDur = false
    for (const d of ds) {
      const m = opts.tokenResult.byDispatch.get(d.dispatchId)
      if (m) {
        buckets.push(m.usage)
        turnsByDispatch.set(d.dispatchId, m.usage.turns)
        providers.add(m.provider)
        models.add(m.model)
        provs.add(m.provenance)
        if (m.durationSec !== null) {
          durSec += m.durationSec
          hasDur = true
        }
      }
    }
    const usage = buckets.length > 0 ? mergeTokenBuckets(buckets) : emptyTokenBucket()
    const cls = classifyStep({
      title: t.title,
      status: t.status,
      dispatches: ds,
      turns: usage.turns,
      turnsByDispatch,
      reworkRegex,
      highTurnsThreshold: opts.settings.highTurnsThreshold
    })
    const hostMatch = matchWorkspaceAndAgent([], ds, opts.host, opts.bundle.boundTerminalByDispatch)
    let provenance: TokenProvenance = 'unassigned'
    if (ds.length > 0) {
      provenance = provs.has('exact_window_split')
        ? 'exact_window_split'
        : provs.has('exact_exclusive')
          ? 'exact_exclusive'
          : 'unknown_missing'
    }
    const isCycleTarget = [...topo.cycleEdges].some((ce) => ce.endsWith(`->${t.id}`))
    return {
      id: t.id,
      runId: t.runId,
      title: t.title,
      status: mapRawTaskStatus(t.status),
      rawStatus: t.status,
      category: cls.category,
      isRework: cls.isRework,
      reworkReason: cls.reworkReason,
      workload: cls.workload,
      classificationBasis: cls.basis,
      role: cls.role,
      issueNumber: opts.issueNumber,
      deps: t.deps.filter((d) => activeSet.has(d)),
      dependents: (dependentsMap.get(t.id) ?? []).filter((d) => activeSet.has(d)),
      providers: [...providers],
      models: [...models],
      dispatchCount: ds.length,
      durationSec: hasDur ? Math.round(durSec * 10) / 10 : null,
      tokens: usage,
      provenance,
      workspaceId: hostMatch.workspaceId,
      terminalId: hostMatch.terminalId,
      branch: hostMatch.branch,
      createdAt: t.createdAt,
      completedAt: t.completedAt,
      flags: {
        highTurns: usage.turns > opts.settings.highTurnsThreshold,
        repeatedDispatch: ds.length > 1,
        cycleWarning: isCycleTarget
      }
    }
  })

  const nodeById = new Map(nodes.map((n) => [n.id, n]))
  const edges = edgesRaw.map(([from, to]) => {
    const u = nodeById.get(from)
    const v = nodeById.get(to)
    let kind: StepEdgeKind = 'normal'
    if (u?.status === 'failed') kind = 'failed'
    else if (v?.category === 'sync_wave' || v?.category === 'isolated_wave') kind = 'sync'
    else if (v?.isRework) kind = 'rework'
    else if (v?.category === 'core_review' || v?.category === 'core_accept') kind = 'review'
    return {
      from,
      to,
      kind,
      ...(topo.cycleEdges.has(`${from}->${to}`) ? { isCycle: true } : {})
    }
  })

  const emptyReason =
    nodes.length > 0
      ? null
      : opts.scope === 'current'
        ? availableHistoryRuns.length > 0
          ? '当前活跃 Run 尚无该子任务的执行步骤，可一键切换查看历史 Run 步骤'
          : '当前 Run 暂无执行步骤'
        : '所选历史 Run 暂无匹配该子任务的执行步骤'

  return {
    specKey: opts.specKey,
    scope: opts.scope,
    runIds: targetRunIds,
    activeRunId: slot && targetRunIds.length !== 1 ? null : targetRunIds[0] ?? null,
    availableHistoryRuns,
    issueNumber: opts.issueNumber,
    nodes,
    edges,
    externalIn: [...extInMap.entries()].slice(0, 8).map(([id, rec]) => ({
      id,
      runId: rec.task.runId,
      title: rec.task.title,
      targetIds: [...rec.targets]
    })),
    externalOut: [...extOutMap.entries()].slice(0, 8).map(([id, rec]) => ({
      id,
      runId: rec.task.runId,
      title: rec.task.title,
      sourceIds: [...rec.sources]
    })),
    hasCycle: topo.hasCycle,
    emptyReason
  }
}

export function computeSyncPatch(
  prev: DashboardPayload | null,
  next: DashboardPayload,
  rev: number
): SyncPatchEvent {
  if (!prev || prev.mode !== next.mode || prev.botName !== next.botName || prev.specs.length !== next.specs.length) {
    return { rev, freshness: next.freshness, reloadRequired: true }
  }

  const prevSpecs = new Map(prev.specs.map(s => [s.specKey, s]))
  const prevNodes = new Map<string, SubTaskNode>()
  for (const s of prev.specs) {
    for (const n of s.nodes) prevNodes.set(`${s.specKey}::${n.id}`, n)
  }

  const changedNodes: SyncPatchNodeUpdate[] = []
  for (const s of next.specs) {
    const before = prevSpecs.get(s.specKey)
    if (!before || before.nodes.length !== s.nodes.length || before.currentRunId !== s.currentRunId ||
        JSON.stringify(before.historicalRunIds) !== JSON.stringify(s.historicalRunIds)) {
      return { rev, freshness: next.freshness, reloadRequired: true }
    }
    for (const n of s.nodes) {
      const old = prevNodes.get(`${s.specKey}::${n.id}`)
      if (!old) {
        return { rev, freshness: next.freshness, reloadRequired: true }
      }
      if (
        (n.isSpecLevelSlot && (
          old.title !== n.title ||
          old.reworkCount !== n.reworkCount ||
          old.pendingCount !== n.pendingCount ||
          old.maxTurns !== n.maxTurns ||
          JSON.stringify(old.taskIds) !== JSON.stringify(n.taskIds) ||
          JSON.stringify({ ...old.time, asOf: undefined }) !== JSON.stringify({ ...n.time, asOf: undefined })
        )) ||
        old.tokens.dispatchCountCurrent !== n.tokens.dispatchCountCurrent ||
        old.tokens.dispatchCountTotal !== n.tokens.dispatchCountTotal ||
        old.status !== n.status ||
        old.localState !== n.localState ||
        old.agentState !== n.agentState ||
        old.workspaceId !== n.workspaceId ||
        old.terminalId !== n.terminalId ||
        old.currentStepCount !== n.currentStepCount ||
        old.historyStepCount !== n.historyStepCount ||
        old.tokens.currentRun.total !== n.tokens.currentRun.total ||
        old.tokens.historicalTotal.total !== n.tokens.historicalTotal.total ||
        old.flags.prConflict !== n.flags.prConflict ||
        old.flags.headDiff !== n.flags.headDiff ||
        old.flags.waitingHuman !== n.flags.waitingHuman
      ) {
        changedNodes.push({
          specKey: s.specKey,
          nodeId: n.id,
          status: n.status,
          localState: n.localState,
          agentState: n.agentState,
          workspaceId: n.workspaceId,
          terminalId: n.terminalId,
          flags: n.flags,
          currentStepCount: n.currentStepCount,
          historyStepCount: n.historyStepCount,
          tokens: n.tokens,
          time: n.time,
          ...(n.isSpecLevelSlot ? {
            title: n.title,
            taskIds: n.taskIds,
            reworkCount: n.reworkCount,
            pendingCount: n.pendingCount,
            maxTurns: n.maxTurns
          } : {})
        })
      }
    }
  }

  const patch: SyncPatchEvent = {
    rev,
    freshness: next.freshness,
    summary: next.summary,
    changedNodes,
    changedAlerts: next.alerts
  }
  const bytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
  if (bytes > SYNC_PATCH_SAFE_BYTES) {
    return { rev, freshness: next.freshness, reloadRequired: true }
  }
  return patch
}
