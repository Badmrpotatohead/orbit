// #6077 — terminal settlement statuses are derived from isolation-layer
// writers, so adding a new terminal outcome without janitor coverage fails CI.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readSource = relativePath => readFileSync(path.join(ROOT, relativePath), 'utf8');
const stringLiterals = source => [...source.matchAll(/['"]([a-z][a-z0-9_-]*)['"]/g)].map(match => match[1]);

function terminalishSettlementStatuses() {
  const source = readSource('src/worktree-isolation-contracts.js');
  const declaration = source.match(/const TERMINALISH_SETTLEMENT_STATUSES = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(declaration, 'TERMINALISH_SETTLEMENT_STATUSES declaration must remain mechanically enumerable');
  return new Set(stringLiterals(declaration[1]));
}

function isolationTerminalStatusWriters() {
  const integration = readSource('src/worktree-run-integration.js');
  const apiFinalizer = readSource('src/api-executor-isolation-finalizer.js');
  const statuses = new Set();

  // Direct persisted queue-status writes made by the integration layer.
  for (const match of integration.matchAll(/UPDATE prompts SET status\s*=\s*['"]([a-z][a-z0-9_-]*)['"]/g)) {
    statuses.add(match[1]);
  }
  // Literal outcomes returned by the API isolation finalizer and the accepted
  // pass-through terminal statuses it can return after integration/cleanup.
  for (const match of apiFinalizer.matchAll(/\bstatus:\s*['"]([a-z][a-z0-9_-]*)['"]/g)) statuses.add(match[1]);
  const passThrough = apiFinalizer.match(/\[([^\]]+)\]\.includes\(terminalStatus\)/);
  assert.ok(passThrough, 'API isolation terminal-status pass-through must remain mechanically enumerable');
  for (const status of stringLiterals(passThrough[1])) statuses.add(status);

  return [...statuses].sort();
}

function uncoveredStatuses(terminalish, writers) {
  return writers.filter(status => !terminalish.has(status));
}

test('terminalish settlement covers every terminal status written by the isolation layer', () => {
  const writers = isolationTerminalStatusWriters();
  assert.deepEqual(writers, ['completed', 'failed', 'finalizing_blocked', 'partial']);
  assert.deepEqual(
    uncoveredStatuses(terminalishSettlementStatuses(), writers),
    [],
    'an isolation terminal outcome without settlement coverage can leak its worktree and dependency slot',
  );
});

test('reconciliation detects a status removed from the terminalish set', () => {
  const writers = isolationTerminalStatusWriters();
  const withoutBlocked = terminalishSettlementStatuses();
  withoutBlocked.delete('finalizing_blocked');
  assert.deepEqual(uncoveredStatuses(withoutBlocked, writers), ['finalizing_blocked']);
});
