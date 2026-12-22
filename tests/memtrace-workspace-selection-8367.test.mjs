import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { canonicalMemtraceMembers, parseMemtraceWorkspaceMembers, syncMemtraceWorkspaceMembers } from '../src/memtrace-workspace-members.js';
import { normalizeMemtracePath, validateMemtraceWorkspaceIdentity } from '../src/memtrace-workspace.js';

const orbit = String.raw`R:\Orbit`;
const studio = String.raw`R:\Image Studio`;
const alias = String.raw`C:\Sivants Projects\Image Studio`;
const resolvePath = async value => value === alias ? studio : value;

function cli(initial = []) {
  let members = [...initial];
  const calls = [];
  return {
    calls,
    runCli: async args => {
      calls.push(args);
      const [, action, , ...paths] = args;
      if (action === 'add') members.push(...paths);
      if (action === 'remove') members = members.filter(member => member !== paths[0]);
      return { status: 0, stdout: action === 'show' ? `  ${members.length} member(s):\n${members.map(member => `        - ${member} (ok)`).join('\n')}` : '', stderr: '' };
    },
  };
}

test('membership diff adds and removes exact argv paths, preserving spaces and junction identity', async () => {
  const mock = cli([orbit, studio]);
  const members = await syncMemtraceWorkspaceMembers({ workspaceName: 'orbit-projects', members: [alias, studio], resolvePath, runCli: mock.runCli });
  assert.deepEqual(members, [studio]);
  assert.deepEqual(mock.calls, [
    ['workspace', 'show', 'orbit-projects'],
    ['workspace', 'remove', 'orbit-projects', orbit],
    ['workspace', 'show', 'orbit-projects'],
  ]);
  const added = cli([orbit]);
  await syncMemtraceWorkspaceMembers({ workspaceName: 'orbit-projects', members: [alias, studio], resolvePath, runCli: added.runCli });
  assert.deepEqual(added.calls[1], ['workspace', 'add', 'orbit-projects', studio]);
  assert.deepEqual(added.calls[2], ['workspace', 'remove', 'orbit-projects', orbit]);
});

test('an existing duplicate alias is removed using its registry spelling', async () => {
  const mock = cli([studio, alias]);
  const members = await syncMemtraceWorkspaceMembers({ workspaceName: 'orbit-projects', members: [alias], resolvePath, runCli: mock.runCli });
  assert.deepEqual(members, [studio]);
  assert.deepEqual(mock.calls[1], ['workspace', 'remove', 'orbit-projects', alias]);
});

test('real filesystem junction aliases with spaces become one member', async () => {
  const scratch = path.resolve('.orbit/tmp');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, 'memtrace-members-'));
  try {
    const repo = path.join(root, 'Image Studio');
    const link = path.join(root, 'Projects alias');
    await mkdir(repo);
    await symlink(repo, link, process.platform === 'win32' ? 'junction' : 'dir');
    const mock = cli();
    const members = await syncMemtraceWorkspaceMembers({ workspaceName: 'orbit-projects', members: [repo, link], runCli: mock.runCli });
    assert.deepEqual(members, [await realpath(repo)]);
    assert.deepEqual(mock.calls[1], ['workspace', 'add', 'orbit-projects', await realpath(repo)]);
  } finally {
    assert.ok(root.startsWith(scratch + path.sep));
    await rm(root, { recursive: true, force: true });
  }
});

test('first save creates an empty workspace when no projects are selected', async () => {
  const mock = cli();
  const runCli = async args => mock.calls.length === 0
    ? (mock.calls.push(args), { status: 1, stderr: "memtrace workspace show: no such workspace 'orbit-projects'" })
    : mock.runCli(args);
  assert.deepEqual(await syncMemtraceWorkspaceMembers({ workspaceName: 'orbit-projects', members: [], resolvePath, runCli }), []);
  assert.deepEqual(mock.calls[1], ['workspace', 'create', 'orbit-projects']);
});

test('show parser accepts ANSI and missing paths and rejects incomplete or unknown output', () => {
  assert.deepEqual(parseMemtraceWorkspaceMembers(`  1 member(s):\n        - ${alias} \x1b[33m(missing)\x1b[0m\n`), [alias]);
  assert.throws(() => parseMemtraceWorkspaceMembers('  1 member(s):\n'), /Incomplete/);
  assert.throws(() => parseMemtraceWorkspaceMembers('connection failed'), /Could not read/);
});

