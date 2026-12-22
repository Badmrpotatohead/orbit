import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';
import express from 'express';
import { mountRunDiaryRoutes, runDiaryWatcherStats } from '../src/routes/run-diary.js';

const fixtureRoot = resolve('tests/.tmp-run-diary-stream');

function createFixture() {
  rmSync(fixtureRoot, { recursive: true, force: true });
  const diaryDir = join(fixtureRoot, 'diaries');
  mkdirSync(diaryDir, { recursive: true });
  writeFileSync(join(diaryDir, 'run-001.html'), '<!doctype html><html><body><h2>Start</h2></body></html>');
  return diaryDir;
}

async function withApp(projects, { getRunStatus } = {}, callback) {
  const app = express();
  mountRunDiaryRoutes({ app, getProjects: () => projects, getRunStatus: getRunStatus || (() => ({})) });
  const server = createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    await callback(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((r, reject) => server.close(err => err ? reject(err) : r()));
  }
}

// Minimal SSE client: connects, parses `data:` frames into objects, and lets a
// caller wait for the next event matching a predicate.
function openSse(url) {
  const state = { events: [], waiters: [], req: null, res: null, closed: false };
  let buffer = '';
  const req = httpGet(url, res => {
    state.res = res;
    res.setEncoding('utf8');
    res.on('data', chunk => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          try {
            const evt = JSON.parse(line.slice(5).trim());
            state.events.push(evt);
            for (const w of state.waiters.splice(0)) {
              if (w.predicate(evt)) w.resolve(evt);
              else state.waiters.push(w);
            }
          } catch { /* keepalive comment or partial */ }
        }
      }
    });
  });
  state.req = req;
  return {
    waitFor(predicate, timeoutMs = 3000) {
      const existing = state.events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('SSE waitFor timed out')), timeoutMs);
        state.waiters.push({ predicate, resolve: (e) => { clearTimeout(timer); resolve(e); } });
      });
    },
    get events() { return state.events; },
    close() { if (!state.closed) { state.closed = true; try { req.destroy(); } catch { /* already gone */ } try { state.res?.destroy(); } catch { /* already gone */ } } },
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

test('streams a change event with an advancing revision when the diary file is appended', async () => {
  const diaryDir = createFixture();
  const projects = { demo: { path: fixtureRoot, diaryPath: 'diaries' } };
  await withApp(projects, { getRunStatus: () => ({ status: 'running', live: true }) }, async base => {
    const file = encodeURIComponent('diaries/run-001.html');
    const sse = openSse(`${base}/projects/demo/diary/stream?file=${file}`);
    try {
      const connected = await sse.waitFor(e => e.type === 'connected');
      assert.equal(connected.running, true);
      assert.ok(connected.revision > 0);

      await sleep(50);
      appendFileSync(join(diaryDir, 'run-001.html'), '<h2>More</h2>', 'utf8');

      const change = await sse.waitFor(e => e.type === 'change');
      assert.ok(change.revision >= connected.revision, 'revision should advance');
    } finally {
      sse.close();
    }
    await sleep(50);
  });
});

test('two tabs on the same run share ONE OS watcher and closing all destroys it', async () => {
  createFixture();
  const projects = { demo: { path: fixtureRoot, diaryPath: 'diaries' } };
  await withApp(projects, {}, async base => {
    const file = encodeURIComponent('diaries/run-001.html');
    const a = openSse(`${base}/projects/demo/diary/stream?file=${file}`);
    const b = openSse(`${base}/projects/demo/diary/stream?file=${file}`);
    try {
      await a.waitFor(e => e.type === 'connected');
      await b.waitFor(e => e.type === 'connected');
      await sleep(50);
      const stats = runDiaryWatcherStats();
      assert.equal(stats.watchers, 1, 'both subscribers share a single directory watcher');
      assert.equal(stats.subscribers, 2);
    } finally {
      a.close();
      b.close();
    }
    // Give the server time to observe both socket closes and tear the watcher down.
    for (let i = 0; i < 40 && runDiaryWatcherStats().watchers > 0; i++) await sleep(25);
    assert.equal(runDiaryWatcherStats().watchers, 0, 'watcher destroyed after last subscriber leaves');
  });
});

test('does not emit a change when the file is untouched after connect', async () => {
  createFixture();
  const projects = { demo: { path: fixtureRoot, diaryPath: 'diaries' } };
  await withApp(projects, {}, async base => {
    const file = encodeURIComponent('diaries/run-001.html');
    const sse = openSse(`${base}/projects/demo/diary/stream?file=${file}`);
    try {
      await sse.waitFor(e => e.type === 'connected');
      await sleep(600);
      assert.equal(sse.events.some(e => e.type === 'change'), false, 'no spurious change without a write');
    } finally {
      sse.close();
    }
  });
});

test('resolves ?run=<id> against the enumerated diary set', async () => {
  createFixture();
  const projects = { demo: { path: fixtureRoot, diaryPath: 'diaries' } };
  await withApp(projects, {}, async base => {
    const sse = openSse(`${base}/projects/demo/diary/stream?run=run-001`);
    try {
      const connected = await sse.waitFor(e => e.type === 'connected');
      assert.equal(connected.run, 'run-001');
      assert.ok(connected.revision > 0);
    } finally {
      sse.close();
    }
  });
});

test('rejects an uncontained run name via the shared resolver', async () => {
  createFixture();
  const projects = { demo: { path: fixtureRoot, diaryPath: 'diaries' } };
  await withApp(projects, {}, async base => {
    const res = await fetch(`${base}/projects/demo/diary/stream?file=${encodeURIComponent('../../../../etc/hosts')}`);
    assert.equal(res.status, 404);
    res.body?.cancel?.();
  });
});

test.after(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});
