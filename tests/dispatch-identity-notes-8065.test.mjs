import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ZipStream from 'zip-stream';

mkdirSync(resolve('.orbit/tmp'), { recursive: true });
const root = mkdtempSync(resolve('.orbit/tmp/dispatch-8065-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });
const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
const runner = await import('../src/modules/build-runner.js');
const intents = await import('../src/release-intents.js');
const routes = await import('../src/routes/release.js');
const { mountReleaseNotesRoutes } = await import('../src/routes/release-notes.js');
const notes = await import('../src/release-notes.js');
const { createMobileBuildHistoryReadModel } = await import('../src/mobile-build-history.js');
const { fetchRemoteHistory, __handleRemoteBuildMessageForTests } = await import('../src/modules/remote-build-client.js');
const { __setPromptNumberBlockRelayTestHooks } = await import('../src/relay-client.js');
const { assertVerifiedMobileUploadGate, verifyRetainedMobileUpload } = await import('../src/mobile-release-pipeline.js');
const ID = '1791268039050828';
const HEAD = 'a'.repeat(40), FROM = 'b'.repeat(40);
const target = 'ios-testflight';
const projectRoot = join(root, 'demo');
mkdirSync(projectRoot);
const spec = { platform: 'ios', kind: 'ipa', label: 'iOS TestFlight', artifacts: ['dist/*.ipa'], autoUpload: true, uploadLane: 'testflight', uploadBranch: 'main' };
writeFileSync(join(projectRoot, 'orbit-release.json'), JSON.stringify({ schemaVersion: 3, targets: { [target]: spec } }));
const config = { projects: { demo: { path: projectRoot } } };
const logPath = join(root, 'build.log');
writeFileSync(logPath, '[dispatch] finished status=awaiting-notes\n');

// Execute the registered routes and their middleware without opening a socket
// (the managed sandbox prohibits listen). This is the production route body,
// native database, URL encoding and JSON wire format, not a source-text check.
function appHarness() {
  const registered = [];
  const app = {};
  for (const method of ['get', 'post']) app[method] = (path, ...handlers) => registered.push({ method, path, handlers });
  async function request(url, options = {}) {
    const parsed = new URL(url, 'http://fixture');
    const method = (options.method || 'GET').toLowerCase();
    let params;
    const route = registered.find(entry => {
      if (entry.method !== method) return false;
      const pattern = entry.path.split('/');
      const parts = parsed.pathname.split('/');
      if (parts.length !== pattern.length) return false;
      params = {};
      return pattern.every((part, i) => part.startsWith(':') ? (params[part.slice(1)] = decodeURIComponent(parts[i]), true) : part === parts[i]);
    });
    assert.ok(route, `route registered for ${url}`);
    const req = { params, query: Object.fromEntries(parsed.searchParams), body: JSON.parse(options.body || '{}'), headers: {}, _body: true };
    const res = { statusCode: 200, payload: null, status(value) { this.statusCode = value; return this; },
      type() { return this; }, json(value) { this.payload = JSON.parse(JSON.stringify(value)); return this; },
      send(value) { this.payload = String(value); return this; } };
    async function dispatch(index) {
      const handler = route.handlers[index];
      if (!handler) return;
      let following;
      await handler(req, res, error => { if (error) throw error; following = dispatch(index + 1); });
      if (following) await following;
    }
    await dispatch(0);
    return { ok: res.statusCode < 400, status: res.statusCode, json: async () => res.payload, text: async () => String(res.payload) };
  }
  return { app, request };
}
const http = appHarness();
routes.mountReleaseRoutes({ app: http.app, config, getLocalNodeName: () => 'Mac' });
mountReleaseNotesRoutes({ app: http.app, config, db });

function insertBuild(id = ID, patch = {}) {
  const row = { id, project: 'demo', target, platform: 'ios', kind: 'ipa', version: '1.2.55', build_number: 41,
    source_commit: HEAD, started_at: '2026-10-06 02:27:19', finished_at: '2026-10-06 02:31:06',
    status: 'awaiting-notes', verify_result: 'passed', artifact_manifest: '[]', upload_intent: 'testflight',
    upload_outcome: 'awaiting-notes', log_path: logPath, version_record_state: 'recorded',
    release_channel: 'testflight', release_destination: 'testflight', ...patch };
  const keys = Object.keys(row);
  db.prepare(`INSERT OR REPLACE INTO builds (${keys.join(',')}) VALUES (${keys.map(key => '@' + key).join(',')})`).run(row);
  return runner.getBuild(id, { db });
}
function extract(source, name) {
  const match = new RegExp(`(?:async\\s+)?function ${name}\\(`).exec(source);
  assert.ok(match, name);
  const open = source.indexOf(') {', match.index) + 2;
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}' && --depth === 0) return source.slice(match.index, i + 1);
  }
  throw new Error(name);
}
function renderer(st, fetch = http.request) {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const context = vm.createContext({ URLSearchParams, console, fetch, setTimeout, window: {}, _pbState: () => st,
    _pbPanelEl: () => null, _pbRenderBuilds() {}, _pbPanelStillCurrent: () => true, _pbFetchJson: async url => (await fetch(url)).json(),
    _pbErrorMessage: data => data?.error || 'error' });
  for (const name of ['_pbNormalizeNodePlatform', '_pbBuildSourceNodeId', '_pbBuildSourceLabel', '_pbBuildIdentity', '_pbBuildKey', '_pbBuildIdentityAliases', '_pbSameBuildIdentity', '_pbIsRemoteBuild', '_pbIsLiveBuild', '_pbNormalizeBuildRow', '_pbNormalizeIntentRow', '_pbSortBuildRows', '_pbMergeBuilds', 'pdBuildsSelectBuild']) {
    vm.runInContext(extract(dashboard, name), context);
  }
  vm.runInContext(readFileSync(new URL('../src/modules/release-notes-panel.js', import.meta.url), 'utf8'), context);
  return context;
}

