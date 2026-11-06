// Regression: v30 loadChainFor must follow Robinhood instrument pagination via the response's `next` link
// (cursor = nextCursor(d && d.next)), exactly like the v29 loaders. Exercised against the shipped function.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from '../lib/app.mjs';
import { readCurrent, regions } from '../lib/source.mjs';
const P = 761.64, EXP = '2026-10-08';

// Recording broker: instruments for each type served in ascending pages of `size`; `next` is a URL carrying the cursor.
function broker({ size = 100, from = 500, to = 1000, nextFor = null, failAt = null } = {}) {
  const req = [], strikes = []; for (let k = from; k <= to; k++) strikes.push(k);
  const rh = async (tool, inp) => {
    if (tool === 'get_option_instruments') {
      req.push({ type: inp.type, cursor: inp.cursor ?? null });
      if (failAt && failAt(req.length, inp)) throw Object.assign(new Error('500'), { code: 500 });
      if (inp.cursor !== undefined && !/^\d+$/.test(String(inp.cursor))) throw Object.assign(new Error('400 invalid cursor'), { code: 400 });
      const start = inp.cursor ? Number(inp.cursor) : 0, page = strikes.slice(start, start + size), more = start + size < strikes.length;
      const next = nextFor ? nextFor(start + size, more) : more ? `https://api.robinhood.com/options/instruments/?cursor=${start + size}&type=${inp.type}` : null;
      return { instruments: page.map(k => ({ id: `${inp.type}-${k}`, strike_price: String(k), type: inp.type })), next };
    }
    if (tool === 'get_option_quotes') return { results: inp.instrument_ids.map(id => ({ quote: { instrument_id: id, bid_price: '1', ask_price: '1.02', mark_price: '1.01', delta: '0.2', implied_volatility: '0.2' } })) };
    throw new Error('unexpected tool ' + tool);
  };
  return { rh, req };
}
const load = b => loadApp(['SPY_CHAIN', 'n', 'nextCursor', 'loadChainFor'], { S: { m: { price: P } }, rh: b.rh, diag: () => {}, URL }).X;
const byType = (req, t) => req.filter(r => r.type === t).map(r => r.cursor);

test('the defective expression is gone; the v29 pattern is used', () => {
  const t = regions(readCurrent()).get('s1:loadChainFor#0').text;
  assert.ok(!/nextCursor\(d\)/.test(t)); assert.match(t, /cursor=nextCursor\(d&&d\.next\);/);
});

test('page 1 with `next` advances to page 2, and the returned cursor is the one supplied to the next request', async () => {
  const b = broker(); const ch = await load(b).loadChainFor(EXP);
  // strikes 500..1000, 100 per page; window up to 786.64 -> pages at cursors null, 100, 200 (max 799 >= 786.64 stops)
  assert.deepEqual(byType(b.req, 'call'), [null, '100', '200']);
  assert.deepEqual(byType(b.req, 'put'), [null, '100', '200']);
  assert.equal(ch.rows.length, 50); assert.equal(ch.rows[0].k, 737); assert.equal(ch.rows.at(-1).k, 786);
});

test('pagination terminates when `next` disappears (no request after the last page)', async () => {
  const b = broker({ to: 780 });   // the list ends below the window top: only `next` can stop the loop
  const ch = await load(b).loadChainFor(EXP);
  assert.deepEqual(byType(b.req, 'call'), [null, '100', '200']);   // pages 500-599, 600-699, 700-780 (next = null)
  assert.equal(b.req.length, 6);
  assert.equal(ch.rows.at(-1).k, 780);
});

test('the first page is never fetched twice; no cursor is requested twice', async () => {
  for (const size of [100, 37, 250]) {
    const b = broker({ size }); await load(b).loadChainFor(EXP);
    for (const t of ['call', 'put']) { const c = byType(b.req, t); assert.equal(c.filter(x => x === null).length, 1, `${t} size ${size}`); assert.equal(new Set(c).size, c.length, `${t} size ${size}`); }
  }
});

test('both option types paginate independently and completely', async () => {
  const b = broker({ size: 60 }); const ch = await load(b).loadChainFor(EXP);
  assert.deepEqual(byType(b.req, 'call'), [null, '60', '120', '180', '240']);   // 500-799 reaches the window top
  assert.deepEqual(byType(b.req, 'put'), byType(b.req, 'call'));
  assert.ok(ch.rows.every(r => r.call && r.put), 'every strike in the window has both a call and a put');
});

