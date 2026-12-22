// #6020 — chain lifecycle contract verification.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

import {
  ensureChainLifecycleSchema,
  createChain,
  appendChainMember,
  appendChainMembers,
  closeChain,
  invalidateChain,
  cancelChain,
  getChain,
  chainForMemberRow,
  validateChainGraph,
  resolvePromptTableInProjectEdges,
  deriveChainCompletion,
  reconcileChainCompletionState,
  detectChainIntegration,
  chainBranchName,
  chainWorkspacePermitted,
  exportChain,
  importChain,
  CHAIN_STATES,
} from '../src/chain-lifecycle.js';

// node:sqlite avoids the better-sqlite3 Electron-ABI landmine: the bundled
// native module targets Electron's NODE_MODULE_VERSION and must never be
// rebuilt for system Node. chain-lifecycle.js only uses exec/prepare/run/get/
// all, which the built-in DatabaseSync shares.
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
  ensureChainLifecycleSchema(db);
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT NOT NULL,
    prompt_number TEXT,
    depends_on TEXT,
    status TEXT DEFAULT 'pending'
  )`);
  return db;
}

function addPrompt(db, project, number, dependsOn = null) {
  return Number(db.prepare('INSERT INTO prompts (project, prompt_number, depends_on) VALUES (?, ?, ?)')
    .run(project, String(number), dependsOn).lastInsertRowid);
}

test('create/append/close round-trips; order preserved across export/import', { skip }, () => {
  const db = freshDb();
  const a = addPrompt(db, 'orbit', '101');
  const b = addPrompt(db, 'orbit', '102', '101');
  const c = addPrompt(db, 'orbit', '103', '102');
  const chainId = createChain(db, { projectId: 'orbit', initialMemberRowIds: [a, b] });
  appendChainMember(db, chainId, c, { memberDeps: [b] });
  const chain = getChain(db, chainId);
  assert.deepEqual(chain.orderedMemberIds, [a, b, c]);
  assert.equal(chain.open, true);
  assert.equal(chain.state, 'eligible');
  closeChain(db, chainId);

  const payload = exportChain(db, chainId);
  const db2 = freshDb();
  const imported = importChain(db2, payload);
  assert.deepEqual(imported.orderedMemberIds, [a, b, c]);
  assert.equal(imported.projectId, 'orbit');
  assert.equal(imported.open, false);
  assert.equal(chainForMemberRow(db2, b).chainId, chainId);
});

test('appending to a closed chain fails', { skip }, () => {
  const db = freshDb();
  const a = addPrompt(db, 'orbit', '1');
  const chainId = createChain(db, { projectId: 'orbit', initialMemberRowIds: [a] });
  closeChain(db, chainId);
  const b = addPrompt(db, 'orbit', '2', '1');
  assert.throws(() => appendChainMember(db, chainId, b), /closed/);
});

test('appending anywhere but the tail fails', { skip }, () => {
  const db = freshDb();
  const a = addPrompt(db, 'orbit', '1');
  const b = addPrompt(db, 'orbit', '2', '1');
  const chainId = createChain(db, { projectId: 'orbit', initialMemberRowIds: [a, b] });
  // c depends on a (the head), not on b (the tail)
  const c = addPrompt(db, 'orbit', '3', '1');
  assert.throws(() => appendChainMember(db, chainId, c, { memberDeps: [a] }), /current tail/);
  // and a row already in a chain cannot be appended again anywhere
  assert.throws(() => appendChainMember(db, chainId, b, { memberDeps: [a] }), /already belongs/);
});

test('every append bumps chainVersion; close bumps it too', { skip }, () => {
  const db = freshDb();
  const a = addPrompt(db, 'orbit', '1');
  const chainId = createChain(db, { projectId: 'orbit', initialMemberRowIds: [a] });
  assert.equal(getChain(db, chainId).chainVersion, 1);
  const b = addPrompt(db, 'orbit', '2', '1');
  appendChainMember(db, chainId, b, { memberDeps: [a] });
  assert.equal(getChain(db, chainId).chainVersion, 2);
  const c = addPrompt(db, 'orbit', '3', '2');
  const d = addPrompt(db, 'orbit', '4', '3');
  appendChainMembers(db, chainId, [c, d]);
  assert.equal(getChain(db, chainId).chainVersion, 4);
  closeChain(db, chainId);
  assert.equal(getChain(db, chainId).chainVersion, 5);
});

test('an undeclared edge into a declared member invalidates with the offending edge identified', { skip }, () => {
  const db = freshDb();
  const a = addPrompt(db, 'orbit', '1');
  const b = addPrompt(db, 'orbit', '2', '1');
  const chainId = createChain(db, { projectId: 'orbit', initialMemberRowIds: [a, b] });
  // undeclared row attaches INTO the chain: depends on member b
  const stray = addPrompt(db, 'orbit', '9', '2');
  const verdict = validateChainGraph(db, chainId, { resolveInProjectEdges: resolvePromptTableInProjectEdges });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'undeclared-attachment');
  assert.match(verdict.offendingEdge, new RegExp(`row ${stray} -> row ${b}`));

  const result = invalidateChain(db, chainId, { reason: 'dependency structure changed', offendingEdge: verdict.offendingEdge });
  assert.equal(result.state, 'invalidated');
  const chain = getChain(db, chainId);
  assert.equal(chain.state, 'invalidated');
  assert.match(chain.invalidationReason, /offending edge/);
  // invalidated chains accept no further members and the transition is one-way
  const c = addPrompt(db, 'orbit', '3', '2');
  assert.throws(() => appendChainMember(db, chainId, c), /invalidated/);
});

test('linear declared chain with matching edges validates ok', { skip }, () => {
  const db = freshDb();
  const a = addPrompt(db, 'orbit', '1');
  const b = addPrompt(db, 'orbit', '2', '1');
  const c = addPrompt(db, 'orbit', '3', '2');
  const chainId = createChain(db, { projectId: 'orbit', initialMemberRowIds: [a, b, c] });
  assert.deepEqual(validateChainGraph(db, chainId, { resolveInProjectEdges: resolvePromptTableInProjectEdges }), { ok: true });
  // cross-project edges are not in-project edges — resolver excludes them
  addPrompt(db, 'orbit', '4', 'tellsafe#8');
  assert.deepEqual(validateChainGraph(db, chainId, { resolveInProjectEdges: resolvePromptTableInProjectEdges }), { ok: true });
});

test('a chain whose members are all terminal but which is still open does NOT report complete', { skip }, () => {
  const db = freshDb();
  const a = addPrompt(db, 'orbit', '1');
  const b = addPrompt(db, 'orbit', '2', '1');
  const chainId = createChain(db, { projectId: 'orbit', initialMemberRowIds: [a, b] });
  const statuses = { [a]: { terminal: true, succeeded: true }, [b]: { terminal: true, succeeded: true } };
  assert.equal(deriveChainCompletion(getChain(db, chainId), statuses).complete, false);
  assert.equal(deriveChainCompletion(getChain(db, chainId), statuses).reason, 'chain-open');
  closeChain(db, chainId);
  assert.equal(deriveChainCompletion(getChain(db, chainId), statuses).complete, true);
  // any non-succeeded terminal member blocks completion
  const failed = { [a]: { terminal: true, succeeded: true }, [b]: { terminal: true, succeeded: false } };
  assert.equal(deriveChainCompletion(getChain(db, chainId), failed).complete, false);
});

test('a completed chain with unintegrated commits reports completed_unintegrated and names its branch', { skip }, () => {
  const db = freshDb();
  const a = addPrompt(db, 'orbit', '1');
  const chainId = createChain(db, { projectId: 'orbit', initialMemberRowIds: [a] });
  closeChain(db, chainId);
  const statuses = { [a]: { terminal: true, succeeded: true } };
  const result = reconcileChainCompletionState(db, chainId, {
    memberStatuses: statuses,
    integrationProbe: () => ({ integrated: false, branch: chainBranchName(chainId), branchExists: true }),
  });
  assert.equal(result.state, 'completed_unintegrated');
  assert.equal(result.branch, `orbit/chain-${chainId}`);
  assert.equal(getChain(db, chainId).state, 'completed_unintegrated');
  // and once DETECTED integrated (however the merge happened), it flips
  const flipped = reconcileChainCompletionState(db, chainId, {
    memberStatuses: statuses,
    integrationProbe: () => ({ integrated: true, branch: chainBranchName(chainId), branchExists: true }),
  });
  assert.equal(flipped.state, 'integrated');
  assert.equal(getChain(db, chainId).state, 'integrated');
});

test('integration detection is ancestor-based against a real repo', { skip }, () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-chain-6013-'));
  try {
    const git = (args, cwd = root) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
    git(['init', '-b', 'master']);
    git(['config', 'user.email', 'test@test']);
    git(['config', 'user.name', 'test']);
    writeFileSync(join(root, 'a.txt'), 'base');
    git(['add', '.']); git(['commit', '-m', 'base']);
    const chainId = 'abc123';
    const branch = chainBranchName(chainId);
    git(['branch', branch]);
    git(['checkout', branch]);
    writeFileSync(join(root, 'b.txt'), 'chain work');
    git(['add', '.']); git(['commit', '-m', 'chain work']);
    git(['checkout', 'master']);

    // not merged yet
    let probe = detectChainIntegration({ projectRoot: root, chainId, canonicalRef: 'refs/heads/master' });
    assert.equal(probe.integrated, false);
    assert.equal(probe.branchExists, true);

    // EXTERNAL merge (plain git, no Orbit involvement) is detected
    git(['merge', '--no-ff', '-m', 'merge chain', branch]);
    probe = detectChainIntegration({ projectRoot: root, chainId, canonicalRef: 'refs/heads/master' });
    assert.equal(probe.integrated, true);

    // unknown chain branch: not integrated, branch missing
    probe = detectChainIntegration({ projectRoot: root, chainId: 'nosuch', canonicalRef: 'refs/heads/master' });
    assert.deepEqual(probe, { integrated: false, branch: 'orbit/chain-nosuch', branchExists: false });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('enabling the project setting creates no chains; flag read from RAW entry', { skip }, () => {
  const db = freshDb();
  const entry = { settings: { worktree: { chainWorkspace: true } } };
  assert.equal(chainWorkspacePermitted(entry), true);
  // #6026 — canonical location is TOP-LEVEL settings.chainWorkspace: the
  // managed settings.worktree block is re-normalized on write and unknown
  // keys inside it are stripped (observed live on 2026-08-05).
  assert.equal(chainWorkspacePermitted({ settings: { chainWorkspace: true, worktree: {} } }), true);
  assert.equal(chainWorkspacePermitted({ settings: { worktree: {} } }), false);
  assert.equal(chainWorkspacePermitted(null), false);
  // availability only: no chain rows exist merely because the setting is on
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM chain_lifecycle').get().c, 0);
});

test('immutability: chainId/project/mode/state constraints and one-way transitions', { skip }, () => {
  const db = freshDb();
  const a = addPrompt(db, 'orbit', '1');
  const chainId = createChain(db, { projectId: 'orbit', initialMemberRowIds: [a] });
  assert.ok(CHAIN_STATES.includes('completed_unintegrated'));
  assert.throws(() => createChain(db, { projectId: 'orbit', mode: 'shared' }), /mode/);
  assert.throws(() => chainBranchName('bad id with spaces'), /branch name/);
  // cancel closes and is terminal
  cancelChain(db, chainId);
  const chain = getChain(db, chainId);
  assert.equal(chain.state, 'cancelled');
  assert.equal(chain.open, false);
  assert.throws(() => appendChainMember(db, chainId, addPrompt(db, 'orbit', '2', '1')), /closed|cancelled/);
});
