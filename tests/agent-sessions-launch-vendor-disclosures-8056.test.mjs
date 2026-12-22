// Agent Sessions — the launch-screen disclosures that RECORDED_ACCEPTED_RISKS mandate.
//
// #8056 made Agent Sessions available by default in released builds. Three of the
// recorded accepted risks say what the launch screen "must" state; the sheet named the
// vendor and said "signed in as you", but carried neither the "not confirmed in writing"
// line nor the Remote Control contention warning. These tests keep that copy on screen.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  LAUNCH_VENDOR_POLICY_DISCLOSURES,
  RECORDED_ACCEPTED_RISKS,
} from '../src/agent-sessions/recorded-outcomes.js';
import { fullAccessDisclosureLines } from '../src/agent-sessions/capability-grant.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const joined = LAUNCH_VENDOR_POLICY_DISCLOSURES.join('\n');

test('every launch-screen mandate in the recorded risks has a disclosure line', () => {
  const mandated = RECORDED_ACCEPTED_RISKS.filter((risk) => /^Launch screen must/.test(risk.disclosure));
  assert.deepEqual(
    mandated.map((risk) => risk.id).sort(),
    ['remote-control-worker-contention', 'standing-embedding-policy', 'vendor-embedding-unconfirmed'],
    'a new launch-screen mandate needs a line here too',
  );
  assert.match(joined, /your own account/i);
  assert.match(joined, /not confirmed in writing/i);
  assert.match(joined, /Anthropic/);
  assert.match(joined, /disconnect other sessions of the same agent/i);
  assert.ok(Object.isFrozen(LAUNCH_VENDOR_POLICY_DISCLOSURES));
});

test('the setup payload appends the lines after the Full Access lines', () => {
  // The Full Access chip leads with fixed indices [2, 3, 5] of this list, so the vendor
  // lines must come after the Full Access ones, not before.
  const routes = readFileSync(join(repoRoot, 'src/routes/agent-sessions.js'), 'utf8');
  assert.match(
    routes,
    /disclosures: \[\.\.\.fullAccessDisclosureLines\(\{ normalConfiguration: false \}\), \.\.\.LAUNCH_VENDOR_POLICY_DISCLOSURES\]/,
  );
});

test('the renderer fallback carries the same lines in the same order', () => {
  const dashboard = readFileSync(join(repoRoot, 'src/dashboard.html'), 'utf8');
  const start = dashboard.indexOf('const _APOLLO_AGENT_SESSION_DISCLOSURE_FALLBACK = Object.freeze([');
  assert.ok(start >= 0);
  const block = dashboard.slice(start, dashboard.indexOf(']);', start));
  const expected = [...fullAccessDisclosureLines(), ...LAUNCH_VENDOR_POLICY_DISCLOSURES];
  let cursor = 0;
  for (const line of expected) {
    const at = block.indexOf(line, cursor);
    assert.ok(at >= 0, `fallback is missing or misorders: ${line}`);
    cursor = at + line.length;
  }
});
