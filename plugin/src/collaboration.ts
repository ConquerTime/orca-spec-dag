import { classifyStep, compileReworkRegex } from './projection.ts'
import {
  computeTimeMetrics,
  mergeRanges,
  normalizeDispatchTime,
  unionSeconds,
  peakOverlap,
  type TimeRange
} from './timeStats.ts'
import { computeTimelineTokenUsage } from './tokenUsage.ts'
import { computeCoordinatorLedger } from './coordinatorUsage.ts'
import { median } from './stats.mjs'
import { hashId } from './traceUtils.mjs'
import { parseTsSec, type LocalTaskRecord } from './localOrchestration.ts'
import { repoIdFromWorktreeId } from './discovery.ts'
import { sanitizeText, type LocalDispatchRecord as Dispatch, type LocalRunsBundle } from './localOrchestration.ts'
import type {
  DashboardPayload,
  SnapshotTraceEvent,
  ReplayData,
  ReplayAttempt,
  CollaborationScope,
  Finding,
  FlowRow,
  PluginSettings
} from './protocol.ts'
import { inWindow, windowForRange } from './timeStats.ts'
import type { TokenCollectionResult } from './tokenTailer.ts'

export type Thread = {
  id: string
  run: string
  dispatch: string
  created: number
  answered: number | null
  closed: boolean
  blockedStart?: number | null
  blockedEnd?: number | null
}
type Context = {
  threads?: Thread[] | null
  scope: CollaborationScope
  dashboard: DashboardPayload
  bundle: LocalRunsBundle
  tokenResult: TokenCollectionResult
  settings: PluginSettings
  nowSec: number
  excludedSessions?: Set<string>
}

export function brief({ rows, ...item }: Finding) {
  return { ...item, hasEvidence: rows.some((r) => r.ids.length > 0), total: rows.length }
}

const key = (d: Dispatch) => d.runId + '::' + d.taskId
const failed = (d: Dispatch) =>
  /^(failed|stopped|error|aborted|timeout|timed_out|circuit_broken|abandoned)$/.test(d.status)
const statusNames = new Map(
  Object.entries({
    completed: '已完成',
    succeeded: '已完成',
    done: '已完成',
    blocked: '阻塞',
    failed: '失败未恢复',
    in_progress: '处理中',
    running: '处理中',
    pending: '待处理',
    cancelled: '已取消',
    canceled: '已取消',
    stopped: '已停止',
    waiting: '等待中',
    ready: '就绪'
  })
)
const status = (s?: string) => statusNames.get(s ?? '') ?? '未知'
const label = (t?: LocalTaskRecord) => sanitizeText(t?.title || t?.id || '任务信息缺失', 90)
function grouped<T>(items: T[], id: (v: T) => string) {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const k = id(item)
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k)!.push(item)
  }
  return groups
}

