// Anti-drift — the desktop dashboard hand-copies the guided step order into
// ONBOARDING_GUIDED_STEP_ORDER (dashboard.html) to compute progress. It had drifted from the
// server's GUIDED_ONBOARDING_STATE_ORDER (a phantom guided_intro_q1 + stale qubic_play stood
// in for qubic_create / qubic_play_vanilla / qubic_play_themed), so while the server sat on a
// missing step every apolloGuidedStepReached() lookup returned -1 and the progress tracker
// mis-marked completion. This test fails the moment the two fall out of sync again.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { GUIDED_ONBOARDING_STATE_ORDER } from '../src/apollo/onboarding-milestones.js';

const here = dirname(fileURLToPath(import.meta.url));

function dashboardStepOrder() {
  const html = readFileSync(resolve(here, '../src/dashboard.html'), 'utf8');
  const m = html.match(/var\s+ONBOARDING_GUIDED_STEP_ORDER\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(m, 'ONBOARDING_GUIDED_STEP_ORDER not found in dashboard.html');
  return m[1]
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

test('dashboard ONBOARDING_GUIDED_STEP_ORDER mirrors the server GUIDED_ONBOARDING_STATE_ORDER', () => {
  assert.deepEqual(dashboardStepOrder(), [...GUIDED_ONBOARDING_STATE_ORDER]);
});
