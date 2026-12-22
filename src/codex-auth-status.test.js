import test from 'node:test';
import assert from 'node:assert/strict';

import {
  codexAuthJsonHasCredentials,
  extractCodexAccessToken,
} from './codex-auth-status.js';

test('Codex auth status recognizes nested CLI token payloads', () => {
  const auth = {
    tokens: {
      access_token: 'access-token',
      refresh_token: 'refresh-token',
    },
  };

  assert.equal(codexAuthJsonHasCredentials(auth), true);
  assert.equal(extractCodexAccessToken(auth), 'access-token');
});

test('Codex auth status rejects empty auth JSON', () => {
  assert.equal(codexAuthJsonHasCredentials({}), false);
  assert.equal(extractCodexAccessToken({}), null);
});
