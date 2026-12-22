// Negative elapsed on the live ticker (2026-07-20).
//
// Reported on sivants-api #215: the card corner read "running -41s" while the
// same card's body read "running 18m 17s".
//
// Two different code paths render that text. The card renderer in pipeline.js
// clamps with Math.max(0, …) — which is why I looked there earlier, saw the
// clamp, and wrongly concluded the reading must be a misread. The per-second
// ticker in dashboard.html then OVERWRITES that text, and it did not clamp:
//
//     const secs = Math.round((now - started) / 1000);   // -41
//     const m = Math.floor(secs / 60);                   // -1
//     const s = secs % 60;                               // -41
//     txt = m > 0 ? `${m}m ${s}s` : `${s}s`;             // "-41s"
//
// so a start timestamp in the future prints the raw negative seconds. A future
// start is not hypothetical: clock skew, or a row whose started_at is rewritten
// on re-dispatch (that prompt ended up "superseded").
//
// The parse was also bare `new Date(attr)`. The server emits both ISO-with-Z and
// SQLite-naive "YYYY-MM-DD HH:MM:SS" — UTC but unmarked — and a bare parse reads
// the naive shape as LOCAL, putting the start hours in the future on any
// non-UTC machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const dash = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'dashboard.html'),
  'utf8',
);

// The exact formatter the ticker uses, so the reproduction is not a paraphrase.
function formatElapsed(secs) {
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  if (m < 60) return m > 0 ? `${m}m ${s}s` : `${s}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

test('the formatter really does print raw negative seconds (the bug premise)', () => {
  assert.equal(formatElapsed(-41), '-41s',
    'this is why the card read "running -41s"');
  assert.equal('running ' + formatElapsed(-41), 'running -41s');
});

test('clamping at zero removes the negative reading', () => {
  assert.equal(formatElapsed(Math.max(0, -41)), '0s');
  assert.equal(formatElapsed(Math.max(0, 1097)), '18m 17s', 'positive values are unaffected');
});

test('the ticker clamps elapsed at zero', () => {
  const start = dash.indexOf("const startedAttr = el.getAttribute('data-started')");
  assert.notEqual(start, -1, 'ticker not found');
  const body = dash.slice(start, start + 1400);
  assert.ok(/const secs = Math\.max\(0, Math\.round\(\(now - started\) \/ 1000\)\)/.test(body),
    'elapsed must be clamped before formatting');
  assert.ok(!/const secs = Math\.round\(\(now - started\) \/ 1000\);/.test(body),
    'the unclamped computation must be gone');
});

test('both data-started readers parse zone-aware, not with a bare Date', () => {
  // A naive "YYYY-MM-DD HH:MM:SS" is UTC; new Date() would read it as local.
  const readers = dash.split('data-started-at\')').length - 1;
  assert.ok(readers >= 2, 'expected the ticker and the stuck-badge readers');
  assert.ok(!/const started = new Date\(startedAttr\)\.getTime\(\);/.test(dash),
    'no reader may bare-parse the started attribute');
  const guarded = dash.match(/_rpParseDateValue\(startedAttr\)\?\.getTime\(\) \?\? NaN/g) || [];
  assert.equal(guarded.length, 2, 'both readers must use the zone-aware parse');
});
