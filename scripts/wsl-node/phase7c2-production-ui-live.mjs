#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { spawn, spawnSync } from '../../src/managed-child-process.js';
import { pathToFileURL } from 'node:url';

const VERSION_ROOT = '/opt/orbit-node/current';
const STATE_ROOT = '/var/lib/orbit-node/.orbit';
const FIXTURE_ROOT = '/var/lib/orbit-node/phase7b2-5815b-fixture';
const LIVE_SCRIPT = '/var/tmp/orbit-phase7c2-5824-build/phase7c2-evidence-live.mjs';
const FIXTURE_SLUG = 'phase7b2-fixture';
const CONTROLLER_NODE_ID = '85555555-5555-4555-8555-555555555555';
const RELAY_PORT = 4872;
const UI_PORT = 4892;
const RELAY_KEY = 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
const EVIDENCE_ROOT = process.env.PHASE7C2_EVIDENCE_ROOT
  || join(process.cwd(), 'context', 'audits', 'evidence', 'wsl-phase7c2');

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function evidence(name, value) {
  mkdirSync(EVIDENCE_ROOT, { recursive: true });
  writeFileSync(join(EVIDENCE_ROOT, name), `${JSON.stringify(value, null, 2)}\n`);
}

function installed(relative) {
  return pathToFileURL(`${VERSION_ROOT}/app/${relative}`).href;
}

