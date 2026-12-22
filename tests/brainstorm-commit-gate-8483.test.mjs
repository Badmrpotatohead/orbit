// #8483 — the brainstorm commit against Orbit's real approval gate
// (src/destructive-op-gate.js): one card, settled once, a denial reopening the
// draft, and a restart closing the card without running anything.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The gate persists denials under ORBIT_CONFIG_DIR. Point it at a scratch
// directory before anything imports src/paths.js.
const configDir = mkdtempSync(join(tmpdir(), 'orbit-bs-gate-'));
process.env.ORBIT_CONFIG_DIR = configDir;

const Database = (await import('better-sqlite3')).default;
const gate = await import('../src/destructive-op-gate.js');
const { BrainstormStore } = await import('../src/brainstorm-store.js');
const { createBrainstormCommitter } = await import('../src/brainstorm-commit.js');

const BRIEF = '**Working name:** Tide Notes\n\nA notebook that syncs with the tide tables.';
const CARDS = Array.from({ length: 7 }, (_, i) => ({ title: `Card ${i + 1}`, body: 'Body.', kind: 'issue' }));

function harness() {
  const db = new Database(':memory:');
  const store = new BrainstormStore(db);
  const config = { projects: {} };
  const projectsRoot = mkdtempSync(join(tmpdir(), 'orbit-bs-gate-root-'));
  const created = [];
  const committer = createBrainstormCommitter({
    store,
    getConfig: () => config,
    projectsRoot: () => projectsRoot,
    projectRegistered: slug => Boolean(config.projects[slug]),
    projectFor: slug => config.projects[slug] || null,
    createProject: async ({ slug, projectPath, config: target }) => {
      created.push(slug);
      mkdirSync(projectPath, { recursive: true });
      target.projects[slug] = { path: projectPath, context_dir: 'context' };
      return { path: projectPath };
    },
    writeBrief: async () => ({ ok: true, relativePath: 'context/brief.md', publication: { ok: true, commit: 'feed' } }),
    approvals: { queue: gate.queueDestructiveOpApproval, isPending: id => gate.listPendingDestructiveOps().some(item => item.requestId === id) },
  });
  const draft = store.create();
  store.bindSession(draft.id, { sessionId: 'S', token: 't' });
  store.save(draft.id, { brief: BRIEF, cards: CARDS, project: { name: 'Tide Notes', slug: 'tide-notes' } });
  return { db, store, committer, created, id: draft.id };
}

async function until(check, label) {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise(done => setTimeout(done, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test('brainstorm_commit is a known, operator-only operation: no vault auto-approve can skip it', () => {
  assert.equal(gate.KNOWN_DESTRUCTIVE_OPS.brainstorm_commit.operatorOnly, true);
  assert.equal(gate.KNOWN_DESTRUCTIVE_OPS.brainstorm_commit.actionVerb, 'Create project');
});

test('one card on the real gate; approving twice runs the commit once', async () => {
  const h = harness();
  const raised = await h.committer.request(h.id, { via: 'tool' });
  assert.equal(raised.status, 'waiting');
  const pending = gate.listPendingDestructiveOps().filter(item => item.operation === 'brainstorm_commit' && item.details.draftId === h.id);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].details.presentation.listItems.length, 7);
  assert.equal((await h.committer.request(h.id, { via: 'tool' })).status, 'waiting');
  assert.equal(gate.listPendingDestructiveOps().filter(item => item.details?.draftId === h.id).length, 1, 'no second card');
  assert.deepEqual(gate.respondToDestructiveOp(raised.requestId, true), { status: 'ok', approved: true });
  assert.equal(gate.respondToDestructiveOp(raised.requestId, true).status, 'already_settled');
  await until(() => h.store.row(h.id).status === 'committed', 'the commit');
  assert.deepEqual(h.created, ['tide-notes']);
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM work_cards WHERE project = 'tide-notes'").get().n, 7);
});

test('a rejection on the real gate reopens the draft; a restart closes the card and runs nothing', async () => {
  const h = harness();
  const first = await h.committer.request(h.id, { via: 'tool' });
  gate.respondToDestructiveOp(first.requestId, false);
  assert.equal(h.store.row(h.id).status, 'active');
  assert.equal((await h.committer.request(h.id, { via: 'tool' })).status, 'denied');
  // A fresh card (a new attempt) is not replay-denied by the earlier rejection.
  const second = await h.committer.request(h.id, { via: 'tool' });
  assert.equal(second.status, 'waiting');
  gate.rejectAllPendingDestructiveOps('server_restart');
  assert.equal(h.store.row(h.id).status, 'active');
  assert.equal((await h.committer.request(h.id, { via: 'tool' })).status, 'closed');
  assert.deepEqual(h.created, []);
  assert.ok(!h.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'work_cards'").get(), 'no card table was even created');
});