test('SQLite numeric-to-TEXT reproduces the corruption; storage, allocation and wire responses now retain opaque IDs', async () => {
  db.exec('CREATE TABLE coercion_probe (identity TEXT)');
  db.prepare('INSERT INTO coercion_probe VALUES (?)').run(Number(ID));
  assert.equal(db.prepare('SELECT identity FROM coercion_probe').get().identity, '1.79126803905083e+15');
  const savedNow = Date.now, savedRandom = Math.random;
  let start;
  try {
    Date.now = () => 1791268039050; Math.random = () => 0.828;
    start = runner.recordReleaseBuildFailure({ db, project: 'demo', target, error: 'fixture preflight' });
    db.prepare('DELETE FROM builds WHERE id = ?').run(ID);
    const startResponse = await http.request('/release/build/demo', { method: 'POST', body: JSON.stringify({ target: 'unconfigured' }) });
    assert.equal((await startResponse.json()).buildId, ID, 'the real start route returns the exact allocated string even on preflight refusal');
  } finally { Date.now = savedNow; Math.random = savedRandom; }
  assert.equal(JSON.parse(JSON.stringify(start)).buildId, ID);
  const intent = intents.createReleaseIntent(db, { project: 'demo', tag: 'v1.2.55', target, platform: 'ios', assignedNodeId: 'Mac' });
  intents.updateReleaseIntent(db, intent.id, { buildId: Number(ID), state: 'running' });
  assert.equal(intents.getReleaseIntent(db, intent.id).build_id, ID);
  insertBuild();
  const row = runner.listBuilds('demo', { db })[0];
  assert.equal(row.id, ID);
  const status = await (await http.request('/release/build/' + ID)).json();
  assert.equal(status.build.id, ID);
  assert.equal(status.build.status, 'awaiting-notes');
  assert.match(await (await http.request('/release/build/' + ID + '/log')).text(), /finished/);
  assert.equal((await http.request('/release/build/' + encodeURIComponent('1.79126803905083e+15'))).status, 404);
  const unsafeId = '9007199254740993';
  insertBuild(unsafeId);
  assert.equal(runner.getBuild(unsafeId, { db }).id, unsafeId);
  assert.equal(JSON.parse(JSON.stringify(runner.listBuilds('demo', { db }))).some(item => item.id === unsafeId), true);
  db.prepare('DELETE FROM builds WHERE id = ?').run(unsafeId);
});