export function buildCollaboration(input: Context) {
  const { scope, dashboard, bundle, nowSec } = input
  const { start } = windowForRange(scope.range ?? 'all', nowSec)
  const ws = scope.windowStart ?? start
  const we = Math.min(scope.windowEnd ?? nowSec, nowSec)
  if (!Number.isFinite(we) || (ws !== null && (!Number.isFinite(ws) || ws >= we))) throw new Error('时间范围无效')
  const inside = (t: number | null) => t !== null && inWindow(t, ws, we)
  const specs = scope.runId ? [] : dashboard.specs.filter((s) => !scope.specKey || s.specKey === scope.specKey)
  if (scope.specKey && !specs.length) throw new Error('原需求已失效，请重新选择')
  const links = specs.flatMap((s) => [...new Set([s.currentRunId, ...s.historicalRunIds])].filter(Boolean))
  const runs = new Set(scope.runId ? [scope.runId] : links)
  const project = !scope.runId && scope.entityKind === 'project'
  const all = [...new Map(bundle.allDispatches.map((d) => [d.dispatchId, d])).values()]
    .filter(
      (d) =>
        !input.excludedSessions?.has(d.assigneeSessionId) &&
        !input.excludedSessions?.has(bundle.runs.get(d.runId)?.coordinatorSessionId ?? '')
    )
    .sort((a, b) => (a.startTs ?? Infinity) - (b.startTs ?? Infinity) || a.dispatchId.localeCompare(b.dispatchId))
  const omitted = new Map<string, number>()
  const mixed = new Set([...runs].filter((id): id is string => !!id && !!bundle.mixedRuns?.has(id)))
  let unknown = 0
  let denominator = 0
  const dispatches = all.filter((d) => {
    const linked = runs.has(d.runId)
    if (project) {
      const repo = repoIdFromWorktreeId(d.worktreeId)
      if (!repo || repo !== scope.projectKey) {
        if (linked) {
          mixed.add(d.runId)
          if (!repo && inside(d.startTs)) unknown++
        }
        return false
      }
    }
    if (inside(d.startTs) && (project || linked)) {
      denominator++
      if (!linked) omitted.set(d.runId, (omitted.get(d.runId) ?? 0) + 1)
    }
    return linked && (d.startTs === null || d.startTs < nowSec)
  })
  const fresh = dispatches.filter((d) => inside(d.startTs))
  const tasks = new Map<string, LocalTaskRecord>()
  const downstream = new Map<string, string[]>()
  for (const rid of runs) {
    if (!rid) continue
    for (const t of bundle.tasksByRun.get(rid) ?? []) {
      tasks.set(rid + '::' + t.id, t)
    }
  }
  const byTask = grouped(dispatches, key)
  for (const [id, t] of tasks) {
    if (mixed.has(t.runId) && !byTask.has(id)) continue
    for (const dep of t.deps) {
      const parent = t.runId + '::' + dep
      downstream.set(parent, [...(downstream.get(parent) ?? []), label(t)])
    }
  }
  const findings: Finding[] = []
  function add(item: Omit<Finding, 'id' | 'time'>) {
    const id = item.kind + '-' + hashId(JSON.stringify(item.rows.map((r) => [r.at, r.taskRef, r.ids]).sort()))
    findings.push({ ...item, id, time: item.rows.reduce((time, r) => Math.max(time, r.at ?? 0), 0) })
  }
  const seen = new Set<string>()
  function recovery(batch: Dispatch[], prior = false) {
    const rows: FlowRow[] = []
    for (const [id, attempts] of grouped(batch, key)) {
      const t = tasks.get(id)
      const last = attempts[attempts.length - 1]
      const outcome = (parseTsSec(t?.completedAt) ?? 0) >= nowSec ? '未知' : status(t?.status)
      const blocked = outcome === '阻塞'
      if (prior && (!blocked || seen.has(id))) continue
      seen.add(id)
      const others = (byTask.get(id) ?? []).filter((d) => d.dispatchId !== last.dispatchId)
      const later = others.filter((d) => last.endTs !== null && d.startTs !== null && d.startTs >= last.endTs)
      const retry = later.find((d) => d.retryOfDispatchId === last.dispatchId)
      const next = retry ?? later[0]
      const uncertain = others.some(
        (d) => d.startTs === null || (last.endTs !== null && d.startTs < last.endTs && (d.endTs ?? nowSec) > last.endTs)
      )
      const relation = retry
        ? '显式重试'
        : later.length > 1 || uncertain
          ? '重派关系待核实'
          : next
            ? '同任务重派'
            : '无重派记录'
      const deps = downstream.get(id) ?? []
      const inherited = prior && ws !== null && last.startTs !== null && last.startTs < ws
      const note = [
        prior ? (inherited ? '此前遗留' : '状态为阻塞') : attempts.length + ' 次失败或停止',
        next && !retry ? '可能为恢复，未确认重试关系' : '',
        next ? '再次派发后' + status(next.status) : outcome === '已完成' ? '完成路径待核实' : '',
        (parseTsSec(t?.completedAt) ?? 0) >= we && outcome === '已完成' ? '窗后恢复' : '',
        deps.length ? '下游 ' + deps.length + ' 项 · ' + deps.slice(0, 2).join('、') : '未见登记下游',
        '验收另核'
      ]
        .filter(Boolean)
        .join(' · ')
      rows.push({
        run: last.runId,
        label: label(t),
        relation,
        outcome,
        note,
        at: last.endTs ?? last.startTs,
        until: next?.startTs ?? null,
        ids: [...attempts.map((d) => d.dispatchId), ...later.map((d) => d.dispatchId)]
      })
    }
    if (!rows.length) return
    const blocked = rows.filter((r) => r.outcome === '阻塞').length
    const done = rows.filter((r) => r.outcome === '已完成').length
    rows.sort((a, b) => Number(b.outcome === '阻塞') - Number(a.outcome === '阻塞'))
    add({
      kind: 'failure',
      rank: blocked ? 0 : 1,
      count: rows.length,
      rows,
      title: blocked ? blocked + ' 个任务仍标为阻塞' : rows.length + ' 个任务的恢复情况',
      fact: prior
        ? '截止时仍需核对下游，含未解决的历史任务。'
        : batch.length + ' 次失败或停止，涉及 ' + rows.length + ' 个任务，' + done + ' 个后来完成。',
      gap: '时间接近不能证明同一故障。任务完成仍需核实验收。',
      action: blocked ? '先确认下游是否已有替代交付，再决定恢复或转交。' : '核实末次失败的去向和完成依据。',
      verify: '复查每个受影响任务的恢复记录、下游和验收结果。'
    })
  }
  const failures = dispatches
    .filter((d) => failed(d) && inside(d.endTs) && (d.startTs === null || d.endTs! >= d.startTs))
    .sort((a, b) => a.endTs! - b.endTs! || a.dispatchId.localeCompare(b.dispatchId))
  const singles: Dispatch[] = []
  for (let i = 0; i < failures.length;) {
    let j = i + 1
    while (j < failures.length && failures[j].endTs! < failures[i].endTs! + 120) j++
    const batch = failures.slice(i, j)
    if (new Set(batch.map(key)).size >= 3) {
      recovery(batch)
      i = j
    } else singles.push(failures[i++])
  }
  for (const [id, group] of grouped(singles, key)) if (!seen.has(id)) recovery(group)
  const blocked = [...byTask]
    .filter(([id]) => !seen.has(id) && tasks.get(id)?.status === 'blocked')
    .map(([, list]) => list[list.length - 1])
  recovery(blocked, true)

  const existing = new Set(bundle.allDispatches.map(key))
  const unassigned = [...tasks].filter(
    ([id, t]) =>
      t.status === 'blocked' &&
      !existing.has(id) &&
      !mixed.has(t.runId) &&
      !input.excludedSessions?.has(bundle.runs.get(t.runId)?.coordinatorSessionId ?? '') &&
      (parseTsSec(t.createdAt) ?? 0) < we
  )
  if (unassigned.length)
    add({
      kind: 'failure',
      rank: 0,
      count: unassigned.length,
      title: unassigned.length + ' 个任务在首次派发前阻塞',
      fact: '任务已标记阻塞，尚未找到派发记录。',
      gap: '没有可核验的派发，无法判断是否在等审批。',
      action: '核对前置任务与待人工事项，确认何时具备执行条件。',
      verify: '检查就绪时间、首次派发及验收结果。',
      rows: unassigned.map(([id, t]) => ({
        run: t.runId,
        label: label(t),
        relation: '尚未派发',
        outcome: '阻塞',
        note: '登记前置 ' + t.deps.length + ' 项 · 下游 ' + (downstream.get(id)?.length ?? 0) + ' 项',
        at: parseTsSec(t.createdAt),
        until: null,
        ids: [],
        taskRef: hashId(id)
      }))
    })
  const byId = new Map(dispatches.map((d) => [d.dispatchId, d]))
  const reworkRegex = compileReworkRegex(input.settings.reworkPattern)
  const fixes = new Set<string>()
  for (const [id, ds] of byTask) {
    const t = tasks.get(id)
    if (!t) continue
    const result = classifyStep({
      title: t.title,
      status: t.status,
      dispatches: ds,
      turns: 0,
      reworkRegex,
      highTurnsThreshold: input.settings.highTurnsThreshold
    })
    for (const dc of result.dispatchClasses) {
      if (dc.dispatchId && dc.isRework && (dc.reasonCode !== 'retry_of' || failedParent(byId, dc.dispatchId)))
        fixes.add(dc.dispatchId)
    }
  }
  const timeOptions = { windowStart: ws, windowEnd: we, nowSec }
  const metrics = computeTimeMetrics(
    dispatches.map((d) => ({ ...d, rework: fixes.has(d.dispatchId) })),
    timeOptions
  )
  const ranges = dispatches.flatMap((d) => {
    const n = normalizeDispatchTime(d, nowSec)
    if (n.invalid || n.start === null || n.end === null) return []
    const start = Math.max(ws ?? -Infinity, n.start),
      end = Math.min(we, n.end)
    return end > start ? [{ start, end, d }] : []
  })
  const undated = dispatches.filter(
    (d) =>
      d.startTs === null ||
      (inside(d.startTs) && (normalizeDispatchTime(d, nowSec).invalid || (failed(d) && d.endTs === null)))
  ).length
  if (undated && !ranges.length) {
    metrics.activeSec = null
    metrics.unknown = true
  }
  const totalSolo = soloSeconds(ranges)
  const scopedIds = new Set([...fresh, ...ranges.map((r) => r.d)].map((d) => d.dispatchId))
  const usage = computeTimelineTokenUsage(input.tokenResult, { dispatchIds: scopedIds, windowStart: ws, windowEnd: we })
  const coord = computeCoordinatorLedger(input.tokenResult, {
    runIds: [...new Set(dispatches.map((d) => d.runId))],
    windowStart: ws,
    windowEnd: we,
    asOf: nowSec,
    workerTotal: usage.bucket.total
  })
  const edges: FlowRow[] = []
  let broken = 0
  const linksByRun = new Map<string, FlowRow[]>()
  for (const d of fresh) {
    if (!d.followUpOfDispatchId) continue
    const p = byId.get(d.followUpOfDispatchId)
    if (!p || p.runId !== d.runId || p === d) {
      broken++
      continue
    }
    const a = p.endTs,
      b = d.startTs!
    const ready = tasks.get(key(d))?.readyAt
    const readyNote = ready != null && ready <= b ? ' · 就绪至派发 ' + duration(b - ready) : ' · 就绪时间未知'
    const gap = a === null || p.startTs === null || p.startTs > a || a > nowSec ? null : b - a
    const active =
      gap !== null && gap > 0
        ? unionSeconds(
            ranges
              .filter((r) => r.d.runId === d.runId)
              .map((r) => ({ start: Math.max(r.start, a!), end: Math.min(r.end, b) }))
              .filter((r) => r.end > r.start)
          )
        : null
    const row: FlowRow = {
      run: d.runId,
      label: label(tasks.get(key(p))) + ' → ' + label(tasks.get(key(d))),
      relation: p.taskId === d.taskId ? '同任务接续' : '跨任务接续',
      at: gap === null ? null : a,
      until: b,
      outcome: gap === null ? '间隔未知' : gap === 0 ? '紧接' : (gap < 0 ? '重叠 ' : '间隔 ') + duration(Math.abs(gap)),
      note: '前序' + status(p.status) + readyNote + (active === null ? '' : ' · 窗内其他派发活跃 ' + duration(active)),
      ids: [p.dispatchId, d.dispatchId]
    }
    if (fixes.has(p.dispatchId) && fixes.has(d.dispatchId)) edges.push(row)
    if (p.taskId !== d.taskId) {
      if (!linksByRun.has(d.runId)) linksByRun.set(d.runId, [])
      linksByRun.get(d.runId)!.push(row)
    }
  }
  for (const rows of connected(edges)) {
    const nodes = new Set(rows.flatMap((r) => r.ids))
    const size = new Set([...nodes].map((id) => key(byId.get(id)!))).size
    const gaps = rows.map((r) => (r.at === null ? null : r.until! - r.at))
    const cycle = nodes.size <= rows.length
    const branch = new Set(rows.map((r) => r.ids[0])).size < rows.length
    const positives = gaps.filter((v): v is number => v !== null && v > 0)
    const sum = positives.reduce((s, t) => s + t, 0)
    const longest = Math.max(0, ...positives)
    const pct =
      !cycle && !branch && !gaps.includes(null) && sum > 0
        ? '，最长一段占正间隔 ' + Math.round((100 * longest) / sum) + '%'
        : ''
    add({
      kind: 'handoff',
      rank: 2,
      count: size,
      rows,
      title: cycle ? '修复接续存在环路' : longest ? '最长修复交接相隔 ' + duration(longest) : '核对修复任务的衔接',
      fact: size + ' 个任务，' + nodes.size + ' 次修复类派发，' + rows.length + ' 条接续' + pct + '。',
      gap:
        (cycle ? '存在环路。' : branch ? '存在分支。' : '') +
        '修复按重试或任务规则识别。仍需核对暂停与审批记录，无法认定停工。',
      action: '核实后一步何时就绪，排除计划暂停后再考虑自动接续。',
      verify: '对比同类任务就绪到首派的时长、验收及重开情况。'
    })
  }
  for (const [rid, rows] of linksByRun) {
    const ds = fresh.filter((d) => d.runId === rid)
    const ids = [...new Set(ds.map(key))]
    const deps = ids.filter((id) => tasks.get(id)?.deps.length).length
    const failedBefore = rows.filter((r) => failed(byId.get(r.ids[0])!)).length
    const rr = ranges.filter((r) => r.d.runId === rid)
    const sec = unionSeconds(rr)
    const solo = sec ? Math.round((100 * soloSeconds(rr)) / sec) + '%' : '未知'
    add({
      kind: 'schedule',
      rank: 3,
      count: new Set(rows.flatMap((r) => r.ids.map((id) => key(byId.get(id)!)))).size,
      rows,
      title: ds.length + ' 次新派发中有 ' + rows.length + ' 次跨任务接续',
      fact:
        deps +
        '/' +
        ids.length +
        ' 个任务登记依赖，前序失败 ' +
        failedBefore +
        ' 次。单派发活跃占比 ' +
        solo +
        '，峰值 ' +
        peakOverlap(rr) +
        '。',
      gap: '缺少依赖记录不能证明可并行。派发重叠不代表实际活动重叠。',
      action: '核实前置产物、就绪、审批、资源和互斥条件，再决定是否并行试跑。',
      verify: '比较同类任务交付历时、冲突和返工。'
    })
  }
  let questions = null
  if (input.threads) {
    const eligible = input.threads.filter((q) => inside(q.created) && byId.get(q.dispatch)?.runId === q.run)
    const unique = [...new Map(eligible.map((q) => [q.id, q])).values()].sort(
      (a, b) => a.created - b.created || a.id.localeCompare(b.id)
    )
    const delays: number[] = []
    let pending = 0,
      closed = 0,
      hasBlock = false
    const rows = unique.map((q) => {
      const d = byId.get(q.dispatch)!
      const answer = q.answered !== null && q.answered >= q.created && q.answered < nowSec ? q.answered : null
      if (answer !== null) delays.push(answer - q.created)
      else if (q.closed) closed++
      else pending++
      const blocked =
        q.blockedStart != null && q.blockedEnd != null && q.blockedEnd >= q.blockedStart && answer !== null
          ? Math.max(0, Math.min(q.blockedEnd, answer, we) - Math.max(q.blockedStart, q.created, ws ?? 0))
          : null
      if (blocked) hasBlock = true
      return {
        ids: [q.dispatch],
        label: label(tasks.get(key(d))),
        run: q.run,
        relation: '正式提问',
        at: q.created,
        until: answer,
        outcome: answer !== null ? duration(answer - q.created) + ' 后获答' : q.closed ? '关闭未答复' : '待答复',
        note: blocked === null ? '实际阻塞时长未知' : '窗内有证据的阻塞 ' + blocked + ' 秒'
      }
    })
    questions = { answered: delays.length, pending, closed }
    if (rows.length) {
      const keep =
        !hasBlock &&
        delays.length === rows.length &&
        !unique.some((q) => tasks.get(key(byId.get(q.dispatch)!))?.status === 'blocked')
      add({
        kind: 'question',
        rank: keep ? 4 : pending ? 1 : 3,
        count: new Set(unique.map((q) => key(byId.get(q.dispatch)!))).size,
        rows,
        title: keep ? '暂时保留当前答疑方式' : '核对正式提问的去向',
        fact:
          rows.length +
          ' 条提问，' +
          delays.length +
          ' 条获答' +
          (delays.length ? '，中位数 ' + median(delays) + ' 秒，最长 ' + Math.max(...delays) + ' 秒' : '') +
          '。',
        gap: hasBlock
          ? '仅计算明确关联的阻塞与提问区间的交集。'
          : '响应间隔不能证明提问者全程停工。未见直接关联的阻塞区间。',
        action: keep ? '出现未答复且关联任务有阻塞证据时再调整。' : '核实未答复原因及任务是否被卡住。',
        verify: '核对实际阻塞区间和答复后的验收结果。'
      })
    }
  }
  findings.sort((a, b) => a.rank - b.rank || b.count - a.count || b.time - a.time || a.id.localeCompare(b.id))
  const summary = {
    metrics,
    undated,
    totalSolo,
    usage,
    coordinator: mixed.size || coord.status === 'unknown' || coord.status === 'unassigned' ? null : coord.bucket.total,
    broken,
    questions,
    keep: findings.filter((f) => f.rank === 4).map(brief)[0] ?? null,
    retries: fresh.filter((d) => failedParent(byId, d.dispatchId)).length,
    cancelled: fresh.filter((d) => /^cancel/.test(d.status)).length,
    top: findings
      .filter((f) => f.rank < 4)
      .slice(0, 3)
      .map(brief),
    total: findings.length,
    requirements: specs.length,
    links: links.length,
    runs: new Set(fresh.map((d) => d.runId)).size,
    included: fresh.length,
    denominator: project && bundle.available && !unknown ? denominator : null,
    omitted: [...omitted].map(([id, count]) => ({ id: sanitizeText(id, 100), count })),
    mixed: mixed.size,
    unknown,
    available: bundle.available,
    start: ws,
    end: we,
    asOf: nowSec
  }
  return { summary, dispatches, findings }
}

