import { useQuotes } from "../api/client";
import { ErrorBox, Loading, ProvenanceBadge } from "../components/common";
import { etTime, num, signed } from "../lib/format";

const ORDER = ["SPX", "SPY", "VIX", "QQQ", "IWM"];

export function MarketWatch() {
  const { data, error, isLoading } = useQuotes();
  if (isLoading) return <Loading what="quotes" />;
  if (error) return <ErrorBox error={error} what="quotes" />;
  const quotes = [...(data ?? [])].sort((a, b) => ORDER.indexOf(a.symbol) - ORDER.indexOf(b.symbol));
  if (!quotes.length) return <div className="empty">No quotes ingested yet. The backend polls every 30s.</div>;
  const vix = quotes.find((q) => q.symbol === "VIX");
  return (
    <div className="panel">
      <div className="panel-body">
        <div className="tiles">
          {quotes.map((q) => {
            const dir = (q.change ?? 0) > 0 ? "up" : (q.change ?? 0) < 0 ? "down" : "";
            return (
              <div key={q.symbol} className={`tile ${dir}`}>
                <div className="sym">
                  <span>{q.symbol}</span>
                  <span className="faint">{q.instrument_type}</span>
                </div>
                <div className="px">{num(q.last, q.symbol === "VIX" ? 2 : 2)}</div>
                <div className={`chg ${dir}`}>
                  {signed(q.change)} ({signed(q.change_pct, 2, "%")})
                </div>
                <div className="meta">
                  {q.iv30 !== null && q.symbol !== "VIX" ? `IV30 ${num(q.iv30, 1)} · ` : ""}
                  {q.last_trade_at ? `last ${etTime(q.last_trade_at)} ET` : ""}
                </div>
              </div>
            );
          })}
        </div>
        {vix?.last != null && (
          <div className="note">
            VIX {num(vix.last)} ≈ {num(vix.last / Math.sqrt(252), 2)}% implied daily S&P move (1σ, annualized vol ÷ √252).
          </div>
        )}
      </div>
      <div className="panel-foot">
        <ProvenanceBadge p={quotes[0]?.provenance} />
      </div>
    </div>
  );
}
