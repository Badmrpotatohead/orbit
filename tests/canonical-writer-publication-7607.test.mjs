// #7607 — the remaining Orbit writers stop editing the canonical checkout.
//
// #7589 converted three writers and left an inventory of five. These tests
// cover the rest, in the same shape as tests/canonical-writer-publication-7589
// .test.mjs: every writer runs against a real repository with a real bare
// origin, and the invariant asserted after each one is
//
//   - `git status --porcelain` in the registered checkout is empty,
//   - the registered checkout is not ahead of origin,
//   - the change IS on origin,
//   - no mutating git command ran inside the registered checkout.
//
// At HEAD before this prompt these were red: the verdict repair wrote
// COMPLETION_LOG.md/.archive.md in the checkout and ran `git add` + `git commit`
// there (#7568), external-sync appended and rewrote the same log with no commit
// at all (#6409), and orbit_write_context wrote a context file in the checkout
// and then ran add/commit/push/pull on it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

// Prefer better-sqlite3, fall back to node:sqlite: `node:sqlite` does not exist
// in the Electron-bundled Node 20.18.3 that runs this suite.
const DatabaseSync = (() => {
  const req = createRequire(import.meta.url);
  try {
    const BetterSqlite3 = req('better-sqlite3');
    const probe = new BetterSqlite3(':memory:');
    probe.close();
    return BetterSqlite3;
  } catch {
    return req('node:sqlite').DatabaseSync;
  }
})();

import {
  enqueueCanonicalTrackedChange,
  publishCanonicalTrackedChange,
  awaitCanonicalBatchDrain,
} from '../src/canonical-tracked-publication.js';
import {
  repairCompletionLogTerminalVerdicts,
  applyCompletionLogRepairsInWorktree,
} from '../src/queue-db-maintenance.js';
import { correctCompletionRowFromAuthority, COMPACT_INDEX_HEADER } from '../src/completion-log.js';
import { syncExternalCompletions } from '../src/external-sync.js';

// A queued Orbit run injects its run-scoped hooks into EVERY git invocation in
// this process through GIT_CONFIG_COUNT/KEY/VALUE. The throwaway fixture
// repositories below would inherit the run own prompt-number commit guard and
// every fixture commit would be refused, so this suite drops those variables
// for itself. Production is unaffected: the Orbit server process does not carry
// them, and the funnel pushes from the registered checkout with that
// repository real hooks.
for (const key of Object.keys(process.env)) {
  if (/^GIT_CONFIG(_|$)/.test(key)) delete process.env[key];
}

const TEST_ROOT = join(resolve('.'), '.orbit', 'tmp');
mkdirSync(TEST_ROOT, { recursive: true });

function git(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_INDEX_FILE;
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  // A queued Orbit run injects its run-scoped hooks into EVERY git invocation
  // through GIT_CONFIG_COUNT/KEY/VALUE, so without this the fixture repositories
  // inherit the run's prompt-number commit guard and every fixture commit is
  // refused. Production is unaffected: the funnel's push still runs from the
  // registered checkout with that repository's real hooks.
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG(_|$)/.test(key)) delete env[key];
  }
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: process.platform === 'win32' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

/**
 * Async git seam shaped like the production one: (cwd, args, options) -> result.
 *
 * #7636: the funnel now stages a change with git plumbing against an isolated
 * GIT_INDEX_FILE it passes via `options.env`. This stub forwards that override
 * (deleting only the GIT_INDEX_FILE/GIT_DIR/GIT_WORK_TREE this test process
 * itself inherited, not ones the funnel deliberately sets) — the old stub
 * discarded `options.env` outright, which would have silently sent every
 * plumbing call at the fixture's REAL index instead of the isolated one.
 */
function asyncGit(cwd, args, options = {}) {
  const overrides = options.env || {};
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (!('GIT_INDEX_FILE' in overrides)) delete env.GIT_INDEX_FILE;
  if (!('GIT_DIR' in overrides)) delete env.GIT_DIR;
  if (!('GIT_WORK_TREE' in overrides)) delete env.GIT_WORK_TREE;
  // A queued Orbit run injects its run-scoped hooks into EVERY git invocation
  // through GIT_CONFIG_COUNT/KEY/VALUE, so without this the fixture repositories
  // inherit the run's prompt-number commit guard and every fixture commit is
  // refused. Production is unaffected: the funnel's push still runs from the
  // registered checkout with that repository's real hooks.
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG(_|$)/.test(key)) delete env[key];
  }
  Object.assign(env, overrides);
  const result = spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    input: options.input,
    timeout: options.timeout || 120_000,
    windowsHide: process.platform === 'win32',
  });
  return {
    status: result.status,
    ok: result.status === 0,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  };
}