function failedParent(byId: Map<string, Dispatch>, id: string) {
  const d = byId.get(id)
  const p = byId.get(d?.retryOfDispatchId ?? '')
  return !!(p && d && key(p) === key(d) && failed(p) && p.endTs !== null && d.startTs !== null && p.endTs <= d.startTs)
}

function duration(sec: number) {
  if (!sec) return '0 秒'
  return (sec >= 60 ? Math.floor(sec / 60) + ' 分钟' : '') + (sec % 60 ? ' ' + Math.round(sec % 60) + ' 秒' : '')
}

function soloSeconds(ranges: TimeRange[]) {
  const points = ranges
    .flatMap((r) => [
      [r.start, 1],
      [r.end, -1]
    ])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let last = 0,
    n = 0,
    total = 0
  for (const [t, delta] of points) {
    if (n === 1) total += t - last
    last = t
    n += delta
  }
  return total
}

function connected(rows: FlowRow[]) {
  const neighbors = new Map<string, FlowRow[]>()
  for (const row of rows)
    for (const id of row.ids) {
      if (!neighbors.has(id)) neighbors.set(id, [])
      neighbors.get(id)!.push(row)
    }
  const seen = new Set<FlowRow>()
  const groups: FlowRow[][] = []
  for (const row of rows) {
    if (seen.has(row)) continue
    const group = [row]
    seen.add(row)
    for (const edge of group)
      for (const id of edge.ids) {
        for (const other of neighbors.get(id) ?? [])
          if (!seen.has(other)) {
            seen.add(other)
            group.push(other)
          }
        neighbors.delete(id)
      }
    groups.push(group.sort((a, b) => a.until! - b.until!))
  }
  return groups
}