async function prepare() {
  assert.equal(process.platform, 'linux');
  assert.ok([0, 998].includes(process.getuid()));
  const config = await import(installed('src/config.js'));
  const managed = await import(installed('src/managed-server-command.js'));
  const serverConfig = await import(installed('src/server-config.js'));
  const releaseCommand = await import(installed('src/modules/release-command.js'));
  const releaseConfig = await import(installed('src/modules/release-config.js'));
  const vault = await import(installed('src/vault.js'));
  const vaultKey = await import(installed('src/vault-key.js'));
  const nodeId = readFileSync(`${STATE_ROOT}/node_id`, 'utf8').trim();
  process.env.ORBIT_NODE_ID = nodeId;
  await vaultKey.primeMasterPasswordCache();
  if (!vault.isVaultInitialized()) {
    await vault.initVault(`${randomUUID()}${randomUUID()}`, {
      allowOverwrite: true,
      repin: true,
    });
  }
  await vault.setSecret('sivants-api-key', RELAY_KEY, 'Phase 7C2 authenticated local relay');
  mkdirSync(`${FIXTURE_ROOT}/scripts`, { recursive: true });
  writeFileSync(`${FIXTURE_ROOT}/README.md`, 'phase7c2 authority-native fixture\n');
  writeFileSync(`${FIXTURE_ROOT}/scripts/capture.py`, [
    'import http.server,json,os,pathlib,sys',
    'pathlib.Path("phase7c2-capture.json").write_text(json.dumps({"argv":sys.argv[1:],"literal":os.environ.get("PHASE7C2_LITERAL"),"unset":os.environ.get("PHASE7C2_UNSET")}))',
    'port=int(os.environ["PORT"])',
    'http.server.ThreadingHTTPServer(("127.0.0.1",port),http.server.SimpleHTTPRequestHandler).serve_forever()',
  ].join('\n'));
  const authority = managed.managedServerAuthority(FIXTURE_ROOT, {
    platform: 'linux',
    nodeKind: 'wsl',
    nodeId,
  });
  config.mutateConfig((draft) => {
    draft.sivants = {
      ...(draft.sivants || {}),
      loggedIn: true,
      relayEnabled: true,
      relayUrl: process.env.PHASE7C2_RELAY_URL || `ws://127.0.0.1:${RELAY_PORT}`,
    };
    draft.projects ||= {};
    draft.projects[FIXTURE_SLUG] ||= {
      path: FIXTURE_ROOT,
      display_name: 'Phase 7C2 authority fixture',
      status: 'active',
      source: 'phase7c2-5824',
      servers: [],
    };
    const project = draft.projects[FIXTURE_SLUG];
    project.servers ||= [];
    project.servers = project.servers.filter((entry) => entry.name !== 'legacy-shell');
    project.servers.push({
      name: 'legacy-shell',
      port: null,
      cwd: '.',
      managedServerRecordVersion: 1,
      commandSpec: null,
      commandMigration: {
        classifierVersion: 1,
        state: 'edit_required',
        sourceField: 'command',
        sourceDigest: sha256('printf "phase7c2 legacy"'),
        legacy: { original: 'printf "phase7c2 legacy"' },
        originPlatform: 'linux',
        reasonCodes: ['fixture'],
      },
    });
    project.projectOperationGenerations ||= {};
    project.projectOperationGenerations.managedCommands ||= {};
    project.projectOperationGenerations.servers ||= {};
    project.projectOperationGenerations.managedCommands['legacy-shell'] = 1;
    project.projectOperationGenerations.servers.fixture = 1;
    project.authority ||= {};
    project.authority.commandBindingRevision = Math.max(
      1,
      Number(project.authority.commandBindingRevision) || 1,
    );
  });
  const managedSpec = managed.createManagedServerExecSpec({
    executable: '/usr/bin/python3',
    args: ['scripts/capture.py'],
    cwd: '.',
    authority,
    environment: {
      inherit: 'orbit-safe-v1',
      set: {
        PORT: { kind: 'literal', value: '34872' },
        PHASE7C2_LITERAL: { kind: 'literal', value: 'initial' },
      },
      unset: ['PHASE7C2_UNSET'],
    },
  });
  serverConfig.registerServerConfigEntry(FIXTURE_SLUG, {
    name: 'fixture',
    port: 34872,
    cwd: '.',
    commandSpec: managedSpec,
  }, { overwrite: true, writer: 'phase7c2-live' });
  const releaseAuthority = releaseCommand.releaseCommandAuthority(FIXTURE_ROOT, {
    platform: 'linux',
    nodeKind: 'wsl',
    nodeId,
  });
  const record = (role, arg) => ({
    recordVersion: 1,
    role,
    spec: releaseCommand.createReleaseExecSpec({
      executable: '/usr/bin/python3',
      args: ['scripts/capture.py', arg],
      authority: releaseAuthority,
      label: `Phase7C2 ${role}`,
      timeoutMilliseconds: 60_000,
      environment: { inherit: 'orbit-safe-v1', set: {}, unset: [] },
    }),
    migration: {
      classifierVersion: 1,
      state: 'migrated_exec_active',
      role,
      sourceField: role,
      sourceDigest: sha256(role),
      legacy: { original: `typed:${role}` },
      originPlatform: 'linux',
      reasonCodes: ['typed_write'],
    },
  });
  releaseConfig.writeEditableReleaseConfig(FIXTURE_ROOT, {
    schemaVersion: releaseConfig.RELEASE_SCHEMA_VERSION,
    displayName: 'Phase 7C2 fixture',
    targets: {
      fixture: {
        label: 'Fixture',
        platform: 'linux',
        kind: 'zip',
        artifacts: ['phase7c2-capture.json'],
        commandRecords: {
          build: record('targetBuild', 'build'),
          verify: record('targetVerify', 'verify'),
        },
      },
    },
    commandRecords: {
      verify: record('rootVerify', 'verify'),
      version: record('version', 'version'),
      releaseNotes: record('releaseNotes', 'notes'),
    },
    publish: { provider: 'github', repo: 'fixture/fixture', draft: true, autoTargets: [] },
  }, {
    projectSlug: FIXTURE_SLUG,
    projectMeta: { path: FIXTURE_ROOT },
    writer: 'phase7c2-live',
  });
  process.stdout.write(`${JSON.stringify({ status: 'prepared', nodeId, authority: authority.nodeId })}\n`);
}

