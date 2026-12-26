// Box-selection usage projection shared by the Worker query, read-only CLI and deterministic report.
// Pure deterministic math over deduped snapshot turns: left-closed right-open windows, raw-event
// totals, bucket aggregation on zoom-out, cumulative baseline, model price coverage, peak call
// linkage (non-causal) and background evidence outside the window listed separately.

import {
  MODEL_PRICING_BASIS,
  MODEL_PRICING_CATALOG_VERSION,
  MODEL_PRICING_EFFECTIVE_FROM,
  MODEL_PRICING_SOURCE,
  MODEL_PRICING_SOURCE_URL,
  MODEL_PRICING_VERIFIED_AT,
  lookupModelPrice
} from './modelPricing.mjs'

const HOST_VERIFICATION_MESSAGE =
  '当前宿主无法核验调用方会话与授权范围；仅提供已脱敏摘要、任务与逐轮用量，不开放追踪与证据正文'
const MAX_BUCKETS = 5000
const MAX_MARKERS = 500
const BACKGROUND_USAGE_LIMIT = 5
const BACKGROUND_TRACE_LIMIT = 10
const ADJACENT_RADIUS_SEC = 120
const ADJACENT_TOOL_LIMIT = 5
const BACKGROUND_NOTE = '窗外背景证据单列，不计入选区用量、累计、峰值与因果判断；仅作起因线索。'
const CROSS_WINDOW_GAP = {
  code: 'cross_scope_window',
  message: '查询窗口超出固定范围，不返回范围外选区用量与背景证据'
}
const CROSS_DISPATCH_GAP = {
  code: 'cross_scope_dispatch',
  message: '筛选派发超出固定快照范围，不返回范围外选区用量'
}
const HOST_GAP = { code: 'host_verification_unavailable', message: HOST_VERIFICATION_MESSAGE }

function round1(v) {
  return Math.round(v * 10) / 10
}

function round3(v) {
  return Math.round(v * 1000) / 1000
}

function round6(v) {
  return Math.round(v * 1e6) / 1e6
}

function finite(v) {
  return typeof v === 'number' && Number.isFinite(v)
}

function str(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

function emptyUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, nonCache: 0, turns: 0, cacheHitRate: 0 }
}

function emptyCumulative() {
  return { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
}

function usageFromEvents(events) {
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  for (const ev of events) {
    input += ev.input
    output += ev.output
    cacheRead += ev.cacheRead
    cacheWrite += ev.cacheWrite
  }
  const denom = input + cacheRead
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
    nonCache: input + output + cacheWrite,
    turns: events.length,
    cacheHitRate: denom > 0 ? round1((cacheRead / denom) * 100) : 0
  }
}

function cumulativeFromUsage(u) {
  return { total: u.total, input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite }
}

function addCumulative(base, usage) {
  return {
    total: base.total + usage.total,
    input: base.input + usage.input,
    output: base.output + usage.output,
    cacheRead: base.cacheRead + usage.cacheRead,
    cacheWrite: base.cacheWrite + usage.cacheWrite
  }
}

function emptyPricing(note) {
  return {
    currency: 'USD',
    unit: 'per_1M_tokens',
    catalogVersion: MODEL_PRICING_CATALOG_VERSION,
    source: MODEL_PRICING_SOURCE,
    sourceUrl: MODEL_PRICING_SOURCE_URL,
    basis: MODEL_PRICING_BASIS,
    effectiveFrom: MODEL_PRICING_EFFECTIVE_FROM,
    verifiedAt: MODEL_PRICING_VERIFIED_AT,
    referenceEstimate: true,
    models: [],
    pricedSubtotal: 0,
    pricedTurns: 0,
    pricedModels: [],
    partialModels: [],
    unpricedModels: [],
    uncoveredTokens: 0,
    uncoveredTurns: 0,
    note: note || '仅汇总已定价模型的小计；缺价、分项价格不全或缓存写期限未确认的模型不计入金额，也不按零价处理。'
  }
}

