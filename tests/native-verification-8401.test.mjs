import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync, realpathSync, chmodSync, copyFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { tmpdir, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { execFile, spawn } from '../src/managed-child-process.js';
import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
import { prepareAgentBrowserRuntime } from '../src/agent-browser-runtime.js';
import { prepareLinkedWorktreeGitPolicy, resolveLinkedWorktreeGitBoundary } from '../src/linked-worktree-git-boundary.js';
import { nativeVerificationForRow } from '../src/native-verification-contract.js';
import { installedMacAutomationBrowsers } from '../src/agent-host-runtime.js';
import { buildStepThreeIntegration } from '../src/prompt-preamble.js';
import { buildRetrySuccessorMetadata } from '../src/retry-successor.js';
import { testFixtureEnvironment } from '../scripts/test-fixture-environment.mjs';
import { provisionRunCommitRecorder } from '../src/run-commit-record.js';

const exec = promisify(execFile);
const projectConfig = { gitPublish: { mode: 'push-upstream', branch: 'master' } };
const row = { content: 'publication: review-only\npublication_branch: codex/native-review',
  metadata: { nativeVerification: { version: 1, kind: 'postgres16' } } };

test('#8401 scoped native capability is explicit, typed and restricted to Mac Codex review publication', () => {
  const input = { row, projectConfig, runner: 'codex', platform: 'darwin', executionBoundary: 'workspace-only' };
  assert.deepEqual(nativeVerificationForRow(input), { version: 1, kind: 'postgres16' });
  assert.equal(nativeVerificationForRow({ ...input, row: { ...row, metadata: {} } }), null);
  assert.deepEqual(nativeVerificationForRow({ ...input, row: { ...row, metadata: { nativeVerification: { version: 1, kind: 'postgres16-firebase-auth' } } } }), { version: 1, kind: 'postgres16-firebase-auth' });
  for (const override of [{ runner: 'claude' }, { platform: 'win32' }, { executionBoundary: 'full-access' },
    { row: { ...row, content: 'publication: review-only' } },
    { row: { ...row, metadata: { nativeVerification: { version: 1, kind: 'postgres16', command: 'shell' } } } },
    { row: { ...row, metadata: { nativeVerification: { version: 1, kind: 'postgres16-firebase-auth', runtime: '/caller-chosen' } } } }]) {
    assert.throws(() => nativeVerificationForRow({ ...input, ...override }), /Native verification requires/);
  }
  const finish = buildStepThreeIntegration({ lifecyclePublication: true,
    publicationContract: { reviewOnly: true, branch: 'codex/native-review', remote: 'origin' } });
  assert.match(finish, /existing isolated-run publisher/);
  assert.doesNotMatch(finish, /git push|Fetch origin/);
  assert.deepEqual(buildRetrySuccessorMetadata({ ...row, id: 1541, project: 'orbit', prompt_number: '8388a' }).nativeVerification,
    row.metadata.nativeVerification, 'A normal successor retains typed native capability, not old host sockets/tokens');
});

test('#8401 nested Git hook keeps its process guard artifacts in the assigned run scratch',
  { skip: process.platform !== 'darwin' }, async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ng-'))), repository = join(root, 'repository');
    const worktree = join(root, '.worktrees', 'slot-1'), project = join(worktree, 'app');
    const env = testFixtureEnvironment(), git = (...args) => exec('git', args, { cwd: repository, env });
    mkdirSync(join(repository, 'app'), { recursive: true });
    await git('init', '-b', 'master'); await git('config', 'user.name', 'Nested hook fixture');
    await git('config', 'user.email', 'nested@orbit.invalid');
    writeFileSync(join(repository, 'app', 'tracked'), 'initial\n');
    await git('add', 'app/tracked'); await git('commit', '-m', 'fixture');
    await git('worktree', 'add', '-b', 'run/q8401', worktree, 'HEAD');
    const hooks = join(root, 'hooks'); mkdirSync(hooks);
    const runtime = prepareAgentBrowserRuntime({ executionRoot: project, queueRowId: 8401,
      inheritedNodeOptions: '', nativeVerification: { version: 1, kind: 'postgres16' }, nativeSocketRoot: join(root, 's') });
    t.after(async () => { await runtime.stop(); runtime.close('test');
      rmSync(join(project, '.orbit'), { recursive: true, force: true });
      const ownedContents = await exec('git', ['show', 'HEAD:app/tracked'], { cwd: worktree, env });
      writeFileSync(join(project, 'tracked'), ownedContents.stdout);
      await exec('git', ['add', 'app/tracked'], { cwd: worktree, env });
      await git('worktree', 'remove', worktree); rmSync(root, { recursive: true, force: true }); });
    await runtime.ready();
    const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
    const body = `require(${JSON.stringify(resolve('src/managed-child-process.cjs'))});
      if(process.env.ORBIT_TEST_PROCESS_GUARD!=='1')throw Error('guard missing');
      console.log('NESTED_GUARD_PROOF:'+JSON.stringify({cwd:process.cwd(),rootPid:process.env.ORBIT_TEST_PROCESS_ROOT_PID,
        pid:process.pid,proof:process.env.ORBIT_TEST_PROCESS_PROOFS}));`;
    writeFileSync(join(hooks, 'pre-commit'), `#!/bin/sh\nexec ${quote(runtime.env.ORBIT_AGENT_HOST_NODE)} -e ${quote(body)}\n`, { mode: 0o700 });
    await git('config', 'core.hooksPath', hooks);
    const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: worktree, repositoryRoot: repository, projectPath: project, queueRowId: 8401 });
    const policy = prepareLinkedWorktreeGitPolicy({ boundary, queueRowId: 8401, runner: 'codex',
      supplementalReadOnlyDirs: [...runtime.readOnlyDirs, hooks], nativeVerification: runtime.nativeDescriptor });
    // Start an independent native guard root in the hook, rather than inheriting
    // this outer test runner's root/proof files and hiding the production bug.
    const clearGuard = Object.keys(process.env).filter(key => key.startsWith('ORBIT_TEST_PROCESS_')).flatMap(key => ['-u', key]);
    const sandbox = (...args) => exec('/opt/homebrew/bin/codex', ['sandbox', ...policy.args, '--', '/usr/bin/env', ...clearGuard, ...args],
      { cwd: project, env: { ...env, ...runtime.env } });
    writeFileSync(join(project, 'tracked'), 'changed\n'); await sandbox('/usr/bin/git', 'add', 'tracked');
    const result = await sandbox('/usr/bin/git', 'commit', '-m', '[Fixture] Prompt #8401 — Nested hook');
    const observed = JSON.parse((result.stdout + result.stderr).match(/NESTED_GUARD_PROOF:([^\n]+)/)[1]);
    assert.equal(observed.cwd, worktree, 'Git legitimately switches hooks to the repository parent');
    assert.equal(Number(observed.rootPid), observed.pid, 'the genuine ownership guard remains enabled');
    assert.ok(observed.proof.startsWith(runtime.scopeDir + '/'));
    assert.ok(existsSync(observed.proof)); assert.equal(existsSync(join(worktree, '.orbit')), false);
  });

