// Regression: the guided-onboarding Qubic project registered its DEFAULT icon as an
// ABSOLUTE FILESYSTEM PATH, which the sidebar handed straight to <img src>. That path is
// not a route, so it 404'd on every 5s /status poll — 388 404s in one 33-minute run —
// until the (skippable) app-icon step overwrote it. Skipping that step left the loop
// running forever.
import assert from 'node:assert/strict';
import express from 'express';
import test from 'node:test';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { mountIconAssetRoutes, _APP_ICON_ASSETS_DIR } from '../src/server.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, '..');

test('onboarding registers the Qubic default icon as a served URL, not an fs path', () => {
  const src = readFileSync(join(repoRoot, 'src/routes/onboarding.js'), 'utf8');
  // Assert the INVARIANT, not the surrounding code shape. Three earlier versions of this
  // test scraped structure — `const projectRecord = {`, then `display_name: 'Qubic'`, then a
  // bounded window — and each broke on an unrelated refactor while the fix itself was fine
  // (the record has been declared three ways, the key was renamed to displayName, and there
  // are now two `displayName: 'Qubic'` sites, only one of which carries the icon). What
  // actually matters is that the default icon is the SERVED URL and never an fs path.
  assert.ok(src.includes("icon: '/assets/icons/png/Qubic.png'"),
    'the Qubic default icon must be registered as the served URL /assets/icons/png/Qubic.png');
  assert.equal(/icon:\s*join\(/.test(src), false,
    'an fs path built with join() becomes a bogus URL and 404s on every 5s /status poll');

  // The URL is only useful if the route's backing directory really holds the file.
  assert.ok(existsSync(join(_APP_ICON_ASSETS_DIR, 'Qubic.png')),
    'Qubic.png must exist in the directory /assets/icons/png/ is mounted from');
});

test('the served URL resolves but the old absolute fs path 404s', async (t) => {
  // express sendFile defaults to dotfiles:'ignore', so this route cannot serve anything
  // when the checkout itself lives under a dot-directory (e.g. a .claude/worktrees/ tree).
  // That is a property of the dev checkout path, not of the icon wiring — skip there.
  // (tests/discord-icon-route.test.mjs fails for the same reason in such a checkout.)
  if (repoRoot.split(/[\\/]/).some((seg) => seg.startsWith('.') && seg !== '.' && seg !== '..')) {
    t.skip('checkout path contains a dot-directory; express dotfiles:ignore blocks the route');
    return;
  }
  const app = express();
  mountIconAssetRoutes(app);
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const served = await fetch(new URL('/assets/icons/png/Qubic.png', base));
  assert.equal(served.status, 200, 'the URL the fix now stores must actually serve');
  assert.ok((await served.arrayBuffer()).byteLength > 0);

  // The shape the bug produced: absolute fs path used as a URL path.
  const asUrlPath = join(_APP_ICON_ASSETS_DIR, 'Qubic.png').replace(/\\/g, '/');
  const bogus = await fetch(new URL(encodeURI(asUrlPath), base));
  assert.equal(bogus.status, 404, 'confirms the old value was unservable, not merely ugly');
});

test('status icon resolver maps legacy absolute asset paths and nulls unservable ones', () => {
  const src = readFileSync(join(repoRoot, 'src/server.js'), 'utf8');
  const start = src.indexOf('let projectIconUrl = rawIcon;');
  assert.ok(start > 0, 'icon resolver not found');
  const block = src.slice(start, start + 2000);

  assert.match(block, /_APP_ICON_ASSETS_DIR/,
    'legacy absolute paths into the bundled assets dir must be remapped to /assets/icons/png/');
  assert.match(block, /projectIconUrl = null/,
    'an unservable icon path must become null so the client renders its fallback instead of polling a 404');
  assert.match(block, /\^\\\/\(assets\|icons\|files\)\\\//,
    'already-served URLs must be passed through untouched');
});

test('sidebar stops re-arming an icon URL that already failed to load', () => {
  const html = readFileSync(join(repoRoot, 'src/dashboard.html'), 'utf8');

  assert.match(html, /onerror="_sidebarIconFailed\(this\)"/,
    'the qubic icon img must report failures so the URL can be blocklisted');
  assert.match(html, /const _qubicIconFailedUrls = new Set\(\)/);
  assert.match(html, /if \(img && iconUrl && !_qubicIconFailedUrls\.has\(iconUrl\)\)/,
    'the 5s poll must not re-assign a src that already 404d');
  assert.match(html, /if \(img && nextSrc && !_qubicIconFailedUrls\.has\(nextSrc\)\)/,
    'the SSE icon-changed path must respect the blocklist too');
});
