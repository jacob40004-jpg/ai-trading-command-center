import {
  CandlestickSeries,
  ColorType,
  createChart,
  HistogramSeries,
  LineStyle,
  type AutoscaleInfo,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type Time,
} from "lightweight-charts";
import { useEffect, useRef, useState } from "react";
import { useBars, useTermStructure } from "../api/client";
import { Seg } from "../components/common";
import { etWallSeconds, num } from "../lib/format";

type Sym = "SPX" | "SPY";
type Tf = "1m" | "1d";

export function PriceChart() {
  const [sym, setSym] = useState<Sym>("SPX");
  const [tf, setTf] = useState<Tf>("1m");
  const bars = useBars(sym, tf);
  const term = useTermStructure(sym);
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const candles = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volume = useRef<ISeriesApi<"Histogram"> | null>(null);
  const lines = useRef<IPriceLine[]>([]);
  const emBounds = useRef<[number, number] | null>(null);

  useEffect(() => {
    if (!el.current) return;
    const c = createChart(el.current, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: "#8395ab",
        fontFamily: "JetBrains Mono, monospace",
        fontSize: 11,
      },
      grid: { vertLines: { color: "rgba(36,51,73,0.35)" }, horzLines: { color: "rgba(36,51,73,0.35)" } },
      rightPriceScale: { borderColor: "#1a2636" },
      timeScale: { borderColor: "#1a2636", timeVisible: true, secondsVisible: false },
      crosshair: { horzLine: { color: "#38d9f0" }, vertLine: { color: "#38d9f0" } },
    });
    candles.current = c.addSeries(CandlestickSeries, {
      upColor: "#34d399",
      downColor: "#ff5c72",
      wickUpColor: "#34d399",
      wickDownColor: "#ff5c72",
      borderVisible: false,
      // keep the expected-move lines in view
      autoscaleInfoProvider: (base: () => AutoscaleInfo | null) => {
        const info = base();
        const em = emBounds.current;
        if (!info?.priceRange || !em) return info;
        return {
          ...info,
          priceRange: {
            minValue: Math.min(info.priceRange.minValue, em[0]),
            maxValue: Math.max(info.priceRange.maxValue, em[1]),
          },
        };
      },
    });
    volume.current = c.addSeries(HistogramSeries, { priceScaleId: "vol", color: "rgba(124,140,255,0.35)", priceFormat: { type: "volume" } });
    c.priceScale("vol").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    chart.current = c;
    return () => {
      c.remove();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    const s = candles.current;
    const v = volume.current;
    if (!s || !v || !bars.data) return;
    const rows = bars.data.bars;
    const t = (ts: string): Time => (tf === "1d" ? (ts.slice(0, 10) as Time) : (etWallSeconds(ts) as Time));
    s.setData(
      rows.map((b) => ({ time: t(b.ts), open: b.open ?? b.close, high: b.high, low: b.low, close: b.close })),
    );
    v.setData(
      rows.filter((b) => b.volume).map((b) => ({ time: t(b.ts), value: b.volume ?? 0 })),
    );
    chart.current?.timeScale().fitContent();
  }, [bars.data, tf]);

  // Expected-move band for the nearest expiry, anchored at the chain's underlying price.
  const em = term.data?.expiries[0];
  const spot = term.data?.underlying_price;
  useEffect(() => {
    const s = candles.current;
    if (!s) return;
    lines.current.forEach((l) => s.removePriceLine(l));
    lines.current = [];
    emBounds.current = null;
    if (!em?.expected_move_straddle || !spot || tf !== "1m") return;
    emBounds.current = [spot - em.expected_move_straddle, spot + em.expected_move_straddle];
    const mk = (price: number, title: string) =>
      s.createPriceLine({ price, color: "#f6b54a", lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title });
    lines.current = [
      mk(spot + em.expected_move_straddle, `+EM ${em.expiration.slice(5)}`),
      mk(spot - em.expected_move_straddle, `−EM ${em.expiration.slice(5)}`),
    ];
    chart.current?.priceScale("right").applyOptions({ autoScale: true });
  }, [em, spot, tf]);

  const last = bars.data?.bars.at(-1);
  return (
    <div className="panel">
      <div className="panel-toolbar">
        <Seg value={sym} options={["SPX", "SPY"] as const} onChange={setSym} />
        <Seg value={tf} options={[{ value: "1m", label: "1M · SESSION" }, { value: "1d", label: "1D · 2Y" }]} onChange={setTf} />
        <span className="spacer" style={{ flex: 1 }} />
        {em?.expected_move_straddle != null && (
          <span className="chip warn" title="ATM straddle mid of the nearest expiry, from the latest chain snapshot">
            EM {em.expiration} ±{num(em.expected_move_straddle, 2)}
          </span>
        )}
        {last && <span className="mono dim">close {num(last.close)}</span>}
      </div>
      <div className="panel-body flush" style={{ position: "relative" }}>
        <div ref={el} style={{ position: "absolute", inset: 0 }} />
        {bars.error && <div className="error-box" style={{ position: "relative" }}>{String((bars.error as Error).message)}</div>}
      </div>
      <div className="panel-foot">
        <span>source {bars.data?.source ?? "—"}</span>
        <span>{tf === "1m" ? "1-minute bars, 15-min delayed, times ET" : "daily OHLC (ETF history may lag one session)"}</span>
      </div>
    </div>
  );
}
