import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { maskSecurityText, readSecurityFile, relativeSecurityPath } from '../src/security/safety.js';

test('masks multiline PEM material and unknown quoted and unquoted credentials', () => {
  const privateKey = '-----BEGIN RSA PRIVATE KEY-----\nvery-secret-key-material\n-----END RSA PRIVATE KEY-----';
  const source = `${privateKey}\npassword: super-secret-password\napi_key = "unknown-api-value"\nconst secretary = "ordinary source";`;
  const masked = maskSecurityText(source);
  assert.equal(masked.includes(privateKey), false);
  assert.equal(masked.includes('very-secret-key-material'), false);
  assert.equal(masked.includes('super-secret-password'), false);
  assert.equal(masked.includes('unknown-api-value'), false);
  assert.match(masked, /secretary = "ordinary source"/);
});

test('masks every known credential occurrence without corrupting nearby identifiers', () => {
  const masked = maskSecurityText('const first = ghp_12345678901234567890; const second = ghp_abcdefghijklmnopqrstuv;\nconst secretariat = true;');
  assert.equal(masked.includes('ghp_12345678901234567890'), false);
  assert.equal(masked.includes('ghp_abcdefghijklmnopqrstuv'), false);
  assert.match(masked, /secretariat = true/);
});

test('readSecurityFile refuses symlinks and path escapes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-security-safety-'));
  const outside = await mkdtemp(join(tmpdir(), 'orbit-security-safety-outside-'));
  try {
    await writeFile(join(outside, 'outside.js'), 'const x = 1;');
    await symlink(join(outside, 'outside.js'), join(root, 'link.js'));
    await assert.rejects(readSecurityFile(root, 'link.js'), (error) => error.code === 'symlink_not_scanned');
    assert.throws(() => relativeSecurityPath('../outside.js'), (error) => error.code === 'invalid_path');
  } finally { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test('readSecurityFile reads bounded bytes through a stable file handle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-security-safety-'));
  try {
    await writeFile(join(root, 'source.js'), 'const value = 42;');
    const result = await readSecurityFile(root, 'source.js', { maxBytes: 100 });
    assert.equal(result.content, 'const value = 42;');
    assert.equal(typeof result.hash, 'string');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('readSecurityFile refuses an ancestor symlink even when the target is a regular source file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-security-safety-'));
  const outside = await mkdtemp(join(tmpdir(), 'orbit-security-safety-outside-'));
  try {
    await writeFile(join(outside, 'source.js'), 'const value = 42;');
    await symlink(outside, join(root, 'vendor'));
    await assert.rejects(readSecurityFile(root, 'vendor/source.js'), (error) => error.code === 'symlink_not_scanned');
  } finally { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});
