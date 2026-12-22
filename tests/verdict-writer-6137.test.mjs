import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

test('bounded healer repairs a stale report_status through the canonical verdict writer', {
  skip: !process.versions.electron && 'requires the Electron-native queue database runtime',
}, async () => {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const stateRoot = mkdtempSync(join(scratchRoot, 'verdict-writer-state-6137-'));
  const projectsRoot = join(stateRoot, 'projects');
  const projectRoot = join(projectsRoot, 'orbit');
  mkdirSync(projectsRoot, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  const git = args => execFileSync('git', args, {
    cwd: projectRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  let db;
  try {
    git(['init', '-b', 'master']);
    git(['config', 'user.email', 'orbit-test@sivants.local']);
    git(['config', 'user.name', 'Orbit Test']);
    const proofCommits = [];
    for (let promptNumber = 6124; promptNumber <= 6129; promptNumber++) {
      const proofFile = `proof-${promptNumber}.txt`;
      writeFileSync(join(projectRoot, proofFile), `canonical proof ${promptNumber}\n`);
      git(['add', '--', proofFile]);
      git(['commit', '-m', `[Orbit] Prompt #${promptNumber} — verdict proof`]);
      proofCommits.push(git(['rev-parse', 'HEAD']));
    }
    git(['update-ref', 'refs/remotes/origin/master', proofCommits.at(-1)]);
    writeFileSync(join(stateRoot, 'config.json'), JSON.stringify({
      projectsRoot,
      projects: { orbit: { path: projectRoot, display_name: 'Orbit Fixture' } },
    }), 'utf8');
    process.env.ORBIT_CONFIG_DIR = stateRoot;
    process.env.ORBIT_SANDBOX = '1';

    const queue = await import(`../src/queue.js?verdict-writer-6137=${randomUUID()}`);
    const { collectVerdictHealCandidates, healVerdictSplit } = await import(`../src/verdict-heal.js?verdict-heal-6137=${randomUUID()}`);
    await queue.initQueue();
    db = queue.getDb();
    const insertContradiction = db.prepare(`INSERT INTO prompts
      (project, content, prompt_number, status, started_at, completed_at,
       report_seen_at, report_status, reported_commit_hash, verdict, terminal_reason, expected_outcome)
      VALUES ('orbit', ?, ?, 'completed', ?, ?, ?, 'Failed', ?, 'shipped', ?, 'commit')`);
    const ids = proofCommits.map((commit, index) => {
      const promptNumber = String(6124 + index);
      return Number(insertContradiction.run(
        `[Orbit] Prompt #${promptNumber} — fixture`,
        promptNumber,
        '2026-08-08T00:00:00.000Z',
        '2026-08-08T00:01:00.000Z',
        '2026-08-08T00:00:30.000Z',
        commit,
        JSON.stringify({ state: 'FAILED', headline: 'Failed', evidence: {} }),
      ).lastInsertRowid);
    });
    db.prepare('UPDATE prompts SET verdict = NULL WHERE id = ?').run(ids[1]);

    assert.deepEqual(
      db.prepare('SELECT status, verdict, report_status FROM prompts WHERE id=?').get(ids[0]),
      { status: 'completed', verdict: 'shipped', report_status: 'Failed' },
      'fixture must begin as the status/report_status contradiction that broke the write path',
    );
    assert.deepEqual(
      db.prepare('SELECT status, verdict, report_status FROM prompts WHERE id=?').get(ids[1]),
      { status: 'completed', verdict: null, report_status: 'Failed' },
      'the second row exercises the completed-to-shipped legacy normalization path',
    );
    const candidatesBefore = collectVerdictHealCandidates(db).length;

    const healed = healVerdictSplit({
      db,
      setVerdict: queue.setVerdict,
      normalizeVerdict: queue.normalizeLegacyVerdict,
      dryRun: false,
      limit: 5,
    });
    assert.equal(healed.candidates.length, 6);
    assert.equal(healed.evaluatedCount, 5);
    assert.equal(healed.healedCount, 5);

    for (const [index, id] of ids.entries()) {
      assert.deepEqual(
        db.prepare('SELECT status, verdict, report_status FROM prompts WHERE id=?').get(id),
        index < 5
          ? { status: 'completed', verdict: 'shipped', report_status: 'Shipped' }
          : { status: 'completed', verdict: 'shipped', report_status: 'Failed' },
      );
      if (index < 5) {
        assert.deepEqual(
          db.prepare('SELECT proving_commit_sha, applied FROM prompt_verdict_heal_audit WHERE prompt_row_id=?').get(id),
          { proving_commit_sha: proofCommits[index], applied: 1 },
        );
      }
    }
    assert.equal(
      collectVerdictHealCandidates(db).length,
      candidatesBefore - 5,
      'a bounded write must remove exactly the five repaired contradictions',
    );
    const dryRun = healVerdictSplit({ db, dryRun: true });
    assert.equal(dryRun.candidates.length, 1);

    const siblingId = Number(db.prepare(`INSERT INTO prompts
      (project, content, prompt_number, status, started_at, completed_at,
       report_seen_at, report_status, reported_commit_hash, verdict, terminal_reason, expected_outcome)
      VALUES ('orbit', ?, '6130', 'partial', ?, ?, ?, 'Shipped', ?, 'partial', ?, 'commit')`).run(
      '[Orbit] Prompt #6130 — sibling fixture',
      '2026-08-08T00:00:00.000Z',
      '2026-08-08T00:01:00.000Z',
      '2026-08-08T00:00:30.000Z',
      proofCommits[1],
      JSON.stringify({ state: 'WORK_NOT_COMMITTED', headline: 'Partial', evidence: {} }),
    ).lastInsertRowid);
    const result = queue.setVerdict(siblingId, 'shipped', {
      source: 'agent_report',
      evidence: { writer: 'verdict-writer-6137', commit: proofCommits[1] },
      terminalReason: {
        state: 'SHIPPED',
        headline: 'Completion report proved shipped.',
        evidence: { commit: proofCommits[1] },
      },
      correctionReason: 'late_completion_log_entry',
    });

    assert.equal(result.changed, true, JSON.stringify(result));
    assert.deepEqual(
      { status: result.row?.status, verdict: result.row?.verdict, report_status: result.row?.report_status },
      { status: 'partial', verdict: 'partial', report_status: 'Partial' },
      JSON.stringify(result),
    );
    assert.deepEqual(
      db.prepare('SELECT status, verdict, report_status FROM prompts WHERE id=?').get(siblingId),
      { status: 'partial', verdict: 'partial', report_status: 'Partial' },
    );
  } finally {
    try { db?.close(); } catch { /* test cleanup */ }
    rmSync(stateRoot, { recursive: true, force: true });
    delete process.env.ORBIT_CONFIG_DIR;
    delete process.env.ORBIT_SANDBOX;
  }
});
