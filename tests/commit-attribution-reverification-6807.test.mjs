import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { runGitTaskInWorker } from '../src/git-executor.js';
import {
  applyCommitAttributionCorrection,
  ensureCommitAttributionCorrectionSchema,
  listCommitAttributionCorrections,
  resolveCommitAttributionLaunchBoundary,
  scanCommitAttribution,
} from '../src/commit-attribution-reverification.js';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(cwd, args, env = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return String(result.stdout || '').trim();
}

function createQueueDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT,
      content TEXT,
      status TEXT,
      prompt_number TEXT,
      authoritative_prompt_number TEXT,
      metadata TEXT,
      started_at TEXT,
      created_at TEXT,
      initial_head TEXT,
      commit_verified_hash TEXT,
      commit_verified_at TEXT,
      terminal_reason TEXT,
      verdict_evidence TEXT,
      verdict TEXT,
      verdict_source TEXT,
      report_status TEXT,
      completed_at TEXT,
      verdict_written_at TEXT,
      verdict_write_seq INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      stderr TEXT,
      updated_at TEXT
    );
    CREATE TABLE prompt_launch_attempts (
      id INTEGER PRIMARY KEY,
      queue_row_id INTEGER NOT NULL,
      launch_attempt_id TEXT NOT NULL,
      claimed_at TEXT NOT NULL
    );
  `);
  ensureCommitAttributionCorrectionSchema(db);
  return db;
}

test('q11217 external recovery replaces a stale baseline through auditable CAS re-verification', async () => {
  const root = mkdtempSync(join(scratchRoot, 'commit-reverify-6807-'));
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  mkdirSync(repo, { recursive: true });
  try {
    git(repo, ['init', '-b', 'master']);
    git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
    git(repo, ['config', 'user.name', 'Orbit Test']);
    git(repo, ['config', 'core.hooksPath', '.git/no-hooks']);
    writeFileSync(join(repo, 'baseline.txt'), 'baseline\n', 'utf8');
    git(repo, ['add', 'baseline.txt']);
    git(repo, ['commit', '--no-verify', '-m', 'Record baseline before recovered run'], {
      GIT_AUTHOR_DATE: '2030-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z',
    });
    const baseline = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['checkout', '-b', 'run/q11217']);
    writeFileSync(join(repo, 'runtime-review.js'), 'export const recovered = true;\n', 'utf8');
    git(repo, ['add', 'runtime-review.js']);
    git(repo, ['commit', '--no-verify', '-m', '[Orbit] Prompt #6801 — complete recovered runtime review'], {
      GIT_AUTHOR_DATE: '2030-01-01T02:05:00Z',
      GIT_COMMITTER_DATE: '2030-01-01T02:05:00Z',
    });
    const recovered = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['checkout', 'master']);
    git(repo, ['merge', '--no-verify', '--no-ff', 'run/q11217', '-m', 'Integrate recovered prompt']);
    const integration = git(repo, ['rev-parse', 'HEAD']);
    git(root, ['init', '--bare', remote]);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '--no-verify', '-u', 'origin', 'master']);
    git(repo, ['fetch', 'origin']);

    const db = createQueueDb();
    db.prepare(`
      INSERT INTO prompts (
        id, project, content, status, prompt_number, authoritative_prompt_number,
        metadata, started_at, created_at, initial_head, commit_verified_hash,
        commit_verified_at, terminal_reason, verdict_evidence, verdict,
        verdict_source, report_status, completed_at, verdict_written_at,
        verdict_write_seq, updated_at
      ) VALUES (
        11217, 'orbit', '[Orbit] PROMPT #6801 — recovered implementation',
        'completed', '#6801', '#6801', ?, '2030-01-01T03:00:00.000Z',
        '2030-01-01T01:59:00.000Z', ?, ?, '2030-01-01T02:01:00.000Z',
        ?, ?, 'shipped', 'manual', 'Shipped', '2030-01-01T02:10:00.000Z',
        '2030-01-01T02:10:00.000Z', 4, '2030-01-01T02:10:00.000Z'
      )
    `).run(
      JSON.stringify({ runBranch: 'run/q11217', operatorNote: recovered.slice(0, 8) }),
      baseline,
      baseline,
      JSON.stringify({ state: 'SHIPPED', evidence: { commit: baseline, source: 'stale-manual-modal' } }),
      JSON.stringify({ writer: 'manual-resolve-shipped', commit: baseline, operatorNote: recovered.slice(0, 8) }),
    );
    db.prepare(`
      INSERT INTO prompt_launch_attempts (queue_row_id, launch_attempt_id, claimed_at)
      VALUES (11217, 'first-attempt', '2030-01-01T02:00:00.000Z')
    `).run();
    const row = db.prepare(`SELECT * FROM prompts WHERE id = 11217`).get();
    const launchBoundary = resolveCommitAttributionLaunchBoundary(db, row);
    assert.deepEqual(launchBoundary, {
      startedAt: '2030-01-01T02:00:00.000Z',
      source: 'prompt-launch-attempt-history',
    });
    const scan = scanCommitAttribution({ projectRoot: repo, row, canonicalBranch: 'master', launchBoundary });
    assert.equal(scan.ok, true);
    assert.equal(scan.currentCommit, baseline);
    assert.equal(scan.currentAttributable, false, 'baseline must not remain immutable attribution');
    assert.equal(scan.commitFieldLocked, false);
    const candidate = scan.candidates.find(value => value.hash === recovered);
    assert.ok(candidate, 'recovered prompt-tagged implementation is discovered');
    assert.equal(candidate.published, true);
    assert.equal(candidate.remotePublished, true);
    assert.equal(candidate.preservedRunBranch, 'run/q11217');
    assert.ok(candidate.reachableFrom.includes('refs/remotes/origin/master'));
    assert.notEqual(candidate.hash, integration, 'the implementation commit, not only the merge wrapper, is attributed');

    const offMainScan = await runGitTaskInWorker(repo, 'scan-commit-attribution', {
      projectRoot: repo,
      row,
      canonicalBranch: 'master',
      launchBoundary,
      fetchRemote: false,
    }, { timeout: 45_000, label: 'q11217-reverification-test' });
    assert.equal(offMainScan.ok, true);
    assert.ok(offMainScan.candidates.some(value => value.hash === recovered), 'server worker scan finds the recovered commit off the request loop');

    // #7187 - the correction is no longer its own verdict authority. Without an
    // injected authoritative writer it produces no terminal verdict at all.
    const refusedWithoutWriter = applyCommitAttributionCorrection(db, {
      rowId: 11217,
      scan,
      candidateHash: recovered,
      expectedCurrentCommit: baseline,
      expectedVerdictWriteSeq: 4,
      operatorId: 'operator-a',
      authorizationResult: 'authorized',
      eventKey: 'q11217-correction-no-writer',
    });
    assert.equal(refusedWithoutWriter.ok, false);
    assert.equal(refusedWithoutWriter.reason, 'commit-attribution-correction-requires-authoritative-writer');

    const verdictWrites = [];
    const authoritativeWriter = (rowId, verdict, options) => {
      verdictWrites.push({ rowId, verdict, source: options.source, correctionReason: options.correctionReason });
      assert.equal(options.publicationConfirmation.confirmed, true);
      assert.equal(options.publicationConfirmation.commit, recovered);
      assert.equal(options.publicationConfirmation.remoteRef, 'refs/remotes/origin/master');
      db.prepare(`
        UPDATE prompts SET
          status = 'completed', verdict = ?, verdict_source = ?, report_status = 'Shipped',
          completed_at = COALESCE(completed_at, ?), terminal_reason = ?, verdict_evidence = ?,
          verdict_written_at = ?, verdict_write_seq = verdict_write_seq + 1,
          error = NULL, stderr = NULL
        WHERE id = ?
      `).run(
        verdict, options.verdictSource, '2030-01-01T02:15:00.000Z',
        JSON.stringify(options.terminalReason), JSON.stringify(options.evidence),
        '2030-01-01T02:15:00.000Z', rowId,
      );
      return { changed: true, row: db.prepare(`SELECT * FROM prompts WHERE id = ?`).get(rowId) };
    };

    const corrected = applyCommitAttributionCorrection(db, {
      rowId: 11217,
      scan,
      candidateHash: recovered,
      expectedCurrentCommit: baseline,
      expectedVerdictWriteSeq: 4,
      operatorId: 'operator-a',
      authorizationResult: 'authorized',
      applyVerdict: authoritativeWriter,
      eventKey: 'q11217-correction',
      now: new Date('2030-01-01T02:15:00.000Z'),
    });
    assert.equal(corrected.ok, true);
    assert.deepEqual(verdictWrites, [{ rowId: 11217, verdict: 'shipped', source: 'manual', correctionReason: 'manual_override' }],
      'exactly one request reaches the single authoritative verdict writer');
    const fresh = db.prepare(`SELECT * FROM prompts WHERE id = 11217`).get();
    assert.equal(fresh.commit_verified_hash, recovered);
    assert.equal(fresh.status, 'completed');
    assert.equal(fresh.verdict, 'shipped');
    assert.equal(JSON.parse(fresh.terminal_reason).evidence.previousVerifiedCommit, baseline);
    assert.equal(JSON.parse(fresh.verdict_evidence).supersededCommitEvidence.commit, baseline);
    assert.equal(JSON.parse(fresh.verdict_evidence).operatorNote, recovered.slice(0, 8), 'a note hash remains descriptive history, not authority');
    const history = listCommitAttributionCorrections(db, 11217);
    assert.equal(history.length, 1);
    assert.equal(history[0].previous_commit, baseline);
    assert.equal(history[0].corrected_commit, recovered);

    const replay = applyCommitAttributionCorrection(db, {
      rowId: 11217,
      scan,
      candidateHash: recovered,
      expectedCurrentCommit: baseline,
      expectedVerdictWriteSeq: 4,
      operatorId: 'operator-a',
      authorizationResult: 'authorized',
      applyVerdict: authoritativeWriter,
      eventKey: 'q11217-correction',
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.idempotent, true);
    assert.equal(listCommitAttributionCorrections(db, 11217).length, 1);

    const staleCas = applyCommitAttributionCorrection(db, {
      rowId: 11217,
      scan,
      candidateHash: recovered,
      expectedCurrentCommit: baseline,
      expectedVerdictWriteSeq: 4,
      operatorId: 'operator-b',
      authorizationResult: 'authorized',
      applyVerdict: authoritativeWriter,
      eventKey: 'q11217-stale-second-correction',
    });
    assert.equal(staleCas.ok, false);
    assert.equal(staleCas.reason, 'commit-attribution-correction-cas-conflict');
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
