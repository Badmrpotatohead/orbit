// Agent Sessions — the idle reaper is actually WIRED UP.
//
// This suite exists because of a specific class of bug rather than a specific bug: the
// idle policy, the concurrency cap and the liveness probe were all written, tested and
// correct, and none of them did anything, because nothing called them. Unit tests on
// `sweepIdleSessions` passed the whole time. A feature that is exported and never
// invoked is indistinguishable from a feature that does not exist, and the only thing
// that catches it is an assertion about the CALL SITE.
//
// So these tests read source. That is unusual and deliberate — the same technique
// tests/agent-sessions-runtime-6853.test.mjs uses to prove the renderer cannot supply a
// frame id. Behavioural tests cannot see an absent call.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (relative) => readFileSync(join(repoRoot, relative), 'utf8');

test('server startup actually starts the Agent Sessions idle reaper', () => {
  const server = read('src/server.js');
  assert.match(
    server,
    /startAgentSessionMaintenance\s*\(/,
    'src/server.js must CALL startAgentSessionMaintenance(); without it every Session '
    + 'holds a live PTY and a real agent process for as long as the server runs',
  );
  assert.match(
    server,
    /import \{[^}]*startAgentSessionMaintenance[^}]*\} from '\.\/routes\/agent-sessions\.js'/,
    'the maintenance starter must be imported from the routes module that owns the database handle',
  );
});

test('the reaper is started after the routes it maintains are mounted', () => {
  const server = read('src/server.js');
  const mountAt = server.indexOf('mountAgentSessionRoutes({');
  const startAt = server.indexOf('startAgentSessionMaintenance(');
  assert.ok(mountAt > 0, 'routes must be mounted');
  assert.ok(startAt > 0, 'maintenance must be started');
  assert.ok(
    startAt > mountAt,
    'starting the reaper before the routes are mounted would sweep against a database '
    + 'handle the route module has not created yet',
  );
});

test('the maintenance starter owns the database rather than taking one', () => {
  // Handing the db out of the routes module purely so a caller can pass it back is how
  // two sources of truth for one connection get created.
  const routes = read('src/routes/agent-sessions.js');
  // The rule being defended: the starter must never accept a database.
  const signature = routes.match(/export function startAgentSessionMaintenance\(([^)]*)\)\s*\{/);
  assert.ok(signature, 'startAgentSessionMaintenance must be exported');
  assert.doesNotMatch(signature[1], /\bdb\b/, 'the starter must not take a database handle from its caller');
  assert.match(routes, /return startIdleSweep\(db\(\)/);
});

test('a reattaching viewer records a dead process durably, not just to itself', () => {
  // attachViewer's third argument is the database. Omitting it means a dead process
  // found at reattach is reported to whoever reconnected first and then forgotten, so
  // the next viewer probes from scratch and startup reconciliation never learns.
  const routes = read('src/routes/agent-sessions.js');
  assert.match(
    routes,
    /attachViewer\(String\(sessionId \|\| ''\), socket, db\(\)\)/,
    'handleAgentSessionTerminalConnection must pass the database to attachViewer',
  );
});

test('the idle sweep cannot keep the Orbit process alive', async () => {
  // A background reaper that holds the event loop open turns "quit Orbit" into "Orbit
  // hangs on exit". The timer must be unref'd, and the handle must be stoppable.
  const runtime = await import('../src/agent-sessions/session-runtime.js');
  assert.equal(typeof runtime.startIdleSweep, 'function');

  const source = read('src/agent-sessions/session-runtime.js');
  // Bound the window to startIdleSweep's OWN body — the next export — rather
  // than a byte count that silently stops covering the function when it grows.
  const sweepStart = source.indexOf('export function startIdleSweep');
  const sweepEnd = source.indexOf('\nexport ', sweepStart + 1);
  const sweepBody = source.slice(sweepStart, sweepEnd > 0 ? sweepEnd : undefined);
  assert.match(sweepBody, /unref\?\.\(\)/, 'the sweep interval must be unref\'d');

  const handle = runtime.startIdleSweep(null, { intervalMs: 3_600_000 });
  assert.equal(typeof handle.stop, 'function', 'the caller must be able to stop the reaper');
  handle.stop();
});
