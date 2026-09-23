import { useEffect, useState } from "react";
import type { Provenance } from "../api/types";
import { ageSeconds, etDateTime, humanAge } from "../lib/format";

/** Re-render every `ms` so ages/clocks stay current. */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

const QUALITY_LABEL: Record<Provenance["quality"], string> = {
  realtime: "real-time",
  delayed: "delayed",
  end_of_day: "end of day",
  computed: "computed",
};

/** Source + quality + age of a datum. Every panel shows one of these. */
export function ProvenanceBadge({ p, staleAfter = 1800 }: { p: Provenance | null | undefined; staleAfter?: number }) {
  const now = useNow(5000);
  if (!p) return <span className="prov">no data</span>;
  const age = ageSeconds(p.as_of ?? p.fetched_at, now);
  const stale = age !== null && age > staleAfter;
  return (
    <span
      className="prov"
      title={`source ${p.source}\nas of ${p.as_of ? etDateTime(p.as_of) + " ET" : "unknown"}\nfetched ${etDateTime(p.fetched_at)} ET${p.notes ? "\n" + p.notes : ""}`}
    >
      <span className={`q ${p.quality}`}>{QUALITY_LABEL[p.quality]}</span>
      <span>{p.source}</span>
      <span className={stale ? "stale" : undefined}>as of {humanAge(age)} ago</span>
    </span>
  );
}

export function Loading({ what }: { what: string }) {
  return <div className="empty">Loading {what}…</div>;
}

export function ErrorBox({ error, what }: { error: unknown; what: string }) {
  const msg = error instanceof Error ? error.message : String(error);
  return (
    <div className="error-box">
      Could not load {what}: {msg}
    </div>
  );
}

export function Seg<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: readonly T[] | { value: T; label: string }[];
  onChange: (v: T) => void;
}) {
  const opts = (options as (T | { value: T; label: string })[]).map((o) =>
    typeof o === "string" ? { value: o, label: o } : o,
  );
  return (
    <div className="seg">
      {opts.map((o) => (
        <button key={o.value} className={o.value === value ? "on" : undefined} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Sparkline({
  values,
  width = 120,
  height = 28,
  color = "var(--accent)",
}: {
  values: number[];
  width?: number;
  height?: number;
  color?: string;
}) {
  if (values.length < 2) return <svg width={width} height={height} />;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pts = values
    .map((v, i) => `${(i / (values.length - 1)) * width},${height - 2 - ((v - min) / span) * (height - 4)}`)
    .join(" ");
  return (
    <svg width={width} height={height} aria-hidden>
      <polyline points={pts} fill="none" stroke={color} strokeWidth="1.4" />
    </svg>
  );
}
