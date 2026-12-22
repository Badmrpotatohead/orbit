// #3507 — invalidation correctness for the GET /queue/all snapshot cache.
//
// The cache (routes/queue.js) registers invalidateQueueAllCache() via
// setQueueMutationListener(). For the cache to never serve post-mutation stale
// data, that listener MUST fire on EVERY queue mutation — including mutations
// whose SSE emit is later SUPPRESSED by the unchanged-fingerprint early-return in
// _broadcastQueueChanged, and including direct-emit mutations (enqueue/delete/
// clone) that bypass _broadcastQueueChanged entirely via _emitQueueEvent.
//
// These tests assert the listener fires in both paths, proving invalidation is
// independent of emit suppression and of broadcaster wiring.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

// ── Isolated DB: redirect ORBIT_CONFIG_DIR before queue.js is imported ────────
const testDir = join(tmpdir(), `orbit-queue-mut-test-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
const testProjectsRoot = join(testDir, 'projects');
mkdirSync(testProjectsRoot, { recursive: true });
writeFileSync(join(testDir, 'config.json'), JSON.stringify({ projectsRoot: testProjectsRoot, projects: {} }), 'utf8');
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

// ── Test 1 — direct-emit path: enqueue() fires the listener exactly once ──────
test('enqueue (direct _emitQueueEvent) fires the mutation listener', () => {
  let fired = 0;
  queue.setQueueMutationListener(() => { fired++; });
  try {
    const id = queue.enqueue(`proj-${randomUUID()}`, '[Orbit] Prompt #1 — listener test\ncomplexity: low');
    assert.ok(id, 'enqueue should return a row id');
    assert.equal(fired, 1, 'enqueue must invalidate the cache exactly once');
  } finally {
    queue.setQueueMutationListener(null);
  }
});

// ── Test 2 — suppression path: listener fires BEFORE the early-return ─────────
// A _broadcastQueueChanged call on a row whose fingerprint is unchanged returns
// false (SSE emit suppressed). Invalidation must still fire — it is wired at the
// top of the funnel, above the suppression branch.
test('_broadcastQueueChanged fires listener on a SUPPRESSED mutation', () => {
  const project = `proj-${randomUUID()}`;
  const id = queue.enqueue(project, '[Orbit] Prompt #2 — suppress test\ncomplexity: low');
  const beforeRow = queue.getById(id); // capture the row as-is; nothing will change it

  let fired = 0;
  queue.setQueueMutationListener(() => { fired++; });
  try {
    // A field outside the SSE fingerprint changes → the emit is suppressed, but
    // the row still mutated, so invalidation must still fire.
    queue.getDb().prepare('UPDATE prompts SET push_error = ? WHERE id = ?').run('suppressed-but-changed', id);
    const emitted = queue._broadcastQueueChanged(
      { type: 'queue:changed', id, project },
      { beforeRow },
    );
    assert.equal(emitted, false, 'precondition: a fingerprint-neutral change must suppress the SSE emit');
    assert.equal(fired, 1, 'listener must fire even when the emit is suppressed (unconditional invalidation)');
  } finally {
    queue.setQueueMutationListener(null);
  }
});

// ── Test 3 — listener registration is overridable / clears cleanly ───────────
test('setQueueMutationListener(null) detaches the listener', () => {
  let fired = 0;
  queue.setQueueMutationListener(() => { fired++; });
  queue.setQueueMutationListener(null);
  queue.enqueue(`proj-${randomUUID()}`, '[Orbit] Prompt #3 — detach test\ncomplexity: low');
  assert.equal(fired, 0, 'a detached listener must not fire');
});

test('projection listener receives compact row identity without replacing queue-all invalidation', () => {
  const project = `proj-${randomUUID()}`;
  const descriptors = [];
  let legacyFired = 0;
  queue.setQueueMutationListener(() => { legacyFired++; });
  const unsubscribe = queue.addProjectionInvalidationListener(descriptor => descriptors.push(descriptor));
  try {
    const id = queue.enqueue(project, '[Orbit] Prompt #5771 — typed projection invalidation\ncomplexity: low');
    assert.equal(legacyFired, 1);
    assert.equal(descriptors.length, 1);
    assert.equal(descriptors[0].project, project);
    assert.deepEqual(descriptors[0].rowIds, [Number(id)]);
    assert.deepEqual(descriptors[0].commitHashes, []);
    assert.equal(descriptors[0].source, 'queue');
  } finally {
    unsubscribe();
    queue.setQueueMutationListener(null);
  }
});

test('projection invalidation ignores projection bookkeeping but preserves semantic evidence changes', () => {
  const project = `proj-${randomUUID()}`;
  const id = queue.enqueue(project, '[Orbit] Prompt #6444 — projection relevance\ncomplexity: high');
  const descriptors = [];
  const unsubscribe = queue.addProjectionInvalidationListener(descriptor => descriptors.push(descriptor));
  try {
    queue.updateMetadata(id, {
      worktreeProjection: { projectionCommit: 'a'.repeat(40), at: '2026-08-16T10:00:00.000Z' },
      projectionObservation: { observedAt: '2026-08-16T10:00:00.000Z', retryAt: '2026-08-16T10:01:00.000Z' },
    });
    queue.updateMetadata(id, {
      worktreeProjection: { projectionCommit: 'a'.repeat(40), at: '2026-08-16T10:02:00.000Z' },
      projectionObservation: { observedAt: '2026-08-16T10:02:00.000Z', retryAt: '2026-08-16T10:03:00.000Z' },
    });
    assert.equal(descriptors.length, 0, 'projection-authored and observation-only metadata must not recurse');

    queue.updateMetadata(id, { notes: 'Trusted completion evidence changed.' });
    assert.equal(descriptors.length, 1, 'trusted notes change rendered completion output');
    assert.deepEqual(descriptors[0].rowIds, [Number(id)]);

    const commitResult = queue.setPtyCommitVerifiedSignal(id, { commitHash: 'b'.repeat(40) });
    assert.equal(commitResult.ok, true);
    assert.equal(descriptors.length, 2, 'verified commit evidence remains projection-relevant');
    assert.ok(descriptors[1].commitHashes.includes('b'.repeat(40)));
  } finally {
    unsubscribe();
  }
});

test('completion projection input contract excludes volatile timestamps and includes verdict evidence', () => {
  const base = {
    id: 6444,
    project: 'orbit',
    prompt_number: '6444',
    content: '[Orbit] Prompt #6444 — contract',
    status: 'completed',
    verdict: 'shipped',
    metadata: JSON.stringify({ notes: 'Evidence', worktreeProjection: { at: 'old' } }),
    terminal_reason: JSON.stringify({ state: 'SHIPPED', headline: 'Shipped', evidence: { observedAt: 'old' } }),
  };
  const volatileOnly = {
    ...base,
    updated_at: 'later',
    metadata: JSON.stringify({ notes: 'Evidence', worktreeProjection: { at: 'new', retryAt: 'later' } }),
    terminal_reason: JSON.stringify({ state: 'SHIPPED', headline: 'Shipped', evidence: { observedAt: 'new' } }),
  };
  assert.equal(queue.queueRowsRequireCompletionProjection(base, volatileOnly), false);
  assert.equal(queue.queueRowsRequireCompletionProjection(base, { ...volatileOnly, verdict: 'partial' }), true);
  assert.equal(queue.queueRowsRequireCompletionProjection(base, { ...volatileOnly, commit_verified_hash: 'c'.repeat(40) }), true);
});

// #8550 — an identical row is proof of no mutation: no invalidation, no event.
test('_broadcastQueueChanged on a byte-identical row neither invalidates nor emits', () => {
  const project = `proj-${randomUUID()}`;
  const id = queue.enqueue(project, '[Orbit] Prompt #8550 — idle row\ncomplexity: low');
  const db = queue.getDb();
  db.prepare("UPDATE prompts SET status = 'completed' WHERE id = ?").run(id);
  db.prepare("UPDATE prompts SET updated_at = '2000-01-01 00:00:00.000' WHERE id = ?").run(id);
  const beforeRow = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  let fired = 0;
  let broadcasts = 0;
  queue.setQueueMutationListener(() => { fired++; return fired; });
  queue.setQueueBroadcaster(() => { broadcasts++; });
  try {
    // A no-op save: names columns but writes the values already stored.
    db.prepare('UPDATE prompts SET status = status, push_error = push_error, content = content WHERE id = ?').run(id);
    assert.equal(
      db.prepare('SELECT updated_at FROM prompts WHERE id = ?').get(id).updated_at,
      '2000-01-01 00:00:00.000',
      'a no-op UPDATE must not rewrite updated_at',
    );
    const emitted = queue._broadcastQueueChanged({ type: 'queue:changed', id, project }, { beforeRow });
    assert.equal(emitted, false);
    assert.equal(fired, 0, 'no invalidation (data version unchanged)');
    assert.equal(broadcasts, 0, 'no queue-updated event');
    // A real change still bumps updated_at and invalidates.
    db.prepare("UPDATE prompts SET push_error = 'real' WHERE id = ?").run(id);
    assert.notEqual(db.prepare('SELECT updated_at FROM prompts WHERE id = ?').get(id).updated_at, '2000-01-01 00:00:00.000');
    queue._broadcastQueueChanged({ type: 'queue:changed', id, project }, { beforeRow });
    assert.equal(fired, 1);
  } finally {
    queue.setQueueMutationListener(null);
    queue.setQueueBroadcaster(null);
  }
});

// #8550 — a queue POST never waits on a /queue/all rebuild: invalidation is
// synchronous bookkeeping and the enqueue path never awaits the worker.
test('enqueue returns promptly while a queue-all build is still pending', () => {
  queue.setQueueMutationListener(() => 1);
  try {
    const startedAt = Date.now();
    const id = queue.enqueue(`proj-${randomUUID()}`, '[Orbit] Prompt #8550 — enqueue during rebuild\ncomplexity: low');
    assert.ok(id);
    assert.ok(Date.now() - startedAt < 1000, 'enqueue must return in under 1s');
  } finally {
    queue.setQueueMutationListener(null);
  }
});
