#!/usr/bin/env node
/**
 * Deduplicates completion log entries across all active Orbit-managed projects.
 *
 * Duplicate definition: same prompt number AND same commit hash.
 * Same prompt number with different commit hashes = legitimate retries — kept.
 *
 * Usage: node scripts/dedup-all-logs.mjs
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { execSync } from '../src/managed-child-process.js';
import { protectedWrite, __protectedWriteInternals } from '../src/protected-write.js';

const { withCompletionLogLock, completionEntryKeys } = __protectedWriteInternals;

const PROJECTS = [
  { slug: 'orbit',       path: 'C:/Sivants Projects/orbit' },
  { slug: 'blc',         path: 'C:/Sivants Projects/BLC' },
  { slug: 'hereforit',   path: 'C:/Sivants Projects/HereForIt' },
  { slug: 'sivants-api', path: 'C:/Sivants Projects/sivants-api' },
  { slug: 'imagestudio', path: 'C:/Sivants Projects/Image Studio' },
];

// ── helpers ──────────────────────────────────────────────────────────────────

function detectLineEnding(content) {
  return content.includes('\r\n') ? '\r\n' : '\n';
}

/**
 * Extract (promptNum, commit) from a compact-log pipe-delimited row.
 * Format: | #N | status | description | commit | date |
 * Commit is always at parts[parts.length - 3] (robust against pipes in description).
 */
