// #6022 — persistent chain worktree provisioning, carried state, pool
// exclusion, and the chain-member completion-log preamble fix.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, symlinkSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

import {
  chainWorktreePath,
  provisionChainWorkspace,
  verifyChainWorkspaceForReuse,
  verifyChainPathContainment,
  captureChainBoundary,
  latestChainBoundary,
  chainCommitIsInProjectRepo,
  advanceChainHead,
  removeChainWorktree,
  CHAIN_WORKTREE_PREFIX,
} from '../src/chain-workspace.js';
import {
  dependencyPoolSlotPath,
  runWorktreePathForRow,
  RUN_WORKTREE_PREFIX,
  DEPENDENCY_POOL_DIRNAME,
} from '../src/worktree-run-isolation.js';
import { createChain, chainBranchName, getChain } from '../src/chain-lifecycle.js';
import {
  ensureChainWorkspaceSchema,
  declareChainWorkspace,
  getChainWorkspace,
  claimChainMemberLaunch,
  releaseChainLease,
} from '../src/chain-eligibility.js';
import {
  stepThreeVariantForRun,
  appendCompletionReportRequirement,
  COMPLETION_REPORT_BLOCK,
  ISOLATED_COMPLETION_REPORT_BLOCK,
} from '../src/prompt-preamble.js';

let DatabaseSync = null;
let setupError = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch (err) {
  setupError = err;
}
const skip = setupError ? `node:sqlite unavailable: ${setupError.message}` : false;

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT NOT NULL, prompt_number TEXT, depends_on TEXT,
    status TEXT DEFAULT 'pending', pre_approved INTEGER DEFAULT 0,
    content TEXT, created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at TEXT
  )`);
  ensureChainWorkspaceSchema(db);
  return db;
}

test('legacy paused chain workspace schema rebuilds idempotently and quarantines legacy rows', { skip }, () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureChainWorkspaceSchema(db);
    db.exec('DROP TABLE chain_workspaces');
    db.prepare(`INSERT INTO chain_lifecycle (chain_id, project, mode, created_at)
      VALUES (?, ?, 'persistent_worktree', ?)`)
      .run('legacy-chain', 'orbit', '2026-01-01T00:00:00.000Z');
    db.exec(`CREATE TABLE chain_workspaces (
      chain_id TEXT PRIMARY KEY REFERENCES chain_lifecycle(chain_id),
      project TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'persistent_worktree',
      worktree_path TEXT,
      branch_name TEXT NOT NULL,
      initial_base_commit TEXT,
      current_head TEXT,
      provisioned_model TEXT,
      state TEXT NOT NULL DEFAULT 'declared'
        CHECK (state IN ('declared','provisioned','active','paused','quarantined','removed')),
      lease_holder_row_id INTEGER,
      lease_token TEXT,
      lease_kind TEXT CHECK (lease_kind IN ('run','manual-inspection') OR lease_kind IS NULL),
      lease_acquired_at TEXT,
      lease_heartbeat_at TEXT,
      lease_process_identity TEXT,
      lease_boot_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    db.prepare(`INSERT INTO chain_workspaces
      (chain_id, project, branch_name, state, created_at, updated_at)
      VALUES (?, ?, ?, 'paused', ?, ?)`)
      .run('legacy-chain', 'orbit', 'orbit/chain-legacy', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

    ensureChainWorkspaceSchema(db);
    const definition = db.prepare(`
      SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'chain_workspaces'
    `).get().sql;
    assert.doesNotMatch(definition, /'paused'/);
    assert.equal(db.prepare('SELECT state FROM chain_workspaces WHERE chain_id = ?').get('legacy-chain').state, 'quarantined');

    ensureChainWorkspaceSchema(db);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM chain_workspaces').get().count, 1);
    assert.throws(
      () => db.prepare(`UPDATE chain_workspaces SET state = 'paused' WHERE chain_id = 'legacy-chain'`).run(),
      /CHECK/,
    );
  } finally {
    db.close();
  }
});

function gitRepo() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-chain-6022-'));
  const git = (args, cwd = root) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  git(['init', '-b', 'master']);
  git(['config', 'user.email', 't@t']);
  git(['config', 'user.name', 't']);
  writeFileSync(join(root, 'base.txt'), 'base');
  git(['add', '.']);
  git(['commit', '-m', 'base']);
  return { root, git };
}

