// Deterministic inputs. Evaluation time 2026-10-01 10:00 ET (14:00Z) unless a test says otherwise.
// Every book used by tests is produced by the shipped canonicalBookRisk (never a hand-made book object).
import { loadEngine } from './engine.mjs';
const E0 = loadEngine();
export const NOW = Date.parse('2026-10-01T14:00:00Z');
// one SPY put credit spread whose max loss is exactly `cents` (width ceil((cents+1)/10000) points, credit = width - cents)
export const spreadWithMaxLoss = cents => { const w = Math.ceil((cents + 1) / 10000); return { sym: 'SPY', kind: 'put', exp: '2026-10-20', short: 700, long: 700 - w, qty: 1, credit: (w * 10000 - cents) / 100 }; };
export function state({ equity = 1000.00, fetchedAt = NOW - 10_000, acctCycle = 'C1', posCycle = 'C1', book = 0, loose = [], spreads, context = 'LIVE', E = E0 } = {}) {
  if (book === null) return { context };                                   // book never computed
  const sp = spreads ?? (book > 0 ? [spreadWithMaxLoss(book)] : []);
  return { context, book: E.canonicalBookRisk({ spreads: sp, loose, equity, asOf: fetchedAt, accountCycle: acctCycle, positionsCycle: posCycle, context }) };
}
export const ctx = (o = {}) => ({ now: o.now ?? NOW, acctState: state(o) });
// $1-wide call credit spread, 5 calendar days out, natural credit $0.25, qty 1  => proposed max loss $75.00
export const vertical = (o = {}) => ({ structure: 'VERTICAL', kind: 'call', exp: '2026-10-06', short: 770, long: 771, qty: 1, naturalCredit: 0.25, ...o });
export const book = cents => cents;                                         // existing max loss in cents
export const hard = (E, pr, o) => E.evaluateHardRules(E.hardInputFrom(pr, ctx(o)));
export const res = (h, id) => h.results.find(r => r.rule_id === id);