function buildPricing(events) {
  // Judge each deduped usage event first, then aggregate by model. This keeps a priced
  // event's cost and coverage intact when another event of the same model lacks a price
  // (e.g. unresolved cache write TTL) and makes the result independent of record order.
  const byModel = new Map()
  for (const ev of events) {
    const model = ev.model || 'unknown'
    const lookup = lookupModelPrice(model)
    let priced = false
    let reason = null
    let costRaw = 0
    const up = lookup.unitPrices
    if (!lookup.priced || !up) {
      reason = lookup.reason || 'price_missing'
    } else {
      const ttlUnconfirmed = ev.cacheWrite > 0 && !finite(up.cacheWrite) && lookup.cacheWriteTtlRequired
      const missingComponent =
        (ev.input > 0 && !finite(up.input)) ||
        (ev.output > 0 && !finite(up.output)) ||
        (ev.cacheRead > 0 && !finite(up.cacheRead)) ||
        (!ttlUnconfirmed && ev.cacheWrite > 0 && !finite(up.cacheWrite))
      if (ttlUnconfirmed) reason = 'cache_write_ttl_unconfirmed'
      else if (missingComponent) reason = 'price_incomplete'
      else {
        priced = true
        costRaw =
          (ev.input / 1e6) * up.input +
          (ev.output / 1e6) * up.output +
          (ev.cacheRead / 1e6) * up.cacheRead +
          (ev.cacheWrite / 1e6) * up.cacheWrite
      }
    }
    const key =
      typeof ev.turnId === 'string' && ev.turnId
        ? ev.turnId
        : `${ev.at ?? ''}|${ev.input ?? 0}|${ev.output ?? 0}|${ev.cacheRead ?? 0}|${ev.cacheWrite ?? 0}`
    const list = byModel.get(model) ?? []
    list.push({
      key,
      input: ev.input ?? 0,
      output: ev.output ?? 0,
      cacheRead: ev.cacheRead ?? 0,
      cacheWrite: ev.cacheWrite ?? 0,
      total: (ev.input ?? 0) + (ev.output ?? 0) + (ev.cacheRead ?? 0) + (ev.cacheWrite ?? 0),
      priced,
      reason,
      costRaw,
      lookup
    })
    byModel.set(model, list)
  }

  const aggregated = []
  for (const [model, rawList] of byModel) {
    const list = rawList.slice().sort((a, b) => a.key.localeCompare(b.key))
    const tokens = { model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, turns: 0 }
    let pricedTurns = 0
    let uncoveredTurns = 0
    let pricedTokens = 0
    let uncoveredTokens = 0
    let costSum = 0
    const reasons = []
    for (const item of list) {
      tokens.input += item.input
      tokens.output += item.output
      tokens.cacheRead += item.cacheRead
      tokens.cacheWrite += item.cacheWrite
      tokens.total += item.total
      tokens.turns += 1
      if (item.priced) {
        pricedTurns += 1
        pricedTokens += item.total
        costSum += item.costRaw
      } else {
        uncoveredTurns += 1
        uncoveredTokens += item.total
        if (item.reason && !reasons.includes(item.reason)) reasons.push(item.reason)
      }
    }
    reasons.sort()
    const lookup = list[0].lookup
    aggregated.push({
      model,
      tokens,
      priced: uncoveredTurns === 0 && pricedTurns > 0,
      partiallyPriced: pricedTurns > 0 && uncoveredTurns > 0,
      currency: lookup.currency,
      unitPrices: lookup.unitPrices,
      source: lookup.source,
      sourceUrl: lookup.sourceUrl,
      basis: lookup.basis,
      effectiveFrom: lookup.effectiveFrom,
      verifiedAt: lookup.verifiedAt,
      referenceEstimate: lookup.referenceEstimate,
      catalogVersion: lookup.catalogVersion,
      cost: pricedTurns > 0 ? round6(costSum) : null,
      pricedTurns,
      uncoveredTurns,
      pricedTokens,
      uncoveredTokens,
      uncoveredReasons: reasons,
      reason: reasons.length === 0 ? null : reasons.length === 1 ? reasons[0] : 'mixed_unpriced',
      costSum
    })
  }
  aggregated.sort((a, b) => b.tokens.total - a.tokens.total || a.model.localeCompare(b.model))
  const models = []
  const pricedModels = []
  const partialModels = []
  const unpricedModels = []
  let pricedSubtotalRaw = 0
  let pricedTurns = 0
  let uncoveredTokens = 0
  let uncoveredTurns = 0
  for (const entry of aggregated) {
    const { costSum, ...model } = entry
    models.push(model)
    pricedSubtotalRaw += costSum
    pricedTurns += model.pricedTurns
    uncoveredTokens += model.uncoveredTokens
    uncoveredTurns += model.uncoveredTurns
    if (model.uncoveredTurns === 0) pricedModels.push(model.model)
    else if (model.pricedTurns > 0) partialModels.push(model.model)
    else unpricedModels.push(model.model)
  }
  return {
    currency: 'USD',
    unit: 'per_1M_tokens',
    catalogVersion: MODEL_PRICING_CATALOG_VERSION,
    source: MODEL_PRICING_SOURCE,
    sourceUrl: MODEL_PRICING_SOURCE_URL,
    basis: MODEL_PRICING_BASIS,
    effectiveFrom: MODEL_PRICING_EFFECTIVE_FROM,
    verifiedAt: MODEL_PRICING_VERIFIED_AT,
    referenceEstimate: true,
    models,
    pricedSubtotal: round6(pricedSubtotalRaw),
    pricedTurns,
    pricedModels,
    partialModels,
    unpricedModels,
    uncoveredTokens,
    uncoveredTurns,
    note:
      uncoveredTurns > 0
        ? '仅汇总已定价轮次的小计；缺价、分项价格不全或缓存写期限未确认的轮次不计入金额，也不按零价处理，未覆盖量单列。'
        : '全部选区轮次均有价格来源，金额为按分项公开单价计算的参考估算小计。'
  }
}

