// One commit hash that a repository does not contain used to destroy the entire
// projection pass, permanently and silently.
//
// Observed 2026-07-27. An external-head-poll enqueued 046db6152f4b under `blc`, but that
// commit belongs to `lanternwake` — a perfectly valid commit, just in another repository.
// The worker runs ONE `git show A B C …` over the whole batch, so the unresolvable object
// failed the command, the pass threw, and all 29 rows were discarded including ones with
// no relation to it. The retry then re-requested the identical batch and failed the same
// way: 5,463 generations queued against 1,982 applied.
//
// Nothing surfaced it. The error is written to last_pass_json in the database and to no
// log, and maintenance_required stayed 0. The Completions page was wrong for hours
// because of one row in one table — #1039 through #1044 all absent while their rows in
// the database were correct.
//
// These tests pin the git behaviour the fix depends on, using a REAL repository rather
// than a mock, because the whole fix rests on one claim about a git flag.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git as sanitizedGit } from './helpers/git.mjs';

let repo;
let realHash;
// A well-formed hash that no repository contains.
const FOREIGN_HASH = '046db6152f4b884557635358dd28680be479ea93';

const git = (args, cwd = repo) => sanitizedGit(cwd, args);

before(() => {
  repo = mkdtempSync(join(tmpdir(), 'orbit-proj-git-'));
  git(['init', '--quiet', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git(['add', 'a.txt']);
  git(['commit', '--quiet', '-m', 'first']);
  realHash = git(['rev-parse', 'HEAD']);
});

after(() => { try { rmSync(repo, { recursive: true, force: true }); } catch { /* temp dir */ } });

describe('the failure being fixed', () => {
  test('git show fails outright when ONE hash is foreign', () => {
    // This is the exact command shape inspectGit used, and why a single foreign hash
    // took down every row in the batch.
    assert.throws(
      () => git(['show', '--format=%H', '--name-only', '--no-renames', realHash, FOREIGN_HASH]),
      'git show is all-or-nothing — that is the bug',
    );
  });

  test('and it succeeds when every hash resolves', () => {
    assert.doesNotThrow(() => git(['show', '--format=%H', '--name-only', '--no-renames', realHash]));
  });
});

describe('the probe the fix relies on', () => {
  test('rev-list --ignore-missing returns the resolvable subset and does not fail', () => {
    const out = git(['rev-list', '--no-walk', '--ignore-missing', realHash, FOREIGN_HASH]);
    const found = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    assert.deepEqual(found, [realHash], 'the real commit survives, the foreign one is dropped');
  });

  test('a batch of only foreign hashes yields nothing rather than throwing', () => {
    const out = git(['rev-list', '--no-walk', '--ignore-missing', FOREIGN_HASH]);
    assert.equal(out, '', 'an empty result is a valid answer; an exception is not');
  });

  test('a batch with no foreign hashes is unchanged', () => {
    const out = git(['rev-list', '--no-walk', '--ignore-missing', realHash]);
    assert.equal(out.trim(), realHash);
  });

  test('the probe is order-independent', () => {
    const a = git(['rev-list', '--no-walk', '--ignore-missing', realHash, FOREIGN_HASH]);
    const b = git(['rev-list', '--no-walk', '--ignore-missing', FOREIGN_HASH, realHash]);
    assert.deepEqual(a.split('\n').sort(), b.split('\n').sort());
  });
});

describe('the worker skips rather than fails', () => {
  test('showing only the resolvable subset succeeds where the full batch threw', () => {
    // The fix in one line: probe first, then show what resolved.
    const resolvable = git(['rev-list', '--no-walk', '--ignore-missing', realHash, FOREIGN_HASH])
      .split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    assert.doesNotThrow(
      () => git(['show', '--format=%H', '--name-only', '--no-renames', ...resolvable]),
      'the batch that used to die now completes',
    );
  });

  test('the skipped hash is identifiable, so it can be purged not retried', () => {
    const requested = [realHash, FOREIGN_HASH];
    const resolvable = new Set(
      git(['rev-list', '--no-walk', '--ignore-missing', ...requested])
        .split(/\r?\n/).map(s => s.trim()).filter(Boolean),
    );
    const missing = requested.filter(h => !resolvable.has(h));
    assert.deepEqual(missing, [FOREIGN_HASH],
      'without this the same unresolvable object is re-requested forever');
  });
});