test('damaged links recover only from exact durable execution receipts; terminal read projection defeats stale running state', async () => {
  const intent = intents.listReleaseIntents(db, { project: 'demo' })[0];
  const receipt = { project: 'demo', decision: 'terminal', executionId: 'verified-execution', requestKey: `release:local-darwin:${ID}:targetVerify` };
  db.prepare('UPDATE builds SET execution_id = ?, request_key = ?, status = ?, verify_result = ?, upload_outcome = ?, upload_message = ? WHERE id = ?')
    .run(receipt.executionId, receipt.requestKey, 'failed-verify', 'failed', 'upload-failed', 'Orbit has no trustworthy source range for ios-testflight and no approved notes for this build.', ID);
  db.prepare('UPDATE release_intents SET build_id = ?, state = ?, log_tail = ? WHERE id = ?')
    .run('1.79126803905083e+15', 'running', '[typed-audit] ' + JSON.stringify(receipt), intent.id);
  assert.equal(intents.recordedReleaseIntentBuildId(db, intents.getReleaseIntent(db, intent.id)), ID);
  const response = await (await http.request('/release/intents/demo')).json();
  assert.equal(response.intents[0].build_id, ID);
  assert.equal(response.intents[0].state, 'failed');
  assert.equal(routes.repairLocalTerminalReleaseIntents(db, 'demo', 'mac'), 0);
  const damaged = { ...intent, log_tail: '', build_id: '1.79126803905083e+15' };
  assert.equal(intents.recordedReleaseIntentBuildId(db, damaged), null);
  assert.equal(intents.recordedReleaseIntentBuildId(db, { ...damaged, log_tail: '[typed-audit] ' + JSON.stringify({ ...receipt, project: 'other' }) }), null);
  const history = createMobileBuildHistoryReadModel({ readLegacyBuilds: () => [], readLegacyActiveBuild: () => null,
    readDispatchBuilds: () => runner.listBuilds('demo', { db }), readDispatchLiveStatus: () => ({ running: true }) });
  const terminal = (await history('demo')).builds[0];
  assert.equal(terminal.status, 'awaiting-notes');
  assert.equal(terminal.live.running, false);
  assert.equal(terminal.verify_result, 'failed', 'projection does not manufacture a successful verifier result');
  const ui = renderer({ localBuilds: [terminal], activeBuilds: { [ID]: { ...terminal, status: 'running', live: { running: true } } } });
  ui._pbMergeBuilds(ui._pbState());
  assert.equal(ui._pbState().builds[0].status, 'awaiting-notes');
  const repairedIntent = intents.getReleaseIntent(db, intent.id);
  const synthetic = ui._pbNormalizeIntentRow({ ...repairedIntent, assigned_is_local: true }, []);
  const stale = { ...synthetic, id: '1.79126803905083e+15', self_build_id: '1.79126803905083e+15', selfBuildId: '1.79126803905083e+15', status: 'running', live: { running: true } };
  const refresh = { localBuilds: [{ ...terminal, release_intent_id: intent.id }, synthetic], activeBuilds: { stale } };
  ui._pbMergeBuilds(refresh);
  assert.equal(refresh.builds.length, 1, 'exact durable intent metadata collapses the old malformed lookup without guessing');
  assert.equal(refresh.builds[0].id, ID);
  assert.equal(refresh.builds[0].status, 'awaiting-notes', 'generic intent failure must not erase the owning artifact hold');
  assert.equal(refresh.builds[0].live.running, false);
  insertBuild();
});