test('malformed pagination fails closed (no chain, bounded calls)', async () => {
  // a malformed `next` (not a URL, not a cursor) is rejected by the broker -> the loader throws -> no chain
  const bad = broker({ nextFor: () => 'not-a-url-%%' });
  await assert.rejects(() => load(bad).loadChainFor(EXP)); assert.ok(bad.req.length <= 4);
  // a `next` that keeps pointing at the same page cannot loop forever: the 8-page cap bounds it, and the window is never reached
  const stuck = broker({ nextFor: () => 'https://api.robinhood.com/options/instruments/?cursor=0' });
  const X = load(stuck); let ch = null, err = null; try { ch = await X.loadChainFor(EXP); } catch (e) { err = e; }
  assert.ok(stuck.req.length <= 16); assert.ok(err || (ch && ch.rows.length === 0) || ch === null, 'no usable chain from a stuck cursor');
});

test('an error mid-pagination fails closed (throws; loadEligibleChain then yields no candidate)', async () => {
  const b = broker({ failAt: (n, inp) => inp.cursor === '100' });
  await assert.rejects(() => load(b).loadChainFor(EXP));
  const E2 = broker({ failAt: (n, inp) => inp.cursor === '100' });
  const { X } = loadApp(['SPY_CHAIN', 'n', 'nextCursor', 'addDays', 'dow', 'loadChainFor', 'eligibleExps', 'loadEligibleChain'],
    { S: { m: { price: P } }, rh: E2.rh, todayET: () => '2026-10-01', diag: () => {}, URL });
  assert.equal(await X.loadEligibleChain(), null);
});

test('an empty first chain page (no instruments, no `next`) yields no candidates and does not hang', async () => {
  const b = broker({ from: 500, to: 499 }); // no instruments on the first (only) page for either type
  // loadChainFor fails closed with No SPY contracts found (a plain-object throw, hence the validator form).
  await assert.rejects(() => load(b).loadChainFor(EXP), (err) => {
    assert.match(String(err && err.message || err), /No SPY contracts found/);
    return true;
  });
  // Only the first page is requested for each type: the loop terminates instead of hanging or retrying.
  assert.deepEqual(byType(b.req, 'call'), [null]);
  assert.deepEqual(byType(b.req, 'put'), [null]);
  // The evaluation path must not invent a candidate from the empty response.
  const E2 = broker({ from: 500, to: 499 });
  const { X } = loadApp(['SPY_CHAIN', 'n', 'nextCursor', 'addDays', 'dow', 'loadChainFor', 'eligibleExps', 'loadEligibleChain'],
    { S: { m: { price: P } }, rh: E2.rh, todayET: () => '2026-10-01', diag: () => {}, URL });
  assert.equal(await X.loadEligibleChain(), null);
  assert.ok(E2.req.length > 0); // the evaluation path actually attempted a chain before yielding no candidate
  assert.ok(E2.req.every((r) => r.cursor === null)); // every attempt was a first (only) page
});

test('a page-2 failure leaves no partial candidate set that can be represented as complete', async () => {
  const b = broker({ failAt: (n, inp) => inp.cursor === '100' }); // page 1 succeeds with `next`; page 2 errors
  await assert.rejects(() => load(b).loadChainFor(EXP), /500/);
  // The fetch stops at the failed page: page 1 plus the failed page 2, and nothing invented after it.
  assert.deepEqual(byType(b.req, 'call'), [null, '100']);
  assert.deepEqual(byType(b.req, 'put'), [null, '100']);
  // The evaluation path must not return the page-1 partial set as a complete chain.
  const E2 = broker({ failAt: (n, inp) => inp.cursor === '100' });
  const { X } = loadApp(['SPY_CHAIN', 'n', 'nextCursor', 'addDays', 'dow', 'loadChainFor', 'eligibleExps', 'loadEligibleChain'],
    { S: { m: { price: P } }, rh: E2.rh, todayET: () => '2026-10-01', diag: () => {}, URL });
  assert.equal(await X.loadEligibleChain(), null);
  assert.ok(E2.req.length > 0); // the evaluation path actually attempted a chain before yielding no candidate
});
