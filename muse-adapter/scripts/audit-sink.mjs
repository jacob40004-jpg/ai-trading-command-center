// M3B: append-only local audit sink for real-derived TCC requests. Lives in scripts/ (operator tooling) so the adapter
// itself stays filesystem-free. Records are metadata and hashes only; the adapter builds them, the sink re-checks shape.
//
// Location : $MUSE_AUDIT_DIR, default ~/.muse-audit  (refused if it resolves inside this repository)
// Files    : muse-audit-YYYY-MM.jsonl  (one file per UTC month = rotation; nothing is ever rewritten or deleted by code)
// Perms    : directory 0700, files 0600 where the OS supports POSIX modes
// Writes   : open(O_APPEND) + write + fsync per record. A PRE_SEND write failure blocks the request (adapter).
// Retention: not automated. Archive or delete old monthly files by hand; they contain no content, keys or identifiers.
import { openSync, writeSync, fsyncSync, closeSync, mkdirSync, chmodSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve, dirname, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { TCC_AUDIT_FIELDS } from '../src/index.js';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_AUDIT_DIR = join(homedir(), '.muse-audit');
export const APPROVAL_FIELDS = Object.freeze(['approval_id', 'expires_at', 'issued_at', 'payload_sha256', 'snapshot_sha256']);
const MAX_LINE_BYTES = 16000;
const FILE_RE = /^muse-audit-\d{4}-\d{2}\.jsonl$/;
// Anything that would indicate raw content slipped into a record. The adapter never puts it there; this is a backstop.
const CONTENT_MARKERS = /SNAPSHOT_DATA|"messages"|"content"\s*:|META_MODEL_API_KEY|Bearer\s|LLM\|/;

function assertRecordShape(type, rec) {
  if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) throw new Error('audit record must be an object');
  const expected = type === 'APPROVAL' ? APPROVAL_FIELDS : [...TCC_AUDIT_FIELDS].sort();
  const got = Object.keys(rec).sort();
  if (got.join(',') !== [...expected].sort().join(',')) throw new Error(`audit ${type} record has unexpected or missing fields`);
  if (type !== 'APPROVAL' && rec.audit_phase !== type) throw new Error('audit phase does not match the record type');
  const text = JSON.stringify(rec);
  if (CONTENT_MARKERS.test(text)) throw new Error('audit record appears to contain raw content or a credential; refused');
}

export function createFileAuditSink({ dir = DEFAULT_AUDIT_DIR, repoRoot = REPO_ROOT, now = () => Date.now() } = {}) {
  const abs = resolve(dir);
  mkdirSync(abs, { recursive: true, mode: 0o700 });
  const real = realpathSync(abs), realRepo = realpathSync(repoRoot);
  if (real === realRepo || real.startsWith(realRepo + sep)) throw new Error('The audit directory must be outside the repository.');
  try { chmodSync(real, 0o700); } catch { /* best effort on filesystems without POSIX modes */ }
  const fileFor = ms => join(real, `muse-audit-${new Date(ms).toISOString().slice(0, 7)}.jsonl`);

  function append(type, record) {
    assertRecordShape(type, record);
    const line = `${JSON.stringify({ record_type: type, written_at: new Date(now()).toISOString(), record })}\n`;
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) throw new Error('audit record too large');
    const file = fileFor(now());
    const fd = openSync(file, 'a', 0o600);
    try { writeSync(fd, line); fsyncSync(fd); } finally { closeSync(fd); }
    try { chmodSync(file, 0o600); } catch { /* best effort */ }
  }
  function entries() {
    const out = [];
    for (const name of readdirSync(real).filter(n => FILE_RE.test(n)).sort()) {
      for (const line of readFileSync(join(real, name), 'utf8').split('\n')) {
        if (!line) continue;
        try { out.push(JSON.parse(line)); } catch { throw new Error('An audit file is corrupt; refusing to continue.'); }
      }
    }
    return out;
  }
  return Object.freeze({
    dir: real,
    appendPreSend: async r => append('PRE_SEND', r),
    appendFinal: async r => append('FINAL', r),
    appendApproval: async a => append('APPROVAL', a),
    isApprovalUsed: async id => entries().some(e => e.record_type === 'PRE_SEND' && e.record?.approval_id === id),
    countPreSendOnDay: async day => entries().filter(e => e.record_type === 'PRE_SEND' && typeof e.record?.request_timestamp === 'string' && e.record.request_timestamp.startsWith(day)).length,
    findApproval: async id => entries().filter(e => e.record_type === 'APPROVAL' && e.record?.approval_id === id).map(e => e.record).pop() ?? null,
    files: () => readdirSync(real).filter(n => FILE_RE.test(n)).sort(),
  });
}