function normalizeFilters(raw, scope) {
  const dispatchId = str(raw?.dispatchId)
  const windowStart = finite(raw?.windowStart) ? raw.windowStart : null
  const windowEnd = finite(raw?.windowEnd) ? raw.windowEnd : null
  let granularity = raw?.granularity === 'buckets' ? 'buckets' : 'events'
  let bucketSec = null
  if (granularity === 'buckets') {
    bucketSec = finite(raw?.bucketSec) && raw.bucketSec >= 1 ? Math.floor(raw.bucketSec) : 60
  } else if (raw?.granularity == null && finite(raw?.bucketSec) && raw.bucketSec >= 1) {
    granularity = 'buckets'
    bucketSec = Math.floor(raw.bucketSec)
  }
  const sel = scope?.selection && finite(scope.selection.start) && finite(scope.selection.end) ? scope.selection : null
  const effectiveWindowStart = windowStart !== null ? windowStart : sel ? sel.start : finite(scope?.windowStart) ? scope.windowStart : null
  const effectiveWindowEnd = windowEnd !== null ? windowEnd : sel ? sel.end : finite(scope?.windowEnd) ? scope.windowEnd : null
  return {
    dispatchId,
    windowStart: effectiveWindowStart,
    windowEnd: effectiveWindowEnd,
    granularity,
    bucketSec
  }
}

function emptyData(filters, window, gaps, notes) {
  return {
    filters,
    window: {
      start: finite(window.start) ? window.start : 0,
      end: finite(window.end) ? window.end : 0,
      asOf: finite(window.asOf) ? window.asOf : 0,
      asOfIso: window.asOfIso || '',
      clippedByAsOf: Boolean(window.clippedByAsOf)
    },
    status: 'unknown',
    usage: emptyUsage(),
    coordinator: { usage: emptyUsage(), events: 0, estimated: true },
    pending: { total: 0, events: 0, reasons: [] },
    turns: 0,
    cumulativeStart: emptyCumulative(),
    cumulativeEnd: emptyCumulative(),
    granularity: filters.granularity,
    bucketSec: filters.bucketSec,
    bucketCount: 0,
    points: [],
    buckets: [],
    peak: null,
    pricing: emptyPricing(),
    markers: {
      access: 'unverified',
      events: [],
      total: 0,
      truncated: false,
      gaps: [HOST_GAP]
    },
    background: { usage: [], trace: [], note: BACKGROUND_NOTE },
    gaps,
    notes
  }
}

function eventAnchor(ev) {
  if (ev.kind === 'compaction' || ev.kind === 'error') return finite(ev.at) ? ev.at : null
  if (finite(ev.at)) return ev.at
  if (finite(ev.end)) return ev.end
  if (finite(ev.start)) return ev.start
  return null
}

function traceInWindow(ev, start, end) {
  if (finite(ev.start) && finite(ev.end) && ev.end >= ev.start) {
    return ev.end > start && ev.start < end
  }
  const anchor = eventAnchor(ev)
  return anchor !== null && anchor >= start && anchor < end
}

function toMarker(ev) {
  return {
    eventId: ev.eventId,
    kind: ev.kind,
    at: finite(ev.at) ? ev.at : null,
    start: finite(ev.start) ? ev.start : null,
    end: finite(ev.end) ? ev.end : null,
    durationSec: finite(ev.durationSec) ? ev.durationSec : null,
    state: ev.state,
    confidence: ev.confidence,
    dispatchId: ev.dispatchId ?? null,
    sessionId: ev.sessionId,
    toolFamily: ev.toolFamily ?? null,
    toolName: ev.toolName ?? null,
    errorClass: ev.errorClass ?? null,
    outcome: ev.outcome ?? null,
    usageTurnId: ev.usageTurnId ?? null,
    missing: Boolean(ev.missing)
  }
}

function callLinkFromEvent(ev, peak, relation, note) {
  return {
    eventId: ev ? ev.eventId : null,
    waterfallRowId: ev ? `event:${ev.eventId}` : `usage:${peak.turnId}`,
    kind: ev ? ev.kind : 'usage',
    dispatchId: ev?.dispatchId ?? peak.dispatchId ?? null,
    sessionId: ev?.sessionId ?? null,
    toolName: ev?.toolName ?? null,
    toolFamily: ev?.toolFamily ?? null,
    errorClass: ev?.errorClass ?? null,
    at: ev ? eventAnchor(ev) : peak.at,
    relation,
    causal: false,
    note
  }
}

