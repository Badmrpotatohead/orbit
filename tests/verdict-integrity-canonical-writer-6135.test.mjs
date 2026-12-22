import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

test('proof-only scheduled healing is accepted by the real canonical verdict writer', {
  skip: !process.versions.electron && 'requires the Electron-native queue database runtime',
}, async () => {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const stateRoot = mkdtempSync(join(scratchRoot, 'verdict-writer-state-6135-'));
  const projectRoot = mkdtempSync(join(scratchRoot, 'verdict-writer-repo-6135-'));
  const projectsRoot = join(stateRoot, 'projects');
  mkdirSync(projectsRoot, { recursive: true });
  const git = args => execFileSync('git', args, { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  let db;
  try {
    git(['init', '-b', 'master']);
    git(['config', 'user.email', 'orbit-test@sivants.local']);
    git(['config', 'user.name', 'Orbit Test']);
    writeFileSync(join(projectRoot, 'proof.txt'), 'canonical proof\n');
    git(['add', '--', 'proof.txt']);
    git(['commit', '-m', '[scratch] Prompt #6135 — canonical proof']);
    const sha = git(['rev-parse', 'HEAD']);

    writeFileSync(join(stateRoot, 'config.json'), JSON.stringify({
      projectsRoot,
      projects: { scratchcanonical: { path: projectRoot, display_name: 'Scratch Canonical' } },
    }), 'utf8');
    process.env.ORBIT_CONFIG_DIR = stateRoot;
    process.env.ORBIT_SANDBOX = '1';

    const queue = await import(`../src/queue.js?verdict-writer-6135=${randomUUID()}`);
    const { reconcileScheduledVerdictIntegrity } = await import(`../src/verdict-integrity-healer.js?verdict-writer-6135=${randomUUID()}`);
    await queue.initQueue();
    db = queue.getDb();
    const id = Number(db.prepare(`INSERT INTO prompts
      (project, content, prompt_number, status, started_at, completed_at,
       report_status, verdict, terminal_reason, expected_outcome)
      VALUES (?, ?, ?, 'partial', ?, ?, 'Partial', 'partial', ?, 'commit')`).run(
      'scratchcanonical', '[scratch] Prompt #6135 — fixture', '6135',
      '2026-08-08T00:00:00.000Z', '2026-08-08T00:01:00.000Z',
      JSON.stringify({ state: 'WORK_NOT_COMMITTED', headline: 'Partial', evidence: {} }),
    ).lastInsertRowid);

    const result = await reconcileScheduledVerdictIntegrity({
      db,
      setVerdict: queue.setVerdict,
      findings: { falseFails: [{
        project: 'scratchcanonical', projectPath: projectRoot, number: '6135', status: 'partial',
        taggedCommits: [{ hash: sha, subject: '[scratch] Prompt #6135 — canonical proof' }],
      }] },
    });
    assert.equal(result.healedCount, 1, JSON.stringify(result));
    const row = db.prepare('SELECT status, verdict, report_status, terminal_reason FROM prompts WHERE id=?').get(id);
    assert.equal(row.status, 'completed');
    assert.equal(row.verdict, 'shipped');
    // 2026-08-29 (Chris): report_status is the AGENT's word and no grader
    // rewrites it. The fixture row reported Partial, so it still reads Partial
    // after this write -- the verdict, status, source and rank above are what
    // this test is actually about, and they still move.
    assert.equal(row.report_status, 'Partial');
    assert.equal(JSON.parse(row.terminal_reason).evidence.commit, sha);
    const audit = db.prepare('SELECT proving_commit_sha, applied FROM prompt_verdict_heal_audit WHERE prompt_row_id=?').get(id);
    assert.equal(audit.proving_commit_sha, sha);
    assert.equal(audit.applied, 1);
  } finally {
    try { db?.close(); } catch { /* test cleanup */ }
    rmSync(stateRoot, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
    delete process.env.ORBIT_CONFIG_DIR;
    delete process.env.ORBIT_SANDBOX;
  }
});
