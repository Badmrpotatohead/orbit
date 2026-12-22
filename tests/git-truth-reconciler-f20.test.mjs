// F20 (PC rerun 2026-08-07) — TEST 9 regression.
//
// The stuck-card class: rows parked in `finalizing` past their reconciliation
// budget, carrying NO recorded commit hash, while a subject-matching commit sits
// reachable on the canonical branch. In the field the sweep logged
// `scanned=11 healed=0` forever because non-terminal rows were never selected at
// all, and — once selected — the push-result boundary in applyCanonicalVerdict
// rejected the write because a finalizing row has no push_result.
//
// Guard both halves, plus the freshness guard that must keep the reconciler from
// racing a finalization that is still inside its budget.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { finalizingStaleAtMs, isGitTruthEligibleRow } from '../src/git-truth-reconciler.js';

const execFileAsync = promisify(execFile);
const queueUrl = new URL('../src/queue.js', import.meta.url).href;
const reconcilerUrl = new URL('../src/git-truth-reconciler.js', import.meta.url).href;

async function run(command, args, cwd) {
  const env = { ...process.env };
  for (const key of ['GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_COUNT',
    'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'ORBIT_PROTECTED_COMMIT_TOKEN']) delete env[key];
  const result = await execFileAsync(command, args, { cwd, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env });
  return String(result.stdout || '').trim();
}

async function commit(repo, promptNumber, filename) {
  await writeFile(join(repo, filename), `${promptNumber}\n`, 'utf8');
  await run('git', ['add', filename], repo);
  await run('git', ['-c', 'core.hooksPath=.fixture-hooks', 'commit', '-m',
    `[Orbit] Prompt #${promptNumber} — stuck-card fixture`], repo);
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

test('a stale finalizing row heals from canonical subject match; a live one is left alone', async () => {
  const root = join(process.cwd(), '.tmp', `git-truth-f20-${process.pid}`);
  const repo = join(root, 'repo');
  const configDir = join(root, 'config');
  await mkdir(repo, { recursive: true });
  await mkdir(configDir, { recursive: true });
  const project = { path: repo, display_name: 'Orbit', canonicalBranch: 'master', completion_log: 'COMPLETION_LOG.md' };
  try {
    await run('git', ['init', '--initial-branch=master'], repo);
    await mkdir(join(repo, '.fixture-hooks'), { recursive: true });
    await run('git', ['config', 'core.hooksPath', '.fixture-hooks'], repo);
    await run('git', ['config', 'user.email', 'fixture@example.invalid'], repo);
    await run('git', ['config', 'user.name', 'Orbit Fixture'], repo);

    // Both prompts landed on canonical. Neither row ever recorded the hash —
    // exactly q224/q246, where subject match is the only possible candidate.
    for (const number of ['8801', '8802']) await commit(repo, number, `${number}.txt`);

    await writeFile(join(configDir, 'config.json'), JSON.stringify({
      projects: { orbit: project },
      settings: { gitTruthReconciler: { windowHours: 48 } },
    }), 'utf8');

    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const now = Date.now();
      const iso = ms => new Date(ms).toISOString();
      const insert = db.prepare(\`INSERT INTO prompts
        (id, project, content, status, prompt_number, authoritative_prompt_number,
         started_at, updated_at, expected_outcome, verdict, terminal_reason,
         finalization_evaluated_at, finalizing_started_at, finalizing_deadline_at)
        VALUES (?, ?, ?, 'finalizing', ?, ?, ?, ?, 'commit', NULL, ?, ?, ?, ?)\`);
      const park = (id, number, startedMs, budgetMs) => insert.run(
        id, 'orbit', \`[Orbit] Prompt #\${number} — stuck card\`, number, number,
        iso(startedMs), iso(now),
        JSON.stringify({ state: 'FINALIZING', headline: 'Verifying — reconciliation is checking this run' }),
        iso(startedMs + 1000), iso(startedMs), iso(startedMs + budgetMs),
      );
      // q9001: budget expired 40 minutes ago — the field's stuck card.
      park(9001, '8801', now - 45 * 60 * 1000, 5 * 60 * 1000);
      // q9002: finalization started 10s ago and is still inside its budget.
      park(9002, '8802', now - 10 * 1000, 5 * 60 * 1000);

      const logLines = [];
      const reconciler = gitTruth.createGitTruthReconciler({
        db, projects: ${JSON.stringify({ orbit: project })},
        setVerdict: queue.setVerdict, log: line => logLines.push(line),
      });
      const sweep = await reconciler.sweep();
      const rows = db.prepare('SELECT id, status, verdict, commit_verified_hash FROM prompts ORDER BY id').all();
      const events = db.prepare('SELECT * FROM git_truth_correction_events ORDER BY row_id').all();
      process.stdout.write(JSON.stringify({ sweep, rows, events, logLines }));
    `);

    const stale = result.rows.find(row => row.id === 9001);
    assert.equal(stale.verdict, 'shipped', 'stale finalizing row must heal from the canonical subject match');
    assert.match(stale.commit_verified_hash, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);

    const live = result.rows.find(row => row.id === 9002);
    assert.equal(live.status, 'finalizing', 'a finalization still inside its budget must not be raced');
    assert.equal(live.verdict, null);

    assert.equal(result.sweep.scanned, 1, 'only the stale row is eligible');
    assert.equal(result.sweep.healed, 1);
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].previous_state, 'finalizing');
    assert.equal(result.events[0].candidate_source, 'canonical_subject_match');
    assert.ok(
      result.logLines.some(line => line.includes('q9001') && line.includes('-> shipped')),
      'the heal must be logged per row',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('finalizing staleness falls back to a fixed grace when no deadline was stamped', () => {
  const now = Date.parse('2026-08-07T19:00:00.000Z');
  const base = { status: 'finalizing', verdict: null, expected_outcome: 'commit', updated_at: new Date(now).toISOString() };

  const withDeadline = { ...base, finalizing_deadline_at: new Date(now - 120_000).toISOString() };
  assert.equal(finalizingStaleAtMs(withDeadline), now - 120_000 + 60_000);
  assert.equal(isGitTruthEligibleRow(withDeadline, { nowMs: now }), true);

  const insideBudget = { ...base, finalizing_deadline_at: new Date(now + 120_000).toISOString() };
  assert.equal(isGitTruthEligibleRow(insideBudget, { nowMs: now }), false);

  const noDeadline = { ...base, finalizing_started_at: new Date(now - 20 * 60 * 1000).toISOString() };
  assert.equal(finalizingStaleAtMs(noDeadline), now - 20 * 60 * 1000 + 10 * 60 * 1000);
  assert.equal(isGitTruthEligibleRow(noDeadline, { nowMs: now }), true);

  // A cancelled or no-commit row stays excluded no matter how stale it is.
  assert.equal(isGitTruthEligibleRow({ ...withDeadline, cancelled_by_user: 1 }, { nowMs: now }), false);
  assert.equal(isGitTruthEligibleRow({ ...withDeadline, expected_outcome: 'none' }, { nowMs: now }), false);
  // A finalizing row that already carries a verdict is not the stuck-card class.
  assert.equal(isGitTruthEligibleRow({ ...withDeadline, verdict: 'shipped' }, { nowMs: now }), false);
});
