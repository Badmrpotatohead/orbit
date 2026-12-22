#!/usr/bin/env node
// scripts/precommit-scope-guard.mjs
//
// Pre-commit scope guard. Runs the eslint.config.mjs scope rules
// (no-undef / no-redeclare / no-use-before-define / no-shadow /
// block-scoped-var) against staged
// .js files under src/ and electron/, but only BLOCKS the commit on
// no-undef, no-redeclare, and no-use-before-define — out-of-scope references,
// duplicate declarations, and temporal-dead-zone reads. no-shadow (and
// block-scoped-var) stay warn-only: they are reported
// so authors see them, matching the report-only baseline `npm run lint`
// already tracks, but a file with 364 pre-existing no-shadow violations
// across the repo cannot suddenly block commits on the rule.
//
// Usage:
//   node scripts/precommit-scope-guard.mjs              # scan staged JS files
//   node scripts/precommit-scope-guard.mjs <file...>    # scan explicit files
//   node scripts/precommit-scope-guard.mjs --all         # scan every tracked scoped JS file
//
// Exit codes:
//   0  no blocking findings (warn-only findings do not affect the exit code)
//   1  at least one blocking scope finding on a staged file
//
// Honors --no-verify naturally: git skips the hook entirely, so this script is
// never invoked.

import { spawnSync } from '../src/managed-child-process.js';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { findApolloUndefinedCalls } from './check-duplicate-top-level-functions.mjs';

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Only these rules block the commit. Everything else eslint.config.mjs's
// scopeRules turns up (no-shadow, block-scoped-var) is reported but never
// fails the hook — see file header.
const BLOCKING_RULES = new Set(['no-undef', 'no-redeclare', 'no-use-before-define']);

const SCOPE_DIR_RE = /^(?:src|electron)\//;
const JS_EXT_RE = /\.js$/i;

function isScopedJs(file) {
  const norm = file.replace(/\\/g, '/');
  if (!JS_EXT_RE.test(norm)) return false;
  if (norm.includes('node_modules/')) return false;
  return SCOPE_DIR_RE.test(norm);
}

