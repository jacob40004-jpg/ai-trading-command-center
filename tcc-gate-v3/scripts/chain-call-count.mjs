// Measures Robinhood calls made by the shipped chain loaders (v30 final file vs the v29 baseline) for one scheduled
// Decision Record capture, using a counting stub broker. No network. Usage: node scripts/chain-call-count.mjs [--json]
import vm from 'node:vm';
import { readCurrent, readBaseline, regions } from '../lib/source.mjs';
import { engineSource } from '../lib/engine.mjs';

const P = 761.64;
function broker({ pageSize = Infinity, emptyExps = [], fail = null, halfStrikes = false } = {}) {
  const calls = { get_option_instruments: 0, get_option_quotes: 0, other: 0 }, quoteBatch = [];
  const strikes = []; for (let k = 500; k <= 1000; k += halfStrikes ? 0.5 : 1) strikes.push(k);
  const rh = async (tool, inp) => {
    if (fail && fail(tool, calls)) { calls[tool] = (calls[tool] ?? 0) + 1; throw Object.assign(new Error('429 Too Many Requests'), { code: 429 }); }
    if (tool === 'get_option_instruments') { calls[tool]++;
      if (emptyExps.includes(inp.expiration_dates)) return { instruments: [] };
      const start = inp.cursor ? Number(inp.cursor) : 0, page = strikes.slice(start, start + pageSize);
      const next = start + pageSize < strikes.length ? `https://x/?cursor=${start + pageSize}` : null;
      return { instruments: page.map(k => ({ id: `${inp.expiration_dates}-${inp.type}-${k}`, strike_price: String(k), type: inp.type })), next };
    }
    if (tool === 'get_option_quotes') { calls[tool]++; quoteBatch.push(inp.instrument_ids.length);
      return { results: inp.instrument_ids.map(id => ({ quote: { instrument_id: id, bid_price: '1.00', ask_price: '1.02', mark_price: '1.01', delta: '0.2', implied_volatility: '0.18' } })) };
    }
    calls.other++; return {};
  };
  return { rh, calls, quoteBatch };
}
function load(html, names, g) {
  const R = regions(html);
  const body = names.map(n => R.get(`s1:${n}#0`).text).join('\n');
  const ctx = vm.createContext({ Intl, Math, Date, JSON, Number, String, Object, Array, Set, Map, Promise, URL, isFinite, console, ...g });
  vm.runInContext(`${engineSource(html)}\nconst En=Engine, isNum=En.isNum;\n${body}\nglobalThis.__X={${names.filter(n => !/^[A-Z_]+$/.test(n)).join(',')}};`, ctx);
  return ctx.__X;
}
const common = ['SPY_CHAIN', 'n', 'nextCursor', 'addDays', 'dow'];
const todayET = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
async function v30(scn, { second = null } = {}) {
  const b = broker(scn); const S = { m: { price: P }, chainId: null };
  const X = load(readCurrent(), [...common, 'loadChainFor', 'eligibleExps', 'loadEligibleChain'], { S, rh: b.rh, todayET, diag: () => {} });
  let ch = await X.loadEligibleChain();
  if (second) { const c0 = { ...b.calls };
    if (second.age) Object.values(S.cchain).forEach(c => c.t -= second.age);
    if (second.move) S.m.price += second.move;
    ch = await X.loadEligibleChain();
    return { first: c0, second: { inst: b.calls.get_option_instruments - c0.get_option_instruments, quotes: b.calls.get_option_quotes - c0.get_option_quotes }, rows: ch && ch.rows.length }; }
  return { calls: { ...b.calls }, batches: b.quoteBatch, exp: ch && ch.exp, rows: ch ? ch.rows.length : null, result: ch ? 'chain' : 'NULL (no candidate)' };
}
async function v29(scn) {
  const b = broker(scn); const S = { m: { price: P }, chainId: null };
  const X = load(readBaseline(), [...common, 'paperExp', 'loadPaperChain'], { S, rh: b.rh, todayET, diag: () => {}, sessionInfo: () => ({ open: true, min: 600 }), tradingDays: () => [todayET()], isTradingDay: () => true });
  let ch = null, err = null; try { ch = await X.loadPaperChain(); } catch (e) { err = String(e.message || e); }
  return { calls: { ...b.calls }, batches: b.quoteBatch, exp: ch && ch.exp, rows: ch ? ch.rows.length : null, err };
}
const out = {};
out['v30 single-page instruments'] = await v30({});
out['v30 paginated (100/page from $500)'] = await v30({ pageSize: 100 });
out['v30 paginated (20/page: cap reached)'] = await v30({ pageSize: 20 });
out['v30 half-dollar strikes'] = await v30({ halfStrikes: true });
out['v30 first eligible exp empty (holiday)'] = await v30({ emptyExps: [(() => { const t = todayET(); for (let i = 1; i < 20; i++) { const x = new Date(t + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + i); const d = x.toISOString().slice(0, 10), w = x.getUTCDay(); if (w && w < 6 && i >= 5) return d; } })()] });
out['v30 repeat within 55 s (cache hit)'] = await v30({}, { second: {} });
out['v30 next slot (>55 s), price moved < $4'] = await v30({}, { second: { age: 30 * 60_000, move: 2 } });
out['v30 next slot (>55 s), price moved > $4'] = await v30({}, { second: { age: 30 * 60_000, move: 5 } });
out['v30 rate-limited (every call 429)'] = await v30({ fail: () => true });
out['v30 quotes 429 only'] = await v30({ fail: t => t === 'get_option_quotes' });
out['v29 single-page instruments'] = await v29({});
out['v29 paginated (100/page from $500)'] = await v29({ pageSize: 100 });
console.log(process.argv.includes('--json') ? JSON.stringify(out) : out);
