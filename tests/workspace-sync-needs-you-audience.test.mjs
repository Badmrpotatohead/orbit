// A brand-new user opened Orbit to "Needs You (1) — orbit started from a stale checkout",
// 38 minutes old, before they had done anything. The decision is about ORBIT'S OWN source
// checkout sitting on a dev branch instead of master: not the user's, not resolvable by
// them, and its Retry action 409s for them because the retry endpoint looks up
// config.projects[state.project], which a fresh install does not have.
//
// The sidebar badge was already gated on audience. Needs You was not, so suppressing the
// badge alone just moved the same false alarm to a second surface. Needs You is defined
// in its own header as "only decisions Orbit cannot safely resolve without you" -- a
// decision the viewer provably cannot act on contradicts that definition.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const SERVER = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');
const src = readFileSync(SERVER, 'utf8');
const stripComments = (s) => s.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
const code = stripComments(src);

test('the Needs You warning is gated on the audience, not built unconditionally', () => {
  assert.ok(
    !/const startupWorkspaceSyncWarning = buildStartupWorkspaceSyncWarning\(readStartupWorkspaceSyncState\(\)\);/.test(code),
    'the unconditional build is back',
  );
  assert.match(code, /_startupWorkspaceSyncAudience\.audienceSuppressed[\s\S]{0,80}buildStartupWorkspaceSyncWarning/);
});

test('it reuses the badge gate rather than a second copy of the rule', () => {
  // Two independent definitions of "who may see this" is how the badge and Needs You
  // drifted apart in the first place.
  assert.match(code, /_workspaceSyncDegradationAudience\(_startupWorkspaceSyncState\)/);
  const defs = code.match(/function _workspaceSyncDegradationAudience/g) || [];
  assert.equal(defs.length, 1, 'the audience rule must have exactly one definition');
});

test('the gate suppresses for both reasons the badge does', () => {
  const start = code.indexOf('function _workspaceSyncDegradationAudience');
  const region = code.slice(start, code.indexOf("app.get('/version'", start));
  assert.match(region, /audienceSuppressed: !actionable \|\| onboardingInProgress/);
  assert.match(region, /firstLaunchAttempted === true/);
  assert.match(region, /configuredRoot === recordedRoot/);
});

test('a developer who can act on it still sees it', () => {
  // The gate must not be a blanket suppression: actionable && !onboarding still shows.
  const start = code.indexOf('function _workspaceSyncDegradationAudience');
  const region = code.slice(start, code.indexOf("app.get('/version'", start));
  assert.match(region, /actionable = Boolean\(configuredRoot && recordedRoot && configuredRoot === recordedRoot\)/);
});
