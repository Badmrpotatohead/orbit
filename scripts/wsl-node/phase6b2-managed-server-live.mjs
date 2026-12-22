import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import {
  approveManagedShellRecord,
  classifyManagedServerInput,
  createManagedServerExecSpec,
  managedServerAuthority,
  managedServerCommandState,
  normalizeManagedServerRecord,
} from '../../src/managed-server-command.js';
import {
  _resetServerStateForTests,
  getServerLogs,
  getServerStatuses,
  startServer,
  stopServer,
} from '../../src/servers.js';

const root = process.env.ORBIT_LIVE_ROOT;
const nativeNode = process.env.ORBIT_NATIVE_NODE;
assert.match(root || '', /^\/(?:home\/[^/]+|root)\/orbit-phase6b2-5802$/);
assert.match(nativeNode || '', /^\/(?:home\/[^/]+|root)\//);
const projectRoot = join(root, 'fixture');
const bin = join(projectRoot, 'bin');
const fixture = join(bin, 'managed-server-fixture');
const fixtureJs = join(projectRoot, 'managed-server-fixture.mjs');
const argvPath = join(projectRoot, 'argv.json');
const childPidPath = join(projectRoot, 'child.pid');
const npmArgvPath = join(projectRoot, 'npm-argv.json');
const port = 31802;

mkdirSync(bin, { recursive: true });
mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({
  projectsRoot: projectRoot,
  projects: {},
}));
writeFileSync(fixture, `#!/bin/sh
exec "${nativeNode}" "${fixtureJs}" "$@"
`);
chmodSync(fixture, 0o755);
writeFileSync(fixtureJs, `
import { spawn } from '../../src/managed-child-process.js';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
const argvPath = process.argv[2];
const childPidPath = process.argv[3];
writeFileSync(argvPath, JSON.stringify(process.argv.slice(4)));
const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: false, stdio: 'ignore' });
writeFileSync(childPidPath, String(child.pid));
process.stdout.write('x'.repeat(4096));
process.stderr.write('fixture-stderr\\n');
const server = createServer(socket => socket.end('ok'));
server.listen(Number(process.env.PORT), '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`);

const authority = managedServerAuthority(projectRoot);
assert.equal(authority.nodeKind, 'wsl');
assert.equal(authority.platform, 'linux');
const exactArgs = [' two words ', '$HOME', '&&', '|', ';', '雪'];
const spec = createManagedServerExecSpec({
  executable: fixture,
  args: [argvPath, childPidPath, ...exactArgs],
  cwd: '.',
  authority,
  environment: {
    inherit: 'orbit-safe-v1',
    set: { PORT: { kind: 'literal', value: String(port) } },
    unset: [],
  },
  output: { maxStdoutBytes: 128, maxStderrBytes: 128, maxLogBytes: 256 },
});
const record = normalizeManagedServerRecord({
  name: 'fixture',
  commandSpec: spec,
  port,
  cwd: '.',
  _projectPath: projectRoot,
}, { projectRoot, authority, writer: 'detector' });

const first = await startServer('live', 'fixture', record);
assert.equal(first.ok, true, first.error);
await waitFor(() => existsSync(argvPath));
assert.deepEqual(JSON.parse(readFileSync(argvPath, 'utf8')), exactArgs);
await waitFor(() => getServerStatuses('live').find(row => row.name === 'fixture')?.readiness === 'ready');
const firstStatus = getServerStatuses('live').find(row => row.name === 'fixture');
assert.equal(firstStatus.commandMode, 'exec');
assert.equal(firstStatus.migrationState, 'migrated_exec_active');
assert.match(firstStatus.cwd, new RegExp(`^${escapeRegExp(projectRoot)}`));
const firstPid = firstStatus.pid;
const firstChildPid = Number(readFileSync(childPidPath, 'utf8'));
assert.equal(stopServer('live', 'fixture').ok, true);
await waitFor(() => !pidAlive(firstPid) && !pidAlive(firstChildPid), 10_000);
await waitFor(() => !!getServerStatuses('live').find(row => row.name === 'fixture')?.lastTypedResult, 10_000);
const stopped = getServerStatuses('live').find(row => row.name === 'fixture');
assert.equal(stopped.lastTypedResult.outputTruncated, true);
assert.match(stopped.lastTypedResult.stderr, /fixture-stderr/);
assert.ok(getServerLogs('live', 'fixture', 20).join('\n').length < 4096);

rmSync(argvPath, { force: true });
rmSync(childPidPath, { force: true });
const restarted = await startServer('live', 'fixture', record);
assert.equal(restarted.ok, true);
assert.notEqual(restarted.pid, firstPid);
await waitFor(() => existsSync(childPidPath));
const restartChildPid = Number(readFileSync(childPidPath, 'utf8'));
assert.equal(stopServer('live', 'fixture').ok, true);
await waitFor(() => !pidAlive(restarted.pid) && !pidAlive(restartChildPid), 10_000);

