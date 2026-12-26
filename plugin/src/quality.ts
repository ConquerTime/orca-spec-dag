// Delivery quality for a requirement: first-pass acceptance stays separate from
// final state, confirmed fixes and reopen evidence. Only units whose first
// acceptance result is verifiable enter the first-pass denominator.

import type { GhRepoGraph } from './githubSync.ts'
import { sanitizeText, type LocalDispatchRecord, type LocalRunsBundle, type LocalTaskRecord } from './localOrchestration.ts'
import { classifyStep, compileReworkRegex, extractRoleFromTitle, matchTaskToSubIssues, type StepClassification } from './projection.ts'
import type {
  DeliveryUnitQuality,
  NodeStatus,
  PluginSettings,
  QualityFirstPass,
  QualityFirstResult,
  QualityReopenState,
  QualityStepItem,
  QualitySummary,
  QualityTestState,
  RequirementQuality,
  SpecSwimlane
} from './protocol.ts'
import { normalizeDispatchTime, toTimedDispatchInput, unionSeconds } from './timeStats.ts'
import type { TokenCollectionResult } from './tokenTailer.ts'

const round1 = (v: number): number => Math.round(v * 10) / 10
const QUALITY_NOTE = '仅首轮验收结果可确认的业务单元进入一次通过率分母；未验收与历史缺失单列，后续关闭或修复不改写首次结果。'

export type QualityBuildInput = {
  lane: SpecSwimlane
  tasks: LocalTaskRecord[]
  bundle: LocalRunsBundle
  tokenResult?: TokenCollectionResult
  ghGraph: GhRepoGraph | null
  settings: PluginSettings
}

function parseIsoSec(value: string | null | undefined): number | null {
  if (!value) return null
  const s = String(value).trim()
  if (!s) return null
  const ms = Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z')
  return Number.isFinite(ms) ? ms / 1000 : null
}

function isTerminalStatus(status: string): boolean {
  const s = status.trim().toLowerCase()
  return s === 'completed' || s === 'complete' || s === 'done' || s === 'success' || s === 'succeeded' || s === 'failed' || s === 'error' || s === 'cancelled' || s === 'canceled'
}

function isPassedStatus(status: string): boolean {
  const s = status.trim().toLowerCase()
  return s === 'completed' || s === 'complete' || s === 'done' || s === 'success' || s === 'succeeded'
}

function isFailedStatus(status: string): boolean {
  const s = status.trim().toLowerCase()
  return s === 'failed' || s === 'error' || s === 'cancelled' || s === 'canceled'
}

function isAcceptTask(task: LocalTaskRecord): boolean {
  const role = (extractRoleFromTitle(task.title) ?? '').toLowerCase()
  return role === 'accept' || /@accept\b|验收/i.test(task.title)
}

function isReviewTask(task: LocalTaskRecord): boolean {
  const role = (extractRoleFromTitle(task.title) ?? '').toLowerCase()
  if (role === 'review') return true
  if (isAcceptTask(task)) return false
  return /@review\b|审查|复审/i.test(task.title)
}

function isTestTask(task: LocalTaskRecord): boolean {
  const role = (extractRoleFromTitle(task.title) ?? '').toLowerCase()
  return role === 'test' || /@test\b|测试/i.test(task.title)
}

function dispatchTimeSec(d: LocalDispatchRecord, fallback: number | null): number | null {
  const norm = normalizeDispatchTime(toTimedDispatchInput(d, false), Date.now() / 1000)
  if (norm.start !== null && norm.end !== null) return norm.end
  if (d.endTs !== null && Number.isFinite(d.endTs)) return d.endTs
  if (d.startTs !== null && Number.isFinite(d.startTs)) return d.startTs
  return fallback
}

