import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createMcpWorkingSessionRegistry } from '../src/mcp-working-session.js';
import { finishMcpWorkingSession } from '../src/mcp-session-finalization.js';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });
function runGit(cwd, args, options = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_(CONFIG|DIR|WORK_TREE|INDEX_FILE)/.test(key)) delete env[key];
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', input: options.input,
    env: { ...env, ...options.env }, timeout: options.timeout });
  return { ...result, ok: result.status === 0, stdout: result.stdout || '', stderr: result.stderr || '' };
}
function git(cwd, args) {
  const result = runGit(cwd, args);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}
async function fixture(t) {
  const root = mkdtempSync(join(scratchRoot, 'finish-7008-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const canonical = join(root, 'canonical'), origin = join(root, 'origin.git'), hooks = join(root, 'hooks');
  mkdirSync(canonical); mkdirSync(hooks);
  git(root, ['init', '--bare', '-b', 'master', origin]);
  git(canonical, ['init', '-b', 'master']);
  git(canonical, ['config', 'user.name', 'Fixture']); git(canonical, ['config', 'user.email', 'fixture@example.invalid']);
  git(canonical, ['config', 'commit.gpgsign', 'false']); git(canonical, ['config', 'core.hooksPath', hooks]);
  writeFileSync(join(canonical, '.gitignore'), '.worktrees/\n.orbit/\n.orbit-session-owner.json\n');
  writeFileSync(join(canonical, 'task.txt'), 'base\n'); writeFileSync(join(canonical, 'other.txt'), 'base\n');
  git(canonical, ['add', '.']); git(canonical, ['commit', '-m', 'base']);
  git(canonical, ['remote', 'add', 'origin', origin]); git(canonical, ['push', '-u', 'origin', 'master']);
  const baseline = git(canonical, ['rev-parse', 'HEAD']);
  const registry = createMcpWorkingSessionRegistry({ storePath: join(root, 'sessions.json') });
  const started = await registry.start({ callerKey: 'owner', projectSlug: 'fixture', taskScope: 'diagnostics', projectRoot: canonical,
    node: { nodeId: 'mac' }, provision: async ({ workspaceId }) => {
      const worktreePath = join(canonical, '.worktrees/sessions', workspaceId), branch = `session/external-agent/${workspaceId}`;
      git(canonical, ['worktree', 'add', '-b', branch, worktreePath, baseline]);
      assert.ok(git(worktreePath, ['ls-files']).includes('task.txt'));
      writeFileSync(join(worktreePath, '.orbit-session-owner.json'), JSON.stringify({ kind: 'external-agent', sessionId: workspaceId, branch }));
      return { worktreePath, branch, baselineCommit: baseline, canonicalRef: 'refs/heads/master' };
    } });
  const cwd = started.record.worktreePath;
  const options = { registry, callerKey: 'owner', nodeId: 'mac', projectSlug: 'fixture',
    project: { path: canonical, gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } },
    handle: started.handle, paths: ['task.txt'], message: '[Fixture] Prompt #1 — diagnostics', runGit };
  return { root, canonical, origin, hooks, cwd, registry, options, baseline,
    preview: extra => finishMcpWorkingSession({ ...options, ...extra }),
    finish: extra => finishMcpWorkingSession({ ...options, mode: 'finish', expectedHead: git(cwd, ['rev-parse', 'HEAD']), ...extra }) };
}

test('owned session commits and publishes across upstream drift while canonical edits and index remain intact', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.canonical, 'upstream.txt'), 'remote drift\n');
  git(f.canonical, ['add', 'upstream.txt']); git(f.canonical, ['commit', '-m', 'upstream']); git(f.canonical, ['push']);
  writeFileSync(join(f.canonical, 'task.txt'), 'operator edit\n');
  writeFileSync(join(f.canonical, 'other.txt'), 'operator staged\n'); git(f.canonical, ['add', 'other.txt']);
  const before = git(f.canonical, ['diff', '--cached']);
  writeFileSync(join(f.cwd, 'task.txt'), 'agent diagnostics\n');
  const preview = await f.preview(); assert.equal(preview.hasChanges, true);
  assert.equal(git(f.cwd, ['rev-parse', 'HEAD']), f.baseline);
  const result = await f.finish({ expectedHead: preview.head }); assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(git(f.origin, ['show', 'master:task.txt']), 'agent diagnostics');
  assert.equal(git(f.origin, ['show', 'master:upstream.txt']), 'remote drift');
  git(f.origin, ['merge-base', '--is-ancestor', result.implementationCommit, 'master']);
  assert.equal(readFileSync(join(f.canonical, 'task.txt'), 'utf8'), 'operator edit\n');
  assert.equal(git(f.canonical, ['diff', '--cached']), before);
  assert.equal(f.registry.attach({ handle: f.options.handle, callerKey: 'owner' }).ok, true);
  assert.equal(result.completionRegistered, false);
});

test('foreign, missing, ended and changed-project handles cannot commit or publish', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.cwd, 'task.txt'), 'new\n');
  for (const change of [{ callerKey: 'foreign' }, { handle: '' }, { nodeId: 'pc' }, { projectSlug: 'other' }, { project: { path: f.root } }]) {
    const result = await f.finish(change); assert.equal(result.ok, false, JSON.stringify(result));
  }
  assert.equal(git(f.cwd, ['rev-parse', 'HEAD']), f.baseline);
  assert.equal(git(f.origin, ['rev-parse', 'master']), f.baseline);
  await f.registry.end({ handle: f.options.handle, callerKey: 'owner', end: async () => ({ ok: true }) });
  assert.equal((await f.finish()).ok, false);
});

