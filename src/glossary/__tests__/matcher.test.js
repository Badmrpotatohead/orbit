// ============================================================
// Orbit Glossary — matcher tests
// ============================================================
// Run via: node --test src/glossary/__tests__/matcher.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildMatcher, GlossaryMatcher } from '../matcher.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');
const GLOSSARY_DATA_PATH = path.join(PROJECT_ROOT, 'src', 'glossary', 'data', 'glossary.json');

// ---- Fixture entries ---------------------------------------------
const FIXTURES = [
  {
    term: 'Apollo',
    synonyms: ['Apollo orchestrator'],
    autoLink: 'always',
    shortDef: 'Orbit AI assistant.',
    fullEntry: { whatItIs: '...', relatedTerms: [] },
  },
  {
    term: 'Branch',
    synonyms: ['Feature branch'],
    autoLink: 'technical_context_only',
    shortDef: 'A line of dev.',
    fullEntry: { whatItIs: '...', relatedTerms: [] },
  },
  {
    term: 'Pull',
    synonyms: [],
    autoLink: 'technical_context_only',
    shortDef: 'Fetch + merge.',
    fullEntry: { whatItIs: '...', relatedTerms: [] },
  },
  {
    term: 'Pull request',
    synonyms: [],
    autoLink: 'always',
    shortDef: 'A code review proposal.',
    fullEntry: { whatItIs: '...', relatedTerms: [] },
  },
  {
    term: 'MCP',
    synonyms: ['Model Context Protocol'],
    autoLink: 'always',
    shortDef: 'Tool protocol.',
    fullEntry: { whatItIs: '...', relatedTerms: [] },
  },
  {
    term: 'Sandbox',
    synonyms: [],
    autoLink: 'technical_context_only',
    shortDef: 'Isolated env.',
    fullEntry: { whatItIs: '...', relatedTerms: [] },
  },
  {
    term: 'Sandbox session',
    synonyms: [],
    autoLink: 'always',
    shortDef: 'A run inside the sandbox.',
    fullEntry: { whatItIs: '...', relatedTerms: [] },
  },
];

test('matcher: builds and exposes index stats', () => {
  const m = buildMatcher(FIXTURES);
  assert.ok(m instanceof GlossaryMatcher);
  assert.equal(m.indexBuilt, 1, 'index should be built exactly once at construction');
  assert.ok(m.patternCount > 0);
  assert.ok(m.nodeCount > 1);
});

test('matcher: longest match wins ("Pull request" beats "Pull")', () => {
  const m = buildMatcher(FIXTURES);
  const text = 'Open a Pull request to start a code review.';
  const matches = m.scan(text);
  const terms = matches.map((x) => x.term);
  assert.ok(terms.includes('Pull request'), `expected "Pull request" in ${JSON.stringify(terms)}`);
  assert.ok(!terms.includes('Pull'), '"Pull" must not match alongside the longer "Pull request"');
});

test('matcher: longest match wins ("Sandbox session" beats "Sandbox")', () => {
  const m = buildMatcher(FIXTURES);
  const text = 'The Sandbox session crashed.';
  const matches = m.scan(text);
  const terms = matches.map((x) => x.term);
  assert.ok(terms.includes('Sandbox session'));
  assert.ok(!terms.includes('Sandbox'));
});

test('matcher: case-insensitive matching', () => {
  const m = buildMatcher(FIXTURES);
  const matches = m.scan('apollo and APOLLO and Apollo all match.');
  assert.equal(matches.filter((x) => x.term === 'Apollo').length, 3);
});

test('matcher: word-boundary respected — "tag" inside "tagline" / "tags" does NOT match', () => {
  const m = buildMatcher([
    { term: 'tag', autoLink: 'always', synonyms: [], fullEntry: { whatItIs: '', relatedTerms: [] } },
  ]);
  const matches = m.scan('A nice tagline about tags.');
  assert.equal(matches.length, 0, `expected 0 matches, got ${JSON.stringify(matches.map((x) => x.matchText))}`);

  // But the standalone word "tag" should match.
  const matches2 = m.scan('Add a tag to that commit.');
  assert.equal(matches2.length, 1);
  assert.equal(matches2[0].matchText, 'tag');
});

