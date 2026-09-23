# ADR 0010: Stage B agent architecture (advisory and proposal-only)

Status: **implemented and gated**. Proposal runs are fully built and tested, but the hard-coded
autonomy stage is still A (`tcc.autonomy.stages.CURRENT_STAGE = READ_ONLY`). Turning
proposals on is a one-line change to `AutonomyStage.PROPOSALS`, to be made after the owner
reviews this ADR (CLAUDE.md invariant 8). Analysis runs and decision explanations work in
stage A. Every run also needs TCC's own `TCC_ANTHROPIC_API_KEY`.

## Flow
```
stored data ──> EvidencePack (fact ids, provenance, digest)
                 │
   ┌─────────────┼──────────────┬───────────┬────────────┐
 options      technical       macro      news*      regime       (parallel specialists)
   └─────────────┴──────┬───────┴───────────┴────────────┘
                        │  validated analyses (reject, never repair)
                   strategist ──> ONE ProposalDraft or no_trade
                        │  verified against the stored chain + deterministic economics
              RiskService.submit (origin=agent, once) ──> deterministic RiskDecision
                        │
              risk-explanation agent (explains, cannot change the verdict)
                        │
          agent_runs / agent_steps (append-only) + decision log + audit log
```
*The news agent has no data source yet (no backend news feed), so it is recorded as
`skipped` and never invents headlines. A future bridge import of Bigdata.com news would
supply `news.*` facts.

## Guarantees and where they are enforced
| Requirement | Mechanism |
|---|---|
| Agents get computed facts rather than calculating | `EvidencePack` built from stored analytics v2, technicals, calendar and policy. Numeric readings in outputs are **fact references**. |
| Material claims are evidenced | Every `Claim` needs ≥ 1 fact id that exists and carries a value. Uncertainties may cite unavailable facts. |
| Strict outputs, rejected rather than repaired | Pydantic `extra="forbid"` schemas sent as the only tool (forced `tool_choice`). `validate.parse_output` rejects bad or missing tool calls, unknown fields, unknown facts, unlisted strikes and expirations, and incomplete risk explanations. |
| No invented numbers in proposals | `check_proposal` requires: legs exist in the stored chain; the limit lies within the combo's quoted range; max profit, max loss and breakevens equal `analyze_structure`. Otherwise the draft is rejected before the engine. |
| AI cannot approve, override or change limits | Schemas have no verdict, policy or limit fields. One submission per run, no retry. The engine's verdict is stored as-is. `RiskService.submit` is the only path to a decision. |
| No execution, no broker writes | Agents cannot import the gateway, bridge, execution port, DB or engine internals (import-linter). LLM requests carry no MCP servers and no tools except the output schema (test). There is no execution route (route manifest test). |
| Privacy | Account facts are an allow-list: environment, budgets, allowed strategies, open-position structures. No account number, key, label, equity, cash or buying power, and text passes through `privacy.minimize`. Specialists never see `acct.*` facts; only the strategist does. |
| Cost controls | Token caps per call, per run and per day. Optional USD per day (applied when prices are configured). A 15-minute cache keyed by (agent, versions, model, exact facts). Model chosen per task. Cost is an *estimate* and shows "unavailable" when a model's price is not configured. |
| Tracking | Each run records its id, stage, config version, pack digest and input refs. Each step records agent and prompt versions, model requested and returned, usage (incl. cache tokens), cost, latency, status and reasons. |

## Evolution to C/D/E without rebuilding
* **C (shadow):** when the verdict is approved, the orchestrator records a `TradeOrigin.SHADOW`
  journal trade from the same `ProposalDraft` and structure. The journal lifecycle and
  analytics already support it.
* **D (gated execution):** the approved decision feeds `autonomy.approval.issue_approval`
  (signed, 5-minute TTL, structure-bound). A human confirms, then the **separate executor**
  process re-checks `EXECUTOR_HARD_CHECKS`. Agents and the orchestrator stay unchanged;
  they never hold the signing key or broker credentials.
* **E (autonomous):** the same approval and executor path with the confirmation step removed,
  behind the kill switch and hard limits. The agent layer is unaffected.

## Consequences
+ Agents add interpretation and explanations on top of deterministic facts. They cannot
  change the numbers or the decision.
− A proposal run costs several model calls; the cache and budgets bound this.
− A no-trade or rejected run is a normal outcome, not a failure.
