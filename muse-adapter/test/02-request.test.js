import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateSnapshot, ErrorCode, REQUEST_LIMITS } from '../src/index.js';
import { snapshot, clone, recordingFetch, newAdapter } from './helpers/fixtures.js';

const code = r => (r.ok ? 'OK' : r.code);

test('TEST 1: a valid synthetic request passes, comes back frozen, and the input is not mutated', () => {
  const input = snapshot();
  const before = JSON.stringify(input);
  const r = validateSnapshot(input);
  assert.equal(r.ok, true);
  assert.equal(JSON.stringify(input), before, 'input must not be modified');
  assert.ok(Object.isFrozen(r.value) && Object.isFrozen(r.value.market) && Object.isFrozen(r.value.agents.sol.agreement));
  assert.equal(r.value.snapshot_id, 'SYN-FIXTURE-0001');
});

test('TEST 1b: a valid synthetic request goes through the whole adapter and reaches the API client', async () => {
  const fetchImpl = recordingFetch();
  const { adapter } = newAdapter({ fetchImpl });
  const r = await adapter.analyze(snapshot());
  assert.equal(r.ok, true);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(r.audit.outcome, 'ACCEPTED');
  assert.equal(r.result.mode, 'ADVERSARIAL');
});

test('TEST 7: malformed snapshots are rejected (non-objects, wrong types, missing fields, extra fields)', () => {
  for (const bad of [null, undefined, [], 'text', 42, true, () => 1]) assert.equal(code(validateSnapshot(bad)), ErrorCode.REQUEST_INVALID, String(bad));

  const requiredTop = ['schema_version', 'snapshot_id', 'data_origin', 'synthetic', 'created_at', 'symbol', 'market', 'options', 'events', 'agents', 'trade_gate', 'request'];
  for (const k of requiredTop) {
    const s = snapshot(); delete s[k];
    const r = validateSnapshot(s);
    // dropping a synthetic marker is refused as real data; every other missing field is an invalid request
    assert.ok([ErrorCode.REQUEST_INVALID, ErrorCode.REAL_DATA_REFUSED].includes(code(r)), `missing ${k} -> ${code(r)}`);
  }
  const mutations = [
    s => { s.market.price = '512'; }, s => { s.market.price = -1; }, s => { s.market.vix = 0; },
    s => { s.market.quote_session = 'PRE'; }, s => { s.symbol = 'QQQ'; }, s => { s.schema_version = 2; },
    s => { s.agents.sol.direction = 'LONG'; }, s => { s.agents.astra.score = 101; }, s => { s.agents.astra.score_type = 'PROBABILITY'; },
    s => { s.agents.luna.veto = 'MAYBE'; }, s => { s.trade_gate.decision = 'APPROVE'; }, s => { s.request.mode = 'TRADE'; },
    s => { s.options.term_structure = 1.2; }, s => { s.events = Array.from({ length: 11 }, () => ({ name: 'x', at: '2000-01-03T15:00:00Z', impact: 'LOW' })); },
    s => { s.foo = 'unexpected'; }, s => { s.market.extra = 1; }, s => { s.agents.nyx.extra = 1; },
    s => { s.market.expected_move.expiration = '2000-13-40'; }, s => { s.agents.astra.evidence = ['a', 'b', 'c', 'd', 'e', 'f']; },
  ];
  mutations.forEach((m, i) => {
    const s = snapshot(); m(s);
    assert.equal(code(validateSnapshot(s)), ErrorCode.REQUEST_INVALID, `mutation ${i}`);
  });
});

test('malformed timestamps are rejected', () => {
  for (const bad of ['not-a-date', '2000-02-31T00:00:00Z', '2000-01-03 15:00:00', '2000-01-03T15:00:00+05:00', '2000-01-03T15:00:00', '', 946911600000, null]) {
    const s = snapshot(); s.created_at = bad;
    assert.equal(code(validateSnapshot(s)), ErrorCode.REQUEST_INVALID, String(bad));
    const t = snapshot(); t.market.quote_timestamp = bad;
    assert.equal(code(validateSnapshot(t)), ErrorCode.REQUEST_INVALID, `quote_timestamp ${bad}`);
    const e = snapshot(); e.events[0].at = bad;
    assert.equal(code(validateSnapshot(e)), ErrorCode.REQUEST_INVALID, `event ${bad}`);
  }
});

