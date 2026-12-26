// Peer historical baseline over same-project, same-task-type tasks. Pure local facts:
// absolute confirmed tokens and deviation from the peer median are separate rankings.
// Pending (unattributed) usage is never folded into confirmed tokens or baseline stats.

import { sanitizeText, type LocalDispatchRecord, type LocalTaskRecord } from './localOrchestration.ts'
import type {
  PeerBaselineGroup,
  PeerBenchmarkLimitKind,
  PeerBenchmarkRankItem,
  PeerBenchmarkRanking,
  PeerBenchmarkSample,
  PeerBenchmarksPayload,
  PeerSampleExclusion,
  StepCategory
} from './protocol.ts'
import { normalizeDispatchTime, toTimedDispatchInput } from './timeStats.ts'
import type { TokenCollectionResult } from './tokenTailer.ts'
import { computeTimelineTokenUsage } from './tokenUsage.ts'

export const PEER_BENCHMARK_STATS_VERSION = 'peer-baseline-2026-12.v1'
export const PEER_BENCHMARK_MIN_SAMPLES = 3
export const PEER_REQUIRED_COMPLETION = 'completed'

export const PEER_TASK_TYPE_LABELS: Record<StepCategory, string> = {
  core_dev: '核心开发',
  core_review: '核心审查',
  core_accept: '验收',
  rework_fix: '返工修复',
  rework_review: '返工复审',
  sync_wave: '同步合流',
  isolated_wave: '隔离并行',
  cross_check: '核对盘点',
  unclassified: '未分类'
}

const round1 = (v: number): number => Math.round(v * 10) / 10

export type PeerBenchmarkTaskInput = {
  specKey: string | null
  specLabel: string | null
  runId: string
  task: LocalTaskRecord
  dispatches: LocalDispatchRecord[]
  taskType: StepCategory
}

export type PeerBenchmarkBuildInput = {
  projectKey: string | null
  projectLabel: string
  rangeLabel: string
  tasks: PeerBenchmarkTaskInput[]
  tokenResult: TokenCollectionResult
  windowStart: number | null
  windowEnd: number | null
  nowSec: number
  minSamples?: number
  statsVersion?: string
  pendingTokens: number
  pendingEvents: number
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  const raw = s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid]
  return round1(raw)
}

/** P90 = ascending item at 1-based rank ceil(0.9 × n). */
export function p90(values: number[]): number | null {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil(0.9 * s.length) - 1))
  return s[idx]
}

export function normalizeCompletionCondition(status: string): string {
  const s = (status || '').trim().toLowerCase()
  if (!s) return 'unknown'
  if (s === 'completed' || s === 'complete' || s === 'done' || s === 'success' || s === 'succeeded') return 'completed'
  if (s === 'failed' || s === 'error' || s === 'cancelled' || s === 'canceled' || s === 'aborted' || s === 'timed_out' || s === 'timeout') {
    return 'failed'
  }
  if (s === 'in_progress' || s === 'running' || s === 'dispatched' || s === 'working') return 'in_progress'
  return s
}

function dispatchOverlapsWindow(
  d: { start: number | null; end: number | null; ongoing?: boolean },
  ws: number | null,
  we: number | null,
  nowSec: number
): boolean {
  if (ws === null && we === null) return true
  if (d.start === null) return false
  const end = d.end !== null ? d.end : nowSec
  if (end <= d.start) return false
  return (ws === null || end > ws) && (we === null || d.start < we)
}

type EvaluatedTask = {
  key: string
  taskId: string
  runId: string
  specKey: string | null
  specLabel: string | null
  title: string
  taskType: StepCategory
  taskTypeLabel: string
  tokens: number | null
  partial: boolean
  completionCondition: string
  model: string | null
  statsVersion: string
  included: boolean
  exclusionReason: PeerSampleExclusion | null
  exclusionNote: string | null
}

