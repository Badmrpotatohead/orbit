import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, openSync, ftruncateSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script, runInNewContext } from 'node:vm';
import { runGitInWorker } from '../src/git-executor.js';
import { mountGitRoutes } from '../src/routes/git.js';
import { warningSignature, buildUntrackedWarning, annotateDirectories, untrackedCommitRefusal, DEFAULT_UNTRACKED_COMMIT_LIMIT } from '../src/untracked-directory-warning.js';

async function git(args, cwd) {
  const result = await runGitInWorker(cwd, args);
  return { ...result, code: result.status };
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-untracked-8197-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal((await git(['init', '-q'], root)).code, 0);
  mkdirSync(join(root, 'assets')); writeFileSync(join(root, 'assets', 'model.bin'), '1234567890');
  writeFileSync(join(root, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  return root;
}

test('signature is stable across order, duplicates, slash spelling, and prompt identities', () => {
  assert.equal(warningSignature(['b/', 'a/']), warningSignature(['a', 'b', 'a/']));
  assert.notEqual(warningSignature(['a']), warningSignature(['a', 'b']));
});

test('server warning skips dismissed sets and paths on later emissions, pre-dismisses internals, and restores removed paths', async t => {
  const root = await fixture(t);
  const paths = ['assets/', '.orbit/'];
  const first = await buildUntrackedWarning(root, ['assets/'], {}, git);
  const settings = { untrackedDismissals: { signatures: [first.signature], paths: [] } };
  const next = await buildUntrackedWarning(root, paths, settings, git);
  assert.equal(next.clear, true); assert.deepEqual(next.directories, []);
  const forever = await buildUntrackedWarning(root, ['assets/sub/', '.orbit/'], { untrackedDismissals: { paths: ['assets'] } }, git);
  assert.equal(forever.clear, true);
  const restored = await buildUntrackedWarning(root, ['assets/'], { untrackedDismissals: { paths: [] } }, git);
  assert.equal(restored.clear, false); assert.equal(restored.annotations[0].bytes, 10);
});

test('the existing emitter sends clear for a persisted dismissal on a different prompt number', async t => {
  const root = await fixture(t);
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('  async function checkUncommittedWork(');
  const emitter = source.slice(start, source.indexOf('  function triggerMemtraceReindexAfterCompletion', start));
  const events = [];
  const signature = warningSignature(['assets/']);
  const run = runInNewContext(`${emitter}\ncheckUncommittedWork`, {
    runGit: git, IGNORE_UNTRACKED: new Set(['node_modules/', 'dist/']), buildUntrackedWarning,
    getLiveProjectEntry: () => ({ settings: { untrackedDismissals: { signatures: [signature] } } }),
    broadcastDeployEvent: event => events.push(event), log: () => {},
  });
  await run('project', root, 32);
  assert.equal(events.length, 1); assert.equal(events[0].clear, true);
  assert.equal(events[0].promptNumber, 32); assert.deepEqual(events[0].directories, []);
});

test('fixture junction is followed, sized, and annotated with Git LFS attributes including junction ancestors', async t => {
  const root = await fixture(t);
  symlinkSync(join(root, 'assets'), join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const rows = await annotateDirectories(root, ['linked/'], git);
  assert.equal(rows[0].junction, true); assert.equal(rows[0].bytes, 10);
  assert.equal(rows[0].lfs, true); assert.equal(rows[0].lfsBytes, 10); assert.deepEqual(rows[0].errors, []);
  const child = await annotateDirectories(root, ['linked/model.bin'], git);
  assert.equal(child[0].junction, true);
  mkdirSync(join(root, '.orbit')); writeFileSync(join(root, '.orbit', 'secret'), 'internals');
  symlinkSync(join(root, '.orbit'), join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const internal = await annotateDirectories(root, ['alias'], git);
  assert.equal(internal[0].orbitInternal, true);
  assert.equal(untrackedCommitRefusal('project', internal, {}, null).status, 400);
});

function routeHarness(root, runGit = git) {
  const handlers = new Map(); const events = []; const writes = []; const mutations = [];
  let project = { settings: { preservedSetting: true } };
  const app = { get: (path, ...args) => handlers.set(`GET ${path}`, args.at(-1)), post: (path, ...args) => handlers.set(`POST ${path}`, args.at(-1)), use() {} };
  mountGitRoutes({ app, runGit: async (args, cwd) => {
    if (['add', 'commit'].includes(args[0])) { mutations.push(args); return { code: 0, stdout: '[main abcdef] done' }; }
    return runGit(args, cwd);
  }, _gitProjectPath: () => root, validateGitFilePath: p => p, config: { projects: { project } },
    loadProjectEntryForRoute: () => project,
    patchProjectForRoute: (_slug, patch) => { project = { ...project, ...patch(project) }; writes.push(structuredClone(project)); return project; },
    safeFinalizeGitPush: async () => ({ ok: true, skipped: true, statusMessage: 'commit only' }),
    conflictState: new Map(), _queuePausedReasons: new Map(), broadcastDeployEvent: event => events.push(event),
    ensureGitIndexWritableForRoute: async () => true,
  });
  async function call(path, body, method = 'POST') {
    let status = 200; let payload;
    await handlers.get(`${method} ${path}`)({ params: { project: 'project' }, body }, { status(code) { status = code; return this; }, json(data) { payload = data; return this; } });
    return { status, body: payload };
  }
  return { call, events, writes, mutations };
}

test('dismissal endpoint persists in existing project settings, emits server clear, and removes a dismissal', async t => {
  const root = await fixture(t); const h = routeHarness(root);
  const warning = await buildUntrackedWarning(root, ['assets/'], {}, git);
  const result = await h.call('/api/git/:project/untracked-dismiss', { signature: warning.signature, scope: 'paths' });
  assert.equal(result.status, 200); assert.equal(result.body.warning.clear, true);
  assert.deepEqual(h.writes[0].settings.untrackedDismissals.paths, ['assets']);
  assert.equal(h.writes[0].settings.preservedSetting, true);
  assert.equal(h.events[0].clear, true); assert.equal(h.events[0].projectWide, true);
  const read = await h.call('/api/git/:project/untracked-dismiss', {}, 'GET');
  assert.deepEqual(read.body.paths, ['assets']);
  const removed = await h.call('/api/git/:project/untracked-dismiss', { removePath: 'assets' });
  assert.equal(removed.status, 200); assert.equal(removed.body.warning.clear, false);
  assert.equal((await h.call('/api/git/:project/untracked-dismiss', { signature: 'stale' })).status, 409);
  const set = await h.call('/api/git/:project/untracked-dismiss', { signature: removed.body.warning.signature });
  assert.equal(set.status, 200); assert.equal(set.body.warning.clear, true);
  const storedSet = await h.call('/api/git/:project/untracked-dismiss', {}, 'GET');
  assert.deepEqual(storedSet.body.signatures, [removed.body.warning.signature]);
  const restoreSet = await h.call('/api/git/:project/untracked-dismiss', { removeSignature: removed.body.warning.signature });
  assert.equal(restoreSet.body.warning.clear, false);
});

test('route refuses Orbit internals and large totals without confirmation; token binds exact measured selection', async t => {
  const root = await fixture(t); const h = routeHarness(root);
  const internal = await h.call('/git/:project/add-and-commit', { directories: ['.orbit/recovery/'] });
  assert.equal(internal.status, 400); assert.match(internal.body.error, /Orbit-internal/); assert.equal(h.mutations.length, 0);
  const fd = openSync(join(root, 'assets', 'large.bin'), 'w'); ftruncateSync(fd, DEFAULT_UNTRACKED_COMMIT_LIMIT + 1); closeSync(fd);
  const rejected = await h.call('/git/:project/add-and-commit', { directories: ['assets/'] });
  assert.equal(rejected.status, 409); assert.equal(rejected.body.totalBytes, DEFAULT_UNTRACKED_COMMIT_LIMIT + 11);
  assert.equal(rejected.body.lfsBytes, rejected.body.totalBytes); assert.equal(h.mutations.length, 0);
  assert.equal((await h.call('/git/:project/add-and-commit', { directories: ['assets/'], confirmToken: 'fake' })).status, 409);
  writeFileSync(join(root, 'assets', 'model.bin'), 'changed-size');
  assert.equal((await h.call('/git/:project/add-and-commit', { directories: ['assets/'], confirmToken: rejected.body.confirmToken })).status, 409);
  const fresh = await h.call('/git/:project/add-and-commit', { directories: ['assets/'] });
  const accepted = await h.call('/git/:project/add-and-commit', { directories: ['assets/'], confirmToken: fresh.body.confirmToken });
  assert.equal(accepted.status, 200); assert.equal(h.mutations.length, 2);
});

test('renderer Dismiss is enabled secondary styling; selections show sizes and junctions default unchecked', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  for (const match of dashboard.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (!/src=|type="(?:module|application\/json|importmap)"/.test(match[1])) new Script(match[2]);
  }
  const start = dashboard.indexOf('function rpUntrackedBytes(');
  const helpers = dashboard.slice(start, dashboard.indexOf('function rpUntrackedSelection(', start));
  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const renderer = pipeline.slice(pipeline.indexOf('    const untrackedHtml ='), pipeline.indexOf('    const gitPreflightDirty =', pipeline.indexOf('    const untrackedHtml =')));
  const html = runInNewContext(`${helpers}\n${renderer}\nuntrackedHtml`, {
    esc: String, escJsAttr: String, item: { project: 'project', promptNumber: 31 }, _utKey: 'project:31', isProjectPushCard: true, hasConflict: false,
    _utWarning: { directories: ['linked'], annotations: [{ path: 'linked', bytes: 10, lfsBytes: 10, lfs: true, junction: true, errors: [] }] },
  });
  const button = html.match(/<button[^>]*rpDismissUntrackedDirs[\s\S]*?<\/button>/)[0];
  assert.doesNotMatch(button, /disabled|a50/); assert.match(button, /md-surface-container-highest/);
  assert.match(html, /10 bytes/); assert.match(html, /Junction \/ reparse point/); assert.match(html, /These paths forever/);
  assert.doesNotMatch(html.match(/<input[^>]*>/)[0], /checked/);
  assert.doesNotMatch(renderer, /_untrackedWarnings\.delete/);
});
