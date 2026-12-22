#!/usr/bin/env node

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from '../src/managed-child-process.js';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
if (!process.versions.electron) {
  const electron = join(repoRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
  const child = spawnSync(electron, [fileURLToPath(import.meta.url)], {
    cwd: repoRoot,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'inherit',
    windowsHide: true,
  });
  process.exit(child.status ?? 1);
}

process.env.ORBIT_SKIP_VERDICT_HEAL_STARTUP = '1';
const configDir = process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit');
const backupPath = join(configDir, 'queue.db.backup-audit-5992');
const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();

if (!existsSync(backupPath)) await db.backup(backupPath);

const repositories = {
  orbit: { path: repoRoot, remote: 'origin/master' },
  imagestudio: { path: 'C:\\Sivants Projects\\Image Studio', remote: 'origin/main' },
};

function git(repoPath, args) {
  const result = spawnSync('git', args, {
    cwd: repoPath,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${repoPath}: ${result.error?.message || result.stderr || result.status}`);
  }
  return String(result.stdout || '').trim();
}

function verifyPublishedCommit(project, commit) {
  const repo = repositories[project];
  if (!repo) throw new Error(`No repository configured for ${project}`);
  const fullHash = git(repo.path, ['rev-parse', `${commit}^{commit}`]).toLowerCase();
  if (fullHash !== commit.toLowerCase()) throw new Error(`Commit mismatch for ${project}: ${commit} -> ${fullHash}`);
  git(repo.path, ['merge-base', '--is-ancestor', fullHash, repo.remote]);
  return fullHash;
}

const commits = Object.fromEntries(Object.entries({
  prompt5917: ['orbit', '7ae643521b42d750619d6cd6e80a2366b08081e2'],
  prompt5918: ['orbit', '74dc1495f3dde12f49a455ab55fde80c5807ebaa'],
  prompt5933: ['orbit', '12dc4ed79288e1c5ed5d0f141a0ded4a1cf20201'],
  prompt5939: ['orbit', '5eba82e60a52a4f6f513d9f17f586bda65423e9e'],
  prompt5945: ['orbit', '29c6ed1b8f160adfb7bb0c1317a0d6ee25f985e9'],
  prompt740: ['imagestudio', '5e213058bdc76ec3235923d55708fe2eb921a520'],
  prompt742Fix: ['imagestudio', '9b6e939ea67287adcc4f844f228ff69d4d70bd31'],
  bridgeRollback: ['orbit', 'eaa758bbbc5bdca002c076625d58ab580beea423'],
}).map(([key, [project, commit]]) => [key, verifyPublishedCommit(project, commit)]));

const corrections = [
  { id: 10181, project: 'orbit', expected: 'failed', verdict: 'shipped', commit: commits.prompt5917, promptNumber: '5917', summary: 'Recovered worker-based queue marker scanning and verified it on current master.' },
  { id: 10238, project: 'orbit', expected: 'partial', verdict: 'shipped', commit: commits.prompt5918, promptNumber: '5918', summary: 'Recovered the parked host pressure gauge after the retry chain exhausted.' },
  { id: 10232, project: 'orbit', expected: 'partial', verdict: 'shipped', commit: commits.prompt5933, promptNumber: '5933', summary: 'Recovered the parked Diary availability retry fix.' },
  { id: 10233, project: 'orbit', expected: 'partial', verdict: 'shipped', commit: commits.prompt5939, promptNumber: '5939', summary: 'Recovered the parked GPT-5.6 Luna default routing change.' },
  { id: 10223, project: 'orbit', expected: 'evidence_incomplete', verdict: 'shipped', commit: commits.prompt5945, promptNumber: '5945', summary: 'Recovered and verified the blocked-pull diagnostics change.' },
  { id: 10193, project: 'imagestudio', expected: 'evidence_incomplete', verdict: 'partial', commit: commits.prompt740, promptNumber: '740', summary: 'URI handling was centralized and shipped, but the original blank-panorama symptom was not reproduced.' },
  { id: 10187, project: 'imagestudio', expected: 'failed', verdict: 'superseded', replacementCommit: commits.prompt742Fix, promptNumber: '742', summary: 'The requested loader correction had already shipped under prompt #733; the later empty verification commit was not independent work.' },
  { id: 10219, project: 'orbit', expected: 'evidence_incomplete', verdict: 'superseded', replacementCommit: commits.bridgeRollback, promptNumber: '5922', summary: 'The isolated activation helper was intentionally superseded when the Bridge feature was rolled back under prompt #5984.' },
  { id: 10222, project: 'orbit', expected: 'failed', verdict: 'superseded', parentQueueRowId: 10219, promptNumber: '5943', summary: 'This deep review became obsolete when its source row was resolved as superseded; its reported commit was not valid.' },
  { id: 10243, project: 'orbit', expected: null, verdict: 'superseded', parentQueueRowId: 10223, promptNumber: '5996', summary: 'This queued deep review became obsolete after q10223 was recovered and verified.' },
];

function hotRow(id) {
  return db.prepare('SELECT * FROM prompts WHERE id = ?').get(id) || null;
}

const results = [];
for (const item of corrections) {
  const before = hotRow(item.id);
  if (!before) throw new Error(`q${item.id} is missing from the hot queue table`);
  if (before.project !== item.project) throw new Error(`q${item.id} project changed: ${before.project}`);
  if ((before.verdict || null) !== item.expected && before.verdict !== item.verdict) {
    throw new Error(`q${item.id} verdict changed: expected ${item.expected}, found ${before.verdict}`);
  }
  if (before.verdict === item.verdict) {
    results.push({ id: item.id, skipped: 'already-reconciled', verdict: item.verdict });
    continue;
  }
  const terminalReason = {
    state: item.verdict === 'shipped' ? 'SHIPPED' : item.verdict === 'partial' ? 'PARTIAL' : 'SUPERSEDED',
    headline: item.summary,
    evidence: {
      source: 'audit_reconciliation_5992',
      actor: 'system:audit-reconciliation',
      queueRowId: item.id,
      promptNumber: item.promptNumber,
      commit: item.commit || null,
      replacementCommit: item.replacementCommit || null,
      parentQueueRowId: item.parentQueueRowId || null,
    },
  };
  const canonicalCompletion = item.commit ? {
    verdict: item.verdict,
    commit: item.commit,
    summary: item.summary,
    identity: { queueRowId: item.id, promptNumber: item.promptNumber, project: item.project },
    lifecycle: { integrated: true, pushed: true },
    commitEvidence: { attributed: true, reachable: true, hash: item.commit },
  } : null;
  const result = queue.applyCanonicalVerdict(item.id, {
    verdict: item.verdict,
    source: 'manual',
    verdictSource: 'manual',
    evidence: {
      writer: 'reconcile-audit-queue-rows-5992',
      actor: 'system:audit-reconciliation',
      commit: item.commit || null,
      canonicalCompletion,
    },
    terminalReason,
    correctionReason: before.verdict ? 'manual_override' : null,
    correction: before.verdict ? {
      oldVerdict: before.verdict,
      newVerdict: item.verdict,
      message: item.summary,
    } : null,
    error: null,
    stderr: null,
  });
  if (result?.rejected || result?.dropped || !result?.changed) {
    throw new Error(`q${item.id} reconciliation was refused: ${result?.reason || JSON.stringify(result)}`);
  }
  results.push({ id: item.id, from: before.verdict, to: item.verdict, commit: item.commit || null });
}

const wrongOwnership = db.prepare(`
  SELECT * FROM prompt_commit_ownership
   WHERE queue_row_id = 10182 AND lower(commit_hash) LIKE 'f5a1c8955%'
`).get();
const wrongRow = hotRow(10182);
if (wrongOwnership || /^f5a1c8955/i.test(String(wrongRow?.commit_verified_hash || ''))) {
  db.transaction(() => {
    db.prepare(`
      INSERT OR IGNORE INTO prompt_completion_repair_audit (
        queue_row_id, repair_kind, repair_reason, requested_by,
        previous_evidence_json, proposed_changes_json, idempotency_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      10182,
      'remove_cross_task_commit_attribution',
      'Commit f5a1c8955 changed queue-list visibility and did not implement prompt #5918.',
      'system:audit-reconciliation',
      JSON.stringify({ rowCommit: wrongRow?.commit_verified_hash || null, ownership: wrongOwnership || null }),
      JSON.stringify({ commit_verified_hash: null, commit_verified_at: null, ownership: null }),
      'audit-5992:q10182:remove-f5a1c8955',
    );
    db.prepare(`DELETE FROM prompt_commit_ownership WHERE queue_row_id = 10182 AND lower(commit_hash) LIKE 'f5a1c8955%'`).run();
    const changed = db.prepare(`
      UPDATE prompts
         SET commit_verified_hash = NULL,
             commit_verified_at = NULL,
             updated_at = CURRENT_TIMESTAMP
       WHERE id = 10182
         AND lower(commit_verified_hash) LIKE 'f5a1c8955%'
    `).run().changes;
    if (wrongRow?.commit_verified_hash && changed !== 1) throw new Error('q10182 commit correction CAS failed');
  })();
  results.push({ id: 10182, correction: 'removed-cross-task-commit-f5a1c8955' });
}

const expected = new Map(corrections.map(item => [item.id, item.verdict]));
for (const [id, verdict] of expected) {
  const row = hotRow(id);
  if (!row || row.verdict !== verdict) throw new Error(`q${id} postcondition failed: ${row?.verdict || 'missing'} != ${verdict}`);
}
if (/^f5a1c8955/i.test(String(hotRow(10182)?.commit_verified_hash || ''))) throw new Error('q10182 still carries the unrelated commit');
if (db.prepare(`SELECT 1 FROM prompt_commit_ownership WHERE queue_row_id = 10182 AND lower(commit_hash) LIKE 'f5a1c8955%'`).get()) {
  throw new Error('q10182 still owns the unrelated commit');
}

const integrity = db.pragma('integrity_check');
const foreignKeys = db.pragma('foreign_key_check');
if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') throw new Error(`SQLite integrity check failed: ${JSON.stringify(integrity)}`);
if (foreignKeys.length) throw new Error(`SQLite foreign-key check failed: ${JSON.stringify(foreignKeys)}`);

console.log(JSON.stringify({ ok: true, backupPath, results, integrity: 'ok', foreignKeyViolations: 0 }, null, 2));
db.close();
