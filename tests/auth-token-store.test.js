import test from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import {
  buildProjectTokenScope,
  createHashedTokenEntry,
  getTokenPrefix,
  issueLocalMcpToken,
  issueProjectScopedToken,
  LOCAL_MCP_TOKEN_SCOPE,
  migrateLegacyConfigTokenToHashedStore,
  parseProjectTokenScope,
  validateHashedToken,
} from '../src/auth-token-store.js';

test('legacy config.token migrates to hashed store and remains valid', async () => {
  const legacyToken = 'legacy-short';
  const config = { token: legacyToken, tokens: [] };
  const saves = [];
  const logs = [];

  const result = await migrateLegacyConfigTokenToHashedStore(config, {
    saveConfig: cfg => saves.push(structuredClone(cfg)),
    log: msg => logs.push(msg),
  });

  assert.equal(result.migrated, true);
  assert.equal(Object.prototype.hasOwnProperty.call(config, 'token'), false);
  assert.equal(config.tokens.length, 1);
  assert.equal(config.tokens[0].prefix, getTokenPrefix(legacyToken));
  assert.equal(await bcrypt.compare(legacyToken, config.tokens[0].hash), true);
  assert.equal(logs[0], '[auth-migration] legacy token migrated to hashed store');
  assert.equal(Object.prototype.hasOwnProperty.call(saves[0], 'token'), false);

  const auth = await validateHashedToken(config, legacyToken);
  assert.equal(auth.ok, true);
});

test('legacy migration handles tokens shorter than the stored prefix length', async () => {
  const legacyToken = 'short';
  const config = { token: legacyToken };

  await migrateLegacyConfigTokenToHashedStore(config);

  assert.equal(config.tokens[0].prefix, legacyToken);
  const auth = await validateHashedToken(config, legacyToken);
  assert.equal(auth.ok, true);
});

test('plaintext config.token without a hashed entry is rejected', async () => {
  const result = await validateHashedToken({ token: 'legacy-only', tokens: [] }, 'legacy-only');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'invalid');
});

test('existing tok_ hashed tokens continue to validate', async () => {
  const token = 'tok_existing1234567890';
  const hash = await bcrypt.hash(token, 10);
  const config = {
    tokens: [{
      id: 'tok_existing',
      prefix: getTokenPrefix(token),
      hash,
      label: 'Primary',
      scope: 'full',
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    }],
  };

  const result = await validateHashedToken(config, token);
  assert.equal(result.ok, true);
  assert.equal(result.entry.id, 'tok_existing');
});

test('project-scoped token issuance is idempotent and persists hash-only metadata', async () => {
  const config = { tokens: [] };
  const saves = [];
  const first = await issueProjectScopedToken(config, {
    projectSlug: 'hereforit',
    saveConfig: cfg => saves.push(structuredClone(cfg)),
  });
  const second = await issueProjectScopedToken(config, {
    projectSlug: 'hereforit',
    saveConfig: cfg => saves.push(structuredClone(cfg)),
  });

  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.token, first.token);
  assert.deepEqual(second.metadata, first.metadata);
  assert.equal(config.tokens.length, 1);
  assert.equal(saves.length, 1);
  assert.equal(config.tokens[0].scope, 'project:hereforit');
  assert.equal(Object.prototype.hasOwnProperty.call(config.tokens[0], 'token'), false);
  assert.equal(JSON.stringify(saves[0]).includes(first.token), false);
  assert.equal(await bcrypt.compare(first.token, config.tokens[0].hash), true);
});

test('orbit project tokens use the frozen readonly scope shape', async () => {
  const scope = buildProjectTokenScope('Orbit', { readonly: true });
  assert.equal(scope, 'project:orbit:readonly');
  assert.deepEqual(parseProjectTokenScope(scope), {
    projectSlug: 'orbit',
    readonly: true,
    scope: 'project:orbit:readonly',
  });
});

test('expired hashed tokens are rejected', async () => {
  const token = 'tok_expired1234567890';
  const config = {
    tokens: [{
      id: 'tok_expired',
      prefix: getTokenPrefix(token),
      hash: await bcrypt.hash(token, 10),
      label: 'Expired project token',
      scope: 'project:orbit:readonly',
      createdAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-01-02T00:00:00.000Z',
    }],
  };

  const result = await validateHashedToken(config, token);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'invalid');
});

test('local MCP token issuance is hashed, tok_-shaped, and not project-scoped', async () => {
  const config = { tokens: [] };
  const saves = [];
  const first = await issueLocalMcpToken(config, {
    saveConfig: cfg => saves.push(structuredClone(cfg)),
  });
  const second = await issueLocalMcpToken(config, {
    saveConfig: cfg => saves.push(structuredClone(cfg)),
  });

  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(String(first.token).startsWith('tok_'), true);
  assert.equal(second.token, first.token);
  assert.equal(config.tokens.length, 1);
  assert.equal(config.tokens[0].scope, LOCAL_MCP_TOKEN_SCOPE);
  assert.equal(parseProjectTokenScope(config.tokens[0].scope), null);
  assert.equal(Object.prototype.hasOwnProperty.call(config.tokens[0], 'token'), false);
  assert.equal(JSON.stringify(saves[0]).includes(first.token), false);
  assert.equal(await bcrypt.compare(first.token, config.tokens[0].hash), true);
  assert.equal((await validateHashedToken(config, first.token)).ok, true);
});