test('stale heads and unsafe file selections are refused without staging', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.cwd, 'task.txt'), 'new\n');
  assert.equal((await f.finish({ expectedHead: 'a'.repeat(40) })).reason, 'session_head_changed');
  for (const path of ['../task.txt', '/tmp/foreign', '.git/config', 'COMPLETION_LOG.archive.md', '.orbit/tmp/a', 'node_modules/a', '.orbit-session-owner.json']) {
    assert.equal((await f.finish({ paths: [path] })).ok, false, path);
  }
  assert.equal(git(f.cwd, ['diff', '--cached']), '');
});

test('unrelated staged session edits are preserved and excluded from the task commit', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.cwd, 'other.txt'), 'unrelated\n'); git(f.cwd, ['add', 'other.txt']);
  writeFileSync(join(f.cwd, 'task.txt'), 'task\n');
  const result = await f.finish(); assert.equal(result.reason, 'session_has_uncommitted_changes');
  assert.equal(git(f.cwd, ['show', 'HEAD:other.txt']), 'base');
  assert.equal(git(f.cwd, ['diff', '--cached', '--name-only']), 'other.txt');
  assert.equal(git(f.origin, ['rev-parse', 'master']), f.baseline);
});

test('commit and push hook refusals retain work and never claim publication', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.cwd, 'task.txt'), 'task\n');
  writeFileSync(join(f.hooks, 'pre-commit'), '#!/bin/sh\necho commit-refused >&2\nexit 1\n', { mode: 0o755 });
  assert.equal((await f.finish()).reason, 'session_commit_failed');
  assert.equal(git(f.cwd, ['rev-parse', 'HEAD']), f.baseline);
  rmSync(join(f.hooks, 'pre-commit'));
  writeFileSync(join(f.hooks, 'pre-push'), '#!/bin/sh\necho push-refused >&2\nexit 1\n', { mode: 0o755 });
  const refused = await f.finish(); assert.equal(refused.ok, false);
  assert.equal(git(f.origin, ['rev-parse', 'master']), f.baseline);
  const implementation = git(f.cwd, ['rev-parse', 'HEAD']);
  assert.notEqual(implementation, f.baseline);
  rmSync(join(f.hooks, 'pre-push'));
  const retry = await f.finish(); assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(git(f.cwd, ['rev-parse', 'HEAD']), implementation);
  assert.equal(git(f.origin, ['rev-parse', 'master']), implementation);
});

test('a true upstream conflict preserves the session commit and does not move the publication ref', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.canonical, 'task.txt'), 'upstream conflict\n'); git(f.canonical, ['add', 'task.txt']);
  git(f.canonical, ['commit', '-m', 'upstream conflict']); git(f.canonical, ['push']);
  const remote = git(f.origin, ['rev-parse', 'master']);
  writeFileSync(join(f.cwd, 'task.txt'), 'agent conflict\n');
  const result = await f.finish(); assert.equal(result.reason, 'session_merge_conflict');
  assert.notEqual(result.implementationCommit, f.baseline);
  assert.equal(git(f.origin, ['rev-parse', 'master']), remote);
  assert.equal(git(f.cwd, ['status', '--porcelain']), '');
});

test('upstream contention uses the existing publication retry and retains the exact source commit', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.cwd, 'task.txt'), 'task\n');
  let raced = false;
  const result = await f.finish({ runGit: (cwd, args, options) => {
    if (!raced && args[0] === 'push' && args.includes('--porcelain')) {
      raced = true;
      writeFileSync(join(f.canonical, 'racer.txt'), 'concurrent work\n');
      git(f.canonical, ['add', 'racer.txt']); git(f.canonical, ['commit', '-m', 'concurrent publication']);
      git(f.canonical, ['push']);
    }
    return runGit(cwd, args, options);
  } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.attempts, 2);
  assert.equal(git(f.origin, ['show', 'master:racer.txt']), 'concurrent work');
  git(f.origin, ['merge-base', '--is-ancestor', result.implementationCommit, 'master']);
});


test('failed session push leaves canonical local master untouched', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.cwd, 'task.txt'), 'unpublished');
  const result = await f.finish({ runGit: (cwd, args, options) => args[0] === 'push'
    ? { ok: false, status: 1, stderr: 'remote unavailable', stdout: '' }
    : runGit(cwd, args, options) });
  assert.equal(result.ok, false);
  assert.equal(git(f.canonical, ['rev-parse', 'master']), f.baseline);
  assert.equal(git(f.origin, ['rev-parse', 'master']), f.baseline);
  assert.notEqual(git(f.cwd, ['rev-parse', 'HEAD']), f.baseline);
});

test('commit-only session finish preserves canonical master', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.cwd, 'task.txt'), 'unpublished');
  const result = await f.finish({ project: { path: f.canonical, gitPublish: { mode: 'commit-only' } } });
  assert.equal(result.reason, 'session_publication_requires_push');
  assert.equal(git(f.canonical, ['rev-parse', 'master']), f.baseline);
});
