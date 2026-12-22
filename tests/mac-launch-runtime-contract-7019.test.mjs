import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import toml from '@iarna/toml';
import { prepareAgentBrowserRuntime } from '../src/agent-browser-runtime.js';
import { prepareLinkedWorktreeGitPolicy, resolveLinkedWorktreeGitBoundary, writeGitMetadataProbe, nodeRuntimePath } from '../src/linked-worktree-git-boundary.js';
import { classifyNativeHarnessCanaryFailure, runNativeHarnessCanaryAsync } from '../src/native-harness-runners.js';
import { git, sanitizeGitEnv } from './helpers/git.mjs';

const run = promisify(execFile);

function fixture(t, external) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-launch-7019-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'); mkdirSync(repo);
  git(repo, ['init', '-q']); writeFileSync(join(repo, 'seed'), 'seed'); git(repo, ['add', 'seed']);
  git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@orbit.invalid', 'commit', '-qm', 'seed']);
  const worktree = join(external ? join(root, '.orbit-worktrees') : join(repo, '.worktrees'), 'dependency-pool', 'slot-1');
  git(repo, ['worktree', 'add', '-q', '-b', 'run/q7019', worktree, 'HEAD']);
  git(repo, ['worktree', 'add', '-q', '-b', 'run/q7020', join(root, 'sibling'), 'HEAD']);
  return { root, repo, worktree, boundary: resolveLinkedWorktreeGitBoundary({ repositoryRoot: repo, worktreePath: worktree, queueRowId: 7019 }) };
}

