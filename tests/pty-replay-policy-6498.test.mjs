import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COMPLETED_PTY_STREAM_TAIL_BYTES,
  resolvePtyStreamStartOffset,
} from '../src/pty-replay-policy.js';

test('multi-hour completed PTY replay starts at a bounded tail instead of byte zero', () => {
  const fileSize = 300 * 1024 * 1024;
  assert.equal(resolvePtyStreamStartOffset({
    fileSize,
    isPty: true,
    isTerminal: true,
  }), fileSize - COMPLETED_PTY_STREAM_TAIL_BYTES);
});

test('live PTY streams and explicit offsets retain exact caller semantics', () => {
  assert.equal(resolvePtyStreamStartOffset({
    fileSize: 300 * 1024 * 1024,
    isPty: true,
    isTerminal: false,
  }), 0);
  assert.equal(resolvePtyStreamStartOffset({
    fileSize: 300 * 1024 * 1024,
    requestedOffset: 12345,
    isPty: true,
    isTerminal: true,
  }), 12345);
});

test('small completed PTY captures remain whole', () => {
  assert.equal(resolvePtyStreamStartOffset({
    fileSize: 32 * 1024,
    isPty: true,
    isTerminal: true,
  }), 0);
});
