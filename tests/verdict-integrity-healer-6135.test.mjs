import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';

import { runGitInWorker } from '../src/git-executor.js';
import { buildNeedsYouInventory } from '../src/needs-you.js';
import {
  clearVerdictIntegrityNeedsYouFindingsForTests,
  getVerdictIntegrityNeedsYouFindings,
  reconcileScheduledVerdictIntegrity,
} from '../src/verdict-integrity-healer.js';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');

function repoFixture() {
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'verdict-heal-6135-'));
  const git = args => execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git(['init', '-b', 'master']);
  git(['config', 'user.email', 'orbit-test@sivants.local']);
  git(['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'proof.txt'), 'base\n');
  git(['add', '--', 'proof.txt']);
  git(['commit', '-m', 'base']);
  return { root, git };
}

function promptDb({ project, promptNumber, status }) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT NOT NULL,
    prompt_number TEXT,
    status TEXT,
    report_status TEXT,
    terminal_reason TEXT,
    verdict TEXT
  )`);
  const id = Number(db.prepare(`INSERT INTO prompts
    (project, prompt_number, status, report_status, terminal_reason, verdict)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run(project, promptNumber, status, status === 'partial' ? 'Partial' : 'Failed', '{}', status).lastInsertRowid);
  const setVerdict = (rowId, verdict) => {
    if (verdict !== 'shipped') return false;
    db.prepare(`UPDATE prompts SET status='completed', report_status='Shipped', verdict='shipped' WHERE id=?`).run(rowId);
    return true;
  };
  return { db, id, setVerdict };
}

test('a false fail proven on canonical HEAD heals and audits the proving commit SHA', async () => {
  const { root, git } = repoFixture();
  const { db, id, setVerdict } = promptDb({ project: 'scratch-proof', promptNumber: '6135', status: 'partial' });
  try {
    writeFileSync(join(root, 'proof.txt'), 'shipped\n');
    git(['add', '--', 'proof.txt']);
    git(['commit', '-m', '[scratch] Prompt #6135 — shipped work']);
    const sha = git(['rev-parse', 'HEAD']);
    const result = await reconcileScheduledVerdictIntegrity({
      db,
      setVerdict,
      findings: {
        falseFails: [{
          project: 'scratch-proof', projectPath: root, number: '6135', status: 'partial',
          taggedCommits: [{ hash: sha, subject: '[scratch] Prompt #6135 — shipped work' }],
        }],
      },
      runGit: runGitInWorker,
    });

    assert.equal(result.healedCount, 1);
    assert.equal(result.unresolvedCount, 0);
    const healedRow = db.prepare('SELECT status, verdict, report_status FROM prompts WHERE id=?').get(id);
    assert.equal(healedRow.status, 'completed');
    assert.equal(healedRow.verdict, 'shipped');
    assert.equal(healedRow.report_status, 'Shipped');
    const audit = db.prepare(`SELECT proving_commit_sha, heal_source, resolved_verdict, applied
      FROM prompt_verdict_heal_audit WHERE prompt_row_id=?`).get(id);
    assert.equal(audit.proving_commit_sha, sha);
    assert.equal(audit.heal_source, 'scheduled-verdict-integrity');
    assert.equal(audit.resolved_verdict, 'shipped');
    assert.equal(audit.applied, 1);
    const repeated = await reconcileScheduledVerdictIntegrity({
      db,
      setVerdict,
      findings: {
        falseFails: [{ project: 'scratch-proof', projectPath: root, number: '6135', status: 'partial', taggedCommits: [{ hash: sha }] }],
      },
      runGit: runGitInWorker,
    });
    assert.equal(repeated.healedCount, 0);
    assert.equal(repeated.unresolvedCount, 0);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
    clearVerdictIntegrityNeedsYouFindingsForTests();
  }
});

test('a salvage-only commit is never healed and remains visible as reference evidence', async () => {
  const { root, git } = repoFixture();
  const { db, id, setVerdict } = promptDb({ project: 'scratch-salvage', promptNumber: '6041', status: 'failed' });
  try {
    git(['switch', '-c', 'salvage/q10320-2026-08-07']);
    writeFileSync(join(root, 'proof.txt'), 'salvaged only\n');
    git(['add', '--', 'proof.txt']);
    git(['commit', '-m', '[scratch] Prompt #6041 — salvage only']);
    const salvageSha = git(['rev-parse', 'HEAD']);
    git(['switch', 'master']);

    const result = await reconcileScheduledVerdictIntegrity({
      db,
      setVerdict,
      findings: {
        falseFails: [{
          project: 'scratch-salvage', projectPath: root, number: '6041', status: 'failed',
          taggedCommits: [{ hash: salvageSha, subject: '[scratch] Prompt #6041 — salvage only' }],
        }],
      },
      runGit: runGitInWorker,
    });

    assert.equal(result.healedCount, 0);
    assert.equal(result.unresolvedCount, 1);
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id=?').get(id).status, 'failed');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM prompt_verdict_heal_audit').get().count, 0);
    const inventory = buildNeedsYouInventory({ verdictIntegrityFindings: getVerdictIntegrityNeedsYouFindings() });
    assert.deepEqual(inventory.needsYou, []);
    assert.equal(inventory.reference.length, 1);
    assert.equal(inventory.reference[0].kind, 'verdict_integrity_unresolved');
    assert.match(inventory.reference[0].reason, /no candidate commit is an ancestor of canonical HEAD/);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
    clearVerdictIntegrityNeedsYouFindingsForTests();
  }
});
