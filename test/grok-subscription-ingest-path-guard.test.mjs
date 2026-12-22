// #7213 — Guard against the #7172 regression: a test/verification run that
// constructs the Grok subscription tailer without injected logPath/cursorPath
// falls back to the REAL ~/.grok/logs/unified.jsonl and
// ~/.orbit/grok-subscription-cursor.json, consuming the real backlog and
// advancing the real cursor to EOF. That is exactly what silently erased 935
// turns down to 4 rows before this prompt replayed them.
//
// This test does not exercise ingest behavior (see grok-subscription-ingest.
// test.mjs for that). It statically scans every test file in the repo for
// calls to createGrokSubscriptionTailer / startGrokSubscriptionIngest and
// fails if any call site does not visibly wire in logPath + cursorPath —
// directly, or via a local helper (e.g. pathsFor) that itself defines both.
// A bare call like `startGrokSubscriptionIngest({ recordFn })` — the shape
// that caused the regression — has neither and fails this guard immediately.

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const thisFile = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(thisFile), '..');
const TARGET_FNS = ['createGrokSubscriptionTailer', 'startGrokSubscriptionIngest'];
const TEST_FILE_RE = /\.test\.(mjs|js)$/;
const SCAN_DIRS = ['test', 'tests'];

function listTestFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTestFiles(full));
    else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) out.push(full);
  }
  return out;
}

// Returns the text between the '(' at openIdx and its matching ')'.
function extractBalanced(text, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') {
      depth--;
      if (depth === 0) return text.slice(openIdx + 1, i);
    }
  }
  return text.slice(openIdx + 1);
}

function findCallSites(source, fnName) {
  const sites = [];
  const callRe = new RegExp(`\\b${fnName}\\s*\\(`, 'g');
  let m;
  while ((m = callRe.exec(source))) {
    const openIdx = m.index + m[0].length - 1;
    sites.push({ argsText: extractBalanced(source, openIdx), index: m.index });
  }
  return sites;
}

// A spread arg (`...p`) is only acceptable if the file also defines, in a
// function/const body, both "logPath" and "cursorPath" — the pathsFor()
// convention every existing ingest test file follows.
function fileDefinesBothPathKeys(source) {
  return source.includes('logPath') && source.includes('cursorPath');
}

test('every test-file call to the Grok tailer/ingest constructor injects logPath + cursorPath (never real defaults)', () => {
  const files = SCAN_DIRS.flatMap((d) => listTestFiles(path.join(repoRoot, d)))
    .filter((f) => path.resolve(f) !== path.resolve(thisFile));
  const violations = [];

  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const fnName of TARGET_FNS) {
      for (const site of findCallSites(source, fnName)) {
        const { argsText } = site;
        const hasDirectKeys = argsText.includes('logPath') && argsText.includes('cursorPath');
        const hasSpread = /\.\.\.[A-Za-z_$][\w$]*/.test(argsText);
        const ok = hasDirectKeys || (hasSpread && fileDefinesBothPathKeys(source));
        if (!ok) {
          const line = source.slice(0, site.index).split('\n').length;
          violations.push(`${path.relative(repoRoot, file)}:${line} — ${fnName}(...) does not visibly inject logPath/cursorPath; it would fall back to the real ~/.grok and ~/.orbit paths.`);
        }
      }
    }
  }

  assert.deepEqual(violations, [], `Found call site(s) that would touch the real Grok log/cursor during a test run:\n${violations.join('\n')}`);
});

test('sanity: the guard actually detects a bare default-path call (regression canary)', () => {
  const bareCall = 'startGrokSubscriptionIngest({ recordFn })';
  const sites = findCallSites(bareCall, 'startGrokSubscriptionIngest');
  assert.equal(sites.length, 1);
  const { argsText } = sites[0];
  const hasDirectKeys = argsText.includes('logPath') && argsText.includes('cursorPath');
  const hasSpread = /\.\.\.[A-Za-z_$][\w$]*/.test(argsText);
  assert.equal(hasDirectKeys, false);
  assert.equal(hasSpread, false, 'a bare { recordFn } call must be flagged as unguarded');
});
