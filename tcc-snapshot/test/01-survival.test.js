// Permitted information SURVIVES sanitization, correctly mapped, and the output is exactly the closed schema.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateSnapshot, OUTBOUND_SCHEMA, validate, SCHEMA, SCHEMA_VERSION, DATA_ORIGIN, POLICY_VERSION } from '../src/index.js';
import { makeRecord, mutated } from './helpers/record.js';

const gen = (rec = makeRecord()) => { const r = generateSnapshot(rec); assert.equal(r.ok, true, JSON.stringify(r.errors)); return r; };

test('a normal record generates, validates against the closed schema, and reports nothing withheld', () => {
  const r = gen();
  assert.deepEqual(validate(r.snapshot, OUTBOUND_SCHEMA), []);
  assert.equal(r.snapshot.schema, SCHEMA);
  assert.equal(r.snapshot.schema_version, SCHEMA_VERSION);
  assert.equal(r.snapshot.data_origin, DATA_ORIGIN);
  assert.equal(r.snapshot.synthetic, false);
  assert.equal(r.snapshot.symbol, 'SPY');
  assert.equal(r.snapshot.sanitization.policy, POLICY_VERSION);
  assert.equal(r.snapshot.sanitization.text_withheld, 0);
  assert.match(r.snapshot.snapshot_id, /^TCC-[a-p]{16}$/);
  assert.match(r.snapshot.decision_ref, /^DRREF-[a-p]{16}$/);
  assert.match(r.sha256, /^[0-9a-f]{64}$/);
  assert.equal(r.bytes, Buffer.byteLength(r.canonical));
});

test('market, options and event context survive with correct values and renamed keys', () => {
  const s = gen().snapshot;
  assert.equal(s.created_at, '2099-01-01T15:10:10.000Z');
  assert.equal(s.market.price, 500.25);
  assert.equal(s.market.day_change_pct, -0.45);
  assert.equal(s.market.vix, 18.4);
  assert.equal(s.market.vix_change_pct, 2.1);
  assert.equal(s.market.quote_session, 'REGULAR');
  assert.deepEqual(s.market.regime, { name: 'EVENT RISK', base: 'RANGE', secondary: null, volatility: 'NORMAL', momentum: 'FLAT', trend_strength: 12, event: { name: 'JOLTs Job Openings', at: '2099-01-01T15:00:00.000Z' } });
  assert.deepEqual(s.market.expected_move, { value: 4.8, expiration: '2099-01-03', atm_iv: 0.142 });
  assert.deepEqual(s.market.context.support, [497.5, 495]);
  assert.deepEqual(s.market.context.resistance, [502, 505.5]);
  assert.deepEqual(s.market.context.range20, { lo: 490.1, hi: 503.3 });
  assert.equal(s.market.context.breadth_rsp_vs_spy, -0.4);
  assert.deepEqual(s.market.macro.ten_year, { value: 4.12, prev: 4.09, date: '2098-12-31' });
  assert.equal(s.market.macro.news_tone, null);
  assert.deepEqual(s.market.macro.proxies_pct, { uup: 0.12, uso: -0.3, tlt: 0.05 });
  assert.equal(s.market.macro.event_risk_24h, true);
  assert.equal(s.options.put_call_volume, 0.91);
  assert.deepEqual(s.options.max_put_oi, { level: 495, oi: 12345 });
  assert.deepEqual(s.options.unusual, [{ level: 500, kind: 'call', volume: 9000, oi: 4000 }]);
  assert.deepEqual(s.events.map(e => [e.name, e.impact]), [['JOLTs Job Openings', 'HIGH'], ['Non Farm Payrolls', 'HIGH']]);
});