test('the real mobile lifecycle retains verification and artifact evidence when the notes gate stops publication', async () => {
  const id = '1791268039050829';
  insertBuild(id, { status: 'running', finished_at: null });
  const source = readFileSync(new URL('../src/modules/build-runner.js', import.meta.url), 'utf8');
  const messages = [];
  let transports = 0;
  const artifact = { path: join(root, 'built.ipa'), sha512: 'verified-checksum' };
  const lifecycle = vm.createContext({ console, getBuild: runner.getBuild,
    createBoundedBuildLogStream: () => ({ end() {} }), appendLog: (_stream, value) => messages.push(value),
    nowSql: () => '2026-10-06 02:31:06', safeLog() {}, clipOutput: value => value,
    signingCaptureEnvironment: () => ({}), isCanonicalCapacitorMobileRelease: () => true,
    resolveIosDispatchConfig: runner.resolveIosDispatchConfig, getLocalIosReleaseState: () => ({}),
    authorizeMobileUpload: async () => ({ allowed: true }), refreshProtectedReleaseBranch: async () => {},
    resolveDispatchReleaseIdentity: (await import('../src/release-notes-dispatch.js')).resolveDispatchReleaseIdentity,
    updateBuild: (database, buildId, fields) => {
      const keys = Object.keys(fields);
      database.prepare(`UPDATE builds SET ${keys.map(key => key + ' = @' + key).join(',')} WHERE id = @id`).run({ id: buildId, ...fields });
    },
    runMobileReleasePipeline: async options => {
      await options.uploadArtifact({ artifactPath: artifact.path, gate: { platform: 'ios' } });
      throw new Error('The notes gate should have stopped this pipeline.');
    },
  });
  // The fixture stands in for the native build and canonical inspections; the
  // lifecycle and notes/publication gates themselves are production code.
  lifecycle.runMobileReleasePipeline = async options => {
    await options.buildArtifact();
    await options.uploadArtifact({ artifactPath: artifact.path, gate: { platform: 'ios' } });
  };
  Object.assign(lifecycle, { resolveIosProjectPath: (_root, path) => path, resolveArtifacts: async () => [artifact],
    redactBuildOutput: value => value, buildChildEnv: () => ({}), resolveIosUploadLane: () => 'orbit_testflight' });
  vm.runInContext(extract(source, 'mobileReleaseTerminalStatus') + '\n' + extract(source, 'runBuildLifecycle') + '\nrunBuildLifecycle;', lifecycle);
  await lifecycle.runBuildLifecycle({ db, buildId: id, project: 'demo', projectRoot, projectConfig: { mobile: { ios: { appstore_key_path: '/fixture/key', appstore_key_id: 'fixture', appstore_issuer_id: 'fixture' } } },
    targetId: target, targetConfig: spec, uploadIntent: 'testflight', config: {}, logPath, getSecretFn: () => null,
    authority: { nodeId: 'local-darwin' }, requestedVersion: '1.2.55', pinnedSourceCommit: HEAD,
    iosReleaseNumbering: async () => ({ version: '1.2.55', buildNumber: 42 }),
    iosFastlane: { ensureIosFastfileCompatibility: () => ({ state: 'compatible' }), runIosFastlaneUpload: async (_root, lane) => { if (lane !== 'orbit_build') transports++; return { exitCode: 0 }; } } });
  const completed = runner.getBuild(id, { db });
  assert.equal(completed.verify_result, 'passed', messages.join('\n'));
  assert.equal(completed.status, 'awaiting-notes', messages.join('\n'));
  assert.equal(completed.upload_outcome, 'awaiting-notes');
  assert.equal(JSON.parse(completed.artifact_manifest)[0].path, artifact.path);
  assert.equal(transports, 0);
  db.prepare('DELETE FROM builds WHERE id = ?').run(id);
});

