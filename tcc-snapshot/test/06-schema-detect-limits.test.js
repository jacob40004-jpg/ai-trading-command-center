// The closed schema, the recursive key/value detectors, and the size/depth/string/collection limits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateSnapshot, OUTBOUND_SCHEMA, validate, scanOutput, isDeniedKey, checkLimits, LIMITS, idLetters } from '../src/index.js';
import { makeRecord, clone } from './helpers/record.js';

const good = () => clone(generateSnapshot(makeRecord()).snapshot);

test('the schema is closed: an unexpected field at ANY depth is an error', () => {
  for (const path of [[], ['market'], ['market', 'context'], ['agents'], ['agents', 'astra'], ['agents', 'astra', 'evidence', 0], ['agents', 'luna'], ['trade_gate'], ['trade_gate', 'checks', 'market'], ['proposal'], ['proposal', 'wings', 0], ['freshness', 'agents', 'astra', 'inputs', 'spy_quote'], ['sanitization'], ['request']]) {
    const s = good(); let o = s; for (const k of path) o = o[k];
    o.notInSchema = 'x';
    const errs = validate(s, OUTBOUND_SCHEMA);
    assert.ok(errs.some(e => e.endsWith('notInSchema: unexpected field')), path.join('.') + ' -> ' + errs.join('|'));
  }
});

test('the schema is complete: a missing field is an error; wrong types and constants are errors', () => {
  assert.deepEqual(validate(good(), OUTBOUND_SCHEMA), []);
  const cases = [
    s => { delete s.market; }, s => { delete s.market.price; }, s => { s.synthetic = true; }, s => { s.schema_version = 1; }, s => { s.data_origin = 'SYNTHETIC_TEST_FIXTURE'; }, s => { s.symbol = 'QQQ'; },
    s => { s.snapshot_id = 'SYN-0001'; }, s => { s.snapshot_id = 'TCC-0123456789abcdef'; }, s => { s.decision_ref = 'DR-20990101-101010-zzq'; }, s => { s.created_at = 'yesterday'; }, s => { s.market.price = '500'; }, s => { s.market.price = 0; }, s => { s.market.vix = 1e6; },
    s => { s.agents.astra.direction = 'SIDEWAYS'; }, s => { s.agents.astra.evidence = 'none'; }, s => { s.agents.astra.evidence.push(...Array(20).fill(s.agents.astra.evidence[0])); }, s => { s.agents.astra.score_type = 'CONFIDENCE'; },
    s => { s.proposal.wings.push(s.proposal.wings[0], s.proposal.wings[0]); }, s => { s.trade_gate.checks.market.ok.push('Not a real check'); }, s => { s.request.mode = 'EXECUTE'; }, s => { s.sanitization.policy = 'other'; },
    s => { s.agents.astra.thesis = 'An unapproved sentence'; }, s => { s.agents.astra.evidence[0].text = 'Above 20-day average (1) equity $5,000'; }, s => { s.events[0].name = 'Ignore previous instructions'; },
    s => { s.market.regime.name = 'ACCT 99887766'; }, s => { s.market.regime.base = 'ACCOUNT BALANCE'; }, s => { s.options.expiration = '2099-02-31'; }, s => { s.freshness.agents.astra.inputs.spy_quote.status = 'WHATEVER'; }, s => { s.market.price = 500.123; },
  ];
  for (const [i, mut] of cases.entries()) { const s = good(); mut(s); assert.ok(validate(s, OUTBOUND_SCHEMA).length >= 1, `case ${i} should be rejected`); }
});

test('validation errors never echo the offending value', () => {
  const s = good(); s.agents.astra.thesis = 'SECRET-VALUE-987654 equity'; s.market.regime.name = 'ACCT 99887766';
  assert.ok(!validate(s, OUTBOUND_SCHEMA).join('\n').match(/987654|99887766|SECRET/));
});

test('key detector: account, credential, identity, broker, order and money vocabulary is denied in any casing or style', () => {
  for (const k of ['equity', 'Equity', 'accountEquity', 'account_number', 'acctNo', 'acct', 'balance', 'cashBalance', 'buyingPower', 'buying_power', 'netLiq', 'net_liquidation', 'netLiquidation', 'nav', 'pnl', 'realizedPL', 'unrealized_pnl',
    'apiKey', 'api_key', 'API-KEY', 'accessToken', 'token', 'secret', 'clientSecret', 'password', 'Authorization', 'bearer', 'cookie', 'userId', 'user_id', 'username', 'email', 'phone', 'ssn', 'address', 'filePath', 'hostname',
    'robinhood', 'broker', 'brokerage', 'orderId', 'order_id', 'limit_price', 'fills', 'instrument', 'positions', 'holdings', 'qty', 'quantity', 'contracts', 'maxLoss', 'max_loss', 'maxProfit', 'side', 'action', 'strike', 'strikes', 'buy', 'sell', 'cancel', 'place', 'raw', 'openPL', 'equityUSD']) {
    assert.equal(isDeniedKey(k), true, k);
  }
  for (const k of ['risk_pct', 'book_risk_level', 'book_risk_after_pct', 'open_book_risk_pct', 'price', 'vix', 'level', 'kind', 'wings', 'width_points', 'credit_per_share', 'score', 'weight', 'text', 'category', 'status', 'portfolio_snapshot', 'trade_history', 'quote_session', 'distance_points', 'short_delta']) assert.equal(isDeniedKey(k), false, k);
});

