import { DockviewReact, type DockviewReadyEvent, type IDockviewPanelProps } from "dockview-react";
import type { FunctionComponent } from "react";
import { useLiveStream, useQuotes, useStatus } from "./api/client";
import { useNow } from "./components/common";
import { etParts } from "./lib/format";
import { marketSession } from "./lib/session";
import { AccountPanel } from "./panels/AccountPanel";
import { DecisionLog } from "./panels/DecisionLog";
import { Journal } from "./panels/Journal";
import { JournalAnalyticsPanel } from "./panels/JournalAnalytics";
import { MacroPanel } from "./panels/MacroPanel";
import { MarketWatch } from "./panels/MarketWatch";
import { OptionsChain } from "./panels/OptionsChain";
import { PriceChart } from "./panels/PriceChart";
import { RiskConsole } from "./panels/RiskConsole";
import { RiskPolicyPanel } from "./panels/RiskPolicy";
import { SystemHealth } from "./panels/SystemHealth";
import { TermStructure } from "./panels/TermStructure";
import { VolAnalytics } from "./panels/VolAnalytics";
import { AgentsPanel } from "./panels/AgentsPanel";

const wrap = (C: FunctionComponent): FunctionComponent<IDockviewPanelProps> => () => <C />;

const components: Record<string, FunctionComponent<IDockviewPanelProps>> = {
  market: wrap(MarketWatch),
  chart: wrap(PriceChart),
  chain: wrap(OptionsChain),
  term: wrap(TermStructure),
  vol: wrap(VolAnalytics),
  agents: wrap(AgentsPanel),
  risk: wrap(RiskConsole),
  policy: wrap(RiskPolicyPanel),
  macro: wrap(MacroPanel),
  system: wrap(SystemHealth),
  decisions: wrap(DecisionLog),
  journal: wrap(Journal),
  analytics: wrap(JournalAnalyticsPanel),
  account: wrap(AccountPanel),
};

const theme = { name: "tcc", className: "dockview-theme-tcc", colorScheme: "dark" as const, gap: 6 };
const LAYOUT_KEY = "tcc.layout.v4";

function onReady(e: DockviewReadyEvent) {
  try {
    const saved = localStorage.getItem(LAYOUT_KEY);
    if (saved) {
      e.api.fromJSON(JSON.parse(saved));
      e.api.onDidLayoutChange(() => localStorage.setItem(LAYOUT_KEY, JSON.stringify(e.api.toJSON())));
      return;
    }
  } catch {
    e.api.clear();
  }
  const add = e.api.addPanel.bind(e.api);
  add({ id: "market", component: "market", title: "Market Watch" });
  add({ id: "chart", component: "chart", title: "SPX / SPY", position: { referencePanel: "market", direction: "below" } });
  add({ id: "chain", component: "chain", title: "Options Chain", position: { referencePanel: "market", direction: "right" } });
  add({ id: "term", component: "term", title: "Term Structure", position: { referencePanel: "chain", direction: "within" } });
  add({ id: "vol", component: "vol", title: "Vol Analytics", position: { referencePanel: "chain", direction: "within" } });
  add({ id: "risk", component: "risk", title: "Risk Console", position: { referencePanel: "chain", direction: "right" } });
  add({ id: "policy", component: "policy", title: "Risk Policy", position: { referencePanel: "risk", direction: "within" } });
  add({ id: "decisions", component: "decisions", title: "Decision Log", position: { referencePanel: "risk", direction: "within" } });
  add({ id: "macro", component: "macro", title: "Macro", position: { referencePanel: "chart", direction: "right" } });
  add({ id: "system", component: "system", title: "System", position: { referencePanel: "macro", direction: "within" } });
  add({ id: "journal", component: "journal", title: "Journal", position: { referencePanel: "macro", direction: "within" } });
  add({ id: "analytics", component: "analytics", title: "Journal Analytics", position: { referencePanel: "macro", direction: "within" } });
  add({ id: "account", component: "account", title: "Account & Bridge", position: { referencePanel: "risk", direction: "within" } });
  add({ id: "agents", component: "agents", title: "AI Agents", position: { referencePanel: "risk", direction: "within" } });
  e.api.getPanel("risk")?.api.setActive();
  e.api.getPanel("chain")?.api.setActive();
  e.api.getPanel("macro")?.api.setActive();
  e.api.onDidLayoutChange(() => {
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(e.api.toJSON()));
    } catch {
      /* storage unavailable */
    }
  });
}

function TopBar() {
  const stream = useLiveStream();
  const status = useStatus();
  const quotes = useQuotes();
  const now = useNow(1000);
  const p = etParts(new Date(now));
  const session = marketSession(new Date(now));
  const jobs = status.data?.ingestion ?? [];
  const errors = jobs.filter((j) => j.last_error).length;
  const quality = quotes.data?.[0]?.provenance.quality;
  return (
    <header className="topbar">
      <div className="brand">
        <div className="brand-mark">◈</div>
        <div>
          TRADING COMMAND CENTER <small>SPX · SPY OPTIONS</small>
        </div>
      </div>
      <span className="clock">
        {String(p.h).padStart(2, "0")}:{String(p.mi).padStart(2, "0")}:{String(p.s).padStart(2, "0")} ET
      </span>
      <span className={`chip ${session === "regular" ? "ok" : "warn"}`} title="Exchange holidays / early closes not modeled yet">
        {session.toUpperCase()}
      </span>
      <span className="spacer" />
      {quality && (
        <span className={`chip ${quality === "realtime" ? "ok" : "warn"}`}>
          DATA {quality === "delayed" ? "DELAYED ~15M" : quality.toUpperCase()}
        </span>
      )}
      <span className={`chip ${errors ? "bad" : "ok"}`}>
        INGEST {errors ? `${errors} ERROR${errors > 1 ? "S" : ""}` : "OK"}
      </span>
      <span className="chip accent" title="The application has no order execution path">BROKER READ-ONLY</span>
      <span
        className={`chip ${status.data?.account_profile.environment === "live" ? "bad" : "warn"}`}
        title="Profile the risk engine evaluates against"
      >
        ACCOUNT {status.data ? `${status.data.account_profile.environment === "development" ? "DEV" : status.data.account_profile.environment.toUpperCase()} · ${status.data.account_profile.profile_id}` : "—"}
      </span>
      <span className="chip accent" title="Autonomy stage A: analysis and risk evaluation only. No execution.">
        STAGE B · PROPOSAL_ONLY · NO EXECUTION
      </span>
      <span className={`chip ${stream === "live" ? "ok" : "bad"}`}>
        <span className={`dot ${stream === "live" ? "pulse" : ""}`} /> {stream === "live" ? "STREAM" : "OFFLINE"}
      </span>
    </header>
  );
}

export default function App() {
  const status = useStatus();
  return (
    <div className="shell">
      <TopBar />
      <DockviewReact components={components} onReady={onReady} theme={theme} />
      <footer className="statusbar">
        <span>Stage A (read-only): no trade execution exists in this build. AI agents: not yet enabled.</span>
        <span style={{ flex: 1 }} />
        {status.data && (
          <span className="mono">
            policy {status.data.risk_policy.policy_id} v{status.data.risk_policy.version} · {status.data.risk_policy.fingerprint.slice(0, 12)}
          </span>
        )}
      </footer>
    </div>
  );
}
