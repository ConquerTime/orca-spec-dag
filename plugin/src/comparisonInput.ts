import { forSpec } from './attribution.ts'
// Worker-side comparison request input builder: turns dashboard/bundle/token context into the
// frozen task/dispatch/quality snapshot used by buildComparison (shared by Worker requests).

import type { GhRepoGraph } from './githubSync.ts'
import type { LocalRunsBundle } from './localOrchestration.ts'
import { classifyStep, compileReworkRegex } from './projection.ts'
import type { DashboardPayload, PluginSettings } from './protocol.ts'
import { projectTaskQuality } from './quality.ts'
import type { TokenCollectionResult } from './tokenTailer.ts'
import type { ComparisonTaskInput } from './comparison.mjs'

export type ComparisonTaskInputsResult = {
  tasks: ComparisonTaskInput[]
  pendingTokens: number
  pendingEvents: number
}

export function buildComparisonTaskInputs(opts: {
  dashboard: DashboardPayload
  bundle: LocalRunsBundle
  tokenResult: TokenCollectionResult
  ghGraph: GhRepoGraph | null
  settings: PluginSettings
}): ComparisonTaskInputsResult {
  const { dashboard, tokenResult, ghGraph, settings } = opts
  const reworkRegex = compileReworkRegex(settings.reworkPattern)
  const tasks: ComparisonTaskInput[] = []
  const seenTasks = new Set<string>()
  const scopeSessionIds = new Set<string>()
  for (const spec of dashboard.specs) {
    const bundle = forSpec(opts.bundle, spec.specKey)
    const runIds = [spec.currentRunId, ...spec.historicalRunIds].filter((x): x is string => Boolean(x))
    const specTasks = runIds.flatMap((rid) => bundle.tasksByRun.get(rid) ?? [])
    const qualityByTask = projectTaskQuality({
      lane: spec,
      tasks: specTasks,
      bundle,
      tokenResult,
      ghGraph,
      settings
    })
    for (const rid of runIds) {
      for (const task of bundle.tasksByRun.get(rid) ?? []) {
        if (!task.id) continue
        const taskKey = `${rid}::${task.id}`
        if (seenTasks.has(taskKey)) continue
        seenTasks.add(taskKey)
        const ds = (opts.bundle.dispatchesByTask.get(task.id) ?? []).filter(
          (d) => Boolean(d.dispatchId) && (!d.runId || d.runId === rid)
        )
        const turnsByDispatch = new Map<string, number>()
        let turns = 0
        for (const d of ds) {
          const metric = tokenResult.byDispatch.get(d.dispatchId)
          if (!metric) continue
          turnsByDispatch.set(d.dispatchId, metric.usage.turns)
          turns += metric.usage.turns
        }
        const cls = classifyStep({
          title: task.title,
          status: task.status,
          dispatches: ds,
          turns,
          turnsByDispatch,
          reworkRegex,
          highTurnsThreshold: settings.highTurnsThreshold
        })
        const dispatchClassById = new Map(cls.dispatchClasses.map((c) => [c.dispatchId, c]))
        const dispatches = ds.map((d) => {
          const metric = tokenResult.byDispatch.get(d.dispatchId)
          if (metric?.sessionId) scopeSessionIds.add(metric.sessionId)
          const dc = dispatchClassById.get(d.dispatchId)
          const tokenDetail: 'events' | 'summary_only' | 'missing' =
            !metric || metric.detail === 'missing' || metric.provenance === 'unknown_missing'
              ? 'missing'
              : metric.detail === 'summary_only' || !Array.isArray(metric.events)
                ? 'summary_only'
                : 'events'
          const tokenEvents =
            tokenDetail === 'events'
              ? (metric?.events ?? []).map((ev) => ({
                  key: ev.key ?? null,
                  t: ev.t,
                  input: ev.input,
                  output: ev.output,
                  cacheRead: ev.cacheRead,
                  cacheWrite: ev.cacheWrite
                }))
              : []
          return {
            dispatchId: d.dispatchId,
            startTs: d.startTs,
            endTs: d.endTs,
            status: d.status,
            model: metric?.model || metric?.usage?.primaryModel || d.dockModel || null,
            agent: metric?.provider && metric.provider !== 'unknown' ? metric.provider : null,
            isRework: Boolean(dc?.isRework),
            retryOrFollowUp: Boolean(d.retryOfDispatchId || d.followUpOfDispatchId),
            workload: dc?.workload ?? 'unknown',
            tokenDetail,
            tokenEvents,
            eventSessionKey: metric?.sessionId ?? null,
            summaryTotal: tokenDetail === 'summary_only' ? metric?.usage?.total ?? null : null
          }
        })
        const qp = qualityByTask.get(taskKey)
        tasks.push({
          taskKey,
          runId: rid,
          taskId: task.id,
          title: task.title || task.id,
          status: task.status,
          depsCount: task.deps.length,
          taskType: cls.category,
          isRework: cls.isRework,
          qualityUnit: qp
            ? {
                key: qp.unitKey,
                firstResult: qp.firstResult,
                firstPass: qp.firstPass,
                reopened: qp.reopened,
                reopenNote: qp.reopenNote
              }
            : null,
          dispatches,
          statsVersion: task.statsVersion ?? null
        })
      }
    }
  }
  let pendingTokens = 0
  let pendingEvents = 0
  const seenPending = new Set<string>()
  for (const ev of tokenResult.pending ?? []) {
    if (!scopeSessionIds.has(ev.sessionId)) continue
    const key = `${ev.sessionId}:${ev.key ?? ''}`
    if (seenPending.has(key)) continue
    seenPending.add(key)
    pendingTokens += ev.input + ev.output + ev.cacheRead + ev.cacheWrite
    pendingEvents++
  }
  return { tasks, pendingTokens, pendingEvents }
}