test('Memtrace 1.2.17 stderr roster preserves unchanged prefixed and junction members', async () => {
  const orbitJunction = String.raw`C:\Sivants Projects\Orbit`;
  const prefixedOrbit = String.raw`\\?\R:\Orbit`;
  const prefixedBlc = String.raw`\\?\R:\BLC`;
  const resolveMember = async value => value === orbitJunction || value === prefixedOrbit
    ? orbit
    : value === prefixedBlc ? String.raw`R:\BLC` : value;
  const fixture = '\x1b[35m◆\x1b[0m  CPU  32 cores - 32 rayon threads on cores [QoS: USER_INITIATED]\n'
    + '\x1b[35m◆\x1b[0m  \x1b[1mcore\x1b[0m  (id 01M6MYQKWAWD6EDPTMQC8V3GR6)\n'
    + '    created: 2026-11-05T04:16:06.027507400+00:00\n'
    + '    data dir: C:\\Users\\orbit-user\\.memtrace\\workspaces\\data\\01M6MYQKWAWD6EDPTMQC8V3GR6\n'
    + '    2 member(s):\n'
    + `      - ${prefixedOrbit} (ok)\n`
    + `      - ${prefixedBlc} (ok)`;
  const calls = [];
  const mockRunCli = async args => {
    calls.push(args);
    return { status: 0, stdout: '', stderr: fixture };
  };
  assert.equal(normalizeMemtracePath(prefixedOrbit), normalizeMemtracePath(orbit));
  assert.deepEqual(
    [...(await canonicalMemtraceMembers([orbitJunction, prefixedOrbit], { resolvePath: resolveMember })).keys()],
    [normalizeMemtracePath(orbit)],
  );
  assert.deepEqual(parseMemtraceWorkspaceMembers(fixture), [prefixedOrbit, prefixedBlc]);
  assert.deepEqual(await syncMemtraceWorkspaceMembers({
    workspaceName: 'core',
    members: [orbitJunction, String.raw`R:\BLC`],
    resolvePath: resolveMember,
    runCli: mockRunCli,
  }), [orbit, String.raw`R:\BLC`]);
  assert.deepEqual(calls, [
    ['workspace', 'show', 'core'],
    ['workspace', 'show', 'core'],
  ]);
});

test('failed CLI read never mutates membership', async () => {
  const calls = [];
  await assert.rejects(syncMemtraceWorkspaceMembers({ workspaceName: 'orbit-projects', members: [studio], resolvePath, runCli: async args => {
    calls.push(args);
    return { status: 1, stderr: 'registry unreadable' };
  } }), /registry unreadable/);
  assert.equal(calls.length, 1);
});

function configRoutes() {
  const source = readFileSync('src/server.js', 'utf8');
  const getStart = source.indexOf("  app.get('/api/memtrace/config'");
  const getEnd = source.indexOf('  // Index-evidence probe', getStart);
  const postStart = source.indexOf("  app.post('/api/memtrace/config'");
  const postEnd = source.indexOf('  async function _memtraceProcessMetricsByPid', postStart);
  let config = { memtrace: { enabled: false }, projects: {} };
  const routes = {};
  const mock = cli([orbit]);
  const context = {
    app: { get: (url, ...handlers) => routes.get = handlers.at(-1), post: (url, ...handlers) => routes.post = handlers.at(-1) },
    requireLocalhost: () => {}, express: { json: () => () => {} },
    loadConfig: () => structuredClone(config), saveConfig: value => { config = structuredClone(value); },
    _resolveMemtraceWorkspaceSettings: cfg => ({ ...cfg.memtrace, defaultWorkspacePath: 'R:\\', workspacePath: cfg.memtrace.workspacePath }),
    _isMemtraceEnabled: cfg => cfg.memtrace.enabled,
    resolveCanonicalProjectsRoot: () => 'R:\\',
    setCanonicalProjectsRoot: cfg => { cfg.memtrace.workspaceMode = 'parent'; },
    _memtraceWorkspaceMigrationState: () => null, _memtraceMemberAliases: async () => ({ [alias]: studio }),
    syncMemtraceWorkspaceMembers: options => syncMemtraceWorkspaceMembers({ ...options, resolvePath }),
    _memtraceRunWorkspaceCli: mock.runCli,
  };
  vm.runInNewContext(source.slice(getStart, getEnd) + source.slice(postStart, postEnd), context);
  async function request(method, body) {
    let status = 200, data;
    const response = { status: value => (status = value, response), json: value => { data = value; } };
    await routes[method]({ body }, response);
    assert.equal(status, 200, JSON.stringify(data));
    return data;
  }
  return { request, getConfig: () => config, mock };
}