function buildPeak(peakEvent, peakPoint, traceEvents, verified) {
  const peak = peakEvent
  let call = null
  const adjacent = []
  if (verified && Array.isArray(traceEvents) && traceEvents.length > 0) {
    const sameDispatch = (e) => peak.dispatchId === null || e.dispatchId === peak.dispatchId
    const directRank = (e) => {
      if (e.kind === 'tool') return e.outcome === 'error' ? 1 : 0
      if (e.kind === 'error') return 2
      if (e.kind === 'compaction') return 3
      return 4
    }
    const direct = traceEvents
      .filter((e) => e.usageTurnId === peak.turnId || e.turnId === peak.turnId)
      .slice()
      .sort((a, b) => directRank(a) - directRank(b) || a.eventId.localeCompare(b.eventId))
    if (direct.length > 0) {
      call = callLinkFromEvent(
        direct[0],
        peak,
        'same_usage_record',
        '同一记录携带用量，仅用于定位调用，不直接认定新增输入的因果。'
      )
    }
    const anchorOf = (e) => eventAnchor(e)
    const tools = traceEvents.filter((e) => {
      if (e.kind !== 'tool') return false
      if (!sameDispatch(e)) return false
      if (e.usageTurnId === peak.turnId || e.turnId === peak.turnId) return false
      const anchor = anchorOf(e)
      if (anchor === null || peak.at === null) return false
      return Math.abs(peak.at - anchor) <= ADJACENT_RADIUS_SEC
    })
    for (const e of tools) {
      const anchor = anchorOf(e)
      adjacent.push({
        eventId: e.eventId,
        waterfallRowId: `event:${e.eventId}`,
        toolName: e.toolName ?? null,
        toolFamily: e.toolFamily ?? null,
        outcome: e.outcome ?? null,
        at: anchor,
        deltaSec: anchor !== null && peak.at !== null ? round3(Math.abs(peak.at - anchor)) : null,
        relation: 'time_adjacent',
        causal: false,
        note: '时间相邻的工具返回仅作线索，不直接认定为新增输入的原因。'
      })
    }
    adjacent.sort((a, b) => (a.deltaSec ?? Infinity) - (b.deltaSec ?? Infinity) || a.eventId.localeCompare(b.eventId))
    if (!call) {
      const nearby = tools
        .slice()
        .sort((a, b) => {
          const da = Math.abs(peak.at - (anchorOf(a) ?? peak.at))
          const db = Math.abs(peak.at - (anchorOf(b) ?? peak.at))
          return da - db || a.eventId.localeCompare(b.eventId)
        })[0]
      if (nearby) {
        call = callLinkFromEvent(
          nearby,
          peak,
          'same_dispatch_nearby',
          '仅按时间相邻定位候选调用，不能直接认定为新增输入的原因。'
        )
      }
    }
  }
  if (!call) {
    call = callLinkFromEvent(
      null,
      peak,
      'usage_only',
      verified
        ? '未找到与该用量同一记录或附近时间相邻的调用，仅定位用量事件。'
        : '宿主未核验追踪明细，仅定位用量事件；不推断调用原因。'
    )
  }
  const adjacentToolReturns = adjacent.slice(0, ADJACENT_TOOL_LIMIT)
  return {
    turnId: peak.turnId,
    at: peak.at,
    total: peak.total,
    input: peak.input,
    output: peak.output,
    cacheRead: peak.cacheRead,
    cacheWrite: peak.cacheWrite,
    model: peak.model ?? null,
    dispatchId: peak.dispatchId ?? null,
    taskId: peak.taskId ?? null,
    runId: peak.runId ?? null,
    locate: {
      dispatchId: call.dispatchId ?? peak.dispatchId ?? null,
      waterfallRowId: call.waterfallRowId,
      eventId: call.eventId
    },
    call,
    adjacentToolReturns,
    causal: false,
    note:
      adjacentToolReturns.length > 0
        ? '峰值附近的工具返回仅按时间相邻列为线索，不直接认定为新增输入的原因；需结合同一记录、文件版本与压缩证据核对。'
        : '峰值按选区原始用量事件取最大值；不把时间相邻事件直接认定为新增输入原因。'
  }
}

/**
 * Build the full selection usage projection.
 * @param {object} input
 */
