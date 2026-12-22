import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const receiverPath = new URL('../wake-receiver/index.js', import.meta.url);

async function listen(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

function origin(server) {
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

async function writeVault(home, secret) {
  const orbit = join(home, '.orbit');
  await mkdir(orbit, { recursive: true });
  const password = 'test-vault-password';
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify({ mobileSecret: secret })), cipher.final()]);
  await writeFile(join(orbit, 'vault-key'), password);
  await writeFile(join(orbit, 'vault.json'), JSON.stringify({ salt: salt.toString('hex'), iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex'), data: data.toString('hex') }));
}

async function startReceiver({ home, healthOrigin, controlOrigin }) {
  const portProbe = await listen(() => {});
  const port = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));
  const receiverCopy = join(home, 'wake-receiver.cjs');
  await copyFile(fileURLToPath(receiverPath), receiverCopy);
  const child = spawn(process.execPath, [receiverCopy], {
    // The receiver resolves its vault from os.homedir(), which reads USERPROFILE
    // on Windows and HOME on POSIX. Setting only USERPROFILE left the child
    // reading the REAL ~/.orbit on macOS/Linux, where no flat `mobileSecret` key
    // exists, so every request returned 500 no_mobile_secret. Both must point at
    // the fixture for this to be a hermetic test on either platform.
    env: { ...process.env, HOME: home, USERPROFILE: home, ORBIT_WAKE_RECEIVER_PORT: String(port), ORBIT_MAIN_SERVER_ORIGIN: healthOrigin, ORBIT_ELECTRON_CONTROL_ORIGIN: controlOrigin },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Wake Receiver did not start: ${stderr}`)), 5_000);
    child.stderr.on('data', (data) => { stderr += String(data); });
    child.stdout.on('data', (data) => {
      if (String(data).includes('Listening')) { clearTimeout(timer); resolve(); }
    });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Wake Receiver exited (${code}): ${stderr}`)); });
    child.once('error', reject);
  });
  return { child, origin: `http://127.0.0.1:${port}` };
}

async function requestRestart(receiverOrigin, secret) {
  const res = await fetch(`${receiverOrigin}/wake/restart`, { method: 'POST', headers: { Authorization: `Bearer ${secret}` } });
  return { status: res.status, body: await res.json() };
}

for (const scenario of [
  { name: 'uses the graceful Electron control path when the main server is healthy', health: 'healthy', expected: 'graceful' },
  { name: 'uses the forceful Electron control path when the main server is hung', health: 'hung', expected: 'force' },
]) {
  test(`Wake Receiver restart ${scenario.name}`, async (t) => {
    const secret = 'restart-test-secret';
    const home = await mkdtemp(join(tmpdir(), 'orbit-wake-restart-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    await writeVault(home, secret);

    const health = await listen((_req, res) => {
      if (scenario.health === 'healthy') res.end('ok');
      // Deliberately leave the request open to simulate a hung main server.
    });
    const controls = [];
    const control = await listen((req, res) => {
      controls.push(req.url);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ status: 'restarted', path: scenario.expected === 'force' ? 'forceful' : 'graceful' }));
    });
    t.after(() => new Promise((resolve) => health.close(resolve)));
    t.after(() => new Promise((resolve) => control.close(resolve)));

    const receiver = await startReceiver({ home, healthOrigin: origin(health), controlOrigin: origin(control) });
    t.after(() => receiver.child.kill());
    const result = await requestRestart(receiver.origin, secret);

    assert.equal(result.status, 200);
    assert.equal(result.body.path, scenario.expected === 'force' ? 'forceful' : 'graceful');
    assert.deepEqual(controls, [`/restart?mode=${scenario.expected}`]);
  });
}

test('Wake Receiver rejects request bodies before contacting desktop services', async (t) => {
  const secret = 'body-limit-test-secret';
  const home = await mkdtemp(join(tmpdir(), 'orbit-wake-body-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeVault(home, secret);
  let downstreamRequests = 0;
  const downstream = await listen((_req, res) => { downstreamRequests++; res.end('ok'); });
  t.after(() => new Promise((resolve) => downstream.close(resolve)));
  const receiver = await startReceiver({ home, healthOrigin: origin(downstream), controlOrigin: origin(downstream) });
  t.after(() => receiver.child.kill());

  const response = await fetch(`${receiver.origin}/wake`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/octet-stream' },
    body: Buffer.alloc(1024),
  });
  assert.equal(response.status, 413);
  assert.equal((await response.json()).error, 'Request body is not allowed');
  assert.equal(downstreamRequests, 0);
});
