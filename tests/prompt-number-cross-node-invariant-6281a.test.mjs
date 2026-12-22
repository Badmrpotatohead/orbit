import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { getDatabase } from '../src/db-driver.js';
import {
  assignPromptNumberWithDb,
  ensurePromptNumberAssignmentSchema,
  importPromptNumberAssignmentLedgerWithDb,
  markPromptNumberAssignmentOrphanedWithDb,
  recordPromptNumberAssignmentWithDb,
  reseatPromptNumberAuthorityWithDb,
} from '../src/prompt-number-block-leases.js';
import { provisionRunCommitRecorder } from '../src/run-commit-record.js';

const root = join(process.cwd(), '.orbit', 'tmp', `prompt-number-cross-node-6281a-${randomUUID()}`);
mkdirSync(root, { recursive: true });

test.after(() => {
  rmSync(root, { recursive: true, force: true });
});

function openDb(name) {
  const db = getDatabase(join(root, name));
  ensurePromptNumberAssignmentSchema(db);
  return db;
}

test('authority issues N remotely, then advances before allocating locally', () => {
  const db = openDb('remote-then-local.db');
  const remote = assignPromptNumberWithDb(db, {
    project: 'orbit', sourceNodeId: 'mac-node', authorityNodeId: 'pc-authority',
    requestKey: 'remote-request', minimumNumber: 6269,
  });
  const local = assignPromptNumberWithDb(db, {
    project: 'orbit', sourceNodeId: 'pc-authority', authorityNodeId: 'pc-authority',
    requestKey: 'local-request', minimumNumber: 1,
  });
  assert.equal(remote.canonicalNumber, 6269);
  assert.equal(local.canonicalNumber, 6270);
  assert.notEqual(local.canonicalNumber, remote.canonicalNumber);
  db.close();
});

test('reseat mode skips a target already held by a live assignment and reseat itself refuses it', () => {
  const db = openDb('reseat-live.db');
  const remote = assignPromptNumberWithDb(db, {
    project: 'orbit', sourceNodeId: 'mac-node', authorityNodeId: 'pc-authority',
    requestKey: 'remote-live-target', minimumNumber: 700,
  });
  assert.throws(() => reseatPromptNumberAuthorityWithDb(db, {
    project: 'orbit', newNumber: remote.canonicalNumber, actor: 'operator',
    reason: 'collision proof', previousConfigNumber: 900,
  }), error => error.code === 'PROMPT_NUMBER_RESEAT_COLLISION'
    && error.source === 'prompt_number_assignments');

  db.prepare(`
    INSERT INTO prompt_number_assignment_counters (project, next_number, updated_at, reseat_active)
    VALUES ('orbit', 700, '2026-08-12T00:00:00.000Z', 1)
    ON CONFLICT(project) DO UPDATE SET next_number = 700, reseat_active = 1
  `).run();
  const local = assignPromptNumberWithDb(db, {
    project: 'orbit', sourceNodeId: 'pc-authority', authorityNodeId: 'pc-authority',
    requestKey: 'local-during-reseat', minimumNumber: 1,
  });
  assert.equal(local.canonicalNumber, 701);
  db.close();
});

test('reseat mode skips spent orphans and refuses to release them across authorities', () => {
  const spentDb = openDb('reseat-spent-orphan.db');
  const spent = assignPromptNumberWithDb(spentDb, {
    project: 'orbit', sourceNodeId: 'authority-a', authorityNodeId: 'authority-a',
    requestKey: 'spent-orphan', minimumNumber: 701,
  });
  markPromptNumberAssignmentOrphanedWithDb(spentDb, { assignmentId: spent.assignmentId });
  reseatPromptNumberAuthorityWithDb(spentDb, {
    project: 'orbit', newNumber: 700, actor: 'operator', reason: 'reseat below spent orphan',
  });
  assert.equal(assignPromptNumberWithDb(spentDb, {
    project: 'orbit', sourceNodeId: 'primary', authorityNodeId: 'primary',
    requestKey: 'reseat-target', minimumNumber: 1,
  }).canonicalNumber, 700);
  assert.equal(assignPromptNumberWithDb(spentDb, {
    project: 'orbit', sourceNodeId: 'operator', authorityNodeId: 'out-of-band',
    requestKey: 'out-of-band-after-spent-orphan', minimumNumber: 1,
  }).canonicalNumber, 702);
  spentDb.close();

  const releasedDb = openDb('reseat-released-orphan.db');
  const released = assignPromptNumberWithDb(releasedDb, {
    project: 'orbit', sourceNodeId: 'authority-a', authorityNodeId: 'authority-a',
    requestKey: 'released-orphan', minimumNumber: 701,
  });
  markPromptNumberAssignmentOrphanedWithDb(releasedDb, { assignmentId: released.assignmentId });
  assert.throws(() => reseatPromptNumberAuthorityWithDb(releasedDb, {
    project: 'orbit', newNumber: 701, actor: 'operator', reason: 'release orphaned target',
  }), error => error.code === 'PROMPT_NUMBER_RESEAT_COLLISION');
  assert.equal(assignPromptNumberWithDb(releasedDb, {
    project: 'orbit', sourceNodeId: 'operator', authorityNodeId: 'out-of-band',
    requestKey: 'out-of-band-after-released-orphan', minimumNumber: 1,
  }).canonicalNumber, 702);
  releasedDb.close();
});

