import assert from 'node:assert/strict';
import test from 'node:test';
import { isRemotePublishVerified } from '../src/publish-verification.js';

const commit = 'a'.repeat(40);

test('post-fetch upstream ancestry verifies the attributable commit', () => {
  assert.equal(isRemotePublishVerified({
    attributedCommit: commit,
    publish: {
      state: 'SHIPPED',
      commit,
      push: { attempted: true, exitCode: 0 },
      upstream: { fetchOk: true, containsCommit: true },
    },
  }), true);
});

test('successful push exit alone does not prove publication', () => {
  assert.equal(isRemotePublishVerified({
    attributedCommit: commit,
    publish: {
      state: 'COMMITTED_NOT_PUSHED',
      commit,
      push: { attempted: true, exitCode: 0 },
      upstream: { fetchOk: true, containsCommit: false },
    },
  }), false);
});

test('ancestry for a different commit cannot ship this run', () => {
  assert.equal(isRemotePublishVerified({
    attributedCommit: commit,
    publish: {
      state: 'SHIPPED',
      commit: 'b'.repeat(40),
      upstream: { fetchOk: true, containsCommit: true },
    },
  }), false);
});

test('an observed equivalent patch can verify publication without claiming exact ancestry', () => {
  assert.equal(isRemotePublishVerified({
    attributedCommit: commit,
    publish: {
      state: 'SHIPPED',
      commit,
      reconciliationConfirmation: {
        confirmed: true,
        source: 'upstream-patch-equivalence',
        commit,
        upstreamRef: 'origin/master',
        equivalent: true,
      },
    },
  }), true);
});