test('config POST/GET round-trip named members while disabled; parent switch preserves selection', async () => {
  const route = configRoutes();
  const saved = await route.request('post', { workspaceMode: 'named', workspaceName: 'orbit-projects', members: [alias, studio] });
  assert.deepEqual(saved.members, [studio]);
  const read = await route.request('get');
  assert.equal(read.workspaceMode, 'named');
  assert.equal(read.workspaceName, 'orbit-projects');
  assert.deepEqual(read.members, [studio]);
  assert.equal(read.enabled, false);
  assert.equal(route.getConfig().memtrace.enabled, false);
  assert.ok(route.mock.calls.every(args => args[0] === 'workspace'));
  await route.request('post', { workspaceMode: 'parent' });
  const parent = await route.request('get');
  assert.equal(parent.workspaceMode, 'parent');
  assert.equal(parent.workspaceName, 'orbit-projects');
  assert.deepEqual(parent.members, [studio]);
});

function panel() {
  const source = readFileSync('src/modules/memtrace-panel.js', 'utf8');
  const context = { console, state: { statuses: [], _memtraceEnabled: false }, esc: String, escJsAttr: value => String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'"), setTimeout, clearTimeout, AbortController, URL };
  context.window = context;
  vm.runInNewContext(source, context);
  context.renderMemtraceView = () => {};
  context.showToast = () => {};
  context._memtraceCurrentProjectStatus = () => null;
  context.memtraceRestartDaemon = () => { throw new Error('Saving must never restart'); };
  return context;
}

test('disabled panel saves checkbox and parent mode without any daemon start', async () => {
  const ctx = panel();
  ctx.state.statuses = [{ slug: 'studio', project: 'Image Studio', path: alias }];
  assert.match(ctx._memtraceProjectsListHtml(), /Index with Memtrace/);
  const requests = [];
  ctx.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({ url, body });
    return { ok: true, json: async () => ({ ...body, members: body.members || [studio], memberAliases: { [alias]: studio } }) };
  };
  await ctx.memtraceSelectProject('studio', true);
  assert.equal(requests[0].body.workspaceMode, 'named');
  assert.equal(requests[0].body.workspaceName, 'orbit-projects');
  assert.deepEqual(requests[0].body.members, [alias]);
  ctx._memtraceWorkspaceMembers = [studio];
  assert.equal(ctx._memtraceProjectSelected(ctx._memtraceProjectChoices()[0]), true);
  await ctx.memtraceSelectProject('studio', false);
  assert.deepEqual(requests[1].body.members, []);
  await ctx.memtraceApplyWorkspaceMode('parent');
  assert.equal(requests[2].body.workspaceMode, 'parent');
  assert.ok(requests.every(request => request.url === '/api/memtrace/config'));
  const html = ctx._memtraceWorkspaceSelectionHtml();
  assert.match(html, /All projects \(parent\)/);
  assert.match(html, /next daemon start/);
  assert.doesNotMatch(html, /memtraceConfirmRestart/);
  assert.match(ctx._memtraceProjectsListHtml(), /Index with Memtrace/);
});

test('explicit named roster can select only Orbit, exclude Orbit, or be empty', () => {
  for (const members of [[orbit], [studio], []]) {
    const result = validateMemtraceWorkspaceIdentity({ workspaceMode: 'named', workspaceName: 'orbit-projects', projectRoot: orbit,
      requiredRepoPaths: members, repos: members.map(path => ({ repo_id: path, path })), health: { workspace_name: 'orbit-projects' } });
    assert.equal(result.state, 'correct');
  }
});