test('ASTRA, LYRA, ATLAS, NYX, SOL and LUNA outputs survive with the OS model score mapped correctly', () => {
  const a = gen().snapshot.agents;
  assert.equal(a.astra.direction, 'BULLISH');
  assert.equal(a.astra.score, 58, 'score is the OS confidence (MODEL_SCORE), not the internal raw score');
  assert.equal(a.astra.score_scale_max, 90);
  assert.equal(a.astra.score_type, 'MODEL_SCORE');
  assert.match(a.astra.thesis, /^Structure bullish: above 20-day average/);
  assert.deepEqual(a.astra.evidence[0], { text: 'Above 20-day average (498.12)', sign: 1, weight: 1, category: 'DATA', level: null });
  assert.equal(a.lyra.score_scale_max, 60);
  assert.deepEqual(a.lyra.evidence[1].level, 495);
  assert.deepEqual(a.atlas.missing, ['news']);
  assert.equal(a.atlas.evidence[1].sign, -0.5, 'fractional evidence signs survive');
  assert.equal(a.nyx.attack, 45);
  assert.equal(a.nyx.target, 'BULLISH');
  assert.equal(a.nyx.could_invalidate.council_invalidation, 'Daily close below 497.5');
  assert.equal(a.nyx.could_invalidate.strongest_points.length, 2);
  assert.equal(a.sol.direction, 'BULLISH');
  assert.equal(a.sol.score, 52);
  assert.equal(a.sol.band, 'Mixed evidence');
  assert.deepEqual(a.sol.agreement, { agree: ['ASTRA'], disagree: ['ATLAS'], no_data: [], nyx_attack: 45 });
  assert.deepEqual(a.sol.tally, { astra: 'BULLISH', lyra: 'NEUTRAL', atlas: 'NEUTRAL', luna: 'ELEVATED' });
  assert.deepEqual(a.sol.key_evidence_for.map(e => e.agent), ['ASTRA'], 'source agent ids are mapped to agent names');
  assert.deepEqual(a.sol.key_evidence_against.map(e => e.agent), ['NYX']);
  assert.deepEqual([a.sol.key_evidence_for[0].lean, a.sol.key_evidence_for[0].text], ['UPSIDE', 'Above 20-day average (498.12)'], 'the council wrapper becomes a structured lean; only the inner text is emitted');
  assert.equal(a.sol.key_evidence_against[0].lean, null);
  assert.equal(a.luna.risk_level, 'ELEVATED');
  assert.equal(a.luna.book_risk_level, 'MODERATE');
  assert.equal(a.luna.veto, 'NO');
  assert.equal(a.luna.open_book_risk_pct, 31.5);
});

test('the Trade Gate keeps titles and statuses only; LUNA veto reasons keep the check title only', () => {
  const g = gen().snapshot.trade_gate;
  assert.equal(g.decision, 'PASS');
  assert.equal(g.status, 'REVIEW REQUIRED');
  assert.equal(g.review_required, true);
  assert.deepEqual(g.checks.market, { ok: ['Trend'], warn: ['Catalyst'], bad: [] });
  assert.deepEqual(g.checks.structure, { ok: ['Max loss'], warn: ['Strike distance'], bad: [] });
  assert.deepEqual(g.checks.risk_budget, { ok: [], warn: ['Risk utilization'], bad: [] }, 'the revenge-trading check is deliberately not passed on');
  assert.deepEqual(g.checks.consensus, { ok: ['Council thesis'], warn: [], bad: [] });
  assert.deepEqual(gen().snapshot.agents.luna.veto_reasons, ['Risk utilization']);
});

test('the proposal is normalized: relative risk, distances and deltas; no strikes, size or dollars', () => {
  const p = gen().snapshot.proposal;
  assert.equal(p.strategy, 'PUT CREDIT SPREAD');
  assert.equal(p.expiration, '2099-01-03');
  assert.equal(p.dte, 2);
  assert.equal(p.width_points, 1);
  assert.equal(p.credit_per_share, 0.2);
  assert.equal(p.risk_reward, 4);
  assert.equal(p.risk_pct, 7.4);
  assert.equal(p.book_risk_after_pct, 38.9);
  assert.deepEqual(p.breakeven_distance_pct, [-1.09], '(494.8 - 500.25) / 500.25 as a percent');
  assert.deepEqual(p.wings, [{ kind: 'put', short_delta: 0.12, distance_points: 5.25, expected_move: 4.8, expected_move_basis: 'WEEKLY_ATM_SCALED', expected_move_relation: 'OUTSIDE EXPECTED MOVE' }]);
  assert.deepEqual(Object.keys(p).sort(), ['book_risk_after_pct', 'breakeven_distance_pct', 'credit_basis', 'credit_per_share', 'dte', 'expiration', 'risk_pct', 'risk_reward', 'strategy', 'width_points', 'wings']);
});

