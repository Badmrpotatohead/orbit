// #6021 — linear eligibility, shared traversal, atomic claim/lease.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluatePreApprovalClosure,
  resolvePromptDependencyComponent,
  evaluateChainLinearEligibility,
  ensureChainWorkspaceSchema,
  declareChainWorkspace,
  getChainWorkspace,
  claimChainMemberLaunch,
  releaseChainLease,
  acquireManualInspectionLease,
  releaseManualInspectionLease,
  leaseIsProvablyStale,
} from '../src/chain-eligibility.js';
import { createChain, appendChainMember, getChain } from '../src/chain-lifecycle.js';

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
    project TEXT NOT NULL,
    prompt_number TEXT,
    depends_on TEXT,
    status TEXT DEFAULT 'pending',
    pre_approved INTEGER DEFAULT 0,
    content TEXT,
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT
  )`);
  ensureChainWorkspaceSchema(db);
  return db;
}

function addPrompt(db, project, number, dependsOn = null, status = 'pending') {
  return Number(db.prepare('INSERT INTO prompts (project, prompt_number, depends_on, status) VALUES (?, ?, ?, ?)')
    .run(project, String(number), dependsOn, status).lastInsertRowid);
}

function linearChain(db, count = 3, { status = 'pending' } = {}) {
  const ids = [];
  for (let i = 1; i <= count; i += 1) {
    ids.push(addPrompt(db, 'orbit', String(i), i === 1 ? null : String(i - 1), status));
  }
  const chainId = createChain(db, { projectId: 'orbit', initialMemberRowIds: ids });
  declareChainWorkspace(db, { chainId, projectId: 'orbit', branchName: `orbit/chain-${chainId}` });
  return { chainId, ids };
}

test('fan-out (A->B, A->C) rejected, naming the condition', { skip }, () => {
  const db = freshDb();
  const a = addPrompt(db, 'orbit', '1');
  const b = addPrompt(db, 'orbit', '2', '1');
  const c = addPrompt(db, 'orbit', '3', '1'); // second successor of A
  const chainId = createChain(db, { projectId: 'orbit', initialMemberRowIds: [a, b, c] });
  const verdict = evaluateChainLinearEligibility(db, chainId);
  assert.equal(verdict.eligible, false);
  // A has two successors; the declared order c<-b also breaks. Either named
  // condition identifies the true structural failure, but fan-out must be
  // reported when degree is the violation.
  assert.ok(['fan-out', 'declared-order-mismatch'].includes(verdict.condition), verdict.condition);

  // pure fan-out with correct pair-order still rejects
  const db2 = freshDb();
  const a2 = addPrompt(db2, 'orbit', '1');
  const b2 = addPrompt(db2, 'orbit', '2', '1');
  addPrompt(db2, 'orbit', '3', '1'); // undeclared row also depending on a2 -> attachment
  const chain2 = createChain(db2, { projectId: 'orbit', initialMemberRowIds: [a2, b2] });
  const v2 = evaluateChainLinearEligibility(db2, chain2);
  assert.equal(v2.eligible, false);
  assert.equal(v2.condition, 'undeclared-attachment');
});

test('fan-in (A->C, B->C) rejected', { skip }, () => {
  const db = freshDb();
  const a = addPrompt(db, 'orbit', '1');
  const b = addPrompt(db, 'orbit', '2');
  const c = addPrompt(db, 'orbit', '3', '1, 2');
  const chainId = createChain(db, { projectId: 'orbit', initialMemberRowIds: [a, b, c] });
  const verdict = evaluateChainLinearEligibility(db, chainId);
  assert.equal(verdict.eligible, false);
  assert.ok(['fan-in', 'declared-order-mismatch'].includes(verdict.condition), verdict.condition);
});

test('A->B->C accepted', { skip }, () => {
  const db = freshDb();
  const { chainId } = linearChain(db, 3);
  const verdict = evaluateChainLinearEligibility(db, chainId);
  assert.equal(verdict.eligible, true);
  assert.equal(typeof verdict.chainVersion, 'number');
});

test('cross-project edge rejected; cycle diagnosed without throwing', { skip }, () => {
  const db = freshDb();
  const a = addPrompt(db, 'orbit', '1');
  const b = addPrompt(db, 'orbit', '2', '1, tellsafe#9');
  const chainId = createChain(db, { projectId: 'orbit', initialMemberRowIds: [a, b] });
  // make the cross-project target real so the inbound scan also sees it
  addPrompt(db, 'tellsafe', '9');
  const verdict = evaluateChainLinearEligibility(db, chainId);
  assert.equal(verdict.eligible, false);
  assert.equal(verdict.condition, 'cross-project-edge');

  // cycle: direct db writes (enqueue-time guard cannot make one)
  const db2 = freshDb();
  const x = addPrompt(db2, 'orbit', '10', '11');
  const y = addPrompt(db2, 'orbit', '11', '10');
  const component = resolvePromptDependencyComponent(db2, x);
  assert.ok(component.cycle, 'cycle must be diagnosed');
  assert.ok(component.cycle.path.includes(x) && component.cycle.path.includes(y));
  const chain2 = createChain(db2, { projectId: 'orbit', initialMemberRowIds: [x, y] });
  const v2 = evaluateChainLinearEligibility(db2, chain2);
  assert.equal(v2.eligible, false);
  assert.equal(v2.condition, 'cycle');
});

test('bounded traversal: a synthetic oversized graph hits the limit rather than hanging', { skip }, () => {
  const db = freshDb();
  // 60-node straight line, bounds set to 20
  let prev = null;
  let first = null;
  for (let i = 1; i <= 60; i += 1) {
    const id = addPrompt(db, 'orbit', String(i), prev ? String(i - 1) : null);
    if (!first) first = id;
    prev = id;
  }
  const component = resolvePromptDependencyComponent(db, first, { maxNodes: 20 });
  assert.equal(component.truncated, true);
  assert.ok(component.nodes.length <= 20);
});

test('concurrent dispatch of two members: exactly one acquires; the other is refused', { skip }, () => {
  const db = freshDb();
  const { chainId, ids } = linearChain(db, 2);
  const version = getChain(db, chainId).chainVersion;
  const first = claimChainMemberLaunch(db, {
    chainId, memberRowId: ids[0], expectedChainVersion: version, bootId: 'boot-1', processIdentity: 'pid:100',
  });
  assert.equal(first.ok, true);
  assert.ok(first.leaseToken);
  // second dispatcher tries member 2 while member 1 holds the lease AND its
  // predecessor has not succeeded — both independently refuse the claim
  const second = claimChainMemberLaunch(db, {
    chainId, memberRowId: ids[1], expectedChainVersion: version, bootId: 'boot-1', processIdentity: 'pid:200',
    isProcessLive: () => true,
  });
  assert.equal(second.ok, false);
  // and re-claiming the SAME member also refuses (row now launching)
  const again = claimChainMemberLaunch(db, {
    chainId, memberRowId: ids[0], expectedChainVersion: version, bootId: 'boot-1', processIdentity: 'pid:300',
    isProcessLive: () => true,
  });
  assert.equal(again.ok, false);
  assert.ok(['lease-held', 'row-not-runnable'].includes(again.condition), again.condition);
});

test('a lease held by a dead process from a previous boot is recoverable; one held by a live process is not', { skip }, () => {
  const db = freshDb();
  const { chainId, ids } = linearChain(db, 2);
  const version = getChain(db, chainId).chainVersion;
  const first = claimChainMemberLaunch(db, {
    chainId, memberRowId: ids[0], expectedChainVersion: version, bootId: 'boot-1', processIdentity: 'pid:100',
  });
  assert.equal(first.ok, true);
  // holder row finishes (terminal) but the lease was never released — crash shape
  db.prepare(`UPDATE prompts SET status = 'completed' WHERE id = ?`).run(ids[0]);

  // same boot, process still alive -> NOT stale, claim refused
  const live = claimChainMemberLaunch(db, {
    chainId, memberRowId: ids[1], expectedChainVersion: version, bootId: 'boot-1', processIdentity: 'pid:200',
    isProcessLive: () => true,
  });
  assert.equal(live.ok, false);
  assert.equal(live.condition, 'lease-held');

  // NEW boot, holder process dead -> provably stale, claim succeeds
  const recovered = claimChainMemberLaunch(db, {
    chainId, memberRowId: ids[1], expectedChainVersion: version, bootId: 'boot-2', processIdentity: 'pid:200',
    isProcessLive: () => false,
  });
  assert.equal(recovered.ok, true);

  // age alone is NEVER sufficient: active row + no liveness probe
  assert.equal(leaseIsProvablyStale({
    lease: { bootId: 'boot-0', processIdentity: 'pid:1', heartbeatAt: '2020-01-01T00:00:00Z' },
    holderRow: { status: 'running' },
    currentBootId: 'boot-9',
    isProcessLive: () => false,
  }), false, 'an active holder row blocks recovery even with an ancient heartbeat and dead process');
});

test('a row reclaims its OWN crashed lease across a boot; a live own-lease is still refused', { skip }, () => {
  const db = freshDb();
  const { chainId, ids } = linearChain(db, 1);
  const version = getChain(db, chainId).chainVersion;
  const first = claimChainMemberLaunch(db, {
    chainId, memberRowId: ids[0], expectedChainVersion: version, bootId: 'boot-1', processIdentity: 'pid:100',
  });
  assert.equal(first.ok, true);
  // crash shape: the restart reconciler restores the row to pending, but the
  // lease from the dead boot still names this row as holder.
  db.prepare(`UPDATE prompts SET status = 'pending' WHERE id = ?`).run(ids[0]);
  const resume = claimChainMemberLaunch(db, {
    chainId, memberRowId: ids[0], expectedChainVersion: version, bootId: 'boot-2', processIdentity: 'pid:200',
    isProcessLive: () => false,
  });
  assert.equal(resume.ok, true, `own-lease resume must succeed: ${resume.condition} ${resume.detail}`);
  // but the same-row claim against a LIVE holder process still refuses
  const raced = claimChainMemberLaunch(db, {
    chainId, memberRowId: ids[0], expectedChainVersion: version, bootId: 'boot-2', processIdentity: 'pid:300',
    isProcessLive: () => true,
  });
  assert.equal(raced.ok, false);
  assert.ok(['lease-held', 'row-not-runnable'].includes(raced.condition), raced.condition);
});

test('a chainVersion bump between eligibility check and claim aborts the claim', { skip }, () => {
  const db = freshDb();
  const { chainId, ids } = linearChain(db, 2);
  const version = getChain(db, chainId).chainVersion;
  // a late append bumps the version after the dispatcher read it
  const extra = addPrompt(db, 'orbit', '99', '2');
  appendChainMember(db, chainId, extra, { memberDeps: [ids[1]] });
  const claim = claimChainMemberLaunch(db, {
    chainId, memberRowId: ids[0], expectedChainVersion: version, bootId: 'boot-1', processIdentity: 'pid:1',
  });
  assert.equal(claim.ok, false);
  assert.equal(claim.condition, 'chain-version-changed');
});

test('manual-inspection lease blocks queue claims until released', { skip }, () => {
  const db = freshDb();
  const { chainId, ids } = linearChain(db, 1);
  const version = getChain(db, chainId).chainVersion;
  const manual = acquireManualInspectionLease(db, { chainId, declaredBy: 'user' });
  assert.equal(manual.ok, true);
  const claim = claimChainMemberLaunch(db, {
    chainId, memberRowId: ids[0], expectedChainVersion: version, bootId: 'b', processIdentity: 'p',
  });
  assert.equal(claim.ok, false);
  assert.equal(claim.condition, 'manual-inspection-lease');
  assert.equal(releaseManualInspectionLease(db, { chainId, leaseToken: manual.leaseToken }).ok, true);
  assert.equal(claimChainMemberLaunch(db, {
    chainId, memberRowId: ids[0], expectedChainVersion: version, bootId: 'b', processIdentity: 'p',
  }).ok, true);
});

test('release records the new head and frees the lease', { skip }, () => {
  const db = freshDb();
  const { chainId, ids } = linearChain(db, 1);
  const version = getChain(db, chainId).chainVersion;
  const claim = claimChainMemberLaunch(db, { chainId, memberRowId: ids[0], expectedChainVersion: version, bootId: 'b', processIdentity: 'p' });
  assert.equal(claim.ok, true);
  assert.equal(releaseChainLease(db, { chainId, leaseToken: 'wrong' }).ok, false);
  assert.equal(releaseChainLease(db, { chainId, leaseToken: claim.leaseToken, newHead: 'a'.repeat(40) }).ok, true);
  const ws = getChainWorkspace(db, chainId);
  assert.equal(ws.lease, null);
  assert.equal(ws.currentHead, 'a'.repeat(40));
  assert.equal(ws.state, 'provisioned');
});

test('shared traversal semantics match the recursive original, including the quirks', { skip }, () => {
  const rows = new Map();
  const put = (project, number, { status = 'waiting', deps = [], pre = 0 } = {}) => {
    rows.set(`${project}#${number}`, { id: rows.size + 1, project, prompt_number: number, status, pre_approved: pre, deps });
  };
  const opts = {
    dependencyLabels: row => row.deps,
    loadDependency: (project, number) => rows.get(`${project}#${number}`) || null,
  };
  // approved dep -> true
  put('p', '1', { status: 'pending' });
  put('p', '2', { deps: ['1'] });
  assert.equal(evaluatePreApprovalClosure(rows.get('p#2'), { ...opts }), true);
  // failed dep -> false
  put('p', '3', { status: 'failed' });
  put('p', '4', { deps: ['3'] });
  assert.equal(evaluatePreApprovalClosure(rows.get('p#4'), { ...opts }), false);
  // cycle -> false, no throw
  put('p', '5', { deps: ['6'] });
  put('p', '6', { deps: ['5'] });
  assert.equal(evaluatePreApprovalClosure(rows.get('p#5'), { ...opts }), false);
  // QUIRK preserved: diamond join onto an APPROVED shared dep -> false
  put('p', '7', { status: 'pending' });
  put('p', '8', { deps: ['7'] });
  put('p', '9', { deps: ['7'] });
  put('p', '10', { deps: ['8', '9'] });
  assert.equal(evaluatePreApprovalClosure(rows.get('p#10'), { ...opts }), false);
  // missing dep -> false; no deps at all -> false
  put('p', '11', { deps: ['404'] });
  assert.equal(evaluatePreApprovalClosure(rows.get('p#11'), { ...opts }), false);
  put('p', '12');
  assert.equal(evaluatePreApprovalClosure(rows.get('p#12'), { ...opts }), false);
});