test('remote owning history serializer, relay JSON, status/log replay and cancellation preserve exact identity', async () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const sent = [];
  const owner = vm.createContext({ sendRelayMessage: message => sent.push(JSON.parse(JSON.stringify(message))), log() {},
    config: { settings: { nodeName: 'Mac' } }, hostname: () => 'Mac',
    getLocalNodeName: () => 'Mac', _localRelayBuildNodeId: () => 'mac-node', getDb: () => db,
    repairLocalTerminalReleaseIntents: routes.repairLocalTerminalReleaseIntents,
    listReleaseBuilds: runner.listBuilds, getReleaseBuild: runner.getBuild, serializeBuild: routes.serializeBuild,
    _buildRelayKey: (node, id) => `${node}:${id}`, relayRingBuffers: new Map([[`mac-node:${ID}`, { chunks: [{ seq: 0, data: 'verified log replay\n' }] }]]) });
  for (const name of ['_sendBuildMessage', '_relayBuildReplyTarget', '_sendBuildComplete', '_handleRelayBuildHistoryRequest', '_handleRelayBuildSyncRequest']) vm.runInContext(extract(server, name), owner);
  owner._handleRelayBuildHistoryRequest({ requestId: 'history-8065', sourceNodeId: 'requester', project: 'demo' });
  assert.equal(sent[0].builds[0].id, ID);
  assert.equal(sent[0].builds[0].status, 'awaiting-notes');
  __setPromptNumberBlockRelayTestHooks({ currentNodeId: 'requester', nodes: [{ nodeId: 'mac-node', nodeLabel: 'Mac', online: true }], send: message => { sent.push(message); return true; } });
  try {
    const history = fetchRemoteHistory('mac-node', 'demo');
    await new Promise(resolveNext => setImmediate(resolveNext));
    const request = sent.at(-1);
    __handleRemoteBuildMessageForTests('build:history:response', { ...sent[0], requestId: request.requestId });
    assert.equal((await history).builds[0].id, ID);
    await http.request(`/release/remote-build/mac-node/${ID}`);
    owner._handleRelayBuildSyncRequest({ sourceNodeId: 'requester', buildId: ID, lastSeq: -1 });
    const replay = sent.find(message => message.type === 'build:sync:complete');
    assert.equal(replay.buildId, ID);
    assert.equal(replay.complete.id, ID);
    __handleRemoteBuildMessageForTests('build:sync:complete', replay);
    const status = await (await http.request(`/release/remote-build/mac-node/${ID}`)).json();
    assert.equal(status.build.id, ID);
    assert.equal(status.build.status, 'awaiting-notes');
    assert.match(await (await http.request(`/release/remote-build/mac-node/${ID}/tail`)).text(), /verified log replay/);
  } finally { __setPromptNumberBlockRelayTestHooks(null); }
  const requests = [];
  const ui = renderer({ builds: [{ ...runner.getBuild(ID, { db }), source: 'remote', sourceNodeId: 'mac-node' }] }, async url => { requests.push(url); return { ok: true, json: async () => ({ ok: true }) }; });
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const st = ui._pbState();
  Object.assign(st, { cancellingBuildIds: new Set(), laneNotices: [], activeBuilds: {} });
  ui._pbLoadBuilds = async () => {};
  ui._pbTargetLabel = value => value;
  vm.runInContext(extract(dashboard, '_pbCancellationMessage') + '\n' + extract(dashboard, 'pdBuildsCancelBuild'), ui);
  st.builds[0].status = 'running';
  await ui.pdBuildsCancelBuild('panel', 'demo', ID, 'mac-node');
  assert.ok(requests.some(url => url === `/release/remote-build/mac-node/${ID}/cancel`));
});

