import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  LOOPBACK_ANONYMOUS_TOOL_NAMES,
  filterMcpToolsForAuthorization,
  isMcpToolAllowedForAuthorization,
  isLocalMcpOperatorRecoveryAllowed,
  resolveMcpSessionAuthority,
} from '../src/mcp-project-auth.js';
import { readCanonicalNodeOwnership } from '../src/node-ownership.js';
import {
  EFFECT_HOST_SENSITIVE_READ,
  EFFECT_PROJECT_WRITE,
  EFFECT_READ,
  classifyMcpCommandEffect,
} from '../src/mcp-command-effects.js';
import { buildForwardedMcpCredential } from '../src/mcp-connector-identity.js';

const projectToken = (scope = 'project:orbit') => ({ id: 'tok_project', prefix: 'tok_project', scope });
const operatorToken = () => ({ id: 'tok_operator', prefix: 'tok_operator', scope: 'full' });
const selfHeaders = {
  'x-orbit-agent-mcp-scope': 'read-only',
  'x-orbit-agent-project': 'orbit',
};

test('#8351 recovery accepts only validated local node tokens and refuses every weaker request context', () => {
  const entry = {...operatorToken(),hash:'synthetic-server-validated-hash'};
  const config={tokens:[entry]};
  const authorization=resolveMcpSessionAuthority({tokenEntry:entry,bearerPresented:true,bearerValidated:true});
  const context={authorization,authenticatedTokenId:entry.id,authenticatedScope:'full',isSocketLocal:true,isTunneled:false,unauthenticatedDevBypass:false};
  assert.equal(isLocalMcpOperatorRecoveryAllowed(config,context),true);
  for (const override of [
    {isSocketLocal:false},{isTunneled:true},{isTunneled:undefined},{unauthenticatedDevBypass:true},{isForwarded:true},
    {authenticatedTokenId:null},{authenticatedTokenId:'foreign'},{authenticatedScope:'project:orbit'},
    {authorization:{...authorization,credentialKind:'operator-jwt',accountId:'owner'}},
    {authorization:resolveMcpSessionAuthority({isSocketLocal:true})},
    {authorization:resolveMcpSessionAuthority({tokenEntry:projectToken(),bearerPresented:true,bearerValidated:true})},
  ]) assert.equal(isLocalMcpOperatorRecoveryAllowed(config,{...context,...override}),false,JSON.stringify(override));
  assert.equal(isLocalMcpOperatorRecoveryAllowed(config,context,{origin:'relay'}),false);
  entry.revokedAt='2026-01-01T00:00:00Z';
  assert.equal(isLocalMcpOperatorRecoveryAllowed(config,context),false);
});

test('session authority resolver covers all six outcomes and strict precedence', () => {
  const ownership = { accountId: 'acct-owner', nodeId: 'node-a' };
  const matrix = [
    {
      expected: 'operator',
      input: { tokenEntry: operatorToken(), bearerPresented: true, bearerValidated: true, ownership },
    },
    {
      expected: 'project-agent',
      input: { tokenEntry: projectToken(), bearerPresented: true, bearerValidated: true, headers: selfHeaders, ownership },
    },
    {
      expected: 'self-referential-read-only',
      input: { headers: selfHeaders, isSocketLocal: false, isTunneled: true, ownership },
    },
    {
      expected: 'loopback-anonymous',
      input: { headers: {}, isSocketLocal: true, isTunneled: false, ownership },
    },
    {
      expected: 'unauthenticated',
      input: { headers: {}, isSocketLocal: false, isTunneled: true, ownership },
    },
    {
      expected: 'unauthenticated',
      input: { bearerPresented: true, bearerValidated: false, headers: { 'x-orbit-project': 'orbit' }, isSocketLocal: true, ownership },
    },
  ];

  for (const row of matrix) {
    assert.equal(resolveMcpSessionAuthority(row.input).authority, row.expected);
  }
});

test('operator identity is transport-independent and account-bound', () => {
  const ownership = { accountId: 'acct-owner', nodeId: 'node-a' };
  const tunneled = resolveMcpSessionAuthority({
    tokenEntry: operatorToken(), bearerPresented: true, bearerValidated: true,
    isSocketLocal: false, isTunneled: true, ownership,
  });
  assert.equal(tunneled.authority, 'operator');

  const wrongAccount = resolveMcpSessionAuthority({
    bearerPresented: true,
    bearerValidated: true,
    jwtClaims: { accountId: 'acct-other' },
    requestedProject: 'unknown-project',
    ownership,
  });
  assert.deepEqual(wrongAccount, {
    authority: 'unauthenticated',
    credentialKind: 'operator-jwt',
    accountId: 'acct-other',
    requestedProject: 'unknown-project',
    reason: 'account mismatch',
  });
});

test('bad explicit credentials never recover through loopback or cooperative headers', () => {
  const resolved = resolveMcpSessionAuthority({
    bearerPresented: true,
    bearerValidated: false,
    headers: { ...selfHeaders, 'x-orbit-project': 'orbit' },
    isSocketLocal: true,
    isTunneled: false,
  });
  assert.equal(resolved.authority, 'unauthenticated');
  assert.match(resolved.reason, /invalid/i);
});

