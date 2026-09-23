import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type {
  AccountResponse,
  BarsResponse,
  ChainResponse,
  DecisionLogEntry,
  EvaluationResult,
  EventsResponse,
  ProposalInput,
  Quote,
  RiskPolicy,
  SystemStatus,
  TermStructureResponse,
  YieldSeries,
} from "./types";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const body = (await res.json()) as { detail?: unknown };
      detail = typeof body.detail === "string" ? body.detail : JSON.stringify(body.detail);
    } catch {
      /* keep statusText */
    }
    throw new ApiError(res.status, detail);
  }
  return (await res.json()) as T;
}

export const api = {
  status: () => request<SystemStatus>("/api/system/status"),
  quotes: () => request<Quote[]>("/api/market/quotes"),
  bars: (symbol: string, timeframe: "1d" | "1m", days = 365) =>
    request<BarsResponse>(`/api/market/bars/${symbol}?timeframe=${timeframe}&days=${days}`),
  chain: (underlying: string, expiration?: string) =>
    request<ChainResponse>(
      `/api/options/${underlying}/chain${expiration ? `?expiration=${encodeURIComponent(expiration)}` : ""}`,
    ),
  termStructure: (underlying: string) => request<TermStructureResponse>(`/api/options/${underlying}/term-structure`),
  events: (days = 60) => request<EventsResponse>(`/api/macro/events?days=${days}`),
  yields: (days = 365) => request<{ series: YieldSeries[] }>(`/api/macro/yields?days=${days}`),
  policy: () => request<{ policy: RiskPolicy; fingerprint: string }>("/api/risk/policy"),
  account: () => request<AccountResponse>("/api/risk/account"),
  decisions: (limit = 25) => request<DecisionLogEntry[]>(`/api/risk/decisions?limit=${limit}`),
  evaluate: (body: ProposalInput) =>
    request<EvaluationResult>("/api/risk/evaluate", { method: "POST", body: JSON.stringify(body) }),
};

// ------------------------------------------------------------------ query hooks
export const useStatus = () => useQuery({ queryKey: ["status"], queryFn: api.status, refetchInterval: 15_000 });
export const useQuotes = () => useQuery({ queryKey: ["quotes"], queryFn: api.quotes, refetchInterval: 30_000 });
export const useBars = (symbol: string, timeframe: "1d" | "1m") =>
  useQuery({
    queryKey: ["bars", symbol, timeframe],
    queryFn: () => api.bars(symbol, timeframe, timeframe === "1d" ? 730 : 5),
    refetchInterval: timeframe === "1m" ? 60_000 : false,
  });
export const useChain = (underlying: string, expiration?: string) =>
  useQuery({ queryKey: ["chain", underlying, expiration ?? null], queryFn: () => api.chain(underlying, expiration) });
export const useTermStructure = (underlying: string) =>
  useQuery({ queryKey: ["term", underlying], queryFn: () => api.termStructure(underlying) });
export const useEvents = () => useQuery({ queryKey: ["events"], queryFn: () => api.events(90), refetchInterval: 300_000 });
export const useYields = () => useQuery({ queryKey: ["yields"], queryFn: () => api.yields(365), refetchInterval: 3_600_000 });
export const usePolicy = () => useQuery({ queryKey: ["policy"], queryFn: api.policy, staleTime: Infinity });
export const useAccount = () => useQuery({ queryKey: ["account"], queryFn: api.account, refetchInterval: 60_000 });
export const useDecisions = () => useQuery({ queryKey: ["decisions"], queryFn: () => api.decisions(30) });

// ------------------------------------------------------------------ live stream
export type StreamState = "connecting" | "live" | "down";

/** Subscribes to /ws/stream and turns server pushes into query invalidations. */
export function useLiveStream(): StreamState {
  const qc = useQueryClient();
  const [state, setState] = useState<StreamState>("connecting");
  useEffect(() => {
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const connect = () => {
      const proto = location.protocol === "https:" ? "wss" : "ws";
      ws = new WebSocket(`${proto}://${location.host}/ws/stream`);
      ws.onopen = () => setState("live");
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as { type: string; data?: Quote[]; underlying?: string; symbol?: string };
        if (msg.type === "quotes" && msg.data) qc.setQueryData(["quotes"], msg.data);
        else if (msg.type === "chain") {
          void qc.invalidateQueries({ queryKey: ["chain", msg.underlying] });
          void qc.invalidateQueries({ queryKey: ["term", msg.underlying] });
        } else if (msg.type === "bars") void qc.invalidateQueries({ queryKey: ["bars", msg.symbol, "1m"] });
        else if (msg.type === "ingest_status") void qc.invalidateQueries({ queryKey: ["status"] });
      };
      ws.onclose = () => {
        setState("down");
        if (!closed) retry = setTimeout(connect, 3000);
      };
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      ws?.close();
    };
  }, [qc]);
  return state;
}
