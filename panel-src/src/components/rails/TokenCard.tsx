import type {
  CoordinatorApproxSummary,
  CoordinatorUsageLedger,
  DualTokenLedger
} from '../../../../plugin/src/protocol'
import { coordinatorGapTip, fmtAbsTs, fmtTok, provTip } from '../../lib/format'
import { Icon, provenanceIcon } from '../icons/Icon'

export default function TokenCard({
  ledger,
  coordApprox,
  coordUsage
}: {
  ledger: DualTokenLedger
  coordApprox: CoordinatorApproxSummary | null
  coordUsage?: CoordinatorUsageLedger | null
}) {
  const cur = ledger.currentRun
  const hist = ledger.historicalTotal
  const isExact = ledger.provenance === 'exact_exclusive' || ledger.provenance === 'exact_window_split'
  const coord = coordUsage ?? null
  const coordExtended = Boolean(coord?.runs.some((r) => r.extendedToAsOf))
  return (
    <div className="token-card">
      <div className="token-split">
        <div className="tok-col">
          <div className="k">Worker · 当前 Run ({ledger.dispatchCountCurrent}p)</div>
          <div className="v">{fmtTok(cur.total)}</div>
        </div>
        <div className="tok-col hist">
          <div className="k">Worker · 历史累计 ({ledger.dispatchCountTotal}p)</div>
          <div className="v">{fmtTok(hist.total)}</div>
        </div>
      </div>
      <div className="tok-grid">
        <div className="kv">
          <div className="k">非缓存 Input</div>
          <div className="v">{fmtTok(hist.input)}</div>
        </div>
        <div className="kv">
          <div className="k">Cache Read</div>
          <div className="v">
            {fmtTok(hist.cacheRead)} ({hist.cacheHitRate}%)
          </div>
        </div>
        <div className="kv">
          <div className="k">Output (含思考)</div>
          <div className="v">{fmtTok(hist.output)}</div>
        </div>
        <div className="kv">
          <div className="k">确认返工</div>
          <div className="v" style={{ color: 'var(--orange)' }}>
            {fmtTok(ledger.reworkTokensTotal)} ({ledger.reworkStepsTotal})
          </div>
        </div>
        {ledger.reviewTokensTotal !== undefined ? (
          <div className="kv" title="质量保障 / 复审（单列）">
            <div className="k">复审质量</div>
            <div className="v">{fmtTok(ledger.reviewTokensTotal)}</div>
          </div>
        ) : null}
        {ledger.syncTokensTotal !== undefined ? (
          <div className="kv" title="主干同步 / 隔离补验（协作投入，单列）">
            <div className="k">协作同步</div>
            <div className="v">{fmtTok(ledger.syncTokensTotal)}</div>
          </div>
        ) : null}
        {ledger.unknownTokensTotal !== undefined ? (
          <div className="kv" title="无法确认分类，不计入正常投入">
            <div className="k">待判定</div>
            <div className="v">{fmtTok(ledger.unknownTokensTotal)}</div>
          </div>
        ) : null}
      </div>
      <div className={`prov-row${isExact ? '' : ' warn'}`}>
        <Icon name={provenanceIcon(ledger.provenance)} size={12} />
        <span>{provTip(ledger.provenance)}</span>
      </div>
      {coord ? (
        <div className="coord-bill" style={{ marginTop: 6 }}>
          <div className="section-title" style={{ marginBottom: 4 }}>
            <span>协调者估算（与 Worker 分列）</span>
            <span className="sec-right-mono">
              协调占比 {coord.sharePct === null ? '—' : `${coord.sharePct}%`}
            </span>
          </div>
          {coord.status === 'unassigned' ? (
            <div className="prov-row">
              <Icon name="help" size={12} />
              <span>无协调者会话（未派发）</span>
            </div>
          ) : (
            <>
              <div className="token-split">
                <div className="tok-col">
                  <div className="k">协调者估算</div>
                  <div className="v">
                    {coord.status === 'unknown' && coord.bucket.total === 0 ? '未知' : fmtTok(coord.bucket.total)}
                  </div>
                </div>
                <div className="tok-col hist">
                  <div className="k">Worker + 协调者</div>
                  <div className="v">{fmtTok(coord.combinedTotal)}</div>
                </div>
              </div>
              <div className="kv">
                <div className="k">估算区间</div>
                <div className="v">
                  {coord.windowStart !== null || coord.windowEnd !== null
                    ? `${fmtAbsTs(coord.windowStart)} → ${fmtAbsTs(coord.windowEnd)}`
                    : '未知'}
                  {coordExtended ? '（截至固定截止点）' : ''}
                </div>
              </div>
              {coord.runs.length > 0 ? (
                <div className="tok-grid">
                  {coord.runs.map((r) => (
                    <div
                      className="kv"
                      key={`${r.runId}:${r.sessionId}`}
                      title={`${r.runId} · ${r.provider}${r.gapReason ? ` · ${coordinatorGapTip(r.gapReason)}` : ''}`}
                    >
                      <div className="k">
                        {r.runId.slice(0, 12)} · {r.startTs !== null ? fmtAbsTs(r.startTs) : '无起点'}→
                        {r.endTs !== null ? fmtAbsTs(r.endTs) : '未知'}
                        {r.extendedToAsOf ? '↑' : ''}
                      </div>
                      <div className="v">
                        {r.gapReason === 'missing_source'
                          ? '未知'
                          : r.gapReason && r.bucket.total === 0
                            ? '缺口'
                            : fmtTok(r.bucket.total)}
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
              {coord.unidentifiable.total > 0 || coord.gaps.length > 0 ? (
                <div
                  className="prov-row warn"
                  title={coord.gaps
                    .map((g) => `${coordinatorGapTip(g.reason)}${g.runId ? ` @${g.runId}` : ''}`)
                    .join('\n')}
                >
                  <Icon name="help" size={12} />
                  <span>
                    无法区分 {fmtTok(coord.unidentifiable.total)}（{coord.unidentifiableEvents} 条）
                    {coord.gaps.length ? ` · 缺口 ${coord.gaps.length} 项` : ''}
                  </span>
                </div>
              ) : null}
              {coord.notes.length ? (
                <div className="prov-row">
                  <span>{coord.notes.join('；')}</span>
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : coordApprox && coordApprox.bucket.total > 0 ? (
        <div className="prov-row warn" style={{ marginTop: 4 }}>
          <Icon name="approx" size={12} />
          <span>
            协调者估算：{fmtTok(coordApprox.bucket.total)} · {coordApprox.bucket.turns}r
          </span>
        </div>
      ) : null}
    </div>
  )
}