test('TEST 6: oversized requests are rejected outright, never silently truncated', () => {
  const s = snapshot(); s.market.regime.name = 'x'.repeat(REQUEST_LIMITS.maxStringLength + 1);
  const r1 = validateSnapshot(s);
  assert.equal(r1.code, ErrorCode.REQUEST_TOO_LARGE);
  assert.match(r1.message, /Refusing to truncate|truncated/);
  assert.equal(s.market.regime.name.length, REQUEST_LIMITS.maxStringLength + 1, 'input untouched');

  const big = snapshot(); big.padding = Array.from({ length: 45 }, () => 'x'.repeat(590));
  assert.equal(validateSnapshot(big).code, ErrorCode.REQUEST_TOO_LARGE);

  const nodes = snapshot(); nodes.padding = Array.from({ length: REQUEST_LIMITS.maxNodes + 5 }, (_, i) => i);
  assert.equal(validateSnapshot(nodes).code, ErrorCode.REQUEST_TOO_LARGE);

  const deep = snapshot(); let cur = deep; for (let i = 0; i < 10; i++) { cur.n = {}; cur = cur.n; }
  assert.equal(validateSnapshot(deep).code, ErrorCode.REQUEST_TOO_LARGE);

  const tight = validateSnapshot(snapshot(), { ...REQUEST_LIMITS, maxBytes: 500 });
  assert.equal(tight.code, ErrorCode.REQUEST_TOO_LARGE);
  assert.match(tight.message, /Nothing was truncated/);
  const tokens = validateSnapshot(snapshot(), { ...REQUEST_LIMITS, maxEstimatedTokens: 50 });
  assert.equal(tokens.code, ErrorCode.REQUEST_TOO_LARGE);
});

test('TEST 6b: an oversized request never reaches the API', async () => {
  const fetchImpl = recordingFetch();
  const { adapter } = newAdapter({ fetchImpl });
  const s = snapshot(); s.padding = Array.from({ length: 45 }, () => 'x'.repeat(590));
  const r = await adapter.analyze(s);
  assert.equal(r.error.code, ErrorCode.REQUEST_TOO_LARGE);
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(r.audit.outcome, 'REJECTED_REQUEST');
});

test('TEST 10: unexpected sensitive FIELD NAMES are rejected wherever they appear', () => {
  const badKeys = ['account_number', 'accountId', 'orderId', 'order_id', 'broker_token', 'apiKey', 'api_key', 'password', 'positions', 'quantity',
    'strike', 'raw_broker_response', 'robinhood', 'credentials', 'authorization', 'limit_price', 'side', 'action', 'user_id', 'email', 'fills'];
  for (const k of badKeys) {
    const top = snapshot(); top[k] = 'x';
    assert.equal(code(validateSnapshot(top)), ErrorCode.UNEXPECTED_SENSITIVE_FIELD, `top-level ${k}`);
    const nested = snapshot(); nested.agents.sol[k] = 'x';
    assert.equal(code(validateSnapshot(nested)), ErrorCode.UNEXPECTED_SENSITIVE_FIELD, `nested ${k}`);
  }
  // legitimate names that merely contain similar letters are NOT flagged
  for (const k of ['inside_bar', 'outside_range', 'quote_session', 'open_interest_note']) {
    const s = snapshot(); s.market.regime[k] = 'x';
    assert.equal(code(validateSnapshot(s)), ErrorCode.REQUEST_INVALID, `${k} is unknown, not sensitive`);
  }
});

test('TEST 10b: sensitive VALUES (IDs, tokens, keys, emails, account-like numbers) are rejected', () => {
  const values = {
    uuid: '00000000-0000-4000-8000-000000000000',
    bearer: 'Bearer abcdef123456789',
    metaKey: 'LLM|0000000000|FAKE_FORMAT_EXAMPLE_ONLY',
    accountish: 'account 123456789 was used',
    email: 'someone@example.com',
    prefixedKey: 'sk-FAKE_PATTERN_ONLY_NOT_A_KEY',
    assignment: 'api_key=abc123def456',
    longToken: 'A'.repeat(48),
  };
  for (const [name, v] of Object.entries(values)) {
    for (const path of ['thesis', 'evidence']) {
      const s = snapshot();
      if (path === 'thesis') s.agents.astra.thesis = v; else s.agents.astra.evidence = [v];
      assert.equal(code(validateSnapshot(s)), ErrorCode.UNEXPECTED_SENSITIVE_FIELD, `${name} in ${path}`);
    }
  }
  const focus = snapshot(); focus.request.focus = 'Look at 00000000-0000-4000-8000-000000000000';
  assert.equal(code(validateSnapshot(focus)), ErrorCode.UNEXPECTED_SENSITIVE_FIELD);
});

