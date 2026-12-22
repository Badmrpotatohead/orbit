const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { createInterface } = require('node:readline');

async function deniedListen(address) {
  const server = net.createServer();
  try {
    const error = await new Promise(resolve => {
      server.once('error', resolve);
      server.listen(address, () => resolve(null));
    });
    assert.equal(error?.code, 'EPERM');
  } finally { if (server.listening) await new Promise(resolve => server.close(resolve)); }
}

async function main() {
  await deniedListen(join(dirname(process.env.ORBIT_NATIVE_HTTP_SOCKET), 'foreign.sock'));
  await deniedListen({ host: '127.0.0.1', port: 0 });
  const app = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.setHeader('access-control-allow-origin', '*');
    res.end('<title>Scoped HTTP</title><button onclick="this.textContent=\'Clicked\'">Click</button>');
  });
  await new Promise((resolve, reject) => {
    app.once('error', reject); app.listen(process.env.ORBIT_NATIVE_HTTP_SOCKET, resolve);
  });
  let browser, second;
  let provider, providerExit, providerLines;
  try {
    provider = spawn(process.env.ORBIT_AGENT_HOST_NODE, [process.env.ORBIT_AGENT_HOST_HELPER, 'hook', 'postgres'], { stdio: ['pipe', 'pipe', 'pipe'] });
    provider.stderr.resume(); providerExit = once(provider, 'close');
    providerLines = createInterface({ input: provider.stdout })[Symbol.asyncIterator]();
    const descriptor = JSON.parse((await providerLines.next()).value);
    assert.equal(descriptor.state, 'ready'); assert.ok(descriptor.firebaseAuth?.clientSocket);
    const body = await new Promise((resolve, reject) => {
      http.get({ socketPath: process.env.ORBIT_NATIVE_HTTP_SOCKET, path: '/' }, res => {
        let data = ''; res.on('data', part => data += part); res.on('end', () => resolve(data));
      }).on('error', reject);
    });
    assert.match(body, /Scoped HTTP/);
    // Match Playwright's Chromium launch posture. The host's outer Seatbelt
    // profile remains the enforced filesystem/network boundary in this test.
    browser = spawn(process.env.ORBIT_TEST_BROWSER_EXECUTABLE, ['--remote-debugging-pipe', '--no-sandbox'], {
      stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
    });
    let errors = ''; browser.stderr.on('data', data => errors += data);
    let sequence = 0, buffer = ''; const waiting = new Map(), events = new Map();
    browser.on('error', error => { for (const p of waiting.values()) p.reject(error); waiting.clear(); });
    browser.on('close', () => {
      for (const p of waiting.values()) p.reject(new Error('Browser closed: ' + errors)); waiting.clear();
    });
    browser.stdio[4].on('data', data => {
      buffer += data.toString(); let end;
      while ((end = buffer.indexOf('\0')) >= 0) {
        const value = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
        const eventKey = value.sessionId + ':' + value.method;
        if (events.has(eventKey)) { const done = events.get(eventKey); events.delete(eventKey); done(value.params); }
        const p = waiting.get(value.id);
        if (p) { waiting.delete(value.id); value.error ? p.reject(new Error(JSON.stringify(value.error))) : p.resolve(value.result); }
      }
    });
    const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++sequence; waiting.set(id, { resolve, reject });
      browser.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
    await call('Browser.getVersion');
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    await call('Page.enable', {}, sessionId);
    const evaluate = async expression => {
      const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    for (const [name, width, height, mobile] of [['desktop', 1280, 800, false], ['mobile', 390, 844, true]]) {
      await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }, sessionId);
      // Fetch checks the browser's real network lane without a load-event race.
      assert.match(await evaluate(`fetch(${JSON.stringify(process.env.ORBIT_NATIVE_HTTP_URL)}).then(r=>r.text())`), /Scoped HTTP/);
      const loaded = new Promise(resolve => events.set(sessionId + ':Page.loadEventFired', resolve));
      const navigation = await call('Page.navigate', { url: process.env.ORBIT_NATIVE_HTTP_URL }, sessionId);
      assert.equal(navigation.errorText, undefined);
      await loaded;
      assert.equal(await evaluate('document.title'), 'Scoped HTTP');
      assert.equal(await evaluate('document.querySelector("button").click();document.querySelector("button").textContent'), 'Clicked');
      const { data } = await call('Page.captureScreenshot', { format: 'png' }, sessionId);
      writeFileSync(`capture-${name}.png`, Buffer.from(data, 'base64'));
    }
    for (const url of [process.env.ORBIT_TEST_FOREIGN_HTTP_URL, 'https://example.com/']) {
      assert.equal(await evaluate(`fetch(${JSON.stringify(url)}).then(()=>false,()=>true)`), true);
    }
    const foreign = await call('Page.navigate', { url: 'file://' + process.env.ORBIT_TEST_PRIVATE_FILE }, sessionId);
    assert.ok(foreign.errorText, 'Browser must not read a file outside its fresh profile');
    const exited = once(browser, 'close');
    // Browser.close may close its pipe before replying; observe actual exit.
    browser.stdio[3].write(JSON.stringify({ id: ++sequence, method: 'Browser.close' }) + '\0');
    await exited; browser = null;
    // The live exclusive PostgreSQL hook must not consume one of the existing
    // two browser attempts. A second managed launch uses the other profile.
    second = spawn(process.env.ORBIT_TEST_BROWSER_EXECUTABLE, ['--remote-debugging-pipe', '--no-sandbox'], { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] });
    second.stdout.resume(); let secondError = '', secondBuffer = '';
    second.stderr.on('data', data => secondError += data);
    const secondExit = once(second, 'close');
    second.stdio[4].on('data', data => {
      secondBuffer += data; let end;
      while ((end = secondBuffer.indexOf('\0')) >= 0) {
        const reply = JSON.parse(secondBuffer.slice(0, end)); secondBuffer = secondBuffer.slice(end + 1);
        if (reply.id === 1) second.stdio[3].write(JSON.stringify({ id: 2, method: 'Browser.close' }) + '\0');
      }
    });
    second.stdio[3].write(JSON.stringify({ id: 1, method: 'Browser.getVersion' }) + '\0');
    assert.equal((await secondExit)[0], 0, secondError); second = null;
    provider.stdin.write('{"action":"stop"}\n');
    assert.equal(JSON.parse((await providerLines.next()).value).cleaned, true);
    assert.equal((await providerExit)[0], 0); provider = null;
    console.log('NATIVE_HTTP_BROWSER_EXACT_SCOPE_OK:HTTP+desktop+mobile+foreign-Unix+TCP+browser-network+private-file+two-browser-attempts-with-live-native+native-cleanup');
  } finally {
    for (const child of [browser, second]) if (child && child.exitCode == null && child.signalCode == null) {
      const exited = once(child, 'close'); child.kill(); await exited;
    }
    if (provider && provider.exitCode == null && provider.signalCode == null) {
      provider.stdin.write('{"action":"stop"}\n'); await providerExit;
    }
    await new Promise(resolve => app.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
