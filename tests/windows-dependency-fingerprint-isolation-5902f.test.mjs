import assert from 'node:assert/strict';
import {
  existsSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { dependencyTreeFingerprint } from '../src/worktree-run-isolation.js';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

test('Windows dependency fingerprinting runs in a short-lived helper process', () => {
  let observed = null;
  const fingerprint = dependencyTreeFingerprint('C:\\pool\\slot-1', {
    platform: 'win32',
    execPath: 'electron.exe',
    spawnImpl(command, args, options) {
      observed = { command, args, options };
      return {
        status: 0,
        stdout: 'ORBIT_DEPENDENCY_FINGERPRINT={"fingerprint":"isolated-hash"}\n',
        stderr: '',
      };
    },
  });

  assert.equal(fingerprint, 'isolated-hash');
  assert.equal(observed.command, 'electron.exe');
  assert.match(observed.args[0], /worktree-dependency-fingerprint\.js$/);
  assert.equal(observed.args[1], resolve('C:\\pool\\slot-1'));
  assert.equal(observed.options.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(observed.options.shell, false);
});

test('Windows helper fingerprints a physical ASAR identically under Node and Electron', {
  skip: process.platform !== 'win32' ? 'Windows Electron ASAR regression' : false,
  timeout: 30_000,
}, (t) => {
  const electronDir = join(projectRoot, 'node_modules', 'electron');
  const pathFile = join(electronDir, 'path.txt');
  const electronExecutable = process.env.ORBIT_TEST_ELECTRON_PATH
    || (existsSync(pathFile) ? join(electronDir, 'dist', readFileSync(pathFile, 'utf8').trim()) : '');
  if (!existsSync(electronExecutable)) {
    t.skip('slot-local Electron executable is not installed');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'orbit-fingerprint-asar-'));
  const resources = join(root, 'node_modules', 'electron', 'dist', 'resources');
  const asar = join(resources, 'default_app.asar');
  const sourceAsar = join(dirname(electronExecutable), 'resources', 'default_app.asar');
  const helper = join(projectRoot, 'src', 'worktree-dependency-fingerprint.js');
  mkdirSync(resources, { recursive: true });
  copyFileSync(sourceAsar, asar);
  t.after(() => {
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  });

  const runHelper = executable => spawnSync(executable, [helper, root], {
    cwd: projectRoot,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    timeout: 20_000,
  });
  const nodeResult = runHelper(process.env.ORBIT_TEST_NODE_PATH || 'node.exe');
  const electronResult = runHelper(electronExecutable);

  assert.equal(nodeResult.status, 0, nodeResult.stderr || nodeResult.error?.message);
  assert.equal(electronResult.status, 0, electronResult.stderr || electronResult.error?.message);
  assert.match(nodeResult.stdout, /^ORBIT_DEPENDENCY_FINGERPRINT=/);
  assert.equal(electronResult.stdout, nodeResult.stdout);
});

test('a long-lived Electron parent does not retain a slot ASAR handle after fingerprinting', {
  skip: process.platform !== 'win32' ? 'Windows handle regression' : false,
  timeout: 30_000,
}, async (t) => {
  const electronDir = join(projectRoot, 'node_modules', 'electron');
  const pathFile = join(electronDir, 'path.txt');
  const electronExecutable = process.env.ORBIT_TEST_ELECTRON_PATH
    || (existsSync(pathFile) ? join(electronDir, 'dist', readFileSync(pathFile, 'utf8').trim()) : '');
  if (!existsSync(electronExecutable)) {
    t.skip('slot-local Electron executable is not installed');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'orbit-fingerprint-lock-'));
  const resources = join(root, 'node_modules', 'electron', 'dist', 'resources');
  const asar = join(resources, 'default_app.asar');
  const sourceAsar = join(dirname(electronExecutable), 'resources', 'default_app.asar');
  const renamed = `${asar}.rename-probe`;
  const probe = join(root, 'fingerprint-parent.mjs');
  mkdirSync(resources, { recursive: true });
  copyFileSync(sourceAsar, asar);
  writeFileSync(probe, `
    import { dependencyTreeFingerprint } from ${JSON.stringify(pathToFileURL(join(projectRoot, 'src', 'worktree-run-isolation.js')).href)};
    dependencyTreeFingerprint(${JSON.stringify(root)});
    process.stdout.write('READY\\n');
    setInterval(() => {}, 60_000);
  `);

  const child = spawn(electronExecutable, [probe], {
    cwd: projectRoot,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  t.after(() => {
    try { child.kill(); } catch {}
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  });

  await new Promise((accept, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`fingerprint parent did not become ready: ${stderr}`)), 20_000);
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (!stdout.includes('READY')) return;
      clearTimeout(timer);
      accept();
    });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`fingerprint parent exited early (${code}): ${stderr}`));
    });
  });

  renameSync(asar, renamed);
  renameSync(renamed, asar);
  assert.equal(child.exitCode, null, 'the long-lived parent must still be running during the rename probe');
});
