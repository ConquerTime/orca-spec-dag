// Pure display formatters and human-readable tooltip copy (migrated from app.js).

import type {
  DispatchAttribution,
  DispatchSignalCode,
  DispatchWorkload,
  RequirementTimeMetrics,
  StepCategory,
  TimeMetrics,
  TimelineDispatch,
  TimelineRange,
  TimelineTask,
  TimelineTokenUsage,
  TokenAttributionReason,
  TokenProvenance
} from '../../../plugin/src/protocol'

export function fmtTok(n: number | null | undefined): string {
  if (!n || n <= 0) return '0'
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B'
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M'
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K'
  return String(Math.round(n))
}

export function fmtDur(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return '—'
  if (sec < 60) return Math.round(sec) + 's'
  return Math.floor(sec / 60) + 'm' + Math.round(sec % 60) + 's'
}

export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function fmtDurLong(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '—'
  const s = Math.max(0, sec)
  if (s < 60) return Math.round(s) + 's'
  if (s < 3600) return Math.floor(s / 60) + 'm'
  if (s < 86400) {
    const h = Math.floor(s / 3600)
    const m = Math.floor((s % 3600) / 60)
    return m ? `${h}h ${m}m` : `${h}h`
  }
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  return h ? `${d}d ${h}h` : `${d}d`
}

// 侧栏需要保留跨天历时的分钟差，避免路径长度和实测历时显示成相同的值。
export function fmtRailDuration(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return '未知'
  const value = Math.abs(Math.round(sec))
  const days = Math.floor(value / 86400)
  const hours = Math.floor(value / 3600) % 24
  const minutes = Math.floor(value / 60) % 60
  const parts = [days && days + '天', hours && hours + '小时', minutes && minutes + '分']
  if (value < 3600 && value % 60) parts.push(value % 60 + '秒')
  return (sec < 0 ? '−' : '') + (parts.filter(Boolean).join(' ') || '0秒')
}

