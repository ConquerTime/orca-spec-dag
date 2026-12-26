import type { SnapshotSelectionData } from '../../../../plugin/src/protocol'
import { fmtAbsTs, fmtTok, tokenBreakdownText } from '../../lib/format'
import { dashboardActions, useDashboardStore } from '../../store/useDashboardStore'
import { Icon } from '../icons/Icon'

function pricingReasonLabel(code: string | null): string {
  if (code === 'cache_write_ttl_unconfirmed') return '缓存写期限未确认'
  if (code === 'price_incomplete') return '分项价格不全'
  if (code === 'mixed_unpriced') return '多项缺价'
  return '未核实价格'
}

function markerCounts(data: SnapshotSelectionData): { compactions: number; errors: number; tools: number } {
  let compactions = 0
  let errors = 0
  let tools = 0
  for (const ev of data.markers.events) {
    if (ev.kind === 'compaction') compactions += 1
    else if (ev.kind === 'error') errors += 1
    else if (ev.kind === 'tool') tools += 1
  }
  return { compactions, errors, tools }
}

export default function SelectionPanel() {
  const state = useDashboardStore()
  const sel = state.timelineSelection
  if (!sel) return null
  const data = state.timelineSelectionData
  const counts = data ? markerCounts(data) : { compactions: 0, errors: 0, tools: 0 }
  const peak = data?.peak ?? null
  const pricing = data?.pricing ?? null
  const pricedTurns = pricing?.pricedTurns ?? 0
  const partialModels = pricing?.partialModels ?? []
  const unpricedModels = pricing?.unpricedModels ?? []
  const hasPriced = pricedTurns > 0
  const uncoveredText =
    pricing && pricing.uncoveredTurns > 0
      ? ` · 未覆盖 ${pricing.uncoveredTurns} 轮 / ${fmtTok(pricing.uncoveredTokens)} Token`
      : ''
  return (
    <div className="tl-sel-panel" data-tl-selection-panel="1" data-tl-selection-window={`${sel.start}-${sel.end}`}>
      <div className="tl-sel-head">
        <span className="tl-sel-title">
          <Icon name="target" size={11} /> 时间选区
        </span>
        <span className="tl-sel-window" data-tl-selection-range="1">
          [{fmtAbsTs(sel.start, true)}, {fmtAbsTs(sel.end, true)})
        </span>
        {data ? (
          <span className="tl-sel-cutoff" data-tl-selection-asof={data.window.asOf}>
            截止 {fmtAbsTs(data.window.asOf, true)}
            {data.window.clippedByAsOf ? ' · 已按截止截断' : ''}
          </span>
        ) : null}
        {data ? (
          <span className="tl-sel-gran" data-tl-token-granularity={data.granularity}>
            {data.granularity === 'events'
              ? `事件粒度 · ${data.points.length} 个用量点`
              : `按桶汇总 · 桶宽 ${data.bucketSec ?? '—'} 秒 · ${data.bucketCount} 桶`}
          </span>
        ) : null}
        {state.timelineSelectionLoading ? (
          <span className="tl-sel-loading" data-tl-selection-loading="1">
            正在按选区重算用量…
          </span>
        ) : null}
        <span className="tl-sel-actions">
          <button
            type="button"
            className="tl-sel-btn primary"
            data-tl-selection-analyze="1"
            disabled={!data}
            title="冻结当前选区参与者、起止和截止时刻并打开分析确认"
            onClick={() => dashboardActions.submitSelectionAnalysis()}
          >
            分析选区
          </button>
          <button
            type="button"
            className="tl-sel-btn"
            data-tl-selection-clear="1"
            title="清除选区并还原时间轴视图"
            onClick={() => dashboardActions.clearTimelineSelection()}
          >
            清除选区
          </button>
        </span>
      </div>
      {state.timelineSelectionError ? (
        <div className="tl-sel-error" data-tl-selection-error="1">
          选区加载失败：{state.timelineSelectionError}
        </div>
      ) : null}
      {data ? (
        <div className="tl-sel-body">
          <div className="tl-sel-stat" data-tl-selection-total={data.usage.total}>
            <span className="k">选区 Worker 用量</span>
            <span className="v">{fmtTok(data.usage.total)}</span>
            <span className="s">
              {tokenBreakdownText(data.usage)} · 命中率 {data.usage.cacheHitRate}% · {data.usage.turns} 轮
            </span>
          </div>
          <div className="tl-sel-stat" data-tl-cum-start={data.cumulativeStart.total}>
            <span className="k">累计起点</span>
            <span className="v">{fmtTok(data.cumulativeStart.total)}</span>
            <span className="s">
              窗口后累计 {fmtTok(data.cumulativeEnd.total)} · 左闭右开原始事件重算
            </span>
          </div>
          <div className="tl-sel-stat">
            <span className="k">压缩 / 错误 / 工具</span>
            <span className="v">
              {counts.compactions} / {counts.errors} / {counts.tools}
            </span>
            <span className="s">
              {data.markers.access === 'verified'
                ? `窗内事件 ${data.markers.total} 条`
                : '追踪标记需宿主核验（用量仍可用）'}
              {data.background.usage.length > 0 ? ` · 窗外背景 ${data.background.usage.length} 条单列` : ''}
            </span>
          </div>
          <div
            className="tl-sel-stat"
            data-tl-pricing-source={pricing?.source ?? ''}
            data-tl-pricing-verified-at={pricing?.verifiedAt ?? ''}
            data-tl-pricing-reference-estimate={pricing?.referenceEstimate ? '1' : '0'}
            data-tl-price-priced-turns={pricedTurns}
            data-tl-price-uncovered-turns={pricing?.uncoveredTurns ?? 0}
            data-tl-price-uncovered-tokens={pricing?.uncoveredTokens ?? 0}
          >
            <span className="k">{hasPriced && partialModels.length > 0 ? '部分已定价小计' : '已定价小计'}</span>
            <span className="v" data-tl-price-subtotal={pricing?.pricedSubtotal ?? 0}>
              {pricing
                ? hasPriced
                  ? `${pricing.currency} ${pricing.pricedSubtotal}`
                  : '—（无可计价轮次）'
                : '—'}
            </span>
            <span className="s" title={`${pricing?.sourceUrl ?? ''}\n${pricing?.basis ?? ''}`}>
              {pricing
                ? `来源：${pricing.source}（${pricing.catalogVersion}，${
                    pricing.effectiveFrom ? `生效 ${pricing.effectiveFrom}` : `核验 ${pricing.verifiedAt}`
                  }${pricing.referenceEstimate ? '，参考估算' : ''}）${
                    partialModels.length > 0 ? ` · 部分覆盖 ${partialModels.join('、')}` : ''
                  }${
                    unpricedModels.length > 0 ? ` · 缺价 ${unpricedModels.join('、')}` : ''
                  }${uncoveredText}`
                : '—'}
            </span>
          </div>
          <div className="tl-sel-stat tl-sel-peak" data-tl-peak-total={peak?.total ?? ''}>
            <span className="k">用量峰值</span>
            {peak ? (
              <button
                type="button"
                className="tl-sel-peak-btn"
                data-tl-peak-btn="1"
                title={`${peak.note}\n${peak.call?.note ?? ''}\n点击定位峰值对应的用量与调用`}
                onClick={() => void dashboardActions.locateSelectionPeak()}
              >
                <Icon name="zap" size={11} /> {fmtTok(peak.total)} @ {fmtAbsTs(peak.at)} · {peak.model || '未知模型'}
              </button>
            ) : (
              <span className="v">—</span>
            )}
            <span className="s">
              {peak
                ? `派发 ${peak.dispatchId ?? '未知'} · 定位 ${peak.locate.waterfallRowId}${
                    peak.adjacentToolReturns.length > 0
                      ? ` · 邻近工具返回 ${peak.adjacentToolReturns.length} 条（仅线索，不直接认定为原因）`
                      : ''
                  }`
                : data.status === 'unknown'
                  ? '窗口内没有可用用量事件'
                  : '窗口内无 Worker 用量'}
            </span>
          </div>
        </div>
      ) : null}
      {data && pricing && pricing.models.length > 0 ? (
        <div className="tl-sel-models" data-tl-pricing-models="1">
          {pricing.models.map((m) => {
            const isPartial = m.partiallyPriced || (m.pricedTurns > 0 && !m.priced)
            const reasonText = pricingReasonLabel(m.reason)
            const title = m.priced
              ? `${m.model} · 输入 ${m.tokens.input} / 输出 ${m.tokens.output} / 缓存读 ${m.tokens.cacheRead} / 缓存写 ${m.tokens.cacheWrite} · ${m.cost} ${m.currency} · ${m.source}（${m.effectiveFrom ? `生效 ${m.effectiveFrom}` : `核验 ${m.verifiedAt}`}${m.referenceEstimate ? '，参考估算' : ''}）· ${m.basis ?? ''}`
              : `${m.model} · ${
                  isPartial
                    ? `部分已定价 ${m.currency} ${m.cost}（${reasonText}）`
                    : `缺价（${reasonText}）`
                } · 未覆盖 ${m.uncoveredTurns} 轮 / ${m.uncoveredTokens} Token${
                  m.unitPrices?.cacheWrite5m != null || m.unitPrices?.cacheWrite1h != null
                    ? ` · 5 分钟写 ${m.unitPrices.cacheWrite5m ?? '—'}/1 小时写 ${m.unitPrices.cacheWrite1h ?? '—'}（需期限）`
                    : ''
                } · ${m.source ?? ''}（${m.effectiveFrom ? `生效 ${m.effectiveFrom}` : `核验 ${m.verifiedAt ?? '未知'}`}${m.referenceEstimate ? '，参考估算' : ''}）`
            return (
              <span
                key={m.model}
                className={`tl-sel-model${m.priced ? '' : isPartial ? ' partial' : ' unpriced'}`}
                data-tl-price-model={m.model}
                data-tl-price-model-priced={m.priced ? '1' : '0'}
                data-tl-price-model-partial={isPartial ? '1' : '0'}
                data-tl-price-model-cost={m.cost ?? ''}
                data-tl-price-model-uncovered-turns={m.uncoveredTurns}
                data-tl-price-model-uncovered-tokens={m.uncoveredTokens}
                title={title}
              >
                {m.model} {fmtTok(m.tokens.total)} ·{' '}
                {m.priced
                  ? `${m.currency} ${m.cost}`
                  : isPartial
                    ? `部分已定价 ${m.currency} ${m.cost}`
                    : '缺价'}
              </span>
            )
          })}
        </div>
      ) : null}
      {data && (data.background.usage.length > 0 || data.background.trace.length > 0) ? (
        <div className="tl-sel-bg" data-tl-background-evidence="1">
          <span className="tl-sel-bg-title">窗外背景（单列，不计入选区用量）</span>
          {data.background.usage.slice(0, 6).map((b) => (
            <span key={`bg-${b.turnId}`} className="tl-sel-bg-item">
              {b.position === 'before' ? '窗口前' : '窗口后'} {b.turnId} · {fmtTok(b.total)} Token
              {b.deltaSec !== null ? ` · ${b.deltaSec}s` : ''}
            </span>
          ))}
          {data.background.trace.length > 0 ? (
            <span className="tl-sel-bg-item">
              追踪背景事件 {data.background.trace.length} 条（{data.background.trace.map((e) => e.kind).slice(0, 6).join('、')}）
            </span>
          ) : null}
        </div>
      ) : null}
      {data ? (
        <div className="tl-sel-notes">
          {data.notes.map((n, i) => (
            <span key={i}>{n}</span>
          ))}
          {data.coordinator.events > 0 ? (
            <span>
              协调者估算 {fmtTok(data.coordinator.usage.total)} Token（{data.coordinator.events} 条，单列）
            </span>
          ) : null}
          {pricing ? (
            <span className="tl-sel-price-basis" data-tl-pricing-basis="1">
              价格范围与依据：{pricing.basis}
            </span>
          ) : null}
          {data.gaps.map((g, i) => (
            <span key={`g-${i}`} className="tl-sel-gap">
              {g.message}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}