const packageRaw = JSON.stringify({ scripts: { live: `${nativeNode} ${fixtureJs} ${argvPath} ${childPidPath}` } }, null, 2);
writeFileSync(join(projectRoot, 'package.json'), packageRaw);
const npmFixture = join(bin, 'npm');
writeFileSync(npmFixture, `#!/bin/sh
printf '["%s","%s"]' "$1" "$2" > "${npmArgvPath}"
if [ "$1" != "run" ] || [ "$2" != "live" ]; then exit 64; fi
exec "${nativeNode}" "${fixtureJs}" "${argvPath}" "${childPidPath}" detector-mode
`);
chmodSync(npmFixture, 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;
const trusted = classifyManagedServerInput({
  command: 'npm run live',
  cwd: '.',
  port: port + 1,
  detectorProvenance: {
    version: 1,
    kind: 'package-json-script',
    sourceRelative: 'package.json',
    scriptName: 'live',
    manifestDigest: createHash('sha256').update(packageRaw).digest('hex'),
    scriptDigest: createHash('sha256').update(`${nativeNode} ${fixtureJs} ${argvPath} ${childPidPath}`).digest('hex'),
  },
}, { projectRoot, authority, writer: 'detector' });
assert.equal(trusted.commandMigration.state, 'migrated_exec_active');
assert.deepEqual(trusted.commandSpec.args, ['run', 'live']);
rmSync(argvPath, { force: true });
rmSync(childPidPath, { force: true });
const trustedRecord = {
  name: 'trusted',
  command: 'npm run live',
  port: port + 1,
  cwd: '.',
  _projectPath: projectRoot,
  managedServerRecordVersion: 1,
  ...trusted,
};
const trustedStarted = await startServer('live', 'trusted', trustedRecord);
assert.equal(trustedStarted.ok, true, trustedStarted.error);
await waitFor(() => existsSync(npmArgvPath) && existsSync(childPidPath));
assert.deepEqual(JSON.parse(readFileSync(npmArgvPath, 'utf8')), ['run', 'live']);
const trustedChildPid = Number(readFileSync(childPidPath, 'utf8'));
assert.equal(stopServer('live', 'trusted').ok, true);
await waitFor(() => !pidAlive(trustedStarted.pid) && !pidAlive(trustedChildPid), 10_000);
const ambiguous = classifyManagedServerInput({ command: 'npm run live' }, { projectRoot, authority, writer: 'rest' });
assert.equal(ambiguous.commandMigration.state, 'edit_required');

const candidate = normalizeManagedServerRecord({
  name: 'shell',
  command: `printf '' >/dev/null; exec "${nativeNode}" "${fixtureJs}" "${argvPath}" "${childPidPath}" shell-mode`,
  port,
  cwd: '.',
  _projectPath: projectRoot,
}, { projectRoot, authority, writer: 'detector' });
assert.equal(candidate.commandMigration.state, 'shell_confirmation_required');
const approved = approveManagedShellRecord(candidate, authority);
assert.equal(managedServerCommandState(approved, { projectRoot, authority }).migrationState, 'migrated_exec_active');
rmSync(argvPath, { force: true });
rmSync(childPidPath, { force: true });
const shellStarted = await startServer('live', 'shell', approved);
assert.equal(shellStarted.ok, true, shellStarted.error);
await waitFor(() => existsSync(argvPath) && existsSync(childPidPath));
assert.deepEqual(JSON.parse(readFileSync(argvPath, 'utf8')), ['shell-mode']);
const shellChildPid = Number(readFileSync(childPidPath, 'utf8'));
assert.equal(stopServer('live', 'shell').ok, true);
await waitFor(() => !pidAlive(shellStarted.pid) && !pidAlive(shellChildPid), 10_000);
const stale = { ...approved, commandSpec: { ...approved.commandSpec, command: `${approved.commandSpec.command} edited` } };
assert.equal(managedServerCommandState(stale, { projectRoot, authority }).migrationState, 'shell_confirmation_required');
const staleStart = await startServer('live', 'stale-shell', { ...stale, name: 'stale-shell' });
assert.equal(staleStart.ok, false);
assert.equal(staleStart.code, 'command_approval_required');

const windowsInjected = normalizeManagedServerRecord({
  name: 'windows',
  commandSpec: createManagedServerExecSpec({
    executable: '/mnt/c/Windows/System32/cmd.exe',
    args: ['/c', 'echo'],
    cwd: '.',
    authority,
  }),
  _projectPath: projectRoot,
}, { projectRoot, authority, writer: 'rest' });
const rejected = await startServer('live', 'windows', windowsInjected);
assert.equal(rejected.ok, false);
assert.equal(rejected.code, 'unsafe_executable');

const auditText = readFileSync(join(process.env.ORBIT_CONFIG_DIR, 'orbit.log'), 'utf8');
assert.match(auditText, /typed-command-audit/);
assert.doesNotMatch(auditText, /\$HOME| two words |fixture-stderr/);
assert.match(auditText, /"fallbackAttempted":false/);

_resetServerStateForTests();
rmSync(projectRoot, { recursive: true, force: true });
console.log(JSON.stringify({
  verdict: 'PASS',
  distro: 'Ubuntu-22.04',
  nativeProjectRoot: projectRoot,
  directArgvExact: true,
  metacharactersInert: true,
  readiness: 'ready',
  processTreeCleanup: 'exact',
  restartIdentityDistinct: true,
  trustedDetectorClassified: true,
  trustedDetectorExecuted: true,
  ambiguousLegacyRefused: true,
  approvedShellExecuted: true,
  staleShellApprovalRefused: true,
  windowsInjection: rejected.code,
  outputTruncated: stopped.lastTypedResult.outputTruncated,
  fallbackAttempted: false,
}));

async function waitFor(predicate, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  assert.fail('live fixture condition timed out');
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
