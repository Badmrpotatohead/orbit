import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';
import express from 'express';
import { mountRunDiaryRoutes } from '../src/routes/run-diary.js';
import { createDiaryShareStore } from '../src/diary-share-store.js';

const fixtureRoot = resolve('tests/.tmp-run-diary-share');
const storePath = join(fixtureRoot, 'diary-shares.json');

function createFixture() {
  rmSync(fixtureRoot, { recursive: true, force: true });
  const diaries = join(fixtureRoot, 'diaries');
  mkdirSync(diaries, { recursive: true });
  writeFileSync(join(diaries, 'run-a.html'), '<!doctype html><html><body><h2>2026-07-11T01:00:00Z — Run A</h2><p>Alpha entry.</p></body></html>');
  writeFileSync(join(diaries, 'run-b.html'), '<!doctype html><html><body><h2>2026-07-11T02:00:00Z — Run B</h2><p>Bravo entry.</p></body></html>');
  writeFileSync(join(diaries, 'run-a-asset.txt'), 'run-a asset');
}

// Mirror the production _requireDiaryReadAccess contract: full dashboard auth via
// a test header, otherwise resolve read-only share sessions from cookies.
function shareAwareAuth(store) {
  return (req, res, next) => {
    if (req.headers['x-test-auth'] === 'full') { req.diaryFullAuth = true; return next(); }
    const raw = req.headers.cookie || '';
    const sessions = [];
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx < 0) continue;
      const name = part.slice(0, idx).trim();
      let value = part.slice(idx + 1).trim();
      try { value = decodeURIComponent(value); } catch { /* keep raw */ }
      if (!name.startsWith('orbit-dshare-')) continue;
      const rec = store.get(value);
      if (rec && rec.slug === req.params.slug && store.isValid(rec)) sessions.push({ tokenId: rec.tokenId, runId: rec.runId });
    }
    if (sessions.length) { req.diaryShareSessions = sessions; return next(); }
    res.status(401).type('text').send('login');
  };
}

async function withApp(callback) {
  createFixture();
  const store = createDiaryShareStore({ filePath: storePath });
  const projects = { demo: { path: fixtureRoot, diaryPath: 'diaries' } };
  const app = express();
  app.use(express.json());
  mountRunDiaryRoutes({
    app,
    getProjects: () => projects,
    requireReadAccess: shareAwareAuth(store),
    shareStore: store,
    shareBaseUrl: () => 'https://demo.orbit.example',
  });
  const server = createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    await callback(`http://127.0.0.1:${port}`, store);
  } finally {
    await new Promise((r, j) => server.close(e => e ? j(e) : r()));
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

// Extract the orbit-dshare-* cookie pair from a consumption redirect, ignoring
// the Secure attribute so a plain-http test client can replay it.
function shareCookieHeader(setCookie) {
  const first = String(setCookie || '').split(/,(?=[^;]+=)/).find(c => c.trim().startsWith('orbit-dshare-'));
  return first ? first.split(';')[0].trim() : null;
}

test('issuance requires full auth; share/anon sessions cannot mint tokens', async () => {
  await withApp(async (base) => {
    const anon = await fetch(`${base}/projects/demo/diary/share`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ runId: 'run-a' }),
    });
    assert.equal(anon.status, 401); // no auth, no share session

    const authed = await fetch(`${base}/projects/demo/diary/share`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-auth': 'full' }, body: JSON.stringify({ runId: 'run-a' }),
    });
    assert.equal(authed.status, 201);
    const body = await authed.json();
    assert.match(body.url, /\/projects\/demo\/diary\/s\/dsh_[0-9a-f]+$/);
    assert.equal(body.runId, 'run-a');
    assert.equal(body.expiresAt, null);

    const badRun = await fetch(`${base}/projects/demo/diary/share`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-auth': 'full' }, body: JSON.stringify({ runId: 'nope' }),
    });
    assert.equal(badRun.status, 400);
  });
});

