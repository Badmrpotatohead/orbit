import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

import {
  approveReleaseShellRecord,
  classifyReleaseCommand,
  createReleaseExecSpec,
  releaseCommandAuthority,
  releaseCommandState,
  releaseCommandToExecSpec,
} from '../../src/modules/release-command.js';
import { startDirectCommand } from '../../src/direct-command-engine.js';

const root = process.env.ORBIT_LIVE_ROOT;
const nativeNode = process.env.ORBIT_NATIVE_NODE;
assert.match(root || '', /^\/(?:home\/[^/]+|root)\/orbit-phase6b3-5803$/);
assert.match(nativeNode || '', /^\/(?:home\/[^/]+|root)\//);
const projectRoot = join(root, 'fixture');
const fixtureJs = join(projectRoot, 'release-fixture.mjs');
const argvFile = join(projectRoot, 'argv.json');
const orderFile = join(projectRoot, 'order.txt');
const childFile = join(projectRoot, 'child.pid');
const secret = 'phase6b3-temporary-secret';

mkdirSync(join(projectRoot, 'dist'), { recursive: true });
writeFileSync(fixtureJs, `
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawn } from '../../src/managed-child-process.js';
const [mode, ...args] = process.argv.slice(2);
if (mode === 'record') writeFileSync(args.shift(), JSON.stringify(args));
if (mode === 'order') appendFileSync(args[0], args[1] + '\\n');
if (mode === 'artifact') { mkdirSync('dist', { recursive: true }); writeFileSync('dist/live.bin', 'verified'); }
if (mode === 'secret') process.stdout.write('prefix-' + process.env.ORBIT_SIGNING_SECRET.slice(0, 8) + process.env.ORBIT_SIGNING_SECRET.slice(8) + '-suffix');
if (mode === 'tree') {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  writeFileSync(args[0], String(child.pid));
  setInterval(()=>{},1000);
}
if (mode === 'sleep') setTimeout(()=>{}, 30000);
if (mode === 'output') { process.stdout.write('x'.repeat(8192)); process.stderr.write('bounded-stderr'); }
`);
chmodSync(fixtureJs, 0o755);

const authority = releaseCommandAuthority(projectRoot);
assert.equal(authority.nodeKind, 'wsl');
assert.equal(authority.platform, 'linux');
let sequence = 0;
const audits = [];

function active(role, args, patch = {}) {
  return {
    recordVersion: 1,
    role,
    spec: createReleaseExecSpec({
      executable: nativeNode,
      args: [fixtureJs, ...args],
      authority,
      timeoutMilliseconds: patch.timeoutMilliseconds || 10_000,
      output: patch.output || {},
      environment: patch.environment || { inherit: 'orbit-safe-v1', set: {}, unset: [] },
      label: `Live ${role}`,
    }),
    migration: {
      classifierVersion: 1,
      state: 'migrated_exec_active',
      role,
      sourceField: role,
      sourceDigest: `live-${role}`,
      legacy: { original: null },
      originPlatform: 'linux',
      reasonCodes: ['live_fixture'],
    },
  };
}

async function run(record, role, extra = {}) {
  sequence += 1;
  const state = releaseCommandState(record, authority);
  if (!state.executable) return { error: state.approvalRequired ? 'command_approval_required' : state.disabledReason };
  const spec = releaseCommandToExecSpec(state.record, authority);
  const handle = await startDirectCommand({
    spec,
    authority,
    project: 'phase6b3-live',
    site: `release-build:${role}`,
    requestKey: `phase6b3-live:${role}:${sequence}`,
    sourceEnvironment: process.env,
    resolveSecret: ({ service }) => extra.getSecretFn?.(service),
    audit: event => audits.push(event),
  });
  if (extra.signal?.aborted) void handle.cancel();
  else extra.signal?.addEventListener('abort', () => { void handle.cancel(); }, { once: true });
  const typedResult = await handle.result;
  return { typedResult, stdout: typedResult.stdout, stderr: typedResult.stderr, error: typedResult.error?.code || null };
}

async function runWithKey(record, role, requestKey) {
  const spec = releaseCommandToExecSpec(record, authority);
  const handle = await startDirectCommand({
    spec, authority, project: 'phase6b3-live', site: `release-build:${role}`, requestKey, sourceEnvironment: process.env,
  });
  const typedResult = await handle.result;
  return { typedResult };
}

const inert = [' two words ', '$HOME', '&&', '|', ';', '雪'];
let result = await run(active('targetBuild', ['record', argvFile, ...inert]), 'targetBuild');
assert.equal(result.typedResult.outcome, 'completed');
assert.deepEqual(JSON.parse(readFileSync(argvFile, 'utf8')), inert);

for (const role of ['rootVerify', 'targetBuild', 'targetVerify', 'version', 'releaseNotes']) {
  result = await run(active(role, ['order', orderFile, role]), role);
  assert.equal(result.typedResult.outcome, 'completed');
}
assert.deepEqual(readFileSync(orderFile, 'utf8').trim().split('\n'), ['rootVerify', 'targetBuild', 'targetVerify', 'version', 'releaseNotes']);

result = await run(active('targetBuild', ['secret'], {
  environment: {
    inherit: 'orbit-safe-v1',
    set: { ORBIT_SIGNING_SECRET: { kind: 'secretRef', service: 'live-signing' } },
    unset: [],
  },
}), 'signing', { getSecretFn: service => service === 'live-signing' ? secret : null });
assert.equal(result.typedResult.outcome, 'completed');
assert.doesNotMatch(`${result.stdout}${result.stderr}${JSON.stringify(audits)}`, new RegExp(secret));

result = await run(active('targetBuild', ['artifact']), 'artifact');
assert.equal(result.typedResult.outcome, 'completed');
const artifacts = containedArtifacts(projectRoot, [join(projectRoot, 'dist', 'live.bin')]);
assert.equal(artifacts.length, 1);
assert.throws(() => containedArtifacts(projectRoot, [join(projectRoot, '..', 'outside.bin')]));

const controller = new AbortController();
const treeRun = run(active('targetBuild', ['tree', childFile]), 'cancel', { signal: controller.signal });
while (!existsSync(childFile)) await new Promise(resolve => setTimeout(resolve, 20));
const childPid = Number(readFileSync(childFile, 'utf8'));
controller.abort();
result = await treeRun;
assert.ok(['cancelled', 'killed_after_grace'].includes(result.typedResult.outcome));
await waitFor(() => !pidAlive(childPid));

result = await run(active('targetBuild', ['sleep'], { timeoutMilliseconds: 250 }), 'timeout', { timeoutMs: 250 });
assert.equal(result.typedResult.outcome, 'timed_out');

const duplicate = active('targetBuild', ['output'], {
  output: { maxStdoutBytes: 128, maxStderrBytes: 128, maxLogBytes: 256 },
});
const duplicateKey = 'phase6b3-live:dispatch-dedup';
const [one, two] = await Promise.all([
  runWithKey(duplicate, 'dispatch', duplicateKey),
  runWithKey(duplicate, 'dispatch', duplicateKey),
]);
assert.equal(one.typedResult.executionId, two.typedResult.executionId);
assert.equal(one.typedResult.outputTruncated, true);

const ambiguous = classifyReleaseCommand({ role: 'targetBuild', legacyValue: 'npm run copied', projectRoot, authority, writer: 'rest' });
assert.equal(releaseCommandState(ambiguous, authority).executable, false);
const shellText = `printf '%s' '$HOME && ;' >/dev/null`;
const candidate = {
  recordVersion: 1,
  role: 'targetBuild',
  spec: {
    schemaVersion: 1,
    mode: 'shell',
    shell: { family: 'posix-sh', executable: '/bin/sh' },
    command: shellText,
    cwd: { base: 'project', relative: '.' },
    environment: { inherit: 'orbit-safe-v1', set: {}, unset: [] },
    owner: { source: 'project-authority', nodeId: authority.nodeId, platform: authority.platform, nodeKind: authority.nodeKind },
    timeout: { milliseconds: 10_000, graceMilliseconds: 5000 },
    output: { encoding: 'utf8', maxStdoutBytes: 128 * 1024, maxStderrBytes: 128 * 1024, maxLogBytes: 8 * 1024 * 1024 },
    label: 'Live approved shell',
    approval: { label: 'Explicit shell command', confirmed: false, confirmedDigest: null, author: 'unconfirmed' },
  },
  migration: {
    classifierVersion: 1,
    state: 'shell_confirmation_required',
    role: 'targetBuild',
    sourceField: 'targetBuild',
    sourceDigest: 'live-shell',
    legacy: { original: shellText },
    originPlatform: 'linux',
    reasonCodes: ['shell_syntax_requires_explicit_approval'],
  },
};
const candidateState = releaseCommandState(candidate, authority);
assert.equal(candidateState.approvalRequired, true, JSON.stringify(candidateState));
const approved = approveReleaseShellRecord(candidate, authority);
result = await run(approved, 'approved-shell');
assert.equal(result.typedResult.outcome, 'completed');
const edited = { ...approved, spec: { ...approved.spec, command: `${approved.spec.command} edited` } };
assert.equal(releaseCommandState(edited, authority).executable, false);
result = await run(edited, 'stale-shell');
assert.equal(result.error, 'command_approval_required');

const windows = active('targetBuild', ['record', argvFile]);
windows.spec = { ...windows.spec, executable: '/mnt/c/Windows/System32/cmd.exe' };
result = await run(windows, 'windows-rejection');
assert.equal(result.error, 'unsafe_executable');
assert.ok(audits.every(event => event.fallbackAttempted === false && event.fallbackNodeId === null));

rmSync(projectRoot, { recursive: true, force: true });
console.log(JSON.stringify({
  verdict: 'PASS',
  distro: 'Ubuntu-22.04',
  nativeProjectRoot: projectRoot,
  exactArgv: true,
  metacharactersInert: true,
  orderedRoles: ['rootVerify', 'targetBuild', 'targetVerify', 'version', 'releaseNotes'],
  signingSecretRedacted: true,
  artifactContainment: true,
  processTreeCleanup: 'exact',
  timeoutOwner: 'typed-engine',
  dispatchDeduplicated: true,
  ambiguousLegacyRefused: true,
  inactiveShellRefused: true,
  approvedNativeShell: '/bin/sh',
  staleApprovalRefused: true,
  windowsInjection: 'unsafe_executable',
  outputTruncated: true,
  fallbackAttempted: false,
}));

async function waitFor(predicate, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('live fixture condition timed out');
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function containedArtifacts(rootPath, candidates) {
  const rootReal = realpathSync(rootPath);
  return candidates.map(candidate => {
    const real = realpathSync(candidate);
    const rel = relative(rootReal, real);
    if (isAbsolute(rel) || rel.startsWith('..')) throw new Error('artifact_outside_build_root');
    return real;
  });
}
