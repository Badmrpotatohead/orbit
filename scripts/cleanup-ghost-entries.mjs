#!/usr/bin/env node
/**
 * cleanup-ghost-entries.mjs
 *
 * Scans every project's COMPLETION_LOG.md and removes entries that were
 * auto-imported by the external-sync system ("Imported from git log [external]")
 * but whose commit hash doesn't touch any files in that project's directory.
 *
 * Safety rules:
 *  - If any git command fails → DEFAULT TO KEEP, never delete on uncertainty
 *  - If COMPLETION_LOG.md is missing or empty → skip gracefully
 *  - On fs write error → abort that project, log error, do NOT leave partial file
 *  - Real entries with non-generic notes are never touched
 *
 * Usage: node scripts/cleanup-ghost-entries.mjs
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { protectedWrite } from '../src/protected-write.js';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from '../src/managed-child-process.js';

// ── Config ────────────────────────────────────────────────────────────────────

const CONFIG_PATH = join(homedir(), '.orbit', 'config.json');

// The exact notes text written by buildEntry in external-sync.js
const GHOST_NOTES_MARKER = 'Imported from git log — not run via Orbit queue [external].';

/** Normalize CRLF → LF so regexes work cross-platform. */
function normalizeLF(str) { return str.replace(/\r\n/g, '\n'); }

// ── Helpers ───────────────────────────────────────────────────────────────────

function normPath(p) {
  return (p || '').replace(/\\/g, '/').replace(/\/$/, '');
}

function git(args, cwd) {
  try {
    const r = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 8000,
      ...(process.platform === 'win32' && { windowsHide: true }),
    });
    if (r.status !== 0 || r.error) return null;
    return r.stdout.trim();
  } catch { return null; }
}

/** Returns git root for projectPath, normalized to forward slashes, or null. */
function getGitRoot(projectPath) {
  const out = git(['rev-parse', '--show-toplevel'], projectPath);
  return out ? normPath(out) : null;
}

/**
 * Returns the relative prefix of projectPath within gitRoot.
 *   e.g. gitRoot="C:/Sivants Projects", projectPath="C:/Sivants Projects/BLC" → "BLC/"
 *   e.g. project IS the root → ""
 *   e.g. not under root → null
 * Comparison is case-insensitive to handle Windows path capitalisation differences.
 * The returned prefix uses the actual casing from normProj so it matches git output.
 */
function getDirPrefix(gitRoot, projectPath) {
  const normRoot = normPath(gitRoot);
  const normProj = normPath(projectPath);
  const rootLower = normRoot.toLowerCase();
  const projLower = normProj.toLowerCase();
  if (projLower === rootLower) return '';
  if (projLower.startsWith(rootLower + '/')) {
    // Preserve actual casing so startsWith checks on git output work correctly
    return normProj.slice(normRoot.length + 1) + '/';
  }
  return null;
}

/**
 * Get files changed by a commit, relative to git root (forward slashes).
 * Returns null if command fails.
 */
function getChangedFiles(gitRoot, hash) {
  const out = git(['diff-tree', '--no-commit-id', '--name-only', '-r', hash], gitRoot);
  if (out === null) return null;
  return out.split('\n').filter(Boolean).map(f => f.replace(/\\/g, '/'));
}

/**
 * Parse entries from COMPLETION_LOG.md content.
 * Returns array of { number, notes, start, end, fullMatch } for entries whose
 * notes exactly match GHOST_NOTES_MARKER.
 *
 * Matches the exact format written by buildEntry in external-sync.js:
 *   ## PROMPT #NNN — Description\n
 *   **Status:** ...\n
 *   **Date:** ...\n
 *   **Commit:** <hash>\n
 *   **Files changed:** ...\n
 *   **Notes:** Imported from git log ... [external].\n
 *   \n
 *   ---\n
 */
// After normalizeLF the file uses \n only.
// Optional **Model:** line can appear between **Files changed:** and **Notes:**,
// or between **Commit:** and **Files changed:** (newer format added Model earlier).
const EXTERNAL_ENTRY_RE =
  /## PROMPT #(\d+[a-z]?) — [^\n]*\n\*\*Status:\*\*[^\n]*\n\*\*Date:\*\*[^\n]*\n\*\*Commit:\*\*[ \t]+([a-f0-9]{7,40})[ \t]*\n(?:\*\*Model:\*\*[^\n]*\n)?\*\*Files changed:\*\*[^\n]*\n(?:\*\*Model:\*\*[^\n]*\n)?\*\*Notes:\*\*[^\n]*\[external\][^\n]*\n\n---\n/gi;

function findGhostEntries(content) {
  const entries = [];
  let m;
  EXTERNAL_ENTRY_RE.lastIndex = 0;
  while ((m = EXTERNAL_ENTRY_RE.exec(content)) !== null) {
    entries.push({
      number: m[1],
      hash: m[2],
      start: m.index,
      end: m.index + m[0].length,
      fullMatch: m[0],
    });
  }
  return entries;
}

// ── Main ──────────────────────────────────────────────────────────────────────

if (!existsSync(CONFIG_PATH)) {
  console.error(`Config not found: ${CONFIG_PATH}`);
  process.exit(1);
}