function taskAnchorSec(task: LocalTaskRecord, dispatches: LocalDispatchRecord[]): number {
  const dispatchStarts = dispatches
    .map((d) => (d.startTs !== null && Number.isFinite(d.startTs) ? d.startTs : null))
    .filter((x): x is number => x !== null)
  if (dispatchStarts.length > 0) return Math.min(...dispatchStarts)
  return parseIsoSec(task.createdAt) ?? parseIsoSec(task.completedAt) ?? Number.POSITIVE_INFINITY
}

function taskCompletionSec(task: LocalTaskRecord, dispatches: LocalDispatchRecord[]): number | null {
  if (task.completedAt) {
    const parsed = parseIsoSec(task.completedAt)
    if (parsed !== null) return parsed
  }
  const ends = dispatches
    .map((d) => (d.endTs !== null && Number.isFinite(d.endTs) ? d.endTs : null))
    .filter((x): x is number => x !== null)
  return ends.length > 0 ? Math.max(...ends) : null
}

export function mapNodeTasks(
  lane: SpecSwimlane,
  tasks: LocalTaskRecord[],
  bundle: LocalRunsBundle,
  ghGraph: GhRepoGraph | null
): Map<string, LocalTaskRecord[]> {
  const nodeTasks = new Map<string, LocalTaskRecord[]>()
  const isRunLane = lane.specKey.startsWith('run:')
  const parentGraph =
    !isRunLane && lane.parentIssueNumber !== null && ghGraph ? (ghGraph.parents[String(lane.parentIssueNumber)] ?? null) : null
  const subIssueNums = new Set((parentGraph?.subIssues ?? []).map((s) => s.number))
  const prToSubIssues = new Map<number, number[]>()
  for (const sub of parentGraph?.subIssues ?? []) {
    for (const pr of sub.linkedPrs) {
      const arr = prToSubIssues.get(pr.number) ?? []
      if (!arr.includes(sub.number)) arr.push(sub.number)
      prToSubIssues.set(pr.number, arr)
    }
  }
  if (isRunLane || subIssueNums.size === 0) {
    for (const n of lane.nodes) {
      nodeTasks.set(
        n.id,
        tasks.filter((t) => t.id === n.id)
      )
    }
    return nodeTasks
  }
  const hitsByTask = new Map<string, number[]>()
  for (const t of tasks) {
    const ds = bundle.dispatchesByTask.get(t.id) ?? []
    hitsByTask.set(t.id, matchTaskToSubIssues(t, ds, subIssueNums, prToSubIssues, lane.parentIssueNumber))
  }
  for (const n of lane.nodes) {
    if (n.issueNumber !== null) {
      nodeTasks.set(
        n.id,
        tasks.filter((t) => hitsByTask.get(t.id)?.includes(n.issueNumber as number))
      )
    } else if (n.isSpecLevelSlot) {
      nodeTasks.set(
        n.id,
        tasks.filter((t) => (hitsByTask.get(t.id)?.length ?? 0) === 0)
      )
    } else {
      nodeTasks.set(
        n.id,
        tasks.filter((t) => t.id === n.id)
      )
    }
  }
  return nodeTasks
}

