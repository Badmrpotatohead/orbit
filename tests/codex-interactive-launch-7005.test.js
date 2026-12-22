import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import toml from '@iarna/toml';
import { buildCodexInteractiveArgs, buildCodexExecArgs } from '../src/agent-cli-spawn.js';

function nativeCodex(t) {
  const command = process.env.ORBIT_TEST_CODEX_BINARY || 'codex';
  const version = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
  if (version.error?.code === 'ENOENT') { t.skip('Installed Codex CLI unavailable; run on native Mac before acceptance'); return null; }
  assert.equal(version.status, 0, version.stderr);
  return command;
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-codex-pty-'));
  const home = join(root, 'codex-home');
  mkdirSync(home);
  const config = 'sandbox_mode = "danger-full-access"\napproval_policy = "on-request"\n';
  writeFileSync(join(home, 'config.toml'), config);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, home, config };
}

test('installed Codex parses the production interactive argv while rejecting an exec-only flag', t => {
  const command = nativeCodex(t); if (!command) return;
  const f = fixture(t);
  const authorityArgs = ['-c', 'approval_policy="never"', '-c', 'default_permissions="orbit_linked_git"',
    '-c', `permissions.orbit_linked_git={extends=":workspace",network={enabled=true},filesystem={":root"="read",${JSON.stringify(f.root.replaceAll('\\', '/'))}="write"}}`];
  const args = buildCodexInteractiveArgs({ codexCwd: f.root, authorityArgs });
  const options = { env: { ...process.env, CODEX_HOME: f.home }, encoding: 'utf8', timeout: 10_000, windowsHide: true };
  const result = spawnSync(command, [...args, '--help'], options);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(args.includes('--ignore-user-config'), false);
  const help = result.stdout;
  if (!help.includes('--ignore-user-config')) {
    const negative = spawnSync(command, [...args, '--ignore-user-config', '--help'], options);
    assert.notEqual(negative.status, 0, 'negative control must reject the option that broke Reach #609/#610 and Book #76');
    assert.match(negative.stderr, /unexpected argument.*--ignore-user-config/);
  }
  const exec = buildCodexExecArgs({ codexCwd: f.root, cleanProse: true, prompt: 'test' });
  assert.equal(exec.includes('--ignore-user-config'), true, 'supported exec isolation is preserved');
  assert.equal(readFileSync(join(f.home, 'config.toml'), 'utf8'), f.config);
});

test('native config resolution retains the named bounded profile despite legacy personal defaults', async t => {
  const command = nativeCodex(t); if (!command) return;
  const f = fixture(t);
  const profile = { extends: ':workspace', network: { enabled: true }, filesystem: { ':root': 'read', [f.root.replaceAll('\\', '/')]: 'write' } };
  const authorityArgs = ['-c', 'approval_policy="never"', '-c', 'default_permissions="orbit_linked_git"',
    '-c', `permissions.orbit_linked_git={extends=":workspace",network={enabled=true},filesystem={":root"="read",${JSON.stringify(f.root.replaceAll('\\', '/'))}="write"}}`];
  // app-server uses the same config loader, without a model turn or provider spend.
  const child = spawn(command, ['--no-daemon', 'app-server', '--stdio', ...authorityArgs], {
    env: { ...process.env, CODEX_HOME: f.home }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    detached: process.platform !== 'win32',
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  let pending = '', stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const send = value => child.stdin.write(JSON.stringify(value) + '\n');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Codex config resolution did not finish: ${stderr.slice(-1000)}`)), 15_000);
    const done = error => { clearTimeout(timer); if (error) reject(error); else resolve(); };
    child.once('error', done);
    child.once('exit', code => { if (code) done(new Error(`Codex exited ${code}: ${stderr.slice(-1000)}`)); });
    child.stdout.on('data', chunk => {
      pending += chunk;
      for (;;) {
        const index = pending.indexOf('\n'); if (index < 0) break;
        const line = pending.slice(0, index); pending = pending.slice(index + 1);
        let response; try { response = JSON.parse(line); } catch { continue; }
        try {
          if (response.error) throw new Error(JSON.stringify(response.error));
          if (response.id === 1) { send({ method: 'initialized' }); send({ id: 2, method: 'config/read', params: { includeLayers: false } }); }
          if (response.id === 2) {
            const config = response.result.config;
            assert.equal(config.approval_policy, 'never');
            assert.equal(config.default_permissions, 'orbit_linked_git');
            assert.equal(config.permissions.orbit_linked_git.network.enabled, profile.network.enabled);
            assert.equal(config.permissions.orbit_linked_git.filesystem[':root'], 'read');
            assert.equal(config.permissions.orbit_linked_git.filesystem[f.root.replaceAll('\\', '/')], 'write');
            send({ id: 3, method: 'thread/start', params: { cwd: f.root, ephemeral: true } });
          }
          if (response.id === 3) {
            assert.equal(response.result.approvalPolicy, 'never');
            assert.equal(response.result.sandbox.type, 'workspaceWrite');
            assert.equal(response.result.sandbox.networkAccess, true);
            const persisted = toml.parse(readFileSync(join(f.home, 'config.toml'), 'utf8'));
            assert.equal(persisted.sandbox_mode, 'danger-full-access');
            assert.equal(persisted.approval_policy, 'on-request');
            done();
          }
        } catch (error) { done(error); }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'orbit-launch-regression', version: '1.0.0' }, capabilities: { experimentalApi: true } } });
  });
  const closed = once(child, 'close');
  child.stdin.end();
  await closed;
});