test('an iron condor proposal yields two breakevens and two wings', () => {
  const r = gen(mutated((rec, d) => { d.proposedTrade.strategy = 'IRON CONDOR'; d.proposedTrade.breakeven = { put: 494.8, call: 505.2 };
    d.proposedTrade.sides.push({ kind: 'call', shortStrike: 505, longStrike: 506, shortDelta: 0.1, distanceFromSpy: 4.75, expectedMove: 4.8, expectedMoveBasis: 'short-leg IV', expectedMoveRelation: 'NEAR EXPECTED MOVE' }); }));
  assert.deepEqual(r.snapshot.proposal.breakeven_distance_pct, [-1.09, 0.99]);
  assert.deepEqual(r.snapshot.proposal.wings.map(w => [w.kind, w.expected_move_basis, w.expected_move_relation]), [['put', 'WEEKLY_ATM_SCALED', 'OUTSIDE EXPECTED MOVE'], ['call', 'SHORT_LEG_IV', 'NEAR EXPECTED MOVE']]);
});

test('no proposed trade yields proposal: null; the gate and freshness still work', () => {
  const r = gen(mutated((rec, d) => { d.proposedTrade = null; d.tradeGate = { decision: null, status: null, reasons: [], note: 'No gate run' }; }));
  assert.equal(r.snapshot.proposal, null);
  assert.equal(r.snapshot.trade_gate.decision, null);
  assert.deepEqual(r.snapshot.trade_gate.checks.market, { ok: [], warn: [], bad: [] });
});

test('data freshness and source timestamps survive, with account-flavoured input names renamed', () => {
  const f = gen().snapshot.freshness;
  assert.equal(f.decision_created_at, '2099-01-01T15:10:10.000Z');
  assert.equal(f.data_snapshot_timestamp, '2099-01-01T15:10:00.000Z');
  assert.equal(f.snapshot_age_status, 'FRESH');
  assert.deepEqual(f.quote, { timestamp: '2099-01-01T15:10:05.000Z', session: 'REGULAR', age_s: 5, status: 'VALID' });
  assert.equal(f.agents.astra.overall, 'FRESH');
  assert.deepEqual(f.agents.astra.inputs.spy_quote, { ts: '2099-01-01T15:10:00.000Z', date: null, age_s: 5, status: 'FRESH' });
  assert.deepEqual(Object.keys(f.agents.luna.inputs), ['portfolio_snapshot', 'outcome_history']);
  assert.deepEqual(Object.keys(f.agents).sort(), ['astra', 'atlas', 'luna', 'lyra', 'nyx', 'sol']);
});

test('the decision reference is a one-way hash of the record id; the id itself is never emitted', () => {
  const a = gen(), b = gen(mutated(r => { r.id = 'DR-20990102-111111-yyy'; r.decision.id = r.id; }));
  assert.notEqual(a.snapshot.decision_ref, b.snapshot.decision_ref);
  assert.ok(!a.canonical.includes('DR-2099'));
  assert.ok(!a.canonical.includes('zzq'));
});

test('GENERAL mode selects the general prompt version; any other mode value falls back to ADVERSARIAL', () => {
  assert.deepEqual(generateSnapshot(makeRecord(), { mode: 'GENERAL' }).snapshot.request, { mode: 'GENERAL', prompt_version: 'muse-m2-general-v1' });
  assert.deepEqual(generateSnapshot(makeRecord(), { mode: 'EXECUTE' }).snapshot.request, { mode: 'ADVERSARIAL', prompt_version: 'muse-m2-adversarial-v1' });
  assert.deepEqual(gen().snapshot.request, { mode: 'ADVERSARIAL', prompt_version: 'muse-m2-adversarial-v1' });
});
