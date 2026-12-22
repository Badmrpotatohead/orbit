// A dead PTY child must not read as alive (2026-08-29).
//
// The live-process-handle registry is now load-bearing: it is what lets a
// launch register on the child handle instead of the out-of-process Windows
// inspector, and it is what authorizes kills through tier 1 of
// verifyProcessIdentity. It judges liveness with the ChildProcess contract --
// `exitCode == null && signalCode == null && killed !== true` -- and it removes
// its entry from the child's own exit event.
//
// wrapPtyAsChild advertises itself as ChildProcess-compatible and satisfied
// NEITHER half: it had no `once`, so `child.once?.('exit', ...)` subscribed
// nothing and the entry was never removed, and it exposed no exitCode or
// signalCode, so the liveness predicate read undefined == null and answered
// "alive" for a process that had exited. Both together mean a dead PTY child
// read as permanently alive to every tier-1 caller -- which is how a pool slot
// was held for "a live process rooted in the slot" naming four pids that were
// all dead (record, 2026-08-29 §6).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import {
  PROCESS_IDENTITY_RESULTS,
  _resetProcessIdentityCacheForTests,
  registerLiveProcessHandle,
  verifyProcessIdentity,
} from '../src/process-identity-authority.js';

const serverSource = readFileSync(fileURLToPath(new URL('../src/server.js', import.meta.url)), 'utf8');
const wrapperBlock = () => {
  const start = serverSource.indexOf('function wrapPtyAsChild(ptyChild, opts = {})');
  assert.ok(start > 0, 'wrapPtyAsChild must exist');
  const end = serverSource.indexOf('\n  }\n', start);
  assert.ok(end > start, 'wrapPtyAsChild must have a complete function body');
  return serverSource.slice(start, end + 5);
};

test('the PTY wrapper reports its own exit state and supports once()', () => {
  const block = wrapperBlock();
  assert.match(block, /once\(event, handler\)/, 'a ChildProcess-compatible wrapper must have once()');
  assert.match(block, /get exitCode\(\)/, 'liveness must be derivable without an event subscription');
  assert.match(block, /get signalCode\(\)/);
});

test('a registered child that exits stops proving liveness', async () => {
  _resetProcessIdentityCacheForTests();
  // Shaped like the wrapper: exit state is observable, and `once` works.
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  const pid = 4_242_424;
  registerLiveProcessHandle({ pid, registrationToken: 'run-token', child });

  assert.equal(
    await verifyProcessIdentity({ pid, expectedRegistrationToken: 'run-token' }),
    PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    'a live handle is proof for this boot',
  );

  child.exitCode = 0;
  child.emit('exit', 0, null);
  const afterExit = await verifyProcessIdentity({
    pid,
    expectedRegistrationToken: 'run-token',
    killImpl: () => { const e = new Error('gone'); e.code = 'ESRCH'; throw e; },
  });
  assert.notEqual(afterExit, PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    'an exited child must never keep proving liveness');
});

test('a wrapper-shaped child with no exit state cannot prove liveness on its own', async () => {
  _resetProcessIdentityCacheForTests();
  // The OLD wrapper shape: no exitCode, no signalCode, and no working `once`,
  // so nothing ever unregisters it. This is the case that read alive forever.
  const stale = { on() {} };
  const pid = 4_242_425;
  registerLiveProcessHandle({ pid, registrationToken: 'run-token', child: stale });
  const verdict = await verifyProcessIdentity({
    pid,
    expectedRegistrationToken: 'run-token',
    killImpl: () => { const e = new Error('gone'); e.code = 'ESRCH'; throw e; },
  });
  assert.equal(verdict, PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    'documents WHY the wrapper must expose exit state: the registry cannot detect this on its own');
});