export function fmtDate(d: Date, withYear?: boolean): string {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  const y = withYear ? `${d.getFullYear()}-` : ''
  return `${y}${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function fmtAbsTs(sec: number | null | undefined, withYear?: boolean): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '—'
  return fmtDate(new Date(sec * 1000), withYear)
}

export function fmtAbsIso(iso: string | null | undefined, withYear?: boolean): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return fmtDate(d, withYear)
}

export function timelineRangeLabel(range: TimelineRange | string): string {
  return ({ '1h': '最近 1 小时', '7d': '7天', '30d': '30天', all: '全部' } as Record<string, string>)[range] || '全部'
}

export function coordinatorGapTip(reason: string): string {
  return (
    ({
      mixed_items: '混合 Run 的协调者用量不分摊到需求',
      missing_start: '缺少起点，不估算回看窗口',
      missing_end: '缺少可确认的结束事件',
      missing_source: '缺少会话记录或日志',
      missing_event_time: '用量事件缺少时间戳',
      overlapping_runs: '跨 Run 交叠，只计一次且无法归入单个 Run',
      outside_window: '未命中任何 Run 时段'
    } as Record<string, string>)[reason] || reason
  )
}

export function pendingReasonTip(reason: TokenAttributionReason | string): string {
  return (
    ({
      overlapping_dispatches: '命中多个派发窗口（重叠）',
      no_matching_dispatch: '未命中任何派发窗口',
      missing_event_time: '用量事件缺少时间戳',
      missing_source: '缺少会话记录或日志',
      summary_only: '仅有会话汇总，无法拆分'
    } as Record<string, string>)[reason] || reason
  )
}

export function tokenBreakdownText(b: {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}): string {
  return `新增输入 ${fmtTok(b.input)} · 输出 ${fmtTok(b.output)} · 缓存读 ${fmtTok(b.cacheRead)} · 缓存写 ${fmtTok(b.cacheWrite)}`
}

export function tokenUsageTip(u: TimelineTokenUsage | null | undefined): string {
  if (!u) return ''
  const lines: string[] = []
  const windowText =
    u.windowStart !== null || u.windowEnd !== null
      ? `${fmtAbsTs(u.windowStart)} → ${fmtAbsTs(u.windowEnd)}（左闭右开）`
      : '全部（截至当前，含无时间戳用量）'
  lines.push(`用量窗口：${windowText}`)
  lines.push(
    `窗口 Token：${fmtTok(u.bucket.total)}（${tokenBreakdownText(u.bucket)} · 命中率 ${u.bucket.cacheHitRate}% · ${u.bucket.turns} 轮）`
  )
  lines.push(`待定：${fmtTok(u.pending.total)} · ${u.pendingEvents} 条（不计入任何派发）`)
  if (u.pendingReasons.length > 0) {
    lines.push(
      `待定原因：${u.pendingReasons
        .map((r) => `${pendingReasonTip(r.reason)} ${r.events} 条 / ${fmtTok(r.tokens)}`)
        .join('；')}`
    )
  }
  if (u.untimedEvents > 0) {
    lines.push(`缺少时间戳：${u.untimedEvents} 条 / ${fmtTok(u.untimed.total)}（仅计入全量账单，未放入时段）`)
  }
  lines.push(
    `覆盖：${u.coverage.dispatchWithEvents} 含明细 · ${u.coverage.dispatchSummaryOnly} 仅摘要 · ${u.coverage.dispatchMissing} 缺失 / 共 ${u.coverage.dispatchTotal} 派发 · 状态 ${u.status}`
  )
  for (const note of u.coverage.notes) lines.push(note)
  return lines.join('\n')
}

export function statusTip(st: string): string {
  return (
    ({
      completed: '已完成 / 已合入',
      in_progress: '进行中（活跃执行）',
      ready: '待验收 / 就绪',
      failed: '执行失败',
      blocked: '上游/硬阻塞',
      pending: '等待前置'
    } as Record<string, string>)[st] || st
  )
}

export function categoryTip(cat: StepCategory | string): string {
  return (
    ({
      core_dev: '核心开发 · 生成/实现',
      core_review: '核心评审 · 审查',
      core_accept: '核心验收 · 核对交付',
      rework_fix: '返工修复',
      rework_review: '返工复审',
      sync_wave: '主干同步',
      isolated_wave: '隔离补验',
      cross_check: '交叉核查',
      unclassified: '待判定（无法从标题或角色分类）'
    } as Record<string, string>)[cat] || cat
  )
}

export function workloadTip(workload: DispatchWorkload | string): string {
  return (
    ({
      normal: '首次开发 / 正常推进',
      quality: '质量保障（审查 / 复审 / 验收）',
      rework: '确认返工修复',
      sync: '协作同步（主干同步 / 隔离补验）',
      unknown: '待判定（不计入正常投入）'
    } as Record<string, string>)[workload] || workload
  )
}

export function signalTip(code: DispatchSignalCode | string): string {
  return (
    ({
      retry: '失败重试关系',
      follow_up: '后续派发',
      failed: '失败终态',
      cancelled: '已取消',
      high_turns: '超高轮次',
      wordlist: '命中词表',
      repeated_dispatch: '多次派发'
    } as Record<string, string>)[code] || code
  )
}

export function provTip(p: TokenProvenance | string): string {
  return (
    ({
      exact_exclusive: '精确归因（独占会话直连）',
      exact_window_split: '精确归因（共享会话时间窗切分）',
      interval_approx: '区间近似（协调者主聊天）',
      unknown_missing: '数据缺口（日志缺失）',
      unassigned: '未派发 / 人工验收'
    } as Record<string, string>)[p] || p
  )
}

export function provCls(p: TokenProvenance | string): string {
  if (p === 'exact_exclusive') return 'exact'
  if (p === 'exact_window_split') return 'split'
  if (p === 'interval_approx') return 'approx'
  return 'unknown'
}

export function nodeTimeTip(t: TimeMetrics | null | undefined): string {
  if (!t) return ''
  if (t.unknown) return t.dispatchCount ? '\n耗时：未知（缺少时间戳）' : ''
  if (t.activeSec === null) return ''
  const parts = [`活跃 ${fmtDurLong(t.activeSec)}`, `执行 ${fmtDurLong(t.totalSec)}`]
  if (t.dispatchSumSec !== null && t.dispatchSumSec !== undefined) {
    parts.push(`累计派发 ${fmtDurLong(t.dispatchSumSec)}`)
  }
  if (t.dispatchPeak) parts.push(`派发峰值 ${t.dispatchPeak}`)
  if (t.waitSec) parts.push(`派发间空窗 ${fmtDurLong(t.waitSec)}`)
  if (t.reworkPct !== null) parts.push(`返工 ${t.reworkPct}%`)
  return `\n耗时：${parts.join(' · ')}`
}

export function dispatchTip(t: TimelineTask, d: TimelineDispatch): string {
  const dur = d.start !== null && d.end !== null ? Math.max(0, d.end - d.start) : null
  const range =
    d.start !== null
      ? `${fmtAbsTs(d.start, true)} → ${d.end !== null ? fmtAbsTs(d.end, true) : '进行中'}`
      : '起止时间缺失'
  const flags: string[] = []
  if (d.ongoing) flags.push('进行中（结束取当前时间）')
  if (d.anomalous) flags.push('时间戳异常（已截断）')
  if (d.invalid) flags.push('时间戳不完整（不计入活跃时长）')
  const tokenLine = d.tokens
    ? `窗口 Token：${fmtTok(d.tokens.bucket.total)}（${tokenBreakdownText(d.tokens.bucket)}）· ${d.tokens.bucket.turns}轮${d.model ? ` · ${d.model}` : ''}${
        d.tokens.status === 'unknown' ? ' · 覆盖未知' : d.tokens.status === 'partial' ? ' · 部分覆盖' : ''
      }`
    : `Token：${fmtTok(d.tokensTotal)} · ${d.turns}轮${d.model ? ` · ${d.model}` : ''}`
  return [
    t.title,
    `${workloadTip(d.workload)}${d.isRework ? ' · 确认返工' : ''} · ${categoryTip(t.category)} · ${d.status}`,
    `分类依据：${d.classificationReason || '未提供'}${d.signals.length ? ` · 线索：${d.signals.map(signalTip).join('、')}` : ''}`,
    `起止：${range}`,
    `时长：${fmtDurLong(dur)}${flags.length ? ` · ${flags.join(' · ')}` : ''}`,
    tokenLine
  ].join('\n')
}

export function timeMetricsTip(title: string, m: TimeMetrics | null | undefined): string {
  if (!m) return title
  if (m.unknown) return `${title}\n时间：${m.dispatchCount ? '未知（缺少时间戳）' : '无执行记录'}`
  const parts = [`活跃 ${fmtDurLong(m.activeSec)}`, `执行历时 ${fmtDurLong(m.totalSec)}`]
  if (m.dispatchSumSec !== null && m.dispatchSumSec !== undefined) {
    parts.push(`累计派发 ${fmtDurLong(m.dispatchSumSec)}`)
  }
  if (m.dispatchPeak) parts.push(`派发峰值 ${m.dispatchPeak}`)
  if (m.avgParallelism !== null && m.avgParallelism !== undefined) {
    parts.push(`派发平均并行度 ${m.avgParallelism.toFixed(2)}`)
  }
  if (m.waitSec) parts.push(`派发间空窗 ${fmtDurLong(m.waitSec)}`)
  if (m.reworkSec) parts.push(`返工 ${fmtDurLong(m.reworkSec)}${m.reworkPct !== null ? ` (${m.reworkPct}%)` : ''}`)
  parts.push(`Dispatch ${m.dispatchCount}`)
  const span = `${m.firstStart !== null ? fmtAbsTs(m.firstStart, true) : '—'} → ${m.lastEnd !== null ? fmtAbsTs(m.lastEnd, true) : '—'}${m.ongoing ? ' (进行中·截至截止时刻)' : ''}`
  return `${title}\n起止：${span}\n${parts.join(' · ')}`
}

export function primaryDurationShort(m: RequirementTimeMetrics | null | undefined): string {
  if (!m || !m.primaryKey) return ''
  const d = m.durations[m.primaryKey]
  if (d.durationSec === null) return ''
  const suffix = d.state === 'ongoing' ? '·截至' : d.state === 'partial' ? '·部分' : d.state === 'anomalous' ? '·逆序' : ''
  return `${d.label.replace('Agent ', '')} ${fmtDurLong(d.durationSec)}${suffix}`
}

export function requirementTimeTip(title: string, m: RequirementTimeMetrics | null | undefined): string {
  if (!m) return title
  const lines = [title, `范围：${m.scope === 'run' ? '单 Run' : '需求 · 全部关联 Run'} · 截至 ${fmtAbsTs(m.asOf, true)}`]
  for (const key of ['delivery', 'processing', 'orchestration', 'execution'] as const) {
    const d = m.durations[key]
    const start = d.start !== null ? fmtAbsTs(d.start, true) : '—'
    const end = d.end !== null ? fmtAbsTs(d.end, true) : '—'
    const val =
      d.durationSec === null
        ? '—'
        : `${fmtDurLong(d.durationSec)}${d.state === 'ongoing' ? '（截至）' : d.state === 'partial' ? '（部分）' : d.state === 'anomalous' ? '（逆序）' : ''}`
    lines.push(`${d.label}：${val} · ${d.startLabel} ${start} → ${d.endLabel} ${end}${d.reason ? ` · ${d.reason}` : ''}`)
  }
  lines.push(`活跃执行 ${fmtDurLong(m.dispatch.activeSec)} · 累计派发 ${fmtDurLong(m.dispatch.cumulativeSec)} · 派发间空窗 ${fmtDurLong(m.dispatch.gapSec)}`)
  lines.push(`派发峰值 ${m.dispatch.peak} · 平均并行度 ${m.dispatch.avgParallelism === null ? '—' : m.dispatch.avgParallelism.toFixed(2)} · Dispatch ${m.dispatch.count}`)
  return lines.join('\n')
}

export function attributionText(a: DispatchAttribution): string {
  const basis = { origin: '原生来源', link: '事项链接', inherited: '派发链继承', run: '单 Run 推断', conflict: '来源冲突', unknown: '待核实' }
  return [
    a.item ? `Item #${a.item}` : '未绑定事项',
    basis[a.basis],
    a.issue && `工作区绑定 #${a.issue}`,
    a.inferredIssue && `标题及工作树推断 #${a.inferredIssue}`,
    a.pr && `PR #${a.pr}`
  ].filter(Boolean).join(' · ')
}
