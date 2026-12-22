#!/usr/bin/env node
// ============================================================
// migrate-external-entries.mjs
// ============================================================
// One-time migration: moves "Imported from git log [external]"
// entries from the main COMPLETION_LOG.md body into the
// External Changes table section at the bottom of each file.
//
// Safe to re-run — idempotent (skips entries already in table).
// Always creates a .bak backup before modifying anything.
//
// Exceptions (never moved to external table):
//   - BLC #185, commit 4c996cd — real prompt, notes were overwritten
//   - Orbit #505 with real notes (git cat-file guard) — keep in main
//     (only remove the duplicate #505 with "Imported from git log" notes)
//
// Usage:
//   node scripts/migrate-external-entries.mjs

import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { protectedWrite } from '../src/protected-write.js';

const EXTERNAL_DELIMITER = '<!-- ORBIT_EXTERNAL_CHANGES_START -->';
const EXTERNAL_NOTES_MARKER = 'Imported from git log — not run via Orbit queue [external].';

const EXTERNAL_TABLE_HEADER =
  `## External Changes\n` +
  `<!-- Commits that touched this project but were not queued via Orbit -->\n\n` +
  `| Commit | Description | Date | Source |\n` +
  `|--------|-------------|------|--------|\n`;

// ── Exceptions — never move to external table ──────────────────────────────
const KEEP_IN_MAIN = new Set([
  '4c996cd', // BLC #185 — real prompt with overwritten notes
]);

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Parse main entries (above delimiter) from COMPLETION_LOG.md content.
 * Returns array of { raw, number, commit, notes, isExternal }.
 * 'raw' is the full text of the entry block including trailing ---\n.
 */
