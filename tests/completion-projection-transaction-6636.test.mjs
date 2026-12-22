import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { buildProjection, statusToDisplay } from '../src/completion-projection.js';
import { renderCompactLog, renderProjectionNotesSection } from '../src/completion-markdown.js';
import {
  ensureCompletionEvidenceSchema,
  overlayAuthoritativeTerminalRecords,
  recordCompletionEvidence,
  recordCompletionEvidenceSafely,
  resolveCompletionEvidenceForRow,
} from '../src/completion-evidence.js';
import { auditCompletionProjection } from '../src/completion-projection-audit.js';
import {
  makeIsolationClaimHook,
  provisionRunWorktree,
  getRunLifecycle,
  transitionRunLifecycle,
  clearRunOwnerProcess,
} from '../src/worktree-run-isolation.js';
import { integrateIsolatedRun, projectCompletionEntry } from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import { mutate as protectedMutate } from '../src/protected-write.js';
import {
  patchCompletionLogBlockForRemoteConfirmed,
  patchCompletionLogEntry,
} from '../src/push-reconciliation.js';

const TEST_ROOT = join(resolve('.'), '.orbit', 'tmp');
mkdirSync(TEST_ROOT, { recursive: true });

function git(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_INDEX_FILE;
  for (const key of Object.keys(env)) if (/^GIT_CONFIG(_|$)/.test(key)) delete env[key];
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: process.platform === 'win32' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function projectionCommit(number, hash = '1'.repeat(40)) {
  return {
    hash,
    shortHash: hash.slice(0, 8),
    committedAt: '2026-08-20T12:00:00.000Z',
    author: 'Orbit Test',
    message: `[Reach] Prompt #${number} — implementation exists`,
    files: ['src/implementation.js'],
  };
}

test('q817/#529 semantics: a real commit cannot upgrade failed or superseded terminal records', () => {
  for (const status of ['failed', 'superseded', 'partial']) {
    const hash = status === 'failed' ? 'a'.repeat(40) : status === 'superseded' ? 'b'.repeat(40) : 'c'.repeat(40);
    const [entry] = buildProjection({
      commits: [projectionCommit('529', hash)],
      promptRows: [{
        id: 817,
        prompt_number: '529',
        status,
        verdict_source: 'manual',
        report_status: status,
        report_summary: `People explicitly recorded ${status}.`,
        content: '[Reach] Prompt #529 — rejected pin',
        completed_at: '2026-08-20T12:01:00.000Z',
        commit_verified_hash: hash,
        has_verified_owned_task_commit: 1,
        terminal_reason: JSON.stringify({ state: status.toUpperCase(), headline: `${status} by authority` }),
      }],
    });
    assert.equal(entry.status, status);
    assert.equal(entry.finalState, status.toUpperCase());
    assert.equal(entry.commit, hash, 'the full implementation hash remains evidence');
    assert.notEqual(statusToDisplay(entry.status), '✅ Shipped');
  }
});

test('commitless success is explicit and deterministic without an invented commit', () => {
  const [entry] = buildProjection({
    commits: [],
    promptRows: [{
      id: 818,
      prompt_number: '530',
      status: 'completed',
      expected_outcome: 'db_change',
      report_status: 'Shipped',
      report_summary: 'Updated the durable queue record.',
      content: '[Reach] Prompt #530 — DB-only operation',
      completed_at: '2026-08-20T12:02:00.000Z',
    }],
  });
  assert.equal(entry.commit, null);
  assert.equal(entry.notShippedKind, 'commitless-success');
  const first = renderCompactLog([entry]);
  const second = renderCompactLog([entry]);
  assert.equal(second, first);
  assert.match(first, /Completed — no commit expected/);
  assert.doesNotMatch(first, /\|\s+[a-f0-9]{7,40}\s+\|/i);
});

test('compact/archive rendering is byte-identical, LF-normalized, and preserves full hashes', () => {
  const hash = 'd'.repeat(40);
  const entry = {
    number: '531a', description: 'collision suffix', status: 'completed',
    commit: hash, shortCommit: hash.slice(0, 8), date: '2026-08-20',
    source: 'orbit-prompt', notes: 'Truthful notes.',
  };
  const compactLf = renderCompactLog([entry], { existingContent: '' });
  const compactCrlfInput = renderCompactLog([entry], { existingContent: '<!-- project: reach -->\r\n' });
  assert.equal(renderCompactLog([entry], { existingContent: '' }), compactLf);
  assert.doesNotMatch(compactLf, /\r/);
  assert.match(compactLf, new RegExp(hash));
  assert.match(compactCrlfInput, /<!-- project: reach -->/);
  const archive = renderProjectionNotesSection([entry]);
  assert.match(archive, new RegExp(hash));
  assert.equal(renderProjectionNotesSection([entry]), archive);
});

test('authoritative terminal records are stable per queue/run identity and require explicit supersession', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, launch_attempt_id TEXT)');
    db.prepare("INSERT INTO prompts VALUES (1, 'reach', '532', 'run-a')").run();
    const base = {
      queueRowId: 1, project: 'reach', promptNumber: '532', launchAttemptId: 'run-a',
      status: 'completed', commitHash: 'none', summary: 'DB operation complete',
      expectedOutcome: 'db_change', source: 'canonical-finalization',
      evidence: { expectedOutcome: 'db_change' },
    };
    const first = recordCompletionEvidence(db, base);
    const duplicate = recordCompletionEvidence(db, base);
    assert.equal(first.terminalRecord.semantic, 'commitless-success');
    assert.equal(duplicate.terminalRecord.identity_key, first.terminalRecord.identity_key);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompt_terminal_records').get().n, 1);
    const enriched = recordCompletionEvidence(db, { ...base, summary: 'DB operation complete with durable evidence' });
    assert.equal(enriched.terminalRecord.revision, 2);
    assert.equal(enriched.terminalRecord.summary, 'DB operation complete with durable evidence');
    assert.throws(
      () => recordCompletionEvidence(db, { ...base, status: 'failed', summary: 'late heuristic failure' }),
      error => error?.code === 'COMPLETION_TERMINAL_CONFLICT',
    );
    const safeConflict = recordCompletionEvidenceSafely(db, {
      ...base,
      status: 'partial',
      summary: 'delayed cleanup projection',
    });
    assert.equal(safeConflict.conflict, true);
    assert.equal(safeConflict.preserved, true);
    assert.equal(safeConflict.terminalRecord.semantic, 'commitless-success');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompt_terminal_conflicts').get().n, 1);
    assert.equal(db.prepare('SELECT semantic FROM prompt_terminal_records').get().semantic, 'commitless-success');

    db.prepare("INSERT INTO prompts VALUES (3, 'reach', '534', '')").run();
    const shipped = recordCompletionEvidence(db, {
      queueRowId: 3, project: 'reach', promptNumber: '534', launchAttemptId: 'run-shipped',
      status: 'completed', commitHash: 'a'.repeat(40), summary: 'Canonical shipped result',
      expectedOutcome: 'commit', source: 'canonical-finalization', evidence: { expectedOutcome: 'commit' },
    });
    assert.equal(shipped.terminalRecord.semantic, 'shipped');
    const delayedPartial = recordCompletionEvidenceSafely(db, {
      queueRowId: 3, project: 'reach', promptNumber: '534', launchAttemptId: 'run-shipped',
      status: 'partial', commitHash: 'none', summary: 'Delayed partial projection',
      expectedOutcome: 'commit', source: 'completion-projection', evidence: { expectedOutcome: 'commit' },
    });
    assert.equal(delayedPartial.conflict, true);
    assert.equal(delayedPartial.preserved, true);
    assert.equal(delayedPartial.terminalRecord.semantic, 'shipped');
    assert.equal(db.prepare('SELECT semantic FROM prompt_terminal_records WHERE queue_row_id = 3').get().semantic, 'shipped');
    const superseded = recordCompletionEvidence(db, {
      ...base,
      status: 'superseded',
      summary: 'Explicit authority superseded the operation.',
      explicitlySupersedes: first.terminalRecord.identity_key,
    });
    assert.equal(superseded.terminalRecord.semantic, 'superseded');
    assert.equal(resolveCompletionEvidenceForRow(db, {
      id: 1, project: 'reach', prompt_number: '532', launch_attempt_id: 'run-a',
    }).record.semantic, 'superseded');

    db.prepare("INSERT INTO prompts VALUES (2, 'reach', '533', '')").run();
    const external = recordCompletionEvidence(db, {
      queueRowId: 2, project: 'reach', promptNumber: '533', status: 'completed',
      commitHash: 'none', summary: 'External completion', expectedOutcome: 'none', source: 'external-mcp',
      evidence: { expectedOutcome: 'none' },
    });
    assert.equal(external.terminalRecord.semantic, 'external');
    const [externalRow] = overlayAuthoritativeTerminalRecords(db, [{
      id: 2, project: 'reach', prompt_number: '533', launch_attempt_id: '', metadata: '{}', status: 'completed',
    }], 'reach');
    const [externalEntry] = buildProjection({ commits: [], promptRows: [externalRow] });
    assert.equal(externalEntry.completionSemantics, 'external');
    assert.ok(externalEntry.flags.includes('external-completion'));
    assert.match(renderCompactLog([externalEntry]), /External completion/);
  } finally { db.close(); }
});

