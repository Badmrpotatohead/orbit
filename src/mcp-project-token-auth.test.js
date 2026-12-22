import test from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';

import {
  ORBIT_SELF_MCP_READ_ONLY_TOOLS,
  buildSelfReferentialOrbitMcpHeaders,
} from './orbit-mcp-access.js';
import {
  filterMcpToolsForAuthorization,
  isMcpToolAllowedForAuthorization,
  resolveEffectiveMcpProjectSlug,
  resolveMcpRequestAuthorization,
  shouldBypassMcpV2BearerAuth,
  validateMcpV2HashedBearer,
} from './mcp-project-auth.js';

const WRITE_TOOLS = ['orbit_write_file', 'orbit_vault_set', 'orbit_queue_prompt'];
const ALL_TOOLS = [
  ...[...ORBIT_SELF_MCP_READ_ONLY_TOOLS].map(name => ({ name })),
  ...WRITE_TOOLS.map(name => ({ name })),
];

function tokenEntry(scope, project) {
  return {
    id: `tok_${project}`,
    prefix: `tok_${project}`.slice(0, 12),
    scope,
    project,
  };
}

test('orbit readonly bearer governs tools regardless of spoofed or absent identity headers', () => {
  const entry = tokenEntry('project:orbit:readonly', 'orbit');
  const headerVariants = [
    {},
    {
      'x-orbit-agent-mcp-scope': 'full',
      'x-orbit-agent-project': 'hereforit',
    },
    buildSelfReferentialOrbitMcpHeaders(),
  ];

  for (const headers of headerVariants) {
    const authorization = resolveMcpRequestAuthorization({
      tokenEntry: entry,
      bearerPresented: true,
      bearerValidated: true,
      headers,
    });
    const listed = filterMcpToolsForAuthorization(ALL_TOOLS, authorization);
    assert.equal(authorization.authority, 'project-agent');
    assert.equal(authorization.credentialKind, 'project-token-readonly');
    assert.equal(authorization.requestedProject, 'orbit');
    assert.equal(listed.length, ORBIT_SELF_MCP_READ_ONLY_TOOLS.size);
    for (const writeTool of WRITE_TOOLS) {
      assert.equal(listed.some(tool => tool.name === writeTool), false);
      assert.equal(isMcpToolAllowedForAuthorization(writeTool, authorization), false);
    }
  }
});

test('full project bearer ignores spoofed self-referential readonly headers', () => {
  const authorization = resolveMcpRequestAuthorization({
    tokenEntry: tokenEntry('project:hereforit', 'hereforit'),
    bearerPresented: true,
    bearerValidated: true,
    headers: buildSelfReferentialOrbitMcpHeaders(),
  });

  assert.equal(authorization.authority, 'project-agent');
  assert.equal(authorization.requestedProject, 'hereforit');
  assert.deepEqual(filterMcpToolsForAuthorization(ALL_TOOLS, authorization), ALL_TOOLS);
  assert.equal(isMcpToolAllowedForAuthorization('orbit_write_file', authorization), true);
});

test('tokenless loopback is anonymous while valid cooperative headers stay self-read-only', () => {
  const broadTrust = resolveMcpRequestAuthorization({ headers: {}, isSocketLocal: true });
  assert.equal(broadTrust.authority, 'loopback-anonymous');

  const cooperative = resolveMcpRequestAuthorization({ headers: buildSelfReferentialOrbitMcpHeaders() });
  assert.equal(cooperative.authority, 'self-referential-read-only');
});

test('loopback project header resolves to project-agent authority', () => {
  const authorization = resolveMcpRequestAuthorization({
    headers: { 'x-orbit-project': 'fixture' },
    isSocketLocal: true,
    isTunneled: false,
  });
  assert.equal(authorization.authority, 'project-agent');
  assert.equal(authorization.credentialKind, 'loopback-project-header');
  assert.equal(authorization.requestedProject, 'fixture');
});

test('validated bearer without credential identity does not fall through to cooperative headers', () => {
  const authorization = resolveMcpRequestAuthorization({
    bearerPresented: true,
    bearerValidated: true,
    tokenEntry: null,
    headers: buildSelfReferentialOrbitMcpHeaders(),
  });

  assert.equal(authorization.authority, 'unauthenticated');
  assert.equal(filterMcpToolsForAuthorization(ALL_TOOLS, authorization).length, 0);
});

test('authenticated projectSlug overrides caller-supplied tool project arguments', () => {
  const authorization = resolveMcpRequestAuthorization({
    tokenEntry: tokenEntry('project:orbit:readonly', 'orbit'),
    bearerPresented: true,
    bearerValidated: true,
  });
  const effective = resolveEffectiveMcpProjectSlug(
    { project: 'hereforit', projectSlug: 'spoofed' },
    { authorization },
  );
  assert.equal(effective, 'orbit');
});

test('invalid and expired presented bearers map to 401 instead of loopback trust', async () => {
  const expiredToken = 'tok_expired_auth_probe';
  const config = {
    tokens: [{
      id: 'tok_expired_probe',
      prefix: expiredToken.slice(0, 12),
      hash: await bcrypt.hash(expiredToken, 10),
      scope: 'project:orbit:readonly',
      expiresAt: '2026-01-01T00:00:00.000Z',
    }],
  };

  assert.equal((await validateMcpV2HashedBearer(config, 'tok_invalid_probe')).httpStatus, 401);
  assert.equal((await validateMcpV2HashedBearer(config, expiredToken)).httpStatus, 401);
  assert.equal(shouldBypassMcpV2BearerAuth({ hasBearer: true, isLocal: true, isTunneled: false }), false);
});

test('tokenless loopback bypass is preserved while tunneled requests remain challenged', () => {
  assert.equal(shouldBypassMcpV2BearerAuth({ hasBearer: false, isLocal: true, isTunneled: false }), true);
  assert.equal(shouldBypassMcpV2BearerAuth({ hasBearer: false, isLocal: true, isTunneled: true }), false);
  assert.equal(shouldBypassMcpV2BearerAuth({ hasBearer: false, isLocal: false, isTunneled: false }), false);
});
