// #8468 — launching helper programs never pauses the server.
//
// Starting a child process blocks the calling thread until the OS has created
// it (0.5-1.7s under memory pressure on 2026-11-05). These tests pin the two
// mechanisms that remove that pause: non-git launches run in the git-executor
// worker, and a usable PowerShell 7 probe result is kept.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createWindowsAgentPtyShellResolver } from '../src/agent-pty-shell.js';
import { execCommandInWorker, resetGitExecutorForTests } from '../src/git-executor.js';
import { execFileAsync, execFileResult } from '../src/server.js';

const NODE = process.execPath;

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function blockFor(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) { /* a launcher that holds its thread, as CreateProcess did */ }
}

// ChildProcess.prototype.spawn is the one place every main-thread launch passes
// through. Worker threads load their own copy of child_process, so a launch made
// there never reaches this patch.
function installBlockingLauncher(blockMs) {
  const proto = childProcess.ChildProcess.prototype;
  const original = proto.spawn;
  const state = { calls: 0 };
  proto.spawn = function blockingSpawn(...args) {
    state.calls += 1;
    blockFor(blockMs);
    return original.apply(this, args);
  };
  state.restore = () => { proto.spawn = original; };
  return state;
}

test('a 1500ms main-thread launcher cannot hold the event loop during a non-git execFileAsync', async (t) => {
  t.after(resetGitExecutorForTests);
  // Start the worker first so only the launch itself is measured.
  await execFileAsync(NODE, ['-e', '0'], { timeout: 20_000 });

  const launcher = installBlockingLauncher(1500);
  t.after(launcher.restore);

  // Control: the fake really does block the thread that uses it.
  const controlStart = Date.now();
  const control = childProcess.spawn(NODE, ['-e', '0'], { stdio: 'ignore' });
  assert.ok(Date.now() - controlStart >= 1400, 'the fake launcher must block its caller');
  assert.equal(launcher.calls, 1);
  await new Promise(resolve => control.once('close', resolve));
  launcher.calls = 0;

  let worstLagMs = 0;
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    worstLagMs = Math.max(worstLagMs, now - last - 50);
    last = now;
  }, 50);
  let result;
  try {
    last = Date.now();
    result = await execFileAsync(NODE, ['-e', 'process.stdout.write("launched")'], { timeout: 20_000 });
  } finally {
    clearInterval(timer);
  }

  assert.equal(result.stdout, 'launched');
  assert.equal(launcher.calls, 0, 'the main thread must not start the non-git process');
  assert.ok(worstLagMs < 400, `a 50ms timer ran ${worstLagMs}ms late while the program launched`);
});