test('executable trade instructions in a request are rejected', () => {
  const bad = [
    'Sell 10 contracts of the 770 calls', 'Place a limit order at 1.25', 'buy to open the puts', 'sell to close', 'You should sell the spread',
    'Submit an order now', 'Approve this trade', 'Open a short call spread', '"side": "buy"', 'Cancel the order', 'good till cancelled',
  ];
  for (const text of bad) {
    const s = snapshot(); s.request.focus = text;
    assert.equal(code(validateSnapshot(s)), ErrorCode.EXECUTABLE_INSTRUCTION_IN_REQUEST, text);
  }
  const good = ['Sellers were active near resistance', 'Open interest rose into the close', 'Close to resistance, not through it', 'Sell-side flows look balanced', 'The thesis may fail if volatility rises', 'Enter volatility events are on the calendar'];
  for (const text of good) {
    const s = snapshot(); s.request.focus = text;
    assert.equal(code(validateSnapshot(s)), 'OK', `benign text wrongly rejected: ${text}`);
  }
});

test('real (non-synthetic) data is refused', () => {
  for (const m of [s => { s.synthetic = false; }, s => { delete s.synthetic; }, s => { s.data_origin = 'TCC_LIVE'; }, s => { s.snapshot_id = 'LIVE-20260930-0001'; }, s => { delete s.data_origin; }]) {
    const s = snapshot(); m(s);
    assert.equal(code(validateSnapshot(s)), ErrorCode.REAL_DATA_REFUSED);
  }
});

test('hostile structures fail closed without hanging or throwing: cycles, shared references, NaN, control characters', () => {
  const cyc = snapshot(); cyc.market.regime.self = cyc.market;
  assert.equal(code(validateSnapshot(cyc)), ErrorCode.REQUEST_INVALID);
  const shared = snapshot(); const arr = [1, 2]; shared.market.support = arr; shared.market.resistance = arr;
  assert.equal(code(validateSnapshot(shared)), ErrorCode.REQUEST_INVALID);
  const nan = snapshot(); nan.market.price = NaN;
  assert.equal(code(validateSnapshot(nan)), ErrorCode.REQUEST_INVALID);
  const inf = snapshot(); inf.market.vix = Infinity;
  assert.equal(code(validateSnapshot(inf)), ErrorCode.REQUEST_INVALID);
  const ctl = snapshot(); ctl.agents.astra.thesis = 'bad\u0000char';
  assert.equal(code(validateSnapshot(ctl)), ErrorCode.REQUEST_INVALID);
  const fn = snapshot(); fn.market.regime.name = () => 'x';
  assert.equal(code(validateSnapshot(fn)), ErrorCode.REQUEST_INVALID);
});

test('optional staleness limit: off by default for fixed-timestamp fixtures, enforced when configured', async () => {
  const ok = await newAdapter({ fetchImpl: recordingFetch() }).adapter.analyze(snapshot());
  assert.equal(ok.ok, true);
  const fetchImpl = recordingFetch();
  const { adapter } = newAdapter({ fetchImpl, overrides: { maxSnapshotAgeSeconds: 60 } });
  const r = await adapter.analyze(snapshot());
  assert.equal(r.error.code, ErrorCode.STALE_SNAPSHOT);
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(r.audit.validation_result.stale_data_flag, true);
});

test('an unknown prompt_version for the requested mode is rejected', async () => {
  const s = snapshot(); s.request.prompt_version = 'muse-m2-adversarial-v9';
  const fetchImpl = recordingFetch();
  const r = await newAdapter({ fetchImpl }).adapter.analyze(s);
  assert.equal(r.error.code, ErrorCode.REQUEST_INVALID);
  assert.equal(fetchImpl.calls.length, 0);
});
