import { forSpec } from './attribution.ts'
// Timeline projection: project-level / single-Run execution-time overview.
// Reuses already-projected Spec swimlanes for row identity & status sovereignty,
// then attaches window-clipped timing metrics derived from local dispatch windows.

import { computeCoordinatorLedger } from './coordinatorUsage.ts'
import type { GhRepoGraph } from './githubSync.ts'
import type { LocalDispatchRecord, LocalRunsBundle, LocalTaskRecord } from './localOrchestration.ts'
import { classifyStep, compileReworkRegex, matchTaskToSubIssues, type StepClassification } from './projection.ts'
import type {
  DashboardPayload,
  DispatchClassification,
  DispatchWorkload,
  NodeStatus,
  PluginSettings,
  StepCategory,
  TimeMetrics,
  TimelineDispatch,
  TimelineLane,
  TimelineNode,
  TimelinePayload,
  TimelineRange,
  TimelineSummary,
  TimelineTask
} from './protocol.ts'
import type { TokenCollectionResult } from './tokenTailer.ts'
import { computeTimelineTokenUsage } from './tokenUsage.ts'
import {
  clippedActiveSegments,
  computeRequirementDurations,
  computeTimeMetrics,
  mergeRanges,
  normalizeDispatchTime,
  toTimedDispatchInput,
  type TimedDispatchInput,
  type TimeRange
} from './timeStats.ts'
import { round1 } from './stats.mjs'

export type TimelineProjectionOpts = {
  dashboard: DashboardPayload
  bundle: LocalRunsBundle
  tokenResult: TokenCollectionResult
  ghGraph: GhRepoGraph | null
  settings: PluginSettings
  range: TimelineRange
  runId?: string | null
  nowSec?: number
}

function toNodeStatus(raw: string): NodeStatus {
  if (raw === 'completed') return 'completed'
  if (raw === 'failed') return 'failed'
  if (raw === 'dispatched' || raw === 'in_progress') return 'in_progress'
  if (raw === 'ready') return 'ready'
  if (raw === 'blocked') return 'blocked'
  return 'pending'
}

function dispatchStart(d: LocalDispatchRecord): number {
  return d.startTs !== null && Number.isFinite(d.startTs) ? d.startTs : Number.POSITIVE_INFINITY
}

