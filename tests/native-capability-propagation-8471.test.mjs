// #8471: People q1580 carried row metadata nativeVerification
// {version:2, kind:'postgres16-firebase-auth-http-browser'} but its launch
// supplied no ORBIT_NATIVE_HTTP_SOCKET/URL/BROWSER_EXECUTABLE because the
// running host predated the #8401 lane. These cases exercise the recovered
// propagation path end to end up to the sandbox policy WITHOUT starting
// PostgreSQL, the Auth emulator or a browser: the runtime only binds its
// run-owned host socket and kernel-assigned HTTP relay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { execFile } from '../src/managed-child-process.js';
import { prepareAgentBrowserRuntime } from '../src/agent-browser-runtime.js';
import { prepareLinkedWorktreeGitPolicy, resolveLinkedWorktreeGitBoundary } from '../src/linked-worktree-git-boundary.js';
import { testFixtureEnvironment } from '../scripts/test-fixture-environment.mjs';

const exec = promisify(execFile);
const V2 = Object.freeze({ version: 2, kind: 'postgres16-firebase-auth-http-browser' });
const V1_AUTH = Object.freeze({ version: 1, kind: 'postgres16-firebase-auth' });
const mac = process.platform === 'darwin' ? false : 'Scoped native lane is Mac-only';

// Darwin sun_path is bounded at 104 bytes, so sockets need a short root; the
// production root is ~/.orbit. Everything here is removed in t.after.
async function fixture(t, { headlessShell = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'n8471-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  if (headlessShell) {
    const shell = join(home, 'Library', 'Caches', 'ms-playwright', 'chromium_headless_shell-1', 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell');
    mkdirSync(join(shell, '..'), { recursive: true });
    writeFileSync(shell, '#!/bin/sh\nexit 99\n');
    chmodSync(shell, 0o700);
  } else {
    mkdirSync(home, { recursive: true });
  }
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = previousHome; });
  const authRoot = join(root, 'auth');
  const firebaseTools = join(authRoot, 'node_modules', 'firebase-tools');
  mkdirSync(join(firebaseTools, 'lib', 'bin'), { recursive: true });
  writeFileSync(join(firebaseTools, 'package.json'), JSON.stringify({ name: 'firebase-tools', version: '15.34.2' }));
  writeFileSync(join(firebaseTools, 'lib', 'bin', 'firebase.js'), 'throw new Error("never executed by #8471 tests");\n');
  const sockets = join(root, 's');
  mkdirSync(sockets);
  const repository = join(root, 'repository'), worktree = join(root, 'assigned');
  mkdirSync(repository);
  const env = testFixtureEnvironment();
  const git = (...args) => exec('git', args, { cwd: repository, env });
  await git('init', '-q', '-b', 'master');
  await git('config', 'user.name', 'Native propagation fixture');
  await git('config', 'user.email', 'fixture@orbit.invalid');
  writeFileSync(join(repository, 'seed'), 'fixture');
  await git('add', 'seed');
  await git('commit', '-q', '-m', 'fixture');
  await git('worktree', 'add', '-q', '-b', 'run/q8471', worktree, 'HEAD');
  return { root, worktree, repository, authRoot, sockets };
}

function prepare(f, nativeVerification) {
  return prepareAgentBrowserRuntime({ executionRoot: f.worktree, queueRowId: 8471, nativeVerification,
    nativeSocketRoot: f.sockets, nativeFirebaseAuthRoot: f.authRoot });
}

