import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { protectedWrite } from '../src/protected-write.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const compactPath = path.join(root, 'COMPLETION_LOG.md');
const archivePath = path.join(root, 'COMPLETION_LOG.archive.md');

function parseCompactRows(markdown) {
  const rows = [];
  const rowPattern = /^\|\s*#([0-9]+[a-z]?)\s*\|\s*([^|]*)\|\s*([^|]*)\|\s*([^|]*)\|\s*([^|]*)\|/gim;
  let match;

  while ((match = rowPattern.exec(markdown)) !== null) {
    rows.push({
      promptNumber: match[1].trim(),
      status: match[2].trim(),
      description: match[3].trim(),
      commit: normalizeCommit(match[4]),
      date: match[5].trim(),
    });
  }

  return rows;
}

function normalizeCommit(value) {
  const commit = String(value || '').trim();
  if (!commit || commit.toLowerCase() === 'pending') {
    return 'unknown';
  }
  return commit;
}

function sortPromptNumbersDescending(a, b) {
  const aParts = splitPromptNumber(a.promptNumber);
  const bParts = splitPromptNumber(b.promptNumber);

  if (aParts.number !== bParts.number) {
    return bParts.number - aParts.number;
  }

  return bParts.suffix.localeCompare(aParts.suffix);
}

function splitPromptNumber(promptNumber) {
  const match = /^([0-9]+)([a-z]?)$/.exec(promptNumber);
  return {
    number: Number(match?.[1] || 0),
    suffix: match?.[2] || '',
  };
}

function statusLine(status) {
  if (status.includes('⚠')) {
    return '⚠️ Partial';
  }

  const emoji = status || '✅';
  return `${emoji} Shipped`;
}

function buildBlock(entry) {
  return [
    `## PROMPT #${entry.promptNumber} — ${entry.description}`,
    `**Status:** ${statusLine(entry.status)}`,
    `**Date:** ${entry.date}`,
    `**Commit:** ${entry.commit}`,
    '**Files changed:** (backfilled — see git log)',
    '**Queue Row ID:** (backfilled)',
    '**Runner:** (backfilled)',
    '**Model:** (backfilled)',
    '**Notes:** Backfilled from compact log. Original archive entry was not written by agent.',
    '',
    '---',
  ].join('\n');
}

const compactBefore = fs.readFileSync(compactPath, 'utf8');
const archiveBefore = fs.readFileSync(archivePath, 'utf8');
const first50Before = archiveBefore.split(/\r?\n/).slice(0, 50).join('\n');
const beforeCount = (archiveBefore.match(/^## PROMPT #[0-9]+[a-z]?\b/gm) || []).length;
const existingNumbers = new Set(
  [...archiveBefore.matchAll(/^## PROMPT #([0-9]+[a-z]?)\b/gm)].map((match) => match[1])
);

const compactRows = parseCompactRows(compactBefore);
const missingEntries = compactRows
  .filter((entry) => !existingNumbers.has(entry.promptNumber))
  .sort(sortPromptNumbersDescending);

if (missingEntries.length === 0) {
  console.log('Backfilled entries: 0');
  console.log(`Archive prompt count before: ${beforeCount}`);
  console.log(`Archive prompt count after: ${beforeCount}`);
  console.log('Existing archive entries unchanged: yes');
  process.exit(0);
}

const newPrefix = `${missingEntries.map(buildBlock).join('\n')}\n`;
const archiveAfter = `${newPrefix}${archiveBefore}`;
protectedWrite({
  path: archivePath,
  content: archiveAfter,
  classification: 'completion_log',
  override: { reason: 'backfill missing completion archive entries' },
});

const afterCount = (archiveAfter.match(/^## PROMPT #[0-9]+[a-z]?\b/gm) || []).length;
const firstExisting50After = archiveAfter
  .slice(newPrefix.length)
  .split(/\r?\n/)
  .slice(0, 50)
  .join('\n');
const existingArchiveEntriesUnchanged = first50Before === firstExisting50After && archiveAfter.endsWith(archiveBefore);

console.log(`Backfilled entries: ${missingEntries.length}`);
console.log(`Highest prompt added: #${missingEntries[0].promptNumber}`);
console.log(`Lowest prompt added: #${missingEntries[missingEntries.length - 1].promptNumber}`);
console.log(`Archive prompt count before: ${beforeCount}`);
console.log(`Archive prompt count after: ${afterCount}`);
console.log(`Expected archive prompt count after: ${beforeCount + missingEntries.length}`);
console.log(`Existing archive entries unchanged: ${existingArchiveEntriesUnchanged ? 'yes' : 'no'}`);
