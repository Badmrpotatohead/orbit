import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { needsVerificationLook, verificationDisclaimer } from '../src/displayed-outcome.js';

// Every fixture below is a real report summary taken from queue.db on 2026-08-15.
const REAL = {
  q6391: 'Live production acknowledgement and follow-up hold verification were not run because explicit operator authorization was not provided.',
  wg43: 'Live provisioning, sync, and round-trip verification were not run because no verified prepaid/free-tier credentials or capacity were available.',
  hfi1436: 'Web build passes; physical iPhone validation could not be performed in this Windows worktree.',
  q6244: 'Push latency was attributed to the pre-push gate. Production after-run measurements require deployment and were not performed.',
  clean: 'Added immediate pending feedback, disabled duplicate clicks, guaranteed cleanup via finally, and per-lane progress rendering.',
};

test('#6406 flags a run that says the verification was not run', () => {
  const d = verificationDisclaimer({ report_summary: REAL.q6391 });
  assert.ok(d);
  assert.match(d.quote, /follow-up hold verification were not run/);
});

test('#6406 flags "could not be performed"', () => {
  assert.ok(verificationDisclaimer({ report_summary: REAL.hfi1436 }));
});

test('#6406 quotes only the sentence containing the admission', () => {
  const d = verificationDisclaimer({ report_summary: REAL.q6244 });
  assert.match(d.quote, /^Production after-run measurements/);
  assert.ok(!d.quote.includes('pre-push gate'), 'must not swallow the preceding sentence');
});

test('#6406 a clean report is not flagged', () => {
  assert.equal(verificationDisclaimer({ report_summary: REAL.clean }), null);
  assert.equal(needsVerificationLook({ report_summary: REAL.clean, verdict: 'shipped' }), false);
});

test('#6406 an empty or missing report is not flagged', () => {
  assert.equal(verificationDisclaimer({}), null);
  assert.equal(verificationDisclaimer({ report_summary: '   ' }), null);
});

test('#6406 the flag applies to delivered runs only', () => {
  const row = { report_summary: REAL.wg43 };
  assert.equal(needsVerificationLook(row, 'shipped'), true);
  assert.equal(needsVerificationLook(row, 'completed'), true);
  // A failure is already loud; it does not also need a "worth a look" marker.
  assert.equal(needsVerificationLook(row, 'failed'), false);
  assert.equal(needsVerificationLook(row, 'partial'), false);
});

test('#6406 the flag never changes the verdict', () => {
  const d = verificationDisclaimer({ report_summary: REAL.q6391 });
  assert.deepEqual(Object.keys(d).sort(), ['match', 'quote']);
});

test('#6406 all four measured real-world cases are caught', () => {
  for (const [name, summary] of Object.entries(REAL)) {
    if (name === 'clean') continue;
    assert.ok(verificationDisclaimer({ report_summary: summary }), name);
  }
});

test('#6406 the browser copy of the patterns has not drifted from the canonical one', () => {
  // The badge renders in dashboard.html, which cannot import server-side ESM, so
  // the pattern list exists twice. Two independent implementations of one rule is
  // the canonical-sync hazard named in CLAUDE.md; this is the read-only drift
  // detector that keeps the duplicate honest.
  //
  // Line-based on purpose: the blocks are declared differently (Object.freeze([…])
  // versus a plain array literal), so bounding by a closing token is brittle.
  const listFrom = (source, marker) => {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, `could not find ${marker}`);
    const out = [];
    for (const line of source.slice(start).split('\n').slice(1)) {
      const m = line.match(/^\s*(\/.*\/i)\s*,\s*$/);
      if (m) { out.push(m[1]); continue; }
      if (/^\s*\]/.test(line)) break;
    }
    return out;
  };
  const canonical = listFrom(
    readFileSync(new URL('../src/displayed-outcome.js', import.meta.url), 'utf8'),
    'const VERIFICATION_DISCLAIMERS',
  );
  const browser = listFrom(
    readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8'),
    'const ORBIT_VERIFICATION_DISCLAIMERS',
  );
  assert.ok(canonical.length >= 6, `canonical list should not have shrunk unnoticed (found ${canonical.length})`);
  assert.deepEqual(browser, canonical, 'dashboard.html patterns must match src/displayed-outcome.js');
});
