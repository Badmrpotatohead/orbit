// #8519 — opt-in no-Electron install + one-shot `orbit setup`.
// Nothing here installs, rebuilds, downloads or starts a server. The install
// script is checked by its pure decision and by reading its source; `setup`
// runs against a FAKE better-sqlite3 package under .orbit/tmp with an injected
// downloader, verifier and doctor.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ORBIT_SKIP_ELECTRON_ENV,
  PLAIN_NODE_SETUP_COMMAND,
  decideElectronInstallSkip,
  isSkipValue,
} from '../src/plain-node-install-skip.js';
import {
  SETUP_STEP_IDS,
  buildNextSteps,
  describeRuntime,
  resolveSetupPort,
  runSetup,
  runSetupCli,
} from '../src/setup-command.js';
import { preparePlainNodeSqlite } from '../scripts/prepare-plain-node-sqlite.mjs';
import { betterSqlite3PerAbiBindingPath } from '../src/db-driver.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const scratchRoot = join(repoRoot, '.orbit', 'tmp', `plain-node-setup-8519-${process.pid}-${randomBytes(4).toString('hex')}`);
mkdirSync(scratchRoot, { recursive: true });
after(() => rmSync(scratchRoot, { recursive: true, force: true }));

const PLAIN_NODE = Object.freeze({ node: '24.22.1', modules: '137' });
const ELECTRON = Object.freeze({ node: '22.20.0', modules: '130', electron: '39.2.0' });
const MODULES = ['better-sqlite3', 'node-pty', 'keytar'];

let fakeCount = 0;
function fakePackage() {
  fakeCount += 1;
  const dir = join(scratchRoot, `pkg-${fakeCount}`, 'better-sqlite3');
  mkdirSync(join(dir, 'build', 'Release'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'better-sqlite3', version: '12.8.0' }));
  writeFileSync(join(dir, 'build', 'Release', 'better_sqlite3.node'), 'electron-addon');
  return dir;
}

function snapshot(dir) {
  const out = {};
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const full = join(current, name);
      const info = statSync(full);
      if (info.isDirectory()) walk(full);
      else out[full] = `${info.size}:${info.mtimeMs}`;
    }
  };
  walk(dir);
  return out;
}

function fakeDoctor({ config = 'ok', server = 'missing', ok = false, calls = [] } = {}) {
  return async (options) => {
    calls.push(options);
    const checks = [
      { id: 'config', label: 'Orbit config', status: config, detail: 'x', required: true },
      { id: 'server', label: 'Orbit server', status: server, detail: 'y', required: true },
    ];
    const requiredMissing = checks.filter((item) => item.status === 'missing').map((item) => item.id);
    return { ok, result: { ok, requiredMissing, checks }, lines: ['- doctor line'] };
  };
}

const noConfig = () => null;

// ── Piece 1: install skip decision ──────────────────────────────────────────

test('install skip: unset variable is the default install and prints nothing', () => {
  for (const env of [{}, { [ORBIT_SKIP_ELECTRON_ENV]: '' }, { [ORBIT_SKIP_ELECTRON_ENV]: '0' }, { [ORBIT_SKIP_ELECTRON_ENV]: 'no' }]) {
    assert.deepEqual(decideElectronInstallSkip({ env, versions: PLAIN_NODE, modules: MODULES }), { skip: false, reason: 'not-requested', message: null });
  }
});

test('install skip: ORBIT_SKIP_ELECTRON=1 under plain Node skips with one line naming what was skipped and what to run', () => {
  const decision = decideElectronInstallSkip({ env: { [ORBIT_SKIP_ELECTRON_ENV]: '1' }, versions: PLAIN_NODE, modules: MODULES });
  assert.equal(decision.skip, true);
  assert.equal(decision.reason, 'requested');
  assert.ok(!decision.message.includes('\n'), 'one line');
  for (const name of MODULES) assert.match(decision.message, new RegExp(name));
  assert.match(decision.message, /ELECTRON_SKIP_BINARY_DOWNLOAD=1/);
  assert.ok(decision.message.includes(PLAIN_NODE_SETUP_COMMAND));
  const both = decideElectronInstallSkip({ env: { [ORBIT_SKIP_ELECTRON_ENV]: 'true', ELECTRON_SKIP_BINARY_DOWNLOAD: '1' }, versions: PLAIN_NODE, modules: MODULES });
  assert.equal(both.skip, true);
  assert.doesNotMatch(both.message, /as well/);
  assert.equal(isSkipValue(' TRUE '), true);
  assert.equal(isSkipValue('yes'), false);
});

test('install skip: under Electron the variable is ignored and the rebuild runs', () => {
  const decision = decideElectronInstallSkip({ env: { [ORBIT_SKIP_ELECTRON_ENV]: '1' }, versions: ELECTRON, modules: MODULES });
  assert.equal(decision.skip, false);
  assert.equal(decision.reason, 'electron-runtime');
  assert.match(decision.message, /ignored under Electron/);
});

