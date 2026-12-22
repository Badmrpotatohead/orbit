import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';
import express from 'express';
import { JSDOM } from 'jsdom';
import {
  formatRunDiaryFeedback,
  mountRunDiaryRoutes,
  resolveRunDiaryEntryStatus,
  resolveRunDiary,
  resolveRunDiaryAsset,
} from '../src/routes/run-diary.js';

const fixtureRoot = resolve('tests/.tmp-run-diary-route');

function createFixture() {
  rmSync(fixtureRoot, { recursive: true, force: true });
  const results = join(fixtureRoot, 'tools', 'pipeline', 'results');
  mkdirSync(join(results, 'captures'), { recursive: true });
  mkdirSync(join(results, 'diaries'), { recursive: true });
  mkdirSync(join(results, 'captures', 'stealth-tavern'), { recursive: true });
  mkdirSync(join(fixtureRoot, 'results', 'captures'), { recursive: true });
  mkdirSync(join(fixtureRoot, 'tools', 'pipeline', 'captures'), { recursive: true });
  writeFileSync(join(results, 'progress.html'), '<!doctype html><html><head><title>Run</title></head><body><h2>2026-07-10T13:00:00Z — Shell</h2><time datetime="2026-07-10T13:05:00Z">13:05</time><img src="captures/frame.png"><img src="/tools/pipeline/results/captures/frame.png"><img src="results/captures/results.png"><img src="../captures/up-tree.png"><img src="missing.png" alt="missing capture"><img src="../../outside.png"></body></html>');
  writeFileSync(join(results, 'meta.json'), JSON.stringify({ diary: 'progress' }, null, 2));
  writeFileSync(join(results, 'diaries', 'wgp-417-001.html'), '<!doctype html><html><body><h2>2026-07-11 ~01:50 ET — Phase 0</h2><p>Phase 0 entry.</p><h2>2026-07-11 ~02:30 ET — Session 2 first entry</h2><p>Agent entry after directive.</p><img src="/worldgen/files/results/captures/stealth-tavern/417-layout-plan.png" alt="layout plan"><img src="/worldgen/files/../../../../outside.png" alt="outside"></body></html>');
  writeFileSync(join(results, 'diaries', 'feedback.md'), '# Feedback channel — run wgp-417-001\n\n' + formatRunDiaryFeedback({
    text: 'Focus the tavern shell and keep the low-angle alley shot.',
    kind: 'directive',
    author: 'chris',
    timestamp: '2026-07-11T06:16:00Z',
  }));
  writeFileSync(join(results, 'captures', 'frame.png'), 'image-bytes');
  writeFileSync(join(results, 'captures', 'stealth-tavern', '417-layout-plan.png'), 'layout-bytes');
  writeFileSync(join(fixtureRoot, 'results', 'captures', 'results.png'), 'results-image-bytes');
  writeFileSync(join(fixtureRoot, 'tools', 'pipeline', 'captures', 'up-tree.png'), 'up-tree-image-bytes');
  return results;
}

