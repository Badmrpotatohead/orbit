import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

const root = mkdtempSync(join(tmpdir(), 'orbit-mcp-session-contract-'));
const configDir = join(root, 'config');
const projectRoot = join(root, 'project');
mkdirSync(configDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = configDir;
process.env.ORBIT_PORT = '1'; // Auto-config health probes must never reach the user's server.

const git = (args) => execFileSync('git', ['-c', `core.hooksPath=${join(projectRoot, '.test-hooks')}`, ...args], { cwd: projectRoot, encoding: 'utf8', stdio: 'pipe' });
git(['init', '-b', 'master']);
git(['config', 'user.email', 'session-contract@example.com']);
git(['config', 'user.name', 'Session Contract']);
git(['config', 'commit.gpgsign', 'false']);
mkdirSync(join(projectRoot, '.test-hooks'), { recursive: true });
git(['config', 'core.hooksPath', '.test-hooks']);
writeFileSync(join(projectRoot, 'package.json'), '{"name":"session-contract","version":"1.0.0"}\n');
git(['add', '-A']);
git(['commit', '-m', 'fixture']);

const config = {
  settings: {},
  projects: { fixture: { path: projectRoot, completion_log: 'COMPLETION_LOG.md', settings: {} } },
  tokens: [],
};
const persistConfig = async next => writeFileSync(join(configDir, 'config.json'), JSON.stringify(next));
writeFileSync(join(configDir, 'config.json'), JSON.stringify(config));

const { initQueue } = await import('../src/queue.js');
const { mountMcpServer } = await import('../src/mcp-server.js');
const { LOCAL_MCP_TOKEN_SCOPE, mintStoredToken, issueLocalMcpToken } = await import('../src/auth-token-store.js');
const { workingSessionSchemaContractErrors } = await import('../src/mcp-working-session-schema.js');
await initQueue();
const { syncLocalMcpAutoConfig, resolveLocalMcpCredential } = await import('../src/local-mcp-auto-config.js');
const home = join(root, 'home');
const refresh = () => syncLocalMcpAutoConfig({ loadConfig: () => config, saveConfig: persistConfig, homedir: home, probe: false });
await refresh();
const configuredToken = () => JSON.parse(readFileSync(join(home, '.claude', 'settings.json'))).mcpServers.claude_ai_orbit.headers.Authorization.slice(7);
let token = configuredToken();

const { mcpWorkingSessionsPath } = await import('../src/paths.js');
const shellCalls = [];
const app = express();
mountMcpServer({
  app,
  config,
  pkg: { version: 'test' },
  _qaRegistry: {},
  _internalServerToken: 'fixture-internal',
  activeCodeProcesses: new Map(),
  isLocalhost: req => ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.remoteAddress),
  getRemoteMcpDevBypassStatus: () => ({ active: false }),
  getCachedOauthSecret: () => null,
  _getMcpDiscoveryUrls: () => ({}),
  getLocalNodeName: () => 'session-contract-node',
  broadcastDeployEvent: () => {},
  executeShellExec: async (command, cwd) => {
    shellCalls.push({ command, cwd });
    writeFileSync(join(cwd, 'shell-proof.txt'), `${command}\n`);
    return { ok: true, cwd };
  },
});
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const url = `http://127.0.0.1:${server.address().port}/mcp-v2`;

test.after(() => {
  server.closeAllConnections();
  server.close();
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
});

function client() {
  return { session: null };
}

async function rpc(entry, method, params = {}, headers = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(entry.session ? { 'Mcp-Session-Id': entry.session } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  entry.session = response.headers.get('mcp-session-id') || entry.session;
  assert.equal(response.status, 200);
  const text = await response.text();
  const data = text.split('\n').find(line => line.startsWith('data:'));
  const body = JSON.parse(data ? data.slice(5) : text);
  assert.equal(body.error, undefined, JSON.stringify(body));
  return body.result;
}

async function initialize(entry) {
  await rpc(entry, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'working-session-contract-test', version: '1' },
  });
  return entry;
}

function toolBody(result) {
  return JSON.parse(result.content[0].text);
}


