import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from '../src/managed-child-process.js';
import vm from 'node:vm';

test('Triage native controls accept only the Orbit window main frame', () => {
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const begin = main.indexOf('function trustedTriageIpc(event)');
  const end = main.indexOf("ipcMain.on('browser:external'", begin);
  assert.ok(begin > 0 && end > begin);
  const routes = new Map(), calls = [];
  const owned = { mainFrame: {} };
  const controller = Object.fromEntries(['getState', 'show', 'hide', 'navigate'].map(name => [name, arg => { calls.push([name, arg]); return { error: null }; }]));
  vm.runInNewContext(main.slice(begin, end), { win: { isDestroyed: () => false, webContents: owned }, triageViewController: controller, ipcMain: { handle: (name, fn) => routes.set(name, fn) } });
  for (const [name, route] of routes) {
    assert.equal(route({ sender: {}, senderFrame: owned.mainFrame }, {}), null, name);
    assert.equal(route({ sender: owned, senderFrame: {} }, {}), null, name);
  }
  assert.equal(calls.length, 0);
  for (const route of routes.values()) route({ sender: owned, senderFrame: owned.mainFrame }, {});
  assert.deepEqual(calls.map(entry => entry[0]), ['getState', 'show', 'hide', 'navigate']);
});

test('Triage runs the full authenticated document in an isolated, hidden Electron view', { timeout: 60000 }, async () => {
  const root = process.cwd();
  const temporary = join(root, '.orbit/tmp');
  mkdirSync(temporary, { recursive: true });
  const profile = mkdtempSync(join(temporary, 'triage-native-8380-'));
  const electronDir = join(root, 'node_modules/electron');
  const executable = join(electronDir, 'dist', readFileSync(join(electronDir, 'path.txt'), 'utf8').trim());
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  let stdout = '', stderr = '';
  try {
    const result = await new Promise((done, fail) => {
      const child = spawn(executable, [join(root, 'tests/fixtures/triage-native-8380.cjs'), root, profile], { env, windowsHide: true, stdio: 'pipe' });
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      const timer = setTimeout(() => { child.kill(); fail(new Error('Hidden Triage fixture did not finish')); }, 45000);
      child.once('error', error => { clearTimeout(timer); fail(error); });
      child.once('exit', code => { clearTimeout(timer); done(code); });
    });
    assert.equal(result, 0, `${stdout}\n${stderr}`);
    const report = stdout.split(/\r?\n/).filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).find(value => value?.ok);
    assert.ok(report?.checks.includes('retained draft across mode switch'), stdout);
    assert.ok(report.checks.includes('no visible windows'));
  } finally {
    const target = resolve(profile);
    assert.ok(target.startsWith(resolve(temporary) + '\\') || target.startsWith(resolve(temporary) + '/'));
    rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
