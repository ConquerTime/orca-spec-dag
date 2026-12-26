import { useState } from 'react'
import type { OverviewPayload } from '../../../../plugin/src/protocol'
import { fmtDurLong, fmtTok } from '../../lib/format'
import { Icon } from '../icons/Icon'

const measures = [
  ['tokens', 'Worker Token', 'ov-accent'],
  ['completed', '完成子任务', 'ov-good'],
  ['reworkSec', '返工时长', 'ov-warm']
] as const

function duration(seconds: number) {
  return seconds < 60 ? Math.round(seconds) + ' 秒' : fmtDurLong(seconds)
}

export function OverviewTrend({ ov }: { ov: OverviewPayload }) {
  const [index, setIndex] = useState(0)
  const [focus, setFocus] = useState<string | null>(null)
  const [pinned, setPinned] = useState<string | null>(null)
  const [metric, label, tone] = measures[index]
  const points = ov.trend
  const missing = ov.states.includes('no_logs')
  const format = (n: number) => metric === 'tokens' ? fmtTok(n) : metric === 'reworkSec' ? duration(n) : String(n)
  const peak = points.reduce((max, p) => Math.max(max, p[metric]), 0)
  const selected = points.find(p => p.key === (focus || pinned)) ?? points.find(p => p[metric] === peak)
  const step = Math.max(1, Math.ceil(points.length / 8))
  const emptyText = metric === 'tokens' && missing ? '没有可核对的 Token 日志' :
    !peak ? '所选时段暂无' + label + '记录' : null
  return (
    <section id="ov-trend" className="ov-section" aria-label="投入趋势">
      <div className="ov-section-head">
        <h2 className="ov-section-title">执行趋势</h2>
        <div className="seg-switch" role="group" aria-label="趋势指标">
          {measures.map(([key, name], i) => (
            <button type="button" key={key} className={'seg-btn' + (index === i ? ' active' : '')}
              aria-pressed={index === i} onClick={() => { setIndex(i); setPinned(null) }}>{name}</button>
          ))}
        </div>
      </div>
      {emptyText || !selected ? (
        <div className="ov-quiet">{emptyText || '暂无趋势数据'}</div>
      ) : (
        <>
          <div className="ov-trend-caption">
            <span>{(focus || pinned) === selected.key ? '选中' : '峰值'} {selected.label}</span>
            <b>{missing ? '未知' : fmtTok(selected.tokens)} Token</b>
            <span>完成 {selected.completed} 项</span>
            <span>返工 {duration(selected.reworkSec)}</span>
          </div>
          <div className="ov-chart" style={{ color: 'var(--' + tone + ')' }}>
            <div className="ov-axis" aria-hidden="true">
              <span>{format(peak)}</span>
              {peak > 1 && <span>{format(peak / 2)}</span>}
              <span>0</span>
            </div>
            <div className="ov-plot" onMouseLeave={() => setFocus(null)}>
              {points.map((point, i) => (
                <button key={point.key} type="button" className="ov-column" data-ov-trend={point.key}
                  aria-label={point.label + ' ' + label + ' ' + point[metric] + (metric === 'reworkSec' ? ' 秒' : '')}
                  data-highlight={point === selected} aria-pressed={point.key === pinned}
                  onMouseEnter={() => setFocus(point.key)} onFocus={() => setFocus(point.key)}
                  onClick={() => setPinned(pinned === point.key ? null : point.key)} onBlur={() => setFocus(null)}>
                  <span className="ov-bar" style={{ height: (point[metric] / peak) * 100 + '%' }} />
                  {i % step === 0 && <span className="ov-tick">{point.label}</span>}
                </button>
              ))}
            </div>
          </div>
        </>
      )}
    </section>
  )
}

export function OverviewSummary({ ov }: { ov: OverviewPayload }) {
  const s = ov.summary
  const q = s.quality
  const missing = ov.states.includes('no_logs')
  const [expanded, setExpanded] = useState(false)
  return (
    <section id="ov-summary" aria-label="项目汇总">
      <div className="ov-summary-grid">
        <div className="ov-stat">
          <span>子任务进度</span>
          <strong>{s.subtasksTotal ? s.progressPct + '%' : '—'}</strong>
          <span>已完成 {s.subtasksCompleted} / {s.subtasksTotal} 项</span>
          <span className="ov-ring" aria-hidden="true" style={{
            background: 'conic-gradient(var(--emerald) ' + s.progressPct + '%, var(--border) 0)'
          }} />
        </div>
        <div className="ov-stat">
          <span>活跃执行</span>
          <strong>{fmtDurLong(s.activeSec)}</strong>
          <span>累计派发 {fmtDurLong(s.dispatchSumSec)}</span>
        </div>
        <div className="ov-stat">
          <span>Worker Token{ov.states.includes('partial_coverage') ? '（已知）' : ''}</span>
          <strong className="ov-token-value">{missing ? '未知' : fmtTok(s.workerTokens)}</strong>
          <span>协调者另计约 {fmtTok(s.coordinatorTokens)}</span>
        </div>
        <div className="ov-stat">
          <span>返工时长占比</span>
          <strong>{s.reworkPct === null ? '—' : s.reworkPct + '%'}</strong>
          <span>确认返工 {duration(s.reworkSec)}</span>
        </div>
        <div className="ov-stat" data-ov-summary-quality="1">
          <span>一次通过率</span>
          <strong>{q.firstPassPct === null ? '—' : q.firstPassPct + '%'}</strong>
          <span title={q.note}>首轮通过 {q.numerator} / {q.denominator} 项</span>
        </div>
      </div>
      <button type="button" className="ov-expand" aria-expanded={expanded} aria-label={expanded ? '收起指标明细' : '展开指标明细'}
        title="指标明细" onClick={() => setExpanded(!expanded)}><Icon name="chevron-down" size={15} /></button>
      {expanded && (
        <div className="ov-summary-grid ov-more-stats">
          <div>完成需求 {s.requirementsCompleted}/{s.specCount}<br />时段内交付 {s.deliveredInWindow} 个需求，完成 {s.completedSubtasksInWindow} 个子任务</div>
          <div>平均交付 {fmtDurLong(s.avgDeliverySec)}<br />时段内派发 {s.windowDispatchCount} 次，累计 {s.dispatchCount} 次，进行中 {s.ongoingCount} 次</div>
          <div>{missing ? '无日志' : <>非缓存 {fmtTok(s.workerNonCacheTokens)}，缓存读 {fmtTok(s.cacheReadTokens)}，输出 {fmtTok(s.outputTokens)}<br />覆盖 {s.coverage.tokenCoveragePct}% · {s.turns} 轮</>}</div>
          <div>返工 Token {missing ? '未知' : fmtTok(s.reworkTokens)}{!missing && s.reworkTokensPct !== null && '（' + s.reworkTokensPct + '%）'}<br />仅计明确重试和修复，不含首次开发、复审与同步</div>
          <div>未验收 {q.unacceptedCount} 项，历史缺失 {q.missingAcceptanceCount} 项，均不计入分母<br />修复 {q.fixes} 次，审查 {q.reviewRounds} 轮</div>
        </div>
      )}
    </section>
  )
}
