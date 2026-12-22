import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { git as sanitizedGit } from './helpers/git.mjs';

import {
  buildCanonicalLocalShipEvidence,
  buildStoredRemotePublishEvidence,
  hasStoredShippedAgentReportForCommit,
  buildApolloTriagePrompt,
  buildFrontierTriagePrompt,
  parseApolloTriageResponse,
  runDeterministicEvidenceTriage,
} from '../src/evidence-incomplete-auto-triage.js';

test('#5971 canonical local ship evidence requires exact attributed HEAD containment', () => {
  const commitHash = 'a'.repeat(40);
  const triage = {
    decision: 'resolve_shipped',
    commit: commitHash,
    treeMatches: true,
    headReachable: true,
  };
  assert.deepEqual(buildCanonicalLocalShipEvidence(triage), {
    terminalState: 'SHIPPED',
    commitEvidence: { hash: commitHash, attributed: true, reachable: true },
  });
  assert.equal(buildCanonicalLocalShipEvidence({ ...triage, headReachable: false }), null);
  assert.equal(buildCanonicalLocalShipEvidence({ ...triage, treeMatches: false }), null);
  assert.equal(buildCanonicalLocalShipEvidence({ ...triage, commit: 'not-a-hash' }), null);
});

test('#5965 stored remote confirmation is reused only for the same verified commit', () => {
  const commitHash = 'a'.repeat(40);
  const row = {
    commit_verified_hash: commitHash,
    push_confirmed_at: '2026-01-01T00:00:00.000Z',
    push_remote: 'origin',
    push_ref: 'origin/master',
    push_error: null,
  };
  assert.deepEqual(buildStoredRemotePublishEvidence(row, commitHash), {
    state: 'SHIPPED',
    commit: commitHash,
    upstream: {
      ref: 'origin/master',
      remote: 'origin',
      fetchedAt: '2026-01-01T00:00:00.000Z',
      fetchOk: true,
      containsCommit: true,
    },
  });
  assert.equal(buildStoredRemotePublishEvidence(row, 'b'.repeat(40)), null);
  assert.equal(buildStoredRemotePublishEvidence({ ...row, push_confirmed_at: null }, commitHash), null);
  assert.equal(buildStoredRemotePublishEvidence({ ...row, push_error: 'failed' }, commitHash), null);
  assert.equal(buildStoredRemotePublishEvidence({
    ...row,
    commit_verified_hash: null,
    push_result: JSON.stringify({ attempted: true, exitCode: 0 }),
  }, commitHash), null);
});

test('#5970 stored shipped report authority is exact-commit bound', () => {
  const commitHash = 'c'.repeat(40);
  const row = {
    report_seen_at: '2026-01-01T00:00:00.000Z',
    report_status: 'Shipped',
    reported_commit_hash: commitHash,
    commit_verified_hash: commitHash,
  };
  assert.equal(hasStoredShippedAgentReportForCommit(row, commitHash), true);
  assert.equal(hasStoredShippedAgentReportForCommit({ ...row, report_seen_at: null }, commitHash), false);
  assert.equal(hasStoredShippedAgentReportForCommit({ ...row, report_status: 'Partial' }, commitHash), false);
  assert.equal(hasStoredShippedAgentReportForCommit({ ...row, reported_commit_hash: 'd'.repeat(40) }, commitHash), false);
  assert.equal(hasStoredShippedAgentReportForCommit({ ...row, commit_verified_hash: 'd'.repeat(40) }, commitHash), false);
});

const fixtureRoot = join(process.cwd(), 'tests', 'fixtures', 'evidence-incomplete-5770');

function git(root, args) {
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('ORBIT_PROTECTED_RUN')),
  );
  return sanitizedGit(root, ['-c', 'core.hooksPath=NUL', ...args], {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: 'NUL',
  }, baseEnv);
}

function write(root, path, content) {
  const absolute = join(root, path);
  mkdirSync(join(absolute, '..'), { recursive: true });
  writeFileSync(absolute, content, 'utf8');
}

function commit(root, subject, files) {
  git(root, ['add', '--', ...files]);
  git(root, ['commit', '-m', subject]);
  return git(root, ['rev-parse', 'HEAD']);
}

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-triage-5770-'));
  git(root, ['init']);
  git(root, ['config', 'user.email', 'orbit-tests@example.invalid']);
  git(root, ['config', 'user.name', 'Orbit Tests']);
  write(root, 'README.md', 'fixture\n');
  commit(root, 'fixture baseline', ['README.md']);
  return root;
}

function fixture(name) {
  return JSON.parse(readFileSync(join(fixtureRoot, `${name}.json`), 'utf8'));
}

function rowFor(result) {
  return {
    id: result.queueRowId,
    project: result.project,
    prompt_number: result.promptNumber,
    authoritative_prompt_number: result.promptNumber,
    status: 'evidence_incomplete',
    outcome_paths: '[]',
  };
}