function parseCompactRow(line) {
  if (!/^\|\s*#[\w]+\s*\|/.test(line)) return null;
  const parts = line.split('|');
  if (parts.length < 6) return null;
  const promptNum = parts[1].trim();
  const commit    = parts[parts.length - 3].trim();
  return { promptNum, commit };
}

/**
 * Extract (promptNum, commit) from an archive markdown section.
 * Section starts with ## PROMPT #N; commit is on the **Commit:** line.
 */
function parseArchiveSection(section) {
  const hm = section.match(/^## PROMPT #([\w]+)/m);
  if (!hm) return null;
  const promptNum = hm[1];
  const cm = section.match(/\*\*Commit:\*\*\s*([^\r\n]+)/);
  const commit = cm ? cm[1].trim() : 'UNKNOWN';
  return { promptNum, commit };
}

// ── compact log dedup ─────────────────────────────────────────────────────────

function deduplicateCompact(content) {
  const le    = detectLineEnding(content);
  const lines = content.split(le);

  // Build index: key → [lineIndices]
  const groups = new Map();
  for (let i = 0; i < lines.length; i++) {
    const parsed = parseCompactRow(lines[i]);
    if (!parsed) continue;
    const key = `${parsed.promptNum}::${parsed.commit}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  }

  // For each group with duplicates, keep only the last occurrence
  const toRemove = new Set();
  let removed = 0;
  for (const indices of groups.values()) {
    if (indices.length > 1) {
      for (let i = 0; i < indices.length - 1; i++) {
        toRemove.add(indices[i]);
        removed++;
      }
    }
  }

  if (removed === 0) return { content, removed: 0 };

  // Safety: every promptNum that had rows must still have ≥ 1 row
  const promptBefore = new Map();
  const promptAfter  = new Map();
  for (let i = 0; i < lines.length; i++) {
    const parsed = parseCompactRow(lines[i]);
    if (!parsed) continue;
    promptBefore.set(parsed.promptNum, (promptBefore.get(parsed.promptNum) ?? 0) + 1);
    if (!toRemove.has(i)) {
      promptAfter.set(parsed.promptNum, (promptAfter.get(parsed.promptNum) ?? 0) + 1);
    }
  }
  for (const [num, before] of promptBefore) {
    if (before > 0 && (promptAfter.get(num) ?? 0) === 0) {
      throw new Error(`ABORT: prompt ${num} would have 0 rows after dedup`);
    }
  }

  const out = lines.filter((_, i) => !toRemove.has(i)).join(le);
  if (out.trim() === '') throw new Error('ABORT: compact output would be empty');
  return { content: out, removed };
}

// ── archive log dedup ─────────────────────────────────────────────────────────

function deduplicateArchive(content) {
  const le = detectLineEnding(content);

  // Normalize to LF for splitting; restore original line ending afterwards
  const normalized = content.replace(/\r\n/g, '\n');
  const sections   = normalized.split('\n---\n');

  if (sections.length === 0) throw new Error('ABORT: archive has 0 sections');

  // Build index: key → [sectionIndices] — only for PROMPT sections
  const groups = new Map();
  for (let i = 0; i < sections.length; i++) {
    const parsed = parseArchiveSection(sections[i]);
    if (!parsed) continue;
    const key = `${parsed.promptNum}::${parsed.commit}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  }

  // Keep only the last occurrence of each duplicate (promptNum, commit) group
  const toRemove = new Set();
  let removed = 0;
  for (const indices of groups.values()) {
    if (indices.length > 1) {
      for (let i = 0; i < indices.length - 1; i++) {
        toRemove.add(indices[i]);
        removed++;
      }
    }
  }

  if (removed === 0) return { content, removed: 0 };

  const remaining = sections.filter((_, i) => !toRemove.has(i));
  if (remaining.length === 0) throw new Error('ABORT: archive section count would be 0 after dedup');

  let out = remaining.join('\n---\n');
  if (le === '\r\n') out = out.replace(/\n/g, '\r\n');
  if (out.trim() === '') throw new Error('ABORT: archive output would be empty');

  return { content: out, removed };
}

// ── per-project processing ────────────────────────────────────────────────────

function processProject(slug, projectPath) {
  console.log(`\n=== ${slug} (${projectPath}) ===`);

  const compactPath = `${projectPath}/COMPLETION_LOG.md`;
  const archivePath = `${projectPath}/COMPLETION_LOG.archive.md`;

  if (!existsSync(compactPath)) {
    console.log(`  ABORT: COMPLETION_LOG.md not found — skipping`);
    return { skipped: true };
  }
  if (!existsSync(archivePath)) {
    console.log(`  ABORT: COMPLETION_LOG.archive.md not found — skipping`);
    return { skipped: true };
  }

  let compactResult, archiveResult;
  try {
    compactResult = deduplicateCompact(readFileSync(compactPath, 'utf8'));
    archiveResult = deduplicateArchive(readFileSync(archivePath, 'utf8'));
  } catch (err) {
    console.log(`  ${err.message}`);
    return { skipped: true, error: err.message };
  }

  if (compactResult.removed === 0 && archiveResult.removed === 0) {
    console.log(`  CLEAN — no duplicates found`);
    return { clean: true };
  }

  withCompletionLogLock(compactPath, () => {
    const compactKeys = completionEntryKeys(readFileSync(compactPath, 'utf8'));
    const compactCandidateKeys = completionEntryKeys(compactResult.content);
    const archiveKeys = completionEntryKeys(readFileSync(archivePath, 'utf8'));
    const archiveCandidateKeys = completionEntryKeys(archiveResult.content);
    protectedWrite({
      path: compactPath,
      content: compactResult.content,
      classification: 'completion_log',
      allowedDroppedEntryKeys: [...compactKeys].filter(key => !compactCandidateKeys.has(key)),
      override: { reason: 'deduplicate completion log index under project lock' },
    });
    protectedWrite({
      path: archivePath,
      content: archiveResult.content,
      classification: 'completion_log',
      allowedDroppedEntryKeys: [...archiveKeys].filter(key => !archiveCandidateKeys.has(key)),
      override: { reason: 'deduplicate completion log archive under project lock' },
    });
  });

  console.log(`  compact: ${compactResult.removed} rows removed`);
  console.log(`  archive: ${archiveResult.removed} sections removed`);

  try {
    execSync(`git -C "${projectPath}" add COMPLETION_LOG.md COMPLETION_LOG.archive.md`, { stdio: 'pipe' });
    execSync(
      `git -C "${projectPath}" commit -m "chore: deduplicate completion logs [orbit-auto]"`,
      { stdio: 'inherit' },
    );
    console.log(`  Committed.`);
  } catch (err) {
    console.log(`  git commit failed: ${err.stderr?.toString().trim() ?? err.message}`);
  }

  return { compactRemoved: compactResult.removed, archiveRemoved: archiveResult.removed };
}

// ── verification ──────────────────────────────────────────────────────────────

function verifyProject(slug, projectPath) {
  const compactPath = `${projectPath}/COMPLETION_LOG.md`;
  if (!existsSync(compactPath)) return 'SKIP (no compact log)';
  try {
    const content = readFileSync(compactPath, 'utf8');
    const rows  = content.split('\n').filter(l => /^\|\s*#/.test(l));
    const nums  = rows.map(r => r.match(/#([\w]+)/)?.[1]).filter(Boolean);
    // Check for same (num, commit) pairs still appearing more than once
    const combos = rows.map(r => {
      const parts = r.split('|');
      const num    = parts[1]?.trim() ?? '';
      const commit = parts[parts.length - 3]?.trim() ?? '';
      return `${num}::${commit}`;
    });
    const dupCombos = combos.filter((c, i) => combos.indexOf(c) !== i);
    if (dupCombos.length === 0) return 'CLEAN';
    return `DUPES (same num+commit): ${[...new Set(dupCombos)].join(', ')}`;
  } catch (e) {
    return `error: ${e.message}`;
  }
}

// ── main ──────────────────────────────────────────────────────────────────────

console.log('=== Orbit completion-log deduplicator ===');
for (const { slug, path: projectPath } of PROJECTS) {
  processProject(slug, projectPath);
}

console.log('\n=== Verification ===');
for (const { slug, path: projectPath } of PROJECTS) {
  console.log(`  ${slug}: ${verifyProject(slug, projectPath)}`);
}
console.log('\nDone.');
