import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type {
  AgentRun,
  AgentStatus,
  AgentStep,
  OptionsAnalyticsV2,
  AccountProfile,
  AccountResponse,
  BridgeStatus,
  BrokerAccount,
  BrokerPosition,
  JournalAnalytics,
  JournalTrade,
  Violation,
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
  agentStatus: () => request<AgentStatus>("/api/agents/status"),
  agentRuns: () => request<AgentRun[]>("/api/agents/runs?limit=20"),
  agentRun: (id: string) => request<{ run: AgentRun; steps: AgentStep[] }>(`/api/agents/runs/${id}`),
  startAgentRun: (underlying: string, mode: "analysis" | "proposal") =>
    request<AgentRun>("/api/agents/runs", { method: "POST", body: JSON.stringify({ underlying, mode }) }),
  optionsAnalytics: (underlying: string) => request<OptionsAnalyticsV2>(`/api/options/${underlying}/analytics`),
  events: (days = 60) => request<EventsResponse>(`/api/macro/events?days=${days}`),
  yields: (days = 365) => request<{ series: YieldSeries[] }>(`/api/macro/yields?days=${days}`),
  policy: () => request<{ policy: RiskPolicy; fingerprint: string }>("/api/risk/policy"),
  account: () => request<AccountResponse>("/api/risk/account"),
  decisions: (limit = 25) => request<DecisionLogEntry[]>(`/api/risk/decisions?limit=${limit}`),
  evaluate: (body: ProposalInput) =>
    request<EvaluationResult>("/api/risk/evaluate", { method: "POST", body: JSON.stringify(body) }),
  profiles: () => request<{ active_risk_profile: string; profiles: AccountProfile[] }>("/api/accounts/profiles"),
  trades: (profileId: string) => request<JournalTrade[]>(`/api/journal/trades?profile_id=${profileId}`),
  analytics: (profileId: string) => request<JournalAnalytics>(`/api/journal/analytics?profile_id=${profileId}`),
  violations: (profileId: string) => request<Violation[]>(`/api/journal/violations?profile_id=${profileId}`),
  logTrade: (body: unknown) =>
    request<JournalTrade>("/api/journal/trades", { method: "POST", body: JSON.stringify(body) }),
  closeTrade: (tradeId: string, body: unknown) =>
    request<JournalTrade>(`/api/journal/trades/${tradeId}/close`, { method: "POST", body: JSON.stringify(body) }),
  brokerAccount: (profileId: string) => request<BrokerAccount>(`/api/broker/account?profile_id=${profileId}`),
  brokerPositions: (profileId: string) =>
    request<{ profile_id: string; as_of: string | null; age_seconds: number | null; positions: BrokerPosition[] }>(
      `/api/broker/positions?profile_id=${profileId}`,
    ),
  reconciliation: (profileId: string) =>
    request<{
      matched: { position_id: string; trade_id: string }[];
      positions_without_journal_trade: string[];
      journal_trades_without_position: string[];
    }>(`/api/broker/reconciliation?profile_id=${profileId}`),
  bridgeStatus: () => request<BridgeStatus>("/api/bridge/v1/status"),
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
export const useAgentStatus = () => useQuery({ queryKey: ["agent-status"], queryFn: api.agentStatus, refetchInterval: 60_000 });
export const useAgentRuns = () => useQuery({ queryKey: ["agent-runs"], queryFn: api.agentRuns, refetchInterval: 30_000 });
export const useAgentRun = (id: string | null) =>
  useQuery({ queryKey: ["agent-run", id], queryFn: () => api.agentRun(id as string), enabled: !!id });
export const useOptionsAnalytics = (underlying: string) =>
  useQuery({ queryKey: ["analytics-v2", underlying], queryFn: () => api.optionsAnalytics(underlying), refetchInterval: 120_000 });
export const useEvents = () => useQuery({ queryKey: ["events"], queryFn: () => api.events(90), refetchInterval: 300_000 });
export const useYields = () => useQuery({ queryKey: ["yields"], queryFn: () => api.yields(365), refetchInterval: 3_600_000 });
export const usePolicy = () => useQuery({ queryKey: ["policy"], queryFn: api.policy, staleTime: Infinity });
export const useAccount = () => useQuery({ queryKey: ["account"], queryFn: api.account, refetchInterval: 60_000 });
export const useDecisions = () => useQuery({ queryKey: ["decisions"], queryFn: () => api.decisions(30) });
export const useProfiles = () => useQuery({ queryKey: ["profiles"], queryFn: api.profiles, staleTime: Infinity });
export const useTrades = (p: string) => useQuery({ queryKey: ["trades", p], queryFn: () => api.trades(p) });
export const useAnalytics = (p: string) => useQuery({ queryKey: ["analytics", p], queryFn: () => api.analytics(p) });
export const useViolations = (p: string) =>
  useQuery({ queryKey: ["violations", p], queryFn: () => api.violations(p) });
export const useBrokerAccount = (p: string, enabled: boolean) =>
  useQuery({ queryKey: ["brokerAccount", p], queryFn: () => api.brokerAccount(p), enabled, refetchInterval: 30_000 });
export const useBrokerPositions = (p: string, enabled: boolean) =>
  useQuery({ queryKey: ["brokerPositions", p], queryFn: () => api.brokerPositions(p), enabled });
export const useReconciliation = (p: string, enabled: boolean) =>
  useQuery({ queryKey: ["recon", p], queryFn: () => api.reconciliation(p), enabled });
export const useBridgeStatus = () =>
  useQuery({ queryKey: ["bridge"], queryFn: api.bridgeStatus, refetchInterval: 30_000 });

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