async function withApp(projects, callback) {
  const app = express();
  mountRunDiaryRoutes({ app, getProjects: () => projects });
  const server = createServer(app);
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  try {
    const { port } = server.address();
    await callback(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
  }
}

test('serves a configured diary and resolves current and legacy image paths', async () => {
  createFixture();
  const projects = { demo: { path: fixtureRoot, diaryPath: 'tools/pipeline/results/progress.html' } };
  await withApp(projects, async base => {
    const check = await fetch(`${base}/projects/demo/diary?check=1`);
    assert.equal(check.status, 200);
    assert.equal(check.headers.get('cache-control'), 'no-store');
    assert.equal((await check.json()).available, true);

    const diary = await fetch(`${base}/projects/demo/diary`);
    const html = await diary.text();
    assert.equal(diary.status, 200);
    assert.match(html, /feedback-kind/);
    assert.match(html, /Created/);
    assert.match(html, /Last updated/);

    const agentDiary = await fetch(`${base}/projects/demo/diary/agent`);
    const agentHtml = await agentDiary.text();
    assert.equal(agentDiary.status, 200);
    assert.match(agentHtml, /<base href="\/projects\/demo\/diary-files\/">/);
    assert.match(agentHtml, /src="\/projects\/demo\/diary-files\/tools\/pipeline\/results\/captures\/frame\.png"/);
    assert.match(agentHtml, /src="\/projects\/demo\/diary-files\/results\/captures\/results\.png"/);
    assert.match(agentHtml, /src="\/projects\/demo\/diary-files\/tools\/pipeline\/captures\/up-tree\.png"/);
    assert.match(agentHtml, /Image unavailable: missing capture/);
    assert.match(agentHtml, /Image unavailable: \.\.\/\.\.\/outside\.png/);
    assert.match(agentHtml, /data-orbit-utc/);

    const meta = JSON.parse(readFileSync(join(fixtureRoot, 'tools', 'pipeline', 'results', 'meta.json'), 'utf8'));
    assert.ok(Number.isFinite(Date.parse(meta.timestamp)), 'Orbit should backfill meta.json timestamp from file metadata');

    const dom = new JSDOM(agentHtml, { runScripts: 'dangerously', url: `${base}/projects/demo/diary/agent` });
    await new Promise(resolveTick => dom.window.setTimeout(resolveTick, 0));
    const headingTimestamp = dom.window.document.querySelector('[data-orbit-utc="2026-07-10T13:00:00Z"]');
    assert.equal(headingTimestamp?.textContent, 'Jul 10, 9:00 AM');
    assert.equal(headingTimestamp?.title, 'UTC: 2026-07-10T13:00:00Z');
    dom.window.close();

    const currentAsset = await fetch(`${base}/projects/demo/diary-files/captures/frame.png`);
    assert.equal(currentAsset.status, 200);
    assert.equal(currentAsset.headers.get('cache-control'), 'no-store');
    assert.equal(await currentAsset.text(), 'image-bytes');

    const legacyAsset = await fetch(`${base}/projects/demo/diary-files/tools/pipeline/results/captures/frame.png`);
    assert.equal(legacyAsset.status, 200);
    assert.equal(await legacyAsset.text(), 'image-bytes');
  });
});

test('entry wrapper renders server-derived created and last-updated timestamps in local time', async () => {
  createFixture();
  const filePath = join(fixtureRoot, 'tools', 'pipeline', 'results', 'progress.html');
  const fileStat = statSync(filePath);
  await withApp({ demo: { path: fixtureRoot, diaryPath: 'tools/pipeline/results/progress.html' } }, async base => {
    const response = await fetch(`${base}/projects/demo/diary`);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /data-diary-file-timestamp/);
    assert.match(html, new RegExp(new Date(fileStat.mtimeMs).toISOString().slice(0, 19)));

    const dom = new JSDOM(html, { runScripts: 'dangerously', url: `${base}/projects/demo/diary` });
    await new Promise(resolveTick => dom.window.setTimeout(resolveTick, 0));
    const updated = dom.window.document.querySelectorAll('[data-diary-file-timestamp]')[1];
    assert.equal(updated?.textContent, new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(fileStat.mtime));
    dom.window.close();
  });
});

test('returns clean 404 states for unconfigured and not-yet-created diaries', async () => {
  createFixture();
  const projects = {
    plain: { path: fixtureRoot },
    waiting: { path: fixtureRoot, diaryPath: 'results/not-yet.html' },
  };
  await withApp(projects, async base => {
    const plain = await fetch(`${base}/projects/plain/diary`);
    assert.equal(plain.status, 404);
    assert.equal(plain.headers.get('cache-control'), 'no-store');
    assert.match(await plain.text(), /No diary is configured/);

    const waiting = await fetch(`${base}/projects/waiting/diary`);
    assert.equal(waiting.status, 404);
    assert.match(await waiting.text(), /does not exist yet/);

    const unknown = await fetch(`${base}/projects/unknown/diary`);
    assert.equal(unknown.status, 404);
  });
});

test('derives completed, running, and stale diary states with a 30-minute append backstop', () => {
  const now = Date.now();
  assert.equal(resolveRunDiaryEntryStatus({ mtimeMs: now, ownerStatus: 'completed', ownerSessionLive: true, now }), 'completed');
  assert.equal(resolveRunDiaryEntryStatus({ mtimeMs: now, ownerStatus: 'running', ownerSessionLive: true, now }), 'running');
  assert.equal(resolveRunDiaryEntryStatus({ mtimeMs: now - (31 * 60 * 1000), ownerStatus: 'running', ownerSessionLive: true, now }), 'stale');
  assert.equal(resolveRunDiaryEntryStatus({ mtimeMs: now, ownerStatus: null, ownerSessionLive: false, now }), 'stale');
  assert.equal(resolveRunDiaryEntryStatus({ mtimeMs: now, legacy: true, now }), 'completed');
});

