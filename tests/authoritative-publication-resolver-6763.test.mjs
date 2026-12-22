import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AUTHORITATIVE_PUBLICATION_VERDICTS,
  publicationConfirmationFromEvidence,
  resolveAuthoritativePublication,
} from '../src/authoritative-publication-resolver.js';
import { gitAsync, gitAsyncWithInput } from './helpers/git.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratchRoot = resolve(repoRoot, '.orbit/tmp');

async function runGit(cwd, args, options = {}) {
  try {
    const gitArgs = ['-c', 'core.hooksPath=/dev/null', ...args];
    const result = options.input == null
      ? await gitAsync(cwd, gitArgs)
      : await gitAsyncWithInput(cwd, gitArgs, { input: options.input });
    return { ok: true, status: 0, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
  } catch (error) {
    return {
      ok: false,
      status: Number.isInteger(error?.code) ? error.code : 1,
      stdout: String(error?.stdout || ''),
      stderr: String(error?.stderr || error?.message || ''),
    };
  }
}

async function gitText(cwd, args) {
  const result = await runGit(cwd, args);
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

async function fixture(t, prefix) {
  await mkdir(scratchRoot, { recursive: true });
  const root = await mkdtemp(join(scratchRoot, prefix));
  const repo = join(root, 'repo');
  const origin = join(root, 'origin.git');
  await mkdir(repo);
  await mkdir(origin);
  await gitText(origin, ['init', '--bare', '--initial-branch=master']);
  await gitText(repo, ['init', '-b', 'master']);
  await gitText(repo, ['config', 'user.email', 'orbit-tests@example.invalid']);
  await gitText(repo, ['config', 'user.name', 'Orbit Tests']);
  await writeFile(join(repo, 'fixture.txt'), 'base\n');
  await gitText(repo, ['add', '--', 'fixture.txt']);
  await gitText(repo, ['commit', '-m', 'base']);
  const base = (await gitText(repo, ['rev-parse', 'HEAD'])).toLowerCase();
  await gitText(repo, ['remote', 'add', 'origin', origin]);
  await gitText(repo, ['push', '-u', 'origin', 'master']);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, repo, origin, base };
}

async function pushedCandidate(f, content = 'published\n') {
  await writeFile(join(f.repo, 'fixture.txt'), content);
  await gitText(f.repo, ['add', '--', 'fixture.txt']);
  await gitText(f.repo, ['commit', '-m', '[Orbit] Prompt #6763 — published candidate']);
  const candidate = (await gitText(f.repo, ['rev-parse', 'HEAD'])).toLowerCase();
  await gitText(f.repo, ['push', 'origin', `${candidate}:refs/heads/master`]);
  return candidate;
}

function pushPolicy(remote = 'origin') {
  return { mode: 'push-upstream', remote, branch: 'master' };
}

test('stale local canonical plus dirty checkout still classifies remote-contained work as shipped', async t => {
  const f = await fixture(t, 'publication-stale-local-');
  const candidate = await pushedCandidate(f);
  await gitText(f.repo, ['reset', '--hard', f.base]);
  await writeFile(join(f.repo, 'fixture.txt'), 'user-owned dirty change\n');
  const beforeStatus = await gitText(f.repo, ['status', '--porcelain=v1', '--untracked-files=all']);
  const beforeContent = await readFile(join(f.repo, 'fixture.txt'), 'utf8');

  const verdict = await resolveAuthoritativePublication({
    projectRoot: f.repo,
    candidateCommit: candidate,
    canonicalRef: 'refs/heads/master',
    policy: pushPolicy(),
    runGit,
  });

  assert.equal(verdict.verdict, AUTHORITATIVE_PUBLICATION_VERDICTS.SHIPPED);
  assert.equal(verdict.confirmed, true);
  assert.equal(verdict.evidence.candidateCommit, candidate);
  assert.equal(verdict.evidence.localCanonicalOid, f.base);
  assert.equal(verdict.evidence.remoteCanonicalOid, candidate);
  assert.equal(verdict.evidence.remote, 'origin');
  assert.equal(verdict.evidence.remoteRef, 'refs/heads/master');
  assert.equal(verdict.evidence.lookupResult.firstRemote.outcome, 'resolved');
  assert.equal(verdict.evidence.ancestryResult.local.outcome, 'not-ancestor');
  assert.equal(verdict.evidence.ancestryResult.authoritative.outcome, 'ancestor');
  assert.equal(verdict.evidence.dirtyState.dirty, true);
  assert.equal(await gitText(f.repo, ['status', '--porcelain=v1', '--untracked-files=all']), beforeStatus);
  assert.equal(await readFile(join(f.repo, 'fixture.txt'), 'utf8'), beforeContent);
  assert.equal((await gitText(f.repo, ['rev-parse', 'refs/heads/master'])).toLowerCase(), f.base);
});

test('a remote-only candidate is fetched once and then resolved in the shared object batch', async t => {
  const f = await fixture(t, 'publication-remote-only-');
  const publisher = join(f.root, 'publisher');
  await gitText(f.root, ['clone', f.origin, publisher]);
  await gitText(publisher, ['config', 'user.email', 'orbit-tests@example.invalid']);
  await gitText(publisher, ['config', 'user.name', 'Orbit Tests']);
  await writeFile(join(publisher, 'fixture.txt'), 'remote only\n');
  await gitText(publisher, ['add', '--', 'fixture.txt']);
  await gitText(publisher, ['commit', '-m', '[Orbit] Prompt #7034 — remote-only candidate']);
  const candidate = (await gitText(publisher, ['rev-parse', 'HEAD'])).toLowerCase();
  await gitText(publisher, ['push', 'origin', 'master']);

  const verdict = await resolveAuthoritativePublication({
    projectRoot: f.repo,
    candidateCommit: candidate,
    canonicalRef: 'refs/heads/master',
    policy: pushPolicy(),
    runGit,
  });

  assert.equal(verdict.verdict, AUTHORITATIVE_PUBLICATION_VERDICTS.SHIPPED);
  assert.equal(verdict.evidence.lookupResult.objectFetch.outcome, 'fetched');
  assert.equal(verdict.evidence.ancestryResult.authoritative.outcome, 'ancestor');
});

test('a commit genuinely absent from the authoritative remote is not integrated', async t => {
  const f = await fixture(t, 'publication-absent-');
  await gitText(f.repo, ['switch', '-c', 'run/q6763']);
  await writeFile(join(f.repo, 'fixture.txt'), 'local only\n');
  await gitText(f.repo, ['add', '--', 'fixture.txt']);
  await gitText(f.repo, ['commit', '-m', '[Orbit] Prompt #6763 — local only']);
  const candidate = (await gitText(f.repo, ['rev-parse', 'HEAD'])).toLowerCase();
  await gitText(f.repo, ['switch', 'master']);

  const verdict = await resolveAuthoritativePublication({
    projectRoot: f.repo,
    candidateCommit: candidate,
    canonicalRef: 'refs/heads/master',
    policy: pushPolicy(),
    runGit,
  });

  assert.equal(verdict.verdict, AUTHORITATIVE_PUBLICATION_VERDICTS.NOT_INTEGRATED);
  assert.equal(verdict.confirmed, false);
  assert.equal(verdict.retryable, false);
  assert.equal(verdict.evidence.ancestryResult.authoritative.outcome, 'not-ancestor');
});

test('an unavailable configured remote is indeterminate and retryable', async t => {
  const f = await fixture(t, 'publication-unavailable-');
  const verdict = await resolveAuthoritativePublication({
    projectRoot: f.repo,
    candidateCommit: f.base,
    canonicalRef: 'refs/heads/master',
    policy: pushPolicy('missing-remote'),
    runGit,
  });

  assert.equal(verdict.verdict, AUTHORITATIVE_PUBLICATION_VERDICTS.INDETERMINATE);
  assert.equal(verdict.confirmed, false);
  assert.equal(verdict.retryable, true);
  assert.equal(verdict.reason, 'configured-remote-unavailable');
  assert.equal(verdict.evidence.lookupResult.remoteConfigured.outcome, 'unavailable');
});

test('a remote that moves during verification is indeterminate, never a confident negative', async t => {
  const f = await fixture(t, 'publication-moving-');
  const candidate = await pushedCandidate(f);
  await gitText(f.repo, ['reset', '--hard', f.base]);
  let lookups = 0;
  const movingRunner = async (cwd, args, options = {}) => {
    if (args[0] === 'ls-remote') {
      lookups += 1;
      if (lookups === 2) {
        return { ok: true, status: 0, stdout: `${f.base}\trefs/heads/master\n`, stderr: '' };
      }
    }
    return runGit(cwd, args, options);
  };

  const verdict = await resolveAuthoritativePublication({
    projectRoot: f.repo,
    candidateCommit: candidate,
    canonicalRef: 'refs/heads/master',
    policy: pushPolicy(),
    runGit: movingRunner,
  });

  assert.equal(verdict.verdict, AUTHORITATIVE_PUBLICATION_VERDICTS.INDETERMINATE);
  assert.equal(verdict.reason, 'remote-moved-during-verification');
  assert.equal(verdict.retryable, true);
  assert.equal(verdict.evidence.lookupResult.firstRemote.oid, candidate);
  assert.equal(verdict.evidence.lookupResult.secondRemote.oid, f.base);
});

test('the configured remote wins when several remotes disagree', async t => {
  const f = await fixture(t, 'publication-multiple-remotes-');
  const upstream = join(f.root, 'upstream.git');
  await mkdir(upstream);
  await gitText(upstream, ['init', '--bare', '--initial-branch=master']);
  await gitText(f.repo, ['remote', 'add', 'upstream', upstream]);
  await writeFile(join(f.repo, 'fixture.txt'), 'upstream only\n');
  await gitText(f.repo, ['add', '--', 'fixture.txt']);
  await gitText(f.repo, ['commit', '-m', '[Orbit] Prompt #6763 — configured remote']);
  const candidate = (await gitText(f.repo, ['rev-parse', 'HEAD'])).toLowerCase();
  await gitText(f.repo, ['push', 'upstream', `${candidate}:refs/heads/master`]);

  const upstreamVerdict = await resolveAuthoritativePublication({
    projectRoot: f.repo,
    candidateCommit: candidate,
    canonicalRef: 'refs/heads/master',
    policy: pushPolicy('upstream'),
    runGit,
  });
  const originVerdict = await resolveAuthoritativePublication({
    projectRoot: f.repo,
    candidateCommit: candidate,
    canonicalRef: 'refs/heads/master',
    policy: pushPolicy('origin'),
    runGit,
  });

  assert.equal(upstreamVerdict.verdict, AUTHORITATIVE_PUBLICATION_VERDICTS.SHIPPED);
  assert.equal(upstreamVerdict.evidence.remote, 'upstream');
  assert.equal(originVerdict.verdict, AUTHORITATIVE_PUBLICATION_VERDICTS.NOT_INTEGRATED);
  assert.equal(originVerdict.evidence.remote, 'origin');
});

test('transport ok alone stays unconfirmed; authoritative ancestry is sufficient proof', () => {
  assert.deepEqual(
    publicationConfirmationFromEvidence({ result: { ok: true, skipped: true }, publicationRequired: true }),
    { confirmed: false, source: 'publication-unconfirmed' },
  );
  assert.deepEqual(
    publicationConfirmationFromEvidence({
      result: { ok: true, skipped: true },
      publicationRequired: true,
      publicationVerdict: {
        verdict: AUTHORITATIVE_PUBLICATION_VERDICTS.SHIPPED,
        evidence: { ancestryResult: { authoritative: { outcome: 'ancestor' } } },
      },
    }),
    { confirmed: true, source: 'authoritative-remote-ancestry' },
  );
});