test('target-only review exposes missing facts and drafts; finished-build selection reaches Edit, Save and Approve with immutable source', async () => {
  const st = { builds: [runner.getBuild(ID, { db })] };
  const ui = renderer(st);
  const rn = ui.rnState('panel');
  rn.toCommit = HEAD;
  await ui.rnReleaseNotesSetField('panel', 'demo', 'target', target);
  // Field setters dispatch the async load; explicitly await it to test its result.
  rn.toCommit = HEAD;
  await ui.rnLoadReleaseNotes('panel', 'demo');
  let html = ui.rnRenderReleaseNotesPanel('panel', 'demo', [[target, spec]]);
  assert.match(html, /Missing: version, build number/);
  assert.match(html, />Edit</);
  ui.rnReleaseNotesEdit('panel', 'demo');
  ui.rnReleaseNotesSetBody('panel', '- Better daily tracking');
  await ui.rnReleaseNotesSaveEdit('panel', 'demo');
  assert.equal(rn.dispatchDraft, '- Better daily tracking');
  await ui.pdBuildsSelectBuild('panel', 'demo', ID);
  assert.equal(rn.target, target);
  assert.equal(rn.channel, 'testflight');
  assert.equal(rn.version, '1.2.55');
  assert.equal(rn.buildIdentifier, '41');
  assert.equal(rn.toCommit, HEAD);
  assert.equal(rn.review.requiresManualSourceRange, true);
  html = ui.rnRenderReleaseNotesPanel('panel', 'demo', [[target, spec]]);
  assert.match(html, /source start required/);
  ui.rnReleaseNotesEdit('panel', 'demo');
  ui.rnReleaseNotesSetBody('panel', '- Better daily tracking');
  await ui.rnReleaseNotesSaveEdit('panel', 'demo');
  assert.match(rn.error, /explicit source commit range/);
  assert.equal(rn.draftBody, '- Better daily tracking');
  rn.fromCommit = FROM;
  await ui.rnReleaseNotesSaveEdit('panel', 'demo');
  assert.ok(rn.review.note);
  assert.equal(rn.review.note.approvalState, 'draft');
  await ui.rnReleaseNotesApprove('panel', 'demo');
  assert.equal(rn.review.note.approvalState, 'approved');
  assert.equal(rn.review.ready, true);
  const note = notes.getReleaseNote(db, rn.review.note.id);
  assert.equal(note.source_to_commit, HEAD);
  assert.equal(note.build_identifier, '41');
  // A changed artifact/source cannot borrow the approval the editor just gave.
  db.prepare('UPDATE builds SET source_commit = ? WHERE id = ?').run('c'.repeat(40), ID);
  const stale = await http.request('/release/notes/demo/approve', { method: 'POST', body: JSON.stringify({ noteId: note.id, approvedBy: 'operator', buildId: ID, fromCommit: FROM }) });
  assert.equal(stale.status, 409);
  db.prepare('UPDATE builds SET source_commit = ? WHERE id = ?').run(HEAD, ID);
});

test('destination limits are enforced by server authority, and draft cancellation preserves the previous staged wording', async () => {
  const identity = { project: 'demo', target, channel: 'testflight', destination: 'testflight', locale: 'en-US', version: '1.2.55', buildIdentifier: '41', fromCommit: FROM, toCommit: HEAD };
  const oversized = notes.saveReleaseNoteRevision(db, { identity, body: '- ' + 'x'.repeat(4001), origin: 'edited' });
  const response = await http.request('/release/notes/demo/approve', { method: 'POST', body: JSON.stringify({ noteId: oversized.id, approvedBy: 'operator', maxLength: 999999 }) });
  assert.equal(response.status, 409);
  const ui = renderer({});
  ui.rnDispatchNotesSetDraft('panel', 'previous draft');
  ui.rnDispatchNotesOpenModal('panel', 'demo');
  ui.rnDispatchNotesModalInput('panel', 'replacement');
  ui.rnDispatchNotesCloseModal('panel', 'demo', false);
  assert.equal(ui.rnState('panel').dispatchDraft, 'previous draft');
  ui.rnDispatchNotesOpenModal('panel', 'demo');
  ui.rnDispatchNotesModalInput('panel', 'saved replacement');
  ui.rnDispatchNotesCloseModal('panel', 'demo', true);
  assert.equal(ui.rnState('panel').dispatchDraft, 'saved replacement');
});

test('remote finished-build review hydrates the owning row and keeps missing artifact evidence explicit', async () => {
  const remote = appHarness();
  let requested;
  mountReleaseNotesRoutes({ app: remote.app, config, db,
    readRemoteHistory: async (nodeId, project) => {
      requested = { nodeId, project };
      return { builds: [{ ...runner.getBuild(ID, { db }), release_channel: 'testflight' }] };
    } });
  const response = await remote.request(`/release/notes/demo/review?buildId=${ID}&nodeId=mac&target=wrong&version=wrong&buildIdentifier=99&toCommit=${'c'.repeat(40)}`);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(requested, { nodeId: 'mac', project: 'demo' });
  assert.equal(data.review.buildId, ID);
  assert.equal(data.review.target, target);
  assert.equal(data.review.version, '1.2.55');
  assert.equal(data.review.buildIdentifier, '41');
  assert.equal(data.review.sourceRange.toCommit, HEAD);
  assert.match(data.review.artifactReuseReason, /checksum evidence/);
  const ui = renderer({ builds: [{ ...runner.getBuild(ID, { db }), sourceNodeId: 'mac' }] }, remote.request);
  await ui.rnReleaseNotesSelectBuild('panel', 'demo', ui._pbState().builds[0]);
  const rendered = ui.rnRenderReleaseNotesPanel('panel', 'demo', [[target, spec]]);
  assert.match(rendered, /artifact recovery is required/);
  assert.match(rendered, /Continue publication on the build machine/);
  assert.doesNotMatch(rendered, /Upload verified artifact/);
});

