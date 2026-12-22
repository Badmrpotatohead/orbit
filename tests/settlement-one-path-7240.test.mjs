// [Orbit] Prompt #7240 — settlement is two facts and one path.
//
// FACT 1: what the agent said — the last complete <completion_report> block in
//         the run's transcript, ANSI/cursor escapes stripped, unknown status
//         words rejected as no-report.
// FACT 2: where the commit is — ONE fetch of the remote canonical ref per
//         repository per settlement window, then ONE
//         `merge-base --is-ancestor` per row. A timeout is UNKNOWN, never a
//         negative.
//
// THE ONE PATH: read transcript -> resolve commit -> one ancestry check ->
//               applyCanonicalVerdict once -> release the slot.
//
//   report Shipped + ancestor        -> shipped
//   report Partial/Failed + ancestor -> that word, NEVER promoted
//   no report + ancestor             -> shipped
//   no published commit              -> failed
//   ancestry unknown                 -> failed until publication is proved
//
// THE ONE FOLLOW-UP: a bounded periodic ancestry recheck that can only ever
// ADD "published".
//
// Real temporary repository pushed to a real bare origin, real temporary Orbit
// database, real ancestry resolution through the production resolver. The only
// thing injected is the git runner, so every `git` invocation can be counted.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

import { git as sanitizedGit } from './helpers/git.mjs';