// Everything the launch hands to the sandbox is fixed synchronously at prepare
// time, before any socket is bound.
test('#8471 approved v2 capability mints the exact descriptor, headless shell and Codex socket policy', { skip: mac }, async t => {
  const f = await fixture(t);
  const runtime = prepare(f, V2);
  const settled = runtime.ready().catch(error => error);
  t.after(async () => { await settled; await runtime.stop().catch(() => {}); runtime.close('test'); });
  const descriptor = runtime.nativeDescriptor;
  assert.equal(descriptor.version, 2);
  assert.equal(descriptor.kind, V2.kind);
  assert.deepEqual(descriptor.socketPaths,
    ['host.sock', '.s.PGSQL.5432', 'auth.sock', 'http.sock'].map(name => join(descriptor.socketDir, name)));
  assert.ok(descriptor.socketDir.startsWith(`${realpathSync(f.sockets)}/n-`), 'Socket directory is minted by the run host, not the row');
  assert.equal(descriptor.httpSocket, join(descriptor.socketDir, 'http.sock'));
  assert.match(descriptor.providerSha256, /^[0-9a-f]{64}$/);
  assert.match(descriptor.firebaseAuthRuntimeSha256, /^[0-9a-f]{64}$/);
  assert.equal(runtime.env.ORBIT_NATIVE_POSTGRES, 'run-host-v1');
  assert.match(runtime.env.ORBIT_NATIVE_BROWSER_EXECUTABLE, /\/chrome-headless-shell$/);
  assert.ok(runtime.env.ORBIT_NATIVE_BROWSER_EXECUTABLE.startsWith(realpathSync(join(f.root, 'home'))));

  // The same descriptor is what the launch hands to the Codex sandbox policy:
  // exactly these four Unix sockets, no local binding, no upstream proxy.
  const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: f.worktree, repositoryRoot: f.repository, queueRowId: 8471 });
  const policy = prepareLinkedWorktreeGitPolicy({ boundary, runner: 'codex', queueRowId: 8471,
    supplementalReadOnlyDirs: runtime.readOnlyDirs, nativeVerification: descriptor });
  const args = policy.args.join('\n');
  for (const socket of descriptor.socketPaths) assert.ok(args.includes(`"${socket}"="allow"`), socket);
  assert.match(args, /allow_local_binding=false/);
  assert.match(args, /allow_upstream_proxy=false/);
  assert.match(args, /domains=\{\}/);

  for (const tampered of [
    { ...descriptor, socketPaths: [...descriptor.socketPaths.slice(0, 3), join(f.root, 'foreign.sock')] },
    { ...descriptor, httpSocket: join(f.root, 'foreign.sock') },
    { ...descriptor, version: 1, kind: 'postgres16-firebase-auth' },
  ]) {
    assert.throws(() => prepareLinkedWorktreeGitPolicy({ boundary, runner: 'codex', queueRowId: 8471, nativeVerification: tampered }),
      /Scoped (native|HTTP) verification/);
  }
  assert.throws(() => prepareLinkedWorktreeGitPolicy({ boundary, runner: 'claude', queueRowId: 8471, nativeVerification: descriptor }));
});

// Requires binding the run host's Unix socket and loopback relay.
test('#8471 bound v2 host publishes ORBIT_NATIVE_HTTP_SOCKET/URL on the exact Unix transport', { skip: mac }, async t => {
  const f = await fixture(t);
  const runtime = prepare(f, V2);
  t.after(async () => { await runtime.stop(); runtime.close('test'); });
  await runtime.ready();
  const descriptor = runtime.nativeDescriptor;
  assert.equal(runtime.env.ORBIT_AGENT_HOST_SOCKET, descriptor.socketPaths[0]);
  assert.equal(runtime.env.ORBIT_AGENT_HOST_PORT, undefined, 'Native host uses its exact Unix socket, not TCP');
  assert.equal(runtime.env.ORBIT_NATIVE_HTTP_SOCKET, descriptor.httpSocket);
  const url = new URL(runtime.env.ORBIT_NATIVE_HTTP_URL);
  assert.equal(url.hostname, '127.0.0.1');
  assert.ok(Number(url.port) > 0, 'Relay port is kernel-assigned');
});

test('#8471 v1 Auth capability gets no HTTP relay or browser executable', { skip: mac }, async t => {
  const f = await fixture(t);
  const runtime = prepare(f, V1_AUTH);
  const settled = runtime.ready().catch(error => error);
  t.after(async () => { await settled; await runtime.stop().catch(() => {}); runtime.close('test'); });
  assert.equal(runtime.nativeDescriptor.socketPaths.length, 3);
  assert.equal(runtime.nativeDescriptor.httpSocket, undefined);
  for (const key of ['ORBIT_NATIVE_HTTP_SOCKET', 'ORBIT_NATIVE_HTTP_URL', 'ORBIT_NATIVE_BROWSER_EXECUTABLE']) {
    assert.equal(runtime.env[key], undefined, key);
  }
});

test('#8471 v2 without an installed headless shell is refused before any scope, socket or env is minted', { skip: mac }, async t => {
  const f = await fixture(t, { headlessShell: false });
  assert.throws(() => prepare(f, V2), /requires an installed automation headless shell/);
  assert.equal(existsSync(join(f.worktree, '.orbit', 'tmp', 'q8471-browser')), false);
  assert.deepEqual(readdirSync(f.sockets), []);
  assert.throws(() => prepare(f, { version: 3, kind: V2.kind }), /Unsupported scoped native verification capability/);
});