for (const external of [false, true]) {
  test(`#7019 runtime dependencies reach every Mac sandbox adapter (${external ? 'external' : 'legacy'})`, async t => {
    const f = fixture(t, external);
    const records = join(f.root, 'run-commit-records'); mkdirSync(records);
    const hook = join(records, 'commit-msg');
    writeFileSync(hook, '#!/bin/sh\nexec "$ORBIT_AGENT_HOST_NODE" "$ORBIT_AGENT_HOST_HELPER" hook commit-message "$1"\n');
    const runtime = prepareAgentBrowserRuntime({ executionRoot: f.worktree, queueRowId: 7019, inheritedNodeOptions: '',
      hostHooks: { 'commit-message': { command: nodeRuntimePath(), args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(join(records, 'hook-called'))}, 'ok')`], messageRoots: [f.worktree] } } });
    t.after(() => runtime.close('test'));
    await runtime.ready();
    assert.ok(Array.isArray(runtime.readOnlyDirs), 'The injected runtime must own its readable dependency roots');
    const preload = runtime.env.NODE_OPTIONS.match(/--require="([^"]+)"/)[1];
    for (const path of [preload, runtime.env.ORBIT_AGENT_BROWSER_HELPER, runtime.env.ORBIT_AGENT_HOST_HELPER].filter(Boolean)) {
      assert.ok(runtime.readOnlyDirs.map(p => p.replaceAll('\\', '/')).includes(dirname(path).replaceAll('\\', '/')), `injected dependency has no read grant: ${path}`);
    }
    for (const runner of ['grok', 'codex', 'claude']) {
      const policy = prepareLinkedWorktreeGitPolicy({ boundary: f.boundary, runner, platform: 'darwin', queueRowId: 7019,
        supplementalReadOnlyDirs: runtime.readOnlyDirs, supplementalReadWriteDirs: [records] });
      try {
        let read, write;
        if (runner === 'claude') {
          const settings = JSON.parse(policy.args[1]);
          assert.equal(settings.sandbox.network?.allowLocalBinding, true, 'Mac run hooks must reach the existing TCP run host and local verification services');
          read = settings.sandbox.filesystem.allowRead;
          write = settings.sandbox.filesystem.allowWrite;
          assert.ok(settings.sandbox.filesystem.denyRead.includes(f.boundary.siblingGitDirs[0]));
          assert.ok(read.includes(records), 'Claude must be able to read explicitly writable hook/receipt paths');
          assert.ok(write.includes(f.boundary.commonDir), 'Claude publication needs FETCH_HEAD and remote ref writes, as Codex/Grok do');
          assert.ok(write.includes(f.boundary.gitDir), 'Claude publication needs its registered Git directory');
        } else if (runner === 'grok') {
          const settings = Object.values(toml.parse(readFileSync(join(f.worktree, '.grok', 'sandbox.toml'), 'utf8')).profiles)[0];
          read = settings.read_only; write = settings.read_write;
          assert.ok(settings.deny.includes(f.boundary.siblingGitDirs[0].replaceAll('\\', '/')));
        } else {
          const settings = toml.parse(policy.args.find(arg => arg.startsWith('permissions.orbit_linked_git='))).permissions.orbit_linked_git;
          read = Object.keys(settings.filesystem).filter(path => settings.filesystem[path] === 'read');
          write = Object.keys(settings.filesystem).filter(path => settings.filesystem[path] === 'write');
          assert.equal(settings.filesystem[f.boundary.siblingGitDirs[0].replaceAll('\\', '/')], 'deny');
        }
        for (const dir of runtime.readOnlyDirs) {
          assert.ok(read.map(p => p.replaceAll('\\', '/')).includes(dir.replaceAll('\\', '/')), `${runner} cannot read its injected runtime ${dir}`);
          assert.ok(!write.map(p => p.replaceAll('\\', '/')).includes(dir.replaceAll('\\', '/')), `${runner} may not write application runtime ${dir}`);
        }
      } finally { policy.cleanup(); }
    }
    // Use the installed native sandbox, a cold guard and the real runtime env,
    // not the old fixture's hand-written permissive sandbox profile.
    if (process.platform === 'darwin') {
      const codex = ['/opt/homebrew/bin/codex', '/usr/local/bin/codex'].find(existsSync);
      assert.ok(codex, 'Installed Codex sandbox required on the development Mac');
      const policy = prepareLinkedWorktreeGitPolicy({ boundary: f.boundary, runner: 'codex', queueRowId: 7019, supplementalReadOnlyDirs: runtime.readOnlyDirs, supplementalReadWriteDirs: [records] });
      const probe = writeGitMetadataProbe({ boundary: f.boundary, queueRowId: 7019 });
      try {
        const env = { ...sanitizeGitEnv(), ...runtime.env, ORBIT_RUN_COMMIT_MSG_HOOK: hook, ORBIT_RUN_PROMPT_NUMBER: '7019' };
        for (const key of Object.keys(env)) if (key.startsWith('ORBIT_TEST_PROCESS_')) delete env[key];
        const result = await run(codex, ['sandbox', ...policy.args, '-P', 'orbit_linked_git', '-C', f.worktree, '--', probe.runtimePath, probe.scriptPath], {
          cwd: f.worktree, env, encoding: 'utf8',
        });
        assert.equal(readFileSync(join(records, 'hook-called'), 'utf8'), 'ok', 'the sandboxed probe must call the pinned run host hook');
        assert.equal(readFileSync(probe.markerPath, 'utf8'), 'ok');
        assert.ok(!existsSync(join(f.boundary.gitDir, 'index.lock')));
      } finally {
        policy.cleanup(); rmSync(probe.scriptPath, { force: true }); rmSync(probe.markerPath, { force: true }); rmSync(probe.runtimeDir, { recursive: true, force: true });
      }
    }
  });
}

test('#7019 queued launch consumes the runtime dependency authority without runner-specific exclusions', () => {
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const policy = source.slice(source.indexOf('_linkedGitPolicy = prepareLinkedWorktreeGitPolicy('), source.indexOf("if (probeRunner === 'grok' && args.includes('--sandbox'))"));
  assert.match(policy, /supplementalReadOnlyDirs:[\s\S]*_agentBrowserRuntime\.readOnlyDirs/);
  assert.doesNotMatch(policy, /\['grok', 'codex'\]\.includes/);
});

test('#7019 a preload failure is preserved as runtime evidence before any Git diagnosis', async t => {
  const f = fixture(t, true);
  const script = join(f.worktree, 'never-ran.cjs');
  const marker = join(f.worktree, 'never-created.ok');
  writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ok')`);
  const result = await runNativeHarnessCanaryAsync({ executablePath: process.execPath, args: [script], cwd: f.worktree,
    env: { ...sanitizeGitEnv(), ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: `--require="${join(f.root, 'unreadable', 'agent-browser-preload.cjs')}"` },
    gitMetadataProbe: { scriptPath: script, markerPath: marker } });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'runner-runtime-load-failed');
  assert.match(result.reason, /Git access was not tested/);
  assert.match(result.output, /agent-browser-preload\.cjs/);
  assert.equal(existsSync(marker), false);
  assert.equal(classifyNativeHarnessCanaryFailure('/bin/sh: /home/operator/.orbit/run-commit-records/q1520-run-test/hooks/commit-msg: Operation not permitted')?.status, 'runner-runtime-load-failed');
  for (const output of ['managed process guard is not active', 'process ownership inventory unavailable (EPERM)']) {
    assert.equal(classifyNativeHarnessCanaryFailure(output)?.status, 'runner-runtime-load-failed');
  }
  assert.equal(classifyNativeHarnessCanaryFailure('fatal: cannot open .git/index.lock: Permission denied'), null);
});


test('#7019 failed probe without write-denial evidence stays unknown at the queue publisher', async t => {
  const f = fixture(t, true);
  const canary = await runNativeHarnessCanaryAsync({ executablePath: process.execPath,
    args: ['-e', 'console.error("UNEXPECTED_PROBE_FAILURE");process.exit(1)'], cwd: f.worktree,
    env: { ...sanitizeGitEnv(), ELECTRON_RUN_AS_NODE: '1' },
    gitMetadataProbe: { scriptPath: join(f.worktree, 'probe.mjs'), markerPath: join(f.worktree, 'absent.ok') } });
  assert.equal(canary.ok, false);
  assert.equal(canary.writesAvailable, null);
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const start = source.indexOf('const gitMetadataBlocked =');
  const end = source.indexOf('log(`[runner-git-preflight]', start);
  assert.ok(start > 0 && end > start);
  for (const writesAvailable of [null, false]) {
    let observed;
    runInNewContext(source.slice(start, end), {
      result: { ok: false, status: 'git-metadata-blocked', reason: 'probe exited', canary: { ...canary, writesAvailable } },
      probeRunner: 'claude', _executionRoot: f.worktree, _verifiedHarnessPreflight: null, row: { id: 7019 },
      queueMergeMetadata(_id, patch) { observed = patch.agentHarness; },
    });
    assert.equal(observed.writesAvailable, writesAvailable);
    assert.match(observed.preflightReason, /preflight did not pass/);
    assert.doesNotMatch(observed.preflightReason, /Git metadata is not writable/);
  }
});


test('#7019 actual Git marker proof wins over diagnostic approval words but not failed exits', async t => {
  const f = fixture(t, true);
  const marker = join(f.worktree, 'proof.ok');
  for (const [proved, exitCode] of [[true, 0], [false, 0], [true, 1]]) {
    rmSync(marker, { force: true });
    const script = `console.log(JSON.stringify({permissionMode:'acceptEdits',prompt:'canary'}));
      ${proved ? `require('node:fs').writeFileSync(${JSON.stringify(marker)},'ok');` : ''}
      console.log('ORBIT_GIT_METADATA_PROBE_OK');process.exit(${exitCode});`;
    const canary = await runNativeHarnessCanaryAsync({ executablePath: process.execPath, args: ['-e', script], cwd: f.worktree,
      env: { ...sanitizeGitEnv(), ELECTRON_RUN_AS_NODE: '1' },
      gitMetadataProbe: { scriptPath: join(f.worktree, 'probe.mjs'), markerPath: marker } });
    assert.equal(canary.ok, proved && exitCode === 0, JSON.stringify({proved,exitCode,reason:canary.reason}));
    assert.equal(canary.approvalRequired, !proved, 'only an actual probe marker can displace diagnostic words');
  }
});
