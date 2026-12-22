// The four-attempt identity retry was one probe and three cache reads (2026-08-29).
//
// verified-process-runtime retries the start-identity probe up to four times
// across ~750ms and says why: "Retries force a fresh probe:
// processStartIdentityAsync caches a failed probe for its whole TTL, so a plain
// retry would re-read the cached null and never re-run the inspector at all."
//
// On Windows that promise was not kept. `forceRefresh` skipped the AUTHORITY
// cache, but inspectWindowsProcessStart destructured only { timeoutMs,
// inspectImpl } and dropped it, so the inspector CLIENT's own negative cache
// (DEAD_TTL_MS = 2s, longer than the whole retry window) answered attempts 2-4
// instantly from the same failed read. Measured live against the real client:
// four attempts, helperQueriesServed +1, cacheHits +3.
//
// Consequence: one unanswered probe at spawn time refuses a launch whose child
// is alive and already working — the q11218/q11221/q11226/q11229/q11234/q11237
// "PTY grant reconciliation blocked: process-start-identity-unavailable" class,
// where every refusal landed under a second after spawn (four real probes could
// not have fit) and none took the pid-exited-during-probe branch.
//
// UPDATE (#6802, 2026-08-29): the four-attempt retry has been REMOVED from the
// launch path, so its assertion here was deleted rather than left asserting
// dead behaviour. Retrying the same wedged single-threaded inspector was
// supervision of a component, not a fix. Registration now commits on the OS
// child handle Orbit already holds, and the inspector is off the launch path
// entirely — the third case below pins that. `forceRefresh` itself SURVIVES and
// is still pinned by cases 1 and 2: verifyExactRunnerProcessIdentity and the
// lazy identity stamp are genuine remaining callers, and both must reach the
// inspector rather than its negative cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectWindowsProcessStart } from '../src/process-identity-windows.js';
import { inspectVerifiedRunnerProcess } from '../src/verified-process-runtime.js';

test('a forced refresh reaches the inspector client instead of its negative cache', async () => {
  const seen = [];
  const inspectImpl = async (pid, options) => { seen.push(options); return null; };
  await inspectWindowsProcessStart(4321, { inspectImpl, forceRefresh: true });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].cache, false, 'forceRefresh must bypass the inspector client cache');
});

test('an ordinary probe still uses the inspector client cache', async () => {
  const seen = [];
  const inspectImpl = async (pid, options) => { seen.push(options); return null; };
  await inspectWindowsProcessStart(4321, { inspectImpl });
  assert.notEqual(seen[0].cache, false, 'a plain probe must keep the cache that exists to stop hot loops');
});

test('a launch holding a live child handle never reaches the inspector at all', async () => {
  // The case the retry loop existed for: the pid is alive but the inspector
  // cannot answer. Under #6802 the handle answers instead, so the inspector
  // client is never consulted and there is nothing left to retry.
  let clientCalls = 0;
  const prepared = {
    ok: true,
    registered: false,
    identity: { queueRowId: 1, runToken: 'run-token-11221' },
    intentToken: 't',
    lease: { absoluteDeadline: 1 },
  };
  const inspected = await inspectVerifiedRunnerProcess(prepared, {
    pid: 4321,
    hasLiveHandle: ({ pid, registrationToken }) => pid === 4321 && registrationToken === 'run-token-11221',
    inspectIdentity: async () => { clientCalls += 1; return { identity: null, reason: 'INSPECTOR_REQUEST_TIMEOUT' }; },
  });
  assert.equal(inspected.ok, true, 'a live child handle is proof; a wedged inspector must not refuse it');
  assert.equal(clientCalls, 0, 'zero probes beats four probes');
  assert.equal(inspected.proof.processStartIdentity, null, 'and no identity is fabricated to get there');
});
