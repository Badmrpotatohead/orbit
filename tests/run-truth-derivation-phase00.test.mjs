import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import Database from 'better-sqlite3';

import { deriveRunTruth } from '../src/run-truth.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratchRoot = resolve(projectRoot, '.orbit/tmp');
const observedAt = '2026-08-21T12:00:00.000Z';

async function rawGit(cwd, args, { input } = {}) {
  return new Promise(resolveResult => {
    const child = execFileCallback('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => resolveResult({
      status: error ? (Number.isInteger(error.code) ? error.code : 1) : 0,
      stdout: String(stdout || ''),
      stderr: String(stderr || error?.message || ''),
    }));
    if (input !== undefined) child.stdin.end(input);
  });
}

async function gitText(cwd, args) {
  const result = await rawGit(cwd, args);
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

async function fixture(t) {
  await mkdir(scratchRoot, { recursive: true });
  const root = await mkdtemp(join(scratchRoot, 'run-truth-phase00-'));
  const repo = join(root, 'repo');
  await mkdir(repo);
  await gitText(repo, ['init', '-b', 'master']);
  await gitText(repo, ['config', 'user.email', 'orbit-tests@example.invalid']);
  await gitText(repo, ['config', 'user.name', 'Orbit Tests']);
  await writeFile(join(repo, 'initial.txt'), 'initial\n');
  await gitText(repo, ['add', 'initial.txt']);
  await gitText(repo, ['commit', '-m', 'initial']);
  const initialCommit = await gitText(repo, ['rev-parse', 'HEAD']);
  await writeFile(join(repo, 'base.txt'), 'base\n');
  await gitText(repo, ['add', 'base.txt']);
  await gitText(repo, ['commit', '-m', 'base']);
  const baseCommit = await gitText(repo, ['rev-parse', 'HEAD']);

  const db = new Database(join(root, 'queue.db'));
  db.exec(`
    CREATE TABLE run_integration_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER NOT NULL,
      project TEXT NOT NULL,
      canonical_ref TEXT NOT NULL,
      run_commit_hash TEXT,
      integrated_commit_hash TEXT,
      state TEXT
    );
  `);
  const insert = db.prepare(`INSERT INTO run_integration_transactions
    (queue_row_id, project, canonical_ref, run_commit_hash, integrated_commit_hash, state)
    VALUES (?, ?, ?, ?, ?, ?)`);
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  return { db, insert, repo, initialCommit, baseCommit };
}

function options(repo, overrides = {}) {
  return {
    projects: { fixture: { path: repo, canonicalBranch: 'master' } },
    runGit: rawGit,
    now: () => observedAt,
    ...overrides,
  };
}

function assertCompleteProvenance(result) {
  assert.ok(['yes', 'no', 'unknown'].includes(result.integrated));
  assert.ok(Object.hasOwn(result.provenance, 'commit'));
  assert.ok(Object.hasOwn(result.provenance, 'ref'));
  assert.ok(Object.hasOwn(result.provenance, 'check'));
  assert.equal(result.provenance.observedAt, observedAt);
}

test('deriveRunTruth proves ancestry yes without trusting a stored failed state', async t => {
  const f = await fixture(t);
  f.insert.run(1, 'fixture', 'refs/heads/master', f.baseCommit, null, 'failed');
  const [truth] = await deriveRunTruth(
    f.db,
    [{ id: 1, project: 'fixture', initial_head: f.initialCommit }],
    options(f.repo),
  );
  assert.equal(truth.integrated, 'yes');
  assert.equal(truth.provenance.check, 'baseline-novelty-and-authoritative-canonical-ancestry');
  assert.equal(truth.provenance.commit, f.baseCommit);
  assert.equal(truth.provenance.ref, 'refs/heads/master');
  assertCompleteProvenance(truth);
});

test('deriveRunTruth uses remote canonical truth when local canonical is stale and dirty', async t => {
  const f = await fixture(t);
  const origin = join(dirname(f.repo), 'origin.git');
  await mkdir(origin);
  await gitText(origin, ['init', '--bare', '--initial-branch=master']);
  await gitText(f.repo, ['remote', 'add', 'origin', origin]);
  await gitText(f.repo, ['push', '-u', 'origin', 'master']);
  await writeFile(join(f.repo, 'remote-only.txt'), 'published\n');
  await gitText(f.repo, ['add', '--', 'remote-only.txt']);
  await gitText(f.repo, ['commit', '-m', '[Orbit] Prompt #6763 — remote truth']);
  const published = await gitText(f.repo, ['rev-parse', 'HEAD']);
  await gitText(f.repo, ['push', 'origin', `${published}:refs/heads/master`]);
  await gitText(f.repo, ['reset', '--hard', f.baseCommit]);
  await writeFile(join(f.repo, 'initial.txt'), 'dirty user edit\n');
  const dirtyBefore = await gitText(f.repo, ['status', '--porcelain=v1']);
  f.insert.run(6763, 'fixture', 'refs/heads/master', published, published, 'complete');

  const [truth] = await deriveRunTruth(
    f.db,
    [{ id: 6763, project: 'fixture', initial_head: f.baseCommit }],
    options(f.repo, {
      projects: {
        fixture: {
          path: f.repo,
          canonicalBranch: 'master',
          gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
        },
      },
    }),
  );

  assert.equal(truth.integrated, 'yes');
  assert.equal(truth.provenance.ref, 'refs/remotes/origin/master');
  assert.equal(truth.provenance.publication.verdict, 'shipped');
  assert.equal(truth.provenance.publication.evidence.localCanonicalOid, f.baseCommit.toLowerCase());
  assert.equal(truth.provenance.publication.evidence.remoteCanonicalOid, published.toLowerCase());
  assert.equal(truth.provenance.publication.evidence.dirtyState.dirty, true);
  assert.equal(await gitText(f.repo, ['status', '--porcelain=v1']), dirtyBefore);
  assert.equal(await gitText(f.repo, ['rev-parse', 'refs/heads/master']), f.baseCommit);
});

test('deriveRunTruth proves patch-equivalence yes through the canonical #6312 implementation', async t => {
  const f = await fixture(t);
  await gitText(f.repo, ['switch', '-c', 'run/q2']);
  await writeFile(join(f.repo, 'patch.txt'), 'run patch\n');
  await gitText(f.repo, ['add', 'patch.txt']);
  await gitText(f.repo, ['commit', '-m', 'run patch']);
  const runCommit = await gitText(f.repo, ['rev-parse', 'HEAD']);
  await gitText(f.repo, ['switch', 'master']);
  await writeFile(join(f.repo, 'canonical-only.txt'), 'different parent\n');
  await gitText(f.repo, ['add', 'canonical-only.txt']);
  await gitText(f.repo, ['commit', '-m', 'advance canonical']);
  await gitText(f.repo, ['cherry-pick', runCommit]);
  const equivalentCommit = await gitText(f.repo, ['rev-parse', 'HEAD']);
  assert.notEqual(equivalentCommit, runCommit);

  f.insert.run(2, 'fixture', 'refs/heads/master', runCommit, null, 'applying');
  const calls = [];
  const runGit = async (cwd, args, gitOptions) => {
    calls.push({ cwd, args: [...args] });
    return rawGit(cwd, args, gitOptions);
  };
  const [truth] = await deriveRunTruth(
    f.db,
    [{ id: 2, project: 'fixture', initial_head: f.baseCommit }],
    options(f.repo, { runGit }),
  );
  assert.equal(truth.integrated, 'yes');
  assert.equal(truth.provenance.check, 'baseline-novelty-and-canonical-patch-equivalence');
  assert.equal(truth.provenance.commit, runCommit);
  assert.equal(truth.provenance.equivalentCommit, equivalentCommit);
  // Prompt #7570 bound: 13, measured 2026-09-16 replaying this fixture (see
  // .orbit/tmp/q7570-count-calls.mjs). New probe = 8 processes, old probe = 7:
  //   rev-parse(origin/master) | show -p | patch-id | log --name-only(run commit)   <- the +1
  //   log -n 500(tip) | log <window> --not <oldest>^@ -- :(literal)<paths>
  //   show -p(candidate) | patch-id
  // The extra call is runCommitPaths: the probe must know which paths the pending
  // rows' run commits touched so the window query can be path-filtered. Deriving
  // those paths by parsing `diff --git` headers out of the patch stream already
  // read at call 2 costs 0 processes, but a parsing miss (quoted paths, renames)
  // yields an empty path set, which hits the `pathFilter.length === 0`
  // short-circuit: an empty Map, i.e. a proven negative "no twin". That is
  // precisely the inference prompt #7570 forbids, so the authoritative
  // `git log --name-only` stays.
  assert.ok(calls.length <= 13, `novelty, authority, and patch equivalence stayed bounded (${calls.length} calls)`);
  assert.ok(calls.some(call => call.args[0] === 'status'), 'the authority resolver records dirty state');
  assertCompleteProvenance(truth);
});

test('deriveRunTruth returns provably absent no even when stored state claims complete', async t => {
  const f = await fixture(t);
  await gitText(f.repo, ['switch', '-c', 'run/q3']);
  await writeFile(join(f.repo, 'absent.txt'), 'not integrated\n');
  await gitText(f.repo, ['add', 'absent.txt']);
  await gitText(f.repo, ['commit', '-m', 'absent run']);
  const runCommit = await gitText(f.repo, ['rev-parse', 'HEAD']);
  await gitText(f.repo, ['switch', 'master']);
  f.insert.run(3, 'fixture', 'refs/heads/master', runCommit, f.baseCommit, 'complete');

  const [truth] = await deriveRunTruth(
    f.db,
    [{ id: 3, project: 'fixture', initial_head: f.baseCommit }],
    options(f.repo),
  );
  assert.equal(truth.integrated, 'no');
  assert.equal(truth.provenance.check, 'baseline-novelty-and-canonical-ancestry-and-patch-equivalence');
  assert.equal(truth.provenance.commit, runCommit);
  assertCompleteProvenance(truth);
});

test('deriveRunTruth treats origin branch observations as stale and unknown', async t => {
  const f = await fixture(t);
  f.insert.run(4, 'fixture', 'refs/remotes/origin/master', f.baseCommit, f.baseCommit, 'complete');
  let gitCalls = 0;
  const [truth] = await deriveRunTruth(f.db, [{ id: 4, project: 'fixture' }], {
    projectRoots: { fixture: f.repo },
    runGit: async (...args) => { gitCalls += 1; return rawGit(...args); },
    now: () => observedAt,
  });
  assert.equal(truth.integrated, 'unknown');
  assert.equal(truth.provenance.check, 'canonical-ref-freshness');
  assert.equal(truth.provenance.reason, 'remote-ref-is-last-known-not-current');
  assert.equal(gitCalls, 0);
  assertCompleteProvenance(truth);
});

test('deriveRunTruth treats a missing attributed commit as unknown despite stored complete state', async t => {
  const f = await fixture(t);
  const missing = 'f'.repeat(40);
  f.insert.run(5, 'fixture', 'refs/heads/master', missing, f.baseCommit, 'complete');
  const [truth] = await deriveRunTruth(f.db, [{ id: 5, project: 'fixture' }], options(f.repo));
  assert.equal(truth.integrated, 'unknown');
  assert.equal(truth.provenance.check, 'commit-existence');
  assert.equal(truth.provenance.reason, 'attributed-commit-missing');
  assert.equal(truth.provenance.commit, missing);
  assertCompleteProvenance(truth);
});

test('deriveRunTruth returns unknown when novelty has no baseline or own prompt tag', async t => {
  const f = await fixture(t);
  f.insert.run(6, 'fixture', 'refs/heads/master', f.baseCommit, null, 'complete');
  const [truth] = await deriveRunTruth(
    f.db,
    [{ id: 6, project: 'fixture', prompt_number: '6' }],
    options(f.repo),
  );
  assert.equal(truth.integrated, 'unknown');
  assert.equal(truth.provenance.check, 'baseline-novelty');
  assert.equal(truth.provenance.reason, 'run-baseline-unavailable-and-prompt-tag-absent');
  assertCompleteProvenance(truth);
});

test('deriveRunTruth accepts an own prompt tag as the B5 novelty proof without a baseline', async t => {
  const f = await fixture(t);
  await writeFile(join(f.repo, 'tagged.txt'), 'tagged\n');
  await gitText(f.repo, ['add', 'tagged.txt']);
  await gitText(f.repo, ['commit', '-m', '[Orbit] Prompt #7 — tagged novelty']);
  const taggedCommit = await gitText(f.repo, ['rev-parse', 'HEAD']);
  f.insert.run(7, 'fixture', 'refs/heads/master', taggedCommit, null, 'complete');
  const [truth] = await deriveRunTruth(
    f.db,
    [{ id: 7, project: 'fixture', prompt_number: '7' }],
    options(f.repo),
  );
  assert.equal(truth.integrated, 'yes');
  assert.equal(truth.provenance.check, 'prompt-tag-novelty-and-authoritative-canonical-ancestry');
  assert.equal(truth.provenance.reason, 'own-prompt-tag-proves-run-novelty-and-commit-is-on-authoritative-canonical');
  assertCompleteProvenance(truth);
});

test('deriveRunTruth rejects an attributed commit that predates the run baseline', async t => {
  const f = await fixture(t);
  f.insert.run(8, 'fixture', 'refs/heads/master', f.baseCommit, null, 'complete');
  const [truth] = await deriveRunTruth(
    f.db,
    [{ id: 8, project: 'fixture', baseline_commit: f.baseCommit }],
    options(f.repo),
  );
  assert.equal(truth.integrated, 'no');
  assert.equal(truth.provenance.check, 'baseline-novelty');
  assert.equal(truth.provenance.reason, 'attributed-commit-predates-run');
  assert.equal(truth.provenance.baselineCommit, f.baseCommit);
  assertCompleteProvenance(truth);
});

test('deriveRunTruth batch issues Git commands per project, not per row', async t => {
  const f = await fixture(t);
  await writeFile(join(f.repo, 'second.txt'), 'second\n');
  await gitText(f.repo, ['add', 'second.txt']);
  await gitText(f.repo, ['commit', '-m', 'second']);
  const secondCommit = await gitText(f.repo, ['rev-parse', 'HEAD']);
  const rows = Array.from({ length: 24 }, (_, index) => ({
    id: 100 + index, project: 'fixture', initial_head: f.initialCommit,
  }));
  for (const row of rows) {
    f.insert.run(row.id, 'fixture', 'refs/heads/master', row.id % 2 ? f.baseCommit : secondCommit, null, 'planned');
  }
  const calls = [];
  const runGit = async (cwd, args, gitOptions) => {
    calls.push({ cwd, args: [...args], input: gitOptions?.input });
    return rawGit(cwd, args, gitOptions);
  };
  const truths = await deriveRunTruth(f.db, rows, options(f.repo, { runGit }));
  assert.equal(truths.length, rows.length);
  assert.ok(truths.every(truth => truth.integrated === 'yes'));
  assert.ok(calls.length < rows.length, `24 rows share bounded project/commit probes (${calls.length} calls)`);
  assert.equal(calls.filter(call => call.args[0] === 'status').length, 1, 'dirty state is observed once per project batch');
  assert.equal(calls.filter(call => call.cwd === f.repo).length, calls.length);
  assert.match(calls[0].input, new RegExp(f.baseCommit));
  assert.match(calls[0].input, new RegExp(secondCommit));

  await gitText(f.repo, ['switch', '-c', 'run/batch-absent']);
  await writeFile(join(f.repo, 'batch-absent-a.txt'), 'absent a\n');
  await gitText(f.repo, ['add', 'batch-absent-a.txt']);
  await gitText(f.repo, ['commit', '-m', 'batch absent a']);
  const absentA = await gitText(f.repo, ['rev-parse', 'HEAD']);
  await writeFile(join(f.repo, 'batch-absent-b.txt'), 'absent b\n');
  await gitText(f.repo, ['add', 'batch-absent-b.txt']);
  await gitText(f.repo, ['commit', '-m', 'batch absent b']);
  const absentB = await gitText(f.repo, ['rev-parse', 'HEAD']);
  await gitText(f.repo, ['switch', 'master']);
  f.insert.run(1000, 'fixture', 'refs/heads/master', absentA, null, 'planned');
  f.insert.run(1001, 'fixture', 'refs/heads/master', absentB, null, 'planned');
  calls.length = 0;
  const absentTruths = await deriveRunTruth(
    f.db,
    [
      { id: 1000, project: 'fixture', initial_head: f.baseCommit },
      { id: 1001, project: 'fixture', initial_head: f.baseCommit },
    ],
    options(f.repo, { runGit }),
  );
  assert.ok(absentTruths.every(truth => truth.integrated === 'no'));
  assert.ok(calls.length <= 14, `two rows share bounded authority and equivalence probes (${calls.length} calls)`);
  assert.equal(calls.filter(call => call.args[0] === 'status').length, 1);
  assert.ok(calls.some(call => call.args[0] === 'patch-id'));
});
