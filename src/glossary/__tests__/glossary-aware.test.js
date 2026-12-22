// ============================================================
// Orbit Glossary — GlossaryAware core tests (Subtask C)
// ============================================================
// Run via: node --test src/glossary/__tests__/glossary-aware.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildMatcher } from '../matcher.js';
import {
  segmentText,
  lastSafeBoundary,
  endsAtBoundary,
  contentHash,
} from '../glossary-aware.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');
const GLOSSARY_DATA_PATH = path.join(PROJECT_ROOT, 'src', 'glossary', 'data', 'glossary.json');

const FIXTURES = [
  { term: 'Apollo', synonyms: [], autoLink: 'always', shortDef: 'AI', fullEntry: { whatItIs: '', relatedTerms: [] } },
  { term: 'MCP', synonyms: ['Model Context Protocol'], autoLink: 'always', shortDef: 'P', fullEntry: { whatItIs: '', relatedTerms: [] } },
  { term: 'Sandbox session', synonyms: [], autoLink: 'always', shortDef: 'S', fullEntry: { whatItIs: '', relatedTerms: [] } },
  { term: 'Pull request', synonyms: [], autoLink: 'always', shortDef: 'PR', fullEntry: { whatItIs: '', relatedTerms: [] } },
];

// ---------------------- segmentText ---------------------------
test('segmentText: empty / non-string returns empty array', () => {
  const m = buildMatcher(FIXTURES);
  assert.deepEqual(segmentText('', m), []);
  assert.deepEqual(segmentText(null, m), []);
});

test('segmentText: text with no matches returns single text segment', () => {
  const m = buildMatcher(FIXTURES);
  const text = 'Hello world, nothing to see.';
  const segs = segmentText(text, m);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].kind, 'text');
  assert.equal(segs[0].text, text);
});

test('segmentText: emits term + text segments in order', () => {
  const m = buildMatcher(FIXTURES);
  const text = 'Use Apollo to file a Pull request via MCP.';
  const segs = segmentText(text, m);
  // Expect: text, term Apollo, text, term Pull request, text, term MCP, text
  const kinds = segs.map((s) => s.kind);
  const terms = segs.filter((s) => s.kind === 'term').map((s) => s.entry.term);
  assert.deepEqual(terms, ['Apollo', 'Pull request', 'MCP']);
  assert.ok(kinds[0] === 'text');
  assert.ok(kinds[kinds.length - 1] === 'text');
});

test('segmentText: streaming + mid-paragraph returns one unscanned segment', () => {
  const m = buildMatcher(FIXTURES);
  const text = 'Apollo is now talking about'; // no boundary yet
  const segs = segmentText(text, m, { streaming: true });
  assert.equal(segs.length, 1);
  assert.equal(segs[0].kind, 'text');
  assert.equal(segs[0].unscanned, true);
});

test('segmentText: streaming + completed paragraph scans up to boundary', () => {
  const m = buildMatcher(FIXTURES);
  const text = 'Apollo created a Pull request.\n\nNext we run MCP'; // first paragraph complete, second mid-stream
  const segs = segmentText(text, m, { streaming: true });
  // The first paragraph should be scanned (Apollo + Pull request marked).
  const terms = segs.filter((s) => s.kind === 'term').map((s) => s.entry.term);
  assert.deepEqual(terms, ['Apollo', 'Pull request']);
  // The trailing "Next we run MCP" should be a single unscanned text segment.
  const tail = segs[segs.length - 1];
  assert.equal(tail.unscanned, true);
  assert.match(tail.text, /Next we run MCP/);
});

test('segmentText: streamingDone=true forces full scan even mid-paragraph', () => {
  const m = buildMatcher(FIXTURES);
  const text = 'Apollo is now talking about MCP'; // no boundary
  const segs = segmentText(text, m, { streaming: true, streamingDone: true });
  const terms = segs.filter((s) => s.kind === 'term').map((s) => s.entry.term);
  assert.deepEqual(terms, ['Apollo', 'MCP']);
});

