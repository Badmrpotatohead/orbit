import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { checkShipPreflight, parseShipPorcelain } from '../src/ship-preflight.js';

function queuedGit(results) {
  const calls = [];
  return {
    calls,
    runGit: async (args, label) => {
      calls.push({ args, label });
      return results.shift();
    },
  };
}

test('clean status proceeds after one canonical check', async () => {
  const git = queuedGit([{ code: 0, stdout: '' }]);
  const result = await checkShipPreflight({ runGit: git.runGit });
  assert.equal(result.ok, true);
  assert.equal(result.checks, 1);
  assert.deepEqual(git.calls[0].args, ['status', '--porcelain=v1', '-z', '--ignore-submodules=all']);
});

test('transient dirty first read is re-verified and proceeds when clean', async () => {
  const git = queuedGit([
    { code: 0, stdout: ' M package.json\0' },
    { code: 0, stdout: '' },
  ]);
  const result = await checkShipPreflight({ runGit: git.runGit });
  assert.equal(result.ok, true);
  assert.equal(result.transientDirty, true);
  assert.equal(git.calls.length, 2);
});

test('completion-log variants do not block Dispatch preflight but real paths still do', async () => {
  let originCalls = 0;
  const completionOnly = queuedGit([{ code: 0, stdout: ' M COMPLETION_LOG.md\0 M COMPLETION_LOG.Builder.archive.md\0' }]);
  const allowed = await checkShipPreflight({
    runGit: completionOnly.runGit,
    cwd: '/tmp/does-not-matter',
    originSync: async () => { originCalls += 1; return { ok: true, kind: 'in-sync' }; },
  });
  assert.equal(allowed.ok, true);
  assert.deepEqual(allowed.ignoredPaths, ['COMPLETION_LOG.md', 'COMPLETION_LOG.Builder.archive.md']);
  assert.equal(originCalls, 1);

  const mixed = queuedGit([
    { code: 0, stdout: ' M COMPLETION_LOG.md\0 M package.json\0' },
    { code: 0, stdout: ' M COMPLETION_LOG.Builder.md\0 M package.json\0' },
  ]);
  const blocked = await checkShipPreflight({ runGit: mixed.runGit });
  assert.equal(blocked.kind, 'dirty');
  assert.deepEqual(blocked.paths, ['package.json']);
});

test('second dirty read is authoritative and returns actual bounded paths', async () => {
  const git = queuedGit([
    { code: 0, stdout: ' M stale.txt\0' },
    { code: 0, stdout: ' M package.json\0?? android/app/build.gradle\0' },
  ]);
  const result = await checkShipPreflight({ runGit: git.runGit });
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'dirty');
  assert.deepEqual(result.paths, ['package.json', 'android/app/build.gradle']);
  assert.match(result.error, /Git reported 2 changed paths: package\.json, android\/app\/build\.gradle\./);
  assert.doesNotMatch(result.error, /stash/i);
});

test('git command failures are explicit and never treated as dirty', async () => {
  const firstFailure = queuedGit([{ code: 128, stdout: '', stderr: 'not a repository' }]);
  const firstResult = await checkShipPreflight({ runGit: firstFailure.runGit });
  assert.equal(firstResult.kind, 'git-error');
  assert.match(firstResult.error, /Unable to verify/);
  assert.equal(firstResult.paths, undefined);

  const secondFailure = queuedGit([
    { code: 0, stdout: ' M package.json\0' },
    { code: 128, stdout: '', stderr: 'lock failure' },
  ]);
  const secondResult = await checkShipPreflight({ runGit: secondFailure.runGit });
  assert.equal(secondResult.kind, 'git-error');
  assert.match(secondResult.error, /Unable to re-verify/);
});

test('porcelain evidence is sanitized and bounded', () => {
  const result = parseShipPorcelain(' M safe\nforged.txt\0?? second.txt\0?? third.txt\0', 2);
  assert.deepEqual(result.paths, ['safe?forged.txt', 'second.txt']);
  assert.equal(result.totalPaths, 3);
  assert.equal(result.truncated, true);
});

test('legacy Mobile Builds ship modal is unreachable after the Dispatch cutover', async () => {
  const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const mobileStart = dashboard.indexOf('async function loadPdMobileBuildsContent');
  const mobileEnd = dashboard.indexOf('\nfunction _mbOpenExternal', mobileStart);
  const reachableMobileRenderer = dashboard.slice(mobileStart, dashboard.indexOf('\n  return;', mobileStart));
  const dispatchStart = dashboard.indexOf('function _pbRenderBuilds');
  const dispatchEnd = dashboard.indexOf('\nconst _PB_LOG_STYLE', dispatchStart);
  const dispatchRenderer = dashboard.slice(dispatchStart, dispatchEnd);

  assert.ok(mobileStart >= 0 && mobileEnd > mobileStart);
  assert.match(reachableMobileRenderer, /data-mobile-builds-mode="history-only"/);
  assert.doesNotMatch(reachableMobileRenderer, /mbOpenShipModal|Ship \/ Upload|method:\s*'POST'/);
  assert.doesNotMatch(dispatchRenderer, /mbOpenShipModal|Review mobile ship|Ship mobile/);
  assert.equal((dashboard.match(/async function mbOpenShipModal\(/g) || []).length, 1);
  assert.equal((dashboard.match(/fetch\(`\/api\/projects\/\$\{slug\}\/ship-preflight`\)/g) || []).length, 1);
  assert.match(dashboard, /id="ship-submit-btn"[^>]*disabled/);
});
