// Loads the Engine IIFE exactly as shipped in index.html (byte-for-byte source) into an isolated VM context.
import vm from 'node:vm';
import { readCurrent } from './source.mjs';
export function engineSource(html = readCurrent()) {
  const a = html.indexOf('const Engine = (() => {'); if (a < 0) throw new Error('Engine block not found');
  const b = html.indexOf('\n})();', a); if (b < 0) throw new Error('Engine end not found');
  return html.slice(a, b + 6);
}
export function loadEngine(html) {
  const ctx = vm.createContext({ Intl, Math, Date, JSON, Number, String, Object, Array, isFinite, console });
  vm.runInContext(engineSource(html) + '\n;globalThis.__E = Engine;', ctx);
  return ctx.__E;
}
