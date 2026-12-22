import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { prepareAgentBrowserRuntime } from '../src/agent-browser-runtime.js';
import { createAgentHostRuntime, installedMacAutomationBrowsers } from '../src/agent-host-runtime.js';
import { provisionRunCommitRecorder } from '../src/run-commit-record.js';
import { nodeRuntimePath, writeGitMetadataProbe } from '../src/linked-worktree-git-boundary.js';

const require = createRequire(import.meta.url);
const run = promisify(execFile);
const mac = process.platform === 'darwin';
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_CONFIG_|^ORBIT_AGENT_HOST_/.test(k)));
function fixture() {
  const dir = mkdtempSync(resolve('.orbit/tmp/mac-host-7010-'));
  const root = join(dir, 'project'); mkdirSync(root);
  return { dir, root, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
function agentProfile(root, denied = []) {
  return `(version 1)(deny default)(import "system.sb")
    (allow file-read* process-exec process-fork sysctl-read network*)
    (allow file-write* (subpath ${JSON.stringify(root)}) (subpath "/private/tmp") (subpath "/private/var/folders"))
    (deny file-read* (subpath ${JSON.stringify(join(dirname(process.execPath), '..', 'Frameworks'))}))
    ${denied.map(path => `(deny file-read* (literal ${JSON.stringify(path)}))`).join('\n')}`;
}
function hostRequest(env, value) {
  return new Promise((resolveResult, reject) => {
    const socket = connect(Number(env.ORBIT_AGENT_HOST_PORT), '127.0.0.1');
    let output = '';
    socket.on('error', reject);
    socket.on('connect', () => socket.write(JSON.stringify({ token: env.ORBIT_AGENT_HOST_TOKEN, ...value }) + '\n'));
    socket.on('data', data => output += data);
    socket.on('end', () => resolveResult(output.trim().split('\n').map(JSON.parse)));
  });
}

test('#7010 run host rejects foreign tokens, arbitrary operations and non-browser executables before spawning', async () => {
  const f = fixture(); let spawned = 0;
  const host = createAgentHostRuntime({ executionRoot: f.root, profileDirs: [], maxAttempts: 2, browsers: [], spawnChild() { spawned++; throw new Error('must not spawn'); } });
  try {
    await host.ready;
    assert.match((await hostRequest(host.env, { token: 'foreign', kind: 'hook', action: 'x' }))[0].error, /authorization/);
    assert.match((await hostRequest(host.env, { kind: 'shell', command: 'whoami' }))[0].error, /Unsupported/);
    assert.match((await hostRequest(host.env, { kind: 'hook', action: 'constructor' }))[0].error, /Unknown/);
    assert.match((await hostRequest(host.env, { kind: 'browser', executable: process.execPath }))[0].error, /approved location/);
    assert.equal(spawned, 0);
  } finally { host.close(); f.cleanup(); }
});

test('#7010 Mac Chrome is recognized and refused without a host before any native launch', { skip: !mac }, async () => {
  const f = fixture(); const runtime = prepareAgentBrowserRuntime({ executionRoot: f.root, queueRowId: 7010 });
  try {
    await runtime.ready();
    const env = { ...cleanEnv, ...runtime.env }; delete env.ORBIT_AGENT_HOST_PORT;
    const result = await run(nodeRuntimePath(), ['-e', `
      try {require('node:child_process').spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',[]);process.exitCode=1;}
      catch(e){if(e.code!=='ORBIT_BROWSER_HOST_UNAVAILABLE')throw e;console.log(e.code);}`], { cwd: f.root, env });
    assert.match(result.stdout, /ORBIT_BROWSER_HOST_UNAVAILABLE/);
    assert.ok(!readFileSync(runtime.eventFile, 'utf8').includes('"launching"'));
    assert.equal(JSON.parse(readFileSync(runtime.eventFile, 'utf8').trim()).state, 'failed', 'host unavailability must not be presented as an exhausted retry limit');
  } finally { await runtime.stop(); runtime.close('test'); f.cleanup(); }
});

test('#7010 sandboxed Git runs the pinned guard and attribution without loading Electron or SQLite inside the agent', { skip: !mac }, async () => {
  const f = fixture(); let runtime; let db;
  const git = args => execFileSync('git', args, { cwd: f.root, env: cleanEnv, encoding: 'utf8' }).trim();
  try {
    git(['init', '-b', 'run/q7010']); git(['config', 'user.email', 'test@orbit.invalid']); git(['config', 'user.name', 'Orbit Test']); git(['config', 'core.hooksPath', join(f.root, '.hooks')]);
    writeFileSync(join(f.root, 'seed'), 'seed'); git(['add', 'seed']); git(['commit', '-m', 'fixture']);
    const baseline = git(['rev-parse', 'HEAD']);
    const Database = require('better-sqlite3'); db = new Database(join(f.dir, 'queue.db'));
    db.exec(`CREATE TABLE prompts(id INTEGER PRIMARY KEY,project TEXT,launch_attempt_id TEXT,root_queue_row_id INTEGER,authoritative_prompt_number TEXT,prompt_number TEXT,initial_head TEXT,metadata TEXT,commit_verified_at TEXT,commit_verified_hash TEXT,updated_at TEXT);
      CREATE TABLE prompt_run_commits(id INTEGER PRIMARY KEY,queue_row_id INTEGER,project TEXT,commit_hash TEXT,commit_sequence INTEGER,run_branch TEXT,baseline_commit TEXT,run_token TEXT,launch_attempt_id TEXT,record_source TEXT,receipt_path TEXT,recorded_at TEXT);
      CREATE TABLE prompt_commit_ownership(project TEXT,commit_hash TEXT,queue_row_id INTEGER,root_queue_row_id INTEGER,authoritative_prompt_number TEXT,ownership_source TEXT,is_task_commit INTEGER,evidence_json TEXT,project_root TEXT,prompt_number TEXT,source_node TEXT,canonical_ref TEXT,baseline_commit TEXT,verification_source TEXT,verified_at TEXT,run_identity_json TEXT);`);
    db.prepare('INSERT INTO prompts(id,project,authoritative_prompt_number,prompt_number,initial_head,metadata) VALUES(7010,\'test\',\'7010\',\'7010\',?,\'{}\')').run(baseline);
    const recorder = await provisionRunCommitRecorder({ queueRowId: 7010, project: 'test', worktreePath: f.root,
      baselineCommit: baseline, runToken: 'host-test', queueDbPath: db.name, recordsRoot: join(f.root, 'records'), promptNumber: '7010' });
    db.prepare('UPDATE prompts SET metadata=? WHERE id=7010').run(JSON.stringify({ commitAttributionRecord: recorder.metadata }));
    runtime = prepareAgentBrowserRuntime({ executionRoot: f.root, queueRowId: 7010, hostHooks: recorder.hostHooks });
    await runtime.ready();
    const outside = await hostRequest(runtime.env, { kind: 'hook', action: 'commit-message', file: '/etc/passwd' });
    assert.match(outside[0].error, /outside this run/);
    const gitDir = git(['rev-parse', '--absolute-git-dir']);
    const probe = writeGitMetadataProbe({ queueRowId: 7010, boundary: { ok: true, linked: true,
      worktree: f.root, project: f.root, gitDir, commonDir: gitDir, siblingGitDirs: [], branch: 'refs/heads/run/q7010' } });
    const preflight = await run('/usr/bin/sandbox-exec', ['-p', agentProfile(f.root, [db.name]), nodeRuntimePath(), probe.scriptPath], {
      cwd: f.root, env: { ...cleanEnv, ...recorder.env, ...runtime.env },
    });
    assert.match(preflight.stdout, /ORBIT_GIT_METADATA_PROBE_OK/);
    // The agent can alter its run files, but the host must execute the original
    // guard/request pinned by the owner, preserving prompt checks and DB paths.
    writeFileSync(join(recorder.runDir, 'guard-commit-message.cjs'), 'process.exit(0)');
    writeFileSync(join(recorder.runDir, 'request.json'), '{}');
    const driver = join(f.root, 'commit.cjs');
    writeFileSync(driver, `const {spawnSync}=require('node:child_process');
      require('node:fs').writeFileSync('change','change');
      const git=args=>spawnSync('git',args,{encoding:'utf8'});
      if(git(['add','change']).status) throw Error('add failed');
      const wrong=git(['commit','-m','[Test] Prompt #999 — wrong']);
      if(wrong.status===0||!wrong.stderr.includes('does not match')) throw Error(wrong.stderr);
      const right=git(['commit','-m','[Test] Prompt #7010 — correct']);
      if(right.status) throw Error(right.stderr); console.log('GUARD_AND_COMMIT_OK');`);
    const result = await run('/usr/bin/sandbox-exec', ['-p', agentProfile(f.root, [db.name]), nodeRuntimePath(), driver], {
      cwd: f.root, env: { ...cleanEnv, ...recorder.env, ...runtime.env },
    });
    assert.match(result.stdout, /GUARD_AND_COMMIT_OK/);
    assert.equal(db.prepare('SELECT count(*) n FROM prompt_run_commits').get().n, 1);
    assert.equal(db.prepare('SELECT commit_verified_hash FROM prompts WHERE id=7010').get().commit_verified_hash, git(['rev-parse', 'HEAD']));
  } finally { runtime?.close('test'); db?.close(); f.cleanup(); }
});

test('#7010 real Mac browser renders and captures through a sandboxed agent with isolated files and unchanged host app', {
  skip: !mac || !process.env.ORBIT_TEST_PLAYWRIGHT_MODULE ? 'Requires Mac and an installed Playwright module' : false,
}, async () => {
  const f = fixture(); let runtime;
  const http = createServer((_req, res) => res.end('<title>Orbit sandbox test</title><button onclick="this.textContent=\'Clicked\'">Click</button>'));
  await new Promise(resolveListen => http.listen(0, '127.0.0.1', resolveListen));
  try {
    runtime = prepareAgentBrowserRuntime({ executionRoot: f.root, queueRowId: 7010 }); await runtime.ready();
    const candidates = installedMacAutomationBrowsers();
    assert.ok(candidates.length, 'An installed automation browser is required');
    const executables = [candidates.find(p => p.endsWith('/chrome-headless-shell')), candidates.find(p => p.endsWith('/Google Chrome'))].filter(Boolean);
    assert.ok(executables.length);
    const secret = join(f.dir, 'outside-project-secret'); writeFileSync(secret, 'do not expose');
    const driver = join(f.root, 'browser.cjs');
    writeFileSync(driver, `const {chromium}=require(${JSON.stringify(process.env.ORBIT_TEST_PLAYWRIGHT_MODULE)});
      if (!require('node:child_process').spawn[Symbol.for('orbit.agent-browser-spawn')]) throw Error('Browser guard was replaced: '+JSON.stringify({guard:globalThis.__orbitAgentBrowserGuardV1,nodeOptions:process.env.NODE_OPTIONS,spawn:require('node:child_process').spawn.name,modules:Object.keys(require.cache).filter(p=>/managed-child|process-termination|agent-browser/.test(p))}));
      (async()=>{for(const executablePath of ${JSON.stringify(executables)}) { const browser=await chromium.launch({headless:true,executablePath});
        try {const page=await browser.newPage();await page.goto('http://127.0.0.1:${http.address().port}');
          if(await page.title()!=='Orbit sandbox test') throw Error('wrong page');
          await page.getByRole('button').click();if(await page.getByRole('button').textContent()!=='Clicked')throw Error('click failed');
          await page.screenshot({path:'capture-'+executablePath.split('/').at(-1)+'.png'});
          let denied=false;try{await page.goto(${JSON.stringify('file://' + secret)});}catch{denied=true;}
          if(!denied)throw Error('Browser read outside the project');
          console.log('BROWSER_CAPTURE_AND_FILESYSTEM_OK');
        } finally {await browser.close();} }
        if (${executables.length}===2) {
          let blocked=false;try{require('node:child_process').spawn(${JSON.stringify(executables[0])},[]);}catch(e){blocked=e.code==='ORBIT_BROWSER_RETRY_LIMIT';}
          if(!blocked)throw Error('Browser retry limit was bypassed');
        }
      })().catch(e=>{console.error(e);process.exitCode=1});`);
    const result = await run('/usr/bin/sandbox-exec', ['-p', agentProfile(f.root), nodeRuntimePath(), driver], {
      cwd: f.root, env: { ...cleanEnv, ...runtime.env }, maxBuffer: 4 * 1024 * 1024,
    });
    assert.match(result.stdout, /BROWSER_CAPTURE_AND_FILESYSTEM_OK/);
    for (const executable of executables) assert.equal(readFileSync(join(f.root, 'capture-'+executable.split('/').at(-1)+'.png')).subarray(1, 4).toString(), 'PNG');
    const events = readFileSync(runtime.eventFile, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(events.filter(e => e.state === 'launching').length, executables.length);
    assert.equal(events.filter(e => e.state === 'closed').length, executables.length);
  } finally { runtime?.close('test'); await new Promise(resolveClose => http.close(resolveClose)); f.cleanup(); }
});
