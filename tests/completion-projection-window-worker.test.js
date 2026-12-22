import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { buildProjection, isBookkeepingCommit, takeSubstantiveCommitWindow } from '../src/completion-projection.js';
import { readProjectionPromptRowsWindowed } from '../src/completion-projection-cache.js';
import { buildProjectionOffThread, completionProjectionWorkerStats } from '../src/completion-projection-worker-client.js';

function row(number) {
  return {
    id: Number(number),
    prompt_number: String(number),
    status: 'completed',
    content: `[Orbit] Prompt #${number} — projection worker regression`,
    completed_at: `2026-07-10T12:${String(Number(number) % 60).padStart(2, '0')}:00.000Z`,
  };
}

test('projection row reader bounds the database requests to the active 800-row window', async () => {
  const calls = [];
  const rows = await readProjectionPromptRowsWindowed('orbit', (_slug, limit, offset) => {
    calls.push({ limit, offset });
    return Array.from({ length: limit }, (_, index) => row(6000 - offset - index));
  }, 500);

  assert.equal(rows.length, 800);
  assert.deepEqual(calls, [
    { limit: 500, offset: 0 },
    { limit: 300, offset: 500 },
  ]);
});

test('projection SQL budgets only real prompt rows, excluding coordinator and build rows', () => {
  const source = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  const coordinatorFilters = source.match(/AND coordinator_id IS NULL/g) || [];
  const promptTypeFilters = source.match(/AND COALESCE\(entry_type, 'prompt'\) = 'prompt'/g) || [];
  assert.ok(coordinatorFilters.length >= 3, 'all projection row/state queries exclude coordinator rows');
  assert.ok(promptTypeFilters.length >= 3, 'all projection row/state queries exclude build/non-prompt rows');
});

test('commit window keeps the last N substantive prompts across unlimited bookkeeping gaps', () => {
  const real = (number) => ({ hash: `real-${number}`, message: `[Orbit] Prompt #${number} — substantive` });
  const chores = (prefix) => Array.from({ length: 1_000 }, (_, index) => ({
    hash: `${prefix}-${index}`,
    message: `chore: reconcile ${prefix} ${index} [orbit-auto]`,
  }));
  const commits = [real(7003), ...chores('new'), real(7002), ...chores('old'), real(7001)];

  const selected = takeSubstantiveCommitWindow(commits, 3);
  assert.deepEqual(selected.map(commit => commit.hash), ['real-7003', 'real-7002', 'real-7001']);
  assert.ok(selected.every(commit => !isBookkeepingCommit(commit)));
});

test('worker projection is byte-identical to the synchronous pure function', async () => {
  const args = {
    slug: 'orbit',
    commits: Array.from({ length: 20 }, (_, index) => ({
      hash: String(index + 1).padStart(40, '0'),
      shortHash: String(index + 1).padStart(7, '0'),
      committedAt: `2026-07-10T12:${String(index).padStart(2, '0')}:00.000Z`,
      author: 'Orbit',
      message: `[Orbit] Prompt #${5000 - index} — projection worker regression`,
    })),
    promptRows: Array.from({ length: 800 }, (_, index) => row(5000 - index)),
    suppressedRanges: [[4500, 4510]],
    renumberMap: { 4990: 4990 },
  };

  const expected = buildProjection(args);
  let heartbeatTicks = 0;
  const heartbeat = setInterval(() => { heartbeatTicks++; }, 5);
  const actual = await buildProjectionOffThread(args);
  clearInterval(heartbeat);
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
  assert.ok(heartbeatTicks > 0, 'main event loop stayed responsive while the worker built the projection');
  assert.ok((completionProjectionWorkerStats().build?.handoffMs ?? Infinity) < 100, 'main-thread worker handoff stayed sub-100ms');
});