function makeChain(db, root, memberCount = 3) {
  const ids = [];
  for (let i = 1; i <= memberCount; i += 1) {
    ids.push(Number(db.prepare('INSERT INTO prompts (project, prompt_number, depends_on) VALUES (?, ?, ?)')
      .run('orbit', String(i), i === 1 ? null : String(i - 1)).lastInsertRowid));
  }
  const chainId = createChain(db, { projectId: 'orbit', initialMemberRowIds: ids });
  declareChainWorkspace(db, { chainId, projectId: 'orbit', branchName: chainBranchName(chainId) });
  return { chainId, ids };
}

test('three linear members share one root under .worktrees/chain-<chainId>; member 2 sees member 1 uncommitted state', { skip }, () => {
  const { root, git } = gitRepo();
  const db = freshDb();
  try {
    const { chainId, ids } = makeChain(db, root, 3);
    const ws = provisionChainWorkspace({ db, projectRoot: root, chainId, projectId: 'orbit', canonicalRef: 'refs/heads/master' });
    assert.equal(ws.worktreePath, chainWorktreePath(root, chainId));
    assert.ok(ws.worktreePath.includes(`${CHAIN_WORKTREE_PREFIX}${chainId}`));
    assert.equal(ws.state, 'provisioned');

    // member 1 runs: writes an UNCOMMITTED file, then releases
    const v1 = verifyChainWorkspaceForReuse({ db, projectRoot: root, chainId });
    assert.equal(v1.ok, true, JSON.stringify(v1.failures));
    writeFileSync(join(ws.worktreePath, 'carried.txt'), 'from member 1, uncommitted');

    // member 2 reuses the SAME tree and reads it — the target property
    const v2 = verifyChainWorkspaceForReuse({ db, projectRoot: root, chainId });
    assert.equal(v2.ok, true, JSON.stringify(v2.failures));
    assert.equal(readFileSync(join(ws.worktreePath, 'carried.txt'), 'utf8'), 'from member 1, uncommitted');

    // member 2 commits; the commit verifies from the CANONICAL root without
    // any restart, because the worktree shares the object database
    execFileSync('git', ['add', '.'], { cwd: ws.worktreePath });
    execFileSync('git', ['commit', '-m', '[Orbit] chain member 2'], { cwd: ws.worktreePath });
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws.worktreePath }).toString().trim();
    assert.deepEqual(chainCommitIsInProjectRepo({ projectRoot: root, commitHash: sha }), { ok: true });

    // head advances under the lease, atomically with release
    const version = getChain(db, chainId).chainVersion;
    const claim = claimChainMemberLaunch(db, { chainId, memberRowId: ids[0], expectedChainVersion: version, bootId: 'b', processIdentity: 'p' });
    assert.equal(claim.ok, true);
    assert.equal(advanceChainHead(db, { chainId, leaseToken: 'wrong', verifiedHead: sha }).ok, false);
    assert.equal(advanceChainHead(db, { chainId, leaseToken: claim.leaseToken, verifiedHead: sha }).ok, true);
    assert.equal(releaseChainLease(db, { chainId, leaseToken: claim.leaseToken }).ok, true);
    assert.equal(getChainWorkspace(db, chainId).currentHead, sha);

    // canonical branch advancing does NOT rebase the chain branch
    writeFileSync(join(root, 'canonical.txt'), 'canonical moves on');
    git(['add', '.']); git(['commit', '-m', 'canonical advance']);
    const v3 = verifyChainWorkspaceForReuse({ db, projectRoot: root, chainId });
    assert.equal(v3.ok, true, JSON.stringify(v3.failures));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('no pool or run path constructor can produce a chain path; provisioning never enters the pool', { skip }, () => {
  const { root } = gitRepo();
  const db = freshDb();
  try {
    db.exec(`CREATE TABLE worktree_dependency_pool (slug TEXT, slot_id INTEGER, worktree_path TEXT, state TEXT, created_at TEXT, updated_at TEXT)`);
    const { chainId } = makeChain(db, root, 1);
    provisionChainWorkspace({ db, projectRoot: root, chainId, projectId: 'orbit', canonicalRef: 'refs/heads/master' });
    const chainPath = chainWorktreePath(root, chainId).toLowerCase();
    // structural namespace disjointness — the recycle destroyers key off these
    for (const slot of [1, 2, 3]) {
      assert.notEqual(dependencyPoolSlotPath(root, slot).toLowerCase(), chainPath);
      assert.ok(dependencyPoolSlotPath(root, slot).includes(DEPENDENCY_POOL_DIRNAME));
    }
    for (const rowId of [1, 99, 12345]) {
      assert.notEqual(runWorktreePathForRow(root, rowId).toLowerCase(), chainPath);
    }
    assert.ok(!CHAIN_WORKTREE_PREFIX.startsWith(RUN_WORKTREE_PREFIX));
    assert.ok(!RUN_WORKTREE_PREFIX.startsWith(CHAIN_WORKTREE_PREFIX));
    // registry disjointness: provisioning wrote NOTHING into the pool table
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM worktree_dependency_pool').get().c, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('symlink/junction at the expected path is rejected; worktree without a registry record hard-fails', { skip }, () => {
  const { root } = gitRepo();
  const db = freshDb();
  try {
    const { chainId } = makeChain(db, root, 1);
    const expected = chainWorktreePath(root, chainId);
    mkdirSync(join(root, '.worktrees'), { recursive: true });
    const elsewhere = mkdtempSync(join(tmpdir(), 'orbit-elsewhere-'));
    try {
      symlinkSync(elsewhere, expected, 'junction');
      const containment = verifyChainPathContainment(root, expected);
      assert.equal(containment.ok, false);
      assert.equal(containment.reason, 'symlink-or-junction');
      assert.throws(() => provisionChainWorkspace({ db, projectRoot: root, chainId, projectId: 'orbit', canonicalRef: 'refs/heads/master' }), /symlink|junction|record/i);
    } finally {
      rmSync(expected, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
    // a plain directory squatting on the path with no chain_workspaces record
    // of a provisioned workspace also refuses (never silently adopt/reset)
    mkdirSync(expected, { recursive: true });
    const db2 = freshDb();
    const chain2 = createChain(db2, { projectId: 'orbit', chainId, initialMemberRowIds: [
      Number(db2.prepare(`INSERT INTO prompts (project, prompt_number) VALUES ('orbit','1')`).run().lastInsertRowid),
    ] });
    declareChainWorkspace(db2, { chainId: chain2, projectId: 'orbit', branchName: chainBranchName(chain2) });
    assert.throws(() => provisionChainWorkspace({ db: db2, projectRoot: root, chainId: chain2, projectId: 'orbit', canonicalRef: 'refs/heads/master' }), /refusing to adopt/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('detached HEAD left by a member fails the next reuse loudly', { skip }, () => {
  const { root } = gitRepo();
  const db = freshDb();
  try {
    const { chainId } = makeChain(db, root, 2);
    const ws = provisionChainWorkspace({ db, projectRoot: root, chainId, projectId: 'orbit', canonicalRef: 'refs/heads/master' });
    execFileSync('git', ['checkout', '--detach'], { cwd: ws.worktreePath });
    const verdict = verifyChainWorkspaceForReuse({ db, projectRoot: root, chainId });
    assert.equal(verdict.ok, false);
    assert.ok(verdict.failures.some(f => /detached|expected refs\/heads/.test(f)), JSON.stringify(verdict.failures));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('two workspaces with identical HEAD but different dirty state produce different boundary records', { skip }, () => {
  const { root } = gitRepo();
  const db = freshDb();
  try {
    const { chainId, ids } = makeChain(db, root, 2);
    const ws = provisionChainWorkspace({ db, projectRoot: root, chainId, projectId: 'orbit', canonicalRef: 'refs/heads/master' });
    writeFileSync(join(ws.worktreePath, 'dirty.txt'), 'state A');
    const a = captureChainBoundary({ db, chainId, memberRowId: ids[0], worktreePath: ws.worktreePath });
    assert.equal(a.ok, true);
    writeFileSync(join(ws.worktreePath, 'dirty.txt'), 'state B — same HEAD, different content');
    const b = captureChainBoundary({ db, chainId, memberRowId: ids[1], worktreePath: ws.worktreePath });
    assert.equal(b.ok, true);
    assert.equal(a.record.headCommit, b.record.headCommit);
    assert.notEqual(a.record.untrackedManifestHash, b.record.untrackedManifestHash);
    // snapshot failure preserves the previous valid boundary and pauses
    const bad = captureChainBoundary({ db, chainId, memberRowId: ids[1], worktreePath: join(root, 'no-such-dir') });
    assert.equal(bad.ok, false);
    assert.equal(bad.pauseChain, true);
    assert.equal(latestChainBoundary(db, chainId).untrackedManifestHash, b.record.untrackedManifestHash);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('branch and commits survive worktree removal; dirty removal refused; no --force', { skip }, () => {
  const { root, git } = gitRepo();
  const db = freshDb();
  try {
    const { chainId } = makeChain(db, root, 1);
    const ws = provisionChainWorkspace({ db, projectRoot: root, chainId, projectId: 'orbit', canonicalRef: 'refs/heads/master' });
    writeFileSync(join(ws.worktreePath, 'work.txt'), 'chain work');
    execFileSync('git', ['add', '.'], { cwd: ws.worktreePath });
    execFileSync('git', ['commit', '-m', 'chain commit'], { cwd: ws.worktreePath });
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws.worktreePath }).toString().trim();

    // dirty → refused
    writeFileSync(join(ws.worktreePath, 'uncommitted.txt'), 'dirty');
    const refused = removeChainWorktree({ db, projectRoot: root, chainId });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'worktree-dirty');
    rmSync(join(ws.worktreePath, 'uncommitted.txt'));

    const removed = removeChainWorktree({ db, projectRoot: root, chainId });
    assert.equal(removed.ok, true);
    assert.equal(removed.preservedBranch, chainBranchName(chainId));
    assert.ok(!existsSync(ws.worktreePath));
    // branch + commit still reachable from the canonical repo
    assert.equal(git(['rev-parse', chainBranchName(chainId)]), sha);
    assert.deepEqual(chainCommitIsInProjectRepo({ projectRoot: root, commitHash: sha }), { ok: true });
    assert.equal(getChainWorkspace(db, chainId).state, 'removed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── addendum: chain-member completion-log instructions ───────────────────────

test('a chain member NEVER receives the isolated STEP 3; mode comes from the chain record, not project config', { skip }, () => {
  // chain member + isolated project config → shared-tree variant (write the log)
  const chainStep3 = stepThreeVariantForRun({ isolatedWorktreeRun: true, chainRecordMode: 'persistent_worktree' });
  assert.match(chainStep3, /prepend this entry to COMPLETION_LOG\.archive\.md/);
  assert.doesNotMatch(chainStep3, /Do NOT write COMPLETION_LOG/);
  // non-chain isolated run keeps today's behaviour exactly
  assert.match(stepThreeVariantForRun({ isolatedWorktreeRun: true }), /Do NOT write COMPLETION_LOG/);
  assert.match(stepThreeVariantForRun({}), /prepend this entry to COMPLETION_LOG\.archive\.md/);

  const composed = appendCompletionReportRequirement('task body', { isolatedWorktreeRun: true, chainRecordMode: 'persistent_worktree' });
  assert.match(composed, /Do not integrate this member separately/);
  assert.match(composed, /prepend this entry to COMPLETION_LOG\.archive\.md/);
  assert.ok(!composed.includes(ISOLATED_COMPLETION_REPORT_BLOCK));
  // and without the chain mode, isolated config still selects the isolated block
  const isolatedComposed = appendCompletionReportRequirement('task body', { isolatedWorktreeRun: true });
  assert.ok(isolatedComposed.includes(ISOLATED_COMPLETION_REPORT_BLOCK));
});

test('a 3-member chain has three completion entries, one per member, before the chain is closed or merged', { skip }, () => {
  const { root } = gitRepo();
  const db = freshDb();
  try {
    const { chainId, ids } = makeChain(db, root, 3);
    const ws = provisionChainWorkspace({ db, projectRoot: root, chainId, projectId: 'orbit', canonicalRef: 'refs/heads/master' });
    const logPath = join(ws.worktreePath, 'COMPLETION_LOG.archive.md');
    // each member follows its (shared-tree) STEP 3 instruction: commit, then log
    ids.forEach((rowId, index) => {
      const n = index + 1;
      writeFileSync(join(ws.worktreePath, `member-${n}.txt`), `work of member ${n}`);
      execFileSync('git', ['add', '--', `member-${n}.txt`], { cwd: ws.worktreePath });
      execFileSync('git', ['commit', '-m', `[Orbit] Prompt #${n} — member ${n}`], { cwd: ws.worktreePath });
      const step3 = stepThreeVariantForRun({ isolatedWorktreeRun: true, chainRecordMode: 'persistent_worktree' });
      assert.match(step3, /COMPLETION_LOG\.archive\.md/);
      appendFileSync(logPath, `## PROMPT #${n} — member ${n}\n**Status:** ✅ Shipped\n\n---\n\n`);
      execFileSync('git', ['add', '--', 'COMPLETION_LOG.archive.md'], { cwd: ws.worktreePath });
      execFileSync('git', ['commit', '-m', `[Orbit] Prompt #${n} — completion entry`], { cwd: ws.worktreePath });
    });
    // chain is still OPEN, nothing merged — all three entries must already exist
    const chain = getChain(db, chainId);
    assert.equal(chain.open, true);
    const log = readFileSync(logPath, 'utf8');
    const entries = log.match(/^## PROMPT #\d+/gm) || [];
    assert.equal(entries.length, 3, `expected 3 completion entries before close/merge, found ${entries.length}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
