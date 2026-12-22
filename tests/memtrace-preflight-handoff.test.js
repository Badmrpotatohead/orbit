// tests/memtrace-preflight-handoff.test.js
//
// Regression coverage for the Memtrace preflight approval-card handoff.

import test from 'node:test';
import { assertSourceContains } from './helpers/assert-source-contains.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

test('queue preflight completion emits renderer row id and preflight payload', () => {
  const queueSrc = readFileSync(path.join(projectRoot, 'src', 'queue.js'), 'utf8');
  assertSourceContains(queueSrc, /queueRowId:\s*canonicalTransition\.queueRowId/);
  assertSourceContains(queueSrc, /function\s+_emitQueueEvent[\s\S]*queueRowId:\s*canonicalTransition\.queueRowId[\s\S]*_queueBroadcaster\(normalized\)/);
  assertSourceContains(queueSrc, /export function setPreflight[\s\S]*queueRowId:\s*id[\s\S]*preflight_json:\s*json/);
});

test('queue feed carries persisted preflight_json for fresh approval-card renders', () => {
  // The /queue/all feed is built off-thread now: routes/queue.js delegates to
  // queue-all-build-worker-client -> queue-all-builder.js, and the row->item
  // projection moved with it. The guarantee is unchanged — a persisted
  // preflight_json still reaches the approval card — so the assertion follows the
  // module that owns the feed shape.
  const builderSrc = readFileSync(path.join(projectRoot, 'src', 'queue-all-builder.js'), 'utf8');
  assertSourceContains(builderSrc, /preflight_json:\s*row\.preflight_json\s*\|\|\s*null/);
});
