import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { JSDOM } from 'jsdom';
import {
  formatRunDiaryFeedback,
  interleaveRunDiaryFeedbackDocument,
  mountRunDiaryRoutes,
  parseRunDiaryTimestamp,
  parseRunDiaryFeedback,
  resolveRunDiary,
} from '../src/routes/run-diary.js';

const fixtureRoot = join(process.cwd(), 'tests', '.run-diary-feedback-fixture');

function fixture() {
  rmSync(fixtureRoot, { recursive: true, force: true });
  const diaryDir = join(fixtureRoot, 'results', 'diary');
  mkdirSync(diaryDir, { recursive: true });
  const diaryPath = join(diaryDir, 'index.html');
  const html = '<!doctype html><html><body><article><time datetime="2026-07-10T13:00:00Z">13:00</time><p>Agent entry</p></article></body></html>';
  writeFileSync(diaryPath, html, 'utf8');
  return { diaryDir, diaryPath, html };
}

async function withServer(project, auth, run) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  mountRunDiaryRoutes({ app, getProjects: () => ({ orbit: project }), requireReadAccess: auth });
  const server = await new Promise(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test.afterEach(() => rmSync(fixtureRoot, { recursive: true, force: true }));

test('formats directives, preserves authorization text, and parses delimiter text', () => {
  const text = '! Rebuild\nAUTHORIZE: shell reroll up to $8\n---\nkeep this delimiter';
  const formatted = formatRunDiaryFeedback({ text, kind: 'observation', author: 'chris', timestamp: '2026-07-10T13:05:00Z' });
  const [entry] = parseRunDiaryFeedback(formatted);
  assert.equal(entry.kind, 'directive');
  assert.equal(entry.text, text);
  assert.match(formatted, /AUTHORIZE: shell reroll up to \$8/);
});

test('resolves feedback beside the agent diary', () => {
  const { diaryPath, diaryDir } = fixture();
  const resolved = resolveRunDiary({ path: fixtureRoot, diaryPath: 'results/diary/index.html' });
  assert.equal(resolved.filePath, diaryPath);
  assert.equal(join(resolved.directory, 'feedback.md'), join(diaryDir, 'feedback.md'));
});

test('parses prose diary heading timestamps with ET offsets', () => {
  const parsed = parseRunDiaryTimestamp('2026-07-11 ~02:16 ET — directive checkpoint');
  assert.equal(new Date(parsed).toISOString(), '2026-07-11T06:16:00.000Z');
});

test('interleaves feedback chronologically without reordering unparseable agent entries', () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <h2>2026-07-11 ~01:50 ET — Phase 0</h2>
    <p>Phase 0 entry.</p>
    <h2>Session 2 kickoff</h2>
    <p>Unparseable entry should stay in place.</p>
    <h2>2026-07-11 ~02:30 ET — Session 2 first entry</h2>
    <p>Agent entry after directive.</p>
  </body></html>`);
  const { document } = dom.window;

  interleaveRunDiaryFeedbackDocument(document, [
    { timestamp: '2026-07-11T06:16:00Z', author: 'chris', kind: 'directive', text: 'Place me between Phase 0 and the first parseable Session 2 entry.' },
    { timestamp: '2026-07-11T08:00:00Z', author: 'chris', kind: 'directive', text: 'I am newer than every agent entry.' },
  ], (entry) => {
    const card = document.createElement('aside');
    card.dataset.orbitHumanFeedback = '1';
    card.textContent = entry.text;
    return card;
  });

  const ordered = Array.from(document.body.children).map(node => node.textContent.trim());
  assert.deepEqual(ordered, [
    '2026-07-11 ~01:50 ET — Phase 0',
    'Phase 0 entry.',
    'Session 2 kickoff',
    'Unparseable entry should stay in place.',
    'Place me between Phase 0 and the first parseable Session 2 entry.',
    '2026-07-11 ~02:30 ET — Session 2 first entry',
    'Agent entry after directive.',
    'I am newer than every agent entry.',
  ]);
  dom.window.close();
});

test('resolves selected directory diary feedback beside that selected file', async () => {
  const { diaryDir } = fixture();
  const selected = join(diaryDir, 'wgp-5005.html');
  writeFileSync(selected, '<html><body>selected</body></html>');
  const auth = (req, _res, next) => { req.orbitAuthenticatedUser = { author: 'chris' }; next(); };
  await withServer({ path: fixtureRoot, diaryPath: 'results/diary' }, auth, async base => {
    const response = await fetch(`${base}/projects/orbit/diary/feedback?file=${encodeURIComponent('wgp-5005.html')}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Per run', kind: 'observation' }),
    });
    assert.equal(response.status, 201);
  });
  assert.match(readFileSync(join(diaryDir, 'feedback.md'), 'utf8'), /Per run/);
});

test('authenticated post appends feedback and never edits agent HTML', async () => {
  const { diaryPath, diaryDir, html } = fixture();
  const auth = (req, _res, next) => { req.orbitAuthenticatedUser = { author: 'chris' }; next(); };
  await withServer({ path: fixtureRoot, diaryPath: 'results/diary/index.html' }, auth, async base => {
    const response = await fetch(`${base}/projects/orbit/diary/feedback`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Looks good', kind: 'observation' }),
    });
    assert.equal(response.status, 201);
    assert.equal(readFileSync(diaryPath, 'utf8'), html);
    assert.match(readFileSync(join(diaryDir, 'feedback.md'), 'utf8'), /\[chris\] \[observation\]\nLooks good/);
    const view = await fetch(`${base}/projects/orbit/diary`);
    assert.equal(view.status, 200);
    const viewHtml = await view.text();
    assert.match(viewHtml, /feedback-kind/);
    assert.match(viewHtml, /new Intl\.DateTimeFormat/);
    assert.match(viewHtml, /time\.title=formatted\?\.title/);
    assert.match(viewHtml, /time\.dateTime=entry\.timestamp/);
  });
});

test('rejects unauthenticated, malformed, and oversized writes', async () => {
  const { diaryPath, diaryDir } = fixture();
  const reject = (_req, res) => res.status(401).json({ error: 'Unauthorized' });
  await withServer({ path: fixtureRoot, diaryPath: 'results/diary/index.html' }, reject, async base => {
    const response = await fetch(`${base}/projects/orbit/diary/feedback`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Nope', kind: 'directive' }),
    });
    assert.equal(response.status, 401);
  });
  assert.throws(() => readFileSync(join(diaryDir, 'feedback.md'), 'utf8'));

  const allow = (_req, _res, next) => next();
  await withServer({ path: fixtureRoot, diaryPath: 'results/diary/index.html' }, allow, async base => {
    const malformed = await fetch(`${base}/projects/orbit/diary/feedback`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Hello', kind: 'urgent' }),
    });
    assert.equal(malformed.status, 400);
    const oversized = await fetch(`${base}/projects/orbit/diary/feedback`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'x'.repeat(4001), kind: 'directive' }),
    });
    assert.equal(oversized.status, 413);
  });
});