async function mobileArtifact(filePath, platform, provenancePath, extras = []) {
  const output = createWriteStream(filePath), closed = once(output, 'close'), archive = new ZipStream({ store: true });
  archive.pipe(output);
  const provenance = { sourceCommit: HEAD, buildIdentity: 'packaged-build', platform, version: '1.2.55', buildNumber: '41' };
  const entries = [[provenancePath, JSON.stringify(provenance)], ...extras];
  for (const [name, content] of entries) {
    await new Promise((resolveNext, reject) => archive.entry(content, { name }, error => error ? reject(error) : resolveNext()));
  }
  archive.finalize(); await closed;
}

test('retained artifact path uses the authorized upload transport after approval without any build, rejects changed bytes and cancelled records', async () => {
  const artifactPath = join(root, 'App.ipa');
  await mobileArtifact(artifactPath, 'ios', 'Payload/App.app/public/.orbit/release-provenance.json');
  const artifact = { path: artifactPath, sha512: createHash('sha512').update(readFileSync(artifactPath)).digest('hex') };
  insertBuild(ID, { artifact_manifest: JSON.stringify([artifact]) });
  let uploads = 0;
  const options = { db, buildId: ID, projectRoot, projectConfig: { mobile: { ios: { appstore_key_path: '/fixture/key', appstore_key_id: 'fixture', appstore_issuer_id: 'fixture' } } }, config: { targets: { [target]: spec } }, getSecretFn: () => null,
    authorizeUpload: async () => ({ allowed: true }), iosFastlane: { async runIosFastlaneUpload(_root, lane, env, callbacks) {
      uploads++;
      assert.equal(lane, 'orbit_testflight');
      assert.equal(env.ORBIT_IPA_PATH, artifactPath);
      assert.equal(env.ORBIT_TESTFLIGHT_CHANGELOG, '- Better daily tracking');
      assertVerifiedMobileUploadGate(callbacks.releaseGate, 'ios');
      return { exitCode: 0 };
    } } };
  assert.equal((await runner.resumeMobileReleaseUpload(options)).ok, false, 'oversized unapproved revision blocks upload');
  assert.equal(uploads, 0);
  const note = notes.saveReleaseNoteRevision(db, { identity: { project: 'demo', target, channel: 'testflight', destination: 'testflight', locale: 'en-US', version: '1.2.55', buildIdentifier: '41', fromCommit: FROM, toCommit: HEAD }, body: '- Better daily tracking', origin: 'edited' });
  assert.equal((await runner.resumeMobileReleaseUpload(options)).ok, false, 'saving is not approval');
  assert.equal(uploads, 0);
  notes.approveReleaseNoteRevision(db, { noteId: note.id, approvedBy: 'operator', maxLength: 4000 });
  assert.equal((await runner.resumeMobileReleaseUpload({ ...options, authorizeUpload: async () => ({ allowed: false, reason: 'source not on protected branch' }) })).ok, false);
  assert.equal(uploads, 0);
  assert.equal((await runner.resumeMobileReleaseUpload(options)).ok, true);
  assert.equal(uploads, 1);
  assert.equal(runner.getBuild(ID, { db }).upload_outcome, 'upload-completed');
  assert.equal((await runner.resumeMobileReleaseUpload(options)).reused, true);
  assert.equal(uploads, 1);
  insertBuild(ID, { artifact_manifest: JSON.stringify([artifact]) });
  await runner.retainMobileBuildArtifacts({ db, buildId: ID, project: 'demo' });
  const retained = JSON.parse(runner.getBuild(ID, { db }).artifact_manifest)[0];
  assert.ok(existsSync(retained.path));
  rmSync(artifactPath);
  assertVerifiedMobileUploadGate(await verifyRetainedMobileUpload({ row: runner.getBuild(ID, { db }), artifact: retained }), 'ios');
  writeFileSync(retained.path, 'changed bytes');
  await assert.rejects(verifyRetainedMobileUpload({ row: runner.getBuild(ID, { db }), artifact: retained }), /checksum changed/);
  db.prepare('UPDATE builds SET status = ? WHERE id = ?').run('cancelled', ID);
  assert.equal((await runner.resumeMobileReleaseUpload(options)).ok, false);
  assert.equal(uploads, 1);
  const cancel = await runner.cancelReleaseBuild(ID, { db });
  assert.equal(cancel.ok, true);
  assert.equal(cancel.status, 'cancelled');
});

