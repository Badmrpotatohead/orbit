// #8542: a direct session that binds #N and then adds another #N commit must
// have a way to publish. Before this, the gate told it to bind the new commit
// and git:claim refused to rebind, so the number was dead (#8537 → #8539).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import Database from './helpers/sqlite.mjs';
import { ensurePromptNumberAssignmentSchema } from '../src/prompt-number-block-leases.js';
import { validatePromptNumberPush } from '../src/prompt-number-push-gate.js';
import { runPromptNumberClaim } from '../scripts/prompt-number-claim.mjs';
import { gitCommitContains, runPromptNumberPrePushGate } from '../scripts/prompt-number-pre-push-gate.mjs';

const subject = number => `[Orbit] Prompt #${number} — series work`;
const c1 = '1'.repeat(40);
const c2 = '2'.repeat(40);
const other = '9'.repeat(40);
const directClaim = (overrides = {}) => ({
  assignment_id: 'direct-8537', project: 'orbit', assigned_number: 8537, canonical_number: 8537,
  source_node_id: 'pc-node', request_key: 'git-claim:direct', queue_row_id: null, state: 'assigned',
  ...overrides,
});
// c2 is a child of c1; nothing else is related.
const contains = (descendant, ancestor) => descendant === c2 && ancestor === c1;

for (const state of ['assigned', 'orphaned']) {
  test(`#8542 a tip binding authorizes its earlier same-number commits (${state})`, () => {
    const failures = validatePromptNumberPush({
      commits: [{ hash: c2, subject: subject(8537) }, { hash: c1, subject: subject(8537) }],
      assignments: [directClaim({ state, bound_commit_hash: c2 })],
      commitContains: contains,
    });
    assert.deepEqual(failures, []);
  });

  test(`#8542 a commit after the binding is told to move the binding forward (${state})`, () => {
    const failures = validatePromptNumberPush({
      commits: [{ hash: c2, subject: subject(8537) }, { hash: c1, subject: subject(8537) }],
      assignments: [directClaim({ state, bound_commit_hash: c1 })],
      commitContains: contains,
    });
    assert.equal(failures.length, 1);
    assert.equal(failures[0].kind, 'bound-to-earlier-commit');
    assert.match(failures[0].message, new RegExp(`--number 8537 --bind-commit ${c2}`));
  });

  test(`#8542 unrelated work under a bound number is told to claim a fresh number (${state})`, () => {
    const failures = validatePromptNumberPush({
      commits: [{ hash: other, subject: subject(8537) }],
      assignments: [directClaim({ state, bound_commit_hash: c1 })],
      commitContains: contains,
    });
    assert.equal(failures.length, 1);
    assert.equal(failures[0].kind, 'bound-to-other-work');
    assert.match(failures[0].message, /not this work\. Claim a fresh number/);
    assert.doesNotMatch(failures[0].message, /--bind-commit/, 'never prescribe a rebind git:claim would refuse');
  });
}

test('#8542 without ancestry evidence a non-bound commit is still refused', () => {
  const failures = validatePromptNumberPush({
    commits: [{ hash: c1, subject: subject(8537) }],
    assignments: [directClaim({ state: 'orphaned', bound_commit_hash: c2 })],
  });
  assert.equal(failures.length, 1);
});

const root = join(process.cwd(), '.orbit', 'tmp', `prompt-number-series-${randomUUID()}`);
const repo = join(root, 'repo');
const remote = join(root, 'remote.git');
const dbPath = join(root, 'queue.db');
mkdirSync(repo, { recursive: true });
test.after(() => rmSync(root, { recursive: true, force: true }));