function parseMainEntries(mainContent) {
  const entries = [];
  // Split into blocks by the heading regex
  const headingRe = /^(#{1,4}\s*(?:PROMPT\s*)?#(\d+[a-z]?)\s*[-—:]\s*[^\n]*)\n/gim;
  const separatorRe = /^---\s*$/m;

  const parts = mainContent.split(/(?=^#{1,4}\s*(?:PROMPT\s*)?#\d)/im);
  for (const part of parts) {
    const m = part.match(/^#{1,4}\s*(?:PROMPT\s*)?#(\d+[a-z]?)/i);
    if (!m) continue; // preamble (header, intro text)

    const number = m[1].toLowerCase();

    // Extract commit hash from **Commit:** line
    const commitM = part.match(/\*\*Commit:\*\*\s*([0-9a-f]{7,40})/i);
    const commit  = commitM ? commitM[1].trim().slice(0, 7) : null;

    // Extract date from **Date:** line
    const dateM = part.match(/\*\*Date:\*\*\s*(\d{4}-\d{2}-\d{2})/);
    const date  = dateM ? dateM[1] : null;

    // Extract notes from **Notes:** line (single line only — we need the marker)
    const notesM = part.match(/\*\*Notes:\*\*\s*(.*)/);
    const notes  = notesM ? notesM[1].trim() : '';

    // Extract description from heading
    const descM = part.match(/^#{1,4}\s*(?:PROMPT\s*)?#\d+[a-z]?\s*[-—:]\s*(.*)/im);
    const description = descM ? descM[1].trim() : `Prompt ${number}`;

    const isExternal = notes.startsWith(EXTERNAL_NOTES_MARKER.trim());

    entries.push({ raw: part, number, commit, date, notes, description, isExternal });
  }

  return entries;
}

/**
 * Read external table rows already present (by commit hash) to avoid duplication.
 */
function readExistingExternalCommits(logPath) {
  const known = new Set();
  try {
    const content = readFileSync(logPath, 'utf8');
    const delimIdx = content.indexOf(EXTERNAL_DELIMITER);
    if (delimIdx === -1) return known;
    const section = content.slice(delimIdx + EXTERNAL_DELIMITER.length);
    const rowRe = /^\|\s*([0-9a-f]{7,40})\s*\|/gm;
    let m;
    while ((m = rowRe.exec(section)) !== null) known.add(m[1].trim().slice(0, 7));
  } catch { /* ignore */ }
  return known;
}

/**
 * Rebuild the main log content from an array of entry objects,
 * preserving the original preamble (header + intro text).
 */
function rebuildMainContent(preamble, entries) {
  let out = preamble;
  for (const e of entries) {
    out += e.raw;
    // Ensure each entry ends with a blank line + --- separator if not already present
    if (!out.endsWith('\n\n---\n') && !out.endsWith('\n---\n')) {
      if (!out.endsWith('\n')) out += '\n';
      if (!out.endsWith('---\n')) out += '\n---\n';
    }
  }
  return out;
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const configPath = join(homedir(), '.orbit', 'config.json');
  if (!existsSync(configPath)) {
    console.error(`Config not found at ${configPath}`);
    process.exit(1);
  }

  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const projects = config.projects || {};

  let totalMoved = 0;
  let totalKept  = 0;
  let totalSkipped = 0;

  for (const [slug, project] of Object.entries(projects)) {
    const logPath = join(project.path || '', project.completion_log || 'COMPLETION_LOG.md');
    if (!existsSync(logPath)) {
      console.log(`[${slug}] No COMPLETION_LOG.md found — skipping`);
      continue;
    }

    const rawContent = readFileSync(logPath, 'utf8');

    // Determine main content (above delimiter) and external section
    const delimIdx = rawContent.indexOf(EXTERNAL_DELIMITER);
    const mainContent  = delimIdx === -1 ? rawContent : rawContent.slice(0, delimIdx);
    const externalSection = delimIdx === -1 ? '' : rawContent.slice(delimIdx);

    // Parse entries
    const entries = parseMainEntries(mainContent);
    const externalOnes = entries.filter(e => e.isExternal);

    if (externalOnes.length === 0) {
      console.log(`[${slug}] No external entries found — nothing to migrate`);
      continue;
    }

    // Create backup before making any changes
    const backupPath = logPath + '.bak';
    copyFileSync(logPath, backupPath);
    console.log(`[${slug}] Backup created: ${backupPath}`);

    const alreadyInTable = readExistingExternalCommits(logPath);

    // Identify which entries to move vs keep
    const toMove = [];
    const toKeep = [];

    // Track seen prompt numbers for duplicate handling (Orbit #505 case)
    const numberCount = {};
    for (const e of entries) {
      numberCount[e.number] = (numberCount[e.number] || 0) + 1;
    }

    for (const e of entries) {
      if (!e.isExternal) {
        toKeep.push(e);
        continue;
      }

      // Exception: commit hash in the hard KEEP_IN_MAIN list
      if (e.commit && KEEP_IN_MAIN.has(e.commit)) {
        console.log(`[${slug}] Keeping #${e.number} (${e.commit}) — in KEEP_IN_MAIN exception list`);
        toKeep.push(e);
        totalKept++;
        continue;
      }

      // Exception: if this prompt number has multiple entries and at least one
      // is real (non-external), only remove this external duplicate — the real one stays.
      // This handles Orbit #505: real entry stays, ghost removed.
      const sameNumber = entries.filter(x => x.number === e.number);
      const hasRealSibling = sameNumber.some(x => !x.isExternal);
      if (hasRealSibling) {
        // This IS the ghost entry — move it to external table
        console.log(`[${slug}] Moving ghost #${e.number} (${e.commit || 'no-hash'}) — real sibling exists in main log`);
      }

      // Already in external table (idempotency)
      if (e.commit && alreadyInTable.has(e.commit)) {
        console.log(`[${slug}] Skipping #${e.number} (${e.commit}) — already in external table`);
        totalSkipped++;
        continue;
      }

      toMove.push(e);
    }

    if (toMove.length === 0) {
      console.log(`[${slug}] All external entries already migrated — nothing to do`);
      continue;
    }

    // Extract preamble (everything before the first prompt heading)
    const preambleMatch = mainContent.match(/^([\s\S]*?)(?=^#{1,4}\s*(?:PROMPT\s*)?#\d)/im);
    const preamble = preambleMatch ? preambleMatch[1] : '';

    // Rebuild main content with only the "keep" entries
    let newMainContent = rebuildMainContent(preamble, toKeep);
    // Ensure file ends with a newline before the external section
    if (!newMainContent.endsWith('\n')) newMainContent += '\n';

    // Build new external section
    let newExternalSection = externalSection;
    if (!newExternalSection) {
      // Create external section from scratch
      newExternalSection = `\n${EXTERNAL_DELIMITER}\n${EXTERNAL_TABLE_HEADER}`;
    }

    // Append rows for moved entries
    const newRows = toMove.map(e => {
      const shortCommit = (e.commit || '').slice(0, 7) || '???????';
      const safeDesc    = (e.description || '').replace(/\|/g, '/').trim();
      const safeDate    = (e.date || '').slice(0, 10);
      return `| ${shortCommit} | ${safeDesc} | ${safeDate} | ${slug} |`;
    }).join('\n') + '\n';

    newExternalSection += newRows;

    // Write cleaned file
    protectedWrite({
      path: logPath,
      content: newMainContent + newExternalSection,
      classification: 'completion_log',
      allowedDroppedEntryKeys: toMove.map(entry => entry.number),
      override: { reason: 'move verified external completion entries to table' },
    });

    console.log(`[${slug}] Moved ${toMove.length} external entry(ies) to external table`);
    totalMoved += toMove.length;
  }

  console.log(`\nMigration complete:`);
  console.log(`  Moved to external table : ${totalMoved}`);
  console.log(`  Kept in main log        : ${totalKept}`);
  console.log(`  Already migrated        : ${totalSkipped}`);
}

main().catch(err => {
  console.error('Migration failed:', err);
  process.exit(1);
});
