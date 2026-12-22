import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createRepository(root) {
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.email', 'orbit-test@sivants.local']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'proof.txt'), 'real commit evidence\n');
  git(root, ['add', '--', 'proof.txt']);
  git(root, ['commit', '-m', '[Orbit] Prompt #6431 — terminal write fixture']);
  return git(root, ['rev-parse', 'HEAD']);
}

test('#6431 terminal settlement records an unresolvable hash as unverified without blocking or failing the run', {
  skip: !process.versions.electron && 'requires the Electron-native queue database runtime',
}, async () => {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const stateRoot = mkdtempSync(join(scratchRoot, 'commit-evidence-state-6431-'));
  const projectRoot = join(stateRoot, 'project');
  mkdirSync(projectRoot, { recursive: true });
  let db;
  try {
    const realCommit = createRepository(projectRoot);
    writeFileSync(join(stateRoot, 'config.json'), JSON.stringify({
      projectsRoot: stateRoot,
      projects: { orbit: { path: projectRoot, display_name: 'Orbit Fixture' } },
    }));
    process.env.ORBIT_CONFIG_DIR = stateRoot;
    process.env.ORBIT_SANDBOX = '1';

    const queue = await import(`../src/queue.js?commit-evidence-6431=${randomUUID()}`);
    const { completionReportIntegrity } = await import(`../src/completion-report-integrity.js?commit-evidence-6431=${randomUUID()}`);
    await queue.initQueue();
    db = queue.getDb();
    const insert = db.prepare(`
      INSERT INTO prompts
        (project, content, prompt_number, status, started_at, expected_outcome, run_commit_hash)
      VALUES ('orbit', ?, ?, 'partial', CURRENT_TIMESTAMP, 'commit', ?)
    `);

    const fabricatedId = Number(insert.run(
      '[Orbit] Prompt #6431 — fabricated evidence fixture',
      '6431',
      null,
    ).lastInsertRowid);
    const refused = queue.setVerdict(fabricatedId, 'shipped', {
      source: 'agent_report',
      evidence: { writer: 'commit-evidence-resolution-6431', commit: '8a4b2c1d' },
      terminalReason: { state: 'SHIPPED', headline: 'Agent reported Shipped.', evidence: {} },
    });
    assert.equal(refused.applied, true, JSON.stringify(refused));
    assert.equal(refused.commitEvidence.accepted, false);
    assert.match(refused.commitEvidence.message, /Commit evidence refused as verified settlement evidence: 8a4b2c1d/);
    assert.deepEqual(
      db.prepare('SELECT status, verdict, report_status, reported_commit_hash, commit_verified_hash FROM prompts WHERE id = ?').get(fabricatedId),
      {
        status: 'completed',
        verdict: 'shipped',
        report_status: 'Shipped',
        reported_commit_hash: '8a4b2c1d',
        commit_verified_hash: null,
      },
    );
    const refusedRow = queue.getById(fabricatedId);
    const reason = JSON.parse(refusedRow.terminal_reason);
    assert.equal(reason.state, 'COMMIT_EVIDENCE_UNVERIFIED');
    assert.equal(reason.evidence.reportedCommitResolves, false);
    assert.equal(reason.evidence.commitResolution.recordOnly, true);
    assert.equal(completionReportIntegrity(refusedRow).commitUnresolved, true);
    assert.notEqual(refusedRow.status, 'failed');

    const shortId = Number(insert.run(
      '[Orbit] Prompt #6431a — real short evidence fixture',
      '6431a',
      realCommit,
    ).lastInsertRowid);
    const shortHash = realCommit.slice(0, 8);
    const accepted = queue.setVerdict(shortId, 'shipped', {
      source: 'agent_report',
      evidence: { writer: 'commit-evidence-resolution-6431', commit: shortHash },
      terminalReason: { state: 'SHIPPED', headline: 'Agent reported Shipped.', evidence: {} },
    });
    assert.equal(accepted.applied, true, JSON.stringify(accepted));
    assert.equal(accepted.commitEvidence.accepted, true);
    assert.equal(accepted.commitEvidence.resolvedHash, realCommit);
    assert.equal(accepted.row.reported_commit_hash, shortHash);
    assert.equal(JSON.parse(accepted.row.terminal_reason).evidence.reportedCommitResolves, true);
  } finally {
    try { db?.close(); } catch { /* cleanup */ }
    rmSync(stateRoot, { recursive: true, force: true });
    delete process.env.ORBIT_CONFIG_DIR;
    delete process.env.ORBIT_SANDBOX;
  }
});