export function projectTimeline(opts: TimelineProjectionOpts): TimelinePayload {
  const nowSec = Math.round(opts.nowSec ?? Date.now() / 1000)
  const range = opts.range
  const windowStart =
    range === '1h'
      ? nowSec - 3600
      : range === '7d'
        ? nowSec - 7 * 86400
        : range === '30d'
          ? nowSec - 30 * 86400
          : null
  const windowEnd = range === 'all' ? null : nowSec
  const reworkRegex = compileReworkRegex(opts.settings.reworkPattern)

  const taskClassCache = new Map<string, StepClassification>()
  const classByDispatch = new Map<string, DispatchClassification>()
  const classifyTask = (t: LocalTaskRecord, dispatches: LocalDispatchRecord[]): StepClassification => {
    const key = `${t.runId}::${t.id}`
    const cached = taskClassCache.get(key)
    if (cached) return cached
    const turnsByDispatch = new Map<string, number>()
    let turns = 0
    for (const d of dispatches) {
      const m = opts.tokenResult.byDispatch.get(d.dispatchId)
      if (m) {
        turnsByDispatch.set(d.dispatchId, m.usage.turns)
        turns += m.usage.turns
      }
    }
    const cls = classifyStep({
      title: t.title,
      status: t.status,
      dispatches,
      turns,
      turnsByDispatch,
      reworkRegex,
      highTurnsThreshold: opts.settings.highTurnsThreshold
    })
    taskClassCache.set(key, cls)
    for (const c of cls.dispatchClasses) {
      if (c.dispatchId) classByDispatch.set(c.dispatchId, c)
    }
    return cls
  }

  const allScopeDispatches = new Map<string, LocalDispatchRecord>()
  const allScopeRunIds = new Set<string>()
  const dispatchWorkload = (dispatchId: string): DispatchWorkload =>
    classByDispatch.get(dispatchId)?.workload ?? 'unknown'
  const tasksByKey: Record<string, TimelineTask> = {}
  const lanes: TimelineLane[] = []
  const completions: number[] = []
  const cycles: number[] = []
  let totalNodeCount = 0

  for (const lane of opts.dashboard.specs) {
    const bundle = forSpec(opts.bundle, lane.specKey)
    taskClassCache.clear()
    const isRunLane = lane.specKey.startsWith('run:')
    const laneRunIds = isRunLane
      ? (lane.currentRunId ? [lane.currentRunId] : [])
      : [lane.currentRunId, ...lane.historicalRunIds].filter((x): x is string => Boolean(x))
    for (const rid of laneRunIds) allScopeRunIds.add(rid)

    const laneTasks: LocalTaskRecord[] = []
    const laneDispatches: LocalDispatchRecord[] = []
    for (const rid of laneRunIds) {
      laneTasks.push(...(bundle.tasksByRun.get(rid) ?? []))
      laneDispatches.push(...(bundle.dispatchesByRun.get(rid) ?? []))
    }

    // Classify every task in scope (including hidden historical tasks) so rework status is consistent.
    for (const t of laneTasks) {
      const ds = bundle.dispatchesByTask.get(t.id) ?? []
      classifyTask(t, ds)
    }

    for (const d of laneDispatches) {
      if (!d.dispatchId || allScopeDispatches.has(d.dispatchId)) continue
      allScopeDispatches.set(d.dispatchId, d)
    }

    const laneInputs: TimedDispatchInput[] = dedupeInputs(
      laneDispatches.map((d) => {
        const w = dispatchWorkload(d.dispatchId)
        return toTimedDispatchInput(d, w === 'rework', w)
      })
    )
    const laneMetrics = compactMetrics(computeTimeMetrics(laneInputs, { nowSec, windowStart, windowEnd }))
    const laneSegments = clippedActiveSegments(laneInputs, { nowSec, windowStart, windowEnd })
    const laneDurations = computeRequirementDurations({
      scope: isRunLane ? 'run' : 'requirement',
      evidence: lane.timeEvidence,
      runCreatedAts: laneRunIds.map((rid) => bundle.runs.get(rid)?.createdAt ?? null),
      taskCompletedAts: laneTasks.map((t) => t.completedAt),
      dispatches: laneInputs,
      nowSec,
      windowStart,
      windowEnd
    })

    // Map lane tasks onto existing DAG node identities.
    const nodeTasks = new Map<string, LocalTaskRecord[]>()
    const parentGraph =
      !isRunLane && lane.parentIssueNumber !== null && opts.ghGraph
        ? (opts.ghGraph.parents[String(lane.parentIssueNumber)] ?? null)
        : null
    const subIssueNums = new Set((parentGraph?.subIssues ?? []).map((s) => s.number))
    const prToSubIssues = new Map<number, number[]>()
    for (const sub of parentGraph?.subIssues ?? []) {
      for (const pr of sub.linkedPrs) {
        const arr = prToSubIssues.get(pr.number) ?? []
        if (!arr.includes(sub.number)) arr.push(sub.number)
        prToSubIssues.set(pr.number, arr)
      }
    }

    if (isRunLane) {
      for (const n of lane.nodes) {
        nodeTasks.set(
          n.id,
          laneTasks.filter((t) => t.id === n.id)
        )
      }
    } else if (subIssueNums.size > 0) {
      const hitsByTask = new Map<string, number[]>()
      for (const t of laneTasks) {
        const ds = bundle.dispatchesByTask.get(t.id) ?? []
        hitsByTask.set(t.id, matchTaskToSubIssues(t, ds, subIssueNums, prToSubIssues, lane.parentIssueNumber))
      }
      for (const n of lane.nodes) {
        if (n.issueNumber !== null) {
          nodeTasks.set(
            n.id,
            laneTasks.filter((t) => hitsByTask.get(t.id)?.includes(n.issueNumber as number))
          )
        } else if (n.isSpecLevelSlot) {
          nodeTasks.set(
            n.id,
            laneTasks.filter((t) => (hitsByTask.get(t.id)?.length ?? 0) === 0)
          )
        } else {
          nodeTasks.set(
            n.id,
            laneTasks.filter((t) => t.id === n.id)
          )
        }
      }
    } else {
      for (const n of lane.nodes) {
        nodeTasks.set(
          n.id,
          laneTasks.filter((t) => t.id === n.id)
        )
      }
    }

    const nodes: TimelineNode[] = []
    for (const n of lane.nodes) {
      totalNodeCount++
      const tasksForNode = (nodeTasks.get(n.id) ?? []).slice().sort((a, b) => {
        const sa = earliestStart(bundle.dispatchesByTask.get(a.id) ?? [])
        const sb = earliestStart(bundle.dispatchesByTask.get(b.id) ?? [])
        if (sa !== sb) return sa - sb
        return a.id.localeCompare(b.id)
      })
      const nodeInputs: TimedDispatchInput[] = []
      const taskKeys: string[] = []

      for (const t of tasksForNode) {
        const ds = (bundle.dispatchesByTask.get(t.id) ?? [])
          .slice()
          .sort((a, b) => dispatchStart(a) - dispatchStart(b) || a.dispatchId.localeCompare(b.dispatchId))
        const cls = classifyTask(t, ds)
        const taskInputs = ds.map((d) => {
          const w = dispatchWorkload(d.dispatchId)
          return toTimedDispatchInput(d, w === 'rework', w)
        })
        nodeInputs.push(...taskInputs)
        const baseKey = `${t.runId}::${t.id}`
        const taskKey = tasksByKey[baseKey] && tasksByKey[baseKey].dispatches.some(x => !ds.some(d => d.dispatchId === x.id))
          ? baseKey + '::' + lane.specKey : baseKey
        taskKeys.push(taskKey)
        if (!tasksByKey[taskKey]) {
          const dispatches: TimelineDispatch[] = ds.map((d) => {
            const dc = classByDispatch.get(d.dispatchId)
            const w = dc?.workload ?? 'unknown'
            const norm = normalizeDispatchTime(toTimedDispatchInput(d, w === 'rework', w), nowSec)
            const metric = opts.tokenResult.byDispatch.get(d.dispatchId)
            const tokenUsage = computeTimelineTokenUsage(opts.tokenResult, {
              dispatchIds: [d.dispatchId],
              windowStart,
              windowEnd
            })
            return {
              id: d.dispatchId,
              start: norm.start !== null ? Math.round(norm.start) : null,
              end: norm.end !== null ? Math.round(norm.end) : null,
              ongoing: norm.ongoing,
              anomalous: norm.anomalous,
              invalid: norm.invalid,
              status: d.status,
              workload: w,
              isRework: Boolean(dc?.isRework),
              classificationReason: dc?.reason ?? '',
              signals: dc?.signals ?? [],
              tokensTotal: tokenUsage.bucket.total,
              turns: tokenUsage.bucket.turns,
              model: tokenUsage.bucket.primaryModel ?? metric?.model ?? d.dockModel ?? null,
              tokens: tokenUsage
            }
          })
          tasksByKey[taskKey] = {
            runId: t.runId,
            taskId: t.id,
            title: t.title,
            status: toNodeStatus(t.status),
            rawStatus: t.status,
            category: cls.category,
            isRework: cls.isRework,
            workload: cls.workload,
            classificationBasis: cls.basis,
            isCurrentRun: t.runId === lane.currentRunId,
            dispatches,
            tokens: computeTimelineTokenUsage(opts.tokenResult, {
              dispatchIds: dispatches.map((d) => d.id),
              windowStart,
              windowEnd
            })
          }
        }
      }

      const uniqNodeInputs = dedupeInputs(nodeInputs)
      const metrics = compactMetrics(computeTimeMetrics(uniqNodeInputs, { nowSec, windowStart, windowEnd }))
      const nodeTokens = computeTimelineTokenUsage(opts.tokenResult, {
        dispatchIds: uniqNodeInputs.map((i) => i.dispatchId).filter((id): id is string => Boolean(id)),
        windowStart,
        windowEnd
      })

      // Completed subtasks drive average cycle & daily completion strip.
      if (n.status === 'completed' && metrics.firstStart !== null && metrics.lastEnd !== null) {
        const completion = metrics.lastEnd
        const inWindow =
          (windowStart === null || completion >= windowStart) &&
          (windowEnd === null || completion <= windowEnd)
        if (inWindow) {
          completions.push(Math.round(completion))
          cycles.push(Math.max(0, completion - metrics.firstStart))
        }
      }

      nodes.push({
        id: n.id,
        specKey: lane.specKey,
        label: n.issueNumber !== null ? `#${n.issueNumber}` : n.isSpecLevelSlot ? '未归子票' : n.id.slice(0, 6),
        title: n.title,
        status: n.status,
        issueNumber: n.issueNumber,
        ...(n.isSpecLevelSlot ? { isSpecLevelSlot: true } : {}),
        metrics,
        taskKeys,
        tokens: nodeTokens
      })
    }

    const laneTokens = computeTimelineTokenUsage(opts.tokenResult, {
      dispatchIds: laneDispatches.map((d) => d.dispatchId),
      windowStart,
      windowEnd
    })
    const laneCoordinator = computeCoordinatorLedger(opts.tokenResult, {
      runIds: laneRunIds,
      mixedRuns: bundle.mixedRuns,
      workerTotal: laneTokens.bucket.total,
      windowStart,
      windowEnd,
      asOf: opts.dashboard.asOf ?? nowSec
    })
    lanes.push({
      specKey: lane.specKey,
      title: lane.title,
      shortLabel: lane.shortLabel,
      color: lane.color,
      parentIssueNumber: lane.parentIssueNumber,
      currentRunId: lane.currentRunId,
      metrics: laneMetrics,
      activeSegments: laneSegments,
      nodes,
      tokens: laneTokens,
      coordinator: laneCoordinator,
      ...(lane.timeEvidence !== undefined ? { timeEvidence: lane.timeEvidence } : {}),
      durations: laneDurations
    })
  }

  // Project-level summary over all unique dispatches in the selected scope.
  const summaryInputs = [...allScopeDispatches.values()].map((d) => {
    const w = dispatchWorkload(d.dispatchId)
    return toTimedDispatchInput(d, w === 'rework', w)
  })
  const normalized = summaryInputs.map((r) => normalizeDispatchTime(r, nowSec))
  const summaryMetrics = computeTimeMetrics(summaryInputs, { nowSec, windowStart, windowEnd })
  const activeSec = summaryMetrics.activeSec ?? 0
  const reworkSec = summaryMetrics.reworkSec ?? 0
  const reworkPct = summaryMetrics.reworkPct
  const dispatchSumSec = summaryMetrics.dispatchSumSec ?? 0
  const dispatchPeak = summaryMetrics.dispatchPeak
  const avgParallelism = summaryMetrics.avgParallelism
  const avgCycleSec = cycles.length > 0 ? round1(cycles.reduce((a, b) => a + b, 0) / cycles.length) : null

  const summary: TimelineSummary = {
    activeSec,
    peakConcurrency: dispatchPeak,
    dispatchSumSec,
    dispatchPeak,
    avgParallelism,
    avgCycleSec,
    reworkSec,
    reworkPct,
    normalSec: summaryMetrics.normalSec ?? 0,
    reviewSec: summaryMetrics.reviewSec ?? 0,
    syncSec: summaryMetrics.syncSec ?? 0,
    unknownSec: summaryMetrics.unknownSec ?? 0,
    completedCount: cycles.length,
    dispatchCount: allScopeDispatches.size,
    nodeCount: totalNodeCount,
    ongoingCount: normalized.filter((n) => n.ongoing).length
  }

  let startSec: number | null
  let endSec: number | null
  if (windowStart !== null && windowEnd !== null) {
    startSec = windowStart
    endSec = windowEnd
  } else {
    const allMetrics = computeTimeMetrics(summaryInputs, { nowSec })
    if (allMetrics.firstStart === null || allMetrics.lastEnd === null) {
      startSec = null
      endSec = null
    } else {
      startSec = Math.round(allMetrics.firstStart)
      endSec = allMetrics.lastEnd > allMetrics.firstStart ? Math.round(allMetrics.lastEnd) : startSec + 60
    }
  }

  const hasAnyNode = lanes.some((l) => l.nodes.length > 0)
  const hasAnyDispatch = allScopeDispatches.size > 0
  const emptyMessage =
    lanes.length === 0 || (!hasAnyNode && !hasAnyDispatch)
      ? opts.dashboard.emptyMessage || '当前项目暂无可用的本地执行时间数据'
      : null

  const projectTokens = computeTimelineTokenUsage(opts.tokenResult, {
    dispatchIds: allScopeDispatches.keys(),
    windowStart,
    windowEnd
  })
  const projectCoordinator = computeCoordinatorLedger(opts.tokenResult, {
    runIds: allScopeRunIds,
    workerTotal: projectTokens.bucket.total,
    windowStart,
    windowEnd,
    asOf: opts.dashboard.asOf ?? nowSec
  })
  return {
    range,
    runId: opts.runId ?? null,
    botName: opts.dashboard.botName,
    generatedAt: new Date(nowSec * 1000).toISOString(),
    nowSec,
    startSec,
    endSec,
    summary,
    completions: completions.slice().sort((a, b) => a - b),
    tasks: tasksByKey,
    lanes,
    tokens: projectTokens,
    coordinator: projectCoordinator,
    emptyMessage
  }
}

function compactMetrics(m: TimeMetrics): TimeMetrics {
  return {
    ...m,
    firstStart: m.firstStart !== null ? Math.round(m.firstStart) : null,
    lastEnd: m.lastEnd !== null ? Math.round(m.lastEnd) : null
  }
}

function dedupeInputs(inputs: TimedDispatchInput[]): TimedDispatchInput[] {
  const seen = new Set<string>()
  const out: TimedDispatchInput[] = []
  for (const inp of inputs) {
    if (inp.dispatchId) {
      if (seen.has(inp.dispatchId)) continue
      seen.add(inp.dispatchId)
    }
    out.push(inp)
  }
  return out
}

function earliestStart(dispatches: LocalDispatchRecord[]): number {
  let best = Number.POSITIVE_INFINITY
  for (const d of dispatches) {
    if (d.startTs !== null && Number.isFinite(d.startTs) && d.startTs < best) best = d.startTs
  }
  return best
}

// Exposed for tests / UI helpers that need merged active spans.
export function mergeTimelineRanges(ranges: TimeRange[]): TimeRange[] {
  return mergeRanges(ranges)
}