test('install skip: the postinstall script checks the skip before any rebuild work, and package.json is untouched', () => {
  const source = readFileSync(join(repoRoot, 'scripts', 'rebuild-declared-native-modules.mjs'), 'utf8');
  const guard = source.indexOf('if (installSkip.skip) process.exit(0);');
  assert.ok(guard > 0, 'skip guard present');
  // The top-level calls (not the function definitions) must come after the guard.
  for (const later of ['\nassertDeclarationsAreBuildable();', 'const rebuildFailure = rebuild();', '\nassertEveryDeclaredModuleIsLoadable({ rebuildFailure });']) {
    assert.ok(source.indexOf(later) > guard, `${later} runs only after the guard`);
  }
  // Read-only diagnostics keep their old behaviour (they exit before the guard).
  assert.ok(source.indexOf("process.argv.includes('--print')") < guard);
  assert.ok(source.indexOf("process.argv.includes('--check-artifacts')") < guard);
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.postinstall, /rebuild-declared-native-modules\.mjs/);
  assert.ok(pkg.devDependencies.electron, 'electron stays a devDependency');
});

// ── Piece 2: setup ──────────────────────────────────────────────────────────

test('setup: steps run in order runtime, sqlite, status, next and give a start command and MCP URL', async () => {
  const order = [];
  const outcome = await runSetup({
    versions: PLAIN_NODE, env: {}, configPath: join(scratchRoot, 'config.json'), readConfig: () => ({ port: 4999 }),
    resolveBinding: () => { order.push('resolve'); return { nativeBinding: null, source: 'node-default' }; },
    prepareSqlite: async (options) => { order.push(`prepare:${options.dryRun}`); return { ok: true, exitCode: 0, status: 'prepared', message: 'Prepared x.', steps: [] }; },
    runDoctor: async (options) => { order.push(`doctor:${options.portOption}`); return fakeDoctor()(options); },
    log: (item) => order.push(`log:${item.id}`),
  });
  assert.deepEqual(outcome.steps.map((item) => item.id), SETUP_STEP_IDS);
  assert.deepEqual(order, ['log:runtime', 'resolve', 'prepare:false', 'log:sqlite', 'doctor:4999', 'log:status', 'log:next']);
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.steps[1].status, 'prepared');
  assert.equal(outcome.next.startCommand, 'node src/index.js start --foreground --port 4999');
  assert.equal(outcome.next.mcpUrl, 'http://127.0.0.1:4999/mcp-v2');
});

test('setup: an already-present plain-Node module is skipped and nothing is prepared', async () => {
  let prepared = false;
  const outcome = await runSetup({
    versions: PLAIN_NODE, env: {}, readConfig: noConfig,
    resolveBinding: () => ({ nativeBinding: '/x/build-node-abi137/better_sqlite3.node', source: 'node-per-abi' }),
    prepareSqlite: async () => { prepared = true; return { ok: true }; },
    runDoctor: fakeDoctor(),
  });
  assert.equal(prepared, false);
  assert.equal(outcome.steps[1].status, 'skipped');
  assert.match(outcome.steps[1].detail, /already present/);
});

test('setup --dry-run (real #8516 code, fake package): nothing downloaded, nothing written', async () => {
  const dir = fakePackage();
  const before = snapshot(dirname(dir));
  let downloads = 0;
  const outcome = await runSetup({
    versions: PLAIN_NODE, env: {}, dryRun: true, readConfig: noConfig,
    sqlitePackageDir: dir,
    prepareSqlite: preparePlainNodeSqlite,
    prepareOptions: { cacheDirs: [], download: async () => { downloads += 1; throw new Error('must not download'); }, verify: () => { throw new Error('must not verify'); } },
    runDoctor: fakeDoctor(),
  });
  assert.equal(downloads, 0);
  assert.deepEqual(snapshot(dirname(dir)), before);
  assert.equal(outcome.dryRun, true);
  assert.equal(outcome.steps[1].status, 'would-prepare');
  assert.equal(outcome.exitCode, 0);
  assert.ok(outcome.steps[1].prepareSteps.some((line) => line.includes(betterSqlite3PerAbiBindingPath(dir, PLAIN_NODE.modules))));
});