function buildUnitQuality(opts: {
  nodeId: string
  label: string
  issueNumber: number | null
  finalState: NodeStatus
  githubState: 'OPEN' | 'CLOSED' | null
  prs: SpecSwimlane['nodes'][number]['prs']
  tasks: LocalTaskRecord[]
  classByTask: Map<string, StepClassification>
  bundle: LocalRunsBundle
  nowSec: number
}): DeliveryUnitQuality {
  const { tasks } = opts
  const allDispatchIds = new Set<string>()
  const allFixItems: Array<QualityStepItem & { startSec: number | null; endSec: number | null; intervals: Array<{ start: number; end: number }> }> = []
  const failedDispatchTimes: number[] = []

  for (const t of tasks) {
    const ds = opts.bundle.dispatchesByTask.get(t.id) ?? []
    const cls = opts.classByTask.get(t.id)
    const dcById = new Map((cls?.dispatchClasses ?? []).map((c) => [c.dispatchId, c]))
    let hadReworkDispatch = false
    for (const d of ds) {
      if (d.dispatchId) allDispatchIds.add(d.dispatchId)
      const dc = dcById.get(d.dispatchId)
      const norm = normalizeDispatchTime(toTimedDispatchInput(d, Boolean(dc?.isRework), dc?.workload), opts.nowSec)
      if (dc?.isRework) {
        hadReworkDispatch = true
        const startSec = norm.start !== null ? norm.start : parseIsoSec(d.dispatchedAt)
        const endSec = norm.end !== null ? norm.end : parseIsoSec(d.completedAt)
        allFixItems.push({
          ref: d.dispatchId || `${t.id}:fix`,
          kind: 'fix',
          title: sanitizeText(t.title, 120),
          status: d.status,
          at: endSec !== null ? Math.round(endSec) : startSec !== null ? Math.round(startSec) : null,
          basis: dc.reason,
          startSec,
          endSec,
          intervals: startSec !== null && endSec !== null && endSec > startSec ? [{ start: startSec, end: endSec }] : []
        })
      }
      if (d.status === 'failed' && !isAcceptTask(t)) {
        const at = dispatchTimeSec(d, taskCompletionSec(t, ds))
        if (at !== null) failedDispatchTimes.push(at)
      }
    }
    if (cls?.isRework && !hadReworkDispatch) {
      const at = taskCompletionSec(t, ds)
      allFixItems.push({
        ref: `${t.id}:fix`,
        kind: 'fix',
        title: sanitizeText(t.title, 120),
        status: t.status,
        at: at !== null ? Math.round(at) : null,
        basis: cls.basis,
        startSec: parseIsoSec(t.createdAt),
        endSec: at,
        intervals: []
      })
    }
  }

  const acceptTasks = tasks.filter(isAcceptTask).sort((a, b) => {
    const ta = taskAnchorSec(a, opts.bundle.dispatchesByTask.get(a.id) ?? [])
    const tb = taskAnchorSec(b, opts.bundle.dispatchesByTask.get(b.id) ?? [])
    if (ta !== tb) return ta - tb
    return a.id.localeCompare(b.id)
  })
  const firstAccept = acceptTasks[0] ?? null
  let firstResult: QualityFirstResult
  let firstResultAt: number | null = null
  let firstResultEvidence: string | null = null
  if (firstAccept) {
    const ds = opts.bundle.dispatchesByTask.get(firstAccept.id) ?? []
    firstResultAt = taskCompletionSec(firstAccept, ds)
    firstResultEvidence = `验收任务「${sanitizeText(firstAccept.title, 120)}」状态 ${firstAccept.status}`
    if (isFailedStatus(firstAccept.status)) firstResult = 'failed'
    else if (isPassedStatus(firstAccept.status) && isTerminalStatus(firstAccept.status)) firstResult = 'passed'
    else firstResult = 'unaccepted'
  } else if (opts.finalState === 'completed') {
    firstResult = 'missing'
  } else {
    firstResult = 'unaccepted'
  }

  const countedInDenominator = firstResult === 'passed' || firstResult === 'failed'
  const excludedReason =
    firstResult === 'missing'
      ? '历史缺失：已完成但缺少验收记录'
      : firstResult === 'unaccepted'
        ? '未验收'
        : null

  const acceptanceAt = firstResult === 'passed' || firstResult === 'failed' ? firstResultAt : null
  const isBeforeAcceptance = (sec: number | null): boolean => {
    if (sec === null || acceptanceAt === null) return false
    return sec <= acceptanceAt
  }
  const priorFixes = acceptanceAt === null ? 0 : allFixItems.filter((f) => isBeforeAcceptance(f.startSec ?? f.endSec)).length
  const fixesAfterAcceptance = acceptanceAt === null ? 0 : allFixItems.filter((f) => !isBeforeAcceptance(f.startSec ?? f.endSec)).length
  const priorFailed = acceptanceAt === null ? false : failedDispatchTimes.some((t) => t <= acceptanceAt)

  let firstPass: QualityFirstPass
  let firstPassReason: string
  if (!countedInDenominator) {
    firstPass = 'excluded'
    firstPassReason = excludedReason || '未进入一次通过率分母'
  } else if (firstResult === 'failed') {
    firstPass = 'failed_first'
    firstPassReason = '首轮验收未通过'
  } else if (priorFixes > 0 || priorFailed) {
    firstPass = 'not_first_pass'
    firstPassReason = priorFixes > 0 ? '首轮验收通过前已有确认修复' : '首轮验收通过前已有失败重试/失败派发'
  } else {
    firstPass = 'passed'
    firstPassReason = '首轮验收直接通过，且通过前无确认修复或失败重试'
  }
  const countedInNumerator = firstPass === 'passed'

  const testTasks = tasks.filter(isTestTask)
  const testItems: QualityStepItem[] = testTasks.map((t) => {
    const ds = opts.bundle.dispatchesByTask.get(t.id) ?? []
    const at = taskCompletionSec(t, ds)
    return {
      ref: t.id,
      kind: 'test',
      title: sanitizeText(t.title, 120),
      status: t.status,
      at: at !== null ? Math.round(at) : null,
      basis: `测试任务状态 ${t.status}`
    }
  })
  const checkStates = opts.prs.map((p) => p.checkState).filter((x): x is string => Boolean(x))
  for (const pr of opts.prs) {
    if (!pr.checkState) continue
    testItems.push({
      ref: `pr-${pr.number}`,
      kind: 'test',
      title: `PR #${pr.number} 检查`,
      status: pr.checkState,
      at: null,
      basis: `GitHub 状态检查 ${pr.checkState}`
    })
  }
  let testState: QualityTestState
  if (testTasks.length > 0) {
    if (testTasks.some((t) => isFailedStatus(t.status))) testState = 'failed'
    else if (testTasks.every((t) => isPassedStatus(t.status))) testState = 'passed'
    else testState = 'unknown'
  } else if (checkStates.length > 0) {
    const upper = checkStates.map((s) => s.toUpperCase())
    if (upper.some((s) => s === 'FAILURE' || s === 'ERROR')) testState = 'failed'
    else if (upper.some((s) => s === 'SUCCESS')) testState = 'passed'
    else testState = 'unknown'
  } else {
    testState = 'none'
  }

  const reviewTasks = tasks.filter(isReviewTask)
  const reviewItems: QualityStepItem[] = reviewTasks.map((t) => {
    const ds = opts.bundle.dispatchesByTask.get(t.id) ?? []
    const at = taskCompletionSec(t, ds)
    return {
      ref: t.id,
      kind: 'review',
      title: sanitizeText(t.title, 120),
      status: t.status,
      at: at !== null ? Math.round(at) : null,
      basis: '独立审查/复审记录'
    }
  })

  const fixItems: QualityStepItem[] = allFixItems.map(({ startSec: _s, endSec: _e, intervals: _i, ...item }) => item)
  const reworkIntervals = allFixItems.flatMap((f) => f.intervals)
  const reworkSec = reworkIntervals.length > 0 ? Math.round(unionSeconds(reworkIntervals)) : null
  const reopenNote =
    fixesAfterAcceptance > 0
      ? `缺少重开事件记录，无法确认是否重新打开；验收后有后续修复 ${fixesAfterAcceptance} 次`
      : '缺少重开事件记录，无法确认是否重新打开'

  return {
    nodeId: opts.nodeId,
    label: sanitizeText(opts.label, 160),
    issueNumber: opts.issueNumber,
    finalState: opts.finalState,
    githubState: opts.githubState,
    firstResult,
    firstResultAt: firstResultAt !== null ? Math.round(firstResultAt) : null,
    firstResultEvidence,
    firstPass,
    firstPassReason,
    countedInDenominator,
    countedInNumerator,
    excludedReason,
    fixes: fixItems.length,
    fixesAfterAcceptance,
    fixItems,
    testState,
    testItems,
    reviewRounds: reviewTasks.length,
    reviewItems,
    reopened: 'unknown',
    reopenNote,
    reworkDispatches: fixItems.filter((f) => !f.ref.endsWith(':fix')).length,
    reworkSec
  }
}

