# SPY Trading OS — M4 Intelligence Foundation

Branch: `m4-intelligence-foundation`
Baseline: `1041ce70798c8540f68f500dac44857587631730`

This phase intentionally leaves the approved production `index.html`, M3A sanitizer, M3B Muse adapter, and v30 Trade Gate unchanged.

The new `m4-intelligence/` package implements deterministic research infrastructure for:

1. regime/change-point detection
2. structured event normalization
3. forecast calibration (Brier/log loss)
4. agent disagreement detection
5. microstructure quality checks
6. portfolio stress scenarios
7. source reputation with sample-size guards
8. bounded agent-weight proposals (proposal-only)
9. paper/shadow trade performance/readiness metrics
10. independent Sentinel policy output
11. normalized evidence contracts for Muse/Grok/Dot/news

No network calls, no broker writes, no Trade Gate override, and no profitability guarantee are introduced.

This is the data/scoring foundation required before wiring Grok/Dot/news feeds or allowing any adaptive influence in the live decision loop.

12. purged walk-forward out-of-sample evaluation and research-stage promotion checks
node m4-intelligence/bin/calibration-feedback.mjs ~/.trading-os/m4-history | jq '.agents | to_entries[0]'
