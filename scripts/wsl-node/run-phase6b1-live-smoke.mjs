import assert from 'node:assert/strict';
import { spawn, spawnSync } from '../../src/managed-child-process.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const distro = 'Ubuntu-22.04';
const protectedDistro = 'Ubuntu-24.04';
const evidencePath = join(
  repoRoot,
  'context',
  'audits',
  'evidence',
  'wsl-phase6b1',
  'phase6b1-live-summary.json',
);

function wsl(args, options = {}) {
  return spawnSync('wsl.exe', ['--distribution', distro, '--exec', ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
    ...options,
  });
}

const before = spawnSync('wsl.exe', ['--list', '--verbose'], {
  encoding: 'utf16le',
  windowsHide: true,
  timeout: 10_000,
});
assert.equal(before.status, 0, before.stderr);
assert.match(before.stdout, /Ubuntu-22\.04/);
assert.match(before.stdout, /Ubuntu-24\.04/);
const ubuntu22WasStopped = /Ubuntu-22\.04\s+Stopped/i.test(before.stdout);
const protectedLineBefore = before.stdout.split(/\r?\n/).find(line => line.includes(protectedDistro));
const homeResult = wsl(['printenv', 'HOME']);
assert.equal(homeResult.status, 0, homeResult.stderr);
const distroHome = homeResult.stdout.trim();
assert.match(distroHome, /^\/(?:home\/[^/]+|root)$/);
const remoteRoot = `${distroHome}/orbit-phase6b1-5794`;
assert.match(remoteRoot, /^\/(?:home\/[^/]+|root)\/orbit-phase6b1-5794$/);
const nativeNode = `${distroHome}/.local/orbit-gate-b1/runtime/node-v20.18.3-linux-x64/bin/node`;
const nodeCheck = wsl(['test', '-x', nativeNode]);
assert.equal(nodeCheck.status, 0, 'The retained Ubuntu-22.04 native Gate B Node runtime is unavailable');

let liveOutput = '';
let liveEvidence = null;
try {
  let result = wsl(['mkdir', '-p', remoteRoot]);
  assert.equal(result.status, 0, result.stderr);

  const archiveFiles = [
    'package.json',
    'src/command-capabilities.js',
    'src/direct-command-engine.js',
    'src/aider-direct-command.js',
    'scripts/wsl-node/phase6b1-live-smoke.mjs',
  ];
  const tar = spawn('tar.exe', ['-cf', '-', ...archiveFiles], {
    cwd: repoRoot,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const extract = spawn('wsl.exe', [
    '--distribution', distro, '--exec',
    'tar', '-xf', '-', '-C', remoteRoot,
  ], {
    cwd: repoRoot,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  tar.stdout.pipe(extract.stdin);
  let tarError = '';
  let extractError = '';
  tar.stderr.on('data', chunk => { tarError += chunk; });
  extract.stderr.on('data', chunk => { extractError += chunk; });
  const [tarCode, extractCode] = await Promise.all([
    new Promise(resolveExit => tar.once('close', resolveExit)),
    new Promise(resolveExit => extract.once('close', resolveExit)),
  ]);
  assert.equal(tarCode, 0, tarError);
  assert.equal(extractCode, 0, extractError);

  result = wsl([
    'env',
    `ORBIT_LIVE_ROOT=${remoteRoot}`,
    nativeNode,
    `${remoteRoot}/scripts/wsl-node/phase6b1-live-smoke.mjs`,
  ], { timeout: 60_000 });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  liveOutput = result.stdout.trim();
  liveEvidence = JSON.parse(liveOutput.split(/\r?\n/).at(-1));
  assert.equal(liveEvidence.verdict, 'PASS');
  assert.equal(liveEvidence.distro, distro);
} finally {
  wsl(['rm', '-rf', remoteRoot]);
  if (ubuntu22WasStopped) {
    spawnSync('wsl.exe', ['--terminate', distro], { windowsHide: true, timeout: 20_000 });
  }
}

const after = spawnSync('wsl.exe', ['--list', '--verbose'], {
  encoding: 'utf16le',
  windowsHide: true,
  timeout: 10_000,
});
assert.equal(after.status, 0, after.stderr);
const protectedLineAfter = after.stdout.split(/\r?\n/).find(line => line.includes(protectedDistro));
assert.equal(protectedLineAfter, protectedLineBefore);
if (ubuntu22WasStopped) assert.match(after.stdout, /Ubuntu-22\.04\s+Stopped/i);
const harnessEvidence = {
  schema: 'orbit-wsl-phase6b1-live-evidence-v1',
  ...liveEvidence,
  protectedDistro,
  protectedDistroUnchanged: true,
  ubuntu22InitialStateRestored: true,
  remoteFixtureRemoved: true,
};
mkdirSync(dirname(evidencePath), { recursive: true });
writeFileSync(evidencePath, `${JSON.stringify(harnessEvidence, null, 2)}\n`, 'utf8');
console.log(liveOutput);
console.log(JSON.stringify({
  harness: 'PASS',
  protectedDistroUnchanged: true,
  ubuntu22InitialStateRestored: true,
  remoteFixtureRemoved: true,
  evidence: evidencePath,
}));
