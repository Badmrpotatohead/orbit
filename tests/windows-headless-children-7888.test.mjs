import assert from 'node:assert/strict';
import { exec, execFile, execFileSync, execSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const observer = join(process.cwd(), 'scripts', 'qa', 'windows-console-observer-7888.ps1');

function cleanGitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/i.test(key)) delete env[key];
  }
  return env;
}

test('real Windows Electron children retain results without visible consoles or focus theft',
  { skip: process.platform !== 'win32' }, async () => {
    // Each command below is one observed workload operation. There is no
    // repetition count or delay: held children give the OS observer time to
    // inspect their real process IDs and top-level windows before release.
    let directStarts = 0;
    const env = cleanGitEnv();
    const root = mkdtempSync(join(tmpdir(), 'orbit-headless-7888-'));
    const repo = join(root, 'repo');
    const worktree = join(root, 'worktree');
    const held = [];
    const observe = (pids = []) => {
      directStarts += 1;
      const output = execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', observer,
      ], { encoding: 'utf8', env: { ...env, ORBIT_PROBE_PIDS: pids.join(',') } });
      return JSON.parse(output);
    };
    const git = args => {
      directStarts += 1;
      return execFileSync('git', args, { encoding: 'utf8', env });
    };
    const launch = (command, args) => {
      directStarts += 1;
      const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
      const chunks = [];
      child.stdout.on('data', chunk => chunks.push(chunk));
      child.completion = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', code => resolve({ code, stdout: Buffer.concat(chunks).toString('utf8') }));
      });
      held.push(child);
      return child;
    };
    try {
      const before = observe();
      assert.notEqual(before.foreground, '0', 'an interactive desktop is required to observe focus');
      git(['init', '--quiet', '-b', 'main', repo]);
      writeFileSync(join(repo, 'fixture.txt'), 'fixture\n');
      git(['-C', repo, 'add', 'fixture.txt']);
      git(['-C', repo, '-c', 'core.hooksPath=NUL', '-c', 'user.name=Fixture',
        '-c', 'user.email=fixture@example.test', 'commit', '--quiet', '-m', 'fixture']);
      git(['-C', repo, 'worktree', 'add', '--detach', '--quiet', worktree]);
      assert.equal(git(['-C', repo, 'status', '--porcelain']).trim(), '');

      directStarts += 1;
      assert.equal(execSync('echo SYNC_SHELL_OK', { encoding: 'utf8', env }).trim(), 'SYNC_SHELL_OK');
      directStarts += 1;
      assert.equal(spawnSync(process.execPath, ['-e', 'process.stdout.write("SYNC_NODE_OK")'],
        { encoding: 'utf8', env }).stdout, 'SYNC_NODE_OK');
      directStarts += 1;
      await new Promise((resolve, reject) => exec('echo ASYNC_SHELL_OK', { encoding: 'utf8', env },
        (error, stdout) => error ? reject(error) : (assert.equal(stdout.trim(), 'ASYNC_SHELL_OK'), resolve())));
      directStarts += 1;
      await new Promise((resolve, reject) => execFile('git', ['--version'], { encoding: 'utf8', env },
        (error, stdout) => error ? reject(error) : (assert.match(stdout, /^git version /), resolve())));
      directStarts += 1;
      assert.throws(() => execFileSync('git', ['not-a-git-command'], { encoding: 'utf8', env, stdio: 'pipe' }),
        error => error.status !== 0 && /not-a-git-command|not a git command/.test(String(error.stderr)));
      directStarts += 1;
      await new Promise(resolve => execFile('git', ['not-a-git-command'], { encoding: 'utf8', env },
        (error, _stdout, stderr) => { assert.notEqual(error?.code, 0); assert.match(stderr, /not a git command/); resolve(); }));

      const gitHold = launch('git', ['hash-object', '--stdin']);
      const cmdHold = launch('cmd.exe', ['/d', '/s', '/c', 'set /p ORBIT_WAIT= & echo CMD_OK']);
      const psHold = launch('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '$null = [Console]::ReadLine(); Write-Output PS_OK']);
      const nodeHold = launch(process.execPath, ['-e',
        'process.stdin.once("data", () => process.stdout.write("NODE_OK")); process.stdin.resume();']);
      const nested = launch(process.execPath, ['-e', `
        const { spawn } = require('node:child_process');
        const git = spawn('git', ['hash-object', '--stdin'], { stdio: ['pipe', 'pipe', 'pipe'] });
        process.stdout.write('NESTED_PID=' + git.pid + '\\n');
        process.stdin.once('data', () => git.stdin.end('nested\\n'));
        git.stdout.on('data', chunk => process.stdout.write('NESTED_HASH=' + chunk));
        git.on('close', code => { process.exitCode = code; });
        process.stdin.resume();
      `]);
      const nestedPid = await new Promise((resolve, reject) => {
        let output = '';
        nested.stdout.on('data', chunk => {
          output += chunk;
          const match = output.match(/NESTED_PID=(\d+)/);
          if (match) resolve(Number(match[1]));
        });
        nested.once('error', reject);
        nested.once('exit', code => reject(new Error(`nested Node exited before reporting Git PID: ${code}`)));
      });
      const pids = [...held.map(child => child.pid), nestedPid];
      const during = observe(pids);
      assert.deepEqual(new Set(during.processes.map(item => item.pid)), new Set(pids),
        'OS process table must contain every held child and nested Git');
      const baselineWindows = new Set(before.windows.map(item => item.handle));
      assert.deepEqual(during.windows.filter(item => !baselineWindows.has(item.handle)), [],
        'managed children must create no visible top-level console windows');
      const foregroundChanged = during.foreground !== before.foreground;
      const [foregroundPid, foregroundClass, foregroundProcess] = during.foregroundOwner.split('|');
      assert.equal(foregroundChanged && (pids.includes(Number(foregroundPid))
        || foregroundClass === 'ConsoleWindowClass'
        || /^(?:git|cmd|powershell|pwsh|node|conhost|openconsole)$/.test(foregroundProcess)), false,
      `a managed console took focus (${before.foregroundOwner} -> ${during.foregroundOwner})`);
      // In a shared desktop, an unrelated application can take focus while the
      // fixture runs. Record that raw change; the independent operator uses
      // strict mode after deliberately focusing a non-Orbit app.
      if (process.env.ORBIT_REQUIRE_STABLE_FOREGROUND === '1') {
        assert.equal(during.foreground, before.foreground,
          `foreground changed during the operator observation (${before.foregroundOwner} -> ${during.foregroundOwner})`);
      }

      gitHold.stdin.end('git payload\n');
      cmdHold.stdin.end('x\r\n');
      psHold.stdin.end('x\r\n');
      nodeHold.stdin.end('x\n');
      nested.stdin.end('x\n');
      const results = await Promise.all(held.map(child => child.completion));
      assert.ok(results.every(item => item.code === 0), JSON.stringify(results));
      assert.match(results[0].stdout, /^[a-f0-9]{40}\s*$/);
      assert.match(results[1].stdout, /CMD_OK/);
      assert.match(results[2].stdout, /PS_OK/);
      assert.match(results[3].stdout, /NODE_OK/);
      assert.match(results[4].stdout, /NESTED_HASH=[a-f0-9]{40}/);
      console.log(`WINDOWS_HEADLESS_STRESS direct_children=${directStarts} nested_children=1 observed_live_pids=${pids.length} visible_console_windows=0 managed_focus_changes=0 foreground_changes=${Number(foregroundChanged)} foreground_before=${before.foregroundOwner} foreground_after=${during.foregroundOwner}`);
    } finally {
      for (const child of held) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
