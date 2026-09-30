// OPT-IN live smoke test. SKIPPED by default. It runs only when BOTH are set in the environment:
//   MUSE_LIVE_SMOKE=1  and  META_MODEL_API_KEY=<your own key, never committed>
// It sends ONLY the synthetic fixture (year-2000 fake values). No TCC data, no account data, no real positions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMuseAdapter } from '../src/index.js';
import { snapshot } from './helpers/fixtures.js';

const enabled = process.env.MUSE_LIVE_SMOKE === '1' && !!process.env.META_MODEL_API_KEY;

test('LIVE (synthetic fixture only): one real call to the Meta Model API using muse-spark-1.3', { skip: enabled ? false : 'set MUSE_LIVE_SMOKE=1 and META_MODEL_API_KEY to run; skipped by default' }, async () => {
  const adapter = createMuseAdapter({ env: { META_MODEL_API_KEY: process.env.META_MODEL_API_KEY, MUSE_MODEL_ID: 'muse-spark-1.3' } });
  const r = await adapter.analyze(snapshot());
  console.log(JSON.stringify({ ok: r.ok, code: r.ok ? null : r.error.code, audit: r.audit }, null, 2));
  assert.equal(typeof r.ok, 'boolean');
  assert.equal(r.audit.tier, 'STANDARD');
  assert.ok(!JSON.stringify(r).includes(process.env.META_MODEL_API_KEY));
});