const PUSH_PROJECT = Object.freeze({
  gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
});

const MUTATING_GIT = new Set(['add', 'commit', 'merge', 'reset', 'checkout', 'cherry-pick', 'revert', 'stash', 'pull']);

function recordingGit(calls) {
  return (cwd, args, options = {}) => {
    calls.push({ cwd: resolve(cwd), args: [...args] });
    return asyncGit(cwd, args, options);
  };
}

/**
 * #7636: the funnel no longer builds the commit in a separate worktree — it
 * builds it with git plumbing against the SAME checkout, isolated only by a
 * temporary GIT_INDEX_FILE, so `cwd === fx.canonical` is expected for those
 * calls now. What must still hold is that no porcelain mutation ran there, and
 * that the commit was actually built with plumbing (`read-tree`/`update-index`
 * staged it, `commit-tree` created it) rather than `git commit` touching the
 * checkout's own index.
 */
function assertNoMutationInRegisteredCheckout(fx, calls) {
  const mutatedHere = calls.filter(call => resolve(call.cwd) === resolve(fx.canonical)
    && MUTATING_GIT.has(String(call.args[0] || '')));
  assert.deepEqual(
    mutatedHere.map(call => call.args.join(' ')),
    [],
    'no mutating git command ran inside the registered checkout',
  );
  const builtViaPlumbing = calls.some(call => call.args[0] === 'commit-tree');
  assert.equal(builtViaPlumbing, true, 'the commit was built with git plumbing (commit-tree), not git commit');
  const stagedViaIsolatedIndex = calls.some(call => call.args[0] === 'update-index' || call.args[0] === 'read-tree');
  assert.equal(stagedViaIsolatedIndex, true, 'the change was staged through a temporary index');
}

function assertCanonicalCleanAndPublished(fx) {
  assert.equal(git(fx.canonical, ['status', '--porcelain=v1']), '', 'registered checkout is clean');
  assert.equal(git(fx.canonical, ['rev-list', '--count', 'origin/master..HEAD']), '0', 'registered checkout is not ahead of origin');
  assert.equal(git(fx.canonical, ['rev-list', '--count', 'HEAD..origin/master']), '0', 'registered checkout is not behind origin');
}

function fixture(prefix, { compactLog = true, extraFiles = {} } = {}) {
  const root = mkdtempSync(join(TEST_ROOT, prefix));
  const canonical = join(root, 'canonical');
  const bare = join(root, 'origin.git');
  mkdirSync(canonical, { recursive: true });
  git(root, ['init', '--bare', '-b', 'master', bare]);
  git(canonical, ['init', '-b', 'master']);
  git(canonical, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(canonical, ['config', 'user.name', 'Orbit Test']);
  git(canonical, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(canonical, 'COMPLETION_LOG.md'), compactLog
    ? [
      COMPACT_INDEX_HEADER.trimEnd(),
      '',
      '| #5000 | ⚠️ | earlier work | none | 2026-08-01 |',
      '',
    ].join('\n')
    : [
      '# Completion Log',
      '',
      '## PROMPT #5000 — earlier work',
      '**Status:** ⚠️ Needs Input',
      '**Date:** 2026-08-01',
      '**Commit:** none',
      '**Notes:** earlier work notes',
      '',
      '---',
      '',
    ].join('\n'));
  writeFileSync(join(canonical, 'COMPLETION_LOG.archive.md'), [
    '## PROMPT #5000 — earlier work',
    '**Status:** ⚠️ Partial',
    '**Date:** 2026-08-01',
    '**Commit:** none',
    '**Notes:** earlier work notes',
    '',
    '---',
    '',
  ].join('\n'));
  writeFileSync(join(canonical, 'README.md'), 'base\n');
  for (const [relativePath, content] of Object.entries(extraFiles)) {
    const absolute = join(canonical, ...relativePath.split('/'));
    mkdirSync(join(absolute, '..'), { recursive: true });
    writeFileSync(absolute, content, 'utf8');
  }
  git(canonical, ['add', '-A']);
  git(canonical, ['commit', '-m', 'base']);
  git(canonical, ['remote', 'add', 'origin', bare]);
  git(canonical, ['push', '-q', '--no-verify', '-u', 'origin', 'master']);
  return { root, canonical, bare, close: () => rmSync(root, { recursive: true, force: true }) };
}

function originShow(fx, relativePath) {
  const tip = git(fx.bare, ['rev-parse', 'refs/heads/master']);
  return git(fx.bare, ['show', `${tip}:${relativePath}`]);
}

// ── (4) src/queue-db-maintenance.js repairCompletionLogTerminalVerdicts ──────

function repairFixtureDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      prompt_number TEXT,
      project TEXT,
      status TEXT,
      verdict TEXT,
      report_status TEXT,
      commit_verified_hash TEXT,
      reported_commit_hash TEXT,
      terminal_reason TEXT,
      verdict_evidence TEXT
    );
  `);
  db.prepare(`
    INSERT INTO prompts (id, prompt_number, project, status, verdict, report_status, commit_verified_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(9999, '5000', 'orbit', 'completed', 'shipped', 'Shipped', '374ce25796bf40da0320684e27d494f3aeafd397');
  return db;
}