/** Count overlapping *dispatches*, merging concurrent tools within each one first. */
export function activityOverlap(
  windows: { dispatchId: string; start: number; end: number }[],
  events: Pick<SnapshotTraceEvent, 'dispatchId' | 'kind' | 'state' | 'start' | 'end'>[]
) {
  const bounds = new Map(windows.map((w) => [w.dispatchId, w]))
  const ranges = new Map<string, TimeRange[]>()
  for (const e of events) {
    if (
      !e.dispatchId ||
      e.start === null ||
      e.end === null ||
      !((e.kind === 'tool' && e.state === 'paired') || (e.kind === 'model_activity' && e.state === 'interval'))
    )
      continue
    const w = bounds.get(e.dispatchId)
    if (!w) continue
    const start = Math.max(w.start, e.start),
      end = Math.min(w.end, e.end)
    if (start >= end) continue
    if (!ranges.has(e.dispatchId)) ranges.set(e.dispatchId, [])
    ranges.get(e.dispatchId)!.push({ start, end })
  }
  const all = [...ranges.values()].flatMap((rs) => mergeRanges(rs))
  return {
    covered: ranges.size,
    total: bounds.size,
    overlap: ranges.size < 2 ? null : unionSeconds(all) - soloSeconds(all)
  }
}

// Project only the frozen, already-authorized structural records. No trace reads or session IDs.
export function buildReplay(
  bundle: LocalRunsBundle,
  window: { start: number | null; end: number; asOf: number },
  findings: Finding[]
): ReplayData {
  const questions = new Map<string, ReplayAttempt['questions']>()
  for (const f of findings)
    if (f.kind === 'question')
      for (const r of f.rows) {
        if (r.at === null) continue
        const id = r.ids[0]
        if (!questions.has(id)) questions.set(id, [])
        questions.get(id)!.push({ asked: r.at, answered: r.until })
      }
  const aliases = new Map<string, string>()
  function alias(id: string | null, role: string) {
    if (!id) return role + '未知'
    if (!aliases.has(id)) aliases.set(id, role + ' ' + (aliases.size + 1))
    return aliases.get(id)!
  }
  const tasks = new Map<string, ReplayData['tasks'][number]>()
  const labels = new Map([...bundle.tasksByRun.values()].flat().map((t) => [t.runId + '::' + t.id, label(t)]))
  const byId = new Map(bundle.allDispatches.map((d) => [d.dispatchId, d]))
  for (const d of byId.values()) {
    const n = normalizeDispatchTime(d, window.asOf)
    const ongoing = n.ongoing && !failed(d) && !/^cancel/.test(d.status)
    const end = ongoing ? window.asOf : d.endTs !== null && d.endTs < window.asOf ? d.endTs : null
    const start = n.start
    const thread = questions.get(d.dispatchId) ?? []
    if (
      !thread.length &&
      ((start !== null && start >= window.end) ||
        (start === null && end !== null && end >= window.end) ||
        (window.start !== null && (end ?? start ?? -Infinity) < window.start))
    )
      continue
    if (start === null && end === null && !thread.length) continue
    const k = key(d)
    if (!tasks.has(k))
      tasks.set(k, {
        ref: hashId(k),
        label: labels.get(k) ?? '任务信息缺失',
        run: sanitizeText(d.runId, 100),
        attempts: []
      })
    const prev = d.retryOfDispatchId ? byId.get(d.retryOfDispatchId) : null
    const result = failed(d)
      ? 'failed'
      : /^cancel/.test(d.status)
        ? 'cancelled'
        : status(d.status) === '已完成'
          ? 'done'
          : ongoing
            ? 'open'
            : 'unknown'
    tasks.get(k)!.attempts.push({
      id: d.dispatchId,
      sender: alias(
        d.creatorSessionId,
        d.creatorSessionId && bundle.runs.get(d.runId)?.coordinatorSessionId === d.creatorSessionId
          ? '协调者'
          : '发起方'
      ),
      actor: alias(d.assigneeSessionId, '执行者'),
      start,
      end,
      ongoing,
      result,
      retry: !!prev && key(prev) === k && prev.dispatchId !== d.dispatchId,
      questions: thread
    })
  }
  for (const t of tasks.values())
    t.attempts.sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity) || a.id.localeCompare(b.id))
  return { tasks: [...tasks.values()], start: window.start, end: window.end }
}
