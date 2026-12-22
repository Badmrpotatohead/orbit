// #7927b — the Changes pane's server routes, mounted for real and driven against a
// fixture repository through the production (off-thread) git runner. The fixture-repo
// suite covers the computation with an injected runner; this covers what the renderer
// actually calls: the route resolves the Session's own folder and recorded base, and
// a diff can only be read for a file the change list already named.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const testOrbitDir = mkdtempSync(join(tmpdir(), 'orbit-7927b-routes-'));
const testProjectsDir = join(testOrbitDir, 'projects');
mkdirSync(join(testProjectsDir, 'fixture'), { recursive: true });
writeFileSync(join(testOrbitDir, 'config.json'), JSON.stringify({
  projectsRoot: testProjectsDir,
  projects: { fixture: { path: join(testProjectsDir, 'fixture'), display_name: 'Fixture' } },
}));
process.env.ORBIT_CONFIG_DIR = testOrbitDir;
process.env.ORBIT_AGENT_SESSIONS = '1';
process.env.ORBIT_IS_PACKAGED = '1';

const contentCrypto = await import('../src/agent-sessions/content-crypto.js');
const schema = await import('../src/agent-sessions/schema.js');
const sessionManager = await import('../src/agent-sessions/session-manager.js');
const routes = await import('../src/routes/agent-sessions.js');

const key = Buffer.alloc(32, 23);
contentCrypto._setContentKeyForTests(key);

// The routes module keeps its Session store open for the life of the process, so on
// Windows the database file cannot be unlinked here; the OS temp sweep owns it.
after(() => { try { rmSync(testOrbitDir, { recursive: true, force: true }); } catch { /* store still open */ } });

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function fakeApp() {
  const handlers = new Map();
  const app = {};
  for (const method of ['get', 'post', 'put', 'delete']) {
    app[method] = (path, guard, handler) => handlers.set(`${method.toUpperCase()} ${path}`, { guard, handler });
  }
  return { app, handlers };
}

async function invoke(entry, { query = {}, params = {}, body = {} } = {}) {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
  };
  await entry.handler({ query, params, body }, res);
  return res;
}

const requireLocalhost = function requireLocalhost() {};
const mounted = fakeApp();
routes.mountAgentSessionRoutes({ app: mounted.app, requireLocalhost });

const changesRoute = mounted.handlers.get('GET /api/agent-sessions/:sessionId/changes');
const diffRoute = mounted.handlers.get('GET /api/agent-sessions/:sessionId/changes/diff');
const summaryRoute = mounted.handlers.get('GET /api/agent-sessions/changes-summary');

function endedSession(displayPath, base = {}) {
  const database = schema.openAgentSessionsDatabase(join(testOrbitDir, 'agent-sessions.db'));
  schema.ensureAgentSessionsSchema(database);
  const created = sessionManager.createAgentSession(database, {
    projectId: 'fixture', agentId: 'claude-code', displayPath, cliIdentity: 'Claude Code', cliVersion: '2.1.226',
  }, key);
  database.prepare('UPDATE agent_sessions SET base_commit = ?, base_branch = ? WHERE session_id = ?')
    .run(base.commit || null, base.branch || null, created.sessionId);
  database.close();
  return created.sessionId;
}

function fixtureRepo() {
  const root = join(testOrbitDir, `repo-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(root, 'src'), { recursive: true });
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'fixture@orbit.test');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(root, 'src', 'app.js'), 'one\ntwo\nthree\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  return { root, commit: git(root, 'rev-parse', 'HEAD'), branch: git(root, 'rev-parse', '--abbrev-ref', 'HEAD') };
}

test('the Changes routes keep the localhost guard', () => {
  for (const entry of [changesRoute, diffRoute, summaryRoute]) {
    assert.ok(entry, 'route is mounted');
    assert.equal(entry.guard, requireLocalhost);
  }
});

test('an unknown Session is a 404, not an empty change list', async () => {
  const res = await invoke(changesRoute, { params: { sessionId: 'no-such-session' } });
  assert.equal(res.statusCode, 404);
});

test('a Session pinned to its base reports its own edits, with a diff only for a listed file', async () => {
  const repo = fixtureRepo();
  const sessionId = endedSession(repo.root, repo);
  const clean = await invoke(changesRoute, { params: { sessionId } });
  assert.equal(clean.statusCode, 200);
  assert.equal(clean.body.state, 'no-changes');
  assert.equal(clean.body.baseCommit, repo.commit);

  writeFileSync(join(repo.root, 'src', 'app.js'), 'one\nTWO\nthree\nfour\n');
  // The base is pinned: a commit made after launch is still shown as the Session's change.
  git(repo.root, 'commit', '-q', '-am', 'agent commit');
  writeFileSync(join(repo.root, 'notes.md'), 'a\nb\n');

  const changed = await invoke(changesRoute, { params: { sessionId } });
  assert.equal(changed.statusCode, 200);
  assert.equal(changed.body.state, 'changes');
  assert.equal(changed.body.baseBranch, repo.branch);
  const byPath = Object.fromEntries(changed.body.files.map(file => [file.path, file]));
  assert.deepEqual({ status: byPath['src/app.js'].status, add: byPath['src/app.js'].additions, del: byPath['src/app.js'].deletions },
    { status: 'M', add: 2, del: 1 });
  assert.deepEqual({ status: byPath['notes.md'].status, add: byPath['notes.md'].additions }, { status: '?', add: 2 });

  const diff = await invoke(diffRoute, { params: { sessionId }, query: { path: 'src/app.js' } });
  assert.equal(diff.statusCode, 200);
  assert.equal(diff.body.ok, true);
  assert.equal(diff.body.absolutePath, join(repo.root, 'src/app.js'));
  const kinds = diff.body.hunks.flatMap(hunk => hunk.lines.map(line => line.kind));
  assert.deepEqual(kinds.filter(kind => kind !== 'ctx'), ['del', 'add', 'add']);

  const outside = await invoke(diffRoute, { params: { sessionId }, query: { path: '../config.json' } });
  assert.equal(outside.statusCode, 404, 'a path the change list did not name is refused');
  assert.equal(outside.body.reason, 'file-not-in-change-list');
});

test('the three honest states: a plain folder is not-a-repo with its path; no recorded base says so', async () => {
  const plain = join(testOrbitDir, 'plain-folder');
  mkdirSync(plain, { recursive: true });
  const plainId = endedSession(plain);
  const notRepo = await invoke(changesRoute, { params: { sessionId: plainId } });
  assert.equal(notRepo.body.state, 'not-a-repo');
  assert.equal(notRepo.body.workspacePath, plain);

  const repo = fixtureRepo();
  const noBase = await invoke(changesRoute, { params: { sessionId: endedSession(repo.root) } });
  assert.equal(noBase.body.state, 'no-base', 'never a diff against today\'s HEAD');
});

test('the per-card summary answers for live Sessions only, with counts and no file list', async () => {
  const res = await invoke(summaryRoute);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { summaries: {} }, 'ended Sessions are not diffed on every poll');
});