export function summarizeQualityUnits(units: DeliveryUnitQuality[]): QualitySummary {
  let denominator = 0
  let numerator = 0
  let unacceptedCount = 0
  let missingAcceptanceCount = 0
  let fixes = 0
  let fixesAfterAcceptance = 0
  let reviewRounds = 0
  let reopenUnknown = 0
  let reopenRecorded = 0
  const tests = { passed: 0, failed: 0, unknown: 0, none: 0 }
  for (const u of units) {
    if (u.countedInDenominator) denominator++
    if (u.countedInNumerator) numerator++
    if (u.firstResult === 'unaccepted') unacceptedCount++
    if (u.firstResult === 'missing') missingAcceptanceCount++
    fixes += u.fixes
    fixesAfterAcceptance += u.fixesAfterAcceptance
    reviewRounds += u.reviewRounds
    tests[u.testState]++
    if (u.reopened === 'unknown') reopenUnknown++
    else if (u.reopened === 'reopened') reopenRecorded++
  }
  return {
    unitCount: units.length,
    denominator,
    numerator,
    firstPassPct: denominator > 0 ? round1((numerator / denominator) * 100) : null,
    unacceptedCount,
    missingAcceptanceCount,
    fixes,
    fixesAfterAcceptance,
    reviewRounds,
    tests,
    reopenUnknown,
    reopenRecorded,
    note: QUALITY_NOTE
  }
}