test('record, import, and raw SQL bypasses cannot mint a live ledger number', () => {
  const db = openDb('bypass.db');
  const owner = assignPromptNumberWithDb(db, {
    project: 'orbit', sourceNodeId: 'mac-node', authorityNodeId: 'pc-authority',
    requestKey: 'first-owner', minimumNumber: 800,
  });

  assert.throws(() => recordPromptNumberAssignmentWithDb(db, {
    assignmentId: 'record-bypass', project: 'orbit', number: owner.canonicalNumber,
    canonicalNumber: owner.canonicalNumber, sourceNodeId: 'pc-authority',
    authorityNodeId: 'pc-authority', requestKey: 'record-bypass', queueRowId: 10460,
  }), error => error.code === 'PROMPT_NUMBER_LIVE_ASSIGNMENT_COLLISION'
    && error.existingOwner.sourceNodeId === 'mac-node'
    && error.requestingOwner.queueRowId === 10460);

  assert.throws(() => importPromptNumberAssignmentLedgerWithDb(db, {
    authorityNodeId: 'other-authority',
    counters: [],
    assignments: [{
      assignment_id: 'import-bypass', project: 'orbit', assigned_number: 800,
      canonical_number: 800, authority_node_id: 'other-authority',
      source_node_id: 'other-node', request_key: 'import-bypass', state: 'assigned',
      queue_row_id: 10461,
    }],
  }), error => error.code === 'PROMPT_NUMBER_LIVE_ASSIGNMENT_COLLISION');

  assert.throws(() => db.prepare(`
    INSERT INTO prompt_number_assignments
      (assignment_id, project, assigned_number, canonical_number, authority_node_id,
       source_node_id, request_key, state, created_at)
    VALUES ('raw-bypass', 'orbit', 800, 800, 'raw-authority',
            'raw-node', 'raw-bypass', 'assigned', '2026-08-12T00:00:00.000Z')
  `).run(), /live prompt-number assignment collision/);
  db.close();
});

test('two source nodes interleave against one authority without duplicate issuance', () => {
  const db = openDb('interleaved.db');
  const sources = ['mac-node', 'pc-authority', 'mac-node', 'pc-authority', 'mac-node', 'pc-authority'];
  const issued = sources.map((sourceNodeId, index) => assignPromptNumberWithDb(db, {
    project: 'orbit', sourceNodeId, authorityNodeId: 'pc-authority',
    requestKey: `interleaved-${index}`, minimumNumber: index === 0 ? 900 : 1,
  }).canonicalNumber);
  assert.deepEqual(issued, [900, 901, 902, 903, 904, 905]);
  assert.equal(new Set(issued).size, issued.length);
  db.close();
});

