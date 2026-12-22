import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  findRetryCommit,
  findRetryRecoveryStash,
  inspectRetryRecoveryWork,
  retryExpectedPaths,
  retryPromptNumber,
} from '../src/retry-recovery.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('retry attempts retain the original authoritative prompt number', () => {
  const row = { prompt_number: null, authoritative_prompt_number: '5013', fallback_attempt: 1 };
  assert.equal(retryPromptNumber(row), '5013');
});

test('an exact prompt-tagged commit short-circuits execution', () => {
  const calls = [];
  const runGit = (_cwd, args) => {
    calls.push(args);
    return {
      ok: true,
      // Record format is hash \x1f subject \x1f body \x1e — findRetryCommit now
      // reads the BODY too, so a commit that admits it is partial can be told
      // apart from one that finished the job (#5655 false ship).
      stdout: [
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x1f[Orbit] Prompt #5012 — unrelated\x1f\x1e',
        'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\x1f[Orbit] Prompt #5013 — recovered work\x1fImplements the change.\x1e',
      ].join('\n'),
    };
  };
  const row = { authoritative_prompt_number: '5013', initial_head: '1111111' };
  const result = inspectRetryRecoveryWork({ projectRoot: root, row, runGit });
  assert.equal(result.action, 'recover_commit');
  assert.equal(result.evidence.hash, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  assert.equal(calls[0][1], '1111111..HEAD');
});

test('a prompt-specific queue-tagged stash is recoverable and exposes its pointer', () => {
  const runGit = (_cwd, args) => {
    if (args[0] === 'log') return { ok: true, stdout: '' };
    if (args[0] === 'stash') {
      return { ok: true, stdout: 'cccccccccccccccccccccccccccccccccccccccc\x1fstash@{2}\x1fOn main: [orbit-autostash queue=8842 prompt=5013 origin=recovery]' };
    }
    return { ok: true, stdout: 'src/retry-recovery.js\n' };
  };
  const row = { id: 9900, root_queue_row_id: 8842, authoritative_prompt_number: '5013' };
  const result = inspectRetryRecoveryWork({ projectRoot: root, row, runGit });
  assert.equal(result.action, 'recover_stash');
  assert.equal(result.evidence.ref, 'stash@{2}');
  assert.equal(result.evidence.matchedBy, 'prompt-tag');
});

test('generic recovery stashes require every explicitly declared prompt file', () => {
  const row = {
    authoritative_prompt_number: '5013',
    outcome_paths: JSON.stringify(['src/retry-recovery.js', 'src/routes/queue.js']),
  };
  assert.deepEqual(retryExpectedPaths(row), ['src/retry-recovery.js', 'src/routes/queue.js']);
  const makeGit = files => (_cwd, args) => {
    if (args[0] === 'stash') {
      return { ok: true, stdout: 'dddddddddddddddddddddddddddddddddddddddd\x1fstash@{0}\x1fOn main: recovery: preserve dirty work before shared-worktree phases' };
    }
    return { ok: true, stdout: files.join('\n') };
  };
  assert.equal(findRetryRecoveryStash({ projectRoot: root, row, runGit: makeGit(['src/retry-recovery.js']) }), null);
  const match = findRetryRecoveryStash({
    projectRoot: root,
    row,
    runGit: makeGit(['src/retry-recovery.js', 'src/routes/queue.js', 'tests/retry-recovery-5013.test.js']),
  });
  assert.equal(match?.matchedBy, 'declared-files');
});

test('prompt-mentioned preflight files can identify a generic recovery stash conservatively', () => {
  const row = {
    authoritative_prompt_number: '5013',
    content: 'Update src/retry-recovery.js but leave the rest alone.',
    preflight_json: JSON.stringify({ likelyFiles: ['src/retry-recovery.js', 'src/unmentioned.js'] }),
  };
  assert.deepEqual(retryExpectedPaths(row), ['src/retry-recovery.js']);
});

test('unrelated prompt commits and generic stashes cannot suppress a legitimate retry', () => {
  const runGit = (_cwd, args) => {
    if (args[0] === 'log') {
      return { ok: true, stdout: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\x1f[Orbit] Prompt #15013 — unrelated' };
    }
    if (args[0] === 'stash') {
      return { ok: true, stdout: 'ffffffffffffffffffffffffffffffffffffffff\x1fstash@{0}\x1fOn main: recovery: preserve dirty work before shared-worktree phases' };
    }
    return { ok: true, stdout: 'src/unrelated.js\n' };
  };
  const row = { id: 8842, authoritative_prompt_number: '5013', outcome_paths: '["src/retry-recovery.js"]' };
  assert.equal(findRetryCommit({ projectRoot: root, row, runGit }), null);
  assert.equal(inspectRetryRecoveryWork({ projectRoot: root, row, runGit }).action, 'execute');
});

test('pipeline API and PWA expose retry/recovery lifecycle copy', () => {
  const route = readFileSync(join(root, 'src/routes/queue.js'), 'utf8');
  const api = readFileSync(join(root, 'orbit-mobile/src/services/api.ts'), 'utf8');
  const pipeline = readFileSync(join(root, 'orbit-mobile/src/components/Pipeline.tsx'), 'utf8');
  // The /queue/all feed is built in queue-all-builder.js now; routes/queue.js
  // delegates to it, so the retryRecovery field it serializes moved with the feed.
  // The guarantee is unchanged — the API and the PWA still consume it.
  const builder = readFileSync(join(root, 'src/queue-all-builder.js'), 'utf8');
  assert.match(route, /authoritative_prompt_number/);
  assert.match(builder, /retryRecovery: metadata\?\.retryRecovery \|\| null,/);
  assert.match(api, /retryRecovery\?:/);
  assert.match(pipeline, /Retry \/ recovery attempt/);
  assert.match(pipeline, /Work recovered, not committed/);
  assert.match(pipeline, /Work already present — recover, don't re-run/);
});
