#!/usr/bin/env node
// scripts/precommit-parse-guard.mjs
//
// Pre-commit parse guard. Blocks un-parseable JavaScript and source files
// containing Unicode "smart" quotes from being committed. Smart quotes and
// duplicate identifiers in src/server.js have repeatedly crashed server boot
// with a SyntaxError, so this is the first line of defense (the git hook) and
// the same logic is mirrored in the Orbit runner's commit handoff.
//
// Usage:
//   node scripts/precommit-parse-guard.mjs              # scan staged JS files
//   node scripts/precommit-parse-guard.mjs <file...>    # scan explicit files
//
// Exit codes:
//   0  all checked files passed
//   1  at least one file failed (un-parseable or contains smart quotes)
//
// Honors --no-verify naturally: git skips the hook entirely, so this script is
// never invoked. The Orbit queue runner calls the equivalent guard directly and
// MUST NOT pass --no-verify.

import { spawnSync } from '../src/managed-child-process.js';
import { readFileSync, existsSync } from 'node:fs';

// Smart quotes: U+2018 ‘  U+2019 ’  U+201C “  U+201D ”
const SMART_QUOTE_RE = /[‘’“”]/;
const SMART_QUOTE_NAMES = {
  '‘': 'U+2018 LEFT SINGLE QUOTATION MARK',
  '’': 'U+2019 RIGHT SINGLE QUOTATION MARK',
  '“': 'U+201C LEFT DOUBLE QUOTATION MARK',
  '”': 'U+201D RIGHT DOUBLE QUOTATION MARK',
};

const JS_EXT_RE = /\.(?:js|mjs|cjs)$/i;
const SERVER_IMPORT_GATE_FILES = new Set([
  'src/server.js',
  'src/image-studio-process.js',
]);

function isCheckableJs(file) {
  if (!JS_EXT_RE.test(file)) return false;
  // Never validate dependencies or build artifacts.
  const norm = file.replace(/\\/g, '/');
  if (norm.includes('node_modules/')) return false;
  return true;
}

/** Files staged for commit (Added / Copied / Modified), filtered to JS. */
function stagedJsFiles() {
  const res = spawnSync(
    'git',
    ['diff', '--cached', '--name-only', '--diff-filter=ACM'],
    { encoding: 'utf8', ...(process.platform === 'win32' && { windowsHide: true }) }
  );
  if (res.status !== 0) {
    const err = (res.stderr || '').trim() || `git exited ${res.status}`;
    throw new Error(`Unable to list staged files: ${err}`);
  }
  return (res.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .filter(isCheckableJs);
}

/** Scan one file's contents for smart quotes; return array of {line, col, name}. */
function findSmartQuotes(source) {
  const hits = [];
  if (!SMART_QUOTE_RE.test(source)) return hits;
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (SMART_QUOTE_NAMES[ch]) {
        hits.push({ line: i + 1, col: c + 1, name: SMART_QUOTE_NAMES[ch] });
      }
    }
  }
  return hits;
}

/** Parse-check a file with `node --check`; return {ok, message}. */
function nodeCheck(file) {
  const res = spawnSync(process.execPath, ['--check', file], {
    encoding: 'utf8',
    ...(process.platform === 'win32' && { windowsHide: true }),
  });
  if (res.status === 0) return { ok: true };
  const out = ((res.stderr || '') + (res.stdout || '')).trim();
  return { ok: false, message: out || `node --check exited ${res.status}` };
}

function needsServerImportGate(files) {
  return files.some((file) => SERVER_IMPORT_GATE_FILES.has(file.replace(/\\/g, '/')));
}

function serverImportCheck() {
  const res = spawnSync(
    process.execPath,
    ['scripts/run-electron-node-script.mjs', 'scripts/verify-server-imports.mjs'],
    {
      encoding: 'utf8',
      ...(process.platform === 'win32' && { windowsHide: true }),
    },
  );
  if (res.status === 0) return { ok: true, message: (res.stdout || '').trim() };
  const out = ((res.stderr || '') + (res.stdout || '')).trim();
  return { ok: false, message: out || `server import gate exited ${res.status}` };
}

/**
 * Check a list of files. Returns { failures: [{file, reasons:[...]}] }.
 * Each reason is a human-readable string with a file path and line number.
 */
export function checkFiles(files) {
  const failures = [];
  for (const file of files) {
    if (!isCheckableJs(file)) continue;
    if (!existsSync(file)) continue; // staged delete or renamed-away
    const reasons = [];

    let source = '';
    try {
      source = readFileSync(file, 'utf8');
    } catch (err) {
      reasons.push(`${file}: unreadable — ${err.message}`);
      failures.push({ file, reasons });
      continue;
    }

    // (a) node --check parse validation — the authoritative safety gate. A file
    // that parses is safe to boot; smart quotes living inside its string
    // literals or comments are harmless (server.js legitimately contains
    // thousands of them). Only when the parse FAILS do we run the smart-quote
    // scan, to pinpoint smart quotes used as code delimiters — the exact crash
    // class this guard exists to stop — without false-positiving on valid text.
    const parse = nodeCheck(file);
    if (!parse.ok) {
      // node prints `<file>:<line>` in its SyntaxError output; keep it intact.
      reasons.push(`${file}: parse error —\n${parse.message}`);
      // (b) Smart-quote scan — report every hit with line/column.
      for (const hit of findSmartQuotes(source)) {
        reasons.push(`${file}:${hit.line}:${hit.col}: smart quote ${hit.name}`);
      }
    }

    if (reasons.length) failures.push({ file, reasons });
  }
  return { failures };
}

function main() {
  const argv = process.argv.slice(2);
  let files;
  try {
    files = argv.length ? argv.filter(isCheckableJs) : stagedJsFiles();
  } catch (err) {
    console.error(`[parse-guard] ${err.message}`);
    process.exit(1);
  }

  if (!files.length) {
    // Nothing JS-shaped to check — let the commit through.
    process.exit(0);
  }

  const { failures } = checkFiles(files);
  if (!failures.length && needsServerImportGate(files)) {
    if (!existsSync('node_modules/electron/path.txt')) {
      console.error('[parse-guard] SKIPPED: Electron runtime is missing; run npm run verify:server-imports before publication.');
    } else {
      const serverImports = serverImportCheck();
      if (!serverImports.ok) {
        failures.push({
          file: 'src/server.js',
          reasons: [`src/server.js: Electron-as-Node import resolution failed —\n${serverImports.message}`],
        });
      } else {
        console.error(`[parse-guard] ${serverImports.message}`);
      }
    }
  }
  if (!failures.length) {
    console.error(`[parse-guard] OK — ${files.length} file(s) passed parse + smart-quote checks`);
    process.exit(0);
  }

  console.error('\n[parse-guard] COMMIT BLOCKED — fix the following before committing:\n');
  for (const f of failures) {
    for (const reason of f.reasons) {
      console.error('  ✗ ' + reason);
    }
  }
  console.error(
    '\n[parse-guard] These errors crash server boot with a SyntaxError. ' +
      'Fix them, or (developers only) bypass intentionally with `git commit --no-verify`.\n'
  );
  process.exit(1);
}

// Run as CLI only when invoked directly, not when imported by the runner.
const invokedDirectly =
  process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('precommit-parse-guard.mjs');
if (invokedDirectly) main();