test('the terminal-verdict repair publishes to origin instead of writing and committing in the checkout', async () => {
  const fx = fixture('canonical-7607-repair-');
  const db = repairFixtureDb();
  try {
    const calls = [];
    const publications = [];
    const result = repairCompletionLogTerminalVerdicts(db, {
      projectRoot: fx.canonical,
      projects: { orbit: { path: fx.canonical, completion_log: 'COMPLETION_LOG.md', ...PUSH_PROJECT } },
      publishRepair: ({ projectPath, project, slug, logRelative, archiveRelative, message, apply }) => {
        const publication = enqueueCanonicalTrackedChange({
          batchKey: 'completion-log',
          projectSlug: slug,
          project: { ...project, slug },
          projectRoot: projectPath,
          paths: [logRelative, archiveRelative],
          message,
          runGit: recordingGit(calls),
          mutate: (worktreePath) => ({ changed: apply(worktreePath).changed === true }),
        });
        publications.push(publication);
        return publication;
      },
    });

    assert.equal(result.changed, 1, JSON.stringify(result));
    await awaitCanonicalBatchDrain();
    const outcome = await publications[0];
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.changed, true);

    assertCanonicalCleanAndPublished(fx);
    assertNoMutationInRegisteredCheckout(fx, calls);
    assert.match(originShow(fx, 'COMPLETION_LOG.md'), /\| #5000 \| ✅ \| earlier work \| 374ce25796bf40da0320684e27d494f3aeafd397 \|/);
    assert.match(originShow(fx, 'COMPLETION_LOG.archive.md'), /\*\*Commit:\*\* 374ce25796bf40da0320684e27d494f3aeafd397/);
  } finally {
    db.close();
    fx.close();
  }
});

test('the terminal-verdict repair writes nothing at all when no publisher is supplied', () => {
  const fx = fixture('canonical-7607-repair-nopub-');
  const db = repairFixtureDb();
  try {
    const before = readFileSync(join(fx.canonical, 'COMPLETION_LOG.md'), 'utf8');
    const result = repairCompletionLogTerminalVerdicts(db, {
      projectRoot: fx.canonical,
      projects: { orbit: { path: fx.canonical, completion_log: 'COMPLETION_LOG.md', ...PUSH_PROJECT } },
    });
    assert.equal(result.changed, 1);
    assert.equal(readFileSync(join(fx.canonical, 'COMPLETION_LOG.md'), 'utf8'), before, 'the checkout was not written');
    assert.equal(git(fx.canonical, ['status', '--porcelain=v1']), '');
  } finally {
    db.close();
    fx.close();
  }
});

test('applyCompletionLogRepairsInWorktree touches only the worktree it is handed', () => {
  const fx = fixture('canonical-7607-apply-');
  try {
    const applied = applyCompletionLogRepairsInWorktree(fx.canonical, {
      logRelative: 'COMPLETION_LOG.md',
      archiveRelative: 'COMPLETION_LOG.archive.md',
      repairs: [{ promptNumber: '5000', updates: { status: '✅ Shipped', commit: 'abc1234def5' } }],
    });
    assert.equal(applied.changed, true);
    assert.match(readFileSync(join(fx.canonical, 'COMPLETION_LOG.md'), 'utf8'), /abc1234def5/);
  } finally {
    fx.close();
  }
});

