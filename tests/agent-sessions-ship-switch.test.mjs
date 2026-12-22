// Agent Sessions — the kill switch.
//
// #6912 withheld Agent Sessions from every packaged build unless ORBIT_AGENT_SESSIONS=1
// was set. #8056 made Sessions a released feature: available by default in every build,
// packaged or not, with ORBIT_AGENT_SESSIONS=0 as an explicit per-process kill switch.
// The outcome matrix and per-harness refusals still decide what may actually launch;
// this switch can only subtract.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  AGENT_SESSIONS_ENV_FLAG,
  agentSessionsAvailability,
  agentSessionsAvailable,
  agentSessionsWithheldMessage,
} from '../src/agent-sessions/availability.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

test('a packaged build exposes Agent Sessions by default', () => {
  const availability = agentSessionsAvailability({ env: { ORBIT_IS_PACKAGED: '1' } });
  assert.equal(availability.available, true);
  assert.equal(availability.reason, 'enabled');
});

test('a development build exposes it too', () => {
  assert.equal(agentSessionsAvailable({ env: { ORBIT_IS_PACKAGED: '0' } }), true);
});

test('a missing packaged signal no longer withholds the feature', () => {
  // The old default treated an absent ORBIT_IS_PACKAGED as packaged and therefore OFF,
  // which is how the Electron main process (and anything not spawned by server-manager)
  // disagreed with the server about whether Sessions existed.
  for (const env of [{}, { ORBIT_IS_PACKAGED: '' }, { ORBIT_IS_PACKAGED: '   ' }]) {
    assert.equal(agentSessionsAvailable({ env }), true, `env=${JSON.stringify(env)}`);
  }
});

test('the default reads process.env when no env is passed', () => {
  const previous = process.env[AGENT_SESSIONS_ENV_FLAG];
  const previousPackaged = process.env.ORBIT_IS_PACKAGED;
  try {
    delete process.env[AGENT_SESSIONS_ENV_FLAG];
    process.env.ORBIT_IS_PACKAGED = '1';
    assert.equal(agentSessionsAvailable(), true);
    process.env[AGENT_SESSIONS_ENV_FLAG] = '0';
    assert.equal(agentSessionsAvailable(), false);
  } finally {
    if (previous === undefined) delete process.env[AGENT_SESSIONS_ENV_FLAG];
    else process.env[AGENT_SESSIONS_ENV_FLAG] = previous;
    if (previousPackaged === undefined) delete process.env.ORBIT_IS_PACKAGED;
    else process.env.ORBIT_IS_PACKAGED = previousPackaged;
  }
});

test('an explicit "no" is a kill switch, in packaged and development builds alike', () => {
  for (const packaged of ['1', '0', undefined]) {
    for (const value of ['0', 'false', 'NO', ' off ']) {
      const env = { [AGENT_SESSIONS_ENV_FLAG]: value };
      if (packaged !== undefined) env.ORBIT_IS_PACKAGED = packaged;
      const availability = agentSessionsAvailability({ env });
      assert.equal(availability.available, false, `packaged=${packaged} flag=${value}`);
      assert.equal(availability.reason, `disabled-by-env:${AGENT_SESSIONS_ENV_FLAG}`);
    }
  }
});

test('affirmative, empty, or unrecognised flag values leave it available', () => {
  for (const value of ['1', 'true', 'yes', 'on', '', 'maybe']) {
    assert.equal(
      agentSessionsAvailable({ env: { ORBIT_IS_PACKAGED: '1', [AGENT_SESSIONS_ENV_FLAG]: value } }),
      true,
      `flag=${JSON.stringify(value)}`,
    );
  }
});

test('the withheld message names the kill switch and how to undo it', () => {
  const message = agentSessionsWithheldMessage(
    agentSessionsAvailability({ env: { [AGENT_SESSIONS_ENV_FLAG]: '0' } }),
  );
  assert.match(message, /not exposed/);
  assert.match(message, new RegExp(AGENT_SESSIONS_ENV_FLAG));
});

// ── The three enforcement layers all read the same answer ────────────────────