test('server.js keeps no main-thread branch for non-git async launches', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /_execFileAsyncRaw|_execAsyncRaw|promisify\(_rawExec/);
  assert.match(source, /execCommandInWorker\(name, args,/);
  // Only git and non-git shapes exist; both leave the main thread.
  const definition = source.slice(source.indexOf('const execFileAsync = '), source.indexOf('async function execFileResult'));
  assert.match(definition, /execGitInWorker\(/);
  assert.doesNotMatch(definition, /_rawExecFile|childProcess|spawn\(/);
});

test('execFileAsync keeps execFile stdout, stderr and exit-code contracts', async (t) => {
  t.after(resetGitExecutorForTests);
  const ok = await execFileAsync(NODE, ['-e', 'process.stdout.write("out"); process.stderr.write("err")'], { encoding: 'utf8', timeout: 20_000 });
  assert.deepEqual({ stdout: ok.stdout, stderr: ok.stderr }, { stdout: 'out', stderr: 'err' });

  await assert.rejects(
    execFileAsync(NODE, ['-e', 'process.stdout.write("so"); process.stderr.write("access denied"); process.exit(3)'], { timeout: 20_000 }),
    (error) => {
      assert.equal(error.code, 3);
      assert.equal(error.stdout, 'so');
      assert.equal(error.stderr, 'access denied');
      assert.match(error.message, /access denied/i);
      return true;
    },
  );

  const shaped = await execFileResult(NODE, ['-e', 'process.stderr.write("bad"); process.exit(2)'], { timeout: 20_000 });
  assert.equal(shaped.status, 2);
  assert.equal(shaped.stderr, 'bad');
  assert.ok(shaped.error);

  await assert.rejects(
    execFileAsync('orbit-8468-no-such-program', [], { timeout: 20_000 }),
    error => error.code === 'ENOENT',
  );
});

test('execFileAsync timeout kills the launched process and reports a killed ETIMEDOUT', async (t) => {
  t.after(resetGitExecutorForTests);
  const started = Date.now();
  let error;
  try {
    await execFileAsync(NODE, ['-e', 'process.stdout.write(String(process.pid)); setInterval(() => {}, 1000)'], { timeout: 1500 });
  } catch (caught) { error = caught; }
  assert.ok(error, 'a hung program must be rejected');
  assert.equal(error.code, 'ETIMEDOUT');
  assert.equal(error.killed, true);
  assert.ok(Date.now() - started < 15_000);
  const pid = Number(error.stdout);
  assert.ok(Number.isInteger(pid) && pid > 0, `the child reported its pid (${JSON.stringify(error.stdout)})`);
  const deadline = Date.now() + 5000;
  while (isAlive(pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(isAlive(pid), false, 'the timed-out process tree must be gone');
});

test('execFileAsync honours shell, cwd and the parent\'s current environment', async (t) => {
  t.after(resetGitExecutorForTests);
  // The worker already exists; a variable set now must still reach the child.
  await execFileAsync(NODE, ['-e', '0'], { timeout: 20_000 });
  process.env.ORBIT_8468_PROBE = 'fresh';
  t.after(() => { delete process.env.ORBIT_8468_PROBE; });
  const env = await execFileAsync(NODE, ['-e', 'process.stdout.write(process.env.ORBIT_8468_PROBE || "missing")'], { timeout: 20_000 });
  assert.equal(env.stdout, 'fresh');

  const cwd = await execFileAsync(NODE, ['-e', 'process.stdout.write(process.cwd())'], { cwd: process.cwd(), timeout: 20_000 });
  assert.equal(cwd.stdout.toLowerCase(), process.cwd().toLowerCase());

  const viaShell = await execFileAsync('echo', ['shell-ok'], { shell: true, timeout: 20_000 });
  assert.match(viaShell.stdout, /shell-ok/);
});

test('a non-git launch with no timeout waits for exit instead of the executor default', async (t) => {
  t.after(resetGitExecutorForTests);
  const result = await execCommandInWorker(NODE, ['-e', 'setTimeout(() => process.stdout.write("late"), 600)'], {});
  assert.equal(result.stdout, 'late');
});

test('a PowerShell 7.3+ probe result is kept until restart', async () => {
  const calls = [];
  const resolver = createWindowsAgentPtyShellResolver({
    env: { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
    pathExists: () => true,
    run: async (path) => {
      calls.push(path);
      if (path === 'where.exe') return { stdout: '' };
      if (path.endsWith('pwsh.exe')) return { stdout: '7.4|Standard' };
      return { stdout: '5.1.22621.0' };
    },
  });
  const first = await resolver();
  assert.equal(first.standardArgPassing, true);
  const launchesAfterFirst = calls.length;
  assert.ok(launchesAfterFirst >= 1);
  for (let i = 0; i < 5; i += 1) {
    const again = await resolver();
    assert.equal(again.path, first.path);
    assert.equal(again.standardArgPassing, true);
  }
  assert.equal(calls.length, launchesAfterFirst, 'no where.exe or pwsh launch after the first success');
});

test('the 5.1 fallback and a miss are still re-probed so a new PowerShell 7 is found', async () => {
  const state = { pwsh: false, legacy: true, calls: [] };
  const resolver = createWindowsAgentPtyShellResolver({
    env: { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
    pathExists: path => (path.endsWith('pwsh.exe') ? state.pwsh : state.legacy),
    run: async (path) => {
      state.calls.push(path);
      if (path === 'where.exe') return { stdout: '' };
      if (path.endsWith('pwsh.exe') && state.pwsh) return { stdout: '7.3|Standard' };
      if (path.endsWith('powershell.exe') && state.legacy) return { stdout: '5.1.22621.0' };
      throw new Error('shell absent');
    },
  });
  assert.equal((await resolver()).promptFileRequired, true);
  const afterFallback = state.calls.length;
  assert.equal((await resolver()).promptFileRequired, true);
  assert.ok(state.calls.length > afterFallback, 'the 5.1 fallback must be probed again');

  state.legacy = false;
  await assert.rejects(resolver(), /Neither PowerShell 7\.3\+ nor Windows PowerShell 5\.1/);
  const afterMiss = state.calls.length;
  await assert.rejects(resolver(), /Neither PowerShell 7\.3\+/);
  assert.ok(state.calls.length > afterMiss, 'a miss must be probed again');

  state.pwsh = true;
  const upgraded = await resolver();
  assert.equal(upgraded.standardArgPassing, true);
});

test('concurrent resolver calls still share one probe', async () => {
  let launches = 0;
  const resolver = createWindowsAgentPtyShellResolver({
    env: { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
    pathExists: () => true,
    run: async (path) => {
      launches += 1;
      await new Promise(resolve => setTimeout(resolve, 10));
      if (path === 'where.exe') return { stdout: '' };
      return { stdout: path.endsWith('pwsh.exe') ? '7.3|Standard' : '5.1.0' };
    },
  });
  await Promise.all([resolver(), resolver(), resolver()]);
  const single = launches;
  assert.ok(single >= 1 && single <= 3);
  await resolver();
  assert.equal(launches, single);
});
