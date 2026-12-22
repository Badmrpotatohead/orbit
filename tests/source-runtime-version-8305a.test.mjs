import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

import { sourceRuntimeGitState, sourceRuntimeVersion } from '../src/orbit-runtime-version.js';
import { reconcileUpdateLaunch } from '../src/update-launch-outcome.js';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });
const roots = new Set();
test.after(() => { for (const path of roots) rmSync(path, { recursive: true, force: true }); });

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `${command} ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function runner(cwd) {
  return args => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
    return { ok: result.status === 0 && !result.error, stdout: result.stdout || '', stderr: result.stderr || result.error?.message || '' };
  };
}

function scratchClone({ promptCommits = true } = {}) {
  const root = mkdtempSync(join(scratchRoot, 'source-version-8305a-'));
  roots.add(root);
  const seed = join(root, 'seed');
  const remote = join(root, 'origin.git');
  const local = join(root, 'clone');
  mkdirSync(seed);
  run('git', ['init', '-b', 'master'], seed);
  run('git', ['config', 'user.name', 'Orbit Test'], seed);
  run('git', ['config', 'user.email', 'orbit-test@example.invalid'], seed);
  writeFileSync(join(seed, 'fixture.txt'), 'one\n');
  run('git', ['add', '.'], seed);
  run('git', ['commit', '-m', promptCommits ? '[Orbit] Prompt #8304 — fixture' : 'fixture without a prompt number'], seed);
  if (promptCommits) {
    writeFileSync(join(seed, 'fixture.txt'), 'two\n');
    run('git', ['add', '.'], seed);
    run('git', ['commit', '-m', '[Orbit] Prompt #8300a — fixture'], seed);
  }
  run('git', ['clone', '--bare', seed, remote], root);
  run('git', ['clone', remote, local], root);
  return { root, local };
}

test('source version uses the highest numeric prompt in reachable commit subjects and reports git state separately', () => {
  const { local } = scratchClone();
  const git = runner(local);
  const state = sourceRuntimeGitState(local, git);
  assert.deepEqual(state, {
    available: true,
    hash: run('git', ['rev-parse', '--short', 'HEAD'], local),
    ahead: 0,
    behind: 0,
  });
  assert.equal(sourceRuntimeVersion(local, git, '2.100.0'), '2.8304');

  writeFileSync(join(local, 'fixture.txt'), 'three\n');
  run('git', ['add', '.'], local);
  run('git', ['commit', '-m', '[Orbit] Prompt #8305a — fixture'], local);
  const aheadState = sourceRuntimeGitState(local, git);
  assert.equal(sourceRuntimeVersion(local, git, '2.100.0'), '2.8305');
  assert.equal(aheadState.hash, run('git', ['rev-parse', '--short', 'HEAD'], local));
  assert.deepEqual([aheadState.ahead, aheadState.behind], [1, 0]);
});

test('source version bounds a history with more than 1 MB of non-prompt subjects', () => {
  const { local } = scratchClone();
  const actualGit = runner(local);
  const promptQueries = [];
  const git = args => {
    if (args[0] === 'log') promptQueries.push(args);
    return actualGit(args);
  };
  const largeSubject = 'x'.repeat(20_000);
  for (let index = 0; index < 54; index += 1) {
    run('git', ['commit', '--allow-empty', '-m', `${largeSubject} ${index}`], local);
  }
  run('git', ['commit', '--allow-empty', '-m', '[Orbit] Prompt #8310a — latest fixture'], local);
  assert.ok(actualGit(['log', '--format=%s', 'HEAD']).stdout.length > 1_000_000);
  assert.equal(sourceRuntimeVersion(local, git, '2.100.0'), '2.8310');
  assert.deepEqual(promptQueries.at(-1), [
    'log', '-E', '--grep=Prompt #[0-9]', '-n', '500', '--format=%s', 'HEAD',
  ]);
});

test('a repository without prompt commits logs why it uses the package version', () => {
  const { local } = scratchClone({ promptCommits: false });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = message => warnings.push(String(message));
  try {
    const git = runner(local);
    assert.equal(sourceRuntimeVersion(local, git, '2.163.29'), '2.163.29');
  } finally {
    console.warn = originalWarn;
  }
  assert.ok(warnings.some(message => message.includes('No prompt commits found') && message.includes('2.163.29')));
});

test('a failed prompt scan logs the Git error before using the package version', () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = message => warnings.push(String(message));
  try {
    const git = () => ({ ok: false, stdout: '', stderr: 'spawnSync git ENOBUFS' });
    assert.equal(sourceRuntimeVersion('.', git, '2.163.29', { available: true }), '2.163.29');
  } finally {
    console.warn = originalWarn;
  }
  assert.ok(warnings.some(message => message.includes('ENOBUFS') && message.includes('2.163.29')));
});

test('missing Git or origin uses a numeric package fallback and marks git state unavailable', () => {
  const { local } = scratchClone();
  const unavailable = () => ({ ok: false, stdout: '', stderr: 'git unavailable' });
  assert.equal(sourceRuntimeVersion(local, unavailable, '2.163.29'), '2.163.29');
  assert.deepEqual(sourceRuntimeGitState(local, unavailable), { available: false, hash: null, ahead: null, behind: null });

  run('git', ['remote', 'remove', 'origin'], local);
  const noOrigin = sourceRuntimeGitState(local, runner(local));
  assert.equal(noOrigin.available, false);
  assert.ok(noOrigin.hash);
  assert.equal(sourceRuntimeVersion(local, runner(local), '2.163.29'), '2.163.29');
});

test('the sidebar shows one version plus git status only when the checkout differs or git is unavailable', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /id="sidebar-version"/);
  assert.match(dashboard, /id="sidebar-git-state"/);
  const declaration = dashboard.match(/function _sidebarGitStatePresentation\(git\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(declaration, 'sidebar git-state formatter exists');
  const context = vm.createContext({});
  vm.runInContext(`${declaration}\nthis.format = _sidebarGitStatePresentation;`, context);
  assert.deepEqual(JSON.parse(JSON.stringify(context.format({ available: true, hash: 'abc1234', ahead: 0, behind: 0 }))), { visible: false, text: '' });
  assert.deepEqual(JSON.parse(JSON.stringify(context.format({ available: true, hash: 'abc1234', ahead: 2, behind: 0 }))), { visible: true, text: 'abc1234 · ahead 2, behind 0' });
  assert.deepEqual(JSON.parse(JSON.stringify(context.format({ available: false, hash: 'abc1234', ahead: null, behind: null }))), { visible: true, text: 'abc1234 · origin/master unavailable' });
  assert.deepEqual(JSON.parse(JSON.stringify(context.format({ available: false, hash: null, ahead: null, behind: null }))), { visible: true, text: 'Git state unavailable' });
  assert.match(dashboard, /state\.gitState = vData\.gitState/);
});

test('launch notice compares numeric versions and renders an update without undefined', () => {
  const dom = new JSDOM('<body></body>');
  const context = vm.createContext({
    document: dom.window.document,
    console,
    setTimeout: () => 1,
    clearTimeout() {},
    localStorage: { getItem: () => null },
    navigator: { platform: 'Win32' },
    state: { settings: {}, version: '2.8304' },
  });
  context.window = context;
  vm.runInContext(readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8'), context);
  const result = reconcileUpdateLaunch({ lastRunVersion: '2.8298' }, '2.8304');
  assert.equal(result.notice.kind, 'updated');
  context.updatesRenderLaunchNotice({ launchNotice: result.notice, currentVersion: '2.8304' });
  const text = dom.window.document.getElementById('orbit-update-launch-notice').textContent;
  assert.match(text, /Updated to 2\.8304/);
  assert.doesNotMatch(text, /down from|undefined/);
  assert.equal(context._updatesLaunchNoticeHtml({ launchNotice: { kind: 'updated', currentVersion: 'git label' } }), '');
});