const baseline = process.env.ORBIT_8351_BASELINE === '1';
const call = async (name, args, headers = {}) => { const entry = client(); await rpc(entry, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: {name: 'recovery-test', version: '1'} }, headers); return toolBody(await rpc(entry, 'tools/call', { name, arguments: args }, headers)); };
const start = async task => {
  const result = await call('orbit_start_worktree_session', { project: 'fixture', task });
  assert.ok(result.working_session, JSON.stringify(result));
  return result;
};
function restartRefresh() {
  const script = `import { readFileSync, writeFileSync } from 'node:fs';
    import { syncLocalMcpAutoConfig } from './src/local-mcp-auto-config.js';
    const path = process.env.ORBIT_CONFIG_DIR + '/config.json';
    const config = JSON.parse(readFileSync(path));
    const result = await syncLocalMcpAutoConfig({loadConfig: () => config, saveConfig: next => writeFileSync(path, JSON.stringify(next)), homedir: process.env.FIXTURE_HOME, probe: false});
    if (!result.ok) throw new Error(result.reason);`;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: process.cwd(), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', FIXTURE_HOME: home }, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(child.status, 0, child.stderr);
  config.tokens = JSON.parse(readFileSync(join(configDir, 'config.json'))).tokens;
  token = configuredToken();
}

test('#8351 persisted managed credential survives cache loss through real HTTP auth and dispatch', async () => {
  const original = token;
  const started = await start('credential-restart');
  assert.ok(started.working_session, JSON.stringify(started));
  const counts = { initial: config.tokens.length };
  restartRefresh();
  counts.freshProcess = config.tokens.length;
  const resumed = await call('orbit_resume_worktree_session', { working_session: started.working_session });
  const ended = await call('orbit_end_worktree_session', { working_session: started.working_session });
  if (baseline) {
    assert.notEqual(token, original);
    assert.equal(resumed.error, 'working_session_caller_mismatch');
    assert.equal(ended.error, 'working_session_caller_mismatch');
    assert.equal(existsSync(started.working_directory), true);
  } else {
    assert.equal(token, original);
    assert.equal(resumed.error, undefined, JSON.stringify(resumed));
    assert.equal(ended.ok, true, JSON.stringify(ended));
    assert.equal(config.tokens.length, counts.initial);
    const replacementSession = await start('required-replacement');
    const owner = rowFor(replacementSession);
    config.tokens.find(entry => `token:${entry.id}` === owner.callerKey).revokedAt = '2026-01-01T00:00:00Z';
    await persistConfig(config);
    restartRefresh();
    counts.requiredReplacement = config.tokens.length - counts.freshProcess;
    assert.equal(counts.requiredReplacement, 1);
    assert.notEqual(token, original);
    for (const name of ['orbit_resume_worktree_session', 'orbit_end_worktree_session']) {
      const refused = await call(name, {working_session:replacementSession.working_session});
      assert.equal(refused.error, 'working_session_caller_mismatch');
    }
    const preview = await previewFor(replacementSession);
    assert.equal(preview.ok, true, JSON.stringify(preview));
    const closed = await applyFor(replacementSession, preview);
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(rowFor(replacementSession).callerKey, owner.callerKey);
  }
  console.log('credential transition issuance counts:', JSON.stringify(counts), baseline ? 'baseline: resume/end caller mismatch, retained' : 'fixed: resume/end succeed');
});

const records = () => JSON.parse(readFileSync(mcpWorkingSessionsPath)).sessions;
const rowFor = started => records().find(row => row.worktreePath === started.working_directory);
const selectionFor = started => ({ project: 'fixture', workspace_id: rowFor(started).workspaceId });
const previewFor = started => call('orbit_end_worktree_session', { ...selectionFor(started), recovery: 'preview' });
const applyFor = (started, preview) => call('orbit_end_worktree_session', { ...selectionFor(started), recovery: 'apply', expected_preview: preview.expected_preview });
const gitAt = (cwd, args) => execFileSync('git', ['-c', 'core.hooksPath=.test-hooks', ...args], {cwd, encoding:'utf8', stdio:'pipe'}).trim();