// ---------------------- lastSafeBoundary -----------------------
test('lastSafeBoundary: paragraph break is the strongest boundary', () => {
  const t = 'one two three.\n\nfour five';
  assert.equal(lastSafeBoundary(t), 'one two three.\n\n'.length);
});

test('lastSafeBoundary: trailing newline ends current line', () => {
  const t = 'first line\nsecond line\n';
  assert.equal(lastSafeBoundary(t), t.length);
});

test('lastSafeBoundary: closed code fence is a boundary', () => {
  const t = 'before\n```\ncode here\n```\nafter';
  // 2 fences (even) → boundary right after the second fence + trailing newline
  const expected = t.indexOf('```\nafter') + 4; // 4 = '```\n'.length
  assert.equal(lastSafeBoundary(t), expected);
});

test('lastSafeBoundary: open code fence (odd count) does NOT count as boundary', () => {
  const t = 'before\n```\nopen';
  // No paragraph, no trailing newline — only an unclosed fence.
  assert.equal(lastSafeBoundary(t), 0);
});

test('lastSafeBoundary: mid-paragraph text returns 0', () => {
  assert.equal(lastSafeBoundary('half-written sentence with no break'), 0);
});

test('endsAtBoundary: round-trip with lastSafeBoundary', () => {
  assert.equal(endsAtBoundary('a paragraph.\n\n'), true);
  assert.equal(endsAtBoundary('mid sentence'), false);
  // Empty string trivially ends at a boundary (nothing to scan).
  assert.equal(endsAtBoundary(''), true);
});

// ---------------------- contentHash ---------------------------
test('contentHash: stable for identical content', () => {
  const a = contentHash('Apollo deployed the Pull request');
  const b = contentHash('Apollo deployed the Pull request');
  assert.equal(a, b);
});

test('contentHash: differs for different content', () => {
  const a = contentHash('Apollo');
  const b = contentHash('Apollo!');
  assert.notEqual(a, b);
});

test('contentHash: very long content is hashed without OOM', () => {
  const big = 'lorem ipsum dolor sit amet '.repeat(100_000);
  const h = contentHash(big);
  assert.ok(typeof h === 'string' && h.length > 0);
});

// ---------------------- Performance ---------------------------
test('segmentText: 5,000-word performance budget under 5ms', () => {
  if (!fs.existsSync(GLOSSARY_DATA_PATH)) return;
  const data = JSON.parse(fs.readFileSync(GLOSSARY_DATA_PATH, 'utf8'));
  const m = buildMatcher(data.entries);

  const sentences = [
    'Apollo orchestrates the Coordinator Mode and Sandbox session, while the Pull request gets reviewed.',
    'The MCP protocol exposes tool calls to the agent, and Memtrace indexes the symbols.',
    'A new branch was pushed by the user, and Vercel deployed the build automatically.',
    'Fastlane handles the iOS upload, while Capacitor wraps the React app for the App Store.',
    'Lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor.',
  ];
  const words = [];
  while (words.length < 5000) for (const s of sentences) words.push(s);
  const text = words.join(' ').slice(0, 32_000);

  // Warm-up
  segmentText(text, m);

  let best = Infinity;
  for (let i = 0; i < 5; i++) {
    const t0 = process.hrtime.bigint();
    segmentText(text, m);
    const dt = Number(process.hrtime.bigint() - t0) / 1e6;
    if (dt < best) best = dt;
  }
  assert.ok(best < 5, `segmentText 5k-word run took ${best.toFixed(2)}ms (budget 5ms)`);
});

// ---------------------- Cache integration ---------------------
test('contentHash: hash is short enough to store many in a WeakMap', () => {
  const samples = [];
  for (let i = 0; i < 1000; i++) {
    samples.push(contentHash('sample content variant ' + i));
  }
  // Each hash should be under 200 chars.
  for (const h of samples) {
    assert.ok(h.length < 200);
  }
});