const testDir = join(tmpdir(), `orbit-7240-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
const noHooks = join(testDir, 'no-hooks');
mkdirSync(noHooks, { recursive: true });
function git(cwd, args) {
  return sanitizedGit(cwd, ['-c', `core.hooksPath=${noHooks}`, ...args], { MEMTRACE_PRECOMMIT: 'off' });
}

// ── A real repository with a real bare origin ───────────────────────────────
const origin = join(testDir, 'origin.git');
const seed = join(testDir, 'seed');
const checkout = join(testDir, 'checkout');
mkdirSync(seed, { recursive: true });
git(testDir, ['init', '--bare', '-b', 'master', origin]);
git(seed, ['init', '-b', 'master']);
git(seed, ['config', 'user.name', 'Orbit Test']);
git(seed, ['config', 'user.email', 'orbit@example.test']);
git(seed, ['config', 'core.hooksPath', noHooks]);
writeFileSync(join(seed, 'base.txt'), 'base');
git(seed, ['add', '.']);
git(seed, ['commit', '-m', '[Fixture] base']);
git(seed, ['remote', 'add', 'origin', origin]);
git(seed, ['push', '-u', 'origin', 'master']);
writeFileSync(join(seed, 'delivered.txt'), 'delivered');
git(seed, ['add', '.']);
git(seed, ['commit', '-m', '[Fixture] delivered']);
git(seed, ['push', 'origin', 'master']);
git(testDir, ['clone', '-b', 'master', origin, checkout]);
git(checkout, ['config', 'user.name', 'Orbit Test']);
git(checkout, ['config', 'user.email', 'orbit@example.test']);
git(checkout, ['config', 'core.hooksPath', noHooks]);
git(checkout, ['fetch', 'origin', '--prune']);
const publishedCommit = git(checkout, ['rev-parse', 'HEAD']);

// A commit that exists locally but was never pushed: the "not yet an ancestor
// of the remote canonical ref" case.
writeFileSync(join(checkout, 'local-only.txt'), 'local only');
git(checkout, ['add', '.']);
git(checkout, ['commit', '-m', '[Fixture] local only']);
const localOnlyCommit = git(checkout, ['rev-parse', 'HEAD']);
git(checkout, ['reset', '--hard', publishedCommit]);

writeFileSync(join(testDir, 'config.json'), JSON.stringify({
  projectsRoot: testDir,
  projects: {
    fixture: {
      path: checkout,
      gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
    },
  },
}));
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
const { parseCompletionReport } = await import('../src/completion-log.js');
const { recoverStructuredReport } = await import('../src/completion-report-ingestion.js');
const { resolveAuthoritativePublications } = await import('../src/authoritative-publication-resolver.js');
const {
  agentReportedSettlementVerdict,
  authoritativeRemoteProofForCommit,
  publicationAlreadySettled,
  remoteConfirmedReason,
} = await import('../src/push-reconciliation.js');

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best-effort */ }
});

// ── FACT 1: the transcript ──────────────────────────────────────────────────

function transcript(status, commit, { garble = false } = {}) {
  const body = [
    '<completion_report>',
    `STATUS: ${garble ? '[1CPartial' : status}`,
    `COMMIT: ${commit}`,
    'VERIFICATION: ran the suite',
    '</completion_report>',
  ].join('\n');
  return `some run output\n${body}\n`;
}

/** FACT 1, parsed exactly once from the transcript. */
async function readAgentWord(text) {
  const recovered = await recoverStructuredReport({ logTailText: text });
  const parsed = recovered || parseCompletionReport(text);
  const status = String(parsed?.status || '').trim().toLowerCase();
  if (['shipped', 'completed', 'complete', 'success'].includes(status) && status !== 'shipped') {
    // Unknown status words are rejected as NO REPORT, never mapped to shipped.
    return { reported: null, commit: null, rejected: status };
  }
  if (!['shipped', 'partial', 'failed'].includes(status)) {
    return { reported: null, commit: null, rejected: status || null };
  }
  return {
    reported: status,
    commit: String(parsed?.commit || '').trim() || null,
    verification: String(parsed?.verification || '').trim() || null,
    rejected: null,
  };
}

// ── FACT 2: the ancestry observation ────────────────────────────────────────

const gitCalls = [];
function countingRunGit(_cwd, args, options = {}) {
  gitCalls.push(String(args?.[0] || 'unknown'));
  const result = spawnSync('git', ['-c', `core.hooksPath=${noHooks}`, ...args], {
    cwd: checkout,
    encoding: 'utf8',
    windowsHide: true,
    input: options.input,
    timeout: options.timeout || options.timeoutMs || 30_000,
  });
  return Promise.resolve({
    ok: result.status === 0,
    status: Number.isInteger(result.status) ? result.status : -1,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || result.error?.message || ''),
  });
}

/**
 * FACT 2 for one repository: ONE fetch of the remote canonical ref, then one
 * ancestry answer per candidate commit. Mirrors what
 * `_confirmRemoteContainmentForCommits` does in src/server.js — the single
 * place either the settlement path or the follow-up asks Git.
 */
async function observeAncestry(commits, { runGit = countingRunGit } = {}) {
  const batch = await resolveAuthoritativePublications({
    projectRoot: checkout,
    candidateCommits: commits,
    canonicalRef: 'refs/heads/master',
    policy: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
    publicationRequired: true,
    timeoutMs: 30_000,
    runGit,
  });
  const confirmations = new Map();
  for (const result of batch.results || []) {
    const commit = String(result?.candidateCommit || '').toLowerCase();
    if (!commit) continue;
    confirmations.set(commit, {
      confirmed: result.confirmed === true,
      commit,
      remoteRef: 'refs/remotes/origin/master',
      remote: 'origin',
      upstream: 'refs/remotes/origin/master',
      checkedAt: new Date().toISOString(),
      publishState: {
        state: result.confirmed === true ? 'SHIPPED' : 'REMOTE_STATUS_UNKNOWN',
        commit,
        upstream: {
          ref: 'refs/remotes/origin/master', remote: 'origin', branch: 'master',
          containsCommit: result.confirmed === true, fetchOk: true,
        },
      },
      publicationVerdict: result,
    });
  }
  return confirmations;
}

// ── Rows ────────────────────────────────────────────────────────────────────

let nextRowId = 724_000;
function insertRow({ reportStatus = null, commit = null } = {}) {
  const id = ++nextRowId;
  const number = String(id);
  db.prepare(`
    INSERT INTO prompts (id, project, content, status, prompt_number, authoritative_prompt_number,
                         started_at, created_at, reported_commit_hash, commit_verified_hash,
                         report_status, launch_attempt_id, expected_outcome, metadata, verdict_write_seq)
    VALUES (?, 'fixture', ?, 'running', ?, ?, ?, ?, ?, ?, ?, 'attempt-1', 'commit', '{}', 0)
  `).run(
    id, `[Orbit] Prompt #${number} — 7240 fixture`, number, number,
    '2026-09-06T10:00:00.000Z', '2026-09-06T10:00:00.000Z',
    commit ? commit.slice(0, 9) : null, commit, reportStatus,
  );
  return db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
}