test('trusted untunneled loopback project header is project-agent and tunneled header is not', () => {
  assert.equal(resolveMcpSessionAuthority({
    headers: { 'x-orbit-project': 'orbit' }, isSocketLocal: true, isTunneled: false,
  }).authority, 'project-agent');
  assert.equal(resolveMcpSessionAuthority({
    headers: { 'x-orbit-project': 'orbit' }, isSocketLocal: true, isTunneled: true,
  }).authority, 'unauthenticated');
});

test('unknown project is carried as data without downgrading operator authority', () => {
  const resolved = resolveMcpSessionAuthority({
    tokenEntry: operatorToken(), bearerPresented: true, bearerValidated: true,
    requestedProject: 'not-registered', ownership: { accountId: 'acct-owner', nodeId: 'node-a' },
  });
  assert.equal(resolved.authority, 'operator');
  assert.equal(resolved.requestedProject, 'not-registered');
});

test('loopback anonymous has an explicit narrow tool surface', () => {
  const authorization = resolveMcpSessionAuthority({ isSocketLocal: true, isTunneled: false });
  const tools = [...LOOPBACK_ANONYMOUS_TOOL_NAMES, 'orbit_queue_prompt', 'orbit_vault_get'].map(name => ({ name }));
  assert.deepEqual(filterMcpToolsForAuthorization(tools, authorization).map(tool => tool.name), [...LOOPBACK_ANONYMOUS_TOOL_NAMES]);
  assert.equal(isMcpToolAllowedForAuthorization('orbit_queue_prompt', authorization), false);
});

test('canonical ownership accessor rereads persisted node registration after transfer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-owner-'));
  const configFile = join(dir, 'config.json');
  try {
    writeFileSync(configFile, JSON.stringify({ tunnel: { accountId: 'acct-a', nodeId: 'node-a' } }));
    assert.deepEqual(readCanonicalNodeOwnership({ configFile }), { accountId: 'acct-a', nodeId: 'node-a' });
    writeFileSync(configFile, JSON.stringify({ tunnel: { accountId: 'acct-b', nodeId: 'node-a' } }));
    assert.deepEqual(readCanonicalNodeOwnership({ configFile }), { accountId: 'acct-b', nodeId: 'node-a' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('command effect classifier never treats Node scripts as reads', () => {
  const projectRoot = 'C:\\projects\\orbit';
  const orbitRoot = 'C:\\Users\\tester\\.orbit';
  const cases = [
    ['git status', projectRoot, EFFECT_READ],
    ['rg authority src', projectRoot, EFFECT_READ],
    ['cat README.md', projectRoot, EFFECT_READ],
    ['ls', projectRoot, EFFECT_READ],
    ['pwd', projectRoot, EFFECT_READ],
    ['echo hello', projectRoot, EFFECT_READ],
    ['cat .\\src\\mcp-server.js', projectRoot, EFFECT_READ],
    ['cat ..\\outside.txt', projectRoot, EFFECT_HOST_SENSITIVE_READ],
    ['cat C:\\Users\\tester\\secret.txt', projectRoot, EFFECT_HOST_SENSITIVE_READ],
    ['powershell -Command "Get-Content README.md"', projectRoot, EFFECT_READ],
    ['powershell -Command "Get-Content C:\\Users\\tester\\secret.txt"', projectRoot, EFFECT_HOST_SENSITIVE_READ],
    ['powershell -Command "Get-Content $env:USERPROFILE\\.orbit\\config.json"', projectRoot, EFFECT_HOST_SENSITIVE_READ],
    ['node -e "console.log(1)"', projectRoot, EFFECT_PROJECT_WRITE],
    ['node scripts/probe.mjs', projectRoot, EFFECT_PROJECT_WRITE],
    ['npm run test', projectRoot, EFFECT_PROJECT_WRITE],
    ['npm install', projectRoot, EFFECT_PROJECT_WRITE],
    ['git commit -m probe', projectRoot, EFFECT_PROJECT_WRITE],
    ['powershell -Command "Get-Content logs/server.log"', orbitRoot, EFFECT_HOST_SENSITIVE_READ],
  ];
  for (const [command, cwd, expected] of cases) {
    assert.equal(classifyMcpCommandEffect(command, { cwd, projectRoot, orbitRoot, platform: 'win32' }).effect, expected, command);
  }
});

test('connector forwards credential for target resolution and never trusts a claimed authority', () => {
  const forwarded = buildForwardedMcpCredential({ authorization: 'Bearer original-token', 'x-orbit-authority': 'operator' });
  assert.deepEqual(forwarded, {
    authorization: 'Bearer original-token',
  });
  const targetAuthorization = resolveMcpSessionAuthority({
    tokenEntry: operatorToken(),
    bearerPresented: Boolean(forwarded.authorization),
    bearerValidated: true,
    headers: forwarded,
    isSocketLocal: false,
    isTunneled: true,
  });
  assert.equal(targetAuthorization.authority, 'operator');
  assert.deepEqual(buildForwardedMcpCredential({ 'x-orbit-authority': 'operator' }), {});
  assert.equal(resolveMcpSessionAuthority({
    headers: buildForwardedMcpCredential({ 'x-orbit-authority': 'operator' }),
    isSocketLocal: false,
    isTunneled: true,
  }).authority, 'unauthenticated');
});