// ── (5) src/external-sync.js ────────────────────────────────────────────────

test('external-sync publishes imported entries to origin and leaves the checkout clean', async () => {
  const fx = fixture('canonical-7607-external-');
  try {
    // An external commit that touches this project's directory and carries a
    // prompt number no completion entry claims.
    writeFileSync(join(fx.canonical, 'feature.txt'), 'external work\n');
    git(fx.canonical, ['add', '--', 'feature.txt']);
    git(fx.canonical, ['commit', '-m', '#6100 — external work done outside the queue']);
    git(fx.canonical, ['push', '-q', '--no-verify', 'origin', 'master']);

    const added = await syncExternalCompletions(
      'orbit',
      { path: fx.canonical, completion_log: 'COMPLETION_LOG.md', ...PUSH_PROJECT },
      {},
      { remaining: 40 },
      {},
    );
    await awaitCanonicalBatchDrain();

    assert.equal(added, 1, 'one external entry was imported');
    assertCanonicalCleanAndPublished(fx);
    const published = originShow(fx, 'COMPLETION_LOG.archive.md') + originShow(fx, 'COMPLETION_LOG.md');
    assert.match(published, /external work done outside the queue|6100/);
  } finally {
    fx.close();
  }
});

// ── (7) orbit_write_context — the context publication the handler performs ───

test('a context file write publishes through the funnel without touching the checkout', async () => {
  const fx = fixture('canonical-7607-context-', {
    extraFiles: { 'context/seed.md': '# seed\n' },
  });
  try {
    const calls = [];
    const outcome = await enqueueCanonicalTrackedChange({
      batchKey: 'context',
      projectSlug: 'orbit',
      project: { ...PUSH_PROJECT, slug: 'orbit' },
      projectRoot: fx.canonical,
      paths: ['context/handoff-notes.md'],
      message: 'MCP: orbit_write_context wrote handoff-notes.md',
      runGit: recordingGit(calls),
      mutate: (worktreePath) => {
        const target = join(worktreePath, 'context', 'handoff-notes.md');
        mkdirSync(join(target, '..'), { recursive: true });
        writeFileSync(target, 'written through the funnel\n', 'utf8');
        return { changed: true };
      },
    });
    await awaitCanonicalBatchDrain();

    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.changed, true);
    assertCanonicalCleanAndPublished(fx);
    assertNoMutationInRegisteredCheckout(fx, calls);
    assert.match(originShow(fx, 'context/handoff-notes.md'), /written through the funnel/);
    // The fast-forward made it visible locally without anything writing here.
    assert.match(readFileSync(join(fx.canonical, 'context', 'handoff-notes.md'), 'utf8'), /written through the funnel/);
  } finally {
    fx.close();
  }
});