test('matcher: synonyms match alongside canonical term', () => {
  const m = buildMatcher(FIXTURES);
  const matches = m.scan('Use the Apollo orchestrator for everything.');
  const apolloMatches = matches.filter((x) => x.term === 'Apollo');
  assert.equal(apolloMatches.length, 1);
  assert.equal(apolloMatches[0].pattern.toLowerCase(), 'apollo orchestrator');
});

test('matcher: technical_context_only filtered out in non-technical sentence', () => {
  const m = buildMatcher(FIXTURES);
  const text = 'I sat under the branch of an old oak tree.';
  const matches = m.scan(text);
  const terms = matches.map((x) => x.term);
  assert.ok(!terms.includes('Branch'), `"branch" should be filtered in non-technical prose; got ${JSON.stringify(terms)}`);
});

test('matcher: technical_context_only kept in technical sentence with code marker', () => {
  const m = buildMatcher(FIXTURES);
  const text = 'Run `git checkout` to switch to the new branch.';
  const matches = m.scan(text);
  const terms = matches.map((x) => x.term);
  assert.ok(terms.includes('Branch'), `expected "branch" to be kept; got ${JSON.stringify(terms)}`);
});

test('matcher: technical_context_only kept when sentence contains an "always" term', () => {
  const m = buildMatcher(FIXTURES);
  const text = 'Apollo created a feature branch automatically.';
  const matches = m.scan(text);
  const terms = matches.map((x) => x.term);
  assert.ok(terms.includes('Apollo'));
  assert.ok(terms.includes('Branch'));
});

test('matcher: file path tokens excluded', () => {
  const m = buildMatcher(FIXTURES);
  const text = 'See src/branch/foo.ts for details.';
  const matches = m.scan(text, { applyTechnicalContext: false });
  const terms = matches.map((x) => x.term);
  assert.ok(!terms.includes('Branch'), `"branch" inside path should be excluded; got ${JSON.stringify(terms)}`);
});

test('matcher: git SHA tokens excluded', () => {
  const m = buildMatcher(FIXTURES);
  const text = 'Commit aabbccddeeff00112233445566778899aabbccdd is fine.';
  // No glossary term inside this SHA, but ensure it doesn't blow up
  // and that any incidental sub-match is dropped.
  assert.doesNotThrow(() => m.scan(text));
});

test('matcher: index is built once, not rebuilt during scans', () => {
  const m = buildMatcher(FIXTURES);
  const initialCount = m.indexBuilt;
  for (let i = 0; i < 50; i++) {
    m.scan('Apollo and Pull request and MCP everywhere.');
  }
  assert.equal(m.indexBuilt, initialCount, 'index must not rebuild during scanning');
});

