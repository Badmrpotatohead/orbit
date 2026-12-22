import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { openPwaBrowser, serveMobileDist, mobileDist, repoRoot } from './helpers/pwa-production-bundle.mjs';

test('#8490 production PWA switches machines without carrying a token or old project selection', { timeout: 60000 }, async () => {
  const scratch = join(repoRoot, '.orbit/tmp');
  mkdirSync(scratch, { recursive: true });
  const profile = mkdtempSync(join(scratch, 'node-picker-browser-'));
  const responses = [];
  let failDiscovery = false;
  let second;
  const fixture = (label, url, request, response) => {
    if (url.pathname === '/api/mobile/account/switch') {
      assert.equal(label, 'Main PC');
      assert.equal(request.headers.authorization, 'Bearer pc-phone-token');
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ source: 'Main PC', origin: new URL(second.url).origin, ticket: 'one-use', nonce: 'server-nonce' }));
      return true;
    }
    if (url.pathname === '/api/mobile/account/redeem') {
      assert.equal(label, 'Mac mini');
      assert.equal(request.headers.authorization, undefined);
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ handle: 'mob_' + 'x'.repeat(43) }));
      return true;
    }
    if (url.pathname === '/api/auth/validate-token') {
      responses.push([label, request.headers.authorization]);
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ ok: true }));
      return true;
    }
    if (url.pathname === '/api/mobile/nodes') {
      response.setHeader('Content-Type', 'application/json');
      if (failDiscovery) { response.writeHead(503); response.end('{}'); return true; }
      response.end(JSON.stringify({ relayConnected: true, nodes: [
        { nodeId: label, nodeLabel: label, platform: 'win32', online: true, isLocal: true, mobileUrl: null },
        { nodeId: 'mac', nodeLabel: 'Mac mini', platform: 'darwin', online: true, isLocal: false, mobileUrl: second.url },
        { nodeId: 'backup', nodeLabel: 'Backup PC', platform: 'win32', online: false, isLocal: false, mobileUrl: 'https://backup.orbit.sivants.com/mobile/' },
      ] }));
      return true;
    }
    if (url.pathname === '/mobile/' || url.pathname === '/mobile/index.html') {
      const html = readFileSync(join(mobileDist, 'index.html'), 'utf8');
      response.setHeader('Content-Type', 'text/html');
      response.end(html.replace('<head>', '<head><script>localStorage.setItem("orbit-active-tab","projects");localStorage.removeItem("orbit-pinned-default-tab");</script>'));
      return true;
    }
    if (url.pathname.startsWith('/mobile/')) return false;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(url.pathname === '/projects' ? { projects: [] } : {}));
    return true;
  };
  second = await serveMobileDist(mobileDist, { extra: (url, req, res) => fixture('Mac mini', url, req, res) });
  // Cookies are host-scoped (ports do not isolate them); use distinct hosts
  // just as the real machines use distinct tunnel subdomains.
  second.url = second.url.replace('127.0.0.1', 'localhost');
  const first = await serveMobileDist(mobileDist, { extra: (url, req, res) => fixture('Main PC', url, req, res) });
  let browser;
  try {
    browser = await openPwaBrowser({ userDataDir: profile, viewport: { width: 320, height: 740 } });
    async function until(expression) {
      for (let n = 0; n < 100; n++) {
        if (await browser.evaluate(expression)) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.fail(`Browser condition failed: ${expression}`);
    }
    await browser.navigate(first.url + '?token=pc-phone-token#old-project');
    await until('document.querySelector("[aria-label=\\"Switch machine, current: Main PC\\"]") !== null');
    await browser.evaluate('document.querySelector("[aria-controls=\\"orbit-machine-picker\\"]").click()');
    await until('document.querySelector("#orbit-machine-picker button[data-machine]") !== null');
    assert.equal(await browser.evaluate('innerWidth'), 320, 'phone layout viewport stays at 320px');
    assert.equal(await browser.evaluate('document.querySelector("#orbit-machine-picker").getBoundingClientRect().width >= 240'), true, 'global narrow-screen width limits do not squeeze the picker to the trigger width');
    assert.equal(await browser.evaluate('(() => { const box = document.querySelector("#orbit-machine-picker").getBoundingClientRect(); return box.left >= 0 && box.right <= innerWidth; })()'), true, 'machine picker stays inside a narrow phone screen');
    assert.match(await browser.evaluate('document.querySelector("#orbit-machine-picker").innerText'), /Mac mini.*Mac · Online.*Backup PC.*Offline/s);
    assert.equal(await browser.evaluate('document.querySelector("#orbit-machine-picker").querySelectorAll("button[data-machine]").length'), 1);
    failDiscovery = true;
    await browser.evaluate('Array.from(document.querySelectorAll("#orbit-machine-picker button")).find(b=>b.innerText==="Refresh").click()');
    await until('document.querySelector("#orbit-machine-picker [role=\\"alert\\"]") !== null');
    assert.equal(await browser.evaluate('document.querySelector("#orbit-machine-picker button[data-machine]")'), null);
    failDiscovery = false;
    await browser.evaluate('Array.from(document.querySelectorAll("#orbit-machine-picker button")).find(b=>b.innerText==="Refresh").click()');
    await until('document.querySelector("#orbit-machine-picker button[data-machine]") !== null');
    await browser.evaluate('document.querySelector("#orbit-machine-picker button[data-machine]").click()');
    await until('document.querySelector("iframe")?.style.visibility === "visible"');
    assert.equal(new URL(await browser.evaluate('location.href')).origin, new URL(first.url).origin);
    assert.equal(new URL(await browser.evaluate('document.querySelector("iframe").src')).origin, new URL(second.url).origin);
    assert.ok(responses.some(([label, bearer]) => label === 'Mac mini' && bearer === 'Bearer mob_' + 'x'.repeat(43)));
    assert.ok(!responses.some(([label, bearer]) => label === 'Mac mini' && bearer === 'Bearer pc-phone-token'));
    await browser.evaluate('document.querySelector("[aria-controls=orbit-machine-picker]").click()');
    await until('document.querySelector("button[data-machine]") !== null');
    await browser.evaluate('document.querySelector("button[data-machine]").click()');
    await until('!document.querySelector("iframe") && document.querySelector("[aria-controls=orbit-machine-picker]")');
    assert.equal(await browser.evaluate('localStorage.getItem("orbit-token")'), 'pc-phone-token');
    assert.deepEqual(browser.exceptions, []);
  } finally {
    browser?.close();
    await first.close();
    await second.close();
  }
});