test('orbit_write_context no longer runs git against the registered checkout', () => {
  const source = readFileSync(resolve('src/mcp-server.js'), 'utf8');
  const handler = source.slice(source.indexOf("if (name === 'orbit_write_context')"), source.indexOf("if (name === 'orbit_append_context')"));
  // #8483 — the write moved into the shared writeProjectContextFile (also used
  // by the brainstorm commit's brief step); the handler only delegates to it.
  assert.match(handler, /await writeProjectContextFile\(\{/);
  assert.doesNotMatch(handler, /cmd: 'git'/);
  assert.doesNotMatch(handler, /writeFileSync\(filePath/);
  const shared = readFileSync(resolve('src/project-context-write.js'), 'utf8');
  assert.match(shared, /enqueue = enqueueCanonicalTrackedChange/);
  assert.match(shared, /await enqueue\(\{/);
  assert.doesNotMatch(shared, /cmd: 'git'|runGit\(project\.path|writeFileSync\(filePath/);
});

// ── (3) batching: N corrections in one turn -> one commit and one push ───────

function correctionRow(promptNumber, commit) {
  return {
    id: 9000 + Number(promptNumber),
    prompt_number: String(promptNumber),
    project: 'orbit',
    status: 'completed',
    verdict: 'shipped',
    report_status: 'Shipped',
    commit_verified_hash: commit,
  };
}

test('N completion-log corrections in one publication turn produce one commit and one push', async () => {
  const fx = fixture('canonical-7607-batch-');
  try {
    // Seed ten index rows so ten distinct corrections are available.
    const rows = Array.from({ length: 10 }, (_, index) => `| #${6000 + index} | ⚠️ | batch row ${index} | none | 2026-09-01 |`);
    writeFileSync(join(fx.canonical, 'COMPLETION_LOG.md'), [
      COMPACT_INDEX_HEADER.trimEnd(),
      '',
      ...rows,
      '',
    ].join('\n'));
    git(fx.canonical, ['add', '--', 'COMPLETION_LOG.md']);
    git(fx.canonical, ['commit', '-m', 'seed batch rows']);
    git(fx.canonical, ['push', '-q', '--no-verify', 'origin', 'master']);
    const baseTip = git(fx.bare, ['rev-parse', 'refs/heads/master']);

    const calls = [];
    const runGit = recordingGit(calls);
    const corrections = Array.from({ length: 10 }, (_, index) => {
      const promptNumber = 6000 + index;
      const commit = `${String(index).repeat(4)}ce25796bf40da0320684e27d494f3aeafd39`.slice(0, 40);
      return enqueueCanonicalTrackedChange({
        batchKey: 'completion-log',
        projectSlug: 'orbit',
        project: { ...PUSH_PROJECT, slug: 'orbit' },
        projectRoot: fx.canonical,
        paths: ['COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md'],
        message: `[orbit skip] completion log authority correction for #${promptNumber}`,
        runGit,
        maxAttempts: 1,
        mutate: (worktreePath) => {
          const correction = correctCompletionRowFromAuthority(
            join(worktreePath, 'COMPLETION_LOG.md'),
            correctionRow(promptNumber, commit),
          );
          return { changed: correction.changed === true };
        },
      });
    });

    const outcomes = await Promise.all(corrections);
    await awaitCanonicalBatchDrain();

    for (const outcome of outcomes) assert.equal(outcome.ok, true, JSON.stringify(outcome));

    // #7636: the funnel builds the commit with plumbing (`commit-tree`), not `git commit`.
    const commits = calls.filter(call => call.args[0] === 'commit-tree');
    const pushes = calls.filter(call => call.args[0] === 'push');
    assert.equal(commits.length, 1, `one commit for the whole turn, got ${commits.length}`);
    assert.equal(pushes.length, 1, `one push for the whole turn, got ${pushes.length}`);

    // Every correction is in that single commit.
    const publishedLog = originShow(fx, 'COMPLETION_LOG.md');
    for (let index = 0; index < 10; index += 1) {
      assert.match(publishedLog, new RegExp(`\\| #${6000 + index} \\| ✅ \\|`), `#${6000 + index} is in the batched commit`);
    }
    assert.equal(git(fx.bare, ['rev-list', '--count', `${baseTip}..refs/heads/master`]), '1', 'origin advanced by exactly one commit');
    assertCanonicalCleanAndPublished(fx);
    assertNoMutationInRegisteredCheckout(fx, calls);
  } finally {
    fx.close();
  }
});

test('a correction arriving alone still publishes in its own turn', async () => {
  const fx = fixture('canonical-7607-single-');
  try {
    const calls = [];
    const outcome = await enqueueCanonicalTrackedChange({
      batchKey: 'completion-log',
      projectSlug: 'orbit',
      project: { ...PUSH_PROJECT, slug: 'orbit' },
      projectRoot: fx.canonical,
      paths: ['COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md'],
      message: '[orbit skip] completion log authority correction for #5000',
      runGit: recordingGit(calls),
      mutate: (worktreePath) => {
        const correction = correctCompletionRowFromAuthority(
          join(worktreePath, 'COMPLETION_LOG.md'),
          correctionRow(5000, '374ce25796bf40da0320684e27d494f3aeafd397'),
        );
        return { changed: correction.changed === true };
      },
    });
    await awaitCanonicalBatchDrain();
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(calls.filter(call => call.args[0] === 'commit-tree').length, 1);
    assertCanonicalCleanAndPublished(fx);
  } finally {
    fx.close();
  }
});

/**
 * The measurement the prompt asks for: replay the SAME ten corrections the
 * unbatched way (#7589's one-funnel-call-per-correction) and count pushes,
 * then the batched way. Both numbers are printed so the completion report can
 * quote a measured pushes-per-hour rather than an estimate.
 */
test('replayed batch: pushes per publication turn, before and after batching', async () => {
  const PROMPTS = 10;

  const measure = async (mode) => {
    const fx = fixture(`canonical-7607-replay-${mode}-`);
    try {
      const rows = Array.from({ length: PROMPTS }, (_, index) => `| #${7000 + index} | ⚠️ | replay row ${index} | none | 2026-09-01 |`);
      writeFileSync(join(fx.canonical, 'COMPLETION_LOG.md'), [
        COMPACT_INDEX_HEADER.trimEnd(),
        '',
        ...rows,
        '',
      ].join('\n'));
      git(fx.canonical, ['add', '--', 'COMPLETION_LOG.md']);
      git(fx.canonical, ['commit', '-m', 'seed replay rows']);
      git(fx.canonical, ['push', '-q', '--no-verify', 'origin', 'master']);

      const calls = [];
      const runGit = recordingGit(calls);
      const startedAt = Date.now();
      const publish = (promptNumber) => {
        const commit = `${String(promptNumber % 10).repeat(4)}ce25796bf40da0320684e27d494f3aeafd39`.slice(0, 40);
        const options = {
          projectSlug: 'orbit',
          project: { ...PUSH_PROJECT, slug: 'orbit' },
          projectRoot: fx.canonical,
          paths: ['COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md'],
          message: `[orbit skip] completion log authority correction for #${promptNumber}`,
          runGit,
          maxAttempts: 1,
          mutate: (worktreePath) => {
            const correction = correctCompletionRowFromAuthority(
              join(worktreePath, 'COMPLETION_LOG.md'),
              correctionRow(promptNumber, commit),
            );
            return { changed: correction.changed === true };
          },
        };
        return mode === 'batched'
          ? enqueueCanonicalTrackedChange({ batchKey: 'completion-log', ...options })
          : publishCanonicalTrackedChange(options);
      };

      const pending = [];
      for (let index = 0; index < PROMPTS; index += 1) pending.push(publish(7000 + index));
      await Promise.all(pending);
      await awaitCanonicalBatchDrain();
      const elapsedMs = Date.now() - startedAt;

      return {
        pushes: calls.filter(call => call.args[0] === 'push').length,
        commits: calls.filter(call => call.args[0] === 'commit-tree').length,
        elapsedMs,
      };
    } finally {
      fx.close();
    }
  };

  const before = await measure('unbatched');
  const after = await measure('batched');

  // Pushes per hour is reported against the WORKLOAD, not against the replay's
  // own wall clock: a burst of PROMPTS corrections arriving once per hour costs
  // one push per correction before batching and one push per turn after.
  // eslint-disable-next-line no-console
  console.log(
    `[#7607 replay] ${PROMPTS} corrections in one burst — before: ${before.commits} commit(s), ${before.pushes} push(es), `
    + `${before.elapsedMs}ms; after: ${after.commits} commit(s), ${after.pushes} push(es), ${after.elapsedMs}ms. `
    + `For a workload of ${PROMPTS} corrections per hour that is ${before.pushes} pushes/hour before and `
    + `${after.pushes} pushes/hour after, each paying the pre-push gate once.`,
  );

  assert.equal(before.pushes, PROMPTS, 'unbatched: one push per correction');
  assert.equal(after.pushes, 1, 'batched: one push for the whole turn');
  assert.equal(after.commits, 1, 'batched: one commit for the whole turn');
});

// ── The checked-in regression guard ─────────────────────────────────────────

/**
 * Every module in src/ that contains a literal `git add` / `git commit` /
 * `git push` argument list, with its count and its classification. This is a
 * checked-in baseline, not a claim that each site is correct: a NEW module
 * acquiring a git mutation, or a baselined module acquiring MORE of them, fails
 * this test until the new site is classified here. `worktree add` is excluded —
 * that is how the funnel and every other detached publisher creates its own
 * worktree.
 *
 * FUNNEL / DETACHED-WORKTREE means the module commits only in a worktree it
 * created, or calls src/canonical-tracked-publication.js.
 * AGENT-WORK means the commit is a runner's own work commit in the run's
 * working directory, not an Orbit bookkeeping write of a tracked log or context
 * file — outside #7607's inventory, and recorded here so it cannot grow
 * unnoticed.
 * OBSERVATION means the literal appears in a read-only or
 * argument-classification context rather than an actual mutation.
 */
const GIT_MUTATION_BASELINE = new Map([
  ['src/antigravity-isolation.js', [3, 'FUNNEL / DETACHED-WORKTREE: the Antigravity runner integrates through a dedicated integration worktree']],
  ['src/api-executor.js', [2, 'AGENT-WORK: the API runner stages and commits its own written files in the run working directory']],
  ['src/audit-fix-status.js', [1, 'OBSERVATION: a diagnosis-outcome vocabulary entry, not a git invocation']],
  ['src/auto-push-divergence-recovery.js', [1, 'AGENT-WORK: recovery of a rejected run push']],
  ['src/benchmark-agentic-executor.js', [1, 'FUNNEL / DETACHED-WORKTREE: benchmark worktree']],
  ['src/benchmark-static.js', [1, 'FUNNEL / DETACHED-WORKTREE: benchmark worktree']],
  // #7636: the funnel no longer runs `git add`/`git commit` at all — it builds
  // the commit with plumbing (`update-index`/`commit-tree`) against an isolated
  // index, so it no longer matches this regex and is kept here only as a record
  // of that change, not because it still appears in `found`.
  ['src/canonical-tracked-publication.js', [0, 'FUNNEL: builds the commit with git plumbing (update-index/commit-tree) against an isolated index, not git add/commit']],
  ['src/chain-recovery.js', [1, 'FUNNEL / DETACHED-WORKTREE: the chain worktree']],
  ['src/completion-log-exempt-merge.js', [4, 'FUNNEL / DETACHED-WORKTREE: conflict resolution inside an in-progress merge in an integration worktree']],
  ['src/git-executor.js', [1, 'OBSERVATION: the mutating-op classification table']],
  ['src/git-finalize-verification.js', [1, 'AGENT-WORK: run finalization push']],
  ['src/git-observation-cache.js', [1, 'OBSERVATION: cache invalidation keyed by op name']],
  ['src/git-publish-state.js', [1, 'FUNNEL: pushCommitForPolicy, the push the funnel itself performs']],
  ['src/mcp-server.js', [2, 'AGENT-WORK: shell-command classification and the diary commit helper; the context writer was converted by #7607']],
  ['src/needs-you-actions.js', [1, 'AGENT-WORK: an operator-triggered push of an already-made run commit']],
  ['src/parked-worktree-ref.js', [1, 'FUNNEL / DETACHED-WORKTREE: parks a run worktree ref']],
  ['src/project-git-initializer.js', [1, 'AGENT-WORK: the first commit of a brand-new project repository']],
  ['src/project-operation-production.js', [2, 'AGENT-WORK: project scaffolding commits in a newly created project']],
  ['src/project-remote-backup.js', [1, 'AGENT-WORK: operator-triggered backup push']],
  ['src/project-routing.js', [1, 'OBSERVATION: routing vocabulary']],
  ['src/project-scaffold.js', [2, 'AGENT-WORK: scaffolding commits in a newly created project']],
  ['src/queue.js', [1, 'OBSERVATION: verdict vocabulary; the correction writer goes through the funnel']],
  ['src/run-branch-reconciler.js', [2, 'FUNNEL / DETACHED-WORKTREE: reconciliation stages inside the worktree it is handed']],
  ['src/runner-commit.js', [2, "AGENT-WORK: the runner commit of the agent's own work"]],
  ['src/sandbox-lifecycle.js', [2, 'AGENT-WORK: sandbox session commits inside the sandbox copy']],
  ['src/sandbox-runner.js', [2, 'AGENT-WORK: sandbox session commits inside the sandbox copy']],
  ['src/server.js', [17, 'AGENT-WORK: relay/Apollo/aider/ship-group work commits, run pushes, and merge-conflict resolution in a conflict worktree. Every completion-log and context bookkeeping writer in this file was deleted or routed through the funnel by #7607']],
  ['src/ship-group-git.js', [1, 'AGENT-WORK: ship-group push of already-made commits']],
  ['src/startup-git-sync.js', [1, 'AGENT-WORK: startup sync push']],
  ['src/stranded-publication-recovery.js', [1, 'AGENT-WORK: republish of a stranded run commit']],
  ['src/tools.js', [2, 'OBSERVATION: command classification tables']],
  ['src/worktree-run-integration.js', [7, 'FUNNEL / DETACHED-WORKTREE: run integration and the completion projection, both on the upstream tip in their own worktree']],
  ['src/worktree-run-isolation.js', [2, 'FUNNEL / DETACHED-WORKTREE: run worktree setup']],
]);

/** The exact writer shapes #7589 and #7607 converted, by module. */
const RETIRED_WRITER_SHAPES = [
  ['src/queue-db-maintenance.js', /runGit\(pPath, \['add'/, 'the verdict repair staged and committed in the registered checkout (#7568)'],
  ['src/queue-db-maintenance.js', /protectedWrite\(\{\s*\n\s*path: logPath/, "the verdict repair wrote the checkout's completion log"],
  ['src/external-sync.js', /protectedMutate\(logPath/, "external-sync rewrote the checkout's completion log with no commit (#6409)"],
  ['src/external-sync.js', /^\s*appendExternalEntry\(logPath,/m, "external-sync appended into the checkout's completion log"],
  ['src/mcp-server.js', /args: \['add', filePath\]/, 'orbit_write_context staged the registered checkout'],
  ['src/mcp-server.js', /args: \['pull', '--no-rebase'\]/, "orbit_write_context pulled the operator's branch"],
  ['src/server.js', /stamp completion entry push status/, "the push stamp wrote the checkout's completion log"],
  ['src/server.js', /stamp auto-push status on completion entry/, "the auto-push stamp wrote the checkout's completion log"],
  ['src/server.js', /override: \{ reason: `settle stale needs-input completion/, "the zombie sweep rewrote the checkout's completion log"],
  ['src/server.js', /override: \{ reason: `append grouped coordinator completion/, "the coordinator rollup appended to the checkout's completion log"],
  ['src/server.js', /append coordinator child completion entry/, "the coordinator child entry appended to the checkout's archive"],
];

test('no converted writer has reacquired its canonical-checkout write', () => {
  for (const [relativePath, pattern, description] of RETIRED_WRITER_SHAPES) {
    const absolute = resolve(relativePath);
    assert.equal(existsSync(absolute), true, `${relativePath} exists`);
    const source = readFileSync(absolute, 'utf8');
    assert.doesNotMatch(source, pattern, `${relativePath}: ${description} - this shape must not come back`);
  }
});

test('no module acquires a new git add/commit/push outside the reviewed baseline', () => {
  const sourceDir = resolve('src');
  const found = new Map();
  for (const name of readdirSync(sourceDir)) {
    if (!name.endsWith('.js') || name.endsWith('.test.js')) continue;
    const source = readFileSync(join(sourceDir, name), 'utf8');
    const mutations = [...source.matchAll(/\[\s*'(add|commit|push)'\s*,/g)]
      .filter(match => !/'worktree',\s*$/.test(source.slice(Math.max(0, match.index - 22), match.index + 1)));
    if (mutations.length > 0) found.set(`src/${name}`, mutations.length);
  }

  const violations = [];
  for (const [relativePath, count] of found) {
    const baseline = GIT_MUTATION_BASELINE.get(relativePath);
    if (!baseline) {
      violations.push(`${relativePath} acquired ${count} git add/commit/push site(s) and is not in GIT_MUTATION_BASELINE`);
      continue;
    }
    if (count > baseline[0]) {
      violations.push(`${relativePath} grew from ${baseline[0]} to ${count} git add/commit/push site(s) (${baseline[1]})`);
    }
  }
  assert.deepEqual(
    violations,
    [],
    'route the new writer through src/canonical-tracked-publication.js, or classify it in GIT_MUTATION_BASELINE with a reason',
  );
});

test('every writer the #7589 inventory named now reaches origin through the funnel', () => {
  const funnelCallers = [
    ['src/queue.js', /enqueueCanonicalTrackedChange\(\{/],
    ['src/queue-db-maintenance.js', /publishRepair/],
    ['src/external-sync.js', /enqueueCanonicalTrackedChange\(\{/],
    ['src/mcp-server.js', /enqueueCanonicalTrackedChange\(\{/],
    ['src/server.js', /enqueueCanonicalTrackedChange\(\{/],
    ['src/completion-git.js', /publishCanonicalTrackedChange\(\{/],
    ['src/reference-curation-publication.js', /publishCanonicalTrackedChange/],
  ];
  for (const [relativePath, pattern] of funnelCallers) {
    assert.match(readFileSync(resolve(relativePath), 'utf8'), pattern, `${relativePath} publishes through the funnel`);
  }
});