test('indexes directory diaries newest-first with per-run status and completed legacy history', async () => {
  createFixture();
  const diaryDir = join(fixtureRoot, 'tools', 'pipeline', 'results', 'diaries');
  const seededLive = join(diaryDir, 'wgp-417-001.html');
  const older = join(diaryDir, 'wgp-old.html');
  const live = join(diaryDir, 'wgp-live.html');
  writeFileSync(older, '<html><body>old</body></html>');
  writeFileSync(live, '<html><body><img src="capture.png"></body></html>');
  writeFileSync(join(diaryDir, 'capture.png'), 'capture');
  utimesSync(seededLive, new Date(Date.now() - 20 * 60 * 1000), new Date(Date.now() - 20 * 60 * 1000));
  utimesSync(older, new Date(Date.now() - 20 * 60 * 1000), new Date(Date.now() - 20 * 60 * 1000));
  const app = express();
  mountRunDiaryRoutes({
    app,
    getProjects: () => ({ demo: { path: fixtureRoot, diaryPath: 'tools/pipeline/results/diaries', diaryLegacyPaths: ['tools/pipeline/results/progress.html'] } }),
    getRunStatus: (_slug, { runId }) => runId === 'wgp-live' ? { status: 'running', live: true } : { status: 'completed', live: false },
  });
  const server = createServer(app);
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(`${base}/projects/demo/diary`);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.ok(html.indexOf('wgp-live.html') < html.indexOf('wgp-old.html'));
    assert.ok(html.indexOf('wgp-old.html') < html.indexOf('Run #1 history'));
    assert.match(html, /Running/);
    assert.match(html, /Completed/);
    assert.doesNotMatch(html, /Project running/);

    const selected = await fetch(`${base}/projects/demo/diary?file=${encodeURIComponent('tools/pipeline/results/diaries/wgp-live.html')}`);
    assert.match(await selected.text(), /feedback-kind/);
    const agent = await fetch(`${base}/projects/demo/diary/agent?file=${encodeURIComponent('tools/pipeline/results/diaries/wgp-live.html')}`);
    assert.match(await agent.text(), /capture\.png\?file=/);
    const active = await fetch(`${base}/projects/demo/diary?active=1`, { redirect: 'manual' });
    assert.equal(active.status, 302);
    assert.match(active.headers.get('location'), /wgp-live\.html/);
  } finally {
    await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
  }
});

test('scopes append-only feedback to the selected diary run', async () => {
  const results = createFixture();
  const diaryDir = join(results, 'diaries');
  const runTwo = 'tools/pipeline/results/diaries/wgp-417-001.html';
  const runThree = 'tools/pipeline/results/diaries/wgp-431-001.html';
  writeFileSync(join(diaryDir, 'wgp-431-001.html'), '<!doctype html><html><body><p>Run three.</p></body></html>');
  writeFileSync(join(diaryDir, 'feedback.md'), [
    '# Feedback channel — run wgp-417-001',
    '',
    formatRunDiaryFeedback({ text: 'Run two directive.', kind: 'directive', author: 'chris', timestamp: '2026-07-11T06:16:00Z' }),
    '# Feedback channel — run wgp-431-001',
    '',
    formatRunDiaryFeedback({ text: 'Run three directive.', kind: 'directive', author: 'chris', timestamp: '2026-07-11T07:06:00Z' }),
  ].join('\n'));
  await withApp({ demo: { path: fixtureRoot, diaryPath: 'tools/pipeline/results/diaries' } }, async base => {
    const two = await fetch(`${base}/projects/demo/diary/feedback?file=${encodeURIComponent(runTwo)}`);
    assert.deepEqual((await two.json()).entries.map(entry => entry.text), ['Run two directive.']);

    const three = await fetch(`${base}/projects/demo/diary/feedback?file=${encodeURIComponent(runThree)}`);
    assert.deepEqual((await three.json()).entries.map(entry => entry.text), ['Run three directive.']);
  });
});

test('rewrites configured legacy image prefixes for both directory and grandfathered diaries, and refuses outside-root rewrites', async () => {
  createFixture();
  const project = {
    path: fixtureRoot,
    diaryPath: 'tools/pipeline/results/diaries',
    diaryLegacyPaths: ['tools/pipeline/results/progress.html'],
    diaryLegacyImagePrefixes: [
      { prefix: '/worldgen/files/', base: 'tools/pipeline/' },
      { prefix: '/worldgen/pipeline-files/', base: 'tools/pipeline/' },
    ],
  };
  const selectedDiary = 'tools/pipeline/results/diaries/wgp-417-001.html';
  const selectedLegacy = 'tools/pipeline/results/progress.html';
  await withApp({ demo: project }, async base => {
    const runTwo = await fetch(`${base}/projects/demo/diary/agent?file=${encodeURIComponent(selectedDiary)}`);
    const runTwoHtml = await runTwo.text();
    assert.equal(runTwo.status, 200);
    assert.match(runTwoHtml, /src="\/projects\/demo\/diary-files\/tools\/pipeline\/results\/captures\/stealth-tavern\/417-layout-plan\.png\?file=tools%2Fpipeline%2Fresults%2Fdiaries%2Fwgp-417-001\.html"/);
    assert.match(runTwoHtml, /Image unavailable: outside/);
    const runTwoAsset = await fetch(`${base}/projects/demo/diary-files/tools/pipeline/results/captures/stealth-tavern/417-layout-plan.png?file=${encodeURIComponent(selectedDiary)}`);
    assert.equal(runTwoAsset.status, 200);
    assert.equal(await runTwoAsset.text(), 'layout-bytes');

    const runOne = await fetch(`${base}/projects/demo/diary/agent?file=${encodeURIComponent(selectedLegacy)}`);
    const runOneHtml = await runOne.text();
    assert.equal(runOne.status, 200);
    assert.match(runOneHtml, /src="\/projects\/demo\/diary-files\/tools\/pipeline\/results\/captures\/frame\.png\?file=tools%2Fpipeline%2Fresults%2Fprogress\.html"/);
    const runOneAsset = await fetch(`${base}/projects/demo/diary-files/tools/pipeline/results/captures/frame.png?file=${encodeURIComponent(selectedLegacy)}`);
    assert.equal(runOneAsset.status, 200);
    assert.equal(await runOneAsset.text(), 'image-bytes');

    const diary = resolveRunDiary(project);
    assert.equal(resolveRunDiaryAsset({ ...diary, selectedFile: 'wgp-417-001.html' }, '/worldgen/files/../../../../outside.txt'), null);
  });
});