test('#8401 only provisioned private installs inherit worktree writes; shared and unknown dependencies remain read-only',
  { skip: process.platform !== 'darwin' }, async () => {
    const root = resolve(mkdtempSync(join(tmpdir(), 'd-')));
    try {
      for (const shape of ['pool', 'install', 'unknown', 'mirror', 'symlink']) {
        const worktree = join(root, shape), dependencies = join(worktree, 'node_modules');
        mkdirSync(worktree);
        const target = shape === 'symlink' ? join(root, 'canonical') : dependencies;
        mkdirSync(target);
        if (shape === 'symlink') symlinkSync(target, dependencies);
        if (shape === 'mirror') writeFileSync(join(dependencies, '.orbit-hardlink-mirror'), '{"kind":"hardlink-mirror"}');
        const runtime = prepareAgentBrowserRuntime({ executionRoot: worktree, queueRowId: 8401,
          dependencyMode: shape === 'unknown' ? null : shape === 'install' ? 'install' : 'pool',
          nativeVerification: { version: 1, kind: 'postgres16' }, nativeSocketRoot: root });
        try {
          await runtime.ready();
          assert.equal(runtime.readOnlyDirs.includes(realpathSync(target)), !['pool', 'install'].includes(shape), shape);
        } finally { await runtime.stop(); runtime.close('test'); }
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

for (const [kind, version] of [['postgres16', 1], ['postgres16-firebase-auth', 1], ['postgres16-firebase-auth-http-browser', 2]]) test(`#8401 real Mac ${kind} scoped shell consumes native services and refuses foreign paths, refs and outbound traffic`,
  { skip: process.platform !== 'darwin' || (kind !== 'postgres16' && !existsSync(join(homedir(), '.orbit/native-tools/firebase-auth/node_modules/firebase-tools/package.json')))
    || (version === 2 && !installedMacAutomationBrowsers().some(path => path.endsWith('/chrome-headless-shell'))) }, async t => {
    const root = resolve(mkdtempSync(join(tmpdir(), 'n-')));
    const repository = join(root, 'repository'), worktree = join(root, 'assigned'), sibling = join(root, 'sibling');
    const env = testFixtureEnvironment();
    const git = async (...args) => exec('git', args, { cwd: repository, env });
    mkdirSync(repository);
    await git('init', '-b', 'master');
    await git('config', 'user.name', 'Native fixture');
    await git('config', 'user.email', 'native@orbit.invalid');
    writeFileSync(join(repository, 'tracked'), 'fixture\n');
    await git('add', 'tracked');
    await git('commit', '-m', 'fixture');
    await git('worktree', 'add', '-b', 'run/q8401', worktree, 'HEAD');
    await git('worktree', 'add', '-b', 'run/q8402', sibling, 'HEAD');
    const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: worktree, repositoryRoot: repository, queueRowId: 8401 });
    assert.equal(boundary.ok, true);
    const Database = createRequire(import.meta.url)('better-sqlite3');
    const db = new Database(join(root, 'queue.db'));
    db.exec(`CREATE TABLE prompts(id INTEGER PRIMARY KEY,project TEXT,launch_attempt_id TEXT,root_queue_row_id INTEGER,authoritative_prompt_number TEXT,prompt_number TEXT,initial_head TEXT,metadata TEXT,commit_verified_at TEXT,commit_verified_hash TEXT,updated_at TEXT);
      CREATE TABLE prompt_run_commits(id INTEGER PRIMARY KEY,queue_row_id INTEGER,project TEXT,commit_hash TEXT,commit_sequence INTEGER,run_branch TEXT,baseline_commit TEXT,run_token TEXT,launch_attempt_id TEXT,record_source TEXT,receipt_path TEXT,recorded_at TEXT);
      CREATE TABLE prompt_commit_ownership(project TEXT,commit_hash TEXT,queue_row_id INTEGER,root_queue_row_id INTEGER,authoritative_prompt_number TEXT,ownership_source TEXT,is_task_commit INTEGER,evidence_json TEXT,project_root TEXT,prompt_number TEXT,source_node TEXT,canonical_ref TEXT,baseline_commit TEXT,verification_source TEXT,verified_at TEXT,run_identity_json TEXT);`);
    // A configured hook outside the checkout was blocked by #3ffe015c3 even
    // though Orbit's injected proxy was readable. Exercise the actual chain.
    const externalHooks = join(root, 'configured-hooks');
    mkdirSync(externalHooks);
    const originalHook = join(externalHooks, 'pre-commit');
    writeFileSync(originalHook, '#!/bin/sh\nset -eu\nif [ -f reject-original-hook ]; then echo original-hook-refused >&2; exit 1; fi\nprintf original-hook-ran > original-hook-proof\n');
    chmodSync(originalHook, 0o700);
    await git('config', 'core.hooksPath', externalHooks);
    const baseline = (await git('rev-parse', 'HEAD')).stdout.trim();
    db.prepare("INSERT INTO prompts(id,project,authoritative_prompt_number,prompt_number,initial_head,metadata) VALUES(8401,'fixture','8401','8401',?,'{}')").run(baseline);
    const recorder = await provisionRunCommitRecorder({ queueRowId: 8401, project: 'fixture', worktreePath: worktree,
      baselineCommit: baseline, runToken: 'native-host-fixture', queueDbPath: db.name, recordsRoot: join(root, 'records'), promptNumber: '8401',
      runGit: async (cwd, args) => { try { return { status: 0, ...(await exec('git', args, { cwd, env })) }; }
        catch (error) { return { status: error.code, stdout: error.stdout, stderr: error.stderr }; } } });
    db.prepare('UPDATE prompts SET metadata=? WHERE id=8401').run(JSON.stringify({ commitAttributionRecord: recorder.metadata }));
    mkdirSync(join(root, 's'));
    symlinkSync(join(root, 's'), join(root, 'a'));
    mkdirSync(join(worktree, 'node_modules', '.prisma', 'client'), { recursive: true });
    const runtime = prepareAgentBrowserRuntime({ executionRoot: worktree, queueRowId: 8401,
      dependencyMode: 'pool',
      nativeVerification: { version, kind }, nativeSocketRoot: join(root, 'a'), hostHooks: recorder.hostHooks,
      nativeFirebaseAuthRoot: join(homedir(), '.orbit/native-tools/firebase-auth') });
    const configBefore = readFileSync(join(repository, '.git/config'), 'utf8');
    t.after(async () => { await runtime.stop(); runtime.close('test'); db.close();
      rmSync(join(worktree, '.orbit'), { recursive: true, force: true });
      rmSync(join(worktree, 'node_modules'), { recursive: true, force: true });
      try { await exec('git', ['ls-files', '--error-unmatch', 'native.txt'], { cwd: worktree, env }); }
      catch { rmSync(join(worktree, 'native.txt'), { force: true }); }
      await git('worktree', 'remove', worktree);
      await git('worktree', 'remove', sibling); rmSync(root, { recursive: true, force: true }); });
    await runtime.ready();
    const policy = prepareLinkedWorktreeGitPolicy({ boundary, queueRowId: 8401, runner: 'codex',
      supplementalReadOnlyDirs: [...runtime.readOnlyDirs, ...recorder.readOnlyDirs, resolve('tests/helpers'), resolve('node_modules')],
      supplementalReadWriteDirs: [recorder.runDir],
      nativeVerification: runtime.nativeDescriptor });
    const sandboxEnv = { ...env, ...recorder.env, ...runtime.env, ORBIT_QUEUE_ROW_ID: '8401' };
    const sandbox = (...args) => exec('/opt/homebrew/bin/codex', ['sandbox', ...policy.args, '--', ...args],
      { cwd: worktree, env: sandboxEnv });
    await sandbox('/opt/homebrew/bin/python3', '-c',
      'from pathlib import Path;p=Path("node_modules/.prisma/client/generated-test");p.write_text("private pool output");assert p.read_text()=="private pool output"');
    // #3ffe015c3 denied the official Node22 default config despite allowing the
    // executable. Probe the actual kernel boundary, not only its TOML string.
    const opensslConfig = '/System/Library/OpenSSL/openssl.cnf';
    if (existsSync(opensslConfig)) {
      await sandbox('/opt/homebrew/bin/python3', '-c',
        'from pathlib import Path;assert Path("/System/Library/OpenSSL/openssl.cnf").read_bytes()');
    }
    // Operator qualification supplies the checksum-verified official runtime;
    // CI still always exercises the exact config read above and all denials.
    if (process.env.ORBIT_TEST_OFFICIAL_NODE22) {
      const pinnedNode = join(worktree, '.orbit/tmp/official-node22');
      copyFileSync(process.env.ORBIT_TEST_OFFICIAL_NODE22, pinnedNode);
      const proof = await sandbox(pinnedNode, '-e',
        'const c=require("node:crypto");if(process.version!=="v22.23.4")throw Error("WRONG_PINNED_RUNTIME");if(c.createHash("sha256").update("abc").digest("hex")!=="ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")throw Error("CRYPTO_FAILED");c.randomBytes(32);console.log("OFFICIAL_NODE22_CRYPTO_OK")');
      assert.match(proof.stdout, /OFFICIAL_NODE22_CRYPTO_OK/);
    }

    // Both invocations own a credential-free report. A second-use failure must
    // retain its actual reason before fixture cleanup, just like the first.
    const diagnosticCanary = async reportPath => {
      try {
        await sandbox('/opt/homebrew/bin/python3', resolve('scripts/queued-native-canary-8388a.py'), '--diagnostic', '--output', reportPath);
      } catch (error) {
        let reportText;
        try { reportText = readFileSync(reportPath, 'utf8'); } catch { /* retain process evidence when no report exists */ }
        if (reportText) {
          assert.equal(reportText.includes('password'), false);
          throw new Error(reportText);
        }
        throw new Error(error.stderr || error.message);
      }
      return JSON.parse(readFileSync(reportPath, 'utf8'));
    };
    const reportPath = join(worktree, '.orbit/tmp/canary.json');
    const report = await diagnosticCanary(reportPath);
    assert.equal(report.provenance, 'diagnostic-fixture');
    assert.equal(report.nativeAcceptance, 'pass', JSON.stringify(report));
    assert.equal(report.runtime.clientHost, runtime.nativeDescriptor.socketDir);
    assert.equal(Object.keys(report.cases).length, 11);
    assert.equal(JSON.stringify(report).includes('password'), false);
    // #8388b passed once, then the same host incorrectly retained its exclusive
    // lease after the provider had stopped and cleaned up. Reuse the exact host.
    const secondReportPath = join(worktree, '.orbit/tmp/canary-second.json');
    const secondReport = await diagnosticCanary(secondReportPath);
    assert.equal(secondReport.nativeAcceptance, 'pass', JSON.stringify(secondReport));
    assert.equal(Object.keys(secondReport.cases).length, 11);
    assert.equal(secondReport.runtime.clientHost, report.runtime.clientHost);
    const managed = await sandbox('/opt/homebrew/bin/python3', resolve('tests/helpers/native-managed-finalization-8401.py'));
    const managedProof = JSON.parse(managed.stdout);
    assert.equal(managedProof.cases.length, 7);
    assert.equal(managedProof.productCatalogApproved, false);
    assert.equal(JSON.stringify(managedProof).includes('password'), false);
    if (kind !== 'postgres16') {
      const auth = await sandbox(runtime.env.ORBIT_AGENT_HOST_NODE, resolve('tests/helpers/native-firebase-auth-8401.cjs'),
        createRequire(import.meta.url).resolve('firebase-admin/app'), createRequire(import.meta.url).resolve('firebase-admin/auth'));
      const authProof = JSON.parse(auth.stdout);
      assert.equal(authProof.cases.length, 4);
      assert.equal(authProof.productionCredentialsUsed, false);
    }
    const forbiddenRef = join(boundary.commonDir, 'refs/heads/forbidden-native-8401.lock');
    const script = `import os,pathlib,json
results=[]
for path,mode in ${JSON.stringify([[join(repository, '.git/config'), 'write'], [forbiddenRef, 'create'],
      [join(sibling, 'tracked'), 'read'], [join(boundary.siblingGitDirs[0], 'HEAD'), 'read'], [runtime.nativePrivateDir, 'list'], [originalHook, 'write']])}:
 try:
  if mode=='write': os.close(os.open(path,os.O_WRONLY))
  elif mode=='create': os.close(os.open(path,os.O_CREAT|os.O_EXCL|os.O_WRONLY));os.unlink(path)
  elif mode=='list': os.listdir(path)
  else: pathlib.Path(path).read_text()
  results.append(False)
 except PermissionError: results.append(True)
assert all(results),results
print(json.dumps(results))`;
    assert.match((await sandbox('/opt/homebrew/bin/python3', '-c', script)).stdout, /true/);
    for (const args of [['--noproxy', '*'], []]) {
      await assert.rejects(sandbox('/usr/bin/curl', ...args, '-fI', 'https://example.com/'));
    }
    await sandbox('/opt/homebrew/bin/python3', '-c',
      'import socket,errno;s=socket.socket();s.setblocking(False);assert s.connect_ex(("1.1.1.1",443))==errno.EPERM');
    writeFileSync(join(worktree, 'native.txt'), 'task-owned\n');
    await sandbox('/usr/bin/git', 'add', 'native.txt');
    await assert.rejects(sandbox('/usr/bin/git', 'commit', '-m', '[Orbit] Prompt #999 — Wrong run tag'), /authoritative prompt/);
    writeFileSync(join(worktree, 'reject-original-hook'), 'reject');
    await assert.rejects(sandbox('/usr/bin/git', 'commit', '-m', '[Orbit] Prompt #8401 — Native commit canary'), /original-hook-refused/);
    rmSync(join(worktree, 'reject-original-hook'));
    await sandbox('/usr/bin/git', 'commit', '-m', '[Orbit] Prompt #8401 — Native commit canary');
    assert.equal(readFileSync(join(worktree, 'original-hook-proof'), 'utf8'), 'original-hook-ran');
    rmSync(join(worktree, 'original-hook-proof'));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompt_run_commits WHERE queue_row_id=8401').get().n, 1,
      'The real pinned post-commit recorder must run through the Unix host; an ignored hook error is not success');
    assert.equal(readFileSync(join(repository, '.git/config'), 'utf8'), configBefore);
    assert.equal((await git('rev-parse', 'master')).stdout, (await git('rev-parse', 'run/q8402')).stdout);
    // A review publisher acts after the run, outside this command sandbox;
    // no host native operation accepts arbitrary Git refs, SQL, or programs.
  });

test('#8401 native cluster follows the existing PTY owner through host handoff and cancellation',
  { skip: process.platform !== 'darwin' }, async () => {
    const root = resolve(mkdtempSync(join(tmpdir(), 'p-')));
    const runtime = prepareAgentBrowserRuntime({ executionRoot: root, queueRowId: 8401,
      nativeVerification: { version: 1, kind: 'postgres16' }, nativeSocketRoot: root });
    const broker = createAgentPtyBroker({ registryRoot: root, resolveHelperIdentity: async () => null });
    let pty, helper;
    try {
      await runtime.ready();
      pty = await broker.spawn({ command: '/bin/sh', args: ['-c', 'read line'], cwd: root,
        env: { PATH: process.env.PATH }, nodePtyEntry: createRequire(import.meta.url).resolve('node-pty'),
        agentHost: await runtime.handoff() });
      await runtime.stop();
      helper = spawn(runtime.env.ORBIT_AGENT_HOST_NODE, [runtime.env.ORBIT_AGENT_HOST_HELPER, 'hook', 'postgres'],
        { env: { ...process.env, ...runtime.env }, cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
      const lines = createInterface({ input: helper.stdout })[Symbol.asyncIterator]();
      const descriptor = JSON.parse((await lines.next()).value);
      assert.equal(descriptor.state, 'ready');
      assert.equal(descriptor.providerSha256, runtime.nativeDescriptor.providerSha256);
      await assert.rejects(exec(runtime.env.ORBIT_AGENT_HOST_NODE,
        [runtime.env.ORBIT_AGENT_HOST_HELPER, 'hook', 'postgres'],
        { cwd: root, env: { ...process.env, ...runtime.env } }), /already in use/,
      'A second live provider must remain refused while the first owns this run');
      const helperExit = once(helper, 'close');
      const ptyExit = new Promise(resolveExit => pty.onExit(resolveExit));
      pty.write('done\n');
      await ptyExit;
      await helperExit;
      assert.equal(existsSync(runtime.scopeDir), false, 'The original owner stops PostgreSQL and removes its private cluster before reporting PTY exit');
    } finally {
      helper?.stdin.end();
      pty?.write('done\n');
      await broker.shutdownAndWait(5000, { forceIdleBroker: true });
      await runtime.stop(); runtime.close('test');
      rmSync(root, { recursive: true, force: true });
    }
  });
