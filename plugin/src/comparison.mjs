// Before/after comparison over two selected groups (tasks, time windows, model, Agent,
// orchestration strategy). Pure local facts: clips deduplicated token events to each group's
// [start, end) window, separates actual elapsed from cumulative dispatch, follows the delivery
// quality business-unit definition for first-pass/reopen, keeps confirmed failures even when
// usage is missing, and never turns correlation into causation.

const PEER_TASK_TYPE_LABELS = {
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

function sanitizeText(raw, maxLen = 1600) {
  if (!raw) return ''
  let text = String(raw)
  text = text.replace(
    /(bearer\s+[a-z0-9._-]{10,}|sk-[a-z0-9_-]{12,}|ghp_[a-z0-9]{12,}|gho_[a-z0-9]{12,}|github_pat_[a-z0-9_]{12,}|cookie:\s*[^\n]+|(?:api[_-]?key|secret|access[_-]?token|password)\s*[:=]\s*[^\s,;]+)/gi,
    '[REDACTED]'
  )
  text = text.replace(/\/Users\/[^/\s"'`]+(?:\/[^\s"'`,;)\]]*)?/g, '[LOCAL_PATH]')
  text = text.replace(/\/home\/[^/\s"'`]+(?:\/[^\s"'`,;)\]]*)?/g, '[LOCAL_PATH]')
  text = text.replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+(?:\\[^\s"'`,;)\]]*)?/g, '[LOCAL_PATH]')
  if (text.length > maxLen) return text.slice(0, maxLen) + '…'
  return text
}

function median(values) {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  const raw = s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid]
  return Math.round(raw * 10) / 10
}

function p90(values) {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil(0.9 * s.length) - 1))
  return s[idx]
}

function normalizeCompletionCondition(status) {
  const s = (status || '').trim().toLowerCase()
  if (!s) return 'unknown'
  if (s === 'completed' || s === 'complete' || s === 'done' || s === 'success' || s === 'succeeded') return 'completed'
  if (
    s === 'failed' ||
    s === 'error' ||
    s === 'cancelled' ||
    s === 'canceled' ||
    s === 'aborted' ||
    s === 'timed_out' ||
    s === 'timeout'
  ) {
    return 'failed'
  }
  if (s === 'in_progress' || s === 'running' || s === 'dispatched' || s === 'working') return 'in_progress'
  return s
}

const TERMINAL_DISPATCH_STATUSES = {
  completed: true,
  complete: true,
  done: true,
  failed: true,
  error: true,
  cancelled: true,
  canceled: true,
  aborted: true,
  timed_out: true,
  timeout: true,
  succeeded: true,
  success: true,
  closed: true
}

function normalizeDispatchTime(d, nowSec) {
  const startValid = typeof d.startTs === 'number' && Number.isFinite(d.startTs)
  const endValid = typeof d.endTs === 'number' && Number.isFinite(d.endTs)
  if (!startValid) {
    return { start: null, end: endValid ? d.endTs : null, invalid: true, anomalous: true, ongoing: false }
  }
  const start = d.startTs
  if (d.endTs === null || d.endTs === undefined) {
    if (d.status && TERMINAL_DISPATCH_STATUSES[String(d.status).trim().toLowerCase()]) {
      return { start, end: null, invalid: true, anomalous: true, ongoing: false }
    }
    return { start, end: Math.max(start, nowSec), invalid: false, anomalous: false, ongoing: true }
  }
  if (!endValid) return { start, end: null, invalid: true, anomalous: true, ongoing: false }
  const end = d.endTs
  if (end < start) return { start, end, invalid: true, anomalous: true, ongoing: false }
  return { start, end, invalid: false, anomalous: false, ongoing: false }
}

export const COMPARISON_STATS_VERSION = 'comparison-2026-12.v2'
export const COMPARISON_MIN_SAMPLES = 3
export const COMPARISON_STRATEGY_LABELS = {
  single_pass: '单派发直通',
  multi_dispatch: '多派发推进',
  retry_rework: '重试/返工修复',
  sync_collaboration: '协作同步',
  no_dispatch: '未派发',
  unknown: '未知'
}
export const COMPARISON_STRATEGIES = [
  'single_pass',
  'multi_dispatch',
  'retry_rework',
  'sync_collaboration',
  'no_dispatch',
  'unknown'
]

const FAILED_STATUSES = { failed: true, error: true, cancelled: true, canceled: true, aborted: true, timed_out: true, timeout: true }

function isFailedStatus(status) {
  return Boolean(FAILED_STATUSES[(status || '').trim().toLowerCase()])
}

function normalizeFilter(raw) {
  const f = raw ?? {}
  return {
    windowStart: typeof f.windowStart === 'number' && Number.isFinite(f.windowStart) ? f.windowStart : null,
    windowEnd: typeof f.windowEnd === 'number' && Number.isFinite(f.windowEnd) ? f.windowEnd : null,
    models: Array.isArray(f.models) ? f.models.map(String).filter(Boolean) : [],
    agents: Array.isArray(f.agents) ? f.agents.map(String).filter(Boolean) : [],
    strategies: Array.isArray(f.strategies) ? f.strategies.filter((s) => COMPARISON_STRATEGIES.includes(s)) : [],
    taskKeys: Array.isArray(f.taskKeys) ? f.taskKeys.map(String).filter(Boolean) : [],
    taskTypes: Array.isArray(f.taskTypes) ? f.taskTypes.map(String).filter(Boolean) : []
  }
}

function normalizeGroupInput(raw, fallbackLabel) {
  return {
    label: sanitizeText(raw?.label || fallbackLabel, 60) || fallbackLabel,
    filter: normalizeFilter(raw?.filter)
  }
}

function fmtWindow(start, end, timezone) {
  if (start === null && end === null) return '全部时间'
  const fmt = (sec) => {
    if (sec === null) return '不限'
    const date = new Date(sec * 1000)
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        timeZone: timezone || 'UTC',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }).format(date)
    } catch {
      return date.toISOString().slice(0, 16).replace('T', ' ')
    }
  }
  return `[${fmt(start)}, ${fmt(end)})${start !== null && end !== null && end <= start ? '（结束不晚于开始，无样本）' : ''}`
}

function filterDescriptions(input, timezone) {
  const f = input.filter
  const out = []
  out.push(`时段：${fmtWindow(f.windowStart, f.windowEnd, timezone)}（左闭右开，按派发区间是否相交筛选，Token 事件按此时段裁剪）`)
  out.push(`模型：${f.models.length > 0 ? f.models.join('、') : '不限'}`)
  out.push(`Agent：${f.agents.length > 0 ? f.agents.join('、') : '不限'}`)
  out.push(
    `编排策略：${f.strategies.length > 0 ? f.strategies.map((s) => COMPARISON_STRATEGY_LABELS[s] ?? s).join('、') : '不限'}`
  )
  out.push(`任务类型：${f.taskTypes.length > 0 ? f.taskTypes.map((t) => PEER_TASK_TYPE_LABELS[t] ?? t).join('、') : '不限'}`)
  if (f.taskKeys.length > 0) out.push(`多选任务：${f.taskKeys.length} 个（${f.taskKeys.slice(0, 6).join('、')}${f.taskKeys.length > 6 ? ' 等' : ''}）`)
  else out.push('多选任务：未限定（按以上条件筛选全部关联任务）')
  return out
}

function normalizeTaskDispatch(d, nowSec) {
  const norm = normalizeDispatchTime(
    {
      startTs: d.startTs,
      endTs: d.endTs,
      status: d.status
    },
    nowSec
  )
  return {
    dispatchId: d.dispatchId,
    start: norm.start,
    end: norm.end,
    invalid: norm.invalid || norm.anomalous || norm.start === null || norm.end === null || norm.end < norm.start,
    raw: d
  }
}

function overlapsWindow(n, ws, we) {
  if (ws === null && we === null) return true
  if (n.start === null || n.end === null) return false
  if (n.end <= n.start) return false
  return (ws === null || n.end > ws) && (we === null || n.start < we)
}

function classifyStrategy(dispatches) {
  if (dispatches.length === 0) return 'no_dispatch'
  if (dispatches.some((d) => d.isRework)) return 'retry_rework'
  if (dispatches.some((d) => d.workload === 'sync')) return 'sync_collaboration'
  if (dispatches.length > 1) return 'multi_dispatch'
  return 'single_pass'
}

function eventTotal(ev) {
  return (ev.input || 0) + (ev.output || 0) + (ev.cacheRead || 0) + (ev.cacheWrite || 0)
}

/**
 * Recompute deduplicated token usage for the selected dispatches inside [ws, we).
 * Mirrors computeTimelineTokenUsage: events dedupe by session+event key, bounded windows clip
 * events, summary-only dispatches stay unknown when any boundary exists (cannot split across the
 * boundary), and unbounded views may use the full summary bill.
 */
function resolveTokens(dispatches, ws, we, seenEvents) {
  if (dispatches.length === 0) return { tokens: null, tokensPartial: false }
  const bounded = ws !== null || we !== null
  let eventSum = 0
  let summarySum = 0
  let eventDispatches = 0
  let summaryOnly = 0
  let missing = 0
  for (const d of dispatches) {
    const detail = d.tokenDetail || 'missing'
    if (detail === 'missing') {
      missing++
      continue
    }
    if (detail === 'summary_only') {
      summaryOnly++
      if (!bounded && typeof d.summaryTotal === 'number' && Number.isFinite(d.summaryTotal)) {
        summarySum += d.summaryTotal
      }
      continue
    }
    eventDispatches++
    const events = Array.isArray(d.tokenEvents) ? d.tokenEvents : []
    for (let idx = 0; idx < events.length; idx++) {
      const ev = events[idx]
      const key = `${d.eventSessionKey ?? d.dispatchId}:${ev.key ?? `idx:${idx}`}`
      if (seenEvents.has(key)) continue
      seenEvents.add(key)
      if (ev.t === null || ev.t === undefined) {
        if (!bounded) eventSum += eventTotal(ev)
        continue
      }
      if (bounded) {
        const inWin = (ws === null || ev.t >= ws) && (we === null || ev.t < we)
        if (!inWin) continue
      }
      eventSum += eventTotal(ev)
    }
  }
  const total = eventSum + summarySum
  const unknown =
    dispatches.length === 0 ||
    (eventDispatches === 0 && (bounded || total === 0)) ||
    (bounded && summaryOnly > 0 && eventDispatches === 0) ||
    missing === dispatches.length
  if (unknown) {
    return { tokens: null, tokensPartial: summaryOnly > 0 || missing > 0 }
  }
  if (bounded) {
    if (summaryOnly > 0) {
      return { tokens: eventDispatches > 0 ? eventSum : null, tokensPartial: true }
    }
    if (missing > 0) {
      return { tokens: eventDispatches > 0 ? eventSum : null, tokensPartial: true }
    }
    return { tokens: eventSum, tokensPartial: false }
  }
  return { tokens: total, tokensPartial: missing > 0 }
}

function evaluateTask(task, filter, opts) {
  const ws = filter.windowStart
  const we = filter.windowEnd
  if (filter.taskKeys.length > 0 && !filter.taskKeys.includes(task.taskKey)) return null
  if (filter.taskTypes.length > 0 && !filter.taskTypes.includes(task.taskType)) return null

  const normAll = task.dispatches.map((d) => normalizeTaskDispatch(d, opts.nowSec))
  const selectedNorm = normAll.filter((n) => overlapsWindow(n, ws, we))
  if ((ws !== null || we !== null) && selectedNorm.length === 0) return null

  const selectedRaw = selectedNorm.map((n) => n.raw)
  const allRaw = normAll.map((n) => n.raw)
  const models = [...new Set(selectedRaw.map((d) => d.model).filter((m) => Boolean(m)))].sort()
  const agents = [...new Set(selectedRaw.map((d) => d.agent).filter((a) => Boolean(a)))].sort()
  if (filter.models.length > 0 && !models.some((m) => filter.models.includes(m))) return null
  if (filter.agents.length > 0 && !agents.some((a) => filter.agents.includes(a))) return null

  const strategy = classifyStrategy(selectedRaw)
  if (filter.strategies.length > 0 && !filter.strategies.includes(strategy)) return null

  const completionCondition = normalizeCompletionCondition(task.status)
  const incomplete = completionCondition !== 'completed' && completionCondition !== 'failed'
  const failed = completionCondition === 'failed'
  const versionOk = !(opts.statsVersion && task.statsVersion && task.statsVersion !== opts.statsVersion)
  const qualityCounted = !incomplete && versionOk

  const reworkDispatches = selectedRaw.filter((d) => d.isRework).length
  const rework = reworkDispatches > 0
  const failedDispatchCount = allRaw.filter((d) => isFailedStatus(d.status)).length

  let durationSec = null
  let dispatchSumSec = null
  let durationMissing = false
  if (selectedNorm.length === 0) {
    durationMissing = true
  } else if (selectedNorm.some((n) => n.invalid || n.start === null || n.end === null)) {
    durationMissing = true
  } else {
    let minStart = Number.POSITIVE_INFINITY
    let maxEnd = Number.NEGATIVE_INFINITY
    let sum = 0
    for (const n of selectedNorm) {
      const start = ws !== null ? Math.max(n.start, ws) : n.start
      const end = we !== null ? Math.min(n.end, we) : n.end
      if (end > start) {
        sum += end - start
        if (start < minStart) minStart = start
        if (end > maxEnd) maxEnd = end
      }
    }
    dispatchSumSec = Math.round(sum * 10) / 10
    durationSec = maxEnd > minStart ? Math.round((maxEnd - minStart) * 10) / 10 : 0
  }

  const tokenInfo = resolveTokens(selectedRaw, ws, we, opts.seenEvents)
  const tokens = tokenInfo.tokens
  const tokensPartial = tokenInfo.tokensPartial

  const qp = task.qualityUnit || null
  let qualityFirstResult = null
  let qualityFirstPass = null
  let firstPass = null
  let firstPassReason = '缺少业务单元验收结果或未验收，一次通过未知'
  if (qp) {
    qualityFirstResult = qp.firstResult || null
    qualityFirstPass = qp.firstPass || null
    if (qp.firstResult === 'passed' || qp.firstResult === 'failed') {
      firstPass = qp.firstPass === 'passed'
      firstPassReason =
        qp.firstPass === 'passed'
          ? '首轮验收直接通过，且通过前无确认修复或失败重试'
          : qp.firstPass === 'failed_first'
            ? '首轮验收未通过'
            : qp.firstPass === 'not_first_pass'
              ? '首轮验收通过前已有确认修复或失败重试'
              : '首轮验收结果可确认但未通过'
    } else if (qp.firstResult === 'missing') {
      firstPassReason = '历史缺失：已完成但缺少首轮验收记录，一次通过未知'
    } else if (qp.firstResult === 'unaccepted') {
      firstPassReason = '未验收：首轮验收结果不可确认，一次通过未知'
    } else {
      firstPassReason = '首轮验收结果不可确认，一次通过未知'
    }
  }

  const reopened =
    qp && qp.reopened === 'reopened' ? true : qp && qp.reopened === 'none' ? false : null
  const reopenNote =
    qp?.reopenNote || (reopened === null ? '缺少重开事件记录，无法确认是否重新打开' : reopened ? '存在重开记录' : '未记录重开')

  const exclusionReasons = []
  if (incomplete) exclusionReasons.push('incomplete')
  if (selectedNorm.length === 0) exclusionReasons.push('no_dispatch')
  if (durationMissing) exclusionReasons.push('duration_missing')
  if (tokens === null) exclusionReasons.push('usage_missing')
  else if (tokensPartial) exclusionReasons.push('usage_partial')
  if (!versionOk) exclusionReasons.push('version_mismatch')
  const included = exclusionReasons.length === 0

  const taskType = task.taskType || 'unclassified'
  const sample = {
    taskKey: task.taskKey,
    runId: task.runId,
    taskId: task.taskId,
    title: sanitizeText(task.title || task.taskId, 120),
    taskType,
    taskTypeLabel: PEER_TASK_TYPE_LABELS[taskType] ?? taskType,
    depsCount: task.depsCount,
    completionCondition,
    incomplete,
    included,
    exclusionReasons,
    durationSec,
    dispatchSumSec,
    tokens,
    tokensPartial,
    models,
    agents,
    strategy,
    strategyLabel: COMPARISON_STRATEGY_LABELS[strategy],
    failed,
    failedDispatchCount,
    rework,
    reworkDispatches,
    firstPass,
    firstPassReason,
    qualityUnitKey: qp?.key ?? null,
    qualityFirstResult,
    qualityFirstPass,
    qualityCounted,
    reopened,
    reopenNote
  }
  return {
    sample,
    included,
    qualityCounted,
    versionOk,
    depsCount: task.depsCount,
    models,
    agents,
    strategy,
    qualityUnitKey: qp?.key ?? null,
    qualityFirstResult,
    qualityFirstPass,
    reopened,
    failed,
    rework,
    statsVersion: task.statsVersion || opts.statsVersion
  }
}

function distribution(values) {
  return {
    count: values.length,
    median: median(values),
    p90: p90(values)
  }
}

function rate(numerator, denominator, note = null) {
  return {
    numerator,
    denominator,
    pct: denominator > 0 ? Math.round((numerator / denominator) * 1000) / 10 : null,
    note
  }
}

function countMix(values, order = []) {
  const map = new Map()
  for (const v of values) map.set(v, (map.get(v) ?? 0) + 1)
  const keys = [...map.keys()].sort((a, b) => {
    const ia = order.indexOf(a)
    const ib = order.indexOf(b)
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || a.localeCompare(b)
  })
  return keys.map((value) => ({ value, count: map.get(value) }))
}

function buildGroup(key, input, evaluated, opts) {
  const samples = evaluated.map((e) => e.sample).sort((a, b) => a.taskKey.localeCompare(b.taskKey))
  const included = evaluated.filter((e) => e.included)
  const qualityEvaluated = evaluated.filter((e) => e.qualityCounted)
  const incompleteCount = samples.filter((s) => s.incomplete).length
  const excludedCount = samples.length - included.length
  const missingCount = samples.filter((s) => !s.included && !s.incomplete).length
  const durations = included.map((e) => e.sample.durationSec).filter((v) => v !== null)
  const dispatchSums = included.map((e) => e.sample.dispatchSumSec).filter((v) => v !== null)
  const tokens = included.map((e) => e.sample.tokens).filter((v) => v !== null)

  const qualityTaskCount = qualityEvaluated.length
  const failedRate = rate(
    qualityEvaluated.filter((e) => e.failed).length,
    qualityTaskCount,
    qualityTaskCount === 0 ? '没有可确认的终态任务，失败率未知' : null
  )
  const reworkRate = rate(
    qualityEvaluated.filter((e) => e.rework).length,
    qualityTaskCount,
    qualityTaskCount === 0 ? '没有可确认的终态任务，返工率未知' : null
  )

  // 一次通过按业务交付单元去重；只有首轮验收结果可确认（通过/失败）的单元进入分母。
  const unitMap = new Map()
  for (const e of evaluated) {
    if (!e.versionOk || !e.qualityUnitKey || !e.qualityFirstResult) continue
    if (!unitMap.has(e.qualityUnitKey)) {
      unitMap.set(e.qualityUnitKey, {
        firstResult: e.qualityFirstResult,
        firstPass: e.qualityFirstPass,
        reopened: e.reopened
      })
    }
  }
  let unitNum = 0
  let unitDen = 0
  let unitUnknown = 0
  for (const u of unitMap.values()) {
    if (u.firstResult === 'passed' || u.firstResult === 'failed') {
      unitDen++
      if (u.firstPass === 'passed') unitNum++
    } else {
      unitUnknown++
    }
  }
  const firstPassNote =
    unitDen === 0
      ? `首轮验收结果不可确认：${unitUnknown} 个业务单元未验收或缺少验收记录，一次通过显示未知而非通过`
      : unitUnknown > 0
        ? `另有 ${unitUnknown} 个业务单元未验收或缺少验收记录，已排除且不按通过计入`
        : null
  const firstPassRate = rate(unitNum, unitDen, firstPassNote)

  const reopenSource =
    unitMap.size > 0
      ? [...unitMap.values()].map((u) => ({ reopened: u.reopened }))
      : qualityEvaluated.map((e) => ({ reopened: e.reopened }))
  const recordedReopen = reopenSource.filter((u) => u.reopened !== null)
  const reopenYes = recordedReopen.filter((u) => u.reopened === true).length
  const reopenUnknown = reopenSource.length - recordedReopen.length
  const reopenRate = recordedReopen.length > 0 ? rate(reopenYes, recordedReopen.length, '仅按已记录重开的业务单元计算') : null
  const reopenNote =
    recordedReopen.length === 0
      ? `缺少重开事件记录：${reopenUnknown} 个业务单元待定，不按未重开计`
      : `已记录重开 ${recordedReopen.length} 个业务单元，未知 ${reopenUnknown} 个`

  const mixSource = qualityEvaluated.length > 0 ? qualityEvaluated : evaluated
  const deps = mixSource.map((e) => e.depsCount)
  const limits = []
  if (included.length === 0 && qualityTaskCount === 0) {
    limits.push('无可比样本：两组筛选条件下没有同时满足终态、派发与用量完整的样本')
  } else {
    if (included.length < opts.minSamples) {
      limits.push(`样本不足：可用样本 ${included.length} 个，低于最低 ${opts.minSamples} 个；仅作描述，不作推广结论`)
    }
    if (qualityTaskCount > 0 && qualityTaskCount < opts.minSamples) {
      limits.push(`质量样本不足：终态任务 ${qualityTaskCount} 个，低于最低 ${opts.minSamples} 个；不作推广结论`)
    }
  }
  if (incompleteCount > 0) limits.push(`未完成样本：${incompleteCount} 个已标记并从分布与质量比率中排除`)
  if (unitDen === 0) limits.push('一次通过分母为零：没有首轮验收结果可确认的业务单元，显示未知而非通过')

  const missingReasons = []
  const countReasons = (reason) => samples.filter((s) => s.exclusionReasons.includes(reason)).length
  if (countReasons('incomplete') > 0) missingReasons.push(`未完成 ${countReasons('incomplete')} 个`)
  if (countReasons('no_dispatch') > 0) missingReasons.push(`未派发 ${countReasons('no_dispatch')} 个`)
  if (countReasons('duration_missing') > 0) missingReasons.push(`时长缺失/异常 ${countReasons('duration_missing')} 个`)
  if (countReasons('usage_missing') > 0) missingReasons.push(`用量缺失 ${countReasons('usage_missing')} 个`)
  if (countReasons('usage_partial') > 0) missingReasons.push(`用量不完整 ${countReasons('usage_partial')} 个`)
  if (countReasons('version_mismatch') > 0) missingReasons.push(`统计版本不一致 ${countReasons('version_mismatch')} 个`)

  const f = input.filter
  return {
    key,
    label: input.label,
    filter: f,
    filterDescriptions: filterDescriptions(input, opts.timezone),
    scopeLabel: `${opts.projectLabel} · ${input.label} · ${fmtWindow(f.windowStart, f.windowEnd, opts.timezone)} · 样本 ${samples.length}（纳入 ${included.length}）`,
    windowStart: f.windowStart,
    windowEnd: f.windowEnd,
    sampleCount: samples.length,
    includedCount: included.length,
    incompleteCount,
    excludedCount,
    missingCount,
    durationSec: distribution(durations),
    dispatchSumSec: distribution(dispatchSums),
    tokens: distribution(tokens),
    firstPass: firstPassRate,
    firstPassUnknownUnits: unitUnknown,
    qualityTaskCount,
    failed: { count: failedRate.numerator, rate: failedRate },
    failedDispatches: qualityEvaluated.reduce((sum, e) => sum + e.sample.failedDispatchCount, 0),
    rework: { count: reworkRate.numerator, rate: reworkRate },
    reopen: {
      reopened: recordedReopen.length > 0 ? reopenYes : null,
      recorded: recordedReopen.length,
      unknown: reopenUnknown,
      rate: reopenRate,
      note: reopenNote
    },
    models: [...new Set(mixSource.flatMap((e) => e.models))].sort(),
    agents: [...new Set(mixSource.flatMap((e) => e.agents))].sort(),
    strategies: countMix(
      mixSource.map((e) => e.strategy),
      COMPARISON_STRATEGIES
    ).map((x) => ({ strategy: x.value, label: COMPARISON_STRATEGY_LABELS[x.value], count: x.count })),
    taskTypes: countMix(
      mixSource.map((e) => e.sample.taskType),
      Object.keys(PEER_TASK_TYPE_LABELS)
    ).map((x) => ({ taskType: x.value, label: PEER_TASK_TYPE_LABELS[x.value] ?? x.value, count: x.count })),
    depsMedian: median(deps),
    limits,
    missingReasons,
    samples
  }
}

function buildAvailable(tasks) {
  const models = new Set()
  const agents = new Set()
  const taskTypes = new Set()
  const list = []
  for (const t of tasks) {
    const taskType = t.taskType || 'unclassified'
    taskTypes.add(taskType)
    for (const d of t.dispatches) {
      if (d.model) models.add(d.model)
      if (d.agent) agents.add(d.agent)
    }
    list.push({
      taskKey: t.taskKey,
      runId: t.runId,
      taskId: t.taskId,
      title: sanitizeText(t.title || t.taskId, 80),
      taskType,
      taskTypeLabel: PEER_TASK_TYPE_LABELS[taskType] ?? taskType,
      status: t.status,
      dispatchCount: t.dispatches.length
    })
  }
  const order = Object.keys(PEER_TASK_TYPE_LABELS)
  return {
    models: [...models].sort(),
    agents: [...agents].sort(),
    strategies: COMPARISON_STRATEGIES.map((s) => ({ value: s, label: COMPARISON_STRATEGY_LABELS[s] })),
    taskTypes: [...taskTypes]
      .sort((a, b) => {
        const ia = order.indexOf(a)
        const ib = order.indexOf(b)
        return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || a.localeCompare(b)
      })
      .map((t) => ({ value: t, label: PEER_TASK_TYPE_LABELS[t] ?? t })),
    tasks: list.sort((a, b) => a.taskKey.localeCompare(b.taskKey))
  }
}

function continuousDelta(metric, unit, baseline, candidate) {
  const absoluteDelta = baseline !== null && candidate !== null ? Math.round((candidate - baseline) * 10) / 10 : null
  let deltaPct = null
  let note = null
  if (baseline === null || candidate === null) note = '有一组缺少可比数值，不给变化率'
  else if (baseline === 0) note = '前值为零，仅展示绝对变化，不计算百分比变化'
  else deltaPct = Math.round(((candidate - baseline) / baseline) * 1000) / 10
  return { metric, kind: 'pct_change', unit, baseline, candidate, absoluteDelta, deltaPct, note }
}

function rateDelta(metric, baseline, candidate, missingNote = null) {
  let deltaPp = null
  let note = missingNote
  if (baseline !== null && candidate !== null) {
    deltaPp = Math.round((candidate - baseline) * 10) / 10
    if (missingNote) note = missingNote
  } else if (!note) {
    note = '至少一组比率分母为零或缺少记录，不给百分点差'
  }
  return { metric, kind: 'pp_diff', unit: 'pct', baseline, candidate, deltaPp, note }
}

function countDelta(metric, baseline, candidate) {
  return {
    metric,
    kind: 'count_diff',
    unit: 'count',
    baseline,
    candidate,
    delta: baseline !== null && candidate !== null ? candidate - baseline : null,
    note: null
  }
}

function buildDeltas(a, b) {
  return [
    continuousDelta('durationMedian', 'sec', a.durationSec.median, b.durationSec.median),
    continuousDelta('durationP90', 'sec', a.durationSec.p90, b.durationSec.p90),
    continuousDelta('dispatchSumMedian', 'sec', a.dispatchSumSec.median, b.dispatchSumSec.median),
    continuousDelta('dispatchSumP90', 'sec', a.dispatchSumSec.p90, b.dispatchSumSec.p90),
    continuousDelta('tokensMedian', 'tokens', a.tokens.median, b.tokens.median),
    continuousDelta('tokensP90', 'tokens', a.tokens.p90, b.tokens.p90),
    rateDelta('firstPass', a.firstPass.pct, b.firstPass.pct, a.firstPass.denominator === 0 || b.firstPass.denominator === 0 ? '至少一组没有可确认首轮验收结果的业务单元，不给百分点差' : null),
    rateDelta('failedRate', a.failed.rate.pct, b.failed.rate.pct),
    rateDelta('reworkRate', a.rework.rate.pct, b.rework.rate.pct),
    rateDelta(
      'reopenRate',
      a.reopen.rate?.pct ?? null,
      b.reopen.rate?.pct ?? null,
      a.reopen.recorded === 0 && b.reopen.recorded === 0 ? '两组均缺少重开事件记录，不给百分点差' : null
    ),
    countDelta('failedCount', a.failed.count, b.failed.count),
    countDelta('reworkCount', a.rework.count, b.rework.count),
    countDelta('reopenCount', a.reopen.reopened, b.reopen.reopened),
    countDelta('incompleteCount', a.incompleteCount, b.incompleteCount)
  ]
}

function buildConfounders(a, b, minSamples) {
  const out = []
  out.push({
    code: 'complexity',
    detected: a.depsMedian !== b.depsMedian || JSON.stringify(a.taskTypes) !== JSON.stringify(b.taskTypes),
    label: '任务复杂度',
    message: `依赖数中位数 A=${a.depsMedian ?? '—'}、B=${b.depsMedian ?? '—'}；任务类型构成 A=${a.taskTypes.map((x) => `${x.label}×${x.count}`).join('/') || '无'}、B=${b.taskTypes.map((x) => `${x.label}×${x.count}`).join('/') || '无'}。复杂度不同会干扰实际历时与 Token 差异。`
  })
  out.push({
    code: 'sample_selection',
    detected:
      a.sampleCount !== b.sampleCount ||
      a.includedCount !== b.includedCount ||
      JSON.stringify(a.filter) !== JSON.stringify(b.filter),
    label: '样本选择',
    message: `筛选条件与样本：A 样本 ${a.sampleCount}（可用 ${a.includedCount}、质量任务 ${a.qualityTaskCount}），B 样本 ${b.sampleCount}（可用 ${b.includedCount}、质量任务 ${b.qualityTaskCount}）；时段与模型/Agent/策略筛选不同会改变样本构成。`
  })
  out.push({
    code: 'strategy_change',
    detected: JSON.stringify(a.strategies) !== JSON.stringify(b.strategies),
    label: '编排策略变化',
    message: `策略构成 A=${a.strategies.map((x) => `${x.label}×${x.count}`).join('/') || '无'}、B=${b.strategies.map((x) => `${x.label}×${x.count}`).join('/') || '无'}；策略切换可能解释部分差异。`
  })
  out.push({
    code: 'model_change',
    detected: JSON.stringify(a.models) !== JSON.stringify(b.models),
    label: '模型变化',
    message: `模型 A=${a.models.join('、') || '未知'}、B=${b.models.join('、') || '未知'}；模型切换与流程优化可能同时发生。`
  })
  out.push({
    code: 'agent_change',
    detected: JSON.stringify(a.agents) !== JSON.stringify(b.agents),
    label: 'Agent 变化',
    message: `Agent A=${a.agents.join('、') || '未知'}、B=${b.agents.join('、') || '未知'}；Agent 版本或实现差异需与流程调整区分。`
  })
  const versionMismatch =
    a.samples.some((s) => s.exclusionReasons.includes('version_mismatch')) ||
    b.samples.some((s) => s.exclusionReasons.includes('version_mismatch'))
  out.push({
    code: 'stats_version',
    detected: versionMismatch,
    label: '统计版本',
    message: versionMismatch
      ? '存在统计版本不一致的样本，已从分布与比率排除；跨版本差异不可直接比较，需固定同一统计版本后复测。'
      : '两组均按当前统计版本纳入口径一致的样本；跨版本样本已排除或标记。'
  })
  out.push({
    code: 'sample_size',
    detected:
      a.includedCount < minSamples ||
      b.includedCount < minSamples ||
      a.qualityTaskCount < minSamples ||
      b.qualityTaskCount < minSamples,
    label: '样本量',
    message: `可用样本 A=${a.includedCount}、B=${b.includedCount}，质量任务 A=${a.qualityTaskCount}、B=${b.qualityTaskCount}，最低 ${minSamples}；样本太少时差异容易由偶然波动造成。`
  })
  out.push({
    code: 'incomplete_samples',
    detected: a.incompleteCount > 0 || b.incompleteCount > 0,
    label: '未完成样本',
    message: `未完成样本 A=${a.incompleteCount}、B=${b.incompleteCount}；已明确标记并从分布与质量比率中排除，未完成样本的短耗时不代表高效。`
  })
  return out
}

function buildQualityGuard(a, b, minSamples, versionMismatch) {
  const aMed = a.durationSec.median
  const bMed = b.durationSec.median
  const fasterGroup = aMed === null || bMed === null || aMed === bMed ? null : bMed < aMed ? 'B' : 'A'
  const candidateFaster = fasterGroup === 'B'
  const regressions = []
  if (a.failed.rate.pct !== null && b.failed.rate.pct !== null && b.failed.rate.pct > a.failed.rate.pct) {
    regressions.push(`失败率上升 ${Math.round((b.failed.rate.pct - a.failed.rate.pct) * 10) / 10} 个百分点`)
  }
  if (a.firstPass.pct !== null && b.firstPass.pct !== null && b.firstPass.pct < a.firstPass.pct) {
    regressions.push(`一次通过下降 ${Math.round((a.firstPass.pct - b.firstPass.pct) * 10) / 10} 个百分点`)
  }
  if (a.rework.rate.pct !== null && b.rework.rate.pct !== null && b.rework.rate.pct > a.rework.rate.pct) {
    regressions.push(`返工率上升 ${Math.round((b.rework.rate.pct - a.rework.rate.pct) * 10) / 10} 个百分点`)
  }
  if (a.reopen.rate && b.reopen.rate && a.reopen.rate.pct !== null && b.reopen.rate.pct !== null && b.reopen.rate.pct > a.reopen.rate.pct) {
    regressions.push(`重开率上升 ${Math.round((b.reopen.rate.pct - a.reopen.rate.pct) * 10) / 10} 个百分点`)
  }
  const insufficientA = a.includedCount < minSamples || a.qualityTaskCount < minSamples
  const insufficientB = b.includedCount < minSamples || b.qualityTaskCount < minSamples
  const candidateAllFailed = b.failed.rate.denominator > 0 && b.failed.count === b.failed.rate.denominator
  const baselineAllFailed = a.failed.rate.denominator > 0 && a.failed.count === a.failed.rate.denominator
  const firstPassUnknown = a.firstPass.denominator === 0 || b.firstPass.denominator === 0
  const reasons = []
  if (!candidateFaster) reasons.push('未观察到候选组（B）实际历时中位数下降，不判为高效')
  if (regressions.length > 0) {
    reasons.push(`候选组（B）实际历时中位数更短，但${regressions.join('、')}，不能判定为高效`)
  }
  if (insufficientA || insufficientB) {
    reasons.push(
      `样本不足（A 可用 ${a.includedCount} / 质量任务 ${a.qualityTaskCount}，B 可用 ${b.includedCount} / 质量任务 ${b.qualityTaskCount}，最低 ${minSamples}），不能判定为高效`
    )
  }
  if (versionMismatch) reasons.push('统计版本或口径不一致，不能判定为高效')
  if (candidateAllFailed) reasons.push('候选组（B）全部失败，不能判定为高效')
  if (baselineAllFailed) reasons.push('基线组（A）全部失败，不能判定为高效')
  if (a.incompleteCount > 0 || b.incompleteCount > 0) reasons.push('存在未完成样本，不能判定为高效')
  if (firstPassUnknown) reasons.push('首轮验收结果不可确认，不能判定为高效')
  const efficiencyClaimAllowed =
    candidateFaster &&
    regressions.length === 0 &&
    !insufficientA &&
    !insufficientB &&
    !versionMismatch &&
    !candidateAllFailed &&
    !baselineAllFailed &&
    a.incompleteCount === 0 &&
    b.incompleteCount === 0 &&
    !firstPassUnknown
  return {
    fasterGroup,
    candidateFaster,
    qualityRegressions: regressions,
    efficiencyClaimAllowed,
    reasons,
    note: '并列展示实际历时、累计派发、Token 与质量指标，不合成单一效率总分；样本不足、口径不一致、候选全部失败、质量恶化或验收/重开未知时不能判为高效。'
  }
}

function fmtDuration(sec) {
  if (sec === null) return '—'
  if (sec < 60) return `${Math.round(sec * 10) / 10} 秒`
  return `${Math.round(sec / 6) / 10} 分钟`
}

function fmtTokens(n) {
  if (n === null) return '—'
  return `${Math.round(n).toLocaleString('en-US')} Token`
}

function fmtPct(n) {
  return n === null ? '—' : `${n}%`
}

function signed(n, suffix) {
  if (n === null) return '—'
  return `${n > 0 ? '+' : ''}${n}${suffix}`
}

function groupMetricsLine(g) {
  return `${g.label}：实际历时中位 ${fmtDuration(g.durationSec.median)}（P90 ${fmtDuration(g.durationSec.p90)}），累计派发中位 ${fmtDuration(g.dispatchSumSec.median)}（P90 ${fmtDuration(g.dispatchSumSec.p90)}），Token 中位数 ${fmtTokens(g.tokens.median)}（P90 ${fmtTokens(g.tokens.p90)}），一次通过 ${g.firstPass.pct === null ? '未知' : fmtPct(g.firstPass.pct)}（${g.firstPass.numerator}/${g.firstPass.denominator}${g.firstPass.note ? `；${g.firstPass.note}` : ''}），失败 ${fmtPct(g.failed.rate.pct)}（${g.failed.count}/${g.qualityTaskCount}），返工 ${fmtPct(g.rework.rate.pct)}（${g.rework.count}/${g.qualityTaskCount}），重开 ${g.reopen.rate ? fmtPct(g.reopen.rate.pct) : '未知'}（${g.reopen.note}）`
}

function deltaLines(deltas) {
  const label = {
    durationMedian: '实际历时中位数',
    durationP90: '实际历时 P90',
    dispatchSumMedian: '累计派发中位数',
    dispatchSumP90: '累计派发 P90',
    tokensMedian: 'Token 中位数',
    tokensP90: 'Token P90',
    firstPass: '一次通过',
    failedRate: '失败率',
    reworkRate: '返工率',
    reopenRate: '重开率',
    failedCount: '失败数',
    reworkCount: '返工数',
    reopenCount: '重开数',
    incompleteCount: '未完成样本'
  }
  const lines = []
  for (const d of deltas) {
    const name = label[d.metric] || d.metric
    if (d.kind === 'pct_change') {
      const unit = d.unit === 'sec' ? '秒' : 'Token'
      const base = d.unit === 'sec' ? fmtDuration(d.baseline) : fmtTokens(d.baseline)
      const cand = d.unit === 'sec' ? fmtDuration(d.candidate) : fmtTokens(d.candidate)
      if (d.deltaPct !== null) {
        lines.push(`${name}：${base} → ${cand}，百分比变化 ${signed(d.deltaPct, '%')}（绝对变化 ${signed(d.absoluteDelta, ` ${unit}`)}）`)
      } else {
        lines.push(`${name}：${base} → ${cand}，${d.note || '不给百分比变化'}（绝对变化 ${signed(d.absoluteDelta, ` ${unit}`)}）`)
      }
    } else if (d.kind === 'pp_diff') {
      if (d.deltaPp !== null) {
        lines.push(`${name}：${fmtPct(d.baseline)} → ${fmtPct(d.candidate)}，百分点差 ${signed(d.deltaPp, ' 个百分点')}${d.note ? `（${d.note}）` : ''}`)
      } else {
        lines.push(`${name}：${fmtPct(d.baseline)} → ${fmtPct(d.candidate)}，${d.note || '不给百分点差'}`)
      }
    } else {
      lines.push(`${name}：${d.baseline ?? '—'} → ${d.candidate ?? '—'}，变化 ${signed(d.delta, '')}`)
    }
  }
  return lines
}

function buildReport(a, b, deltas, confounders, guard, pendingTokens, pendingEvents) {
  const conclusion = []
  conclusion.push({
    label: '已验证事实',
    confidence: 'verified',
    text: `${a.label} 样本 ${a.sampleCount} 个（可用 ${a.includedCount}、未完成 ${a.incompleteCount}、排除/缺失 ${a.excludedCount}）；${b.label} 样本 ${b.sampleCount} 个（可用 ${b.includedCount}、未完成 ${b.incompleteCount}、排除/缺失 ${b.excludedCount}）。${groupMetricsLine(a)}。${groupMetricsLine(b)}。`,
    evidence: ['groups.A', 'groups.B', 'samples']
  })
  const pctDeltas = deltas.filter((d) => d.kind === 'pct_change' && d.deltaPct !== null)
  const ppDeltas = deltas.filter((d) => d.kind === 'pp_diff')
  const pctText = pctDeltas.map((d) => `${d.metric} ${signed(d.deltaPct, '%')}`).join('、') || '无可比百分比变化'
  const ppText =
    ppDeltas
      .map((d) => `${d.metric} ${d.deltaPp === null ? '无百分点差（缺少记录或分母为零）' : signed(d.deltaPp, ' 个百分点')}`)
      .join('、') || '无可比百分点差'
  conclusion.push({
    label: '合理推断',
    confidence: 'inferred',
    text: `观察到的差异：连续指标按百分比变化 ${pctText}；质量比率按百分点差 ${ppText}。${guard.efficiencyClaimAllowed ? '候选组（B）实际历时中位数更低且质量指标未见恶化，仅描述本次样本观察，不代表普遍效率提升或因果效果。' : guard.reasons.join('；') || '不判定为高效。'}`,
    evidence: ['deltas', 'qualityGuard']
  })
  const unknownParts = []
  if (a.reopen.recorded === 0 || b.reopen.recorded === 0) {
    unknownParts.push(`重开缺少事件记录：${a.label} 未知 ${a.reopen.unknown} 个、${b.label} 未知 ${b.reopen.unknown} 个，未按未重开计入`)
  }
  if (a.firstPass.denominator === 0 || b.firstPass.denominator === 0 || a.firstPassUnknownUnits > 0 || b.firstPassUnknownUnits > 0) {
    unknownParts.push(
      `一次通过仅按首轮验收可确认的业务单元计算：${a.label} 未知 ${a.firstPassUnknownUnits} 个、${b.label} 未知 ${b.firstPassUnknownUnits} 个（未验收/历史缺失），不计为通过`
    )
  }
  if (a.incompleteCount > 0 || b.incompleteCount > 0) {
    unknownParts.push(`未完成样本 ${a.incompleteCount + b.incompleteCount} 个已标记并从分布与质量比率排除`)
  }
  if (a.includedCount < COMPARISON_MIN_SAMPLES || b.includedCount < COMPARISON_MIN_SAMPLES) {
    unknownParts.push(`可用样本量不足最低 ${COMPARISON_MIN_SAMPLES} 个，结论仅作描述`)
  }
  if (a.missingCount > 0 || b.missingCount > 0) {
    unknownParts.push(`用量缺失/不完整样本 A=${a.missingCount}、B=${b.missingCount} 已排除出 Token 分布，但已确认失败与返工仍计入质量比率`)
  }
  if (unknownParts.length > 0) {
    conclusion.push({
      label: '数据不足',
      confidence: 'unknown',
      text: `数据不足：${unknownParts.join('；')}。`,
      evidence: ['groups.A', 'groups.B', 'limits']
    })
  }

  const causalityNote =
    '以上只描述两组实际样本中观察到的相关差异，不构成因果结论；不能将相关性写成因果。任务复杂度、样本选择、模型/Agent 与编排策略变化等干扰因素可能同时影响结果。'

  const verificationSuggestions = [
    '控制任务复杂度与任务类型：在相同项目、同类型且依赖数相近的任务间配对比较，先复核复杂度构成（依赖数中位数与任务类型分布）再解释差异。',
    '固定样本选择与统计版本：使用相同统计版本、完成条件与时段口径；未完成、缺失与跨版本样本单列或排除，并明确记录缺失率与筛选条件。',
    '预先登记要比较的指标和不可变差的质量护栏：实际历时、累计派发与 Token 变化必须与一次通过、失败率、返工和重开并列检查，且一次通过分母未确认时不得判高效。',
    '若模型、Agent 或编排策略同时变化，按单变量分批切换并记录切换时间，避免把多项变化混在一起；保留策略构成对比以核对混杂。',
    '扩大样本（每组至少 3 个以上，尽量更多）并按同一口径复测，避免用小样本的偶然差异下结论。',
    '用固定快照与统计版本通过只读查询和面板复核筛选条件、实际样本与数值（Token 按事件裁剪到各组时段、汇总跨界记为未知），再按任务或派发取证核对可能原因。'
  ]

  const md = []
  md.push(`# 优化前后对比报告 · ${a.label} vs ${b.label}`, '')
  md.push('## 结论', '')
  for (const item of conclusion) md.push(`- [${item.label}] ${item.text}`)
  md.push('', '## 样本与筛选条件', '')
  for (const g of [a, b]) {
    md.push(`### ${g.label}（样本 ${g.sampleCount}，可用 ${g.includedCount}，未完成 ${g.incompleteCount}，排除/缺失 ${g.excludedCount}）`)
    for (const d of g.filterDescriptions) md.push(`- ${d}`)
    md.push(`- 实际历时：中位 ${fmtDuration(g.durationSec.median)}，P90 ${fmtDuration(g.durationSec.p90)}；累计派发：中位 ${fmtDuration(g.dispatchSumSec.median)}，P90 ${fmtDuration(g.dispatchSumSec.p90)}`)
    md.push(`- Token：中位数 ${fmtTokens(g.tokens.median)}，P90 ${fmtTokens(g.tokens.p90)}`)
    md.push(`- 质量：一次通过 ${g.firstPass.pct === null ? '未知' : fmtPct(g.firstPass.pct)}（${g.firstPass.numerator}/${g.firstPass.denominator}${g.firstPass.note ? `；${g.firstPass.note}` : ''}），失败 ${fmtPct(g.failed.rate.pct)}（${g.failed.count}/${g.qualityTaskCount}），返工 ${fmtPct(g.rework.rate.pct)}（${g.rework.count}/${g.qualityTaskCount}），重开 ${g.reopen.rate ? fmtPct(g.reopen.rate.pct) : '未知'}（${g.reopen.note}）`)
    md.push('')
  }
  md.push('## 差异（百分比变化与百分点差分开）', '')
  for (const line of deltaLines(deltas)) md.push(`- ${line}`)
  md.push('', '## 干扰因素', '')
  for (const c of confounders) {
    md.push(`- [${c.detected ? '已检测到差异' : '已核对'}] ${c.label}：${c.message}`)
  }
  md.push(`- 待定用量：${fmtTokens(pendingTokens)}（${pendingEvents} 条事件），未计入任何一组分布与比率。`)
  md.push('', '## 因果边界', '', causalityNote)
  md.push('', '## 质量护栏', '', guard.note)
  if (guard.reasons.length > 0) for (const r of guard.reasons) md.push(`- ${r}`)
  md.push('', '## 验证建议', '')
  for (const s of verificationSuggestions) md.push(`- ${s}`)
  md.push('')

  return {
    schemaVersion: 1,
    language: 'zh-CN',
    title: `优化前后对比报告 · ${a.label} vs ${b.label}`,
    conclusion,
    confounders,
    causalityNote,
    verificationSuggestions,
    markdown: md.join('\n')
  }
}

function buildAiHandoff(a, b, deltas, confounders, guard, causalityNote) {
  const summaryLines = [
    `【对比】${a.label} vs ${b.label}`,
    `【${a.label} 样本】${a.scopeLabel}（可用 ${a.includedCount}/${a.sampleCount}，未完成 ${a.incompleteCount}，排除/缺失 ${a.excludedCount}）`,
    ...a.filterDescriptions.map((d) => `- ${d}`),
    `【${a.label} 指标】${groupMetricsLine(a)}`,
    `【${b.label} 样本】${b.scopeLabel}（可用 ${b.includedCount}/${b.sampleCount}，未完成 ${b.incompleteCount}，排除/缺失 ${b.excludedCount}）`,
    ...b.filterDescriptions.map((d) => `- ${d}`),
    `【${b.label} 指标】${groupMetricsLine(b)}`,
    '【差异】',
    ...deltaLines(deltas).map((l) => `- ${l}`),
    '【干扰因素】',
    ...confounders.map((c) => `- [${c.detected ? '检测到差异' : '已核对'}] ${c.label}：${c.message}`),
    `【质量护栏】${guard.note}${guard.reasons.length > 0 ? ` ${guard.reasons.join('；')}` : ''}`,
    `【因果边界】${causalityNote}`
  ]
  const summary = sanitizeText(summaryLines.join('\n'), 6000)
  const question = sanitizeText(
    `${a.label} 对比 ${b.label}：样本 A ${a.includedCount}/${a.sampleCount}、B ${b.includedCount}/${b.sampleCount}；${groupMetricsLine(a)}；${groupMetricsLine(b)}；实际历时与累计派发分列，Token 按事件裁剪到各组时段，百分比变化与百分点差见只读查询 compare；一次通过仅按首轮验收可确认的业务单元，缺验收/重开须标数据不足。请解释差异与验证建议：列出复杂度、样本选择、模型/Agent/策略变化等干扰因素，不得把相关性写成因果，耗时更短但失败或质量恶化、样本不足或候选全失败时不得称为高效。`,
    1600
  )
  const prompt = sanitizeText(
    `$analyze-task 范围：${a.label} vs ${b.label}。请对比两组样本并解释差异与验证建议：${question} 区分已验证事实、合理推断与数据不足；说明复杂度、样本选择与模型/Agent/策略变化等干扰因素；不得把相关性写成因果结论；若耗时更短但失败/一次通过/返工/重开变差、样本不足、口径不一致或候选全失败，不得称为高效。`,
    2000
  )
  return { summary, question, prompt }
}

export function buildComparison(opts) {
  const statsVersion = opts.statsVersion ?? COMPARISON_STATS_VERSION
  const minSamples = Math.max(1, opts.minSamples ?? COMPARISON_MIN_SAMPLES)
  const groupA = normalizeGroupInput(opts.groupA, 'A 组')
  const groupB = normalizeGroupInput(opts.groupB, 'B 组')

  const evalFor = (input) => {
    const out = []
    const seenEvents = new Set()
    for (const task of opts.tasks) {
      const ev = evaluateTask(task, input.filter, { nowSec: opts.nowSec, statsVersion, seenEvents })
      if (ev) out.push(ev)
    }
    return out
  }

  const projectLabel = sanitizeText(opts.projectLabel || '当前范围', 80)
  const resultA = buildGroup('A', groupA, evalFor(groupA), { minSamples, timezone: opts.timezone, projectLabel })
  const resultB = buildGroup('B', groupB, evalFor(groupB), { minSamples, timezone: opts.timezone, projectLabel })
  const deltas = buildDeltas(resultA, resultB)
  const confounders = buildConfounders(resultA, resultB, minSamples)
  const versionMismatch = Boolean(confounders.find((c) => c.code === 'stats_version')?.detected)
  const qualityGuard = buildQualityGuard(resultA, resultB, minSamples, versionMismatch)
  const report = buildReport(
    resultA,
    resultB,
    deltas,
    confounders,
    qualityGuard,
    opts.pendingTokens ?? 0,
    opts.pendingEvents ?? 0
  )
  const ai = buildAiHandoff(resultA, resultB, deltas, confounders, qualityGuard, report.causalityNote)

  const scopeLabel = `${projectLabel} · ${resultA.label} vs ${resultB.label} · 可用样本 A=${resultA.includedCount}/${resultA.sampleCount}、B=${resultB.includedCount}/${resultB.sampleCount}`
  const filterRules = [
    `统计版本：${statsVersion}`,
    '两组筛选条件可见；样本列表列出每个任务的纳入/排除原因、完成条件、业务单元验收/重开、模型、Agent、策略与复杂度（依赖数）',
    '时段按左闭右开 [start, end) 与派发区间是否相交筛选任务；实际历时取组内所选派发最早开始到最晚结束，累计派发时长（每个派发裁剪时长之和）另列并单列差值，二者不可混称',
    'Token 按派发归因事件去重后裁剪到组时段 [start, end)：跨时段同一派发只计该时段内事件，事件去重键由会话+事件键构成；仅有会话汇总的派发在时段有界时不能按跨界拆分，计为未知/缺失，仅在时间不限定时才按全量汇总账单计入',
    '质量口径复用业务交付单元的一次通过：仅首轮验收结果可确认（首轮通过或失败）的业务单元进入分母；完成但缺少验收记录或未验收显示未知，不按通过计入；重开缺少事件记录时显示未知而非未重开',
    '失败率与返工率按终态任务质量分母计算，不因用量缺失隐藏已确认失败；返工与协作分类仅按已确认派发（isRework / workload=sync），不因多次派发、仅 follow_up 或仅失败终态把整项任务判为返工',
    '分布：中位数（偶数取中间两项均值）；P90 取升序第 ceil(0.9×n) 项；实际历时与 Token 分布仅纳入终态、已派发且口径完整的样本',
    '连续指标差异用百分比变化 (后 − 前) ÷ 前 × 100，前值为零只展示绝对变化；比例差异用百分点差（后 − 前），不写成百分比变化',
    '不合成单一效率总分；A/B 任一组样本不足、统计版本或口径不一致、候选组全部失败、存在未完成样本、首轮验收不可确认或质量恶化时不能判定为高效',
    '报告只说明观察到的相关差异与干扰因素，不将相关性写成因果结论'
  ]

  return {
    projectKey: opts.projectKey ?? null,
    statsVersion,
    minSamples,
    scopeLabel,
    scopeNote:
      '两组样本均来自当前固定/实时项目范围；实际历时、累计派发、Token 与质量并列展示，未完成与缺失项单列；Token 按去重事件裁剪到各组时段，差异仅作描述，不作因果或异常判定。',
    filterRules,
    pendingTokens: opts.pendingTokens ?? 0,
    pendingEvents: opts.pendingEvents ?? 0,
    available: buildAvailable(opts.tasks),
    groups: { A: resultA, B: resultB },
    deltas,
    qualityGuard,
    confounders,
    report,
    ai,
    note: '对比只描述两组实际样本的差异与干扰因素；不把相关性写成因果，不以耗时短直接判定高效；累计派发与实际历时分开列示。'
  }
}