// ----------------------------------------------------------------
// "Not a per-term loop" structural assertion
// ----------------------------------------------------------------
test('matcher: implementation contains no per-term String.includes loop', () => {
  const matcherSrc = fs.readFileSync(
    path.resolve(__dirname, '..', 'matcher.js'),
    'utf8'
  );
  // Strip line comments and block comments before scanning.
  const stripped = matcherSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  // Forbidden patterns: any use of .includes, .indexOf, regex iteration,
  // or .match on text inside the scan path.
  const forbidden = [
    /\.includes\s*\(/,
    /\.indexOf\s*\(/,
    /\.match\s*\(/,
    /new\s+RegExp\s*\(/,
  ];
  for (const re of forbidden) {
    assert.equal(
      re.test(stripped),
      false,
      `matcher.js (code) must not use ${re}; that signals a per-term scan`
    );
  }

  // Sanity: it should reference the failure-link / goto Aho-Corasick
  // table by name.
  assert.match(stripped, /goto/i);
  assert.match(stripped, /fail/i);
});

test('matcher: scan time scales near-linearly, not by O(text * patterns)', () => {
  const m = buildMatcher(FIXTURES);
  // Build a synthetic 10k-char text with no glossary terms.
  const filler = 'lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(200);
  const start = process.hrtime.bigint();
  m.scan(filler);
  const elapsed = Number(process.hrtime.bigint() - start) / 1e6; // ms
  // Generous bound: 10k chars × 7 patterns should be well under 50ms.
  assert.ok(elapsed < 50, `scan took ${elapsed.toFixed(2)}ms (>50ms suggests non-O(n))`);
});

test('matcher: 5,000-word performance budget under 5ms', () => {
  // Build matcher from the real-world data file so scale is realistic.
  if (!fs.existsSync(GLOSSARY_DATA_PATH)) {
    console.warn('skipping perf test: glossary.json not built yet');
    return;
  }
  const data = JSON.parse(fs.readFileSync(GLOSSARY_DATA_PATH, 'utf8'));
  const m = buildMatcher(data.entries);

  // Build a 5,000-word test corpus that includes a sprinkling of real terms.
  const sentenceTemplates = [
    'Apollo orchestrates the Coordinator Mode and Sandbox session, while the Pull request gets reviewed.',
    'The MCP protocol exposes tool calls to the agent, and Memtrace indexes the symbols.',
    'A new branch was pushed by the user, and Vercel deployed the build automatically.',
    'Fastlane handles the iOS upload, while Capacitor wraps the React app for the App Store.',
    'The completion log notes when each prompt shipped to the queue.',
    'Lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor.',
  ];
  const words = [];
  while (words.length < 5000) {
    for (const s of sentenceTemplates) words.push(s);
    if (words.length > 50_000) break;
  }
  const text = words.join(' ').slice(0, 32_000); // ~5k words bounded
  // Warm-up
  m.scan(text);

  // Measure best of 5
  let best = Infinity;
  for (let i = 0; i < 5; i++) {
    const t0 = process.hrtime.bigint();
    m.scan(text);
    const dt = Number(process.hrtime.bigint() - t0) / 1e6;
    if (dt < best) best = dt;
  }
  assert.ok(best < 5, `5k-word scan took ${best.toFixed(2)}ms (budget 5ms)`);
});

test('matcher: real corpus builds and scans within memory budget', () => {
  if (!fs.existsSync(GLOSSARY_DATA_PATH)) return;
  const data = JSON.parse(fs.readFileSync(GLOSSARY_DATA_PATH, 'utf8'));
  const m = buildMatcher(data.entries);
  // The index holds only terms and synonyms, so it grows with the glossary:
  // ~740 bytes per entry, steady from 322 entries (224 KB, May 2026) to 351
  // (263 KB, Sept 2026). A fixed total (the old 200 KB, sized for "~300
  // terms") fails on ordinary growth, so budget per entry instead. Indexing
  // long-form fields (whatItIs, orbitRelation, …) would multiply the
  // per-entry cost and trip this; the absolute ceiling guards the total.
  const bytes = m.approximateMemoryBytes();
  const perEntry = bytes / data.entries.length;
  assert.ok(perEntry < 1024, `index uses ~${Math.round(perEntry)} bytes per entry; should be <1KB`);
  assert.ok(bytes < 512 * 1024, `index uses ~${bytes} bytes in total; should be <512KB`);
  // Scan a small text and verify it returns matches.
  const text = 'Apollo runs the Sandbox session and pushes the Pull request via MCP.';
  const matches = m.scan(text);
  assert.ok(matches.length >= 3, `expected at least 3 matches, got ${matches.length}: ${JSON.stringify(matches.map((x) => x.term))}`);
});

test('matcher: manual_only entries are not auto-linked', () => {
  const m = buildMatcher([
    {
      term: 'Skipme',
      autoLink: 'manual_only',
      synonyms: [],
      fullEntry: { whatItIs: '', relatedTerms: [] },
    },
    {
      term: 'Apollo',
      autoLink: 'always',
      synonyms: [],
      fullEntry: { whatItIs: '', relatedTerms: [] },
    },
  ]);
  const matches = m.scan('Skipme and Apollo are both terms.');
  const terms = matches.map((x) => x.term);
  assert.ok(!terms.includes('Skipme'), 'manual_only must not appear in scan results');
  assert.ok(terms.includes('Apollo'));
});