function casFixture() {
  const root = mkdtempSync(join(TEST_ROOT, 'projection-6636-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'source.txt'), 'base\n');
  writeFileSync(join(repo, 'COMPLETION_LOG.md'), '<!-- Orbit Compact Log — one line per entry, newest first -->\n<!-- Full notes: COMPLETION_LOG.archive.md -->\n<!-- Format: | #N | status | description | commit | date | -->\n');
  writeFileSync(join(repo, 'COMPLETION_LOG.archive.md'), '# Archive\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'base']);
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, launch_attempt_id TEXT,
    status TEXT, metadata TEXT, sandbox_session_id INTEGER, cwd_override TEXT,
    coordinator_id INTEGER, commit_verified_hash TEXT, commit_verified_at TEXT,
    reported_commit_hash TEXT, terminal_reason TEXT, launch_state TEXT,
    report_status TEXT, report_summary TEXT
  )`);
  return { root, repo, db, close() { db.close(); rmSync(root, { recursive: true, force: true }); } };
}

function startIntegratedRun(db, repo, rowId, number) {
  db.prepare("INSERT INTO prompts (id, project, prompt_number, launch_attempt_id, status, metadata, report_status) VALUES (?, 'reach', ?, ?, 'completed', '{}', 'Shipped')")
    .run(rowId, String(number), `run-${rowId}`);
  const baseline = git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase();
  const hook = makeIsolationClaimHook({ slug: 'reach', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline });
  hook(db, rowId);
  const ownership = getRunLifecycle(db, rowId).ownership;
  provisionRunWorktree({ db, projectRoot: repo, ownership });
  transitionRunLifecycle(db, rowId, RUN_LIFECYCLE_STATES.RUNNING);
  writeFileSync(join(ownership.worktreePath, 'source.txt'), `implementation ${number}\n`);
  git(ownership.worktreePath, ['add', '--', 'source.txt']);
  git(ownership.worktreePath, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', `[Reach] Prompt #${number} — implementation`]);
  const runCommit = git(repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).toLowerCase();
  db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = ?').run(runCommit, rowId);
  clearRunOwnerProcess(db, rowId);
  return { baseline, runCommit };
}

test('real finalization/CAS projection is clean, idempotent, ancestral, and leaves unrelated runtime files untouched', async () => {
  const fixture = casFixture();
  const { repo, db } = fixture;
  try {
    writeFileSync(join(repo, '.mcp.json'), '{"runtime":true}\n');
    writeFileSync(join(repo, 'runtime-metadata.json'), '{"keep":true}\n');
    const { baseline, runCommit } = startIntegratedRun(db, repo, 817, 817);
    const integrated = await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: 817, promptNumber: 817 });
    assert.equal(integrated.state, 'integrated');
    const projected = await projectCompletionEntry({
      db, projectRoot: repo, queueRowId: 817, promptNumber: 817,
      description: 'q817 clean finalization', status: 'completed', filesChanged: ['source.txt'],
    });
    assert.equal(projected.state, 'projected', JSON.stringify(projected));
    const tip = git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase();
    assert.equal(tip, projected.projectionCommit);
    assert.equal(git(repo, ['merge-base', '--is-ancestor', baseline, tip]), '');
    assert.equal(git(repo, ['merge-base', '--is-ancestor', runCommit, tip]), '');
    const trackedStatus = git(repo, ['status', '--short', '--untracked-files=no']);
    assert.equal(trackedStatus, '');
    const beforeBytes = readFileSync(join(repo, 'COMPLETION_LOG.md'));
    const duplicate = await projectCompletionEntry({ db, projectRoot: repo, queueRowId: 817, promptNumber: 817 });
    assert.equal(duplicate.state, 'already-projected');
    assert.deepEqual(readFileSync(join(repo, 'COMPLETION_LOG.md')), beforeBytes);
    assert.equal(readFileSync(join(repo, '.mcp.json'), 'utf8'), '{"runtime":true}\n');
    assert.equal(readFileSync(join(repo, 'runtime-metadata.json'), 'utf8'), '{"keep":true}\n');
    assert.equal(db.prepare('SELECT semantic FROM prompt_terminal_records WHERE queue_row_id = 817').get().semantic, 'partial');
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 817').get().status, 'completed');
  } finally { fixture.close(); }
});

