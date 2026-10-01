// Loads selected top-level app functions exactly as shipped (their region text from index.html) into a VM sandbox,
// together with the shipped Engine. Only the surrounding app state is stubbed.
import vm from 'node:vm';
import { readCurrent, regions } from './source.mjs';
import { engineSource } from './engine.mjs';
export function loadApp(names, globals = {}) {
  const html = readCurrent(), R = regions(html);
  const body = names.map(n => { const r = R.get(`s1:${n}#0`); if (!r) throw new Error(`region ${n} not found`); return r.text; }).join('\n');
  const ctx = vm.createContext(Object.assign({ Intl, Math, Date, JSON, Number, String, Object, Array, Set, Map, Promise, isFinite, console }, globals));
  vm.runInContext(`${engineSource(html)}\nconst En = Engine, isNum = En.isNum;\nconst r2=x=>isNum(x)?+(+x).toFixed(2):null, r4=x=>isNum(x)?+(+x).toFixed(4):null;\n${body}\n` +
    `globalThis.__X = { En, ${names.filter(n => !/^[A-Z_]+$/.test(n)).join(', ')} };`, ctx);
  return { X: ctx.__X, ctx };
}
