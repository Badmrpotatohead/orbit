import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildNodeProvisioningDiagnostic,
  createNodeProvisioningFailure,
} from '../src/node-provisioning-diagnostics.js';

const mainSource = readFileSync(resolve(import.meta.dirname, '..', 'electron', 'main.js'), 'utf8');

function loadProvisionTunnel({ nodeId = null, responseStatus = 503, responseBody = '', fetchError = null } = {}) {
  const start = mainSource.indexOf('async function _provisionTunnel(');
  const end = mainSource.indexOf('// ── OAuth localhost callback handler', start);
  assert.notEqual(start, -1, 'missing _provisionTunnel');
  assert.notEqual(end, -1, 'missing _provisionTunnel end marker');

  const functionSource = mainSource
    .slice(start, end)
    .replace(
      "const { loadConfig, saveConfig } = await import('../src/config.js');",
      'const loadConfig = injectedLoadConfig; const saveConfig = injectedSaveConfig;',
    )
    .replace(
      "const { getSivantsNodeId } = await import('../src/multi-node.js');",
      'const getSivantsNodeId = injectedGetSivantsNodeId;',
    );

  const fetchCalls = [];
  const logs = [];
  const provisioningErrors = [];
  const loadConfig = () => ({ tunnel: null });
  const saveConfig = () => undefined;
  const getSivantsNodeId = () => nodeId;
  const fetch = async (...args) => {
    fetchCalls.push(args);
    if (fetchError) throw fetchError;
    return {
      ok: false,
      status: responseStatus,
      text: async () => responseBody,
    };
  };
  const orbitStartupLog = message => logs.push(message);
  const persistSivantsProvisioningError = async (error, details) => {
    const diagnostic = buildNodeProvisioningDiagnostic(error, {
      ...details,
      timestamp: '2026-08-09T00:00:00.000Z',
    });
    error.provisioningDiagnostic = diagnostic;
    provisioningErrors.push(diagnostic);
    return diagnostic;
  };

  const factory = new Function(
    'fetch',
    'injectedLoadConfig',
    'injectedSaveConfig',
    'injectedGetSivantsNodeId',
    'orbitStartupLog',
    'SIVANTS_API',
    'createNodeProvisioningFailure',
    '_persistSivantsProvisioningError',
    'buildNodeProvisioningDiagnostic',
    `return (${functionSource.trim()});`,
  );

  return {
    provisionTunnel: factory(
      fetch,
      loadConfig,
      saveConfig,
      getSivantsNodeId,
      orbitStartupLog,
      'https://api.sivants.test',
      createNodeProvisioningFailure,
      persistSivantsProvisioningError,
      buildNodeProvisioningDiagnostic,
    ),
    fetchCalls,
    logs,
    provisioningErrors,
  };
}

test('network provisioning blocks before fetch when node ID is unresolved', async () => {
  const harness = loadProvisionTunnel();

  await harness.provisionTunnel('jwt', {}, { failClosed: false });

  assert.equal(harness.fetchCalls.length, 0);
  assert.match(harness.logs.join('\n'), /blocked.*node ID.*ensureSivantsNodeId/i);
});

test('fail-closed network provisioning throws before fetch when node ID is unresolved', async () => {
  const harness = loadProvisionTunnel();

  await assert.rejects(
    harness.provisionTunnel('jwt', {}, { failClosed: true }),
    /node ID.*ensureSivantsNodeId/i,
  );

  assert.equal(harness.fetchCalls.length, 0);
});

test('network provisioning always scopes the request to the resolved node ID', async () => {
  const nodeId = '11111111-1111-4111-8111-111111111111';
  const harness = loadProvisionTunnel({ nodeId });

  await harness.provisionTunnel('jwt', {}, { failClosed: false });

  assert.equal(harness.fetchCalls.length, 1);
  const requestUrl = new URL(harness.fetchCalls[0][0]);
  assert.equal(requestUrl.pathname, '/network/provision');
  assert.equal(requestUrl.searchParams.get('node_id'), nodeId);
});

test('failed network provisioning persists status, body, endpoint, node and timestamp', async () => {
  const nodeId = '11111111-1111-4111-8111-111111111111';
  const harness = loadProvisionTunnel({
    nodeId,
    responseStatus: 500,
    responseBody: JSON.stringify({ error: 'upstream per-node record rejected', token: 'private-token' }),
  });

  const result = await harness.provisionTunnel('jwt', {}, { failClosed: false });

  assert.equal(result.ok, false);
  assert.equal(harness.provisioningErrors.length, 1);
  const [record] = harness.provisioningErrors;
  assert.equal(record.status, 500);
  assert.match(record.responseBody, /upstream per-node record rejected/);
  assert.doesNotMatch(JSON.stringify(record), /private-token/);
  assert.match(record.endpoint, /\/network\/provision\?node_id=/);
  assert.equal(record.nodeId, nodeId);
  assert.equal(record.timestamp, '2026-08-09T00:00:00.000Z');
  assert.match(record.detail, /HTTP status: 500/);
});

test('network timeout persists a distinct status-zero diagnostic instead of clearing the prior error', async () => {
  const nodeId = '11111111-1111-4111-8111-111111111111';
  const timeout = new Error('The operation timed out');
  timeout.name = 'TimeoutError';
  const harness = loadProvisionTunnel({ nodeId, fetchError: timeout });

  const result = await harness.provisionTunnel('jwt', {}, { failClosed: false });

  assert.equal(result.ok, false);
  assert.equal(harness.provisioningErrors.length, 1);
  const [record] = harness.provisioningErrors;
  assert.equal(record.status, 0);
  assert.match(record.message, /timed out/);
  assert.match(record.endpoint, /\/network\/provision\?node_id=/);
  assert.equal(record.nodeId, nodeId);
});
