import assert from 'node:assert/strict';
import test from 'node:test';

import {
  runSynchronousFsOrCrypto,
  runSynchronousSubprocess,
  withLaunchSubprocessGuard,
} from '../src/launch-subprocess-guard.js';
import { captureOrbitWrittenContentSync } from '../src/tree-debt-observation.js';

const runFixtureSubprocess = () => runSynchronousSubprocess(
  'spawnSync',
  'fixture-command',
  () => 'invoked',
);

test('runSynchronousSubprocess throws while a guarded launch is active', async () => {
  let implementationInvoked = false;

  await withLaunchSubprocessGuard(async () => {
    assert.throws(
      () => runSynchronousSubprocess('execFileSync', 'fixture-command', () => {
        implementationInvoked = true;
      }),
      /Synchronous subprocess execFileSync \(fixture-command\) is forbidden during queued launch/,
    );
  });

  assert.equal(implementationInvoked, false);
});

test('guard no longer forbids a callback after its guarded promise settles', async () => {
  let retainedCallback;

  await withLaunchSubprocessGuard(async () => {
    retainedCallback = runFixtureSubprocess;
    await Promise.resolve();
    assert.throws(retainedCallback, /forbidden during queued launch/);
  });

  assert.equal(retainedCallback(), 'invoked');
});

test('nested guards restore the still-active outer guard before fully un-forbidding', async () => {
  let retainedOuterCallback;

  await withLaunchSubprocessGuard(async () => {
    retainedOuterCallback = runFixtureSubprocess;
    assert.throws(runFixtureSubprocess, /forbidden during queued launch/);

    await withLaunchSubprocessGuard(async () => {
      assert.throws(runFixtureSubprocess, /forbidden during queued launch/);
    });

    assert.throws(
      runFixtureSubprocess,
      /forbidden during queued launch/,
      'settling the inner guard must not disable its active parent',
    );
  });

  assert.equal(retainedOuterCallback(), 'invoked');
});

test('unbounded synchronous fs and crypto are forbidden during a guarded launch', async () => {
  let implementationInvoked = false;

  await withLaunchSubprocessGuard(async () => {
    assert.throws(
      () => runSynchronousFsOrCrypto('fs+crypto', 'captureOrbitWrittenContent', () => {
        implementationInvoked = true;
      }),
      /Synchronous fs\+crypto \(captureOrbitWrittenContent\) is forbidden during queued launch/,
    );
    assert.throws(
      () => captureOrbitWrittenContentSync(process.cwd()),
      /Synchronous fs\+crypto \(captureOrbitWrittenContent\) is forbidden during queued launch/,
    );
  });

  assert.equal(implementationInvoked, false);
  assert.equal(
    runSynchronousFsOrCrypto('fs+crypto', 'captureOrbitWrittenContent', () => 'ok'),
    'ok',
  );
});