export function buildSelectionData(input) {
  const rawFilters = input?.filters || {}
  const scope = input?.scope || {}
  const filters = normalizeFilters(rawFilters, scope)
  const asOf = finite(input?.asOf) ? input.asOf : 0
  const asOfIso = str(input?.asOfIso) || (asOf > 0 ? new Date(asOf * 1000).toISOString() : '')
  const turnsAll = Array.isArray(input?.turns) ? input.turns : []
  const traceEvents = Array.isArray(input?.traceEvents) ? input.traceEvents : null
  const markersAccess = input?.markersAccess === 'verified' && traceEvents ? 'verified' : 'unverified'
  const markersGap = input?.markersGap && typeof input.markersGap === 'object' ? input.markersGap : HOST_GAP

  // Scope validation: never silently include a dispatch or window outside the frozen snapshot.
  if (filters.dispatchId !== null && Array.isArray(scope.dispatchIds) && !scope.dispatchIds.includes(filters.dispatchId)) {
    const win = { start: filters.windowStart ?? asOf, end: filters.windowEnd ?? asOf, asOf, asOfIso, clippedByAsOf: false }
    const data = emptyData(filters, win, [CROSS_DISPATCH_GAP], ['筛选派发不在固定快照范围内，未计入选区用量。'])
    data.markers = { access: 'unverified', events: [], total: 0, truncated: false, gaps: [markersGap] }
    return data
  }
  const scopeStart = finite(scope.windowStart) ? scope.windowStart : null
  const scopeEnd = finite(scope.windowEnd) ? scope.windowEnd : null
  if (
    (filters.windowStart !== null && scopeStart !== null && filters.windowStart < scopeStart) ||
    (filters.windowEnd !== null && scopeEnd !== null && filters.windowEnd > scopeEnd)
  ) {
    const win = { start: filters.windowStart ?? asOf, end: filters.windowEnd ?? asOf, asOf, asOfIso, clippedByAsOf: false }
    const data = emptyData(filters, win, [CROSS_WINDOW_GAP], ['查询窗口超出固定快照范围，未返回范围外用量与背景证据。'])
    data.markers = { access: 'unverified', events: [], total: 0, truncated: false, gaps: [markersGap] }
    return data
  }

  // Dedupe turns by turnId and filter by dispatch selection.
  const seenTurns = new Set()
  const candidateTurns = []
  for (const t of turnsAll) {
    if (!t || typeof t.turnId !== 'string' || seenTurns.has(t.turnId)) continue
    if (filters.dispatchId !== null && t.dispatchId !== filters.dispatchId) continue
    seenTurns.add(t.turnId)
    candidateTurns.push(t)
  }
  const timedWorker = []
  let missingWorker = 0
  let untimedWorker = 0
  for (const t of candidateTurns) {
    if (t.kind !== 'worker') continue
    if (t.missing || !finite(t.at)) {
      if (t.missing) missingWorker += 1
      else untimedWorker += 1
      continue
    }
    timedWorker.push(t)
  }
  timedWorker.sort((a, b) => a.at - b.at || a.turnId.localeCompare(b.turnId))

  let start = filters.windowStart
  let end = filters.windowEnd
  if (start === null) start = timedWorker.length > 0 ? timedWorker[0].at : end ?? asOf
  if (end === null) end = asOf
  const clippedByAsOf = end > asOf
  if (clippedByAsOf) end = asOf
  if (start > end) {
    const win = { start, end, asOf, asOfIso, clippedByAsOf }
    const data = emptyData(filters, win, [{ code: 'invalid_window', message: '选区起点晚于终点，未返回用量。' }], ['选区起点晚于终点。'])
    data.markers = {
      access: markersAccess,
      events: [],
      total: 0,
      truncated: false,
      gaps: markersAccess === 'verified' ? [] : [markersGap]
    }
    return data
  }
  const window = { start, end, asOf, asOfIso, clippedByAsOf }

  // Cumulative baseline: worker usage before the window start in the same frozen scope.
  const baselineRaw = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  const beforeTimed = []
  const afterTimed = []
  const inWindowRaw = []
  for (const t of timedWorker) {
    if (t.at < start) {
      beforeTimed.push(t)
      baselineRaw.input += t.input ?? 0
      baselineRaw.output += t.output ?? 0
      baselineRaw.cacheRead += t.cacheRead ?? 0
      baselineRaw.cacheWrite += t.cacheWrite ?? 0
    } else if (t.at >= end) {
      afterTimed.push(t)
    } else {
      inWindowRaw.push(t)
    }
  }
  const cumulativeStart = {
    total: baselineRaw.input + baselineRaw.output + baselineRaw.cacheRead + baselineRaw.cacheWrite,
    input: baselineRaw.input,
    output: baselineRaw.output,
    cacheRead: baselineRaw.cacheRead,
    cacheWrite: baselineRaw.cacheWrite
  }
  const usage = usageFromEvents(inWindowRaw)

  // Coordinator estimate (kept separate from Worker usage), pending attribution and status.
  const coordInWindow = []
  const pendingInWindow = []
  for (const t of candidateTurns) {
    if (t.kind === 'coordinator' && !t.missing && finite(t.at) && t.at >= start && t.at < end) coordInWindow.push(t)
    if (t.kind === 'pending' && finite(t.at) && t.at >= start && t.at < end) pendingInWindow.push(t)
  }
  const coordUsage = usageFromEvents(coordInWindow)
  const pendingReasonsMap = new Map()
  for (const t of pendingInWindow) {
    const reason = t.reason || 'unknown'
    const item = pendingReasonsMap.get(reason) || { reason, events: 0, tokens: 0 }
    item.events += 1
    item.tokens += t.total
    pendingReasonsMap.set(reason, item)
  }
  const pendingTotal = pendingInWindow.reduce((sum, t) => sum + (t.total ?? 0), 0)
  let status = 'ok'
  const workerTurnsInScope = timedWorker.length + missingWorker + untimedWorker
  if (workerTurnsInScope === 0 && inWindowRaw.length === 0) status = 'unknown'
  else if (missingWorker > 0 || untimedWorker > 0) status = inWindowRaw.length === 0 && missingWorker > 0 ? 'unknown' : 'partial'

  // Peak event (highest total; earliest then stable id on ties) is independent of zoom granularity.
  let peakRaw = null
  for (const t of inWindowRaw) {
    const total = (t.input ?? 0) + (t.output ?? 0) + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0)
    if (!peakRaw || total > peakRaw.total || (total === peakRaw.total && t.at < peakRaw.at) || (total === peakRaw.total && t.at === peakRaw.at && t.turnId < peakRaw.turnId)) {
      peakRaw = { ...t, total }
    }
  }

  const verified = markersAccess === 'verified'
  const peakEvent = peakRaw
    ? {
        turnId: peakRaw.turnId,
        at: peakRaw.at,
        total: peakRaw.total,
        input: peakRaw.input ?? 0,
        output: peakRaw.output ?? 0,
        cacheRead: peakRaw.cacheRead ?? 0,
        cacheWrite: peakRaw.cacheWrite ?? 0,
        model: peakRaw.model ?? null,
        dispatchId: peakRaw.dispatchId ?? null,
        taskId: peakRaw.taskId ?? null,
        runId: peakRaw.runId ?? null
      }
    : null
  const peak = peakEvent ? buildPeak(peakEvent, null, traceEvents, verified) : null

  const locateFor = (t) => {
    let call = null
    if (verified && traceEvents && traceEvents.length > 0) {
      const direct = traceEvents.find((e) => e.usageTurnId === t.turnId || e.turnId === t.turnId)
      if (direct) call = `event:${direct.eventId}`
    }
    return {
      dispatchId: t.dispatchId ?? null,
      waterfallRowId: call || `usage:${t.turnId}`,
      eventId: call ? call.slice('event:'.length) : null
    }
  }

  // Events mode points with cumulative baseline.
  const points = []
  let running = { ...cumulativeStart }
  for (const t of inWindowRaw) {
    const evUsage = usageFromEvents([t])
    running = addCumulative(running, evUsage)
    points.push({
      turnId: t.turnId,
      at: t.at,
      kind: t.kind,
      dispatchId: t.dispatchId ?? null,
      taskId: t.taskId ?? null,
      runId: t.runId ?? null,
      provider: t.provider || 'unknown',
      model: t.model || 'unknown',
      input: evUsage.input,
      output: evUsage.output,
      cacheRead: evUsage.cacheRead,
      cacheWrite: evUsage.cacheWrite,
      total: evUsage.total,
      nonCache: evUsage.nonCache,
      cumulative: { ...running },
      missing: Boolean(t.missing),
      provenance: t.provenance ?? null,
      attribution: t.attribution || '',
      reason: t.reason ?? null,
      isPeak: Boolean(peak && t.turnId === peak.turnId),
      locate: locateFor(t)
    })
  }

  // Buckets mode: dense buckets over [start, end), computed from raw events, never pixels.
  const buckets = []
  let bucketCount = 0
  let bucketSec = null
  if (filters.granularity === 'buckets' && filters.bucketSec !== null) {
    bucketSec = filters.bucketSec
    bucketCount = Math.max(0, Math.ceil((end - start) / bucketSec))
    if (bucketCount > MAX_BUCKETS) {
      const data = emptyData(
        filters,
        window,
        [{ code: 'bucket_too_small', message: `桶宽过小会生成超过 ${MAX_BUCKETS} 个桶（${bucketCount} 个），请增大桶宽或缩小选区` }],
        ['未展开桶，请增大桶宽。']
      )
      data.markers = {
        access: markersAccess,
        events: [],
        total: 0,
        truncated: false,
        gaps: markersAccess === 'verified' ? [] : [markersGap]
      }
      return data
    }
    const lists = Array.from({ length: bucketCount }, () => [])
    for (const t of inWindowRaw) {
      const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor((t.at - start) / bucketSec)))
      lists[idx].push(t)
    }
    let bucketRunning = { ...cumulativeStart }
    for (let i = 0; i < bucketCount; i += 1) {
      const list = lists[i]
      const bUsage = usageFromEvents(list)
      const startCum = { ...bucketRunning }
      bucketRunning = addCumulative(bucketRunning, bUsage)
      let bucketPeak = null
      for (const t of list) {
        const total = (t.input ?? 0) + (t.output ?? 0) + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0)
        if (!bucketPeak || total > bucketPeak.total || (total === bucketPeak.total && t.at < bucketPeak.at)) {
          bucketPeak = { turnId: t.turnId, at: t.at, total }
        }
      }
      buckets.push({
        index: i,
        bucketStart: start + i * bucketSec,
        bucketEnd: Math.min(end, start + (i + 1) * bucketSec),
        usage: bUsage,
        turns: bUsage.turns,
        peakTurnId: bucketPeak ? bucketPeak.turnId : null,
        peakAt: bucketPeak ? bucketPeak.at : null,
        cumulativeStart: startCum,
        cumulativeEnd: { ...bucketRunning },
        hasEvents: list.length > 0
      })
    }
  }

  const pricing = buildPricing(inWindowRaw)
  const cumulativeEnd = addCumulative(cumulativeStart, usage)

  // Background usage: nearest before/after events outside the window, listed separately, never counted.
  const backgroundUsage = []
  const pushBg = (t, position) => {
    if (backgroundUsage.length >= BACKGROUND_USAGE_LIMIT * 2) return
    const total = (t.input ?? 0) + (t.output ?? 0) + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0)
    backgroundUsage.push({
      turnId: t.turnId,
      kind: t.kind,
      at: finite(t.at) ? t.at : null,
      dispatchId: t.dispatchId ?? null,
      taskId: t.taskId ?? null,
      runId: t.runId ?? null,
      provider: t.provider || 'unknown',
      model: t.model || 'unknown',
      input: t.input ?? 0,
      output: t.output ?? 0,
      cacheRead: t.cacheRead ?? 0,
      cacheWrite: t.cacheWrite ?? 0,
      total,
      position,
      deltaSec: finite(t.at) ? round3(position === 'before' ? start - t.at : t.at - end) : null,
      counted: false,
      note: '窗口外背景用量，单列且不计入选区用量、累计与峰值。'
    })
  }
  for (const t of beforeTimed.slice().sort((a, b) => b.at - a.at || a.turnId.localeCompare(b.turnId)).slice(0, BACKGROUND_USAGE_LIMIT)) {
    pushBg(t, 'before')
  }
  for (const t of afterTimed.slice().sort((a, b) => a.at - b.at || a.turnId.localeCompare(b.turnId)).slice(0, BACKGROUND_USAGE_LIMIT)) {
    pushBg(t, 'after')
  }
  const coordBackground = []
  for (const t of candidateTurns) {
    if (t.kind !== 'coordinator' || t.missing || !finite(t.at)) continue
    if (t.at < start) coordBackground.push(t)
    else if (t.at >= end) coordBackground.push(t)
  }
  for (const t of coordBackground.slice().sort((a, b) => Math.abs(start - a.at) - Math.abs(start - b.at) || a.turnId.localeCompare(b.turnId)).slice(0, BACKGROUND_USAGE_LIMIT)) {
    pushBg(t, t.at < start ? 'before' : 'after')
  }

  // Trace markers inside the window and out-of-window trace background: verified panel binding only.
  let markers = {
    access: markersAccess,
    events: [],
    total: 0,
    truncated: false,
    gaps: verified ? [] : [markersGap]
  }
  const backgroundTrace = []
  if (verified && traceEvents) {
    const scopeTrace = filters.dispatchId !== null ? traceEvents.filter((e) => e.dispatchId === filters.dispatchId) : traceEvents
    const inWindow = scopeTrace.filter((e) => traceInWindow(e, start, end)).sort((a, b) => {
      const ta = eventAnchor(a) ?? Infinity
      const tb = eventAnchor(b) ?? Infinity
      return ta - tb || a.eventId.localeCompare(b.eventId)
    })
    markers = {
      access: 'verified',
      events: inWindow.slice(0, MAX_MARKERS).map(toMarker),
      total: inWindow.length,
      truncated: inWindow.length > MAX_MARKERS,
      gaps: inWindow.length > MAX_MARKERS
        ? [{ code: 'selection_markers_truncated', message: `选区内的追踪事件超过 ${MAX_MARKERS} 条，仅显示最近的 ${MAX_MARKERS} 条` }]
        : []
    }
    const outside = scopeTrace.filter((e) => !traceInWindow(e, start, end))
    const before = outside
      .filter((e) => {
        const a = eventAnchor(e)
        return a !== null && a < start
      })
      .sort((a, b) => (eventAnchor(b) ?? 0) - (eventAnchor(a) ?? 0) || a.eventId.localeCompare(b.eventId))
      .slice(0, BACKGROUND_TRACE_LIMIT)
      .map((e) => ({
        ...toMarker(e),
        position: 'before',
        deltaSec: round3(start - (eventAnchor(e) ?? start)),
        counted: false,
        note: '窗口外背景事件，单列且不计入选区用量与因果判断。'
      }))
    const after = outside
      .filter((e) => {
        const a = eventAnchor(e)
        return a !== null && a >= end
      })
      .sort((a, b) => (eventAnchor(a) ?? 0) - (eventAnchor(b) ?? 0) || a.eventId.localeCompare(b.eventId))
      .slice(0, BACKGROUND_TRACE_LIMIT)
      .map((e) => ({
        ...toMarker(e),
        position: 'after',
        deltaSec: round3((eventAnchor(e) ?? end) - end),
        counted: false,
        note: '窗口外背景事件，单列且不计入选区用量与因果判断。'
      }))
    backgroundTrace.push(...before, ...after)
  }

  const gaps = []
  if (missingWorker > 0 || untimedWorker > 0) {
    gaps.push({
      code: 'selection_missing_usage',
      message: `${missingWorker} 条缺失/仅汇总，${untimedWorker} 条缺少时间戳的 Worker 用量未计入选区用量`,
      count: missingWorker + untimedWorker
    })
  }
  if (peak && peak.adjacentToolReturns.length > 0) {
    gaps.push({
      code: 'adjacent_tool_not_causal',
      message: '峰值附近的时间相邻工具返回仅作线索，不直接认定为新增输入的原因'
    })
  }
  const notes = [
    `选区按左闭右开 [${start}, ${end}) 使用原始去重用量事件重算，不按像素或持续时间均摊。`,
    `累计起点为窗口前累计 ${cumulativeStart.total} Token；窗口后累计 ${cumulativeEnd.total} Token。`
  ]
  if (filters.granularity === 'buckets') {
    notes.push(`缩小按桶汇总：桶宽 ${bucketSec} 秒，共 ${bucketCount} 个桶；桶合计与事件模式一致。`)
  } else {
    notes.push('放大到原始用量事件：逐点列出并用累计起点推导累计量。')
  }
  if (clippedByAsOf) notes.push(`选区终点晚于固定截止时刻 ${asOfIso}，已按截止时刻截断。`)
  if (coordInWindow.length > 0) notes.push('协调者用量为区间估算，单列且不并入 Worker 选区用量。')
  if (pendingInWindow.length > 0) notes.push('归属待定用量单列，不计入任何派发或选区 Worker 用量。')

  return {
    filters,
    window,
    status,
    usage,
    coordinator: { usage: coordUsage, events: coordInWindow.length, estimated: true },
    pending: {
      total: pendingTotal,
      events: pendingInWindow.length,
      reasons: [...pendingReasonsMap.values()].sort((a, b) => a.reason.localeCompare(b.reason))
    },
    turns: usage.turns,
    cumulativeStart,
    cumulativeEnd,
    granularity: filters.granularity,
    bucketSec,
    bucketCount,
    points,
    buckets,
    peak,
    pricing,
    markers,
    background: { usage: backgroundUsage, trace: backgroundTrace, note: BACKGROUND_NOTE },
    gaps,
    notes
  }
}