const rowNow = id => db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
const historyFor = id => db.prepare(
  'SELECT event_type, old_verdict, new_verdict, correction_reason, message FROM prompt_verdict_history WHERE queue_row_id = ? ORDER BY id',
).all(id);
const terminalState = row => { try { return JSON.parse(row.terminal_reason).state; } catch { return null; } };
const publishStateOf = row => {
  try { return JSON.parse(row.terminal_reason).evidence.canonicalVerdict.publishState; } catch { return null; }
};

/**
 * THE ONE PATH, in order: read transcript -> resolve commit -> one ancestry
 * check -> applyCanonicalVerdict once. Returns what the settlement wrote.
 */
async function settleOnce(row, transcriptText, { confirmations = null } = {}) {
  const word = await readAgentWord(transcriptText);
  if (word.reported) {
    db.prepare('UPDATE prompts SET report_status = ?, report_seen_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(word.reported === 'shipped' ? 'Shipped' : word.reported === 'partial' ? 'Partial' : 'Failed', row.id);
  }
  const commit = word.commit
    ? String(git(checkout, ['rev-parse', `${word.commit}^{commit}`]) || '').trim().toLowerCase()
    : String(row.commit_verified_hash || '').trim().toLowerCase() || null;

  if (!commit) {
    return queue.beginCompletionFinalization(row.id, {
      processEnded: true,
      attributedCommit: null,
      observedVerdict: 'evidence_incomplete',
      source: 'classifier',
      completionEvidence: { writer: 'settlement-one-path', noReport: true, rejectedStatus: word.rejected },
      terminalReason: {
        state: 'EVIDENCE_INCOMPLETE',
        headline: word.reported
          ? 'The reported commit could not be resolved in this repository'
          : 'No complete completion report was found in the transcript',
        evidence: { source: 'settlement-one-path', rejectedStatus: word.rejected },
      },
    });
  }

  const observed = confirmations || await observeAncestry([commit]);
  const confirmation = observed.get(commit) || null;
  const ancestor = confirmation?.confirmed === true
    && authoritativeRemoteProofForCommit(confirmation, commit);

  // The agent's word decides the grade; the ancestry decides published vs not.
  // Both are SUBMITTED — applyCanonicalVerdict alone decides what is written,
  // which is what turns a Shipped report over an unpublished commit into
  // integrated_not_published without any caller choosing that word.
  const state = ancestor ? (word.reported || 'shipped').toUpperCase() : 'FAILED';

  const terminalReason = ancestor && word.reported === 'shipped'
    ? remoteConfirmedReason({ commit, remoteRef: 'refs/remotes/origin/master', source: 'settlement' })
    : {
      state,
      headline: ancestor
        ? `Publication of ${commit.slice(0, 8)} confirmed; the agent-reported verdict stands`
        : `Committed work is not yet published; the agent reported ${word.reported || 'nothing'}`,
      evidence: { commit, shortHash: commit.slice(0, 8), source: 'settlement-one-path' },
    };
  terminalReason.evidence = {
    ...(terminalReason.evidence || {}),
    publish: confirmation?.publishState || null,
    canonicalVerdict: {
      terminalState: state,
      publishState: ancestor ? 'PUSHED' : 'PUSH_UNKNOWN',
      commitEvidence: { attributed: true, reachable: true, hash: commit },
    },
  };

  return queue.beginCompletionFinalization(row.id, {
    processEnded: true,
    attributedCommit: commit,
    observedVerdict: word.reported || 'shipped',
    source: 'git_commit',
    // The run's own integration fact. Publication is the separate question the
    // one ancestry check above answers.
    runTruth: {
      queueRowId: row.id,
      project: 'fixture',
      // `integrated` here is containment by the AUTHORITATIVE canonical ref —
      // the one ancestry answer. Local canonical containment is the separate
      // `ancestryResult.local` fact below, and it is what makes a not-yet-
      // published run `integrated_not_published` instead of `partial`.
      integrated: ancestor ? 'yes' : 'no',
      provenance: {
        source: 'settlement-one-path',
        commit,
        // Integration is a LOCAL canonical fact; publication is the separate
        // question the one ancestry check answers.
        publication: {
          evidence: {
            ancestryResult: {
              local: { outcome: 'ancestor' },
              authoritative: { outcome: ancestor ? 'ancestor' : 'not-ancestor' },
            },
          },
        },
      },
    },
    completionEvidence: {
      writer: 'settlement-one-path',
      commit,
      agentReportedSettlementVerdict: word.reported || undefined,
      publicationConfirmed: ancestor,
      // FACT 1's third field: the agent said how it verified.
      verification: word.verification ? 'passed' : 'unverified',
      canonicalCompletion: {
        verdict: ancestor && word.reported === 'shipped' ? 'shipped' : 'integrated_not_published',
        commit,
        lifecycle: { integrated: true, pushed: ancestor },
        publishState: ancestor ? 'PUSHED' : 'PUSH_UNKNOWN',
        commitEvidence: { attributed: true, reachable: true, hash: commit },
      },
      publish: confirmation?.publishState || null,
    },
    terminalReason,
  });
}

/**
 * THE ONE FOLLOW-UP, exactly as `reconcileCommittedLocalUnpushedRows` runs it:
 * one shared observation per repository, one answer per row, bounded attempts,
 * and the AGENT'S WORD as the submitted verdict.
 */
const RECHECK_CAP = 5;
const attempts = new Map();
async function runFollowUp(rows, { runGit = countingRunGit } = {}) {
  const plans = [];
  let exhausted = 0;
  for (const row of rows) {
    const live = rowNow(row.id);
    const verdict = String(live.verdict || '').toLowerCase();
    const reason = JSON.parse(live.terminal_reason || '{}');
    if (!['integrated_not_published', 'evidence_incomplete'].includes(verdict)
        && !(verdict === 'failed' && reason.headline === 'The run ended without a published commit')) continue;
    if (publicationAlreadySettled(live, live.terminal_reason)) continue;
    const commit = String(live.commit_verified_hash || '').trim().toLowerCase();
    if (!commit) continue;
    const seen = Number(attempts.get(live.id) || 0);
    if (seen >= RECHECK_CAP) { exhausted += 1; continue; }
    attempts.set(live.id, seen + 1);
    plans.push({ live, commit });
  }
  if (!plans.length) return { checked: 0, upgraded: 0, exhausted };

  // ONE observation for the whole repository.
  const observed = await observeAncestry([...new Set(plans.map(plan => plan.commit))], { runGit });
  let upgraded = 0;
  for (const { live, commit } of plans) {
    const confirmation = observed.get(commit) || null;
    if (!(confirmation?.confirmed === true && authoritativeRemoteProofForCommit(confirmation, commit))) continue;
    const agentWord = agentReportedSettlementVerdict(live);
    const observedVerdict = agentWord || 'shipped';
    const settled = queue.beginCompletionFinalization(live.id, {
      processEnded: true,
      attributedCommit: commit,
      observedVerdict,
      source: 'git_commit',
      correctionReason: 'remote_reverification',
      completionEvidence: {
        writer: 'publication-recheck',
        commit,
        remoteReverification: true,
        publicationConfirmed: true,
        publish: confirmation.publishState,
        ...(agentWord ? { agentReportedSettlementVerdict: agentWord } : {}),
      },
      terminalReason: {
        ...(agentWord
          ? {
            state: agentWord.toUpperCase(),
            headline: `Publication of ${commit.slice(0, 8)} confirmed; the agent-reported verdict stands`,
          }
          : remoteConfirmedReason({ commit, remoteRef: 'refs/remotes/origin/master', source: 'recheck' })),
        evidence: {
          commit,
          shortHash: commit.slice(0, 8),
          source: 'publication-recheck',
          remoteConfirmed: true,
          remoteRef: 'refs/remotes/origin/master',
          publish: confirmation.publishState,
          canonicalVerdict: {
            terminalState: agentWord ? agentWord.toUpperCase() : 'SHIPPED',
            publishState: 'PUSHED',
            commitEvidence: { attributed: true, reachable: true, hash: commit },
          },
        },
      },
    });
    if (settled?.changed) upgraded += 1;
  }
  return { checked: plans.length, upgraded, exhausted };
}

// ────────────────────────────────────────────────────────────────────────────

test('Shipped report + a pushed commit settles shipped, once, on one ancestry answer', async () => {
  const row = insertRow({ commit: publishedCommit });
  gitCalls.length = 0;
  // The shared per-repository observation (FACT 2) — one fetch + one ancestry
  // answer, bought once for the settlement window, exactly as
  // `_confirmRemoteContainmentForCommits` buys it for every row of a project.
  const confirmations = await observeAncestry([publishedCommit]);
  const startedAt = Date.now();
  const settled = await settleOnce(row, transcript('Shipped', publishedCommit), { confirmations });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(settled.changed, true);
  assert.ok(elapsedMs < 10_000, `settlement finished in ${elapsedMs}ms`);

  const after = rowNow(row.id);
  assert.equal(after.verdict, 'shipped');
  assert.equal(after.status, 'completed');
  assert.equal(terminalState(after), 'SHIPPED');
  assert.equal(publishStateOf(after), 'PUSHED');

  // Exactly one history row.
  assert.equal(historyFor(row.id).length, 1, 'exactly one prompt_verdict_history row');

  // ONE ancestry answer for this row, and at most one fetch for the
  // repository. (The production resolver's ancestry probe is
  // `rev-list --no-walk <candidate> --not <canonical>`; it asks it against the
  // local canonical ref and the authoritative remote oid, which is the one
  // question asked of the one repository, not one question per row.)
  assert.ok(gitCalls.filter(label => label === 'fetch').length <= 1, `at most one fetch per repository, saw ${gitCalls.join(',')}`);
  assert.ok(
    gitCalls.filter(label => label === 'rev-list').length <= 2,
    `one ancestry answer per row, saw ${gitCalls.filter(label => label === 'rev-list').length}`,
  );
  assert.ok(gitCalls.length < 20, `settlement git cost per row must stay under 20, saw ${gitCalls.length}: ${gitCalls.join(',')}`);
});

test('a Partial report with a pushed commit settles partial-and-published, never shipped', async () => {
  const row = insertRow({ commit: publishedCommit, reportStatus: 'Partial' });
  const settled = await settleOnce(row, transcript('Partial', publishedCommit));
  assert.equal(settled.changed, true);

  const after = rowNow(row.id);
  assert.equal(after.verdict, 'partial', 'a landed commit is delivery, not acceptance');
  assert.equal(after.status, 'partial');
  assert.equal(terminalState(after), 'PARTIAL');
  assert.equal(publishStateOf(after), 'PUSHED', 'published is recorded as a SUB-STATE, not as the verdict');
  assert.equal(after.report_status, 'Partial', "the agent's own word survives byte-for-byte");
  assert.ok(!historyFor(row.id).some(event => event.new_verdict === 'shipped'));

  // And the follow-up can never promote it either.
  await runFollowUp([after]);
  assert.equal(rowNow(row.id).verdict, 'partial');
});

test('a Shipped report without a published commit settles failed, and the follow-up corrects it once it lands', async () => {
  const row = insertRow({ commit: localOnlyCommit });
  const observed = await observeAncestry([localOnlyCommit]);
  assert.equal(
    observed.get(localOnlyCommit).confirmed,
    false,
    `the unpushed commit must not read as published: ${JSON.stringify(observed.get(localOnlyCommit).publicationVerdict)}`,
  );
  const settled = await settleOnce(row, transcript('Shipped', localOnlyCommit), { confirmations: observed });
  assert.equal(settled.changed, true);

  let after = rowNow(row.id);
  assert.equal(after.verdict, 'failed', 'publication is required for a positive verdict');
  assert.notEqual(after.verdict, 'shipped');

  // The follow-up runs while the commit is STILL unpushed: it must not
  // promote, and it must not demote.
  gitCalls.length = 0;
  const firstPass = await runFollowUp([after]);
  assert.equal(firstPass.upgraded, 0);
  assert.equal(rowNow(row.id).verdict, 'failed');
  assert.ok(gitCalls.filter(label => label === 'fetch').length <= 1, 'one fetch per repository per pass');
  assert.ok(gitCalls.length < 20, `follow-up git cost per row must stay under 20, saw ${gitCalls.length}: ${gitCalls.join(',')}`);

  // The work lands.
  git(checkout, ['push', 'origin', `${localOnlyCommit}:refs/heads/master`]);
  git(checkout, ['fetch', 'origin', '--prune']);

  const secondPass = await runFollowUp([rowNow(row.id)]);
  assert.equal(secondPass.upgraded, 1);
  after = rowNow(row.id);
  assert.equal(after.verdict, 'shipped');
  assert.equal(publishStateOf(after), 'PUSHED');
  assert.equal(publicationAlreadySettled(after, after.terminal_reason), true, 'and it leaves the candidate set');

  // Reset the fixture branch for the remaining cases.
  git(checkout, ['fetch', 'origin', '--prune']);
});

test('the follow-up stops after a bounded number of unconfirmed attempts', async () => {
  // A commit that exists locally and will never be pushed.
  writeFileSync(join(checkout, 'never-pushed.txt'), 'never');
  git(checkout, ['add', '.']);
  git(checkout, ['commit', '-m', '[Fixture] never pushed']);
  const neverPushed = git(checkout, ['rev-parse', 'HEAD']);
  git(checkout, ['reset', '--hard', 'origin/master']);

  const row = insertRow({ commit: neverPushed });
  await settleOnce(row, transcript('Shipped', neverPushed));
  assert.equal(rowNow(row.id).verdict, 'failed');

  let lastPass = null;
  for (let pass = 0; pass < RECHECK_CAP + 2; pass += 1) {
    // eslint-disable-next-line no-await-in-loop -- the passes are sequential by construction
    lastPass = await runFollowUp([rowNow(row.id)]);
  }
  assert.equal(lastPass.checked, 0, 'the row is no longer rechecked');
  assert.equal(lastPass.exhausted, 1, 'it is honestly labelled as exhausted and left alone');
  assert.equal(rowNow(row.id).verdict, 'failed');
});

test('no complete report and an unknown status word ship when the run commit is published', async () => {
  const noReport = insertRow({ commit: publishedCommit });
  await settleOnce(noReport, 'the agent said nothing structured at all\n');
  assert.equal(rowNow(noReport.id).verdict, 'shipped');

  // "complete" is not a status word Orbit recognises. It is treated as no
  // report, so publication determines the grade.
  const unknownWord = insertRow({ commit: publishedCommit });
  await settleOnce(unknownWord, transcript('complete', publishedCommit));
  const after = rowNow(unknownWord.id);
  assert.equal(after.verdict, 'shipped');
});

test('a damaged STATUS token is repaired from the transcript, not read as a different verdict', async () => {
  const word = await readAgentWord(transcript('Partial', publishedCommit, { garble: true }));
  assert.equal(word.reported, 'partial', "'\\u001b[1CPartial' is the agent's Partial, escape sequences stripped");
});

test('an ancestry timeout leaves the row failed until the follow-up proves publication', async () => {
  const row = insertRow({ commit: publishedCommit });
  const timingOutRunGit = (_cwd, args, options = {}) => {
    if (String(args?.[0]) === 'rev-list') {
      return Promise.resolve({ ok: false, status: -1, stdout: '', stderr: 'timeout', timedOut: true });
    }
    return countingRunGit(_cwd, args, options);
  };
  const unknown = await observeAncestry([publishedCommit], { runGit: timingOutRunGit });
  const confirmation = unknown.get(publishedCommit);
  assert.notEqual(confirmation.confirmed, true, 'an unanswered question is not a confirmation');
  assert.notEqual(confirmation.publishState.state, 'NOT_PUBLISHED', 'and it is never recorded as a negative');

  await settleOnce(row, transcript('Shipped', publishedCommit), { confirmations: unknown });
  const after = rowNow(row.id);
  assert.equal(after.verdict, 'failed');

  // The follow-up asks again with a working runner and settles it.
  const promoted = await runFollowUp([after]);
  assert.equal(promoted.upgraded, 1);
  assert.equal(rowNow(row.id).verdict, 'shipped');
});

test('the slot is released because the exit was observed: no death-proof sweep participates', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  // #7236's exitedPid record IS the proof, so the liveness probe short-circuits
  // to dead before any ownership plan or OS probe runs.
  assert.match(
    server,
    /if \(Number\(entry\?\.exitedPid\) > 0 \|\| entry\?\.exitCode != null\) \{\s*\n\s*return \{ verdict: 'dead', reason: 'recorded-exit'/,
    'a recorded exit is dead, full stop',
  );
  // And the sweep no longer preserves running ownership for an unproven death.
  assert.doesNotMatch(server, /exact process death is unproven[^\n]*preserving running ownership`\);\s*\n\s*\}\s*\n\s*continue;/);
  assert.doesNotMatch(server, /\[sweep\] q\$\{row\.id\}: exact process death is unproven/);
});

test('the deleted layers are gone from the tree, not merely bypassed', () => {
  const read = relativePath => readFileSync(new URL(relativePath, import.meta.url), 'utf8');
  const server = read('../src/server.js');
  const queueSource = read('../src/queue.js');
  const publicationQueue = read('../src/repository-publication-queue.js');
  const finalizationPublish = read('../src/finalization-publish.js');
  const integration = read('../src/worktree-run-integration.js');
  const containment = read('../src/canonical-containment-reconciler.js');
  const quarantine = read('../src/blocked-finalization-write.js');
  const pushReconciliation = read('../src/push-reconciliation.js');

  // 1. the per-row exit-settlement worker job and the reverification sweep
  assert.doesNotMatch(server, /_prepareExitSettlementGitEvidence\(/);
  assert.doesNotMatch(server, /label: 'exit-settlement-verdict'/);
  assert.doesNotMatch(server, /async function setRemoteReverifiedShippedVerdict/);
  assert.doesNotMatch(server, /publication-batch:/);
  // 2. the durable publication drain and its queue files
  assert.doesNotMatch(publicationQueue, /scheduleDurablePublicationDrain|enqueueDurablePublication|drainDurablePublicationQueue/);
  assert.doesNotMatch(publicationQueue, /queueItemPath/);
  assert.doesNotMatch(finalizationPublish, /deferPublication|deferred drain failed/);
  assert.doesNotMatch(server, /deferPublication|_resumeDurablePublicationsForProject/);
  // 3. the integration "complete" reachability gate
  // (the schema CHECK/trigger of the same name is a durable invariant and stays)
  assert.doesNotMatch(integration, /complete integration transaction requires integrated_commit_hash reachable from canonical_ref/);
  assert.doesNotMatch(integration, /INTEGRATION_REACHABILITY_UNKNOWN|INTEGRATION_RECORD_PENDING/);
  assert.doesNotMatch(integration, /if \(state === 'complete'\) \{/);
  // 4. the containment reconciler's prompt-row writer
  assert.doesNotMatch(containment, /function applyContainedLabel/);
  assert.doesNotMatch(containment, /UPDATE prompts/);
  // 6. the quarantine writer's verdict defaults
  assert.doesNotMatch(quarantine, /verdict = CASE|report_status = report_status|verdict_source = CASE/);
  // deleted decision layer
  assert.doesNotMatch(pushReconciliation, /export function applyRemoteVerification/);
  assert.doesNotMatch(queueSource, /export function prepareCompletionFinalizationGitEvidenceRequest/);
  // 8. the precedence ladder's bespoke escape hatches
  assert.doesNotMatch(queueSource, /remoteReverificationPromotion|remoteReverificationReportedSettlement|evidenceIncompleteTriageResolution/);
  assert.match(queueSource, /manual outranks everything/);
});