test('setup: a failed download exits non-zero with a plain reason and skips the later steps', async () => {
  const dir = fakePackage();
  let doctorCalled = false;
  const outcome = await runSetup({
    versions: PLAIN_NODE, env: {}, readConfig: noConfig,
    sqlitePackageDir: dir,
    prepareSqlite: preparePlainNodeSqlite,
    prepareOptions: { cacheDirs: [], download: async () => { throw new Error('Could not reach github.com: offline'); }, stagingParent: scratchRoot },
    runDoctor: async () => { doctorCalled = true; return fakeDoctor()(); },
  });
  assert.equal(outcome.ok, false);
  assert.notEqual(outcome.exitCode, 0);
  assert.match(outcome.reason, /Could not prepare the plain-Node database module: Could not reach github\.com: offline/);
  assert.match(outcome.reason, /--tarball/);
  assert.equal(doctorCalled, false);
  assert.deepEqual(outcome.steps.map((item) => item.id), ['runtime', 'sqlite']);
  assert.equal(outcome.steps[1].status, 'failed');
  assert.deepEqual(readdirSync(dir).sort(), ['build', 'package.json']);
});

test('setup under Electron only reports: never resolves, prepares or downloads', async () => {
  let touched = 0;
  const outcome = await runSetup({
    versions: ELECTRON, env: {}, readConfig: () => ({}),
    resolveBinding: () => { touched += 1; return {}; },
    prepareSqlite: async () => { touched += 1; return { ok: true }; },
    prepareOptions: { download: async () => { touched += 1; } },
    runDoctor: fakeDoctor(),
  });
  assert.equal(touched, 0);
  assert.equal(outcome.runtime.kind, 'electron');
  assert.equal(outcome.steps[1].status, 'skipped');
  assert.equal(outcome.next.startCommand, 'npm start');
  assert.equal(outcome.exitCode, 0);
});

test('setup: a missing Orbit config is not ready, with a plain reason; setup never creates one', async () => {
  const outcome = await runSetup({
    versions: ELECTRON, env: {}, configPath: join(scratchRoot, 'nope.json'), readConfig: noConfig,
    runDoctor: fakeDoctor({ config: 'missing' }),
  });
  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.reason, /No usable Orbit config/);
  assert.match(outcome.reason, /init/);
});

test('setup --json prints one JSON document with the documented shape', async () => {
  const printed = [];
  const code = await runSetupCli({
    json: true, out: (line) => printed.push(line),
    versions: PLAIN_NODE, env: {}, readConfig: noConfig,
    resolveBinding: () => ({ nativeBinding: '/x', source: 'env-override' }),
    runDoctor: fakeDoctor({ server: 'ok', ok: true }),
  });
  assert.equal(code, 0);
  assert.equal(printed.length, 1);
  const parsed = JSON.parse(printed[0]);
  for (const key of ['ok', 'exitCode', 'dryRun', 'reason', 'runtime', 'steps', 'status', 'next']) assert.ok(key in parsed, key);
  assert.deepEqual(parsed.steps.map((item) => item.id), SETUP_STEP_IDS);
  assert.deepEqual(Object.keys(parsed.runtime).sort(), ['abi', 'electron', 'kind', 'node', 'text']);
  assert.equal(parsed.next.serverAlreadyUp, true);
  assert.equal(parsed.next.port, 4853);
});

test('setup text output ends with the start command and MCP URL', async () => {
  const printed = [];
  const code = await runSetupCli({
    out: (line) => printed.push(line), versions: PLAIN_NODE, env: { ORBIT_PORT: '5111' }, readConfig: () => ({ port: 4999 }),
    resolveBinding: () => ({ nativeBinding: '/x', source: 'node-per-abi' }), runDoctor: fakeDoctor(),
  });
  assert.equal(code, 0);
  const text = printed.join('\n');
  assert.match(text, /\[ok\] runtime: Running on plain Node v24\.22\.1 \(module ABI 137\)/);
  assert.match(text, /Start the server: {3}node src\/index\.js start --foreground --port 5111/);
  assert.match(text, /MCP URL for agents: http:\/\/127\.0\.0\.1:5111\/mcp-v2/);
});

test('helpers: runtime description, port precedence, remote URL only when configured', () => {
  assert.equal(describeRuntime(PLAIN_NODE).kind, 'node');
  assert.equal(describeRuntime(ELECTRON).abi, '130');
  assert.equal(resolveSetupPort({ portOption: '5000', env: { ORBIT_PORT: '5001' }, rawConfig: { port: 5002 } }), 5000);
  assert.equal(resolveSetupPort({ env: { ORBIT_PORT: '5001' }, rawConfig: { port: 5002 } }), 5001);
  assert.equal(resolveSetupPort({ env: {}, rawConfig: { port: 5002 } }), 5002);
  assert.equal(resolveSetupPort({ env: {} }), 4853);
  const runtime = describeRuntime(PLAIN_NODE);
  assert.equal(buildNextSteps({ runtime, port: 4853 }).remoteMcpUrl, null);
  assert.equal(buildNextSteps({ runtime, port: 4853, rawConfig: { publicUrl: 'https://orbit.example.test' } }).remoteMcpUrl, 'https://orbit.example.test/mcp-v2');
});