export function buildPeerBenchmarks(opts: PeerBenchmarkBuildInput): PeerBenchmarksPayload {
  const currentVersion = opts.statsVersion ?? PEER_BENCHMARK_STATS_VERSION
  const minSamples = Math.max(1, opts.minSamples ?? PEER_BENCHMARK_MIN_SAMPLES)
  const projectKey = opts.projectKey
  const projectLabel = opts.projectLabel

  const evaluated: EvaluatedTask[] = []
  const seen = new Set<string>()
  for (const item of opts.tasks) {
    const task = item.task
    if (!task.id) continue
    const key = `${item.runId}::${task.id}`
    if (seen.has(key)) continue
    seen.add(key)

    const dispatches = item.dispatches.filter((d) => Boolean(d.dispatchId))
    const windowDispatchIds = dispatches
      .filter((d) => {
        const norm = normalizeDispatchTime(toTimedDispatchInput(d, false), opts.nowSec)
        return dispatchOverlapsWindow(norm, opts.windowStart, opts.windowEnd, opts.nowSec)
      })
      .map((d) => d.dispatchId)
    if (windowDispatchIds.length === 0) continue

    const usage = computeTimelineTokenUsage(opts.tokenResult, {
      dispatchIds: windowDispatchIds,
      windowStart: opts.windowStart,
      windowEnd: opts.windowEnd
    })
    const missing = usage.coverage.dispatchMissing
    const summaryOnly = usage.coverage.dispatchSummaryOnly
    const partial = missing > 0 || summaryOnly > 0
    const tokens = usage.status === 'unknown' ? null : usage.bucket.total
    const completionCondition = normalizeCompletionCondition(task.status)
    const statsVersion =
      typeof task.statsVersion === 'string' && task.statsVersion.trim() ? task.statsVersion.trim() : currentVersion
    const model =
      usage.bucket.primaryModel ||
      dispatches.find((d) => d.dockModel)?.dockModel ||
      null

    let included = true
    let exclusionReason: PeerSampleExclusion | null = null
    let exclusionNote: string | null = null
    if (statsVersion !== currentVersion) {
      included = false
      exclusionReason = 'version_mismatch'
      exclusionNote = `统计版本 ${statsVersion} 与当前 ${currentVersion} 不一致`
    } else if (completionCondition !== PEER_REQUIRED_COMPLETION) {
      included = false
      exclusionReason = 'not_completed'
      exclusionNote = `完成条件「${completionCondition}」与基线要求的「${PEER_REQUIRED_COMPLETION}」不一致`
    } else if (tokens === null) {
      included = false
      exclusionReason = 'usage_missing'
      exclusionNote = '缺少可用 Token 日志或会话记录，已确认用量未知'
    } else if (partial) {
      included = false
      exclusionReason = 'usage_partial'
      exclusionNote = `部分派发缺少日志或仅有会话汇总（缺失 ${missing}，仅汇总 ${summaryOnly}），已确认小计不完整`
    }

    evaluated.push({
      key,
      taskId: task.id,
      runId: item.runId,
      specKey: item.specKey,
      specLabel: item.specLabel,
      title: sanitizeText(task.title || task.id, 160),
      taskType: item.taskType,
      taskTypeLabel: PEER_TASK_TYPE_LABELS[item.taskType] ?? item.taskType,
      tokens,
      partial,
      completionCondition,
      model,
      statsVersion,
      included,
      exclusionReason,
      exclusionNote
    })
  }

  const typeOrder = Object.keys(PEER_TASK_TYPE_LABELS) as StepCategory[]
  const typeGroups = new Map<StepCategory, EvaluatedTask[]>()
  for (const ev of evaluated) {
    const arr = typeGroups.get(ev.taskType) ?? []
    arr.push(ev)
    typeGroups.set(ev.taskType, arr)
  }
  const orderedTypes = [...typeGroups.keys()].sort((a, b) => {
    const ia = typeOrder.indexOf(a)
    const ib = typeOrder.indexOf(b)
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || a.localeCompare(b)
  })

  const groups: PeerBaselineGroup[] = []
  const groupByType = new Map<StepCategory, PeerBaselineGroup>()
  for (const taskType of orderedTypes) {
    const list = typeGroups.get(taskType) ?? []
    const taskTypeLabel = PEER_TASK_TYPE_LABELS[taskType] ?? taskType
    const key = `${projectKey ?? projectLabel}::${taskType}`
    const included = list.filter((t) => t.included && t.tokens !== null)
    const values = included.map((t) => t.tokens as number)
    const med = median(values)
    const p90v = p90(values)
    const sampleCount = included.length
    const missingCount = list.length - sampleCount
    const versionMismatch = list.filter((t) => t.exclusionReason === 'version_mismatch').length
    const baselineZero = sampleCount > 0 && med === 0
    const sufficient = sampleCount >= minSamples && !baselineZero
    const limitKinds: PeerBenchmarkLimitKind[] = []
    const limits: string[] = []
    if (sampleCount === 0) {
      limitKinds.push('no_samples')
      limits.push('无可用样本：窗口内没有已完成且口径一致的同类型任务')
    } else {
      if (sampleCount < minSamples) {
        limitKinds.push('insufficient_samples')
        limits.push(`样本不足：可比样本 ${sampleCount} 个，低于最低 ${minSamples} 个，不计算相对偏离`)
      }
      if (baselineZero) {
        limitKinds.push('zero_baseline')
        limits.push('基线为零：中位数 0，不计算相对百分比，仅展示绝对变化')
      }
    }
    if (versionMismatch > 0) {
      limitKinds.push('version_incomparable')
      limits.push(`统计版本不可比：${versionMismatch} 个样本来自其他统计版本，已排除且不计算偏离`)
    }
    if (missingCount > 0) {
      limits.push(
        `缺失样本：${missingCount} 个（未完成 ${list.filter((t) => t.exclusionReason === 'not_completed').length}、版本不一致 ${versionMismatch}、用量缺失 ${list.filter((t) => t.exclusionReason === 'usage_missing').length}、用量不完整 ${list.filter((t) => t.exclusionReason === 'usage_partial').length}），已排除且未计入中位数与 P90`
      )
    }
    const models = [...new Set(included.map((t) => t.model).filter((m): m is string => Boolean(m)))].sort()
    const samples: PeerBenchmarkSample[] = list
      .slice()
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((t) => ({
        taskId: t.taskId,
        runId: t.runId,
        specKey: t.specKey,
        specLabel: t.specLabel,
        title: t.title,
        taskType: t.taskType,
        taskTypeLabel: t.taskTypeLabel,
        tokens: t.tokens,
        completionCondition: t.completionCondition,
        model: t.model,
        statsVersion: t.statsVersion,
        included: t.included,
        exclusionReason: t.exclusionReason,
        exclusionNote: t.exclusionNote
      }))
    const group: PeerBaselineGroup = {
      key,
      projectKey,
      taskType,
      taskTypeLabel,
      scopeLabel: `${projectLabel} · 窗口 ${opts.rangeLabel} · ${taskTypeLabel}`,
      minSamples,
      sampleCount,
      missingCount,
      median: sampleCount > 0 ? med : null,
      p90: sampleCount > 0 ? p90v : null,
      baselineZero,
      sufficient,
      models,
      limitKinds,
      limits,
      samples
    }
    groups.push(group)
    groupByType.set(taskType, group)
  }

  type ItemDraft = Omit<PeerBenchmarkRankItem, 'rank'> & { key: string }

  const drafts: ItemDraft[] = evaluated.map((ev) => {
    const group = groupByType.get(ev.taskType)!
    const tokens = ev.tokens
    const unknown = tokens === null
    const limitKinds = new Set<PeerBenchmarkLimitKind>(group.limitKinds)
    const limits = [...group.limits]
    let itemNote: string | null = null
    if (ev.completionCondition !== PEER_REQUIRED_COMPLETION) {
      limitKinds.add('completion_incomparable')
      const text = `完成条件不可比：任务状态「${ev.completionCondition}」不是已完成，不计算相对偏离`
      limits.push(text)
      itemNote = text
    }
    if (unknown) {
      limitKinds.add('usage_unknown')
      const text = '用量未知：缺少可用 Token 日志，无法比较'
      limits.push(text)
      itemNote = text
    } else if (ev.partial) {
      limitKinds.add('usage_partial')
      const text = '用量不完整：部分派发缺少日志或仅有会话汇总，不计算相对偏离'
      limits.push(text)
      itemNote = text
    }

    const medianV = group.median
    const p90V = group.p90
    const absoluteDelta = tokens !== null && medianV !== null ? tokens - medianV : null
    let deviationPct: number | null = null
    if (
      tokens !== null &&
      !unknown &&
      ev.completionCondition === PEER_REQUIRED_COMPLETION &&
      !ev.partial &&
      medianV !== null &&
      medianV > 0 &&
      !group.limitKinds.includes('version_incomparable') &&
      !group.limitKinds.includes('insufficient_samples') &&
      !group.limitKinds.includes('zero_baseline') &&
      !group.limitKinds.includes('no_samples')
    ) {
      deviationPct = round1(((tokens - medianV) / medianV) * 100)
    }

    const aboveP90 = deviationPct !== null && tokens !== null && p90V !== null ? tokens > p90V : null
    const notes: string[] = []
    if (deviationPct !== null) {
      notes.push(
        `较同类型中位数 ${deviationPct > 0 ? '+' : ''}${deviationPct}%（仅描述偏离，不判定异常）${aboveP90 ? '；高于 P90（描述性线索）' : ''}`
      )
      if (ev.model && group.models.length > 0 && !group.models.includes(ev.model)) {
        notes.push(`模型不同：当前 ${ev.model}，基线 ${group.models.join('、')}`)
      }
    } else if (tokens !== null && group.limitKinds.includes('zero_baseline')) {
      notes.push(`基线为零，仅展示绝对变化 ${absoluteDelta !== null && absoluteDelta > 0 ? '+' : ''}${absoluteDelta ?? 0} Token；不计算相对百分比`)
    }
    if (itemNote && deviationPct === null) notes.unshift(itemNote)

    const limited = tokens !== null && deviationPct === null
    return {
      key: ev.key,
      taskId: ev.taskId,
      runId: ev.runId,
      specKey: ev.specKey,
      specLabel: ev.specLabel,
      title: ev.title,
      taskType: ev.taskType,
      taskTypeLabel: ev.taskTypeLabel,
      groupKey: group.key,
      value: null,
      tokens,
      tokensPartial: ev.partial,
      deviationPct,
      absoluteDelta,
      aboveP90,
      sampleCount: group.sampleCount,
      missingCount: group.missingCount,
      median: medianV,
      p90: p90V,
      unknown,
      limited,
      limitKinds: [...limitKinds],
      limits: [...new Set(limits)],
      note: notes.length > 0 ? notes.join('；') : null
    }
  })

  const scopeNote =
    '仅比较同项目、同任务类型、同统计版本且已完成的任务；基线样本与当前任务使用同一时间窗口口径；缺失/受限项不给相对百分比，也不作确定性异常判定。'
  const scopeLabel = `${projectLabel} · 窗口 ${opts.rangeLabel} · 同项目同任务类型分组 · 纳入 ${evaluated.length} 个任务`
  const filterRules = [
    `统计版本：${currentVersion}（规则、归一与样本筛选口径变化时递增版本）`,
    `范围：${projectLabel} 关联需求的当前与历史 Run 内任务；范围标识 ${projectKey ?? projectLabel}；窗口 ${opts.rangeLabel}（左闭右开）内存在派发的任务`,
    '任务类型：按任务标题角色/关键词分类（与返工分类同一规则），仅同项目同任务类型形成可比样本组',
    `基线样本：窗口内已完成（${PEER_REQUIRED_COMPLETION}）、统计版本一致、已确认用量完整且无缺失派发的同类型任务`,
    `最低样本量：${minSamples}（暂定，待真实分布验证）；不足时不计算相对偏离`,
    '排除样本：进行中/失败任务（完成条件不可比）、其他统计版本、缺少 Token 日志或仅有会话汇总的任务',
    '统计：中位数（偶数取中间两项均值）；P90 取升序第 ceil(0.9×n) 项；偏离 = (当前 − 中位数) ÷ 中位数，仅描述差异，不判定异常',
    '待定用量：归属待定事件不计入任务已确认 Token、中位数、P90 与偏离百分比，仅单独列出'
  ]

  const makeRanking = (mode: 'absolute' | 'deviation'): PeerBenchmarkRanking => {
    const items = drafts.map((d) => ({
      ...d,
      value: mode === 'absolute' ? d.tokens : d.deviationPct,
      rank: null as number | null
    }))
    items.sort((a, b) => {
      if (mode === 'absolute') {
        if ((a.tokens === null) !== (b.tokens === null)) return a.tokens === null ? 1 : -1
        if (a.tokens !== null && b.tokens !== null && a.tokens !== b.tokens) return b.tokens - a.tokens
        return a.key.localeCompare(b.key)
      }
      if ((a.deviationPct === null) !== (b.deviationPct === null)) return a.deviationPct === null ? 1 : -1
      if (a.deviationPct !== null && b.deviationPct !== null && a.deviationPct !== b.deviationPct) {
        return b.deviationPct - a.deviationPct
      }
      if ((a.tokens === null) !== (b.tokens === null)) return a.tokens === null ? 1 : -1
      if (a.tokens !== null && b.tokens !== null && a.tokens !== b.tokens) return b.tokens - a.tokens
      return a.key.localeCompare(b.key)
    })
    let nextRank = 0
    for (const it of items) {
      it.rank = it.value === null ? null : ++nextRank
    }
    return {
      metric: mode === 'absolute' ? 'peer_absolute' : 'peer_deviation',
      label: mode === 'absolute' ? '绝对消耗' : '同类偏离',
      unit: mode === 'absolute' ? 'tokens' : 'pct',
      scopeLabel,
      scopeNote,
      note:
        mode === 'absolute'
          ? '按窗口内已确认、去重的 Worker Token 降序；归属待定用量不计入；缺失日志列为未知并排在末尾。'
          : '按相对同项目同类型历史中位数的偏离百分比降序；基线为零、样本不足、统计版本或完成条件不可比时不给百分比，仅描述差异，不判定异常。',
      unknownCount: items.filter((i) => i.tokens === null).length,
      partialCount: items.filter((i) => i.tokensPartial).length,
      limitedCount: mode === 'deviation' ? items.filter((i) => i.limited).length : 0,
      items
    }
  }

  return {
    projectKey,
    statsVersion: currentVersion,
    minSamples,
    scopeLabel,
    scopeNote,
    filterRules,
    pendingTokens: opts.pendingTokens,
    pendingEvents: opts.pendingEvents,
    groups,
    absolute: makeRanking('absolute'),
    deviation: makeRanking('deviation'),
    note: '同类偏离仅描述与历史中位数的差异，不是异常判定；待定用量不计入已确认数字与基线。'
  }
}