test('a share link opens exactly its run in a logged-out browser and stays scoped', async () => {
  await withApp(async (base) => {
    const mint = await (await fetch(`${base}/projects/demo/diary/share`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-auth': 'full' }, body: JSON.stringify({ runId: 'run-a' }),
    })).json();

    // Consume: token in path ONCE, exchanged for a session cookie + redirect.
    const consume = await fetch(`${base}/projects/demo/diary/s/${mint.tokenId}`, { redirect: "manual" });
    assert.equal(consume.status, 302);
    const location = consume.headers.get('location');
    assert.match(location, /\/projects\/demo\/diary\?file=/);
    assert.equal(consume.headers.get('referrer-policy'), 'no-referrer');
    const cookie = shareCookieHeader(consume.headers.get('set-cookie'));
    assert.ok(cookie, 'consumption sets an orbit-dshare-* cookie');
    // The raw token must NOT ride on the redirect target (no query-string leak).
    assert.doesNotMatch(location, /dsh_/);

    // Logged-out viewer follows the redirect WITH the cookie.
    const wrapper = await fetch(`${base}${location}`, { headers: { cookie } });
    assert.equal(wrapper.status, 200);
    const wrapperHtml = await wrapper.text();
    assert.match(wrapperHtml, /view this diary run until you revoke it/); // disclosure
    assert.doesNotMatch(wrapperHtml, /id="feedback-form"/); // composer form not rendered for share
    assert.doesNotMatch(wrapperHtml, /<textarea id="feedback-text"/); // no editable input
    assert.equal(wrapper.headers.get('referrer-policy'), 'no-referrer');

    // Agent doc for run-a is viewable and never embeds the raw token.
    const agent = await fetch(`${base}/projects/demo/diary/agent?file=diaries/run-a.html`, { headers: { cookie } });
    assert.equal(agent.status, 200);
    const agentHtml = await agent.text();
    assert.match(agentHtml, /Alpha entry/);
    assert.doesNotMatch(agentHtml, /dsh_/);
    // Livestream + asset URLs it injects must not carry the token.
    assert.doesNotMatch(agentHtml, /diary\/stream[^"']*dsh_/);

    // Print/export and run assets use the same share session and run scope.
    const printable = await fetch(`${base}/projects/demo/diary/export?file=diaries/run-a.html`, { headers: { cookie } });
    assert.equal(printable.status, 200);
    assert.match(await printable.text(), /Alpha entry/);
    const asset = await fetch(`${base}/projects/demo/diary-files/run-a-asset.txt?file=diaries/run-a.html`, { headers: { cookie } });
    assert.equal(asset.status, 200);
    assert.equal(await asset.text(), 'run-a asset');

    // Cross-run access is denied — the token is scoped to run-a only.
    const otherRun = await fetch(`${base}/projects/demo/diary/agent?file=diaries/run-b.html`, { headers: { cookie } });
    assert.equal(otherRun.status, 403);

    // The run index is never exposed to a share session; it is forced to its run.
    const index = await fetch(`${base}/projects/demo/diary`, { headers: { cookie }, redirect: 'manual' });
    assert.equal(index.status, 200);
    const indexHtml = await index.text();
    assert.doesNotMatch(indexHtml, /Run diaries<\/h1>/); // not the multi-run index
    assert.match(indexHtml, /view this diary run until you revoke it/);
  });
});

test('share sessions are read-only: feedback POST is rejected', async () => {
  await withApp(async (base) => {
    const mint = await (await fetch(`${base}/projects/demo/diary/share`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-auth': 'full' }, body: JSON.stringify({ runId: 'run-a' }),
    })).json();
    const consume = await fetch(`${base}/projects/demo/diary/s/${mint.tokenId}`, { redirect: "manual" });
    const cookie = shareCookieHeader(consume.headers.get('set-cookie'));

    const post = await fetch(`${base}/projects/demo/diary/feedback?file=diaries/run-a.html`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify({ text: 'hi', kind: 'observation' }),
    });
    assert.equal(post.status, 403);

    // Reading existing feedback is still allowed for the scoped run.
    const read = await fetch(`${base}/projects/demo/diary/feedback?file=diaries/run-a.html`, { headers: { cookie } });
    assert.equal(read.status, 200);
  });
});

test('revoke kills access immediately', async () => {
  await withApp(async (base) => {
    const mint = await (await fetch(`${base}/projects/demo/diary/share`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-auth': 'full' }, body: JSON.stringify({ runId: 'run-a' }),
    })).json();
    const consume = await fetch(`${base}/projects/demo/diary/s/${mint.tokenId}`, { redirect: "manual" });
    const cookie = shareCookieHeader(consume.headers.get('set-cookie'));

    // Works before revoke.
    assert.equal((await fetch(`${base}/projects/demo/diary/agent?file=diaries/run-a.html`, { headers: { cookie } })).status, 200);

    // List shows the active link, then revoke it.
    const list = await (await fetch(`${base}/projects/demo/diary/shares?runId=run-a`, { headers: { 'x-test-auth': 'full' } })).json();
    assert.equal(list.shares.length, 1);
    const revoke = await fetch(`${base}/projects/demo/diary/shares/${mint.tokenId}/revoke`, { method: 'POST', headers: { 'x-test-auth': 'full' } });
    assert.equal(revoke.status, 200);

    // Revoked → cookie no longer resolves to a session → 401.
    assert.equal((await fetch(`${base}/projects/demo/diary/agent?file=diaries/run-a.html`, { headers: { cookie } })).status, 401);
    // A fresh consumption of the revoked token is unauthorized and shows the
    // unavailable page without disclosing token state.
    const reconsume = await fetch(`${base}/projects/demo/diary/s/${mint.tokenId}`, { redirect: 'manual' });
    assert.equal(reconsume.status, 401);
    assert.match(await reconsume.text(), /no longer active/);

    // And it drops out of the active list.
    const listAfter = await (await fetch(`${base}/projects/demo/diary/shares?runId=run-a`, { headers: { 'x-test-auth': 'full' } })).json();
    assert.equal(listAfter.shares.length, 0);
  });
});

test('expired share links return 401', async () => {
  await withApp(async (base) => {
    const mint = await (await fetch(`${base}/projects/demo/diary/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-auth': 'full' },
      body: JSON.stringify({ runId: 'run-a', expiresIn: 0.001 }),
    })).json();
    await new Promise(resolve => setTimeout(resolve, 10));

    const consume = await fetch(`${base}/projects/demo/diary/s/${mint.tokenId}`, { redirect: 'manual' });
    assert.equal(consume.status, 401);
    assert.match(await consume.text(), /no longer active/);
  });
});