export function aggregateQualitySummaries(list: QualitySummary[]): QualitySummary {
  let denominator = 0
  let numerator = 0
  let unitCount = 0
  let unacceptedCount = 0
  let missingAcceptanceCount = 0
  let fixes = 0
  let fixesAfterAcceptance = 0
  let reviewRounds = 0
  let reopenUnknown = 0
  let reopenRecorded = 0
  const tests = { passed: 0, failed: 0, unknown: 0, none: 0 }
  for (const s of list) {
    denominator += s.denominator
    numerator += s.numerator
    unitCount += s.unitCount
    unacceptedCount += s.unacceptedCount
    missingAcceptanceCount += s.missingAcceptanceCount
    fixes += s.fixes
    fixesAfterAcceptance += s.fixesAfterAcceptance
    reviewRounds += s.reviewRounds
    reopenUnknown += s.reopenUnknown
    reopenRecorded += s.reopenRecorded
    tests.passed += s.tests.passed
    tests.failed += s.tests.failed
    tests.unknown += s.tests.unknown
    tests.none += s.tests.none
  }
  return {
    unitCount,
    denominator,
    numerator,
    firstPassPct: denominator > 0 ? round1((numerator / denominator) * 100) : null,
    unacceptedCount,
    missingAcceptanceCount,
    fixes,
    fixesAfterAcceptance,
    reviewRounds,
    tests,
    reopenUnknown,
    reopenRecorded,
    note: QUALITY_NOTE
  }
}

function aggregateFinalState(nodes: SpecSwimlane['nodes']): NodeStatus {
  if (nodes.length === 0) return 'pending'
  if (nodes.some((n) => n.status === 'failed')) return 'failed'
  if (nodes.some((n) => n.status === 'blocked')) return 'blocked'
  if (nodes.every((n) => n.status === 'completed')) return 'completed'
  if (nodes.some((n) => n.status === 'in_progress')) return 'in_progress'
  if (nodes.some((n) => n.status === 'ready')) return 'ready'
  return 'pending'
}