function git(args, cwd = repo) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return String(result.stdout || '').trim();
}
function commit(file, message) {
  writeFileSync(join(repo, file), `${file}\n`);
  git(['add', file]);
  git(['commit', '-q', '-m', message]);
  return git(['rev-parse', 'HEAD']);
}
const claim = number => hash => runPromptNumberClaim({
  argv: ['--project', 'orbit', '--number', String(number), '--bind-commit', hash, '--db', dbPath],
  DatabaseImpl: Database,
  gitExec: args => git(args),
  writeOutput: () => {},
});
async function prePush(localSha) {
  const output = [];
  const status = await runPromptNumberPrePushGate({
    refs: [`refs/heads/master ${localSha} refs/heads/master ${'0'.repeat(40)}`],
    collectPushedCommits: () => git(['rev-list', localSha, '--not', '--remotes=origin']).split(/\r?\n/).filter(Boolean)
      .map(hash => ({ hash, subject: git(['show', '-s', '--format=%s', hash]) })),
    dbPath,
    loadDatabase: async () => Database,
    gitExec: args => (args[0] === 'branch' ? 'master' : git(args)),
    repoPath: repo,
    findPatchEquivalentPairs: async () => new Set(),
    writeError: line => output.push(line),
  });
  return { status, output: output.join('\n') };
}

test('#8542 replays the #8537 deadlock end to end and publishes the series', async () => {
  git(['init', '-q', '--bare', remote], root);
  for (const args of [
    ['init', '-q', '-b', 'master'],
    ['config', 'user.email', 'orbit-test@example.invalid'],
    ['config', 'user.name', 'Orbit Test'],
    ['remote', 'add', 'origin', remote],
  ]) git(args);
  commit('base.txt', 'base');
  git(['push', '-q', 'origin', 'master']);

  // The incident row: a direct claim, bound, then orphaned by older recovery.
  const first = commit('recap.txt', subject(8537));
  const setup = new Database(dbPath);
  ensurePromptNumberAssignmentSchema(setup);
  setup.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, status TEXT, metadata TEXT)');
  setup.prepare(`
    INSERT INTO prompt_number_assignments
      (assignment_id, project, assigned_number, canonical_number, authority_node_id, source_node_id,
       request_key, state, created_at, orphaned_at, orphan_reason, bound_commit_hash, bound_commit_provenance)
    VALUES ('direct-8537', 'orbit', 8537, 8537, 'pc-node', 'pc-node', 'git-claim:direct', 'orphaned',
            '2026-11-16T14:31:57.475Z', '2026-11-16T15:20:50.079Z',
            'startup recovery found no queue row carrying this assignment id', ?, 'operator:git:claim --bind-commit')
  `).run(first);
  setup.close();
  const second = commit('grok.txt', subject(8537));
  assert.equal(gitCommitContains(repo, second, first), true);
  assert.equal(gitCommitContains(repo, first, second), false);

  const blocked = await prePush(second);
  assert.equal(blocked.status, 1);
  assert.match(blocked.output, new RegExp(`--number 8537 --bind-commit ${second}`));

  // The remedy the gate names now succeeds instead of "refusing to rebind".
  const moved = claim(8537)(second);
  assert.equal(moved.boundCommitHash, second);
  assert.equal(moved.state, 'assigned');
  assert.match(moved.boundCommitProvenance, new RegExp(`moved forward from ${first}`));
  assert.match(moved.boundCommitProvenance, /cleared orphan/);

  assert.deepEqual(await prePush(second), { status: 0, output: '' });
  git(['push', '-q', 'origin', 'master']);

  // Published history keeps its binding: follow-up work needs its own number.
  const third = commit('later.txt', subject(8537));
  assert.throws(() => claim(8537)(third), /already published .*Claim a fresh number/);
  // A commit that does not follow the binding is never rebound onto it.
  git(['checkout', '-q', '-b', 'side', 'HEAD~2']);
  const side = commit('side.txt', subject(8537));
  assert.throws(() => claim(8537)(side), /does not follow; refusing to rebind/);
  assert.equal(claim(8537)(second).boundCommitHash, second, 'rebinding the same commit stays a no-op');
});