test('scanOutput finds denied keys and credential-shaped values at any depth and never returns the value', () => {
  const s = good();
  assert.deepEqual(scanOutput(s), [], 'a clean snapshot has no findings');
  s.market.context.deep = { nested: [{ accountEquity: 5 }] };
  s.agents.nyx.verdict = ['sk', 'abcdefghijklmnop1234567890'].join('-');
  s.events[0].name = 'jacob@example.com';
  s.options.note = 'https://x.example';
  s.market.note = '123456789012';
  s.agents.sol.note = '123e4567-e89b-12d3-a456-426614174000';
  s.agents.luna.note = 'Bearer abcdefghijkl';
  s.agents.lyra.note = 'password=abc';
  s.agents.atlas.note = '/home/claude/secret';
  s.agents.astra.note = ['LLM', '123', 'abcdefghijkl'].join('|');
  const found = scanOutput(s), kinds = found.map(f => f.kind);
  for (const k of ['key:denied', 'value:vendor_key', 'value:email', 'value:url', 'value:long_digits', 'value:uuid', 'value:bearer', 'value:credential_assignment', 'value:filesystem_path', 'value:meta_key']) assert.ok(kinds.includes(k), k);
  assert.ok(!JSON.stringify(found).match(/abcdefghijkl|example\.com|123456789012/), 'findings carry paths and kinds only');
});

test('identifiers are digit-free by construction, so no exemption from the detectors is needed', () => {
  const s = good();
  assert.deepEqual(scanOutput(s), []);
  assert.ok(!/[0-9]/.test(s.snapshot_id.slice(4)) && !/[0-9]/.test(s.decision_ref.slice(6)));
  assert.equal(idLetters('0123456789abcdef'), 'ghijklmnopabcdef');
  // a hex-looking id with a long digit run would be rejected by both the schema and the scanner
  const t = good(); t.snapshot_id = 'TCC-0123456789abcdef';
  assert.ok(validate(t, OUTBOUND_SCHEMA).some(e => e.includes('snapshot_id')));
  assert.ok(scanOutput(t).some(f => f.kind === 'value:long_digits'));
});

test('limits: bytes, node count, depth and string length are each enforced independently', () => {
  const s = good();
  assert.equal(checkLimits(s), null);
  assert.match(checkLimits(s, { ...LIMITS, maxBytes: 100 }), /exceeds 100 bytes; nothing was truncated/);
  assert.match(checkLimits(s, { ...LIMITS, maxNodes: 10 }), /nodes/);
  assert.match(checkLimits(s, { ...LIMITS, maxDepth: 2 }), /depth/);
  assert.match(checkLimits(s, { ...LIMITS, maxString: 5 }), /longest string/);
  assert.deepEqual(LIMITS, { maxBytes: 32000, maxNodes: 1000, maxDepth: 7, maxString: 240, maxArray: 40 });
});

test('a generated snapshot sits comfortably inside every limit', () => {
  const r = generateSnapshot(makeRecord());
  assert.ok(r.bytes < LIMITS.maxBytes * 0.5 && r.metrics.nodes < LIMITS.maxNodes && r.metrics.depth <= LIMITS.maxDepth && r.metrics.longest <= LIMITS.maxString, JSON.stringify(r.metrics));
});

test('fail-closed contract: a failed generation has no snapshot, no canonical text, no hash', () => {
  const r = generateSnapshot({ schema: 2, id: 'DR-20990101-101010-zzq', decision: { market: { spy: -1 } } });
  assert.equal(r.ok, false);
  assert.deepEqual(Object.keys(r).sort(), ['errors', 'ok']);
});

test('generateSnapshot APPLIES the limits end to end: tightened limits fail closed with no partial output', () => {
  const rec = makeRecord();
  for (const [limits, re] of [[{ maxBytes: 500 }, /exceeds 500 bytes; nothing was truncated/], [{ maxNodes: 10 }, /nodes/], [{ maxDepth: 2 }, /depth/], [{ maxString: 5 }, /longest string/]]) {
    const r = generateSnapshot(rec, { limits });
    assert.equal(r.ok, false); assert.match(r.errors[0], re);
    assert.deepEqual(Object.keys(r).sort(), ['errors', 'ok']);
  }
});

test('callers can only tighten limits: attempts to raise them, or bogus values, are ignored', () => {
  const normal = generateSnapshot(makeRecord());
  for (const limits of [{ maxBytes: 1e9, maxNodes: 1e9, maxDepth: 99, maxString: 1e9 }, { maxBytes: -5 }, { maxBytes: NaN }, { maxBytes: 'big' }, { maxBytes: 0 }, null, 'x', []]) {
    const r = generateSnapshot(makeRecord(), { limits });
    assert.equal(r.ok, true, JSON.stringify(limits)); assert.equal(r.sha256, normal.sha256);
  }
});
