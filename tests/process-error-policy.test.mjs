import test from 'node:test';
import assert from 'node:assert/strict';

import { isExpectedShutdownIoException, isFileWatcherException } from '../src/process-error-policy.js';

test('file watcher errors are recognized by syscall', () => {
  assert.equal(isFileWatcherException({ syscall: 'watch', code: 'EPERM', message: 'EPERM: operation not permitted, watch' }), true);
});

test('file watcher errors are recognized by Windows watch message', () => {
  assert.equal(isFileWatcherException(new Error('EPERM: operation not permitted, watch')), true);
  assert.equal(isFileWatcherException(Object.assign(new Error('ENOENT: no such file or directory, watch'), { code: 'ENOENT' })), true);
});

test('non-watch permission errors are not suppressed', () => {
  assert.equal(isFileWatcherException(Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' })), false);
  assert.equal(isFileWatcherException(new Error('Something unrelated failed')), false);
  assert.equal(isFileWatcherException(null), false);
});

test('renderer write errors are suppressed only during an intentional shutdown', () => {
  assert.equal(isExpectedShutdownIoException(Object.assign(new Error('write EIO'), { code: 'EIO' }), { exitIntent: true }), true);
  assert.equal(isExpectedShutdownIoException(new Error('write EPIPE'), { appQuitting: true }), true);
  assert.equal(isExpectedShutdownIoException(Object.assign(new Error('write EIO'), { code: 'EIO' })), false);
  assert.equal(isExpectedShutdownIoException(new Error('write failed'), { exitIntent: true }), false);
});