if (!baseline) {
  test('#8351 operator closes exactly the stranded legacy record, preserving owner, branches and unrelated evidence', async () => {
    const legacyToken = token;
    const stranded = await start('lost-bearer');
    const unrelated = await start('unrelated-owner-session');
    // A committed branch already merged into master must also survive recovery.
    const branch = rowFor(stranded).branch;
    const branchHead = gitAt(projectRoot, ['rev-parse', branch]);
    const evidence = join(root, 'preserved.zip');
    writeFileSync(evidence, 'synthetic archive evidence');
    const before = records();
    const originalRow = structuredClone(rowFor(stranded));
    const originalOther = rowFor(unrelated);
    const replacement = await issueLocalMcpToken(config, { rotate: true, saveConfig: persistConfig });
    token = replacement.token;
    assert.equal(config.tokens.some(row => row.id === originalRow.callerKey.slice(6)), false);
    for (const name of ['orbit_resume_worktree_session', 'orbit_end_worktree_session']) {
      const result = await call(name, {working_session: stranded.working_session});
      assert.equal(result.error, 'working_session_caller_mismatch');
    }
    const preview = await previewFor(stranded);
    assert.equal(preview.ok, true, JSON.stringify(preview));
    assert.deepEqual(records(), before, 'preview must not touch lastSeen or any persisted byte');
    assert.deepEqual(preview.preview.registry_record, originalRow);
    assert.equal(preview.preview.workspace.branch, branch);
    assert.equal(preview.preview.workspace.head, branchHead);
    assert.equal(preview.preview.workspace.ownerMarker.sessionId, originalRow.workspaceId);
    const foreignHandle = await call('orbit_end_worktree_session', {...selectionFor(stranded), working_session: unrelated.working_session, recovery:'apply', expected_preview:preview.expected_preview});
    assert.equal(foreignHandle.ok, false);
    const result = await applyFor(stranded, preview);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.branchDeleted, false);
    assert.equal(result.working_session_state, 'ended');
    assert.equal(existsSync(stranded.working_directory), false);
    assert.equal(gitAt(projectRoot, ['worktree','list','--porcelain']).includes(stranded.working_directory.replaceAll('\\','/')), false);
    assert.equal(gitAt(projectRoot, ['rev-parse', branch]), branchHead);
    assert.equal(rowFor(stranded).callerKey, originalRow.callerKey);
    assert.deepEqual(rowFor(unrelated), originalOther);
    assert.equal(readFileSync(evidence, 'utf8'), 'synthetic archive evidence');
    const retry = await applyFor(stranded, preview);
    assert.equal(retry.ok, true);
    assert.equal(retry.reason, 'already-ended');
    assert.notEqual(token, legacyToken);
  });

  test('#8351 preview requires validated local operator authority; spoofed args and forwarded requests grant none', async () => {
    const started = await start('authority-matrix');
    const args = {...selectionFor(started), recovery:'preview', authenticatedTokenId:config.tokens[0].id, isSocketLocal:true, isTunneled:false, callerKey:'operator', accountId:'owner'};
    const registryBefore = readFileSync(mcpWorkingSessionsPath, 'utf8');
    for (const headers of [
      {'x-orbit-tunneled':'1'}, {'x-forwarded-for':'203.0.113.7'}, {Forwarded:'for=203.0.113.7'},
      {Authorization:''}, {'Authorization':'', 'x-orbit-project':'fixture'},
    ]) {
      const result = await call('orbit_end_worktree_session', args, headers);
      assert.ok(result.error || result.ok === false, JSON.stringify(result));
    }
    for (const scope of ['project:fixture', 'project:fixture:readonly']) {
      const issued = await mintStoredToken(config, {label:'project fixture', scope, persist:persistConfig});
      const result = await call('orbit_end_worktree_session', args, {Authorization:`Bearer ${issued.token}`});
      assert.ok(result.error || result.ok === false, JSON.stringify(result));
    }
    assert.equal(readFileSync(mcpWorkingSessionsPath,'utf8'), registryBefore);
    const operator = await mintStoredToken(config, {label:'full fixture',scope:'full',persist:persistConfig});
    const result = await call('orbit_end_worktree_session', {...selectionFor(started), recovery:'preview'}, {Authorization:`Bearer ${operator.token}`});
    assert.equal(result.ok, true, JSON.stringify(result));
  });

  test('#8351 stale HEAD/marker and dirty workspaces are retained until a fresh safe preview', async () => {
    const started = await start('stale-preview');
    const preview = await previewFor(started);
    assert.equal(preview.ok, true, JSON.stringify(preview));
    writeFileSync(join(started.working_directory, 'dirty.txt'), 'user work');
    const dirty = await applyFor(started, preview);
    assert.equal(dirty.reason, 'session-has-uncommitted-changes', JSON.stringify(dirty));
    assert.equal(rowFor(started).state, 'active');
    assert.equal(readFileSync(join(started.working_directory,'dirty.txt'),'utf8'), 'user work');
    gitAt(started.working_directory, ['add','dirty.txt']);
    gitAt(started.working_directory, ['commit','-m','fixture preserved change']);
    const stale = await applyFor(started, preview);
    assert.equal(stale.reason, 'session-recovery-preview-stale');
    const fresh = await previewFor(started);
    const markerPath = join(started.working_directory,'.orbit-session-owner.json');
    const marker = readFileSync(markerPath,'utf8');
    writeFileSync(markerPath, JSON.stringify({...JSON.parse(marker), ownerPid:987654321}));
    assert.equal((await applyFor(started,fresh)).reason, 'session-recovery-preview-stale');
    writeFileSync(markerPath, marker);
    const safe = await previewFor(started);
    const branch = rowFor(started).branch;
    const head = gitAt(projectRoot, ['rev-parse', branch]);
    const closed = await applyFor(started, safe);
    assert.equal(closed.ok,true,JSON.stringify(closed));
    assert.equal(gitAt(projectRoot,['rev-parse',branch]),head);
  });

  test('#8351 stress: refresh/reconnect coalesces issuance while competing close and resume serialize safely', async () => {
    const count = config.tokens.length;
    const loadConfig = () => config;
    const resolveCredential = () => resolveLocalMcpCredential({loadConfig,saveConfig:persistConfig,homedir:home});
    for (let cycle=0;cycle<3;cycle++) {
      const [a,b,c] = await Promise.all([resolveCredential(),resolveCredential(),resolveCredential()]);
      assert.equal(a,b); assert.equal(b,c);
      await refresh();
      token = configuredToken();
      const started = await start(`stress-${cycle}`);
      const selection = selectionFor(started);
      const preview = await previewFor(started);
      const outcomes = await Promise.all([
        call('orbit_end_worktree_session',{...selection,recovery:'apply',expected_preview:preview.expected_preview}),
        call('orbit_resume_worktree_session',{working_session:started.working_session}),
        call('orbit_end_worktree_session',{...selection,recovery:'apply',expected_preview:preview.expected_preview}),
      ]);
      if (rowFor(started).state === 'active') {
        const retry = await applyFor(started,await previewFor(started));
        assert.equal(retry.ok,true,JSON.stringify({outcomes,retry}));
      }
      assert.equal(rowFor(started).state,'ended');
      assert.equal(existsSync(started.working_directory),false);
    }
    assert.equal(config.tokens.length,count);
    console.log('stress issuance delta: 0 across 3 refresh/reconnect cycles with 3 concurrent issuance callers each');
  });
}

if (!baseline) test('#8351 a real live child blocks recovery and the unchanged session remains retryable', async () => {
  const {spawn}=await import('../src/managed-child-process.js');
  const started=await start('live-child');
  const preview=await previewFor(started);
  assert.equal(preview.ok,true,JSON.stringify(preview));
  const child=spawn(process.execPath,['--input-type=module','--eval',"process.stdin.on('data',()=>process.exit(0)); process.stdin.on('end',()=>process.exit(0)); process.stdin.resume(); console.log('ready'); setInterval(()=>{},1000)",started.working_directory],
    {cwd:started.working_directory,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:['pipe','pipe','pipe'],windowsHide:true});
  await new Promise((resolve,reject)=>{child.once('error',reject);child.stdout.once('data',resolve);});
  try {
    const result=await applyFor(started,preview);
    assert.equal(result.reason,'session-processes-live',JSON.stringify(result));
    assert.equal(rowFor(started).state,'active');
    assert.equal(existsSync(started.working_directory),true);
  } finally {
    const exited=new Promise(resolve=>child.once('exit',resolve)); child.stdin.end('stop'); await exited;
  }
  const result=await applyFor(started,preview);
  assert.equal(result.ok,true,JSON.stringify(result));
});