async function classify(root, result) {
  const resultPath = join(root, '.orbit', 'runs', `${result.queueRowId}.result.json`);
  mkdirSync(join(root, '.orbit', 'runs'), { recursive: true });
  writeFileSync(resultPath, JSON.stringify(result, null, 2), 'utf8');
  return runDeterministicEvidenceTriage({ row: rowFor(result), projectRoot: root });
}

test('#5770 tier 1 fixture q10036: same-number unrelated history does not fake a ship', async (t) => {
  const root = makeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = fixture('q10036');
  write(root, 'unrelated.txt', 'not the reported work\n');
  commit(root, '[Orbit] Prompt #5749 — unrelated same-number work', ['unrelated.txt']);

  const decision = await classify(root, result);
  assert.equal(decision.decision, 'mark_failed');
  assert.equal(decision.reason, 'work not found in tree or history');
  assert.deepEqual(decision.reportedFiles, [
    'src/protected-run.js',
    'tests/file-write-commit-isolation-5274.test.mjs',
  ]);
});

test('#5770 tier 1 fixture q10038: dirty reported files escalate without touching git', async (t) => {
  const root = makeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = fixture('q10038');
  write(root, 'src/model-rates.js', 'export const rates = {};\n');
  write(root, 'tests/model-rates.test.mjs', 'export {};\n');
  commit(root, 'fixture files', ['src/model-rates.js', 'tests/model-rates.test.mjs']);
  write(root, 'src/model-rates.js', 'export const rates = { newModel: true };\n');

  const before = git(root, ['rev-parse', 'HEAD']);
  const decision = await classify(root, result);
  const after = git(root, ['rev-parse', 'HEAD']);
  assert.equal(decision.decision, 'escalate_apollo');
  assert.deepEqual(decision.dirtyFiles, ['src/model-rates.js']);
  assert.equal(after, before, 'deterministic triage must never create a commit');
});

test('#5770 tier 1 fixture q10043: a run-recorded tagged implementation commit resolves shipped', async (t) => {
  const root = makeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = fixture('q10043');
  write(root, 'src/server.js', 'export const shipped = true;\n');
  const implementationCommit = commit(root, '[Orbit] Prompt #5761 — Add needs-review resolution actions', ['src/server.js']);
  result.commits[0].hash = implementationCommit;

  const decision = await classify(root, result);
  assert.equal(decision.decision, 'resolve_shipped');
  assert.equal(decision.commit, implementationCommit);
  assert.deepEqual(decision.commitFiles, ['src/server.js']);
});

test('#5770 tier 1 fixture q10044: a later tagged commit matching every reported file resolves shipped', async (t) => {
  const root = makeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = fixture('q10044');
  for (const path of ['src/server.js', 'src/queue.js', 'tests/completion-verdict-reconcile-5509.test.mjs']) {
    write(root, path, `${path}\n`);
  }
  const implementationCommit = commit(
    root,
    '[Orbit] Prompt #5762 — evidence_incomplete recheck',
    ['src/server.js', 'src/queue.js', 'tests/completion-verdict-reconcile-5509.test.mjs'],
  );

  const decision = await classify(root, result);
  assert.equal(decision.decision, 'resolve_shipped');
  assert.equal(decision.commit, implementationCommit);
  assert.equal(decision.treeMatches, true);
  assert.deepEqual(decision.matchedReportedFiles, [
    'src/queue.js',
    'src/server.js',
    'tests/completion-verdict-reconcile-5509.test.mjs',
  ]);
});

test('#5770 Apollo evidence prompt is bounded, tool-free, and parses yes/no/unsure only', () => {
  const prompt = buildApolloTriagePrompt({
    queueRowId: 10038,
    promptNumber: '5751',
    task: 'Add model rates',
    resultSummary: 'Candidate changes remain in the worktree.',
    reportedFiles: ['src/model-rates.js'],
    dirtyFiles: ['src/model-rates.js'],
    diffStat: ' src/model-rates.js | 2 ++',
    commitContext: 'abc fixture baseline',
  });
  assert.match(prompt, /does this uncommitted diff plausibly belong to this prompt's task\?/i);
  assert.match(prompt, /Do not run git or call tools/i);
  assert.ok(prompt.length < 16_000);
  assert.deepEqual(parseApolloTriageResponse('{"answer":"yes","reason":"The paths and task align."}'), {
    answer: 'yes',
    reason: 'The paths and task align.',
  });
  assert.equal(parseApolloTriageResponse('{"answer":"maybe","reason":"x"}').answer, 'unsure');
});

test('#5770 frontier escalation prompt stays low-complexity and carries collected evidence', () => {
  const prompt = buildFrontierTriagePrompt({
    project: 'orbit',
    queueRowId: 10038,
    promptNumber: '5751',
    evidence: { dirtyFiles: ['src/model-rates.js'], apollo: { answer: 'unsure', reason: 'Ambiguous.' } },
  });
  assert.match(prompt, /^\[Orbit\] Prompt #NEXT — Deep review evidence-incomplete row q10038/m);
  assert.match(prompt, /^complexity: low$/m);
  assert.match(prompt, /normal approval gate/i);
  assert.match(prompt, /Never create a salvage commit without an explicit human approval action/i);
});
