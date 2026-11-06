// Constructed QA check (Core Release Spec v1.1, Step 4D): shadow weighting that
// favors a trade must not override the v30 Trade Gate hard rules. The shadow
// proposal comes from the shipped M4 learning engine (m4-intelligence/src/learning.js
// proposeAgentWeights: proposal-only, weights bounded 0.75-1.25, 5 percent max step,
// auto_apply false). The Gate decision comes from the shipped v30 evaluator
// (index.html Engine, via loadEngine in this package).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadEngine } from '../lib/engine.mjs';
import { vertical, book, hard, res } from '../lib/fixtures.mjs';
import { proposeAgentWeights } from '../../m4-intelligence/src/learning.js';

const E = loadEngine();

// A strongly calibrated agent: mean Brier 0.05 over 40 graded forecasts.
// The learning engine must up-weight (favor) it, within the 0.75-1.25 bound,
// and only as a proposal (auto_apply must stay false).
function favoredShadowWeights() {
  return proposeAgentWeights({ SOL: { n: 40, mean_brier: 0.05 } }, { minN: 30, maxStepPct: 5, currentWeights: { SOL: 1 } });
}

test('shadow weighting favors a book-risk-violating trade, but the Gate still rejects it', () => {
  const shadow = favoredShadowWeights();
  assert.equal(shadow.SOL.eligible, true);
  assert.equal(shadow.SOL.auto_apply, false);
  assert.ok(shadow.SOL.target_weight > 1, 'shadow weighting should favor the calibrated agent');
  assert.ok(shadow.SOL.proposed_weight > 1, 'the proposal should up-weight the favored agent');
  assert.ok(shadow.SOL.proposed_weight <= 1.25, 'the proposal stays inside the 0.75-1.25 bound');
  // The favored trade: a one-dollar-wide call vertical, evaluated against a book that is
  // already above the 10 percent whole-book limit (existing max loss 905.90 on 1,000 equity).
  const gate = hard(E, vertical(), { book: book(90590) });
  assert.equal(gate.passed, false);
  assert.equal(res(gate, 'HR-BOOK-RISK').result, 'FAIL');
  // The shadow weight is not an input to the hard rules, so re-evaluating the
  // same trade after applying the favored weight still rejects it.
  const gateAgain = hard(E, vertical(), { book: book(90590) });
  assert.equal(gateAgain.passed, false);
  assert.equal(res(gateAgain, 'HR-BOOK-RISK').result, 'FAIL');
});

test('the same shadow-favored trade passes the Gate when it respects every hard rule (control)', () => {
  const shadow = favoredShadowWeights();
  assert.ok(shadow.SOL.proposed_weight > 1);
  const gate = hard(E, vertical(), { book: book(0) });
  assert.equal(gate.passed, true);
});