test('pre-existing log edits and prior receipts wait for an operator decision without touching unrelated files', async () => {
  const fixture = casFixture();
  const { repo, db } = fixture;
  try {
    startIntegratedRun(db, repo, 819, 819);
    assert.equal((await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: 819, promptNumber: 819 })).state, 'integrated');
    const canonicalBytes = readFileSync(join(repo, 'COMPLETION_LOG.md'));
    appendFileSync(join(repo, 'COMPLETION_LOG.md'), '\nuser-authored note\n');
    writeFileSync(join(repo, 'unrelated-source.txt'), 'preserve me\n');
    const before = readFileSync(join(repo, 'COMPLETION_LOG.md'));
    const result = await projectCompletionEntry({ db, projectRoot: repo, queueRowId: 819, promptNumber: 819 });
    assert.equal(result.code, 'COMPLETION_PROJECTION_UNATTRIBUTED_RESIDUE');
    assert.match(result.error, /unattributed residue/);
    assert.match(result.targetState.diff, /user-authored note/);
    assert.deepEqual(readFileSync(join(repo, 'COMPLETION_LOG.md')), before);
    const audit = auditCompletionProjection({ db, project: 'reach', projectPath: repo });
    assert.equal(audit.mutationPerformed, false);
    assert.equal(audit.files.find(file => file.path === 'COMPLETION_LOG.md').ownership, 'unattributed-residue');
    assert.deepEqual(readFileSync(join(repo, 'COMPLETION_LOG.md')), before);
    assert.equal(readFileSync(join(repo, 'unrelated-source.txt'), 'utf8'), 'preserve me\n');

    const ownedResidue = Buffer.concat([canonicalBytes, Buffer.from('\n| #700 | ❌ Failed | prior Orbit projection | none | 2026-08-20 |\n')]);
    writeFileSync(join(repo, 'COMPLETION_LOG.md'), ownedResidue);
    const ownedHash = createHash('sha256').update(ownedResidue).digest('hex');
    const currentMetadata = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = 819').get().metadata || '{}');
    db.prepare('UPDATE prompts SET metadata = ? WHERE id = 819').run(JSON.stringify({
      ...currentMetadata,
      worktreeProjection: {
        receipt: { projectionCommit: 'e'.repeat(40), afterHashes: { 'COMPLETION_LOG.md': ownedHash } },
      },
    }));
    const reconciled = await projectCompletionEntry({ db, projectRoot: repo, queueRowId: 819, promptNumber: 819 });
    assert.equal(reconciled.state, 'needs-operator-decision', JSON.stringify(reconciled));
    assert.deepEqual(readFileSync(join(repo, 'COMPLETION_LOG.md')), ownedResidue);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM autonomy_stall_incidents WHERE condition_id = 'completion-log-residue' AND cleared_at IS NULL").get().n, 1);
    assert.equal(readFileSync(join(repo, 'unrelated-source.txt'), 'utf8'), 'preserve me\n');
  } finally { fixture.close(); }
});

