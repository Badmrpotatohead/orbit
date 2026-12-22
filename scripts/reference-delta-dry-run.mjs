import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createReferenceDeltaDryRunReport } from '../src/reference-delta.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const auditPath = join(root, 'context', 'audits', 'reference-delta-never-accepted.md');
const audit = readFileSync(auditPath, 'utf8');
const delta = readFileSync(join(root, 'context', 'core', 'orbit-reference-delta.md'), 'utf8');
const table = audit.match(/## Complete backfill pass[\s\S]*?\n\| Prompt\(s\) \| Missing capability \| UI location \|[\s\S]*?\n\n## Ready-to-queue fix prompt/)?.[0] || '';
const authoritativeRunTruth = { hasShippedWork: 'yes', commit: 'historical-fixture' };

const acceptedRows = table.split(/\r?\n/)
  .filter(line => /^\| #\d/.test(line))
  .map((line, index) => {
    const [promptCell, title] = line.split('|').slice(1, 3).map(value => value.trim());
    const promptNumber = promptCell.match(/#(\d+)/)?.[1] || String(index + 1);
    return {
      id: index + 1,
      prompt_number: promptNumber,
      content: `[Orbit] Prompt #${promptNumber} — ${title}`,
      report_summary: `Lets users access ${title}.`,
      runTruth: authoritativeRunTruth,
    };
  });

const rejectedRows = [
  ['Reference-delta live-writer audit', 'Reviews historical classifier outcomes.'],
  ['Settings redesign', 'Changes the existing Settings appearance.'],
  ['Fix completion card rendering', 'Restores an existing completion card.'],
  ['Queue plumbing', 'This is an internal-only refactor.'],
].map(([title, reportSummary], index) => ({
  id: acceptedRows.length + index + 1,
  prompt_number: String(9000 + index),
  content: `[Orbit] Prompt #${9000 + index} — ${title}`,
  report_summary: reportSummary,
  runTruth: authoritativeRunTruth,
}));

const report = createReferenceDeltaDryRunReport([...acceptedRows, ...rejectedRows]);
const missingBackfillPromptNumbers = acceptedRows
  .map(row => row.prompt_number)
  .filter(promptNumber => !new RegExp(`\\*\\*Status:\\*\\*\\s*Shipped\\s*\\(#${promptNumber}\\)`, 'i').test(delta));
const deltaTitles = [...delta.matchAll(/^###\s+(.+?)\s*$/gm)].map(match => match[1].trim().toLowerCase());
const duplicateDeltaTitles = [...new Set(deltaTitles.filter((title, index) => deltaTitles.indexOf(title) !== index))];
console.log(JSON.stringify({
  source: 'context/audits/reference-delta-never-accepted.md#complete-backfill-pass',
  backfillTableRows: acceptedRows.length,
  backfillEntriesPresent: acceptedRows.length - missingBackfillPromptNumbers.length,
  missingBackfillPromptNumbers,
  duplicateDeltaTitles,
  ...report,
}, null, 2));
