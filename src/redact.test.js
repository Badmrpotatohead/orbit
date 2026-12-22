// ============================================================
// Orbit — redact() tests (Sprint 4.1)
// ============================================================
// Run via: node --test src/redact.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from './redact.js';

test('1. Bearer token redacted', () => {
  const out = redact('Authorization: Bearer abc123def456ghi789jkl012MNO');
  assert.ok(out.includes('[REDACTED:bearer-token]'), `expected bearer-token marker, got: ${out}`);
  assert.ok(!out.includes('abc123def456'), 'token body not redacted');
});

test('2. sk- key redacted', () => {
  const out = redact('key: sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef');
  assert.ok(out.includes('[REDACTED:sk-key]'), `expected sk-key marker, got: ${out}`);
});

test('3. JWT redacted', () => {
  const out = redact('token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signature');
  assert.ok(out.includes('[REDACTED:jwt]'), `expected jwt marker, got: ${out}`);
});

test('4. macOS orbit path redacted', () => {
  const out = redact('reading /Users/chris/.orbit/vault-key');
  assert.ok(out.includes('[REDACTED:orbit-path]'), `expected orbit-path marker, got: ${out}`);
});

test('5. Windows orbit path redacted', () => {
  const out = redact('reading C:\\Users\\chris\\.orbit\\vault-key');
  assert.ok(out.includes('[REDACTED:orbit-path]'), `expected orbit-path marker, got: ${out}`);
});

test('6. Linux orbit path redacted', () => {
  const out = redact('reading /home/chris/.orbit/config.json');
  assert.ok(out.includes('[REDACTED:orbit-path]'), `expected orbit-path marker, got: ${out}`);
});

test('7. Non-string input passes through', () => {
  assert.strictEqual(redact(42), 42);
  assert.strictEqual(redact(null), null);
});

test('8. Multiple patterns in one string', () => {
  const out = redact('auth: Bearer abc123def456ghi789jkl012MNO and key: sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef');
  assert.ok(out.includes('[REDACTED:bearer-token]'), 'bearer not redacted');
  assert.ok(out.includes('[REDACTED:sk-key]'), 'sk-key not redacted');
});

test('9. Clean string unchanged', () => {
  assert.strictEqual(redact('hello world'), 'hello world');
});

test('10. Git commit hash NOT redacted', () => {
  const input = 'commit: 678772c7cbdbb251fe6016c198cd6b5f09f66499';
  assert.strictEqual(redact(input), input);
});

test('11. Empty string', () => {
  assert.strictEqual(redact(''), '');
});