export type TaskQualityProjection = {
  unitKey: string
  firstResult: QualityFirstResult
  firstPass: QualityFirstPass
  reopened: QualityReopenState
  reopenNote: string
}

/** Map each task (`runId::taskId`) to the delivery-unit quality it belongs to. */
export function projectTaskQuality(input: QualityBuildInput): Map<string, TaskQualityProjection> {
  const quality = computeRequirementQuality(input)
  const out = new Map<string, TaskQualityProjection>()
  const unitNodes = input.lane.nodes.filter((n) => !n.isSpecLevelSlot)
  const hasSubIssueNodes = unitNodes.some((n) => n.issueNumber !== null)
  const unitByNode = new Map(quality.units.map((u) => [u.nodeId, u]))
  const attach = (tasks: LocalTaskRecord[], nodeId: string): void => {
    const unit = unitByNode.get(nodeId)
    if (!unit) return
    for (const t of tasks) {
      out.set(`${t.runId}::${t.id}`, {
        unitKey: `${input.lane.specKey}::${unit.nodeId}`,
        firstResult: unit.firstResult,
        firstPass: unit.firstPass,
        reopened: unit.reopened,
        reopenNote: unit.reopenNote
      })
    }
  }
  if (hasSubIssueNodes) {
    const nodeTasks = mapNodeTasks(input.lane, input.tasks, input.bundle, input.ghGraph)
    for (const [nodeId, list] of nodeTasks) attach(list, nodeId)
  } else {
    const unit = quality.units[0]
    if (unit) attach(input.tasks, unit.nodeId)
  }
  return out
}

export function computeRequirementQuality(input: QualityBuildInput): RequirementQuality {
  const reworkRegex = compileReworkRegex(input.settings.reworkPattern)
  const classByTask = new Map<string, StepClassification>()
  for (const t of input.tasks) {
    const ds = input.bundle.dispatchesByTask.get(t.id) ?? []
    const turnsByDispatch = new Map<string, number>()
    let turns = 0
    for (const d of ds) {
      const metric = input.tokenResult?.byDispatch.get(d.dispatchId)
      if (!metric) continue
      turnsByDispatch.set(d.dispatchId, metric.usage.turns)
      turns += metric.usage.turns
    }
    classByTask.set(
      t.id,
      classifyStep({
        title: t.title,
        status: t.status,
        dispatches: ds,
        turns,
        turnsByDispatch,
        reworkRegex,
        highTurnsThreshold: input.settings.highTurnsThreshold
      })
    )
  }

  const nowSec = input.lane.durationMetrics?.asOf ?? Date.now() / 1000
  const unitNodes = input.lane.nodes.filter((n) => !n.isSpecLevelSlot)
  const hasSubIssueNodes = unitNodes.some((n) => n.issueNumber !== null)
  const units: DeliveryUnitQuality[] = []
  if (hasSubIssueNodes) {
    const nodeTasks = mapNodeTasks(input.lane, input.tasks, input.bundle, input.ghGraph)
    for (const node of unitNodes) {
      units.push(
        buildUnitQuality({
          nodeId: node.id,
          label: node.title,
          issueNumber: node.issueNumber,
          finalState: node.status,
          githubState: node.githubState,
          prs: node.prs,
          tasks: nodeTasks.get(node.id) ?? [],
          classByTask,
          bundle: input.bundle,
          nowSec
        })
      )
    }
  } else {
    units.push(
      buildUnitQuality({
        nodeId: 'spec',
        label: input.lane.title,
        issueNumber: input.lane.parentIssueNumber,
        finalState: aggregateFinalState(unitNodes),
        githubState: input.lane.parentIssueState,
        prs: unitNodes.flatMap((n) => n.prs),
        tasks: input.tasks,
        classByTask,
        bundle: input.bundle,
        nowSec
      })
    )
  }
  return { summary: summarizeQualityUnits(units), units }
}
