// ============================================================
// Orbit Glossary — false-positive regression suite (#1853b)
// ============================================================
// Run via: node --test src/glossary/__tests__/false-positive.test.js
//
// Per the v1 hardening audit (context/audits/glossary-v1-hardening-
// audit.md §5), 11 of 13 plain-English stress-test sentences produced
// false positives because high-collision terms (HEAD, Refs, Tags,
// Reset, Revert, Seed, Session, Bolt, Haiku, Opus, Remix, Solid, …)
// were classified `'always'`. #1853b expanded
// TECHNICAL_CONTEXT_ONLY_TERMS to defang those terms.
//
// This suite is the canary for any future addition to `'always'`:
// every plain-English sentence below MUST produce zero matches when
// scanned by the live runtime matcher.
//
// Sentences are split into two groups:
//   1. The 13 audit §5 stress-test sentences (kept verbatim where
//      possible so the regression is traceable to the audit).
//   2. 17 additional plain-English sentences chosen to exercise each
//      newly-added term in TECHNICAL_CONTEXT_ONLY_TERMS at least once.
//
// Each sentence is intentionally non-technical: no backticks, no file
// paths, no `git`/`npm`/`node`/etc. tokens, no other always-classified
// glossary term — so the v1 simple technical-context heuristic in
// matcher.js#buildTechnicalContextFilter MUST drop every match.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMatcher } from '../matcher.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');
const GLOSSARY_DATA_PATH = path.join(PROJECT_ROOT, 'src', 'glossary', 'data', 'glossary.json');

/**
 * 30-sentence plain-English corpus.
 * Each sentence MUST produce zero matches against the live glossary.
 */
const PLAIN_ENGLISH_SENTENCES = [
  // ── Group 1: audit §5 stress-test (13) ─────────────────────
  'I went head-first into the project.',
  'Feel free to refs and tags as you go.',
  'She wrote a haiku about her cat.',
  'His magnum opus was a novel about the sea.',
  'Let me reset my expectations.',
  'I revert to my old habits when stressed.',
  'Plant the seed in the garden tomorrow.',
  'Solid work today, everyone!',
  'She loves a good remix on the dance floor.',
  'He is a bolt of lightning on the field.',
  'Open a session and chat about your week.',
  'He has a reactive personality on Sundays.',
  'View it through the kitchen window.',

  // ── Group 2: new additions exercised (17) ──────────────────
  'The pika scampered across the alpine rocks.',
  'Sora is a popular given name in Japan.',
  'Veo is the Spanish word for "I see".',
  'Suno is the verb "I sound" in Spanish poetry.',
  'Udio sounded like an old Latin word from a forgotten textbook.',
  'Gemma is coming over for dinner tonight.',
  'Phi is the Greek letter for the golden ratio.',
  'She tied her hair into a tidy bun before yoga.',
  'Deno is a personal name in some Italian villages.',
  'React quickly to any threat in the wild.',
  'The clothing tags came off in the wash again.',
  'The flux of the river changed after the storm.',
  'They held an expo at the convention hall last weekend.',
  'Astro physics has fascinated her since childhood.',
  'The vue from the cliff was breathtaking and serene.',
  'He hammered a heavy bolt into the wooden frame.',
  'Bash the piñata as hard as you can!',
];

test('false-positive: corpus contains exactly 30 sentences', () => {
  assert.equal(PLAIN_ENGLISH_SENTENCES.length, 30);
});

test('false-positive: every plain-English sentence produces zero matches', () => {
  if (!fs.existsSync(GLOSSARY_DATA_PATH)) {
    assert.fail('glossary.json missing — run `node src/glossary/build-data.js`');
  }
  const data = JSON.parse(fs.readFileSync(GLOSSARY_DATA_PATH, 'utf8'));
  const matcher = buildMatcher(data.entries);

  /** @type {Array<{sentence:string, matches:string[]}>} */
  const failures = [];
  for (const sentence of PLAIN_ENGLISH_SENTENCES) {
    const hits = matcher.scan(sentence);
    if (hits && hits.length > 0) {
      failures.push({
        sentence,
        matches: hits.map((h) => `${h.term} ("${h.matchText}")`),
      });
    }
  }

  if (failures.length > 0) {
    const report = failures
      .map((f) => `  - ${JSON.stringify(f.sentence)} matched: ${f.matches.join(', ')}`)
      .join('\n');
    assert.fail(
      `${failures.length} of ${PLAIN_ENGLISH_SENTENCES.length} plain-English sentences produced false positives:\n${report}`
    );
  }
});

test('false-positive: every sentence is genuinely non-technical (no backticks, no file paths, no git/npm tokens)', () => {
  // Belt-and-suspenders: if a future maintainer accidentally adds a
  // technical marker to a sentence, the technical-context heuristic
  // would let `technical_context_only` matches through and the main
  // assertion above could pass for the wrong reason. Catch that here.
  const TECH_MARKERS = [
    /`[^`]+`/, // backtick code
    /[\w.-]*[/\\][\w.-]+\.[A-Za-z0-9]+/, // file path with extension
    /\b(?:git|npm|node|npx|yarn|pnpm|cargo|pip|docker|curl)\b/i, // CLI tokens
  ];
  /** @type {Array<{sentence:string, marker:string}>} */
  const offenders = [];
  for (const sentence of PLAIN_ENGLISH_SENTENCES) {
    for (const re of TECH_MARKERS) {
      if (re.test(sentence)) {
        offenders.push({ sentence, marker: re.toString() });
        break;
      }
    }
  }
  if (offenders.length > 0) {
    const report = offenders
      .map((o) => `  - ${JSON.stringify(o.sentence)} contains marker ${o.marker}`)
      .join('\n');
    assert.fail(`${offenders.length} sentence(s) contain technical markers:\n${report}`);
  }
});

test('false-positive: corpus has at least 35 technical_context_only entries (FAILURE CONDITION guard)', () => {
  if (!fs.existsSync(GLOSSARY_DATA_PATH)) return;
  const data = JSON.parse(fs.readFileSync(GLOSSARY_DATA_PATH, 'utf8'));
  const tcoCount = data.entries.filter((e) => e.autoLink === 'technical_context_only').length;
  assert.ok(
    tcoCount >= 35,
    `expected >=35 technical_context_only entries, got ${tcoCount}`
  );
});

test('false-positive: no Orbit-specific brand name was demoted to technical_context_only', () => {
  if (!fs.existsSync(GLOSSARY_DATA_PATH)) return;
  const data = JSON.parse(fs.readFileSync(GLOSSARY_DATA_PATH, 'utf8'));
  // Orbit-specific terms that MUST stay 'always'. If any of these
  // accidentally gets moved to technical_context_only, beta UX breaks.
  const ORBIT_BRANDS = [
    'Apollo',
    'Memtrace',
    'MCP',
    'Capacitor',
    'Vercel',
    'Fastlane',
    'Sivants',
    'Coordinator Mode',
    'Mission Control',
    'Sandbox Mode',
    'Sandbox session',
  ];
  /** @type {string[]} */
  const demoted = [];
  for (const brand of ORBIT_BRANDS) {
    const entry = data.entries.find(
      (e) => e.term && e.term.toLowerCase() === brand.toLowerCase()
    );
    if (entry && entry.autoLink !== 'always') {
      demoted.push(`${entry.term} → ${entry.autoLink}`);
    }
  }
  if (demoted.length > 0) {
    assert.fail(
      `Orbit-specific brand(s) demoted out of 'always': ${demoted.join('; ')}`
    );
  }
});
