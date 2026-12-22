import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { get } from 'node:http';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { promisify } from 'node:util';
import { execFile } from '../src/managed-child-process.js';
import { prepareAgentBrowserRuntime } from '../src/agent-browser-runtime.js';
import { createAgentHostRuntime, installedMacAutomationBrowsers } from '../src/agent-host-runtime.js';
import { prepareLinkedWorktreeGitPolicy, resolveLinkedWorktreeGitBoundary } from '../src/linked-worktree-git-boundary.js';
import { nativeVerificationForRow, nativeVerificationInstructions } from '../src/native-verification-contract.js';
import { computeApprovalSubjectHash } from '../src/dispatch-approval-authority.js';
import { testFixtureEnvironment } from '../scripts/test-fixture-environment.mjs';

const exec = promisify(execFile);
const capability = { version: 2, kind: 'postgres16-firebase-auth-http-browser' };
const row = { project: 'test', content: 'publication: review-only\npublication_branch: codex/review', metadata: { nativeVerification: capability } };
test('#8401 HTTP/browser scope requires an explicit typed approval subject; v1 receipts remain stable', () => {
  const input = { row, projectConfig: {}, runner: 'codex', executionBoundary: 'workspace-only', platform: 'darwin' };
  assert.deepEqual(nativeVerificationForRow(input), capability);
  const old = { ...row, metadata: { nativeVerification: { version: 1, kind: 'postgres16-firebase-auth' } } };
  assert.equal(computeApprovalSubjectHash(old), computeApprovalSubjectHash({ ...row, metadata: {} }));
  assert.notEqual(computeApprovalSubjectHash(row), computeApprovalSubjectHash(old));
  assert.notEqual(computeApprovalSubjectHash(row), computeApprovalSubjectHash({ ...row, metadata: { nativeVerification: { ...capability, kind: 'postgres16' } } }));
  assert.throws(() => nativeVerificationForRow({ ...input, row: { ...row, metadata: { nativeVerification: { ...capability, socketPath: '/caller.sock' } } } }));
  assert.match(nativeVerificationInstructions(capability), /ORBIT_NATIVE_HTTP_SOCKET/);
  assert.match(nativeVerificationInstructions(old.metadata.nativeVerification), /Browsers and direct external command traffic\nare unavailable/);
});

test('#8401 run-owned HTTP relay preserves its exact destination/port across handoff and closes with its owner', async () => {
  const root = realpathSync(mkdtempSync(resolve('.orbit/tmp/relay-')));
  const path = join(root, 'http.sock');
  // Use a short socket root: actual Darwin sun_path, not a new budget.
  const sockets = realpathSync(mkdtempSync(join(tmpdir(), 'h-')));
  const socketPath = join(sockets, 'host.sock'), httpPath = join(sockets, 'http.sock');
  const app = createServer((_req, res) => res.end('exact-app'));
  const settings = { executionRoot: root, profileDirs: [], maxAttempts: 2, browsers: [], socketPath, http: { socketPath: httpPath } };
  assert.throws(() => createAgentHostRuntime({ ...settings, http: { socketPath: path } }), /exact owned/);
  let host = createAgentHostRuntime(settings);
  const request = url => new Promise((resolve, reject) => get(url, { agent: false }, res => {
    let body = ''; res.on('data', data => body += data); res.on('end', () => resolve(body));
  }).on('error', reject));
  try {
    await new Promise(resolve => app.listen(httpPath, resolve)); await host.ready;
    assert.equal(await request(host.env.ORBIT_NATIVE_HTTP_URL), 'exact-app');
    const spec = host.launchSpec(), url = host.env.ORBIT_NATIVE_HTTP_URL;
    await host.close(); host = createAgentHostRuntime(spec); await host.ready;
    assert.equal(host.env.ORBIT_NATIVE_HTTP_URL, url);
    assert.equal(await request(url), 'exact-app');
    await host.close();
    await assert.rejects(request(url));
  } finally { await host.close(); await new Promise(resolve => app.close(resolve)); rmSync(sockets, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); }
});