/** Files staged for commit (Added / Copied / Modified), filtered to scoped JS. */
function stagedScopedJsFiles() {
  const res = spawnSync(
    'git',
    ['diff', '--cached', '--name-only', '--diff-filter=ACM'],
    { cwd: REPO_ROOT, encoding: 'utf8', ...(process.platform === 'win32' && { windowsHide: true }) }
  );
  if (res.status !== 0) {
    const err = (res.stderr || '').trim() || `git exited ${res.status}`;
    throw new Error(`Unable to list staged files: ${err}`);
  }
  return (res.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .filter(isScopedJs);
}

function allScopedJsFiles() {
  const res = spawnSync(
    'git',
    ['ls-files', 'src/**/*.js', 'electron/**/*.js', 'src/*.js', 'electron/*.js'],
    { cwd: REPO_ROOT, encoding: 'utf8', ...(process.platform === 'win32' && { windowsHide: true }) }
  );
  if (res.status !== 0) throw new Error((res.stderr || '').trim() || `git exited ${res.status}`);
  return (res.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(isScopedJs);
}

/**
 * Lint a list of repo-relative files. Returns { blocking: [...], warnings: [...] },
 * each an array of { file, line, column, ruleId, message }.
 */
export async function lintFiles(files) {
  const blocking = [];
  const warnings = [];
  const existing = files.filter((file) => existsSync(path.join(REPO_ROOT, file)));
  if (!existing.length) return { blocking, warnings };

  const eslint = new ESLint({ cwd: REPO_ROOT, errorOnUnmatchedPattern: false });
  const results = await eslint.lintFiles(existing.map((file) => path.join(REPO_ROOT, file)));

  for (const result of results) {
    const relFile = path.relative(REPO_ROOT, result.filePath).replace(/\\/g, '/');
    for (const message of result.messages) {
      const entry = {
        file: relFile,
        line: message.line,
        column: message.column,
        ruleId: message.ruleId ?? (message.fatal ? 'fatal-parse-error' : 'unknown'),
        message: message.message,
      };
      if (BLOCKING_RULES.has(entry.ruleId)) blocking.push(entry);
      else warnings.push(entry);
    }
  }
  return { blocking, warnings };
}

function formatEntry(entry) {
  return `${entry.file}:${entry.line}:${entry.column}: [${entry.ruleId}] ${entry.message}`;
}

export function partitionBlockingFindings(rawBlocking, baselineCounts = {}) {
  const remainingCounts = { ...baselineCounts };
  const blocking = [];
  const baselined = [];
  for (const entry of rawBlocking) {
    const m = entry.message.match(/'([^']+)'/);
    const key = `${entry.file}|${entry.ruleId}|${m ? m[1] : 'unknown'}`;
    if (remainingCounts[key] > 0) {
      remainingCounts[key] -= 1;
      baselined.push(entry);
    } else {
      blocking.push(entry);
    }
  }
  return { blocking, baselined };
}

async function main() {
  const argv = process.argv.slice(2);
  let files;
  try {
    files = argv.includes('--all') ? allScopedJsFiles() : argv.length ? argv.filter(isScopedJs) : stagedScopedJsFiles();
  } catch (err) {
    console.error(`[scope-guard] ${err.message}`);
    process.exit(1);
  }

  let apolloScope;
  try {
    apolloScope = findApolloUndefinedCalls();
  } catch (err) {
    console.error(`[apollo-scope] ${err.message}`);
    process.exit(1);
  }

  if (apolloScope.skipped.length) {
    for (const note of apolloScope.skipped) console.error(`[apollo-scope] NOTE: skipped ${note}`);
  }
  if (apolloScope.parseErrors.length) {
    console.error('\n[apollo-scope] COMMIT BLOCKED — could not parse a dashboard classic-script unit:');
    for (const error of apolloScope.parseErrors) console.error(`  ✗ ${error.label}: ${error.message}`);
    process.exit(1);
  }
  if (apolloScope.findings.length) {
    console.error('\n[apollo-scope] COMMIT BLOCKED — Apollo startup calls undefined functions in the shared classic scope:\n');
    for (const finding of apolloScope.findings) {
      console.error(`  ✗ ${finding.file}:${finding.line}:${finding.column}: ${finding.function}() calls ${finding.name}()`);
    }
    process.exit(1);
  }

  if (!files.length) {
    // Nothing under src/ or electron/ to check — the Apollo classic-scope
    // check above still protects commits that only touch dashboard.html.
    process.exit(0);
  }

  const { blocking: rawBlocking, warnings } = await lintFiles(files);

  // Baseline-aware blocking: scope-guard-baseline.json carries the counts of
  // PRE-EXISTING blocking findings (keyed file|rule|symbol).
  // Findings within baseline counts are reported but do not block — otherwise
  // any commit touching src/server.js or electron/main.js inherits their
  // legacy findings and can never land (this stalled cleanup prompt #6074).
  // The baseline shrinks as findings are fixed (#6079); NEW findings always block.
  let baselineCounts = {};
  const baselinePath = path.join(REPO_ROOT, 'scope-guard-baseline.json');
  try {
    if (existsSync(baselinePath)) {
      const parsed = JSON.parse(await import('node:fs').then(fs => fs.promises.readFile(baselinePath, 'utf8')));
      if (parsed && typeof parsed.counts === 'object') baselineCounts = { ...parsed.counts };
    }
  } catch { /* unreadable baseline = strict mode */ }
  const { blocking, baselined } = partitionBlockingFindings(rawBlocking, baselineCounts);

  if (warnings.length) {
    console.error(`\n[scope-guard] ${warnings.length} warn-only finding(s) (no-shadow / block-scoped-var — not blocking):`);
    for (const entry of warnings) console.error('  ! ' + formatEntry(entry));
  }
  if (baselined.length) {
    console.error(`\n[scope-guard] ${baselined.length} baselined pre-existing finding(s) (tracked in scope-guard-baseline.json — not blocking):`);
    for (const entry of baselined) console.error('  ~ ' + formatEntry(entry));
  }

  if (!blocking.length) {
    console.error(`\n[scope-guard] OK — ${files.length} file(s) checked, no new blocking scope findings`);
    process.exit(0);
  }

  console.error('\n[scope-guard] COMMIT BLOCKED — fix the following before committing:\n');
  for (const entry of blocking) console.error('  ✗ ' + formatEntry(entry));
  console.error(
    '\n[scope-guard] no-undef / no-redeclare / no-use-before-define catch out-of-scope ' +
      'references, duplicate declarations, and temporal-dead-zone reads. ' +
      'Fix them, or (developers only) bypass intentionally with `git commit --no-verify`.\n'
  );
  process.exit(1);
}

// Run as CLI only when invoked directly, not when imported.
const invokedDirectly =
  process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('precommit-scope-guard.mjs');
if (invokedDirectly) await main();