test('run-scoped commit guard rejects reuse and names both node and queue-row owners', async () => {
  const repo = join(root, 'commit-repo');
  mkdirSync(repo, { recursive: true });
  for (const args of [
    ['init'],
    ['config', 'user.email', 'orbit-test@example.invalid'],
    ['config', 'user.name', 'Orbit Test'],
  ]) execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  writeFileSync(join(repo, 'file.txt'), 'baseline\n');
  execFileSync('git', ['add', 'file.txt'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'baseline'], { cwd: repo, stdio: 'ignore' });
  const baseline = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  const dbPath = join(root, 'commit-guard.db');
  const db = getDatabase(dbPath);
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      prompt_number TEXT,
      authoritative_prompt_number TEXT,
      initial_head TEXT,
      launch_attempt_id TEXT,
      root_queue_row_id INTEGER,
      metadata TEXT
    );
  `);
  ensurePromptNumberAssignmentSchema(db);
  db.prepare(`
    INSERT INTO prompts (id, project, prompt_number, authoritative_prompt_number, initial_head, metadata)
    VALUES (10469, 'orbit', '6269', '6269', ?, ?)
  `).run(baseline, JSON.stringify({ promptNumberSourceNodeId: 'pc-authority' }));
  db.prepare(`
    INSERT INTO prompt_number_assignments
      (assignment_id, project, assigned_number, canonical_number, authority_node_id,
       source_node_id, request_key, state, queue_row_id, created_at)
    VALUES ('remote-6269', 'orbit', 6269, 6269, 'pc-authority',
            'mac-node', 'remote-6269', 'assigned', 612, '2026-08-12T04:55:16.971Z')
  `).run();
  db.close();

  const recorder = await provisionRunCommitRecorder({
    queueRowId: 10469,
    project: 'orbit',
    worktreePath: repo,
    baselineCommit: baseline,
    runToken: 'commit-guard-proof',
    queueDbPath: dbPath,
    recordsRoot: join(root, 'commit-records'),
  });
  writeFileSync(join(repo, 'file.txt'), 'collision attempt\n');
  execFileSync('git', ['add', 'file.txt'], { cwd: repo, stdio: 'ignore' });
  const commit = spawnSync('git', ['commit', '-m', '[Orbit] Prompt #6269 — duplicate attempt'], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, ...recorder.env },
  });
  assert.notEqual(commit.status, 0);
  assert.match(commit.stderr, /Refusing commit subject/);
  assert.match(commit.stderr, /Existing owner: node=mac-node queue_row_id=612/);
  assert.match(commit.stderr, /Committing owner: node=pc-authority queue_row_id=10469/);
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(), baseline);

  const mismatched = spawnSync('git', ['commit', '-m', '[Orbit] Prompt #6271 — text-only mint attempt'], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, ...recorder.env },
  });
  assert.notEqual(mismatched.status, 0);
  assert.match(mismatched.stderr, /does not match queue row 10469's authoritative prompt #6269/);
  assert.match(mismatched.stderr, /Committing owner: node=pc-authority queue_row_id=10469/);
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(), baseline);
});

test('Linux runs carry a narrow launch-time guard snapshot instead of needing the queue database', async () => {
  const repo = join(root, 'snapshot-repo');
  mkdirSync(repo, { recursive: true });
  for (const args of [['init'], ['config', 'user.email', 'orbit-test@example.invalid'], ['config', 'user.name', 'Orbit Test']]) {
    execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  }
  writeFileSync(join(repo, 'file.txt'), 'baseline\n');
  execFileSync('git', ['add', 'file.txt'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'baseline'], { cwd: repo, stdio: 'ignore' });
  const baseline = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const dbPath = join(root, 'snapshot-guard.db');
  const db = getDatabase(dbPath);
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT NOT NULL, prompt_number TEXT,
    authoritative_prompt_number TEXT, initial_head TEXT, launch_attempt_id TEXT, root_queue_row_id INTEGER, metadata TEXT, content TEXT);`);
  ensurePromptNumberAssignmentSchema(db);
  db.prepare(`INSERT INTO prompts (id, project, prompt_number, authoritative_prompt_number, metadata, content)
    VALUES (20001, 'orbit', '7001', '7001', ?, 'SECRET PROMPT TEXT')`).run(JSON.stringify({ promptNumberSourceNodeId: 'linux-node', other: 'private' }));
  const insert = db.prepare(`INSERT INTO prompt_number_assignments (assignment_id, project, assigned_number, canonical_number,
    authority_node_id, source_node_id, request_key, state, queue_row_id, created_at) VALUES (?, ?, ?, ?, 'pc', ?, ?, 'assigned', ?, '2026-11-01T00:00:00Z')`);
  insert.run('dup-7001', 'orbit', 7001, 7001, 'mac-node', 'dup-7001', 77);
  insert.run('other-7002', 'orbit', 7002, 7002, 'mac-node', 'other-7002', 78);
  insert.run('elsewhere-7001', 'tellsafe', 7001, 7001, 'mac-node', 'elsewhere-7001', 79);
  db.close();

  const common = { queueRowId: 20001, project: 'orbit', worktreePath: repo, baselineCommit: baseline, queueDbPath: dbPath };
  const mac = await provisionRunCommitRecorder({ ...common, runToken: 'snap-mac', recordsRoot: join(root, 'snap-mac'), platform: 'darwin' });
  assert.equal(mac.request.promptNumberGuard, undefined, 'macOS keeps reading the database through its host hooks');

  const linux = await provisionRunCommitRecorder({ ...common, runToken: 'snap-linux', recordsRoot: join(root, 'snap-linux'), platform: 'linux' });
  const snapshot = linux.request.promptNumberGuard;
  assert.deepEqual(snapshot.assignments.map(a => a.assignment_id), ['dup-7001'], 'only this row\'s own number, only this project');
  assert.doesNotMatch(JSON.stringify(snapshot), /SECRET PROMPT TEXT|private/);

  // The guard decides from the snapshot alone: the database is gone.
  rmSync(dbPath, { force: true });
  writeFileSync(join(repo, 'file.txt'), 'attempt\n');
  execFileSync('git', ['add', 'file.txt'], { cwd: repo, stdio: 'ignore' });
  const commit = spawnSync('git', ['commit', '-m', '[Orbit] Prompt #7001 — collides'], { cwd: repo, encoding: 'utf8', env: { ...process.env, ...linux.env } });
  assert.notEqual(commit.status, 0);
  assert.match(commit.stderr, /Existing owner: node=mac-node queue_row_id=77/);
  const wrong = spawnSync('git', ['commit', '-m', '[Orbit] Prompt #7002 — wrong number'], { cwd: repo, encoding: 'utf8', env: { ...process.env, ...linux.env } });
  assert.match(wrong.stderr, /does not match queue row 20001's authoritative prompt #7001/);
});
