import type { FlowRow, ReplayData, ReplayTask, ReplayAttempt } from './protocol_collaboration.ts'

export type Moment = {
  time: number
  from: string
  to: string
  action: string
  task: string
  evidence: string
  tone: string
}
export type Span = { start: number; end: number }
export type TaskLine = { task: ReplayTask; bars: (Span & { attempt: ReplayAttempt })[] }
export const outcome = { failed: '失败', done: '完成', cancelled: '取消', open: '进行中', unknown: '状态未知' }

export function intersect(a: Span, b: Span) {
  const start = Math.max(a.start, b.start),
    end = Math.min(a.end, b.end)
  return end > start ? { start, end } : null
}

// A bucket counts distinct tasks, even when a task retried within that bucket.
export function taskDensity(lines: TaskLine[], frame: Span, count = 48) {
  const bins = Array<number>(count).fill(0)
  const size = (frame.end - frame.start) / count
  for (const line of lines) {
    let last = -1
    for (const bar of line.bars) {
      const start = Math.max(last + 1, Math.floor((bar.start - frame.start) / size))
      const end = Math.min(count, Math.ceil((bar.end - frame.start) / size))
      for (let i = start; i < end; i++) bins[i]++
      last = Math.max(last, end - 1)
    }
  }
  return bins
}

export function replayView(data: ReplayData, row?: FlowRow, taskRef?: string) {
  const ids = new Set(row?.ids)
  const focused = data.tasks.filter((t) =>
    taskRef ? t.ref === taskRef : row ? t.attempts.some((d) => ids.has(d.id)) : t === data.tasks[0]
  )
  const moments: Moment[] = []
  const gaps: Span[] = []
  const bounds = { start: data.start ?? -Infinity, end: data.end }
  const inside = (time: number | null): time is number => time !== null && time >= bounds.start && time < bounds.end
  const lines: TaskLine[] = []
  for (const task of data.tasks) {
    const bars: TaskLine['bars'] = []
    for (const d of task.attempts) {
      if (d.start === null || d.end === null) continue
      const clipped = intersect({ start: d.start, end: d.end }, bounds)
      if (clipped) bars.push({ ...clipped, attempt: d })
    }
    lines.push({ task, bars })
  }
  const selected = lines.filter((l) => focused.includes(l.task))
  const others = lines.filter((l) => !focused.includes(l.task) && l.bars.length)
  function gap(start: number | null, end: number | null) {
    if (start === null || end === null || start >= end || !inside(start) || end > bounds.end) return
    if (!gaps.some((g) => g.start === start && g.end === end)) gaps.push({ start, end })
  }
  if (row) gap(row.at, row.until)
  for (const task of focused) {
    let lastEnd: number | null = null
    let previous = false
    for (const d of task.attempts) {
      const add = (time: number | null, action: string, tone: string, from: string, to: string, evidence: string) => {
        if (inside(time)) moments.push({ time, action, tone, from, to, task: task.label, evidence })
      }
      if (!row || row.until === null) gap(lastEnd, d.start)
      const basis = '派发 ' + d.id
      add(
        d.start,
        d.retry ? '显式重试' : previous ? '再次派发' : '派发',
        'start',
        d.sender,
        d.actor,
        basis + (d.retry ? ' · 有重试关联' : '')
      )
      for (const q of d.questions) {
        if (row?.relation === '正式提问' && q.asked !== row.at) continue
        add(q.asked, '正式提问', 'start', d.actor, '答疑方', basis + ' · 编排提问线程，未核实答疑者身份')
        add(q.answered, '收到答复', 'done', '答疑方', d.actor, basis + ' · 同一线程有回答时间')
        if (!row) gap(q.asked, q.answered)
      }
      if (!d.ongoing && (d.start === null || d.end === null || d.end >= d.start)) {
        add(d.end, outcome[d.result], d.result, d.actor, '', basis + ' · 记录的结束状态')
      }
      previous = true
      if (d.end !== null && d.start !== null && d.end >= d.start) lastEnd = Math.max(lastEnd ?? -Infinity, d.end)
      else lastEnd = null
    }
  }
  if (row?.at != null && inside(row.at) && !moments.some((m) => m.time === row.at)) {
    moments.push({
      time: row.at,
      action: '交接起点',
      task: row.label,
      evidence: '编排关系',
      from: '前序派发',
      to: '',
      tone: 'start'
    })
  }
  const timed = selected.flatMap((l) => l.bars.flatMap((b) => [b.start, b.end])).concat(moments.map((m) => m.time))
  const extent = timed.length ? timed : others.flatMap((l) => l.bars.flatMap((b) => [b.start, b.end]))
  const lo = extent.reduce((min, t) => Math.min(min, t), Infinity)
  const hi = extent.reduce((max, t) => Math.max(max, t), -Infinity)
  const padding = Math.max(1, (hi - lo) / 10)
  const frame = extent.length
    ? { start: Math.max(bounds.start, lo - padding), end: Math.min(bounds.end, hi + padding) }
    : null
  const periods = gaps.map((g) => ({ ...g, peers: others.filter((l) => l.bars.some((b) => intersect(g, b))).length }))
  moments.sort((a, b) => a.time - b.time)
  return { selected, others, frame, moments, periods }
}