test('renders a print-ready selected diary export without live input chrome', async () => {
  createFixture();
  const project = {
    display_name: 'Image Studio',
    path: fixtureRoot,
    diaryPath: 'tools/pipeline/results/diaries',
    diaryLegacyPaths: ['tools/pipeline/results/progress.html'],
    diaryLegacyImagePrefixes: [
      { prefix: '/worldgen/files/', base: 'tools/pipeline/' },
      { prefix: '/worldgen/pipeline-files/', base: 'tools/pipeline/' },
    ],
  };
  const selectedDiary = 'tools/pipeline/results/diaries/wgp-417-001.html';
  await withApp({ demo: project }, async base => {
    const response = await fetch(`${base}/projects/demo/diary/export?file=${encodeURIComponent(selectedDiary)}`);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.doesNotMatch(html, /feedback-form/);
    assert.doesNotMatch(html, /<iframe/i);

    const dom = new JSDOM(html, {
      runScripts: 'dangerously',
      url: `${base}/projects/demo/diary/export?file=${encodeURIComponent(selectedDiary)}`,
      beforeParse(window) {
        Object.defineProperty(window.HTMLImageElement.prototype, 'complete', {
          configurable: true,
          get() { return true; },
        });
        window.document.fonts = { ready: Promise.resolve() };
      },
    });
    await new Promise((resolveReady, rejectReady) => {
      const startedAt = Date.now();
      const poll = () => {
        if (dom.window.__orbitDiaryPdfReady === true) return resolveReady();
        if (dom.window.__orbitDiaryPdfReady === 'error') return rejectReady(new Error('export render failed'));
        if (Date.now() - startedAt > 2000) return rejectReady(new Error('export render timed out'));
        dom.window.setTimeout(poll, 25);
      };
      poll();
    });

    const document = dom.window.document;
    assert.equal(document.body.dataset.orbitDiaryPdfReady, '1');
    assert.match(document.querySelector('.orbit-diary-export-header')?.textContent || '', /Run:\s*wgp-417-001/);
    assert.equal(document.querySelector('textarea'), null);
    assert.equal(document.querySelector('iframe'), null);
    assert.match(document.body.textContent, /Focus the tavern shell and keep the low-angle alley shot\./);
    const exportText = document.querySelector('#diary-export-root')?.textContent || '';
    assert.ok(exportText.indexOf('Phase 0 entry.') < exportText.indexOf('Focus the tavern shell and keep the low-angle alley shot.'));
    assert.ok(exportText.indexOf('Focus the tavern shell and keep the low-angle alley shot.') < exportText.indexOf('Agent entry after directive.'));
    assert.match(document.body.textContent, /Agent entry after directive\./);
    assert.match(document.body.textContent, new RegExp(new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date('2026-07-11T06:16:00Z')).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(document.querySelector('img')?.src || '', /\/projects\/demo\/diary-files\/tools\/pipeline\/results\/captures\/stealth-tavern\/417-layout-plan\.png\?file=tools%2Fpipeline%2Fresults%2Fdiaries%2Fwgp-417-001\.html$/);
    dom.window.close();
  });
});

test('rejects configured and asset paths outside the project root', () => {
  createFixture();
  assert.equal(resolveRunDiary({ path: fixtureRoot, diaryPath: '../progress.html' })?.exists, false);
  const diary = resolveRunDiary({ path: fixtureRoot, diaryPath: 'tools/pipeline/results/progress.html' });
  assert.equal(resolveRunDiaryAsset(diary, '../../../../outside.txt'), null);
  assert.equal(resolveRunDiaryAsset(diary, '%2e%2e/%2e%2e/%2e%2e/outside.txt'), null);
});

test.after(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});
