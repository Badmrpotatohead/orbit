import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  formatGitTruthCorrectionPattern,
  resolveFullCommitHash,
} from '../src/git-truth-reconciler.js';

const execFileAsync = promisify(execFile);
const queueUrl = new URL('../src/queue.js', import.meta.url).href;
const reconcilerUrl = new URL('../src/git-truth-reconciler.js', import.meta.url).href;

async function run(command, args, cwd) {
  const env = { ...process.env };
  delete env.GIT_INDEX_FILE;
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_CONFIG_COUNT;
  delete env.GIT_CONFIG_KEY_0;
  delete env.GIT_CONFIG_VALUE_0;
  delete env.ORBIT_PROTECTED_COMMIT_TOKEN;
  const result = await execFileAsync(command, args, { cwd, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env });
  return String(result.stdout || '').trim();
}

async function commit(repo, promptNumber, filename) {
  await writeFile(join(repo, filename), `${promptNumber}\n`, 'utf8');
  await run('git', ['add', filename], repo);
  await run('git', ['-c', 'core.hooksPath=.fixture-hooks', 'commit', '-m', `[Orbit] Prompt #${promptNumber} — sanitized reconciliation fixture`], repo);
  return run('git', ['rev-parse', 'HEAD'], repo);
}

async function runQueueScript(configDir, source) {
  const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    const gitTruth = await import(${JSON.stringify(reconcilerUrl)});
    await queue.initQueue();
    ${source}
  `;
  const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
    cwd: process.cwd(),
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

test('four preserved rows heal through a real sweep while exclusions, precedence, rechecks, and concurrency stay safe', async () => {
  const root = join(process.cwd(), '.tmp', `git-truth-5612-${process.pid}`);
  const repo = join(root, 'repo');
  const configDir = join(root, 'config');
  await mkdir(repo, { recursive: true });
  await mkdir(configDir, { recursive: true });
  try {
    await run('git', ['init', '--initial-branch=master'], repo);
    await mkdir(join(repo, '.fixture-hooks'), { recursive: true });
    await run('git', ['config', 'core.hooksPath', '.fixture-hooks'], repo);
    await run('git', ['config', 'user.email', 'fixture@example.invalid'], repo);
    await run('git', ['config', 'user.name', 'Orbit Fixture'], repo);

    const hashes = {};
    for (const number of ['7101', '7102', '7103', '7104', '7202', '7203', '7206']) {
      hashes[number] = await commit(repo, number, `${number}.txt`);
    }
    const baseTip = await run('git', ['rev-parse', 'master'], repo);
    await run('git', ['switch', '-c', 'feature-late'], repo);
    hashes['7205'] = await commit(repo, '7205', '7205.txt');
    await run('git', ['switch', 'master'], repo);
    await run('git', ['switch', '-c', 'feature-conflict'], repo);
    hashes['7206-strong'] = await commit(repo, '7206', '7206-strong.txt');
    await run('git', ['switch', 'master'], repo);
    assert.equal(await run('git', ['rev-parse', 'master'], repo), baseTip);

    await writeFile(join(configDir, 'config.json'), JSON.stringify({
      projects: { orbit: { path: repo, display_name: 'Orbit', canonicalBranch: 'master', completion_log: 'COMPLETION_LOG.md' } },
      settings: { gitTruthReconciler: { windowHours: 48 } },
    }), 'utf8');

    const fixturePath = join(process.cwd(), 'tests', 'fixtures', 'git-truth-5612.json');
    const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
    const replacements = {
      '$COMMIT_VERIFIED': hashes['7101'],
      '$COMPLETION_LOG': hashes['7102'],
      '$REPORTED_COMMIT': hashes['7103'],
      '$DETERMINISTIC_NOTE': hashes['7104'],
    };
    const materialized = JSON.parse(JSON.stringify(fixture).replace(/\$[A-Z_]+/g, token => replacements[token] || token));
    await writeFile(join(repo, 'COMPLETION_LOG.archive.md'), `
## PROMPT #7102 — sanitized fixture
**Status:** Failed
**Commit:** ${hashes['7102']}
**Queue Row ID:** q9826
---
`, 'utf8');

    const first = await runQueueScript(configDir, `
      const db = queue.getDb();
      const fixture = ${JSON.stringify(materialized)};
      const now = new Date().toISOString();
      const insert = db.prepare(\`INSERT INTO prompts
        (id, project, content, status, prompt_number, authoritative_prompt_number,
         started_at, completed_at, updated_at, expected_outcome, report_status,
         verdict, verdict_source, verdict_evidence, terminal_reason,
         commit_verified_hash, reported_commit_hash, report_summary)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)\`);
      for (const row of fixture.rows) {
        insert.run(
          row.sourceQueueRowId, row.project, \`[Orbit] Prompt #\${row.prompt_number} — fixture\`,
          row.status, row.prompt_number, row.prompt_number, now, now, now,
          row.expected_outcome, row.verdict === 'evidence_incomplete' ? 'Evidence Incomplete' : row.verdict[0].toUpperCase() + row.verdict.slice(1),
          row.verdict, row.verdict_source, JSON.stringify(row.verdict_evidence), JSON.stringify(row.terminal_reason),
          row.commit_verified_hash, row.reported_commit_hash, row.deterministic_note,
        );
        for (const history of row.correction_history) {
          db.prepare(\`INSERT INTO prompt_verdict_history
            (queue_row_id, event_type, old_verdict, new_verdict, message, correction_reason, transition_key)
            VALUES (?, ?, ?, ?, 'sanitized repair history', ?, ?)\`)
            .run(row.sourceQueueRowId, history.event_type, history.old_verdict, history.new_verdict, history.correction_reason, history.transition_key);
        }
      }
      const add = (id, number, status, verdict, source, expected, verified, reported, summary, terminal) => insert.run(
        id, 'orbit', \`[Orbit] Prompt #\${number} — control\`, status, number, number, now, now, now,
        expected, verdict === 'evidence_incomplete' ? 'Evidence Incomplete' : verdict[0].toUpperCase() + verdict.slice(1),
        verdict, source === 'manual' ? 'manual' : 'inferred', JSON.stringify({ source, evidence: { writer: 'fixture' } }),
        JSON.stringify({ state: terminal || (verdict === 'failed' ? 'FAILED' : 'WORK_NOT_COMMITTED') }), verified, reported, summary,
      );
      add(9901, '7201', 'failed', 'failed', 'classifier', 'commit', null, null, null);
      add(9902, '7202', 'failed', 'failed', 'manual', 'commit', ${JSON.stringify(hashes['7202'])}, null, null);
      add(9903, '7203', 'failed', 'failed', 'classifier', 'none', ${JSON.stringify(hashes['7203'])}, null, null);
      add(9904, '7204', 'cancelled', 'failed', 'classifier', 'commit', ${JSON.stringify(hashes['7203'])}, null, null);
      add(9905, '7205', 'failed', 'failed', 'classifier', 'commit', ${JSON.stringify(hashes['7205'])}, null, null);
      add(9906, '7206', 'failed', 'failed', 'classifier', 'commit', ${JSON.stringify(hashes['7206-strong'])}, ${JSON.stringify(hashes['7206'])}, null);
      const reconciler = gitTruth.createGitTruthReconciler({ db, projects: ${JSON.stringify({ orbit: { path: repo, display_name: 'Orbit', canonicalBranch: 'master', completion_log: 'COMPLETION_LOG.md' } })}, setVerdict: queue.setVerdict });
      const sweeps = await Promise.all([reconciler.sweep(), reconciler.sweep()]);
      const rows = db.prepare('SELECT id, status, verdict, commit_verified_hash FROM prompts ORDER BY id').all();
      const events = db.prepare('SELECT * FROM git_truth_correction_events ORDER BY row_id').all();
      const checks = db.prepare('SELECT * FROM git_truth_checks ORDER BY queue_row_id').all();
      process.stdout.write(JSON.stringify({ sweeps, rows, events, checks }));
    `);

    for (const id of [9814, 9823, 9826, 9830]) {
      const row = first.rows.find(item => item.id === id);
      assert.equal(row.verdict, 'shipped', `q${id} should heal`);
      assert.match(row.commit_verified_hash, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
    }
    assert.equal(first.events.length, 4, 'concurrent sweeps must emit one event per heal');
    assert.equal(new Set(first.events.map(event => event.correction_key)).size, 4);
    assert.ok(first.events.every(event => event.candidate_hash.length >= 40));
    assert.equal(first.rows.find(row => row.id === 9901).verdict, 'failed', 'honest failure stays failed');
    assert.equal(first.rows.find(row => row.id === 9902).verdict, 'failed', 'manual failure stays failed');
    assert.equal(first.rows.find(row => row.id === 9903).verdict, 'failed', 'no-commit audit stays failed');
    assert.equal(first.rows.find(row => row.id === 9904).status, 'cancelled', 'cancelled row stays cancelled');
    assert.equal(first.rows.find(row => row.id === 9905).verdict, 'failed', 'late commit is not yet reachable');
    assert.equal(first.rows.find(row => row.id === 9906).verdict, 'failed', 'weaker reachable evidence cannot beat stronger contradictory evidence');
    const conflictCheck = first.checks.find(check => check.queue_row_id === 9906);
    assert.match(conflictCheck.result, /weaker_candidate_reachable/);

    await run('git', ['merge', '--ff-only', 'feature-late'], repo);
    const second = await runQueueScript(configDir, `
      const db = queue.getDb();
      const reconciler = gitTruth.createGitTruthReconciler({ db, projects: ${JSON.stringify({ orbit: { path: repo, display_name: 'Orbit', canonicalBranch: 'master', completion_log: 'COMPLETION_LOG.md' } })}, setVerdict: queue.setVerdict });
      const sweep = await reconciler.sweep();
      const late = db.prepare('SELECT status, verdict FROM prompts WHERE id = 9905').get();
      const events = db.prepare('SELECT * FROM git_truth_correction_events ORDER BY row_id').all();
      process.stdout.write(JSON.stringify({ sweep, late, events }));
    `);
    assert.equal(second.late.verdict, 'shipped', 'tip movement must trigger the second-sweep heal');
    assert.equal(second.events.length, 5);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ambiguous short hashes are rejected before attribution or reachability', async () => {
  const first = 'a'.repeat(40);
  const second = 'a'.repeat(39) + 'b';
  const result = await resolveFullCommitHash(async (_root, args) => {
    if (args[0] === 'rev-parse') return { status: 0, stdout: `${first}\n${second}\n`, stderr: '' };
    return { status: 0, stdout: 'commit\n', stderr: '' };
  }, process.cwd(), 'aaaaaaa');
  assert.deepEqual(result, { ok: false, reason: 'ambiguous_short_hash' });
});

test('Patterns We Noticed copy is generated from durable event aggregates', () => {
  const pattern = formatGitTruthCorrectionPattern({
    total: 4,
    projects: [{ project: 'orbit', count: 1 }, { project: 'image-studio', count: 3 }],
  }, { orbit: { display_name: 'Orbit' }, 'image-studio': { display_name: 'Image Studio' } });
  assert.equal(pattern.text, '4 verdicts corrected from Git today: Orbit 1, Image Studio 3.');
});
