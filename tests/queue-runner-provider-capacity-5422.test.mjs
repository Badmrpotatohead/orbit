// #5422 — provider saturation may be scanned past, while every other launch
// gate preserves FIFO. The Antigravity reservation remains the atomic cap.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const server = readFileSync(path.join(root, 'src', 'server.js'), 'utf8');

test('queue runner scans past only an atomically rejected provider reservation', () => {
  assert.match(server, /claim\.providerCapacityBlocked = true/);
  assert.match(server, /reason: claim\.providerCapacityBlocked \? 'provider_capacity' : null/);
  assert.match(server, /const spawnResult = await (?:withDeadline\()?spawnClaudeCode\(slug, 'queue-runner', p\.id\)/);
  assert.match(server, /spawnResult\?\.reason === 'provider_capacity'[\s\S]{0,180}scanning later providers/);
  assert.match(server, /else \{\s*\/\/ Preserve FIFO and all existing non-provider launch gates\.\s*break;/);
});

test('Antigravity reservation remains the authoritative per-runner concurrency check', () => {
  assert.match(server, /const reservation = reserveAntigravityRunClaim\(\{/);
  assert.match(server, /maxParallel,/);
  assert.match(server, /if \(!reservation\.ok\)[\s\S]{0,300}releasePreSpawnClaimToPending\(reason\)/);
});
