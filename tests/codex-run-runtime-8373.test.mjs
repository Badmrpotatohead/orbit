import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { prepareCodexRunRuntime, codexRunEnvironment } from '../src/codex-run-runtime.js';
import { cleanupAgentBrowserScope } from '../src/agent-browser-runtime.js';

async function payload(root, version, extraField = false, entry = 'bin/codex') {
  await mkdir(join(root, 'bin'), { recursive: true });
  await mkdir(join(root, 'codex-resources'), { recursive: true });
  await writeFile(join(root, 'codex-package.json'), JSON.stringify({ layoutVersion: 1, version, entrypoint: entry }));
  await writeFile(join(root, 'codex-resources', 'resource.txt'), version);
  const helper = join(root, 'bin', 'codex-code-mode-host');
  await writeFile(helper, `console.log(JSON.stringify({cell_id:'probe'${extraField ? ',result_buffered_for_ns:0' : ''}}));`);
  const executable = join(root, entry);
  await writeFile(executable, `#!/usr/bin/env node
const path=require('node:path');
const {execFileSync}=require('node:child_process');
if(process.argv.includes('--version')) { console.log('codex-cli ${version}'); process.exit(0); }
console.log('ready');
process.stdin.once('data',()=>{
 const root=process.env.CODEX_MANAGED_PACKAGE_ROOT||path.resolve(__dirname,'..');
 const result=JSON.parse(execFileSync(process.execPath,[path.join(root,'bin','codex-code-mode-host')],{encoding:'utf8'}));
 if(Object.hasOwn(result,'result_buffered_for_ns')) { console.error('unknown field result_buffered_for_ns');process.exit(2); }
 console.log(JSON.stringify(result)); process.exit(0);
});
`);
  await chmod(executable, 0o755);
  return executable;
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'orbit-8373-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, source: join(root, 'installed'), scope: join(root, 'q-browser') };
}