test('near-expiry cached local MCP tokens are refreshed before reuse', async () => {
  const config = { tokens: [] };
  const first = await issueLocalMcpToken(config);
  config.tokens[0].expiresAt = new Date(Date.now() + 60_000).toISOString();

  const refreshed = await issueLocalMcpToken(config);

  assert.equal(refreshed.created, true);
  assert.notEqual(refreshed.token, first.token);
  assert.equal(await bcrypt.compare(refreshed.token, config.tokens.at(-1).hash), true);
  assert.equal(await bcrypt.compare(first.token, config.tokens.at(-1).hash), false);
});

test('local MCP token rotation replaces the previous hashed entry', async () => {
  const config = { tokens: [] };
  const first = await issueLocalMcpToken(config);
  const rotated = await issueLocalMcpToken(config, { rotate: true });

  assert.equal(rotated.created, true);
  assert.notEqual(rotated.token, first.token);
  assert.equal(config.tokens.length, 1);
  assert.equal(await bcrypt.compare(first.token, config.tokens[0].hash), false);
  assert.equal(await bcrypt.compare(rotated.token, config.tokens[0].hash), true);
});

test('#8351 cache matches its own later entry in an existing multiple-token registry', async () => {
  const lost = await createHashedTokenEntry({scope: LOCAL_MCP_TOKEN_SCOPE});
  const config = {tokens: [lost.entry]};
  const replacement = await issueLocalMcpToken(config);
  assert.equal(replacement.created, true);
  const warm = await issueLocalMcpToken(config);
  assert.equal(warm.created, false);
  assert.equal(warm.token, replacement.token);
  assert.equal(config.tokens.length, 2);
  console.log('issuance counts: cache loss with unavailable plaintext=1; subsequent warm refresh=0; existing older entries retained=1');
});

test('#8351 managed candidates require active node scope, fresh expiry and a matching server hash', async () => {
  for (const invalid of ['revoked', 'expired', 'near-expiry', 'project-scope', 'wrong-bearer']) {
    const issued = await createHashedTokenEntry({scope: invalid === 'project-scope' ? 'project:fixture' : LOCAL_MCP_TOKEN_SCOPE});
    if (invalid === 'revoked') issued.entry.revokedAt = '2026-01-01T00:00:00Z';
    if (invalid === 'expired') issued.entry.expiresAt = '2026-01-01T00:00:00Z';
    if (invalid === 'near-expiry') issued.entry.expiresAt = new Date(Date.now()+60000).toISOString();
    const config = {tokens:[issued.entry]};
    const result = await issueLocalMcpToken(config, {credentialCandidates:[invalid === 'wrong-bearer' ? `${issued.token}x` : issued.token]});
    assert.equal(result.created,true,invalid);
    assert.notEqual(result.token,issued.token,invalid);
    assert.equal(config.tokens.length,2,invalid);
    assert.equal((await issueLocalMcpToken(config)).created,false,invalid);
    console.log(`issuance counts: ${invalid} replacement=1; warm refresh=0`);
  }
  for (const scope of [LOCAL_MCP_TOKEN_SCOPE,'full']) {
    const issued = await createHashedTokenEntry({scope});
    const config = {tokens:[issued.entry]};
    const reused = await issueLocalMcpToken(config,{credentialCandidates:[issued.token]});
    assert.equal(reused.created,false);
    assert.equal(reused.token,issued.token);
    assert.equal(config.tokens.length,1);
    console.log(`issuance counts: eligible managed ${scope}=0`);
  }
});

test('#8351 concurrent issuance and rotation coalesce within each registry and preserve project scope', async () => {
  const config = {tokens:[]};
  const results = await Promise.all(Array.from({length:12},()=>issueLocalMcpToken(config)));
  assert.equal(new Set(results.map(row=>row.token)).size,1);
  assert.equal(config.tokens.length,1);
  const rotated = await Promise.all(Array.from({length:12},()=>issueLocalMcpToken(config,{rotate:true})));
  assert.equal(new Set(rotated.map(row=>row.token)).size,1);
  assert.notEqual(rotated[0].token,results[0].token);
  assert.equal(config.tokens.length,1);
  const separate = [{tokens:[]},{tokens:[]}];
  const issued = await Promise.all(separate.map(config=>issueLocalMcpToken(config)));
  assert.notEqual(issued[0].token,issued[1].token);
  const lost = await createHashedTokenEntry({scope:'project:continuity:readonly'});
  const scoped = {tokens:[lost.entry]};
  const first = await issueProjectScopedToken(scoped,{projectSlug:'continuity',readonly:true});
  const warm = await issueProjectScopedToken(scoped,{projectSlug:'continuity',readonly:true});
  assert.equal(warm.token,first.token);
  assert.equal(warm.metadata.scope,'project:continuity:readonly');
  console.log('issuance counts: concurrent initial=1; concurrent explicit rotation=1; project cache loss=1; project warm=0');
});