/** Safe report projection; identical for Worker report and read-only CLI report. */
export function selectionReportProjection(data) {
  return {
    filters: data.filters,
    window: data.window,
    status: data.status,
    usage: data.usage,
    coordinator: data.coordinator,
    pending: data.pending,
    cumulativeStart: data.cumulativeStart,
    cumulativeEnd: data.cumulativeEnd,
    peak: data.peak,
    pricing: data.pricing,
    background: {
      usage: data.background.usage,
      trace: data.markers.access === 'verified' ? data.background.trace : [],
      note: data.background.note
    },
    gaps: data.gaps,
    notes: data.notes
  }
}

/**
 * Shared pagination for Worker and CLI: summary/peak/pricing/background always cover the full
 * selection; only points/buckets are sliced, so pagination and zoom never change totals.
 */
export function paginateSelectionResponse(meta, data, opts) {
  const limit = Math.max(1, Math.floor(Number(opts?.limit) || 200))
  const offset = Math.max(0, Math.floor(Number(opts?.offset) || 0))
  const budgetBytes = Math.max(1024, Math.floor(Number(opts?.budgetBytes) || 500 * 1024))
  const reserve = 16
  const allItems = data.granularity === 'buckets' ? data.buckets : data.points
  const total = allItems.length
  const capped = allItems.slice(offset, offset + limit)
  const emptyData = { ...data, points: [], buckets: [] }
  const makePage = (returned) => {
    const nextOffset = offset + returned
    const hasMore = nextOffset < total
    return {
      kind: 'selection',
      limit,
      offset,
      returned,
      total,
      hasMore,
      nextCursor: hasMore ? `o:${nextOffset}` : null,
      bytes: 0,
      budgetBytes,
      paged: hasMore,
      note: hasMore ? '单次响应不超过 500 KiB，本页已截断；请使用 nextCursor 继续分页' : null
    }
  }
  const basePage = makePage(0)
  const baseBytes = Buffer.byteLength(JSON.stringify({ meta, kind: 'selection', page: basePage, data: emptyData }), 'utf8')
  const chosen = []
  let extra = 0
  for (const item of capped) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8')
    const nextExtra = extra + (chosen.length > 0 ? 1 : 0) + itemBytes
    if (chosen.length > 0 && baseBytes + nextExtra + reserve > budgetBytes) break
    if (chosen.length === 0 && baseBytes + nextExtra + reserve > budgetBytes) {
      const err = new Error('单条记录超过 500 KiB 响应预算，无法分页返回；请缩小选区或增大桶宽。')
      err.code = 'response_too_large'
      throw err
    }
    chosen.push(item)
    extra = nextExtra
  }
  const page = makePage(chosen.length)
  const outData = {
    ...data,
    points: data.granularity === 'buckets' ? [] : chosen,
    buckets: data.granularity === 'buckets' ? chosen : []
  }
  const response = {
    meta,
    kind: 'selection',
    page: { ...page, bytes: 0 },
    data: outData
  }
  response.page.bytes = Buffer.byteLength(JSON.stringify(response), 'utf8')
  if (response.page.bytes > budgetBytes) {
    const err = new Error('单次面板响应超过 500 KiB 预算，请缩小分页大小。')
    err.code = 'response_too_large'
    throw err
  }
  return response
}
