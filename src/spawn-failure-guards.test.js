import assert from 'node:assert/strict';
import test from 'node:test';
import { isFatalSpawnSetupError, killSpawnOrphan } from './spawn-failure-guards.js';

test('isFatalSpawnSetupError catches only fatal setup errors', () => {
  assert.equal(isFatalSpawnSetupError(new ReferenceError('missing ref')), true);
  assert.equal(isFatalSpawnSetupError(new TypeError('bad type')), true);
  assert.equal(isFatalSpawnSetupError(Object.assign(new Error('missing path'), { code: 'ENOENT' })), true);
  assert.equal(isFatalSpawnSetupError(Object.assign(new Error('schema issue'), { name: 'ValidationError' })), true);

  assert.equal(isFatalSpawnSetupError(Object.assign(new Error('busy'), { code: 'EBUSY' })), false);
  assert.equal(isFatalSpawnSetupError(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })), false);
  assert.equal(isFatalSpawnSetupError(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })), false);
});

test('killSpawnOrphan probes liveness before SIGTERM', () => {
  const calls = [];
  const result = killSpawnOrphan({ pid: 123 }, {
    probe: (pid, signal) => { calls.push(['probe', pid, signal]); },
    kill: (pid, signal) => { calls.push(['kill', pid, signal]); },
    logger: () => calls.push(['logger']),
  });

  assert.equal(result, true);
  assert.deepEqual(calls, [
    ['probe', 123, 0],
    ['kill', 123, 'SIGTERM'],
  ]);
});

test('killSpawnOrphan ignores ESRCH during cleanup', () => {
  const calls = [];
  const result = killSpawnOrphan({ pid: 456 }, {
    probe: () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); },
    kill: () => { calls.push('kill'); },
    logger: () => calls.push('logger'),
  });

  assert.equal(result, false);
  assert.deepEqual(calls, []);
});
