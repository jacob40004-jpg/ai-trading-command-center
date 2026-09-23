import { useEvents, useYields } from "../api/client";
import { ErrorBox, Loading, Sparkline, useNow } from "../components/common";
import { etDateTime, humanAge, label, num } from "../lib/format";

export function MacroPanel() {
  const events = useEvents();
  const yields = useYields();
  const now = useNow(30_000);
  if (events.isLoading) return <Loading what="macro calendar" />;
  if (events.error || !events.data) return <ErrorBox error={events.error} what="macro calendar" />;
  const upcoming = events.data.events.filter((e) => new Date(e.scheduled_at).getTime() > now - 3 * 3600_000);
  return (
    <div className="panel">
      <div className="panel-body flush">
        {events.data.missing_coverage.length > 0 && (
          <div className="error-box">
            Calendar UNKNOWN for {events.data.missing_coverage.map((t) => t.toUpperCase()).join(", ")} (missing or older than{" "}
            {events.data.max_coverage_age_hours}h). The risk engine rejects proposals until a calendar sync (Bigdata.com via the
            Claude bridge) covers them. Unknown is never treated as "no events".
          </div>
        )}
        <div style={{ padding: "8px 10px", display: "flex", gap: 6, flexWrap: "wrap" }}>
          {Object.entries(events.data.coverage).map(([t, c]) => (
            <span key={t} className={`chip ${c.covered ? "ok" : "bad"}`} title={c.sources.map((s) => `${s.source} through ${s.covered_through}${s.stale ? " (stale)" : ""}`).join("\n")}>
              {t.replace("_", " ").toUpperCase()} {c.covered ? "✓" : "?"}
            </span>
          ))}
        </div>
        <ul className="list">
          {upcoming.length === 0 && <li className="dim">No scheduled events in the window.</li>}
          {upcoming.map((e) => {
            const dt = (new Date(e.scheduled_at).getTime() - now) / 1000;
            return (
              <li key={`${e.source}-${e.scheduled_at}-${e.event_type}`}>
                <span className={`tag ${e.importance === "high" ? "fail" : "warn"}`}>{e.importance}</span>
                <span className="grow">
                  <div>{e.name}</div>
                  <div className="faint" style={{ fontSize: 11 }}>
                    {label(e.event_type)} · {e.source}
                    {e.consensus !== null ? ` · cons ${e.consensus}${e.unit ?? ""}` : ""}
                    {e.prior !== null ? ` · prior ${e.prior}${e.unit ?? ""}` : ""}
                    {e.actual !== null ? ` · actual ${e.actual}${e.unit ?? ""}` : ""}
                  </div>
                </span>
                <span className="mono" style={{ textAlign: "right" }}>
                  <div>{etDateTime(e.scheduled_at)} ET</div>
                  <div className="faint" style={{ fontSize: 11 }}>{dt > 0 ? `in ${humanAge(dt)}` : `${humanAge(-dt)} ago`}</div>
                </span>
              </li>
            );
          })}
        </ul>
        <div style={{ padding: 10 }}>
          <div className="section-title">Treasury yields (FRED, end of day)</div>
          {yields.isLoading && <Loading what="yields" />}
          {yields.data?.series.map((s) => {
            const pts = s.points;
            const last = pts.at(-1);
            const prev = pts.at(-2);
            const ch = last && prev ? (last.value - prev.value) * 100 : null;
            return (
              <div key={s.series_id} className="limit-row" style={{ alignItems: "center" }}>
                <span style={{ minWidth: 130 }}>
                  <b className="mono">{s.series_id}</b> <span className="faint" style={{ fontSize: 11 }}>{last?.date}</span>
                </span>
                <Sparkline values={pts.slice(-120).map((p) => p.value)} />
                <span className="mono" style={{ minWidth: 110, textAlign: "right" }}>
                  {num(last?.value, 2)}%{" "}
                  <span className={ch === null ? "" : ch > 0 ? "up" : ch < 0 ? "down" : ""}>{ch === null ? "" : `${ch > 0 ? "+" : ""}${num(ch, 0)}bp`}</span>
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