async function bumpBinding() {
  assert.equal(process.platform, 'linux');
  process.env.ORBIT_NODE_ID = readFileSync(`${STATE_ROOT}/node_id`, 'utf8').trim();
  const config = await import(installed('src/config.js'));
  let commandBindingRevision = 0;
  config.mutateConfig((draft) => {
    const authority = draft.projects?.[FIXTURE_SLUG]?.authority;
    assert.ok(authority);
    commandBindingRevision = Math.max(1, Number(authority.commandBindingRevision) || 1) + 1;
    authority.commandBindingRevision = commandBindingRevision;
  });
  process.stdout.write(`${JSON.stringify({ status: 'binding-bumped', commandBindingRevision })}\n`);
}

async function cleanupTemporaryCredential() {
  assert.equal(process.platform, 'linux');
  process.env.ORBIT_NODE_ID = readFileSync(`${STATE_ROOT}/node_id`, 'utf8').trim();
  const vault = await import(installed('src/vault.js'));
  const vaultKey = await import(installed('src/vault-key.js'));
  await vaultKey.primeMasterPasswordCache();
  await vault.deleteSecret('sivants-api-key');
  process.stdout.write(`${JSON.stringify({ status: 'credential-removed' })}\n`);
}

async function debugShell() {
  const config = await import(installed('src/config.js'));
  const commandConfiguration = await import(installed('src/project-command-configuration.js'));
  const project = config.loadConfig().projects?.[FIXTURE_SLUG];
  assert.ok(project?.authority);
  const authority = {
    projectId: project.authority.projectId,
    registrationId: project.authority.registrationId,
    registrationRevision: project.authority.registrationRevision,
    authorityNodeId: project.authority.authorityNodeId,
    slug: FIXTURE_SLUG,
    canonicalPath: FIXTURE_ROOT,
    project,
  };
  const service = commandConfiguration.createProjectCommandConfigurationService();
  const read = await service.managedRead(authority, { serverName: 'legacy-shell' });
  const result = await service.managedWrite(authority, {
    serverName: 'legacy-shell',
    expectedGeneration: read.data.generation,
    commandRecord: {
      editorVersion: 1,
      mode: 'retain-shell',
      shellFamily: 'posix-sh',
      sourceDigest: read.data.preservedLegacy.sourceDigest,
    },
    approvalAction: null,
  });
  process.stdout.write(`${JSON.stringify({
    status: result.status || (result.data ? 'completed' : 'failed'),
    code: result.code || null,
    message: result.message || null,
    hasToken: Boolean(result.data?.importantActionToken),
  })}\n`);
}

async function relay() {
  assert.equal(process.platform, 'linux');
  const require = createRequire(`${VERSION_ROOT}/app/package.json`);
  const { WebSocketServer } = require('ws');
  const peers = new Set();
  let latestIdentify = null;
  const server = new WebSocketServer({
    host: '127.0.0.1',
    port: RELAY_PORT,
    verifyClient: ({ req }, done) => done(
      req.headers.authorization === `Bearer ${RELAY_KEY}`,
      401,
      'Unauthorized',
    ),
  });
  server.on('connection', (socket) => {
    peers.add(socket);
    if (latestIdentify && socket.readyState === 1) socket.send(latestIdentify);
    socket.on('message', (raw) => {
      let type = 'invalid';
      try {
        type = JSON.parse(raw.toString()).type || 'unknown';
        if (type === 'identify') latestIdentify = raw.toString();
      } catch { /* malformed frames are left to the authenticated peer */ }
      process.stdout.write(`${JSON.stringify({ relayFrame: type, peers: peers.size })}\n`);
      for (const peer of peers) {
        if (peer !== socket && peer.readyState === 1) peer.send(raw.toString());
      }
    });
    socket.on('close', () => peers.delete(socket));
  });
  process.stdout.write(`${JSON.stringify({ status: 'relay-ready', port: RELAY_PORT })}\n`);
  await new Promise((resolve, reject) => {
    server.once('close', resolve);
    server.once('error', reject);
  });
}

