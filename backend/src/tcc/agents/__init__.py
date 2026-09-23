"""Stage B AI agents: advisory analysis and structured trade *proposals* only (ADR 0010).

Hard boundaries (enforced by import-linter and tests):
* agents receive facts computed by TCC (an ``EvidencePack``) and must cite them;
* agents return strict, schema-validated outputs; invalid outputs are rejected, never repaired;
* a proposal is only a candidate: it becomes a decision solely through
  ``tcc.app.risk_service.RiskService.submit`` (the deterministic engine);
* this package cannot import the database, providers, gateway, bridge, API, the risk
  engine or the execution port, and the LLM is given no tools except its output schema.
"""