test('a Windows Dispatch build can resume its retained Android AAB with the approved Fastlane changelog', async () => {
  const buildId = '1791268039050829';
  const androidTarget = 'android-release-aab';
  const artifactPath = join(root, 'app-release.aab');
  const keyPath = join(root, 'play-key.json');
  writeFileSync(keyPath, '{}');
  await mobileArtifact(artifactPath, 'android', 'base/assets/public/.orbit/release-provenance.json', [
    ['base/assets/fixture.bin', Buffer.alloc(1024 * 1024)],
  ]);
  const artifact = { path: artifactPath, sha512: createHash('sha512').update(readFileSync(artifactPath)).digest('hex') };
  const row = insertBuild(buildId, {
    target: androidTarget, platform: 'win', kind: 'aab', upload_intent: 'upload',
    release_channel: 'internal', release_destination: 'google_play', artifact_manifest: JSON.stringify([artifact]),
  });
  await assert.rejects(verifyRetainedMobileUpload({ row: { ...row, build_number: 42 }, artifact }), /does not match/);
  await assert.rejects(verifyRetainedMobileUpload({ row: { ...row, kind: 'apk' }, artifact }), /no reusable verified artifact/);
  const note = notes.saveReleaseNoteRevision(db, {
    identity: { project: 'demo', target: androidTarget, channel: 'internal', destination: 'google_play', locale: 'en-US',
      version: row.version, buildIdentifier: String(row.build_number), fromCommit: FROM, toCommit: HEAD },
    body: 'Faster daily tracking', origin: 'manual',
  });
  notes.approveReleaseNoteRevision(db, { noteId: note.id, approvedBy: 'operator' });

  let uploads = 0;
  const result = await runner.resumeMobileReleaseUpload({
    buildId, db, projectRoot,
    config: { targets: { [androidTarget]: { platform: 'win', kind: 'aab', autoUpload: true } } },
    getSecretFn: () => keyPath,
    authorizeUpload: async () => ({ allowed: true }),
    androidFastlane: {
      resolveAndroidPackageName: () => 'com.demo',
      async runFastlaneUpload(_projectRoot, lane, env, callbacks) {
        uploads++;
        assert.equal(lane, 'internal');
        assert.equal(env.ORBIT_AAB_PATH, artifactPath);
        assert.equal(env.ORBIT_ANDROID_VERSION_CODE, '41');
        assert.equal(env.ORBIT_PLAY_METADATA_PATH, join(projectRoot, 'fastlane', 'metadata', 'android'));
        const changelog = join(env.ORBIT_PLAY_METADATA_PATH, 'en-US', 'changelogs', '41.txt');
        assert.equal(readFileSync(changelog, 'utf8').trim(), 'Faster daily tracking');
        assertVerifiedMobileUploadGate(callbacks.releaseGate, 'android');
        return { exitCode: 0 };
      },
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(uploads, 1);
  assert.equal(runner.getBuild(buildId, { db }).platform, 'win');
  assert.equal(runner.getBuild(buildId, { db }).upload_outcome, 'upload-completed');
});

test.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