test('the HTTP surface is not mounted at all when switched off', () => {
  // Not a guard on each route and not a 403 — no surface, so there is no endpoint to
  // reach even with a crafted request. This is the layer that actually does the work.
  const routes = readFileSync(join(repoRoot, 'src/routes/agent-sessions.js'), 'utf8');
  const mountIndex = routes.indexOf('export function mountAgentSessionRoutes');
  const firstRouteIndex = routes.indexOf('app.get(', mountIndex);
  const guardIndex = routes.indexOf('agentSessionsAvailability()', mountIndex);
  assert.ok(guardIndex > mountIndex, 'the mount function must consult availability');
  assert.ok(
    guardIndex < firstRouteIndex,
    'availability must be checked BEFORE the first route is registered, or the surface exists',
  );
  assert.match(routes.slice(guardIndex, firstRouteIndex), /return \{ mounted: false/);
});

test('the runtime refuses in-process too, through the outcome matrix', () => {
  // Redundant while the routes are unmounted, deliberately: a script, a test, or a future
  // feature that forgets must not be able to start a Session in a build without them.
  const runtime = readFileSync(join(repoRoot, 'src/agent-sessions/session-runtime.js'), 'utf8');
  const uses = runtime.match(/newSessionsDisabled: !agentSessionsAvailability\(\)\.available/g) || [];
  assert.ok(uses.length >= 3,
    `every admission path must carry the switch; found ${uses.length}. A probe that says `
    + '"yes" while the launch path says "no" is how a UI offers a button that fails.');
});

test('maintenance does not create a Sessions database when switched off', () => {
  // Touching db() would create the store on a machine that is not allowed to have
  // Sessions at all.
  const routes = readFileSync(join(repoRoot, 'src/routes/agent-sessions.js'), 'utf8');
  const fn = routes.slice(routes.indexOf('export function startAgentSessionMaintenance'));
  // Strip line comments before searching. The first version of this test failed against
  // CORRECT code, because the function's own comment says "touching db() here" and a
  // naive search found the prose before the call. A source-matching test has to look at
  // code, or it asserts whatever the comments happen to mention.
  const body = fn.slice(0, fn.indexOf('\n}'))
    .split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  const guardAt = body.indexOf('agentSessionsAvailability()');
  const dbAt = body.indexOf('db()');
  assert.ok(guardAt >= 0 && dbAt >= 0);
  assert.ok(guardAt < dbAt, 'availability must be checked before the database is opened');
});

// ── No packaging-layer opt-in is needed any more ─────────────────────────────

test('server-manager no longer injects an opt-in into the server child env', () => {
  // The child inherits the parent environment, so ORBIT_AGENT_SESSIONS=0 on the parent
  // still switches the server off; there is nothing to opt in to.
  const manager = readFileSync(join(repoRoot, 'src/server-manager.js'), 'utf8');
  assert.doesNotMatch(manager, new RegExp(`${AGENT_SESSIONS_ENV_FLAG}:`));
  assert.match(manager, /const childEnv = \{\s*\.\.\.process\.env,/);
});

test('the WSL helper drop-in writes an explicit 0 rather than deleting itself', () => {
  // With Sessions on by default, removing the drop-in would leave a helper ON when its
  // controller has them switched off.
  const admin = readFileSync(join(repoRoot, 'scripts/wsl-node/orbit-node-admin.sh'), 'utf8');
  const fn = admin.slice(admin.indexOf('write_agent_sessions_dropin() {'));
  const body = fn.slice(0, fn.indexOf('\n}'));
  assert.match(body, /Environment=ORBIT_AGENT_SESSIONS=%s/);
  assert.doesNotMatch(body, /rm -f/);
});

test('the switch grants exposure, never authority', () => {
  // The opt-in must not be able to launch something the recorded set refuses. It rides on
  // the matrix's existing newSessionsDisabled flag, which can only ever SUBTRACT.
  const matrix = readFileSync(join(repoRoot, 'src/agent-sessions/outcome-matrix.js'), 'utf8');
  assert.match(
    matrix,
    /const canLaunch = !newSessionsDisabled && rawParityFoundation/,
    'newSessionsDisabled must only ever remove permission, never add it',
  );
});
