import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildNodeProvisioningDiagnostic,
  createNodeProvisioningFailure,
  formatNodeProvisionAttemptLog,
  normalizeStoredNodeProvisioningDiagnostic,
  redactNodeProvisioningText,
  sanitizeNodeProvisioningEndpoint,
} from '../src/node-provisioning-diagnostics.js';

const mainSource = readFileSync(resolve(import.meta.dirname, '..', 'electron', 'main.js'), 'utf8');
const dashboardSource = readFileSync(resolve(import.meta.dirname, '..', 'src', 'dashboard.html'), 'utf8');

function extractFunction(source, marker) {
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `missing ${marker}`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let index = brace; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated ${marker}`);
}

function extractIpcHandler(channel) {
  const marker = `ipcMain.handle('${channel}',`;
  const start = mainSource.indexOf(marker);
  assert.notEqual(start, -1, `missing ${channel}`);
  const asyncStart = mainSource.indexOf('async', start);
  return extractFunction(mainSource.slice(asyncStart), 'async');
}

function createRetryHarness({ fail = false } = {}) {
  const calls = [];
  const logs = [];
  let storedError = JSON.stringify({ detail: 'PREVIOUS DIAGNOSTIC', timestamp: 'old' });
  let failureNumber = 0;
  const handlerSource = extractIpcHandler('sivants:retryProvisioning');

  const persist = async (error, details) => {
    failureNumber += 1;
    const diagnostic = buildNodeProvisioningDiagnostic(error, {
      ...details,
      timestamp: `2026-08-09T00:00:0${failureNumber}.000Z`,
    });
    error.provisioningDiagnostic = diagnostic;
    storedError = JSON.stringify(diagnostic);
    calls.push(['overwrite-error', diagnostic]);
    return diagnostic;
  };

  const factory = new Function(
    '_sivantsNodeProvisionAttempt',
    '_getSivantsVaultKey',
    '_getLocalSivantsNodeId',
    '_provisionNodeApiKey',
    '_provisionTunnel',
    '_clearSivantsProvisioningError',
    'orbitStartupLog',
    'formatNodeProvisionAttemptLog',
    '_restartServerRelay',
    '_persistSivantsProvisioningError',
    'buildNodeProvisioningDiagnostic',
    'createNodeProvisioningFailure',
    'SIVANTS_API',
    `return (${handlerSource});`,
  );

  const handler = factory(
    0,
    async key => (key === 'sivants-jwt' ? 'jwt-private-value' : null),
    async () => 'node-6158',
    async () => calls.push(['api-key-stored']),
    async () => {
      calls.push(['tunnel-attempt']);
      if (fail) {
        throw createNodeProvisioningFailure('/network/provision returned 500', {
          status: 500,
          responseBody: JSON.stringify({ error: `failure-${failureNumber + 1}`, token: 'do-not-store-me' }),
          endpoint: 'https://api.sivants.test/network/provision?node_id=node-6158',
          nodeId: 'node-6158',
        });
      }
    },
    async () => {
      calls.push(['clear-error']);
      storedError = null;
    },
    message => logs.push(message),
    formatNodeProvisionAttemptLog,
    async () => calls.push(['restart-relay']),
    persist,
    buildNodeProvisioningDiagnostic,
    createNodeProvisioningFailure,
    'https://api.sivants.test',
  );

  return {
    handler,
    calls,
    logs,
    getStoredError: () => storedError,
  };
}

test('diagnostic retains status, body, endpoint, node and timestamp while redacting secrets', () => {
  const failure = createNodeProvisioningFailure('/network/provision returned 502', {
    status: 502,
    responseBody: JSON.stringify({ message: 'per-node record rejected', api_key: 'key-private', nested: { bearer: 'token-private' } }),
    endpoint: 'https://api.sivants.test/network/provision?node_id=node-6158&token=query-private',
    nodeId: 'node-6158',
  });
  const record = buildNodeProvisioningDiagnostic(failure, { timestamp: '2026-08-09T01:02:03.000Z' });

  assert.equal(record.status, 502);
  assert.match(record.responseBody, /per-node record rejected/);
  assert.doesNotMatch(JSON.stringify(record), /key-private|token-private|query-private/);
  assert.match(record.endpoint, /node_id=node-6158/);
  assert.match(record.endpoint, /token=%5BREDACTED%5D/);
  assert.equal(record.nodeId, 'node-6158');
  assert.equal(record.timestamp, '2026-08-09T01:02:03.000Z');
  assert.match(record.detail, /HTTP status: 502[\s\S]*Response:.*per-node record rejected[\s\S]*Timestamp: 2026-08-09T01:02:03.000Z/);
});

test('diagnostic bodies are bounded and distinct failure types stay distinct', () => {
  const timeout = buildNodeProvisioningDiagnostic(new Error('The operation timed out'), {
    endpoint: 'https://api.sivants.test/network/provision',
    nodeId: 'node-6158',
    responseBody: `timeout ${'x'.repeat(5_000)}`,
    timestamp: 'timeout-at',
  });
  const unauthorized = buildNodeProvisioningDiagnostic(createNodeProvisioningFailure('Unauthorized', {
    status: 401,
    responseBody: 'invalid account token',
    endpoint: 'https://api.sivants.test/network/provision',
    nodeId: 'node-6158',
  }), { timestamp: 'unauthorized-at' });

  assert.equal(timeout.status, 0);
  assert.match(timeout.responseBody, /\[truncated\]$/);
  assert.ok(timeout.responseBody.length < 2_100);
  assert.equal(unauthorized.status, 401);
  assert.notEqual(timeout.detail, unauthorized.detail);
});

test('stored detail survives normalization verbatim', () => {
  const detail = 'HTTP status: 500\nResponse: exact upstream failure\nTimestamp: exact-time';
  const normalized = normalizeStoredNodeProvisioningDiagnostic(JSON.stringify({ detail, message: 'failure', status: 500 }));
  assert.equal(normalized.detail, detail);
});

test('failed retry overwrites the previous diagnostic without ever clearing it and logs once', async () => {
  const harness = createRetryHarness({ fail: true });
  const result = await harness.handler();

  assert.equal(result.ok, false);
  assert.equal(harness.calls.some(([name]) => name === 'clear-error'), false);
  assert.notEqual(harness.getStoredError(), null);
  assert.doesNotMatch(harness.getStoredError(), /PREVIOUS DIAGNOSTIC|do-not-store-me/);
  assert.match(result.provisioningError.detail, /failure-1/);
  const attemptLogs = harness.logs.filter(line => line.startsWith('[sivants] node-provision attempt='));
  assert.equal(attemptLogs.length, 1);
  assert.match(attemptLogs[0], /attempt=1 result=failure status=500/);
});

test('successful retry stores the API key before clearing the old diagnostic', async () => {
  const harness = createRetryHarness();
  const result = await harness.handler();

  assert.equal(result.ok, true);
  assert.ok(harness.calls.findIndex(([name]) => name === 'api-key-stored') < harness.calls.findIndex(([name]) => name === 'clear-error'));
  assert.equal(harness.getStoredError(), null);
  const attemptLogs = harness.logs.filter(line => line.startsWith('[sivants] node-provision attempt='));
  assert.equal(attemptLogs.length, 1);
  assert.match(attemptLogs[0], /attempt=1 result=success status=ok/);
});

test('each failed retry replaces the displayed diagnostic and emits one outcome line', async () => {
  const harness = createRetryHarness({ fail: true });
  const first = await harness.handler();
  const second = await harness.handler();

  assert.match(first.provisioningError.detail, /failure-1/);
  assert.match(second.provisioningError.detail, /failure-2/);
  assert.notEqual(first.provisioningError.timestamp, second.provisioningError.timestamp);
  assert.equal(harness.logs.filter(line => line.startsWith('[sivants] node-provision attempt=')).length, 2);
  assert.match(harness.logs.at(-1), /attempt=2 result=failure status=500/);
});

test('Settings preserves the stored detail verbatim and wires it into the local machine row', () => {
  const detailFunction = extractFunction(dashboardSource, 'function _sivantsProvisioningDetail(');
  const detail = 'HTTP status: 502\nResponse: exact body\nTimestamp: exact-time';
  const readDetail = new Function(
    `let _sivantsProvisioningError = ${JSON.stringify({ detail })}; ${detailFunction}; return _sivantsProvisioningDetail;`,
  )();

  assert.equal(readDetail(), detail);
  assert.match(dashboardSource, /const error = actionError \|\| \(isSelf \? _sivantsProvisioningDetail\(\) : ''\);/);
  assert.match(dashboardSource, /data-sivants-provisioning-detail=/);
  assert.match(dashboardSource, /white-space:pre-wrap/);
  assert.doesNotMatch(extractFunction(dashboardSource, 'async function sivantsSetPrimaryNode('), /userSafeErrorMessage/);
  assert.doesNotMatch(extractFunction(dashboardSource, 'async function sivantsRetryProvisioning('), /userSafeErrorMessage/);
  assert.doesNotMatch(dashboardSource, /onclick="sivantsDismissProvisioningError\(\)"/);
});

test('no dismiss path can delete the only provisioning diagnostic', () => {
  const dismissHandler = extractIpcHandler('sivants:dismissProvisioningError');
  assert.doesNotMatch(dismissHandler, /_setSivantsVaultKey|_clearSivantsProvisioningError/);
  assert.match(dismissHandler, /preserved: true/);
  const rollbackKeys = mainSource.slice(
    mainSource.indexOf('const SIVANTS_OAUTH_VAULT_KEYS = ['),
    mainSource.indexOf('];', mainSource.indexOf('const SIVANTS_OAUTH_VAULT_KEYS = [')) + 2,
  );
  assert.doesNotMatch(rollbackKeys, /provisioning-error/i);
});

test('Settings synthesizes the local machine row when provisioning prevents the roster load', () => {
  const applyFunction = extractFunction(dashboardSource, 'function _sivantsApplyNodesResult(');
  const harness = new Function(`
    let _sivantsAccountNodes = [];
    let _sivantsLocalNodeId = '';
    let _sivantsNodesError = '';
    let _sivantsProvisioningError = null;
    ${applyFunction}
    return {
      apply: _sivantsApplyNodesResult,
      state: () => ({ _sivantsAccountNodes, _sivantsLocalNodeId, _sivantsNodesError, _sivantsProvisioningError }),
    };
  `)();
  const stored = { detail: 'HTTP status: 500\nResponse: upstream failure' };
  harness.apply({ ok: false, error: 'No Sivants API key in vault', nodes: [], localNodeId: 'node-6158', provisioningError: stored });
  const state = harness.state();

  assert.equal(state._sivantsNodesError, '');
  assert.equal(state._sivantsAccountNodes.length, 1);
  assert.equal(state._sivantsAccountNodes[0].node_id, 'node-6158');
  assert.equal(state._sivantsProvisioningError.detail, stored.detail);
});

test('redaction helpers do not leak bearer credentials in logs or endpoints', () => {
  const diagnostic = {
    status: 500,
    endpoint: sanitizeNodeProvisioningEndpoint('https://api.sivants.test/network/secret?token=query-private'),
    nodeId: 'node-6158',
    message: redactNodeProvisioningText('Authorization: Bearer header-private'),
  };
  const line = formatNodeProvisionAttemptLog({ attempt: 4, result: 'failure', diagnostic });
  assert.doesNotMatch(line, /query-private|header-private/);
  assert.match(line, /^\[sivants\] node-provision attempt=4 result=failure status=500 /);
});
