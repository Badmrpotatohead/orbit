import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script, runInNewContext } from 'node:vm';
import { seedGit as git, sanitizeGitEnv } from './helpers/git.mjs';
import { runGitInWorker, resetGitExecutorForTests } from '../src/git-executor.js';
import { createGitTabUpdates, updateGitTab, publicGitUpdate } from '../src/git-tab-update.js';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-update-'));
  const remote = join(root, 'remote'); const local = join(root, 'local');
  mkdirSync(remote); git(remote, ['init', '-b', 'main']);
  git(remote, ['config', 'user.name', 'Test']); git(remote, ['config', 'user.email', 'test@example.com']);
  git(remote, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(remote, 'file.txt'), 'first\nbase\nlast\n');
  git(remote, ['add', '.']); git(remote, ['commit', '-m', 'base']);
  git(root, ['clone', remote, local]);
  git(local, ['config', 'user.name', 'Test']); git(local, ['config', 'user.email', 'test@example.com']);
  git(local, ['config', 'core.autocrlf', 'false']);
  git(local, ['config', 'core.hooksPath', join(root, 'empty-hooks')]);
  t.after(async () => { await resetGitExecutorForTests(); rmSync(root, { recursive: true, force: true }); });
  const calls = [];
  const execute = async (args, input) => {
    calls.push({ args, input });
    return runGitInWorker(local, args, { waitForExit: true, input, lane: 'interactive',
      env: sanitizeGitEnv(process.env, { GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no' }) });
  };
  const publish = (file, content) => {
    writeFileSync(join(remote, file), content); git(remote, ['add', '.']); git(remote, ['commit', '-m', 'update']);
  };
  return { root, remote, local, execute, calls, publish };
}

test('slow pull remains in progress past the former 45000ms budget, then succeeds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const updates = createGitTabUpdates();
  const operation = updates.start('/fake-slow', { branch: 'main', execute: async args => {
    if (args[0] === 'merge') await new Promise(resolve => setTimeout(resolve, 60000));
    return { status: 0, stdout: '' };
  } });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  t.mock.timers.tick(45001);
  assert.equal(operation.state, 'running');
  assert.equal(updates.start('/fake-slow'), operation, 'duplicate click shares the update');
  assert.equal(publicGitUpdate(operation).done, undefined);
  t.mock.timers.tick(15000);
  await operation.done;
  assert.equal(operation.state, 'succeeded');
});

test('dirty tracked and staged files are restored; an unrelated large untracked folder is untouched', async t => {
  const f = fixture(t);
  f.publish('new.txt', 'incoming\n');
  writeFileSync(join(f.local, 'file.txt'), 'my saved work\n'); git(f.local, ['add', 'file.txt']);
  mkdirSync(join(f.local, 'Video')); writeFileSync(join(f.local, 'Video', 'large.bin'), Buffer.alloc(8 * 1024 * 1024, 17));
  const before = statSync(join(f.local, 'Video', 'large.bin'));
  const result = await updateGitTab({ cwd: f.local, branch: 'main', execute: f.execute });
  assert.equal(result.ok, true, result.details);
  assert.equal(readFileSync(join(f.local, 'file.txt'), 'utf8'), 'my saved work\n');
  assert.equal(readFileSync(join(f.local, 'new.txt'), 'utf8'), 'incoming\n');
  assert.equal(git(f.local, ['diff', '--cached', '--name-only']), 'file.txt');
  assert.equal(statSync(join(f.local, 'Video', 'large.bin')).mtimeMs, before.mtimeMs);
  const stash = f.calls.find(call => call.args[0] === 'stash' && call.args[1] === 'push');
  assert.equal(stash.input, undefined);
  assert.equal(stash.args.includes('--all'), false);
  assert.equal(stash.args.includes('--include-untracked'), false);
  assert.equal(git(f.local, ['stash', 'list']), '');
  assert.equal(f.calls.some(call => call.args.includes('push') && !call.args.includes('stash')), false);
});

test('restoration conflict preserves the incoming version and exact local snapshot', async t => {
  const f = fixture(t); f.publish('file.txt', 'incoming version\n');
  writeFileSync(join(f.local, 'file.txt'), 'local version\n');
  const result = await updateGitTab({ cwd: f.local, branch: 'main', execute: f.execute });
  assert.equal(result.ok, false);
  assert.match(result.message, /safely saved/);
  assert.match(result.savedSha, /^[a-f0-9]{40,64}$/);
  assert.equal(git(f.local, ['show', `${result.savedSha}:file.txt`]), 'local version');
  assert.equal(git(f.local, ['show', 'HEAD:file.txt']), 'incoming version');
  assert.match(git(f.local, ['stash', 'list', '--format=%H']), new RegExp(result.savedSha));
});

test('only colliding untracked and ignored files are saved, including directory collisions and literal filenames', async t => {
  const f = fixture(t);
  mkdirSync(join(f.remote, 'folder'));
  writeFileSync(join(f.remote, 'folder', 'incoming.txt'), 'remote folder\n');
  writeFileSync(join(f.remote, '[model].bin'), 'remote model\n');
  f.publish('ignored.bin', 'remote ignored\n');
  writeFileSync(join(f.local, 'folder'), 'local file at incoming directory\n');
  writeFileSync(join(f.local, '[model].bin'), 'local model\n');
  writeFileSync(join(f.local, '.git', 'info', 'exclude'), 'ignored.bin\n');
  writeFileSync(join(f.local, 'ignored.bin'), 'local ignored\n');
  writeFileSync(join(f.local, 'unrelated.bin'), 'keep me\n');
  const result = await updateGitTab({ cwd: f.local, branch: 'main', execute: f.execute });
  assert.equal(result.ok, false);
  assert.equal(git(f.local, ['show', `${result.savedSha}^3:folder`]), 'local file at incoming directory');
  assert.equal(git(f.local, ['show', `${result.savedSha}^3:[model].bin`]), 'local model');
  assert.equal(git(f.local, ['show', `${result.savedSha}^3:ignored.bin`]), 'local ignored');
  assert.equal(readFileSync(join(f.local, 'unrelated.bin'), 'utf8'), 'keep me\n');
  assert.equal(readFileSync(join(f.local, 'folder', 'incoming.txt'), 'utf8'), 'remote folder\n');
  assert.doesNotMatch(f.calls.find(call => call.args.includes('--pathspec-from-file=-')).input, /unrelated/);
});

test('staged rename and binary edits survive the update byte for byte', async t => {
  const f = fixture(t); f.publish('new.txt', 'incoming\n');
  git(f.local, ['mv', 'file.txt', 'renamed.txt']);
  const binary = Buffer.from([0, 255, 128, 13, 10, 11]);
  writeFileSync(join(f.local, 'renamed.txt'), binary);
  const result = await updateGitTab({ cwd: f.local, branch: 'main', execute: f.execute });
  assert.equal(result.ok, true, result.details);
  assert.deepEqual(readFileSync(join(f.local, 'renamed.txt')), binary);
  assert.match(git(f.local, ['diff', '--cached', '--name-status']), /R\d+\s+file.txt\s+renamed.txt/);
});

test('failed merge puts saved changes back when the index is clean and retains the snapshot', async t => {
  const f = fixture(t); f.publish('new.txt', 'incoming\n');
  writeFileSync(join(f.local, 'file.txt'), 'local work\n');
  const result = await updateGitTab({ cwd: f.local, branch: 'main', execute: (args, input) =>
    args[0] === 'merge' ? { status: 1, stderr: 'simulated merge refusal' } : f.execute(args, input) });
  assert.equal(result.ok, false);
  assert.equal(result.restored, true);
  assert.equal(readFileSync(join(f.local, 'file.txt'), 'utf8'), 'local work\n');
  assert.equal(git(f.local, ['show', `${result.savedSha}:file.txt`]), 'local work');
});

test('tracked work is put back even when an incoming untracked collision needs review', async t => {
  const f = fixture(t); f.publish('incoming.txt', 'remote version\n');
  writeFileSync(join(f.local, 'file.txt'), 'tracked local work\n');
  writeFileSync(join(f.local, 'incoming.txt'), 'untracked local work\n');
  const result = await updateGitTab({ cwd: f.local, branch: 'main', execute: f.execute });
  assert.equal(result.ok, false);
  assert.equal(result.savedShas.length, 2);
  assert.equal(readFileSync(join(f.local, 'file.txt'), 'utf8'), 'tracked local work\n');
  assert.equal(readFileSync(join(f.local, 'incoming.txt'), 'utf8'), 'remote version\n');
  assert.equal(git(f.local, ['show', `${result.savedSha}^3:incoming.txt`]), 'untracked local work');
  assert.equal(git(f.local, ['stash', 'list', '--format=%H']).split('\n').length, 2);
});

test('LFS-style slow checkout waits for the filter exit beyond the old budget', async t => {
  const f = fixture(t);
  const filter = join(f.root, 'slow.cjs');
  writeFileSync(filter, "let data=[];process.stdin.on('data',b=>data.push(b));process.stdin.on('end',()=>setTimeout(()=>process.stdout.write(Buffer.concat(data)),46000));");
  git(f.local, ['config', 'filter.slow.smudge', `node "${filter.replaceAll('\\', '/')}"`]);
  git(f.local, ['config', 'filter.slow.required', 'true']);
  git(f.local, ['config', 'filter.slow.clean', 'cat']);
  writeFileSync(join(f.remote, '.gitattributes'), '*.model filter=slow\n');
  f.publish('creature.model', 'model contents\n');
  const updates = createGitTabUpdates();
  const operation = updates.start(f.local, { branch: 'main', execute: f.execute });
  await new Promise(resolve => setTimeout(resolve, 45500));
  assert.equal(operation.state, 'running');
  assert.match(operation.message, /Updating/);
  await operation.done;
  assert.equal(operation.state, 'succeeded', operation.details);
  assert.equal(readFileSync(join(f.local, 'creature.model'), 'utf8'), 'model contents\n');
});

test('real LFS checkout with a large unrelated folder restores local work', async t => {
  const f = fixture(t);
  git(f.remote, ['lfs', 'install', '--local']);
  git(f.remote, ['lfs', 'track', '*.model']);
  f.publish('real.model', 'actual LFS model payload\n');
  // Share the local object store, keeping the fixture independent of a hosted LFS service.
  git(f.local, ['lfs', 'install', '--local']);
  git(f.local, ['config', 'lfs.storage', join(f.remote, '.git', 'lfs')]);
  mkdirSync(join(f.local, 'Video')); writeFileSync(join(f.local, 'Video', 'clip.bin'), Buffer.alloc(8 * 1024 * 1024, 23));
  writeFileSync(join(f.local, 'file.txt'), 'my local edit\n');
  const result = await updateGitTab({ cwd: f.local, branch: 'main', execute: f.execute });
  assert.equal(result.ok, true, result.details);
  assert.equal(readFileSync(join(f.local, 'real.model'), 'utf8'), 'actual LFS model payload\n');
  assert.equal(readFileSync(join(f.local, 'file.txt'), 'utf8'), 'my local edit\n');
  assert.equal(statSync(join(f.local, 'Video', 'clip.bin')).size, 8 * 1024 * 1024);
});

test('dashboard scripts parse and busy view excludes every file count and Advanced panel', () => {
  const scripts = [...dashboard.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)]
    .filter(match => !/\bsrc=|type=["'](?:module|application\/)/.test(match[1]));
  for (const script of scripts) new Script(script[2]);
  const start = dashboard.indexOf("  if (gs.update?.state === 'running') {");
  const end = dashboard.indexOf('  if (!s) return;', start);
  const root = {};
  runInNewContext(dashboard.slice(start, end).replace('    return;', ''), {
    el: root, gs: { update: { state: 'running', message: 'Updating… applying files' } }, domId: 'test', esc: text => text,
  });
  assert.match(root.innerHTML, /role="status"/);
  assert.doesNotMatch(root.innerHTML, /Advanced|dirty|unstaged|Changed Files|500/);
  const template = dashboard.slice(dashboard.indexOf('  el.innerHTML = `<div class="pw-git-surface', dashboard.indexOf('  const gitFooterActions =')));
  assert.ok(template.indexOf('<summary>Advanced</summary>') < template.indexOf('Changed Files'));
  assert.match(template, />Back up<\/button>/);
});
