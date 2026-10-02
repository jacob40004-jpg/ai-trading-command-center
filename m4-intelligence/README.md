# M4 Intelligence Foundation

This package is a **deterministic, local, zero-dependency research sidecar** for the SPY Trading OS. It does not modify `index.html`, does not call Muse/Grok/Dot/news APIs, and has no broker capability.

Implemented foundations:

- regime + change-point detection
- event normalization / deduplication
- probabilistic forecast validation and Brier/log-loss scoring
- calibration reports by agent
- model disagreement detection
- microstructure / quote-quality checks
- explicit-unit second-order portfolio stress tests
- source reputation with minimum-sample gating
- bounded agent-weight proposals (never auto-applied)
- paper/shadow trade metrics and research-stage readiness checks
- Sentinel health policy output
- normalized external evidence objects for future Muse/Grok/Dot/news producers
- one combined `runResearchCycle()` orchestration function

## Safety / authority

Every output is research-only. This package cannot:

- place, cancel, or modify broker orders
- override the deterministic Trade Gate
- auto-apply model weights
- claim profitability

The intended sequence is **collect → predict → score → calibrate → stress → compare → shadow-test → review promotion**. Live execution must remain a separately authorized deterministic layer.

## Run

```bash
cd m4-intelligence
npm test
node bin/analyze.mjs fixtures/sample-input.json
```

## Data contracts

### Forecast

```json
{"agent":"ASTRA","target":"SPY_UP_NEXT_SESSION","horizon":"1D","probability":0.61}
```

### Stress position units

The stress engine intentionally requires explicit units to avoid hidden assumptions:

- `delta_dollars_per_spy_point`
- `gamma_dollars_per_spy_point2`
- `vega_dollars_per_vol_point`
- `theta_dollars_per_day`
- optional `max_loss_dollars`

### External evidence

Muse, Grok, Dot, and future news collectors should be adapted into the normalized evidence contract rather than granted direct authority over the Trade Gate.

## Promotion philosophy

No model is promoted because it "sounds smart." Influence should only increase after enough timestamped, out-of-sample observations show calibrated incremental value in the relevant regime. The readiness function is deliberately **research-stage only** and never authorizes live trading.

## Anti-overfitting / walk-forward evaluation

`evaluation.js` adds purged chronological walk-forward windows. Test data is never reused as training data inside a window, and promotion output can only recommend **human review of the next research stage**. It never authorizes live execution or predicts future profitability.
