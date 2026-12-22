// Reloading the dashboard mid-onboarding sent an already signed-in user back to the
// sign-in view. The session was fine -- the vault held a valid JWT and the reload read it
// successfully. The bug was ordering: _applyFirstLaunchState decides "resume" vs "sign in"
// from the _sivantsAccount global, but init() fetched the account into a local, used it for
// one unrelated check, discarded it, and only published it to the global ~120 lines later in
// a non-awaited .then(). So the resume branch read null every time.
//
// The trigger state is firstLaunchAttempted && !firstLaunchCompleted, which every genuine
// first-run user occupies for the whole of guided onboarding -- not a sandbox artefact.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const DASHBOARD = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'dashboard.html');
const src = readFileSync(DASHBOARD, 'utf8');
const at = (needle) => {
  const i = src.indexOf(needle);
  assert.notEqual(i, -1, `not found in dashboard.html: ${needle}`);
  return i;
};

test('the resume branch still reads the account global', () => {
  // If this moves to an explicit argument the ordering hazard is gone by construction --
  // update this test then, deliberately, rather than deleting it.
  assert.ok(
    /firstLaunchAttempted && !firstLaunchState\.firstLaunchCompleted && _sivantsAccount\?\.loggedIn/.test(src),
    'resume branch no longer matches its known shape',
  );
});

test('init publishes the fetched account before the overlay can consult it', () => {
  const fetched = at('const acct = await _withTimeout(window.orbit.sivants.getAccount(), 5000, null);');
  const published = at('if (acct && !_sivantsAccount) _sivantsAccount = acct;');
  const overlay = at('showFirstLaunchOverlay(Object.assign({}, firstLaunchCandidate, { ready: true }));');
  assert.ok(fetched < published, 'the account must be published after it is fetched');
  assert.ok(published < overlay, 'the account must be published BEFORE the overlay opens');
});

test('publishing is guarded so a fresher account is never clobbered', () => {
  const line = src.split('\n').find(l => l.includes('_sivantsAccount = acct;') && l.includes('!_sivantsAccount'));
  assert.ok(line, 'the publish must be guarded on _sivantsAccount being unset');
});

test('the later pre-load writer is still the non-awaited one it always was', () => {
  // Documents WHY the fix is needed: this writer cannot be relied on for ordering.
  const preload = at('// Pre-load Sivants account state so Settings');
  const published = at('if (acct && !_sivantsAccount) _sivantsAccount = acct;');
  assert.ok(published < preload, 'the eager publish must precede the lazy pre-load');
  assert.ok(
    /window\.orbit\.sivants\.getAccount\(\)\.then\(acct => \{/.test(src.slice(preload, preload + 400)),
    'pre-load is expected to remain a non-awaited .then()',
  );
});