test('#8401 real Mac exact native HTTP socket and isolated headless desktop/mobile browser retain denials', {
  skip: process.platform !== 'darwin' || !existsSync(join(homedir(), '.orbit/native-tools/firebase-auth/node_modules/firebase-tools/package.json'))
    || !installedMacAutomationBrowsers().some(path => path.endsWith('/chrome-headless-shell'))
    ? 'Requires Mac and operator-installed official Auth and automation headless shell' : false,
}, async t => {
  const root = realpathSync(mkdtempSync(resolve('.orbit/tmp/http-browser-')));
  const repository = join(root, 'repository'), worktree = join(root, 'assigned'); mkdirSync(repository);
  const env = testFixtureEnvironment();
  const git = (...args) => exec('git', args, { cwd: repository, env });
  await git('init', '-b', 'master'); await git('config', 'user.name', 'Scoped browser fixture'); await git('config', 'user.email', 'fixture@orbit.invalid');
  writeFileSync(join(repository, 'seed'), 'fixture'); await git('add', 'seed'); await git('commit', '-m', 'fixture');
  await git('worktree', 'add', '-b', 'run/q8401', worktree, 'HEAD');
  const socketRoot = realpathSync(mkdtempSync(join(tmpdir(), 'h-')));
  const runtime = prepareAgentBrowserRuntime({ executionRoot: worktree, queueRowId: 8401, nativeVerification: capability, nativeSocketRoot: socketRoot,
    nativeFirebaseAuthRoot: join(homedir(), '.orbit/native-tools/firebase-auth') });
  const foreign = createServer((_req, res) => res.end('forbidden'));
  t.after(async () => { await runtime.stop(); runtime.close('test'); await new Promise(resolve => foreign.close(resolve)); rmSync(socketRoot, { recursive: true, force: true }); });
  await runtime.ready(); await new Promise(resolve => foreign.listen(0, '127.0.0.1', resolve));
  const refuse = value => new Promise((resolveResult, reject) => {
    const socket = connect(runtime.env.ORBIT_AGENT_HOST_SOCKET); let result = '';
    socket.on('error', reject);
    socket.on('connect', () => socket.write(JSON.stringify({ token: runtime.env.ORBIT_AGENT_HOST_TOKEN, ...value }) + '\n'));
    socket.on('data', data => result += data);
    socket.on('end', () => resolveResult(JSON.parse(result.trim()).error));
  });
  const chrome = installedMacAutomationBrowsers().find(path => path.endsWith('/Google Chrome'));
  if (chrome) assert.match(await refuse({ kind: 'browser', executable: chrome, profileDir: runtime.profileDirs[0], args: ['--remote-debugging-pipe'] }), /approved location/);
  assert.match(await refuse({ kind: 'browser', executable: runtime.env.ORBIT_NATIVE_BROWSER_EXECUTABLE,
    profileDir: runtime.profileDirs[0], args: ['--remote-debugging-port=0'] }), /debugging pipe/);
  const executable = runtime.env.ORBIT_NATIVE_BROWSER_EXECUTABLE;
  assert.ok(executable, 'An installed automation browser is required');
  const secret = join(root, 'private-file'); writeFileSync(secret, 'not browser-readable');
  const policy = prepareLinkedWorktreeGitPolicy({ boundary: resolveLinkedWorktreeGitBoundary({ worktreePath: worktree, repositoryRoot: repository, queueRowId: 8401 }), runner: 'codex', queueRowId: 8401,
    supplementalReadOnlyDirs: [...runtime.readOnlyDirs, resolve('tests/helpers')], nativeVerification: runtime.nativeDescriptor });
  const result = await exec('/opt/homebrew/bin/codex', ['sandbox', ...policy.args, '--', runtime.env.ORBIT_AGENT_HOST_NODE, resolve('tests/helpers/native-http-browser-8401.cjs')], {
    cwd: worktree, env: { ...env, ...runtime.env, ORBIT_TEST_BROWSER_EXECUTABLE: executable,
      ORBIT_TEST_FOREIGN_HTTP_URL: `http://127.0.0.1:${foreign.address().port}`, ORBIT_TEST_PRIVATE_FILE: secret },
  });
  assert.match(result.stdout, /NATIVE_HTTP_BROWSER_EXACT_SCOPE_OK/);
  for (const name of ['desktop', 'mobile']) assert.equal(readFileSync(join(worktree, `capture-${name}.png`)).subarray(1, 4).toString(), 'PNG');
});
