// #6025 — dispatch/finalize glue for chain members.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

import { resolveChainExecutionContext, resolveChainExecutionContextAsync, finalizeChainMemberRun } from '../src/chain-execution.js';
import { createChain, getChain, chainBranchName } from '../src/chain-lifecycle.js';
import { ensureChainWorkspaceSchema, getChainWorkspace, declareChainWorkspace } from '../src/chain-eligibility.js';
import { chainWorktreePath } from '../src/chain-workspace.js';
import { stepThreeVariantForRun } from '../src/prompt-preamble.js';

let DatabaseSync = null;
let setupError = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch (err) {
  setupError = err;
}
const skip = setupError ? `node:sqlite unavailable: ${setupError.message}` : false;

const ENTRY_ON = root => ({ path: root, settings: { worktree: { chainWorkspace: true } } });
const ENTRY_OFF = root => ({ path: root, settings: { worktree: {} } });

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT NOT NULL, prompt_number TEXT, depends_on TEXT,
    status TEXT DEFAULT 'launching', model TEXT, terminal_reason TEXT, content TEXT,
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at TEXT
  )`);
  ensureChainWorkspaceSchema(db);
  return db;
}

function gitRepo() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-chain-6025-'));
  const git = (args, cwd = root) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  git(['init', '-b', 'master']);
  git(['config', 'user.email', 't@t']);
  git(['config', 'user.name', 't']);
  writeFileSync(join(root, 'base.txt'), 'base');
  git(['add', '.']); git(['commit', '-m', 'base']);
  return { root, git };
}

function makeChain(db, count = 2) {
  const ids = [];
  for (let i = 1; i <= count; i += 1) {
    ids.push(Number(db.prepare('INSERT INTO prompts (project, prompt_number, depends_on, status) VALUES (?, ?, ?, ?)')
      .run('orbit', String(i), i === 1 ? null : String(i - 1), i === 1 ? 'launching' : 'waiting').lastInsertRowid));
  }
  const chainId = createChain(db, { projectId: 'orbit', initialMemberRowIds: ids });
  return { chainId, ids };
}

function row(db, id) {
  return db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
}

test('a non-member row is completely untouched by chain resolution', { skip }, () => {
  const db = freshDb();
  const id = Number(db.prepare(`INSERT INTO prompts (project, prompt_number) VALUES ('orbit','9')`).run().lastInsertRowid);
  const ctx = resolveChainExecutionContext({ db, row: row(db, id), projectRoot: 'irrelevant', projectEntry: ENTRY_ON('irrelevant'), canonicalRef: 'refs/heads/master' });
  assert.deepEqual(ctx, { active: false });
});

test('async chain recovery preserves unknown owners and reclaims only a proven-dead lease', { skip }, async () => {
  const { root } = gitRepo();
  const db = freshDb();
  try {
    const { ids } = makeChain(db);
    const first = resolveChainExecutionContext({
      db, row: row(db, ids[0]), projectRoot: root, projectEntry: ENTRY_ON(root),
      canonicalRef: 'refs/heads/master', bootId: 'boot-old', processIdentity: '9001:777',
    });
    assert.equal(first.refused, false);
    db.prepare("UPDATE prompts SET status = 'completed' WHERE id = ?").run(ids[0]);
    db.prepare("UPDATE prompts SET status = 'launching' WHERE id = ?").run(ids[1]);

    const unknown = await resolveChainExecutionContextAsync({
      db, row: row(db, ids[1]), projectRoot: root, projectEntry: ENTRY_ON(root),
      canonicalRef: 'refs/heads/master', bootId: 'boot-new', processIdentity: '9002:888',
      verifyOwner: async () => 'unknown',
    });
    assert.equal(unknown.refused, true);
    assert.equal(unknown.condition, 'lease-held');

    const reclaimed = await resolveChainExecutionContextAsync({
      db, row: row(db, ids[1]), projectRoot: root, projectEntry: ENTRY_ON(root),
      canonicalRef: 'refs/heads/master', bootId: 'boot-new', processIdentity: '9002:888',
      verifyOwner: async () => 'dead',
    });
    assert.equal(reclaimed.refused, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('happy path: member claims the lease, provisions the workspace, and reports the chain mode for STEP 3', { skip }, () => {
  const { root } = gitRepo();
  const db = freshDb();
  try {
    const { chainId, ids } = makeChain(db);
    const ctx = resolveChainExecutionContext({
      db, row: row(db, ids[0]), projectRoot: root, projectEntry: ENTRY_ON(root),
      canonicalRef: 'refs/heads/master', bootId: 'boot-1', processIdentity: 'pid:1',
    });
    assert.equal(ctx.active, true);
    assert.equal(ctx.refused, false);
    assert.equal(ctx.chainId, chainId);
    assert.equal(ctx.worktreePath, chainWorktreePath(root, chainId));
    assert.ok(existsSync(ctx.worktreePath));
    assert.equal(ctx.chainRecordMode, 'persistent_worktree');
    // and that mode selects the write-the-log STEP 3 even on an isolated project
    assert.match(stepThreeVariantForRun({ isolatedWorktreeRun: true, chainRecordMode: ctx.chainRecordMode }), /COMPLETION_LOG\.archive\.md/);
    // the workspace holds the run lease for this row
    assert.equal(getChainWorkspace(db, chainId).lease.holderRowId, ids[0]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('setting off = hold; a second dispatcher racing the lease = retry; never an ephemeral fallback', { skip }, () => {
  const { root } = gitRepo();
  const db = freshDb();
  try {
    const { ids } = makeChain(db);
    const off = resolveChainExecutionContext({
      db, row: row(db, ids[0]), projectRoot: root, projectEntry: ENTRY_OFF(root), canonicalRef: 'refs/heads/master',
    });
    assert.equal(off.refused, true);
    assert.equal(off.disposition, 'hold');
    assert.equal(off.condition, 'setting-disabled');

    const first = resolveChainExecutionContext({
      db, row: row(db, ids[0]), projectRoot: root, projectEntry: ENTRY_ON(root),
      canonicalRef: 'refs/heads/master', bootId: 'b', processIdentity: 'p1',
    });
    assert.equal(first.refused, false);
    // racing dispatcher on the SAME row while the lease is held
    const second = resolveChainExecutionContext({
      db, row: row(db, ids[0]), projectRoot: root, projectEntry: ENTRY_ON(root),
      canonicalRef: 'refs/heads/master', bootId: 'b', processIdentity: 'p2',
      isProcessLive: () => true,
    });
    assert.equal(second.refused, true);
    assert.ok(['lease-held', 'row-not-runnable'].includes(second.condition), second.condition);
    // neither refusal produced an ephemeral worktree or touched the chain tree
    assert.ok(existsSync(first.worktreePath));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an undeclared attachment discovered at dispatch invalidates the chain and holds the row', { skip }, () => {
  const { root } = gitRepo();
  const db = freshDb();
  try {
    const { chainId, ids } = makeChain(db);
    // stray row attaches into the chain after declaration
    db.prepare(`INSERT INTO prompts (project, prompt_number, depends_on, status) VALUES ('orbit','50','2','pending')`).run();
    const ctx = resolveChainExecutionContext({
      db, row: row(db, ids[0]), projectRoot: root, projectEntry: ENTRY_ON(root), canonicalRef: 'refs/heads/master',
    });
    assert.equal(ctx.refused, true);
    assert.equal(ctx.condition, 'chain-invalidated');
    assert.equal(ctx.disposition, 'hold');
    assert.match(ctx.copy, /dependency structure changed/);
    assert.equal(getChain(db, chainId).state, 'invalidated');
    // workspace was never provisioned — untouched by contract
    assert.ok(!existsSync(chainWorktreePath(root, chainId)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('finalize: new descending commit advances head, records a boundary, releases the lease', { skip }, () => {
  const { root } = gitRepo();
  const db = freshDb();
  try {
    const { chainId, ids } = makeChain(db);
    const ctx = resolveChainExecutionContext({
      db, row: row(db, ids[0]), projectRoot: root, projectEntry: ENTRY_ON(root),
      canonicalRef: 'refs/heads/master', bootId: 'b', processIdentity: 'p',
    });
    assert.equal(ctx.refused, false);
    // the "agent" commits in the chain workspace
    writeFileSync(join(ctx.worktreePath, 'work.txt'), 'member 1 output');
    execFileSync('git', ['add', '.'], { cwd: ctx.worktreePath });
    execFileSync('git', ['commit', '-m', '[Orbit] Prompt #1 — member work'], { cwd: ctx.worktreePath });
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ctx.worktreePath }).toString().trim().toLowerCase();

    const final = finalizeChainMemberRun({ db, row: row(db, ids[0]), chainCtx: ctx });
    assert.equal(final.ok, true);
    assert.equal(final.advanced, true);
    assert.equal(final.newHead, sha);
    const ws = getChainWorkspace(db, chainId);
    assert.equal(ws.currentHead, sha);
    assert.equal(ws.lease, null, 'lease must be released');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM chain_member_boundaries WHERE chain_id = ?').get(chainId).c, 1);

    // member 2 can now claim and sees member 1's committed state
    db.prepare(`UPDATE prompts SET status = 'completed' WHERE id = ?`).run(ids[0]);
    db.prepare(`UPDATE prompts SET status = 'launching' WHERE id = ?`).run(ids[1]);
    const ctx2 = resolveChainExecutionContext({
      db, row: row(db, ids[1]), projectRoot: root, projectEntry: ENTRY_ON(root),
      canonicalRef: 'refs/heads/master', bootId: 'b', processIdentity: 'p',
    });
    assert.equal(ctx2.refused, false, JSON.stringify(ctx2));
    assert.equal(ctx2.worktreePath, ctx.worktreePath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('finalize with no new commits releases the lease without advancing; a rewritten head quarantines', { skip }, () => {
  const { root } = gitRepo();
  const db = freshDb();
  try {
    const { chainId, ids } = makeChain(db);
    const ctx = resolveChainExecutionContext({
      db, row: row(db, ids[0]), projectRoot: root, projectEntry: ENTRY_ON(root),
      canonicalRef: 'refs/heads/master', bootId: 'b', processIdentity: 'p',
    });
    const noWork = finalizeChainMemberRun({ db, row: row(db, ids[0]), chainCtx: ctx });
    assert.equal(noWork.ok, true);
    assert.equal(noWork.advanced, false);
    assert.equal(noWork.reason, 'no-new-commits');
    assert.equal(getChainWorkspace(db, chainId).lease, null);

    // reclaim, then simulate a member that REWROTE history (amend) — the head
    // no longer descends from the recorded boundary
    db.prepare(`UPDATE prompts SET status = 'launching' WHERE id = ?`).run(ids[0]);
    const ctx2 = resolveChainExecutionContext({
      db, row: row(db, ids[0]), projectRoot: root, projectEntry: ENTRY_ON(root),
      canonicalRef: 'refs/heads/master', bootId: 'b', processIdentity: 'p',
    });
    assert.equal(ctx2.refused, false, JSON.stringify(ctx2));
    execFileSync('git', ['commit', '--allow-empty', '--amend', '-m', 'rewritten'], { cwd: ctx2.worktreePath });
    const diverged = finalizeChainMemberRun({ db, row: row(db, ids[0]), chainCtx: ctx2 });
    assert.equal(diverged.ok, false);
    assert.equal(diverged.reason, 'head-diverged');
    assert.equal(getChainWorkspace(db, chainId).state, 'quarantined');
    assert.equal(getChainWorkspace(db, chainId).lease, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a pre-declared workspace that fails reuse verification holds the row and quarantines, never resets', { skip }, () => {
  const { root } = gitRepo();
  const db = freshDb();
  try {
    const { chainId, ids } = makeChain(db);
    declareChainWorkspace(db, { chainId, projectId: 'orbit', branchName: chainBranchName(chainId) });
    const first = resolveChainExecutionContext({
      db, row: row(db, ids[0]), projectRoot: root, projectEntry: ENTRY_ON(root),
      canonicalRef: 'refs/heads/master', bootId: 'b', processIdentity: 'p',
    });
    assert.equal(first.refused, false);
    finalizeChainMemberRun({ db, row: row(db, ids[0]), chainCtx: first });
    // corrupt: detach HEAD in the workspace
    execFileSync('git', ['checkout', '--detach'], { cwd: first.worktreePath });
    db.prepare(`UPDATE prompts SET status = 'launching' WHERE id = ?`).run(ids[0]);
    const second = resolveChainExecutionContext({
      db, row: row(db, ids[0]), projectRoot: root, projectEntry: ENTRY_ON(root),
      canonicalRef: 'refs/heads/master', bootId: 'b', processIdentity: 'p',
    });
    assert.equal(second.refused, true);
    assert.equal(second.condition, 'reuse-verification-failed');
    assert.equal(second.disposition, 'hold');
    assert.equal(getChainWorkspace(db, chainId).state, 'quarantined');
    assert.equal(getChainWorkspace(db, chainId).lease, null, 'lease released on refusal');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
