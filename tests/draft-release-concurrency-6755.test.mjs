import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const roots = [];

test.afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function runPublisher({ fakeGh, stateDir, artifact }) {
  const publisher = resolve(import.meta.dirname, '..', 'scripts', 'publish-release.mjs');
  const args = [publisher, '--raw-artifacts', '--repo', 'owner/releases', '--tag', 'v9.8.7', '--title', 'Orbit 9.8.7', '--file', artifact];
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, args, {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ORBIT_GH_BIN: process.execPath,
        ORBIT_GH_ARGS_JSON: JSON.stringify([fakeGh]),
        FAKE_GH_STATE_DIR: stateDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('close', code => resolveRun({ code, output }));
  });
}

test('near-simultaneous desktop nodes create one draft and attach non-clobbering assets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-6755-draft-'));
  roots.push(root);
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const win = join(root, 'Orbit-Setup-9.8.7.exe');
  const mac = join(root, 'Orbit-9.8.7.dmg');
  writeFileSync(win, 'windows-artifact');
  writeFileSync(mac, 'mac-artifact');
  const fakeGh = join(root, 'fake-gh.mjs');
  writeFileSync(fakeGh, `
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
const args = process.argv.slice(2);
const root = process.env.FAKE_GH_STATE_DIR;
const releasePath = join(root, 'release.json');
const assetsDir = join(root, 'assets');
mkdirSync(assetsDir, { recursive: true });
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const fail = message => { process.stderr.write(message + '\\n'); process.exit(1); };
if (args.includes('--clobber')) fail('clobber is forbidden');
if (args[0] === '--version') { process.stdout.write('gh fake\\n'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') process.exit(0);
if (args[0] === 'release' && args[1] === 'view') {
  if (!existsSync(releasePath)) fail('release not found');
  process.stdout.write(JSON.stringify(JSON.parse(readFileSync(releasePath, 'utf8'))));
  process.exit(0);
}
if (args[0] === 'release' && args[1] === 'create') {
  writeFileSync(join(root, 'ready-' + process.ppid), 'ready');
  let peers = 0;
  for (let i = 0; i < 100; i += 1) {
    peers = readdirSync(root).filter(name => name.startsWith('ready-')).length;
    if (peers >= 2) break;
    sleep(25);
  }
  appendFileSync(join(root, 'create-attempts.log'), process.ppid + '|' + peers + '\\n');
  let fd;
  try { fd = openSync(join(root, 'release-create.lock'), 'wx'); } catch { fail('release already exists'); }
  closeSync(fd);
  writeFileSync(releasePath, JSON.stringify({ databaseId: 42, tagName: 'v9.8.7', isDraft: true, url: 'https://example.invalid/draft' }));
  process.exit(0);
}
if (args[0] === 'api') {
  if (!existsSync(releasePath)) fail('release not found');
  if (args.some(arg => arg.includes('/releases/tags/'))) fail('draft release tag API endpoint is unsupported');
  if (args[1] !== 'repos/owner/releases/releases/42') fail('asset inspection must use the draft release database id');
  const assets = readdirSync(assetsDir).filter(name => name.endsWith('.json')).map(name => JSON.parse(readFileSync(join(assetsDir, name), 'utf8')));
  process.stdout.write(JSON.stringify({ tag_name: 'v9.8.7', draft: true, assets }));
  process.exit(0);
}
if (args[0] === 'release' && args[1] === 'upload') {
  const file = args[3];
  const name = basename(file);
  const key = Buffer.from(name).toString('hex');
  const lock = join(assetsDir, key + '.lock');
  let fd;
  try { fd = openSync(lock, 'wx'); } catch { fail('asset already exists'); }
  closeSync(fd);
  const body = readFileSync(file);
  writeFileSync(join(assetsDir, key + '.json'), JSON.stringify({ name, size: statSync(file).size, digest: 'sha256:' + createHash('sha256').update(body).digest('hex') }));
  process.exit(0);
}
fail('unsupported fake gh command: ' + args.join(' '));
`);

  const [winRun, macRun] = await Promise.all([
    runPublisher({ fakeGh, stateDir, artifact: win }),
    runPublisher({ fakeGh, stateDir, artifact: mac }),
  ]);
  assert.equal(winRun.code, 0, winRun.output);
  assert.equal(macRun.code, 0, macRun.output);
  const attempts = readFileSync(join(stateDir, 'create-attempts.log'), 'utf8').trim().split(/\r?\n/);
  assert.equal(attempts.length, 2);
  assert.ok(attempts.every(line => line.endsWith('|2')), `both creators must meet at the barrier: ${attempts.join(', ')}`);
  assert.equal(readdirSync(stateDir).filter(name => name === 'release.json').length, 1);
  assert.equal(readdirSync(join(stateDir, 'assets')).filter(name => name.endsWith('.json')).length, 2);
  assert.match(`${winRun.output}\n${macRun.output}`, /created draft/);
  assert.match(`${winRun.output}\n${macRun.output}`, /joined draft/);

  const replay = await runPublisher({ fakeGh, stateDir, artifact: win });
  assert.equal(replay.code, 0, replay.output);
  assert.match(replay.output, /already attached \(verified\)/);
  assert.equal(readdirSync(join(stateDir, 'assets')).filter(name => name.endsWith('.json')).length, 2);
});

test('publish reports the created draft when asset upload fails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-6839-orphan-'));
  roots.push(root);
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const artifact = join(root, 'Orbit-Setup-9.8.7.exe');
  writeFileSync(artifact, 'windows-artifact');
  const fakeGh = join(root, 'fake-gh.mjs');
  writeFileSync(fakeGh, `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const root = process.env.FAKE_GH_STATE_DIR;
const releasePath = join(root, 'release.json');
const fail = message => { process.stderr.write(message + '\\n'); process.exit(1); };
if (args[0] === '--version') { process.stdout.write('gh fake\\n'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') process.exit(0);
if (args[0] === 'release' && args[1] === 'view') {
  if (!existsSync(releasePath)) fail('release not found');
  process.stdout.write(readFileSync(releasePath, 'utf8'));
  process.exit(0);
}
if (args[0] === 'release' && args[1] === 'create') {
  writeFileSync(releasePath, JSON.stringify({ databaseId: 99, tagName: 'v9.8.7', isDraft: true, url: 'https://example.invalid/orphan' }));
  process.exit(0);
}
if (args[0] === 'api') {
  if (args[1] !== 'repos/owner/releases/releases/99') fail('asset inspection must use the draft release database id');
  process.stdout.write(JSON.stringify({ assets: [] }));
  process.exit(0);
}
if (args[0] === 'release' && args[1] === 'upload') fail('simulated upload failure');
fail('unsupported fake gh command: ' + args.join(' '));
`);

  const result = await runPublisher({ fakeGh, stateDir, artifact });
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /Draft v9\.8\.7 was created and remains on GitHub at https:\/\/example\.invalid\/orphan/);
  assert.match(result.output, /retry will join it rather than create a duplicate/);
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'release.json'), 'utf8')), {
    databaseId: 99,
    tagName: 'v9.8.7',
    isDraft: true,
    url: 'https://example.invalid/orphan',
  });
});
