// Pure display formatters and human-readable tooltip copy (migrated from app.js).

import type {
  DispatchSignalCode,
  DispatchWorkload,
  RequirementTimeMetrics,
  StepCategory,
  TimeMetrics,
  TimelineDispatch,
  TimelineRange,
  TimelineTask,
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
  return ({ '7d': '7天', '30d': '30天', all: '全部' } as Record<string, string>)[range] || '全部'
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
  return [
    t.title,
    `${workloadTip(d.workload)}${d.isRework ? ' · 确认返工' : ''} · ${categoryTip(t.category)} · ${d.status}`,
    `分类依据：${d.classificationReason || '未提供'}${d.signals.length ? ` · 线索：${d.signals.map(signalTip).join('、')}` : ''}`,
    `起止：${range}`,
    `时长：${fmtDurLong(dur)}${flags.length ? ` · ${flags.join(' · ')}` : ''}`,
    `Token：${fmtTok(d.tokensTotal)} · ${d.turns}轮${d.model ? ` · ${d.model}` : ''}`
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