test('push-reconcile and operator receipts both require a decision before canonical residue is cleared', async () => {
  const fixture = casFixture();
  const { repo, db } = fixture;
  try {
    const logPath = join(repo, 'COMPLETION_LOG.md');
    appendFileSync(logPath, '\n## PROMPT #700 — prior ship\n**Status:** ✅ Shipped\n**Commit:** aaaaaaa\n**Push:** Confirmed on origin/master\n**Notes:** Shipped normally.\n');
    git(repo, ['add', '--', 'COMPLETION_LOG.md']);
    git(repo, ['commit', '-m', 'add prior completion fixture']);

    protectedMutate(logPath, current => {
      const patched = patchCompletionLogEntry(current, '700', block => (
        patchCompletionLogBlockForRemoteConfirmed(block, 'refs/remotes/origin/master')
      ));
      return { content: patched.content, result: patched.changed };
    }, {
      classification: 'completion_log',
      override: { reason: 'push-reconcile normalization fixture' },
    });
    assert.match(readFileSync(logPath, 'utf8'), /Confirmed on refs\/remotes\/origin\/master/);
    assert.match(git(repo, ['status', '--short', '--untracked-files=no']), /COMPLETION_LOG\.md/);

    startIntegratedRun(db, repo, 820, 820);
    assert.equal((await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: 820, promptNumber: 820 })).state, 'integrated');
    const projected = await projectCompletionEntry({ db, projectRoot: repo, queueRowId: 820, promptNumber: 820 });
    assert.equal(projected.state, 'needs-operator-decision', JSON.stringify(projected));
    assert.match(readFileSync(logPath, 'utf8'), /Confirmed on refs\/remotes\/origin\/master/);

    startIntegratedRun(db, repo, 821, 821);
    assert.equal((await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: 821, promptNumber: 821 })).state, 'integrated');
    protectedMutate(logPath, current => `${current}\noperator-owned annotation\n`, {
      classification: 'user_edit',
      receiptActor: 'operator',
      override: { reason: 'operator edit fixture' },
    });
    const refused = await projectCompletionEntry({ db, projectRoot: repo, queueRowId: 821, promptNumber: 821 });
    assert.equal(refused.state, 'needs-operator-decision');
    assert.equal(refused.code, 'COMPLETION_PROJECTION_UNATTRIBUTED_RESIDUE');
    assert.match(readFileSync(logPath, 'utf8'), /operator-owned annotation/);
  } finally { fixture.close(); }
});

