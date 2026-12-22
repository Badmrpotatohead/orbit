#!/usr/bin/env node
/**
 * One-time cleanup script for COMPLETION_LOG.archive.md files.
 * Removes ❌ Failed / Cancelled entries and deduplicates shipped entries
 * (keeping only the latest occurrence per prompt number).
 *
 * Usage: node scripts/cleanup-archive.mjs [--dry-run]
 */

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { protectedWrite } from '../src/protected-write.js';

const DRY_RUN = process.argv.includes('--dry-run');

const PROJECTS = [
  { slug: 'orbit',       path: 'C:\\Sivants Projects\\orbit' },
  { slug: 'blc',         path: 'C:\\Sivants Projects\\BLC' },
  { slug: 'hereforit',   path: 'C:\\Sivants Projects\\HereForIt' },
  { slug: 'sivants-api', path: 'C:\\Sivants Projects\\sivants-api' },
  { slug: 'imagestudio', path: 'C:\\Sivants Projects\\Image Studio' },
];

const ARCHIVE_FILE = 'COMPLETION_LOG.archive.md';

// Split file content into individual entry blocks.
// The file uses `---` separator lines between entries.
// Returns array of raw string blocks (trimmed, non-empty).
function splitEntries(content) {
  // Normalise line endings
  const normalised = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  // Split on lines that are exactly `---` (optional surrounding whitespace)
  const parts = normalised.split(/\n[ \t]*---[ \t]*\n/);
  return parts.map(p => p.trim()).filter(p => p.length > 0);
}

// Extract prompt number from an entry block.
// Returns string like "1779" or null if not found.
function extractNumber(block) {
  const m = block.match(/^##\s+PROMPT\s+#(\S+)/m);
  return m ? m[1] : null;
}

// Extract status from an entry block.
// Returns the raw status string value or null if not found.
function extractStatus(block) {
  const m = block.match(/^\*\*Status:\*\*\s*(.+)$/m);
  return m ? m[1].trim() : null;
}

function isShipped(status) {
  return /✅\s*Shipped/.test(status);
}

function isFailed(status) {
  return /❌\s*Failed/.test(status);
}

function isCancelled(status) {
  return /Cancelled/i.test(status);
}

function processProject(slug, projectPath) {
  const archivePath = join(projectPath, ARCHIVE_FILE);

  if (!existsSync(archivePath)) {
    console.log(`[${slug}] Archive file not found — skipping.`);
    return;
  }

  let raw;
  try {
    raw = readFileSync(archivePath, 'utf8');
  } catch (err) {
    console.error(`[${slug}] ERROR: Cannot read archive file — ${err.message}. Skipping.`);
    return;
  }

  const blocks = splitEntries(raw);
  const totalIn = blocks.length;

  if (totalIn === 0) {
    console.log(`[${slug}] Archive parsed to 0 entries — not touching file.`);
    return;
  }

  let removedFailed = 0;
  let removedDupes = 0;
  let retained = 0;
  let warnings = 0;

  // Step 1: Filter out failed / cancelled entries.
  // Retain malformed entries (no number or no status) with a warning.
  const afterFilter = blocks.filter(block => {
    const num = extractNumber(block);
    const status = extractStatus(block);

    if (!num || !status) {
      console.warn(`[${slug}] WARNING: malformed entry (missing ${!num ? 'prompt number' : 'status'}) — retaining:\n  ${block.slice(0, 80).replace(/\n/g, ' ')}...`);
      warnings++;
      return true; // retain
    }

    if (isFailed(status) || isCancelled(status)) {
      removedFailed++;
      return false; // discard
    }

    return true;
  });

  // Step 2: Deduplicate shipped entries — keep only the last occurrence.
  // Non-shipped entries (⚠️ Partial, unknown, etc.) are never deduplicated.
  // We iterate forward and collect entries; for shipped ones we track the last
  // index seen per prompt number.
  const shippedLastIdx = new Map(); // promptNumber → index in afterFilter
  for (let i = 0; i < afterFilter.length; i++) {
    const block = afterFilter[i];
    const num = extractNumber(block);
    const status = extractStatus(block);
    if (num && status && isShipped(status)) {
      shippedLastIdx.set(num, i);
    }
  }

  const afterDedup = afterFilter.filter((block, i) => {
    const num = extractNumber(block);
    const status = extractStatus(block);
    if (num && status && isShipped(status)) {
      if (shippedLastIdx.get(num) !== i) {
        removedDupes++;
        return false; // discard earlier duplicate
      }
    }
    return true;
  });

  retained = afterDedup.length;

  // Guard: if we'd produce an empty file for a non-empty input, abort.
  if (retained === 0) {
    console.error(`[${slug}] ERROR: cleanup would produce an empty archive (${totalIn} input entries). Aborting — original file unchanged.`);
    return;
  }

  // Reconstruct file — entries separated by \n\n---\n\n, ending with a trailing newline.
  const output = afterDedup.join('\n\n---\n\n') + '\n';

  console.log(`[${slug}] ${totalIn} in → ${retained} kept  |  ${removedFailed} failed/cancelled removed, ${removedDupes} duplicates removed${warnings ? `, ${warnings} malformed retained` : ''}`);

  if (DRY_RUN) {
    console.log(`[${slug}] DRY RUN — no changes written.`);
    return;
  }

  const allowedDroppedEntryKeys = blocks
    .filter(block => !afterDedup.includes(block))
    .map(extractNumber)
    .filter(Boolean);
  try {
    // protectedWrite re-reads under the shared project lock and preserves any
    // sibling entries that arrived after this cleanup snapshot.
    const verify = splitEntries(output);
    if (verify.length !== retained) {
      throw new Error(`Verification failed: expected ${retained} entries, got ${verify.length}`);
    }
    protectedWrite({
      path: archivePath,
      content: output,
      classification: 'completion_log',
      allowedDroppedEntryKeys,
      override: { reason: 'deduplicate and remove failed completion archive entries' },
    });
    console.log(`[${slug}] ✅ Archive updated (${archivePath})`);
  } catch (err) {
    console.error(`[${slug}] ERROR during write: ${err.message} — original file unchanged.`);
  }
}

console.log(`Orbit archive cleanup — ${DRY_RUN ? 'DRY RUN' : 'LIVE'}\n`);

for (const { slug, path } of PROJECTS) {
  processProject(slug, path);
}

console.log('\nDone.');
