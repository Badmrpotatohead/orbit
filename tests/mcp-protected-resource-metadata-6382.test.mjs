import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveProtectedResourceMetadata } from '../src/mcp-protected-resource-metadata.js';

const localMcpUrl = 'http://localhost:4853/mcp-v2';

test('tunneled metadata derives the resource from trusted forwarded headers', () => {
  const result = resolveProtectedResourceMetadata({
    req: { headers: {
      'x-orbit-tunneled': '1',
      'x-forwarded-host': '620063a76e8c8dd0.orbit.sivants.com',
      'x-forwarded-proto': 'https',
      host: 'localhost:4853',
    } },
    fallbackMcpUrl: localMcpUrl,
    isLocalRequest: false,
  });

  assert.equal(result.status, 200);
  assert.equal(result.mcpUrl, 'https://620063a76e8c8dd0.orbit.sivants.com/mcp-v2');
});

test('loopback metadata is absent because direct local MCP does not need OAuth', () => {
  const result = resolveProtectedResourceMetadata({
    req: { headers: { host: '127.0.0.1:4853' } },
    isLocalRequest: true,
  });

  assert.equal(result.status, 404);
  assert.equal(result.mcpUrl, null);
  assert.equal(result.reason, 'local_auth_not_required');
});

test('tunneled metadata without a non-loopback origin returns 503 and no localhost resource', () => {
  const result = resolveProtectedResourceMetadata({
    req: { headers: {
      'x-orbit-tunneled': '1',
      host: 'localhost:4853',
    } },
    fallbackMcpUrl: localMcpUrl,
    isLocalRequest: false,
  });

  assert.equal(result.status, 503);
  assert.equal(result.mcpUrl, null);
});

test('tunneled metadata rejects IPv6 loopback origins too', () => {
  const result = resolveProtectedResourceMetadata({
    req: { headers: {
      'x-orbit-tunneled': '1',
      'x-forwarded-host': '[::1]:4853',
      'x-forwarded-proto': 'https',
    } },
    fallbackMcpUrl: localMcpUrl,
    isLocalRequest: false,
  });

  assert.equal(result.status, 503);
  assert.equal(result.mcpUrl, null);
});