test('protected completion-log writes reject Status and Notes contradictions before bytes change', () => {
  const fixture = casFixture();
  const { repo } = fixture;
  try {
    const logPath = join(repo, 'COMPLETION_LOG.md');
    const before = readFileSync(logPath, 'utf8');
    assert.throws(() => protectedMutate(logPath, current => `${current}\n## PROMPT #822 — contradiction\n**Status:** ✅ Shipped\n**Notes:** This entry is retained as failed historical context and is not a GREEN claim.\n`, {
      classification: 'completion_log',
      override: { reason: 'contradiction rejection fixture' },
    }), error => error?.code === 'ERR_COMPLETION_LOG_STATUS_NOTES_CONTRADICTION');
    assert.equal(readFileSync(logPath, 'utf8'), before);
  } finally { fixture.close(); }
});

test('audit recognizes only exact receipt bytes as Orbit-owned residue', () => {
  const fixture = casFixture();
  const { repo, db } = fixture;
  try {
    const path = join(repo, 'COMPLETION_LOG.md');
    appendFileSync(path, '| #900 | ❌ Failed | receipt fixture | none | 2026-08-20 |\n');
    const hash = createHash('sha256').update(readFileSync(path)).digest('hex');
    db.prepare("INSERT INTO prompts (id, project, prompt_number, status, metadata) VALUES (900, 'reach', '900', 'failed', ?)")
      .run(JSON.stringify({ worktreeProjection: { receipt: { projectionCommit: 'e'.repeat(40), afterHashes: { 'COMPLETION_LOG.md': hash } } } }));
    let audit = auditCompletionProjection({ db, project: 'reach', projectPath: repo });
    assert.equal(audit.files.find(file => file.path === 'COMPLETION_LOG.md').ownership, 'orbit-owned-exact-bytes');
    appendFileSync(path, 'user delta\n');
    audit = auditCompletionProjection({ db, project: 'reach', projectPath: repo });
    assert.equal(audit.files.find(file => file.path === 'COMPLETION_LOG.md').ownership, 'unattributed-residue');
  } finally { fixture.close(); }
});
