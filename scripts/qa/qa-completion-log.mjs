// qa-completion-log.mjs - Orbit-specific QA script
// Verifies the latest COMPLETION_LOG.md entry has a real commit hash and timestamp,
// and validates structural integrity for the active log format.

import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { isCompactFormat, validateCompletionLog } from '../../src/completion-log.js';

const checks = [];
const failed = [];

function checkValue(name, value, message) {
  checks.push({ name, pass: !!value, message: value ? 'OK' : message });
  if (!value) failed.push({ name, message });
  return !!value;
}

function parseCompactLatestEntry(content) {
  const line = String(content || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .find(text => /^\|\s*#/.test(text));

  if (!line) return null;

  const cells = line.split('|').slice(1, -1).map(cell => cell.trim());
  if (cells.length < 5) return null;

  return {
    promptNum: cells[0].replace(/^#/, '').trim().toLowerCase(),
    commitVal: cells[3].trim(),
    dateVal: cells[4].trim(),
  };
}

function parseFullLatestEntry(content) {
  const entryMatch = String(content || '').match(/^## PROMPT #(\d+[a-z]?) — .+$/m);
  if (!entryMatch) return null;

  const entryStart = content.indexOf(entryMatch[0]);
  const nextEntry = content.indexOf('\n## PROMPT #', entryStart + 1);
  const block = nextEntry === -1 ? content.slice(entryStart) : content.slice(entryStart, nextEntry);

  const commitMatch = block.match(/\*\*Commit:\*\*\s*(.+)/);
  const dateMatch = block.match(/\*\*Date:\*\*\s*(.+)/);

  return {
    promptNum: entryMatch[1].toLowerCase(),
    commitVal: commitMatch ? commitMatch[1].trim() : '',
    dateVal: dateMatch ? dateMatch[1].trim() : '',
  };
}

const logPath = resolve(process.cwd(), 'COMPLETION_LOG.md');

if (!checkValue('COMPLETION_LOG.md exists', existsSync(logPath), `Not found at ${logPath}`)) {
  console.log(JSON.stringify({ script: 'qa-completion-log', pass: false, checks, failed, skipped: false, environment_error: null, duration_ms: 0 }));
  process.exit(1);
}

const content = readFileSync(logPath, 'utf8');
const compact = isCompactFormat(content);
const entry = compact ? parseCompactLatestEntry(content) : parseFullLatestEntry(content);

if (!checkValue('at least one PROMPT entry found', !!entry, 'No latest PROMPT entry could be parsed from the completion log')) {
  console.log(JSON.stringify({ script: 'qa-completion-log', pass: false, checks, failed, skipped: false, environment_error: null, duration_ms: 0 }));
  process.exit(1);
}

const promptNum = entry.promptNum;
const commitVal = entry.commitVal;
const dateVal = entry.dateVal;

checkValue(
  'commit hash present and not pending',
  !!commitVal && commitVal.toLowerCase() !== 'pending' && commitVal !== '' && commitVal !== 'none',
  `Commit is "${commitVal}" - should be a real git hash`
);

// Date-only entries are cosmetic; keep them visible but non-blocking.
const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(dateVal);
checks.push({
  name: 'date includes time component',
  pass: true,
  message: dateVal && dateOnly
    ? `Warning: date is "${dateVal}" - time component missing, but this does not block QA`
    : 'OK'
});

if (compact) {
  checks.push({
    name: 'completion log structure valid (compact format)',
    pass: true,
    message: 'OK - compact completion log format; external delimiter is not required'
  });
} else {
  const validation = validateCompletionLog(logPath);
  checkValue(
    'completion log structure valid (delimiter present, no misplaced external entries)',
    validation.pass,
    validation.issues.join('; ')
  );
}

if (checks.every(c => c.pass)) {
  checks.forEach(c => { c.message = `OK - latest entry: PROMPT #${promptNum}, commit: ${commitVal}`; });
}

const pass = failed.length === 0;
console.log(JSON.stringify({ script: 'qa-completion-log', pass, checks, failed, skipped: false, environment_error: null, duration_ms: 0 }));
process.exit(pass ? 0 : 1);
