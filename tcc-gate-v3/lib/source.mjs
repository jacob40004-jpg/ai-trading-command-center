// Reads the shipped index.html and the pinned BUILD v29 baseline, and splits the script code into top-level regions.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BASELINE_COMMIT = '9fe10aa0d92ed897ca99ad6a8ae0b90c6f3d3ee0';
export const BASELINE_SHA256 = 'cd89f8eff93e89d8cb8b1068055d5049f384f5de14570090f399842f4f35dcd4';
export const BASELINE_BYTES = 419398;
export const sha256 = s => createHash('sha256').update(s).digest('hex');

export const readCurrent = () => readFileSync(join(REPO, 'index.html'), 'utf8');
export function readBaseline() {
  const buf = execFileSync('git', ['-C', REPO, 'show', `${BASELINE_COMMIT}:index.html`], { maxBuffer: 8 << 20 });
  if (sha256(buf) !== BASELINE_SHA256 || buf.length !== BASELINE_BYTES) throw new Error('baseline in git does not match the pinned BUILD v29 hash');
  return buf.toString('utf8');
}

// Everything outside <script>...</script> (HTML, CSS, markup) must stay byte-identical.
export function outsideScripts(html) { return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '<script/>'); }

// Top-level regions of the script code. A region starts at a column-0 declaration (or the Engine export / IIFE end)
// and runs to the next one. Keys are name#occurrence. Trailing blank lines and column-0 // comments are not hashed,
// so inserting a NEW declaration between two regions never changes either neighbour's hash.
const BOUNDARY = /^(?:(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)|(?:const|let|var|class)\s+([A-Za-z_$][\w$]*)|(return)\s*\{|(\}\)\(\));)/;
export function regions(html) {
  const out = new Map(); const seen = {};
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  scripts.forEach((code, si) => {
    const lines = code.split('\n'); let cur = null;
    const close = () => { if (!cur) return; let t = cur.lines; while (t.length && (/^\s*$/.test(t[t.length - 1]) || /^\/\//.test(t[t.length - 1]))) t = t.slice(0, -1);
      out.set(cur.key, { text: t.join('\n'), sha: sha256(t.join('\n')) }); };
    for (const line of lines) {
      const m = BOUNDARY.exec(line);
      if (m) { close(); const name = `s${si}:${m[1] || m[2] || (m[3] ? 'ENGINE_EXPORTS' : 'IIFE_END')}`; seen[name] = (seen[name] ?? -1) + 1; cur = { key: `${name}#${seen[name]}`, lines: [line] }; }
      else if (cur) cur.lines.push(line);
    }
    close();
  });
  return out;
}
