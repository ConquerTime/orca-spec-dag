import type { CoordinatorApproxSummary, DualTokenLedger } from '../../../../plugin/src/protocol'
import { fmtTok, provTip } from '../../lib/format'
import { Icon, provenanceIcon } from '../icons/Icon'

export default function TokenCard({
  ledger,
  coordApprox
}: {
  ledger: DualTokenLedger
  coordApprox: CoordinatorApproxSummary | null
}) {
  const cur = ledger.currentRun
  const hist = ledger.historicalTotal
  const isExact = ledger.provenance === 'exact_exclusive' || ledger.provenance === 'exact_window_split'
  return (
    <div className="token-card">
      <div className="token-split">
        <div className="tok-col">
          <div className="k">当前 Run ({ledger.dispatchCountCurrent}p)</div>
          <div className="v">{fmtTok(cur.total)}</div>
        </div>
        <div className="tok-col hist">
          <div className="k">历史累计 ({ledger.dispatchCountTotal}p)</div>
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
      {coordApprox && coordApprox.bucket.total > 0 ? (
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