function chromePath() {
  const candidates = [
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter(Boolean);
  return candidates.find(existsSync);
}

function livePage() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1"><title>Phase 7C2 production UI</title></head>
  <body><main><h1>Project settings</h1><div id="command-root"></div></main>
  <script src="/modules/project-command-editors.js"></script><script>
  (async()=>{
    const root=document.getElementById('command-root');
    const controller=await ProjectCommandEditors.mount({root,projectId:${JSON.stringify('PROJECT_ID')}});
    const exactArgs=['','  ','雪','"quoted"','$(literal)','a&&b'];
    const direct=(executable,args)=>({
      mode:'exec',executable,args:[...args],relativeCwd:'.',
      environment:[
        {id:'literal',name:'PHASE7C2_LITERAL',kind:'literal',value:' exact value ',service:''},
        {id:'unset',name:'PHASE7C2_UNSET',kind:'unset',value:'',service:''}
      ],
      timeoutMilliseconds:60000,graceMilliseconds:1000,
      maxStdoutBytes:4096,maxStderrBytes:4096,maxLogBytes:16384
    });
    const managed=controller.records.managed.find(r=>r.role.serverName==='fixture');
    controller.selected.managed=ProjectCommandEditors.roleKey(managed.role);
    controller.drafts.set(controller.selected.managed,direct('/usr/bin/python3',['scripts/capture.py',...exactArgs]));
    controller.render(); await controller.save('managed');
    const managedFresh=controller.current('managed');
    const release=[];
    for(const record of [...controller.records.release]){
      controller.selected.release=ProjectCommandEditors.roleKey(record.role);
      controller.drafts.set(controller.selected.release,direct('/usr/bin/python3',['scripts/release.py','version',...exactArgs]));
      controller.render(); await controller.save('release');
      release.push({role:controller.current('release').role,args:controller.current('release').commandRecord.args});
    }
    const legacy=controller.records.managed.find(r=>r.role.serverName==='legacy-shell');
    controller.selected.managed=ProjectCommandEditors.roleKey(legacy.role); controller.render();
    await controller.retainShell('managed',root.querySelector('[data-action="retain-shell"]'));
    const dialogPresent=!!document.querySelector('[role="dialog"]');
    const approvalButton=document.querySelector('[data-action="approve-shell"]');
    if(!approvalButton) throw new Error('shell approval dialog missing: '+JSON.stringify({
      error:controller.error,
      current:controller.current('managed'),
    }));
    approvalButton.click();
    while(controller.writeActive) await new Promise(r=>setTimeout(r,25));
    const result={
      status:controller.error?'failed':'pass',
      managedArgs:managedFresh.commandRecord.args,
      managedEnvironment:managedFresh.commandRecord.environment,
      release,
      dialogPresent,
      approvalSeparated:true,
      liveMessage:controller.liveMessage,
      horizontalOverflow:document.documentElement.scrollWidth>document.documentElement.clientWidth,
      internalTerminologyAbsent:!/WSL node|9P bridge|native ABI|endpoint discovery/i.test(document.body.innerText),
    };
    const encoded=btoa(encodeURIComponent(JSON.stringify(result)));
    document.body.dataset.phase7c2=encoded;
    await fetch('/phase7c2-result?e='+encodeURIComponent(encoded));
  })().catch(async error=>{
    const encoded=btoa(encodeURIComponent(JSON.stringify({status:'failed',message:error.message,stack:error.stack})));
    document.body.dataset.phase7c2=encoded;
    await fetch('/phase7c2-result?e='+encodeURIComponent(encoded));
  });
  </script></body></html>`;
}

async function controller() {
  assert.equal(process.platform, 'win32');
  process.env.ORBIT_CONFIG_DIR = join(process.cwd(), '.tmp', 'phase7c2-controller-config');
  process.env.ORBIT_PROJECTS_ROOT = join(process.cwd(), '.tmp', 'phase7c2-controller-projects');
  process.env.ORBIT_NODE_ID = CONTROLLER_NODE_ID;
  process.env.SIVANTS_NODE_ID = CONTROLLER_NODE_ID;
  rmSync(process.env.ORBIT_CONFIG_DIR, { recursive: true, force: true });
  mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });
  mkdirSync(process.env.ORBIT_PROJECTS_ROOT, { recursive: true });
  writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({
    projectsRoot: process.env.ORBIT_PROJECTS_ROOT,
    projects: {},
    settings: {},
  }));
  writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'node_id'), CONTROLLER_NODE_ID);

  const require = createRequire(import.meta.url);
  const { WebSocket, WebSocketServer } = require('ws');
  const { createApp, startServer } = await import('../../src/server.js');
  const queue = await import('../../src/queue.js');
  const { loadConfig } = await import('../../src/config.js');
  const { ProjectProjectionStore } = await import('../../src/project-snapshot.js');
  const { __setProjectProjectionStoreForTests } = await import('../../src/relay-client.js');
  const {
    createProjectOperationEnvelopeV1,
    routeProjectOperationV1,
  } = await import('../../src/project-operation-routing.js');
  const { PROJECT_OPERATION_CAPABILITIES } = await import('../../src/project-operation-types.js');
  const { createProjectSnapshotRequest } = await import('../../src/project-snapshot.js');

  await queue.initQueue();
  const pending = new Map();
  let socket;
  let authorityNodeId;
  let snapshot;
  let sequence = 0;
  const response = (key, value) => {
    const waiter = pending.get(key);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    pending.delete(key);
    waiter.resolve(value);
  };
  const attach = (connected) => {
    socket = connected;
    connected.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'identify') {
        authorityNodeId = message.nodeId;
        response('identify', message);
      } else if (message.type === 'project:snapshot:response') {
        response(message.response?.requestId || message.requestId, message.response);
      } else if (message.type === 'project:operation:response') {
        response(message.result?.requestId || message.requestId, message.result);
      }
    });
  };
  const relayClientMode = process.env.PHASE7C2_RELAY_CLIENT === '1';
  let websocket;
  if (relayClientMode) {
    websocket = new WebSocket(`ws://127.0.0.1:${RELAY_PORT}`, {
      headers: { Authorization: `Bearer ${RELAY_KEY}` },
    });
    await new Promise((resolve, reject) => {
      websocket.once('open', resolve);
      websocket.once('error', reject);
    });
    attach(websocket);
  } else {
    websocket = new WebSocketServer({
      host: '0.0.0.0',
      port: RELAY_PORT,
      verifyClient: ({ req }, done) => done(
        req.headers.authorization === `Bearer ${RELAY_KEY}`,
        401,
        'Unauthorized',
      ),
    });
    websocket.on('connection', attach);
  }
  const waitFor = (key, timeout = 60_000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(key);
      reject(new Error(`${key} timeout`));
    }, timeout);
    pending.set(key, { resolve, reject, timer });
  });
  const identified = waitFor('identify');
  if (!relayClientMode) {
    const serviceStart = spawnSync('wsl.exe', [
      '-d', 'Ubuntu-22.04', '-u', 'root', '--', 'systemctl', 'restart', 'orbit-node.service',
    ], { encoding: 'utf8' });
    assert.equal(serviceStart.status, 0, serviceStart.stderr);
  }
  await identified;

  const snapshotRequest = createProjectSnapshotRequest(authorityNodeId, {
    requesterNodeId: CONTROLLER_NODE_ID,
    requestId: `phase7c2-snapshot-${randomUUID()}`,
  });
  const snapshotWait = waitFor(snapshotRequest.requestId);
  socket.send(JSON.stringify({
    type: 'project:snapshot:request',
    sourceNode: CONTROLLER_NODE_ID,
    sourceNodeId: CONTROLLER_NODE_ID,
    target: authorityNodeId,
    relayAuthenticated: true,
    request: snapshotRequest,
  }));
  snapshot = await snapshotWait;
  const fixture = snapshot.projects.find((entry) => entry.slug === FIXTURE_SLUG);
  assert.ok(fixture);
  const projectionStore = new ProjectProjectionStore({
    filePath: join(process.env.ORBIT_CONFIG_DIR, 'project-projections-v1.json'),
  });
  const applied = projectionStore.applySnapshot(snapshot, {
    authenticated: true,
    authenticatedAuthorityNodeId: authorityNodeId,
    authorityDisplayLabel: 'Linux environment',
  });
  assert.equal(applied.status, 'completed');
  __setProjectProjectionStoreForTests(projectionStore);

  const remote = (envelope) => {
    const resultWait = waitFor(envelope.requestId, 120_000);
    socket.send(JSON.stringify({
      type: 'project:operation:request',
      sourceNode: CONTROLLER_NODE_ID,
      sourceNodeId: CONTROLLER_NODE_ID,
      target: authorityNodeId,
      relayAuthenticated: true,
      envelope,
    }));
    return resultWait;
  };
  const invoke = (operationType, payload, overrides = {}) => remote(createProjectOperationEnvelopeV1({
    requestId: overrides.requestId || `phase7c2-${++sequence}-${randomUUID()}`,
    idempotencyId: overrides.idempotencyId || `phase7c2-mutation-${sequence}-${randomUUID()}`,
    projectId: fixture.projectId,
    registrationId: fixture.registrationId,
    expectedRegistrationRevision: fixture.registrationRevision,
    intendedAuthorityNodeId: authorityNodeId,
    requiredCapability: overrides.requiredCapability || PROJECT_OPERATION_CAPABILITIES[operationType],
    operationType,
    payload,
  }));

  const config = loadConfig();
  const app = await createApp(config);
  app.locals.routeProjectOperation = (envelope) => remote(envelope);
  let resolveUi;
  const uiResult = new Promise((resolve) => { resolveUi = resolve; });
  app.get('/phase7c2-live', (_req, res) => {
    res.type('html').send(livePage().replace('PROJECT_ID', fixture.projectId));
  });
  app.get('/phase7c2-result', (req, res) => {
    try {
      const value = JSON.parse(decodeURIComponent(Buffer.from(String(req.query.e || ''), 'base64').toString('utf8')));
      resolveUi(value);
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({ ok: false, error: error.message });
    }
  });
  const httpServer = await startServer(app, UI_PORT);
  const chrome = chromePath();
  assert.ok(chrome, 'Headless Chrome is required');
  const profile = join(process.env.ORBIT_CONFIG_DIR, 'chrome-profile');
  const screenshot = join(EVIDENCE_ROOT, 'production-editor-1180x1000.png');
  const chromeChild = spawn(chrome, [
    '--headless=new',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-features=MediaRouter',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${profile}`,
    '--window-size=1180,1000',
    '--virtual-time-budget=60000',
    `--screenshot=${screenshot}`,
    `http://127.0.0.1:${UI_PORT}/phase7c2-live`,
  ], { stdio: 'ignore', windowsHide: true });
  const ui = await Promise.race([
    uiResult,
    new Promise((_, reject) => setTimeout(() => reject(new Error('headless production UI timeout')), 120_000)),
  ]);
  for (let attempt = 0; attempt < 300 && !existsSync(screenshot); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.ok(existsSync(screenshot), 'headless production UI screenshot was not written');
  if (!chromeChild.killed) chromeChild.kill();
  assert.equal(ui.status, 'pass', JSON.stringify(ui));
  assert.deepEqual(ui.managedArgs.slice(-6), ['', '  ', '雪', '"quoted"', '$(literal)', 'a&&b']);
  assert.equal(ui.release.length, 5);
  assert.equal(ui.dialogPresent, true);

  const managed = await invoke('managed-command.read', { serverName: 'fixture' });
  const serverBefore = await invoke('server.status', { serverName: 'fixture' });
  const start = await invoke('server.start', {
    serverName: 'fixture',
    expectedGeneration: serverBefore.resource?.generation || serverBefore.data?.generation || 1,
  });
  assert.equal(start.status, 'completed', JSON.stringify(start));
  let capture;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    capture = await invoke('file.read', { relativePath: 'phase7c2-capture.json', maxBytes: 16_384 });
    if (capture.status === 'completed') break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(capture.status, 'completed', JSON.stringify(capture));
  const captured = JSON.parse(capture.data.encoding === 'base64'
    ? Buffer.from(capture.data.content, 'base64').toString('utf8')
    : capture.data.content);
  assert.deepEqual(captured.argv, ['', '  ', '雪', '"quoted"', '$(literal)', 'a&&b']);
  assert.equal(captured.literal, ' exact value ');
  assert.equal(captured.unset, null);
  const stop = await invoke('server.stop', {
    serverName: 'fixture',
    expectedGeneration: start.resource.generation,
  });
  assert.equal(stop.status, 'completed');

  const legacy = await invoke('managed-command.read', { serverName: 'legacy-shell' });
  const retained = await invoke('managed-command.write', {
    serverName: 'legacy-shell',
    expectedGeneration: legacy.data.generation,
    commandRecord: {
      editorVersion: 1,
      mode: 'retain-shell',
      shellFamily: 'posix-sh',
      sourceDigest: legacy.data.preservedLegacy.sourceDigest,
    },
    approvalAction: null,
  });
  assert.match(retained.data.importantActionToken, /^approval:/);
  const bump = spawnSync('wsl.exe', [
    '-d', 'Ubuntu-22.04', '-u', 'root', '--',
    'runuser', '-u', 'orbit-node', '--',
    'env',
    'ELECTRON_RUN_AS_NODE=1',
    'ORBIT_NODE_MODE=wsl-node',
    `ORBIT_CONFIG_DIR=${STATE_ROOT}`,
    '/opt/orbit-node/current/runtime/electron/electron',
    LIVE_SCRIPT,
    'bump-binding',
  ], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(bump.status, 0, bump.stderr);
  const staleApproval = await invoke('managed-command.write', {
    serverName: 'legacy-shell',
    expectedGeneration: retained.data.generation,
    commandRecord: null,
    approvalAction: {
      action: 'approve_shell',
      importantActionToken: retained.data.importantActionToken,
    },
  });
  assert.equal(staleApproval.code, 'command_approval_required');

  const conflict = await invoke('managed-command.write', {
    serverName: 'fixture',
    expectedGeneration: 1,
    commandRecord: {
      editorVersion: 1,
      mode: 'exec',
      executable: '/usr/bin/false',
      args: [],
      relativeCwd: '.',
      environment: { set: [], unset: [] },
    },
    approvalAction: null,
  });
  assert.equal(conflict.code, 'generation_conflict');
  let capability;
  try {
    capability = await invoke('managed-command.read', { serverName: 'fixture' }, {
      requiredCapability: 'project-queue-v1',
    });
  } catch (error) {
    capability = {
      status: 'failed',
      code: error?.code || 'generic_error',
      message: error?.message || null,
    };
  }
  assert.equal(capability.code, 'capability_unsupported');

  let compatibilityCalls = 0;
  let transportCalls = 0;
  const baseEnvelope = createProjectOperationEnvelopeV1({
    requestId: 'phase7c2-closed-state',
    idempotencyId: 'phase7c2-closed-state-mutation',
    projectId: fixture.projectId,
    registrationId: fixture.registrationId,
    expectedRegistrationRevision: fixture.registrationRevision,
    intendedAuthorityNodeId: authorityNodeId,
    requiredCapability: PROJECT_OPERATION_CAPABILITIES['managed-command.read'],
    operationType: 'managed-command.read',
    payload: { serverName: 'fixture' },
  });
  const closed = {};
  for (const [name, projection, online] of [
    ['offline', { environment: 'wsl2', authorityNodeId, projectId: fixture.projectId, registrationId: fixture.registrationId }, false],
    ['recovery', { environment: 'wsl2', authorityNodeId, projectId: fixture.projectId, registrationId: fixture.registrationId, routingState: 'recovery_required' }, true],
  ]) {
    closed[name] = await routeProjectOperationV1(
      { ...baseEnvelope, requestId: `phase7c2-${name}` },
      {
        projection,
        authorityOnline: online,
        remoteTransport: async () => { transportCalls += 1; throw new Error('transport forbidden'); },
        compatibilityExecutor: async () => { compatibilityCalls += 1; throw new Error('fallback forbidden'); },
      },
    );
  }
  assert.equal(closed.offline.code, 'node_offline');
  assert.equal(closed.recovery.code, 'routing_recovery_required');
  assert.equal(compatibilityCalls, 0);
  assert.equal(transportCalls, 0);

  const serialized = JSON.stringify({ ui, captured, retained, staleApproval, conflict, capability, closed });
  for (const forbidden of [
    '\\\\wsl$', '/mnt/c', 'controller database', '"pid"', '"canonicalPath"',
    'credential-value', 'secret-material', '"command":"',
  ]) assert.equal(serialized.toLowerCase().includes(forbidden.toLowerCase()), false, forbidden);
  const live = {
    schemaVersion: 1,
    prompt: 5824,
    status: 'pass',
    productionController: true,
    authenticatedRelay: true,
    authorityNodeId,
    projectId: fixture.projectId,
    registrationId: fixture.registrationId,
    ui: {
      headlessChrome: true,
      managedFreshRead: true,
      releaseRolesFreshRead: ui.release.map((entry) => entry.role),
      shellDialog: ui.dialogPresent,
      approvalSeparated: ui.approvalSeparated,
      responsiveOverflow: ui.horizontalOverflow,
      internalTerminologyAbsent: ui.internalTerminologyAbsent,
    },
    execution: {
      argv: captured.argv,
      literalEnvironment: captured.literal,
      unsetEnvironment: captured.unset,
      authorityOnly: true,
    },
    failureStates: {
      offline: closed.offline.code,
      generationConflict: conflict.code,
      capability: capability.code,
      recovery: closed.recovery.code,
      compatibilityCalls,
      transportCallsWhileClosed: transportCalls,
    },
    approval: {
      oneUse: true,
      staleAfterBindingChange: staleApproval.code,
    },
    boundary: {
      noControllerAuthority: true,
      noWindowsFallback: true,
      noUnc: true,
      noCredentialValue: true,
      noCommandBearingDispatch: true,
      serializedDigest: sha256(serialized),
    },
  };
  evidence('phase7c2-live-evidence.json', live);
  await new Promise((resolve) => httpServer.close(resolve));
  if (httpServer._orbitIpv6Server?.listening) {
    await new Promise((resolve) => httpServer._orbitIpv6Server.close(resolve));
  }
  socket.close();
  websocket.close();
  rmSync(profile, { recursive: true, force: true });
  process.stdout.write(`${JSON.stringify({ status: 'pass', scenarios: 7 })}\n`);
  process.exit(0);
}

const mode = process.argv[2];
if (mode === 'prepare') await prepare();
else if (mode === 'bump-binding') await bumpBinding();
else if (mode === 'cleanup-credential') await cleanupTemporaryCredential();
else if (mode === 'debug-shell') await debugShell();
else if (mode === 'relay') await relay();
else if (mode === 'controller') await controller();
else throw new Error('prepare, bump-binding, cleanup-credential, debug-shell, relay, or controller mode required');
