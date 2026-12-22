import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  getDeploymentHealth,
  getDeploymentHealthErrorDetails,
  resolveDeployToken,
} from '../src/deploy.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const deploySource = readFileSync(resolve(__dirname, '../src/deploy.js'), 'utf8');
const dashboardSource = readFileSync(resolve(__dirname, '../src/dashboard.html'), 'utf8');

test('vercelDeploy returns deploymentId/state contract with BUILDING fallback state', () => {
  const contractKeys = /return\s*\{\s*success:\s*true,\s*deploymentId:\s*data\.id,[\s\S]*state:\s*'BUILDING'/;

  assert.match(deploySource, contractKeys);
  assert.doesNotMatch(deploySource, /return\s*\{[\s\S]*readyState:\s*data\.(?:readyState|state)/);
  assert.doesNotMatch(deploySource, /state:\s*'QUEUED'/);
});

test('dashboard consumes vercelDeploy deploymentId/state contract', () => {
  assert.match(
    dashboardSource,
    /ds\.vercelLatest\s*=\s*\{\s*id:\s*result\.deploymentId,\s*url:\s*result\.url,\s*state:\s*result\.state\s*\|\|\s*'BUILDING'\s*\}/
  );
  assert.doesNotMatch(dashboardSource, /ds\.vercelLatest\s*=\s*\{[^}]*id:\s*result\.id/);
  assert.doesNotMatch(dashboardSource, /readyState\s*\|\|\s*'QUEUED'/);
});

test('deployment health errors preserve distinct reason codes and messages', () => {
  assert.deepEqual(getDeploymentHealthErrorDetails({ code: 'RATE_LIMITED', message: 'too many' }), {
    status: 'degraded',
    reasonCode: 'RATE_LIMITED',
    message: 'Deploy API rate limited — status may be stale.',
  });

  assert.deepEqual(getDeploymentHealthErrorDetails({ code: 'NOT_FOUND', message: 'gone' }), {
    status: 'unknown',
    reasonCode: 'NOT_FOUND',
    message: 'Deployment not found — it may have been deleted or never created.',
  });

  assert.deepEqual(getDeploymentHealthErrorDetails({ code: 'API_ERROR', message: 'upstream 500' }), {
    status: 'unknown',
    reasonCode: 'API_ERROR',
    message: 'Deploy API error: upstream 500',
  });

  assert.deepEqual(getDeploymentHealthErrorDetails({ name: 'TimeoutError', message: 'timed out' }), {
    status: 'unknown',
    reasonCode: 'TIMEOUT',
    message: 'Deploy API timed out after 30s.',
  });

  assert.notDeepEqual(
    getDeploymentHealthErrorDetails({ code: 'RATE_LIMITED', message: 'too many' }),
    getDeploymentHealthErrorDetails({ code: 'NOT_FOUND', message: 'gone' })
  );
  assert.notDeepEqual(
    getDeploymentHealthErrorDetails({ name: 'TimeoutError', message: 'timed out' }),
    getDeploymentHealthErrorDetails({ code: 'AUTH_FAILED', message: 'invalid token' })
  );
});

test('deployment polling reads a warm vault without cloning it and cold fallback clones once', async () => {
  let authoritativeReads = 0;
  const warm = await resolveDeployToken(['vercel', 'VERCEL_TOKEN'], {
    allowCached: true,
    peek: name => name === 'VERCEL_TOKEN' ? 'warm-token' : null,
    read: async () => { authoritativeReads += 1; return null; },
  });
  assert.equal(warm, 'warm-token');
  assert.equal(authoritativeReads, 0);

  let cacheWarmed = false;
  const cold = await resolveDeployToken(['vercel', 'VERCEL_TOKEN'], {
    allowCached: true,
    read: async () => { authoritativeReads += 1; cacheWarmed = true; return null; },
    peek: name => cacheWarmed && name === 'VERCEL_TOKEN' ? 'legacy-token' : null,
  });
  assert.equal(cold, 'legacy-token');
  assert.equal(authoritativeReads, 1);
});

test('resolveDeployToken never falls back to sync getSecret — read defaults to the async libuv-derivation path', async () => {
  // The default `read` is getSecretAsync (see src/deploy.js), which routes a
  // cold-cache key derivation through vault-cipher.js's deriveKeyAsync
  // (crypto.scrypt on the threadpool) instead of scryptSync on the main
  // thread. This is a source-shape pin, not a functional stub swap, because
  // the whole point is what happens when NO read override is supplied.
  const { readFileSync } = await import('node:fs');
  const { resolve, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(resolve(__dirname, '../src/deploy.js'), 'utf8');
  assert.match(source, /read\s*=\s*getSecretAsync/);
  assert.doesNotMatch(source, /\bscryptSync\b/);
});

test('failed deployment health skips log retrieval unless diagnostics are requested', async () => {
  let logCalls = 0;
  const project = { vercelProjectId: 'project-1' };
  const latest = async () => ({ id: 'deploy-1', state: 'ERROR', url: null });
  const logs = async () => {
    logCalls += 1;
    return { logs: [{ text: 'Error: build failed' }] };
  };

  const polled = await getDeploymentHealth(project, { getVercelLatest: latest, getVercelLogs: logs });
  assert.equal(polled.status, 'failed');
  assert.equal(logCalls, 0);
  assert.equal(polled.fullLogs, undefined);

  const diagnostic = await getDeploymentHealth(project, {
    includeLogs: true,
    getVercelLatest: latest,
    getVercelLogs: logs,
  });
  assert.equal(logCalls, 1);
  assert.match(diagnostic.errorSnippet, /build failed/i);
  assert.match(diagnostic.fullLogs, /build failed/i);
});
