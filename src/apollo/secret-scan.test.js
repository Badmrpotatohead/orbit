// ============================================================
// Orbit - Apollo secret scanning primitive tests (Phase 1c-a-2)
// ============================================================
// Run via: node --test src/apollo/secret-scan.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { PATTERNS, scanForSecrets } from './secret-scan.js';

function assertSingleLabel(text, label) {
  const result = scanForSecrets(text);
  assert.equal(result.found, true);
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].label, label);
}

function assertNoLabel(text, label) {
  const result = scanForSecrets(text);
  assert.equal(result.matches.some((match) => match.label === label), false);
}

test('exports PATTERNS for integration introspection', () => {
  assert.ok(Array.isArray(PATTERNS));
  assert.ok(PATTERNS.some((pattern) => pattern.label === 'aws-access-key'));
});

test('AWS access key pattern matches positive sample and rejects near miss', () => {
  assertSingleLabel('AKIAIOSFODNN7EXAMPLE', 'aws-access-key');
  assertNoLabel('AKIAIOSFODNN7EXAM', 'aws-access-key');
});

test('GitHub PAT pattern matches positive sample and rejects near miss', () => {
  assertSingleLabel(`ghp_${'A'.repeat(36)}`, 'github-pat');
  assertNoLabel(`ghp_${'A'.repeat(35)}`, 'github-pat');
});

test('GitHub fine-grained PAT pattern matches positive sample and rejects near miss', () => {
  assertSingleLabel(`github_pat_${'A'.repeat(82)}`, 'github-fine-grained-pat');
  assertNoLabel(`github_pat_${'A'.repeat(81)}`, 'github-fine-grained-pat');
});

test('Slack token pattern matches positive sample and rejects near miss', () => {
  assertSingleLabel(`xoxb-${'A'.repeat(10)}`, 'slack-token');
  assertNoLabel(`xoxb-${'A'.repeat(9)}`, 'slack-token');
});

test('Stripe live key pattern matches positive sample and rejects near miss', () => {
  assertSingleLabel(`sk_live_${'A'.repeat(24)}`, 'stripe-live-key');
  assertNoLabel(`sk_live_${'A'.repeat(23)}`, 'stripe-live-key');
});

test('Google API key pattern matches positive sample and rejects near miss', () => {
  assertSingleLabel(`AIza${'A'.repeat(35)}`, 'google-api-key');
  assertNoLabel(`AIza${'A'.repeat(34)}`, 'google-api-key');
});

test('private key header pattern matches positive sample and rejects near miss', () => {
  assertSingleLabel('-----BEGIN RSA PRIVATE KEY-----', 'private-key-header');
  assertNoLabel('-----BEGIN RSA PUBLIC KEY-----', 'private-key-header');
});

test('env-style secret pattern matches positive sample and rejects near miss', () => {
  assertSingleLabel(`APOLLO_SECRET=${'A'.repeat(20)}`, 'env-style-secret');
  assertNoLabel(`APOLLO_SECRET=${'A'.repeat(19)}`, 'env-style-secret');
});

test('imported redact.js patterns still match', () => {
  assertSingleLabel(`Bearer ${'A'.repeat(24)}`, 'bearer-token');
  assertSingleLabel(`sk-${'A'.repeat(20)}`, 'sk-key');
  assertSingleLabel('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature', 'jwt');
});

test('multi-pattern file returns one match per matching pattern', () => {
  const result = scanForSecrets([
    'config start',
    'AKIAIOSFODNN7EXAMPLE',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature',
  ].join('\n'));

  assert.equal(result.found, true);
  assert.equal(result.matches.length, 2);
  assert.deepEqual(new Set(result.matches.map((match) => match.label)), new Set(['aws-access-key', 'jwt']));
});

test('line numbers are 1-indexed', () => {
  const lines = Array.from({ length: 20 }, (_, index) => (index === 4 ? 'AKIAIOSFODNN7EXAMPLE' : `line ${index + 1}`));
  const result = scanForSecrets(lines.join('\n'));

  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].line, 5);
});

test('no-match clean text returns false and empty matches', () => {
  assert.deepEqual(scanForSecrets('plain project notes with no credentials'), { found: false, matches: [] });
});

test('empty input returns false and empty matches', () => {
  assert.deepEqual(scanForSecrets(''), { found: false, matches: [] });
});

test('text larger than 256KB is scanned in chunks and remains clean when no secret is present', () => {
  assert.deepEqual(scanForSecrets('a'.repeat(256_001)), { found: false, matches: [] });
});

test('a secret past the former 256KB cap is detected by chunked scanning', () => {
  assert.deepEqual(scanForSecrets('a'.repeat(256_000)), { found: false, matches: [] });
  const result = scanForSecrets(`${'a'.repeat(256_000)}AKIAIOSFODNN7EXAMPLE`);
  assert.equal(result.found, true);
  assert.equal(result.matches[0].label, 'aws-access-key');
});

test('a secret split across a chunk boundary is detected once', () => {
  const prefix = 'a'.repeat(256_000 - 8);
  const result = scanForSecrets(`${prefix}AKIAIOSFODNN7EXAMPLE`);
  assert.equal(result.found, true);
  assert.equal(result.matches.filter(match => match.label === 'aws-access-key').length, 1);
});

test('repeated calls with same text do not leak global regex state', () => {
  const text = ['AKIAIOSFODNN7EXAMPLE', `github_pat_${'A'.repeat(82)}`].join('\n');
  assert.deepEqual(scanForSecrets(text), scanForSecrets(text));
});
