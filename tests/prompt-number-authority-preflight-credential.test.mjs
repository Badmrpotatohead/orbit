// Regression: the numbering-authority handoff preflight must authenticate each
// Sivants endpoint with the credential that endpoint actually accepts.
//
// GET /nodes and GET /api/nodes are both guarded by apiKeyAuth on sivants-api,
// which 401s any Authorization header not prefixed 'Bearer sk_'. The preflight
// sent the JWT to /nodes, so liveResponse.ok was false on every call and every
// handoff was refused with "Orbit could not verify both machines and the
// current issued-block ledger owner" — before the online and capability checks
// were ever reached. "Set as primary" could not succeed for any account.
//
// Deliberately source-level and dependency-free: electron/main.js cannot be
// imported under plain node, and the sibling authority suite cannot run here at
// all because better-sqlite3 is built against Electron's ABI.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const electronSource = await readFile(new URL('../electron/main.js', import.meta.url), 'utf8');

function authHeaderFor(scope, endpoint) {
  const at = scope.indexOf(`\${SIVANTS_API}${endpoint}\``);
  assert.ok(at > -1, `expected a request to ${endpoint}`);
  const call = scope.slice(at);
  const end = call.indexOf('signal:');
  assert.ok(end > -1, `expected an abort signal on the ${endpoint} request`);
  return call.slice(0, end);
}

test('handoff preflight reads both node rosters with the API key', () => {
  const start = electronSource.indexOf('async function _preflightPromptNumberAuthorityHandoff');
  assert.ok(start > -1, '_preflightPromptNumberAuthorityHandoff must exist');
  const preflight = electronSource.slice(start, electronSource.indexOf('\n}\n', start));

  for (const endpoint of ['/api/nodes', '/nodes']) {
    const header = authHeaderFor(preflight, endpoint);
    assert.match(
      header,
      /Bearer \$\{apiKey\}/,
      `GET ${endpoint} must authenticate with the API key`,
    );
    assert.doesNotMatch(
      header,
      /Bearer \$\{jwt\}/,
      `GET ${endpoint} must not use the JWT — apiKeyAuth rejects any non-sk_ bearer`,
    );
  }
});

test('the primary-node write stays JWT-authenticated', () => {
  const header = authHeaderFor(electronSource, '/accounts/primary-node');
  assert.match(header, /Bearer \$\{jwt\}/);
});

test('single-node bootstrap reads the account roster with the API key', () => {
  const start = electronSource.indexOf('async function _bootstrapPromptNumberPrimaryIfSingleNode');
  assert.ok(start > -1, '_bootstrapPromptNumberPrimaryIfSingleNode must exist');
  const bootstrap = electronSource.slice(start, electronSource.indexOf('\n}\n', start));
  assert.match(authHeaderFor(bootstrap, '/api/nodes'), /Bearer \$\{apiKey\}/);
});
