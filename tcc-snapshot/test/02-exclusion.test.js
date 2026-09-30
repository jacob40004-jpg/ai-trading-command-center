// Prohibited information cannot escape. Two independent proofs:
//  (1) no sentinel value from any forbidden field appears anywhere in the output;
//  (2) rewriting EVERY forbidden field leaves the output hash unchanged, which proves those fields are never read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateSnapshot } from '../src/index.js';
import { SENT, makeRecord, mutated, allStrings } from './helpers/record.js';

const gen = rec => { const r = generateSnapshot(rec); assert.equal(r.ok, true, JSON.stringify(r.errors)); return r; };
const base = gen(makeRecord());

test('no sentinel from any forbidden field appears in the canonical output', () => {
  const out = base.canonical;
  for (const [name, v] of Object.entries(SENT)) {
    if (name === 'recordId') continue;                      // covered separately: only its one-way hash may appear
    const needle = String(v);
    assert.ok(!out.includes(needle), `sentinel ${name} leaked`);
  }
  for (const n of ['987654', '54321', '13579', '2468', '99887766', 'SENTINEL', 'DR-2099', 'feedface']) assert.ok(!out.includes(n), `fragment ${n} leaked`);
});

test('no outbound key names any forbidden concept', () => {
  const keys = allStrings(JSON.parse(base.canonical)).filter(s => /^[a-z][a-z0-9_]*$/.test(s));
  for (const bad of ['equity', 'balance', 'account', 'buying', 'cash', 'openMaxLoss', 'open_max_loss', 'maxloss', 'max_loss', 'maxprofit', 'max_profit', 'qty', 'quantity', 'contracts', 'proposedsize', 'strike', 'greeks', 'legs', 'paper', 'revenge', 'meta', 'hash', 'weights', 'multipliers', 'token', 'secret', 'password', 'order', 'position', 'positions']) {
    assert.ok(!keys.some(k => k.toLowerCase().replace(/_/g, '').includes(bad.replace(/_/g, ''))), `a key containing "${bad}" is present`);
  }
});

test('rewriting every forbidden source field does not change the output hash (they are never read)', () => {
  const tampered = mutated((rec, d) => {
    d.luna.equity = 1; d.luna.openPositions = 99; d.luna.openMaxLoss = 2; d.luna.openPL = 3; d.luna.positionRisk.maxLoss = 4; d.luna.proposedSize = 5; d.luna.vetoBasis = 'other'; d.luna.revenge = 'x';
    d.luna.vetoReasons = ['Risk utilization: completely different detail 123456789'];
    d.market.revengeFlag = 'y'; d.market.agentWeights = { scout: 9 }; d.market.learnedMultipliers = { scout: 9 }; d.market.sessionDate = '1999-12-31'; d.market.extendedHours = true;
    d.meta = { candidateRule: 'zzz', note: 'zzz', slot: 'zzz', extra: { deep: 'zzz' } }; d.source = 'paper:other'; d.mode = 'PAPER'; rec.mode = 'PAPER'; rec.source = 'x';
    rec.hash = '0000000000000000'; rec.hash_version = 'v9'; rec.t = 1; rec.status = 'RESOLVED'; rec.corrections = [{ field_path: 'a.b', original_value: 'secret' }]; rec.outcome = { final: { status: 'WIN', pl: 12345.67 } };
    d.tradeGate.note = 'other'; d.tradeGate.reasons = ['totally different']; for (const g of Object.values(d.tradeGate.checks)) g.forEach(c => { c.d = 'rewritten 777777777'; });
    d.proposedTrade.qty = 1; d.proposedTrade.maxLoss = 2; d.proposedTrade.maxProfit = 3; d.proposedTrade.shortStrike = 1; d.proposedTrade.longStrike = 2; d.proposedTrade.naturalCredit = 9; d.proposedTrade.paperTradeId = 'none';
    d.proposedTrade.greeks = []; d.proposedTrade.legs = []; d.proposedTrade.entryTimestamp = '2000-01-01T00:00:00.000Z'; d.proposedTrade.sides[0].shortStrike = 1; d.proposedTrade.sides[0].longStrike = 2;
    d.astra.score = 99; d.astra.evidence.forEach(e => { e.key = 'other'; }); d.astra.score_meta.method = 'other'; d.astra.score_meta.field = 'other'; d.timing.anchor.price = 1; d.timing.snapshot_age_threshold_s = 1;
  });
  const t = gen(tampered);
  assert.equal(t.sha256, base.sha256);
  assert.equal(t.canonical, base.canonical);
});

test('unknown fields anywhere in the record are never read: adding them changes nothing', () => {
  const extra = mutated((rec, d) => {
    rec.apiKey = SENT.token; rec.accountNumber = SENT.account; d.brokerage = { accountId: SENT.account, token: SENT.bearer };
    for (const k of ['market', 'astra', 'lyra', 'atlas', 'nyx', 'sol', 'luna', 'tradeGate', 'proposedTrade', 'timing']) d[k].injected = { Authorization: SENT.bearer, nested: { deeper: { password: 'hunter2', acct: SENT.account } } };
    d.luna.balance = SENT.equity; d.luna.buyingPower = 55555.55; d.luna.cash = 44444.44; d.luna.netLiquidation = 33333.33; d.luna.portfolioValue = 22222.22; d.luna.pnl = -11111.11; d.luna.acct_no = SENT.account;
    d.astra.evidence[0].secret = SENT.token; d.nyx.evidence[0].raw = { robinhood: { account_number: SENT.account } };
  });
  const t = gen(extra);
  assert.equal(t.sha256, base.sha256);
  for (const n of ['55555', '44444', '33333', '22222', '11111', 'hunter2', 'SENTINEL', '99887766']) assert.ok(!t.canonical.includes(n));
});

test('equity cannot be reconstructed: the proposal carries no size, dollar loss, or contract count to combine with risk_pct', () => {
  const p = base.snapshot.proposal;
  assert.equal(typeof p.risk_pct, 'number');
  for (const k of Object.keys(p)) assert.ok(!/qty|quantity|contract|loss_dollars|max_loss|maxloss|profit|equity|strike|size/i.test(k), k);
  const wingKeys = p.wings.flatMap(w => Object.keys(w));
  for (const k of wingKeys) assert.ok(!/strike|qty|size/i.test(k), k);
});

test('the revenge-trading check and LUNA evidence lines (which embed open-position strikes) cannot pass through', () => {
  const r = gen(mutated((rec, d) => {
    d.luna.evidence = [{ t: '10-01 771/772 call: elevated (short delta 0.40)', s: -1, w: 1, cat: 'ANALYSIS' }];
    d.sol.keyEvidenceAgainst.push({ agent: 'watcher', t: '10-01 771/772 call: elevated (short delta 0.40)', w: 1 });
    d.luna.vetoReasons = ['Revenge-trading check: lost today', 'Risk: 10-01 771/772 call'];
  }));
  assert.ok(!r.canonical.includes('771/772'));
  assert.ok(!/revenge/i.test(r.canonical));
  assert.equal(r.snapshot.agents.sol.key_evidence_against.length, 1, 'the position-strike evidence line was dropped, not passed');
  assert.ok(r.snapshot.sanitization.text_withheld >= 1);
  assert.deepEqual(r.snapshot.agents.luna.veto_reasons, ['Risk'], 'unlisted veto reasons are dropped; listed ones keep the title only');
});