async function running(executable, env) {
  const child = spawn(process.execPath, [executable], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  assert.equal((await reader.next()).value, 'ready');
  return async () => {
    const exited = once(child, 'close');
    child.stdin.end('run tool\n');
    const response = await reader.next();
    const [code] = await exited;
    return { code, output: response.value, stderr };
  };
}

test('#8373 a live run keeps its CLI, code-mode helper and resources when the global package is replaced', async t => {
  const { root, source, scope } = await fixture(t);
  const executable = await payload(source, '0.163.0');
  const snapshot = await prepareCodexRunRuntime({ executablePath: executable, scopeDir: scope });
  const vulnerable = await running(executable, { ...process.env, CODEX_MANAGED_PACKAGE_ROOT: source });
  const protectedRun = await running(snapshot.command, codexRunEnvironment({ ...process.env,
    CODEX_MANAGED_PACKAGE_ROOT: source, CODEX_MANAGED_BY_NPM: '1' }));
  await rename(source, join(root, 'retired'));
  await payload(source, '0.164.0', true);
  const broken = await vulnerable();
  assert.equal(broken.code, 2);
  assert.match(broken.stderr, /unknown field result_buffered_for_ns/);
  assert.deepEqual(await protectedRun(), { code: 0, output: '{"cell_id":"probe"}', stderr: '' });
  assert.equal(await readFile(join(snapshot.directory, 'codex-resources', 'resource.txt'), 'utf8'), '0.163.0');
  // The existing scope owner is the entire cleanup boundary, including after
  // server adoption: no global runtime cache or separate cleanup is required.
  assert.equal(cleanupAgentBrowserScope(scope).cleaned, true);
  await assert.rejects(readFile(snapshot.command), { code: 'ENOENT' });
});

test('#8373 npm shims resolve to an isolated official native payload, including Windows launchers', async t => {
  const { root, scope } = await fixture(t);
  for (const [platform, arch, target, entry] of [
    ['darwin', 'arm64', 'aarch64-apple-darwin', 'bin/codex'],
    ['win32', 'x64', 'x86_64-pc-windows-msvc', 'bin/codex.exe'],
  ]) {
    const prefix = join(root, platform);
    const pkg = join(prefix, 'node_modules', '@openai', 'codex');
    const native = join(pkg, 'node_modules', '@openai', `codex-${platform}-${arch}`);
    await mkdir(join(pkg, 'bin'), { recursive: true });
    await mkdir(native, { recursive: true });
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.164.0' }));
    await writeFile(join(native, 'package.json'), JSON.stringify({ name: `@openai/codex-${platform}-${arch}` }));
    await payload(join(native, 'vendor', target), '0.164.0', false, entry);
    const shim = platform === 'win32' ? join(prefix, 'codex.cmd') : join(pkg, 'bin', 'codex.js');
    await writeFile(shim, 'official launcher fixture');
    const run = await prepareCodexRunRuntime({ executablePath: shim, scopeDir: scope, platform, arch });
    assert.equal(run.version, '0.164.0');
    assert.equal(await readFile(join(dirname(run.command), 'codex-code-mode-host'), 'utf8'), "console.log(JSON.stringify({cell_id:'probe'}));");
    assert.ok(run.command.startsWith(scope));
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.165.0' }));
    await assert.rejects(prepareCodexRunRuntime({ executablePath: shim, scopeDir: scope, platform, arch }), /disagrees/);
  }
});

test('#8373 a package update during preparation refuses launch and removes the incomplete snapshot', async t => {
  const { source, scope } = await fixture(t);
  const executable = await payload(source, '0.163.0');
  await assert.rejects(prepareCodexRunRuntime({ executablePath: executable, scopeDir: scope,
    copy: async (...args) => {
      await cp(...args);
      await writeFile(join(source, 'bin', 'codex-code-mode-host'), 'new generation');
    },
  }), /installation changed/);
  assert.deepEqual(await readdir(scope), []);
});

test('#8373 production probes the installed Codex version and launches only the isolated runtime', async t => {
  const { source, scope } = await fixture(t);
  const executable = await payload(source, '0.163.0');
  const launch = await readFile(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const start = launch.indexOf('      const _codexSourceBin =');
  const end = launch.indexOf('      if (_codexLastMessagePath)', start);
  assert.ok(start > 0 && end > start);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const prepare = new AsyncFunction('resolvedCodexBin', 'resolveCodexBinaryAsync', '_runLaunchStage',
    'prepareCodexRunRuntime', '_agentBrowserRuntime', '_readCodexCliVersionAsync', 'log', 'slug', 'row',
    launch.slice(start, end) + '\nreturn {codexBin, version:_codexCliVersion};');
  const result = await prepare(executable, () => { throw new Error('unexpected fallback'); },
    (_stage, work) => work(), prepareCodexRunRuntime, { scopeDir: scope },
    async command => { assert.equal(command, executable, 'version probe must use the installed executable'); return 'codex-cli 0.163.0'; },
    () => {}, 'fixture', { id: 1 });
  assert.ok(result.codexBin.startsWith(scope));
  assert.equal(result.version, 'codex-cli 0.163.0');
  let legacyProbe = null;
  const legacy = await prepare(executable, () => {}, (_stage, work) => work(),
    async () => ({ command: executable, version: null }), { scopeDir: scope },
    async command => { legacyProbe = command; return 'codex-cli 0.120.0'; },
    () => {}, 'fixture', { id: 2 });
  assert.equal(legacyProbe, executable);
  assert.equal(legacy.version, 'codex-cli 0.120.0');
  await assert.rejects(prepare(executable, () => {}, (_stage, work) => work(),
    prepareCodexRunRuntime, { scopeDir: scope }, async () => null,
    () => {}, 'fixture', { id: 3 }), /probe did not return a version/);
  await assert.rejects(prepare(executable, () => {}, (_stage, work) => work(),
    prepareCodexRunRuntime, { scopeDir: scope }, async () => 'codex-cli 0.999.0',
    () => {}, 'fixture', { id: 4 }), /does not match its package descriptor/);
  assert.match(launch, /const _codexInheritedEnv = codexRunEnvironment\(/);
  assert.ok(launch.indexOf('const codexBin = _codexRuntime.command') < launch.indexOf('const _codexJsPath = resolveCodexJsEntry(codexBin)'));
});

test('#8373 an incomplete npm upgrade or external payload symlink cannot produce a runnable mixed runtime', async t => {
  const { root, source, scope } = await fixture(t);
  const executable = await payload(source, '0.164.0');
  await writeFile(join(root, 'external'), 'not part of the package');
  await symlink(join(root, 'external'), join(source, 'codex-resources', 'escape'));
  await assert.rejects(prepareCodexRunRuntime({ executablePath: executable, scopeDir: scope }), /symlink escapes/);
  await rm(join(source, 'codex-resources', 'escape'));
  await writeFile(join(source, 'codex-package.json'), JSON.stringify({ layoutVersion: 1, version: '0.164.0', entrypoint: '../outside' }));
  await assert.rejects(prepareCodexRunRuntime({ executablePath: executable, scopeDir: scope }), /descriptor/);
});

test('#8373 a legacy single executable remains supported without copying its entire install directory', async t => {
  const { source, scope } = await fixture(t);
  await mkdir(source, { recursive: true });
  const executable = join(source, 'codex');
  await writeFile(executable, 'standalone CLI');
  await writeFile(join(source, 'unrelated-secret'), 'do not copy');
  const run = await prepareCodexRunRuntime({ executablePath: executable, scopeDir: scope });
  assert.equal(await readFile(run.command, 'utf8'), 'standalone CLI');
  await assert.rejects(readFile(join(run.directory, 'unrelated-secret')), { code: 'ENOENT' });
});

test('a direct signed macOS bundle entry retains its descriptor, signature and package resources', async t => {
  const { source, scope } = await fixture(t);
  await payload(source, '0.166.0');
  const bundle = join(source, 'CodexCLI.app', 'Contents');
  await mkdir(join(bundle, 'MacOS'), { recursive: true });
  await mkdir(join(bundle, '_CodeSignature'));
  const executable = join(bundle, 'MacOS', 'codex');
  await writeFile(executable, 'signed executable');
  await writeFile(join(bundle, '_CodeSignature', 'CodeResources'), 'signature');
  const run = await prepareCodexRunRuntime({ executablePath: executable, scopeDir: scope, platform: 'darwin' });
  assert.equal(run.command, join(run.directory, 'bin', 'codex'));
  assert.equal(run.version, '0.166.0');
  assert.equal(await readFile(join(run.directory, 'CodexCLI.app', 'Contents', '_CodeSignature', 'CodeResources'), 'utf8'), 'signature');
  assert.equal(await readFile(join(run.directory, 'codex-resources', 'resource.txt'), 'utf8'), '0.166.0');
  await rm(join(source, 'codex-package.json'));
  await assert.rejects(prepareCodexRunRuntime({ executablePath: executable, scopeDir: scope, platform: 'darwin' }), /no complete package descriptor/);
});
