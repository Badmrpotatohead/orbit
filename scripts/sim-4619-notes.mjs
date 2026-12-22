// Simulation script for #4619 — verify promptLookupByNumber resolves notes
// for orbit #4611, hereforit #1402, hereforit #1403
import Database from 'better-sqlite3';
import { homedir } from 'os';
import { join } from 'path';

const DB_PATH = join(homedir(), '.orbit', 'queue.db');
const db = new Database(DB_PATH, { readonly: true });

function _normalizePromptNum(s) {
  if (!s) return '';
  return String(s).toLowerCase().replace(/[a-z]+$/, '');
}

function parseMetaNotes(metadata) {
  if (!metadata) return null;
  let obj = null;
  try {
    obj = typeof metadata === 'string' ? JSON.parse(metadata) : (typeof metadata === 'object' ? metadata : null);
  } catch { obj = null; }
  if (!obj || typeof obj.notes !== 'string') return null;
  const n = obj.notes.trim();
  if (!n) return null;
  const placeholder =
    /did not produce a structured completion report/i.test(n)
    || /no run summary captured/i.test(n)
    || /PTY parked-completion safety-net/i.test(n);
  return placeholder ? null : n;
}

// Build promptLookupByNumber from DB
const rows = db.prepare(
  `SELECT id, project, prompt_number, metadata, completed_at FROM prompts WHERE status = 'completed' ORDER BY completed_at DESC LIMIT 500`
).all();

const promptLookupByNumber = new Map();
for (const row of rows) {
  if (row.prompt_number) {
    const key = `${row.project}:${_normalizePromptNum(String(row.prompt_number))}`;
    const arr = promptLookupByNumber.get(key);
    if (arr) arr.push(row); else promptLookupByNumber.set(key, [row]);
  }
}

// Test cases: [project, number, expectedNotesSubstring]
const cases = [
  ['orbit', '4611', null], // should find a non-null note
  ['hereforit', '1402', null],
  ['hereforit', '1403', null],
];

console.log('\n=== #4619 promptLookupByNumber simulation ===\n');
let allPass = true;
for (const [project, number, _] of cases) {
  const key = `${project}:${_normalizePromptNum(number)}`;
  const candidates = promptLookupByNumber.get(key) || [];
  const best = candidates.reduce((b, r) => (!b || r.completed_at > b.completed_at) ? r : b, null);
  const notes = best ? parseMetaNotes(best.metadata) : null;
  const pass = notes !== null && notes.length > 0;
  allPass = allPass && pass;
  console.log(`${pass ? '✅' : '❌'} ${project}:${number}`);
  console.log(`   candidates: ${candidates.length}, best id: ${best?.id ?? 'none'}`);
  console.log(`   notes: ${notes ? notes.slice(0, 120) : 'NULL'}`);
  console.log();
}

console.log(`\n=== Overall: ${allPass ? 'ALL PASS' : 'FAILURES DETECTED'} ===\n`);

// Also show raw DB metadata for these rows so we can verify
console.log('=== Raw DB metadata.notes for these rows ===');
for (const [project, number] of cases) {
  const row = db.prepare(
    `SELECT id, prompt_number, metadata FROM prompts WHERE project = ? AND prompt_number = ? AND status = 'completed' ORDER BY completed_at DESC LIMIT 1`
  ).get(project, number);
  if (!row) {
    console.log(`${project}:${number} — NOT FOUND in DB`);
    continue;
  }
  let meta = null;
  try { meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata; } catch {}
  console.log(`${project}:${number} (id=${row.id}) raw notes: ${meta?.notes?.slice(0, 120) ?? 'null'}`);
}

db.close();