let config;
try {
  config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
} catch (e) {
  console.error(`Failed to parse config: ${e.message}`);
  process.exit(1);
}

const projects = config?.projects || {};
const projectEntries = Object.entries(projects);

if (projectEntries.length === 0) {
  console.log('No projects in config — nothing to do.');
  process.exit(0);
}

let totalRemoved = 0;
let totalKept = 0;

for (const [slug, project] of projectEntries) {
  const projectPath = project?.path;
  if (!projectPath) {
    console.log(`[${slug}] SKIP — no path in config`);
    continue;
  }

  const resolvedPath = resolve(projectPath);
  if (!existsSync(resolvedPath)) {
    console.log(`[${slug}] SKIP — path not found: ${resolvedPath}`);
    continue;
  }

  const logFile = project.completion_log || 'COMPLETION_LOG.md';
  const logPath = join(resolvedPath, logFile);

  if (!existsSync(logPath)) {
    console.log(`[${slug}] SKIP — no COMPLETION_LOG.md`);
    continue;
  }

  let rawContent;
  try {
    rawContent = readFileSync(logPath, 'utf8');
  } catch (e) {
    console.log(`[${slug}] SKIP — could not read log: ${e.message}`);
    continue;
  }

  if (!rawContent.trim()) {
    console.log(`[${slug}] SKIP — COMPLETION_LOG.md is empty`);
    continue;
  }

  // Normalize line endings so the regex works on both CRLF and LF files
  const content = normalizeLF(rawContent);
  const candidates = findGhostEntries(content);
  if (candidates.length === 0) {
    console.log(`[${slug}] OK — no external entries found`);
    continue;
  }

  console.log(`\n[${slug}] Found ${candidates.length} external entry(ies) to check`);

  // Determine git root + dir prefix — needed to validate which files are in scope
  const gitRoot = getGitRoot(resolvedPath);
  if (!gitRoot) {
    console.log(`[${slug}]   ⚠ KEEP ALL — not a git repo (can't verify commits)`);
    totalKept += candidates.length;
    continue;
  }

  const dirPrefix = getDirPrefix(gitRoot, resolvedPath);
  if (dirPrefix === null) {
    console.log(`[${slug}]   ⚠ KEEP ALL — project path not under git root`);
    totalKept += candidates.length;
    continue;
  }

  const toRemove = []; // { start, end, number, hash, reason }
  const toKeep   = []; // { number, hash, reason }

  for (const entry of candidates) {
    const { number, hash } = entry;
    const changedFiles = getChangedFiles(gitRoot, hash);

    if (changedFiles === null) {
      toKeep.push({ number, hash, reason: 'git diff-tree failed — defaulting to KEEP' });
      continue;
    }

    if (changedFiles.length === 0) {
      // Empty file list could mean an empty commit or root-level operation.
      // Default to KEEP to be safe.
      toKeep.push({ number, hash, reason: 'no files listed in commit — defaulting to KEEP' });
      continue;
    }

    // dirPrefix === '' means project IS the git root — all commits touch it.
    // Use case-insensitive comparison for Windows filesystem compatibility.
    const prefixLower = dirPrefix.toLowerCase();
    const touchesProject =
      dirPrefix === '' || changedFiles.some(f => f.toLowerCase().startsWith(prefixLower));

    if (touchesProject) {
      toKeep.push({ number, hash, reason: `commit touches ${dirPrefix || '(root)'}` });
    } else {
      toRemove.push({ ...entry, reason: `no files under ${dirPrefix}` });
    }
  }

  // Print plan
  for (const k of toKeep) {
    console.log(`[${slug}]   KEEP   #${k.number} (${k.hash.slice(0, 7)}) — ${k.reason}`);
  }
  for (const r of toRemove) {
    console.log(`[${slug}]   REMOVE #${r.number} (${r.hash.slice(0, 7)}) — ${r.reason}`);
  }

  totalKept += toKeep.length;

  if (toRemove.length === 0) {
    console.log(`[${slug}]   Nothing to remove.`);
    continue;
  }

  // Remove entries in reverse order so indices stay valid
  toRemove.sort((a, b) => b.start - a.start);
  let updated = content;
  for (const { start, end } of toRemove) {
    updated = updated.slice(0, start) + updated.slice(end);
  }

  // Write back — abort on error, never leave a partial file
  try {
    protectedWrite({
      path: logPath,
      content: updated,
      classification: 'completion_log',
      allowedDroppedEntryKeys: toRemove.map(entry => entry.number),
      override: { reason: 'remove verified cross-project ghost completion entries' },
    });
    console.log(`[${slug}]   ✅ Removed ${toRemove.length} ghost entry(ies) from ${logFile}`);
    totalRemoved += toRemove.length;
  } catch (e) {
    console.error(`[${slug}]   ❌ WRITE ERROR — aborting: ${e.message}`);
    console.error(`[${slug}]   File NOT modified. Fix the error and re-run.`);
  }
}

console.log(`\n══════════════════════════════════════════`);
console.log(`Cleanup complete — removed: ${totalRemoved}, kept: ${totalKept}`);
console.log(`══════════════════════════════════════════`);
