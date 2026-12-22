// #8637 — a first-time sign-in must keep its skip-path completion
// (firstLaunchCompleted, settings.onboardingPath) so the #8526 setup panel opens.
// Measured on a scratch profile: two writers erased it right after it landed —
// (1) main's agent-detection write, an overlapping _mutateFirstLaunchConfig that
//     read the file before the completion's async rename finished;
// (2) the server's setup-checklist tick, which saved a config it had read
//     before main's write landed.
import assert from 'node:assert/strict';
import { promises as fsp, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'orbit-8637-config-'));
process.env.ORBIT_CONFIG_DIR = dir;
const cfgPath = join(dir, 'config.json');
const configModule = await import('../src/config.js');
const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');

test.after(() => rmSync(dir, { recursive: true, force: true }));

function block(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `${startMarker} is present`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `${endMarker} end marker is present`);
  return source.slice(start, end);
}

function loadMutateFirstLaunchConfig({ logs = [] } = {}) {
  const read = block(main, 'function _readConfigForFirstLaunch', '// #8508');
  const writeAndMutate = block(main, 'async function _writeConfigAtomicPreserveKeys', 'async function _clearOnboardingOauthPending');
  assert.match(writeAndMutate, /await import\('\.\.\/src\/config\.js'\)/, 'main uses the canonical config transaction');
  const body = writeAndMutate.replace("await import('../src/config.js')", 'await __importConfig()');
  return new Function('fsp', 'dirname', 'resolve', 'randomUUID', 'existsSync', 'readFileSync', 'configPath', 'globalContextDir', 'orbitStartupLog', '__importConfig', `
    ${read}
    ${body}
    return _mutateFirstLaunchConfig;
  `)(fsp, dirname, resolve, randomUUID, existsSync, readFileSync, cfgPath, join(dir, 'global'), (line) => logs.push(line), async () => configModule);
}

function seed(config) {
  writeFileSync(cfgPath, JSON.stringify({ port: 4999, projectsRoot: join(dir, 'projects'), projects: {}, ...config }, null, 2));
}

test('overlapping first-launch config writes keep each other\'s changes', async () => {
  seed({ firstLaunchPath: 'first_time', firstLaunchCompleted: false, settings: {} });
  const mutate = loadMutateFirstLaunchConfig();

  // Same order as first-launch:choose-path: the skip-path completion starts,
  // then agent detection writes while that write is still in flight.
  const completion = mutate((cfg) => {
    cfg.firstLaunchCompleted = true;
    cfg.settings.onboardingPath = 'skipped';
  });
  const detection = mutate((cfg) => {
    cfg.onboarding = { agentSetupPending: false, detectedAgentNames: ['Codex'] };
  });
  await Promise.all([completion, detection]);

  const saved = JSON.parse(readFileSync(cfgPath, 'utf8'));
  assert.equal(saved.firstLaunchCompleted, true, 'the completion survives the detection write');
  assert.equal(saved.settings.onboardingPath, 'skipped');
  assert.deepEqual(saved.onboarding.detectedAgentNames, ['Codex'], 'the detection write still lands');
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('config.json.tmp')), [], 'no temp file is left behind');
});

test('first-launch writes wait for the cross-process config lock', async () => {
  seed({ firstLaunchCompleted: false, settings: {} });
  const mutate = loadMutateFirstLaunchConfig();
  // Another process (the server) holds the canonical lock while it reads and
  // writes; main's change is applied after, on top of what it wrote. The lock
  // wait is synchronous, so the holder has to be a separate process.
  const lockPath = `${cfgPath}.lock`;
  const holder = spawn(process.execPath, ['-e', `
    const fs = require('fs');
    const [cfg, lock] = process.argv.slice(1);
    fs.writeFileSync(lock, '{"pid":0}', { flag: 'wx' });
    process.stdout.write('locked');
    setTimeout(() => {
      const other = JSON.parse(fs.readFileSync(cfg, 'utf8'));
      other.setupChecklist = { auth_mode_set: { complete: true } };
      fs.writeFileSync(cfg, JSON.stringify(other, null, 2));
      fs.unlinkSync(lock);
    }, 300);
  `, cfgPath, lockPath], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolveLocked, reject) => {
    holder.stdout.on('data', (chunk) => { if (String(chunk).includes('locked')) resolveLocked(); });
    holder.on('exit', (code) => reject(new Error(`lock holder exited early (${code})`)));
  });
  await mutate((cfg) => { cfg.firstLaunchCompleted = true; });
  const saved = JSON.parse(readFileSync(cfgPath, 'utf8'));
  assert.equal(saved.firstLaunchCompleted, true);
  assert.equal(saved.setupChecklist?.auth_mode_set?.complete, true, 'the other process\'s write is kept');
});

test('an unreadable config still gets the first-launch write, and a failed call does not block the next', async () => {
  writeFileSync(cfgPath, '{ not json');
  const logs = [];
  const mutate = loadMutateFirstLaunchConfig({ logs });
  await mutate((cfg) => { cfg.firstLaunchAttempted = true; });
  const saved = JSON.parse(readFileSync(cfgPath, 'utf8'));
  assert.equal(saved.firstLaunchAttempted, true);
  assert.deepEqual(saved.projects, {});
  assert.ok(logs.some((line) => /config transaction failed/.test(line)));

  await assert.rejects(mutate(() => { throw new Error('mutator failed'); }), /mutator failed/);
  await mutate((cfg) => { cfg.firstLaunchCompleted = true; });
  assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).firstLaunchCompleted, true);
});

test('a setup-checklist tick applies only its own fields to the config on disk', async () => {
  seed({ claudeAuthMode: 'subscription', firstLaunchCompleted: false, settings: {} });
  const { runChecklistTick } = await import('../src/setup-checklist.js');

  // The tick loads config synchronously, then awaits detection. Main records
  // the first-time completion in that window.
  const tick = runChecklistTick();
  const onDisk = JSON.parse(readFileSync(cfgPath, 'utf8'));
  onDisk.firstLaunchCompleted = true;
  onDisk.settings = { ...(onDisk.settings || {}), onboardingPath: 'skipped' };
  writeFileSync(cfgPath, JSON.stringify(onDisk, null, 2));
  const result = await tick;

  const saved = JSON.parse(readFileSync(cfgPath, 'utf8'));
  assert.ok(result.transitions.includes('auth_mode_set'), `the tick detected a transition and wrote it: ${JSON.stringify(result)}`);
  assert.equal(saved.setupChecklist.auth_mode_set.complete, true);
  assert.equal(saved.firstLaunchCompleted, true, 'the concurrent completion is not erased');
  assert.equal(saved.settings.onboardingPath, 'skipped');
});
