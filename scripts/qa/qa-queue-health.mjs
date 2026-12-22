// qa-queue-health.mjs — Orbit-specific QA script
// Detects prompts stuck in 'running' state for more than 30 minutes

import { homedir } from 'os';
import { join } from 'path';
import { existsSync } from 'fs';
import { DatabaseSync } from 'node:sqlite';

const checks = [];
const failed = [];

function check(name, condition, message) {
  const pass = condition();
  checks.push({ name, pass, message: pass ? 'OK' : message });
  if (!pass) failed.push({ name, message });
}

const dbPath = join(homedir(), '.orbit', 'queue.db');

if (!existsSync(dbPath)) {
  console.log(JSON.stringify({
    script: 'qa-queue-health',
    pass: true,
    checks: [],
    failed: [],
    skipped: true,
    notes: 'queue.db not found — skipping',
    duration_ms: 0,
  }));
  process.exit(0);
}

let db;
try {
  db = new DatabaseSync(dbPath, { readOnly: true });
} catch (err) {
  console.log(JSON.stringify({
    script: 'qa-queue-health',
    pass: false,
    checks: [],
    failed: [{ name: 'open queue.db', message: err.message }],
    skipped: false,
    environment_error: err.message,
    duration_ms: 0,
  }));
  process.exit(1);
}

let stuckRows = [];
check('no stuck running prompts (> 30 min)', () => {
  stuckRows = db.prepare(
    `SELECT id, content FROM prompts WHERE status = 'running' AND started_at < datetime('now', '-30 minutes')`
  ).all();
  return stuckRows.length === 0;
}, `${stuckRows.length} stuck prompt(s): IDs ${stuckRows.map(r => r.id).join(', ')}`);

// Re-run the check so the message has the populated stuckRows
if (checks.length > 0 && !checks[0].pass) {
  checks[0].message = `${stuckRows.length} stuck prompt(s): IDs ${stuckRows.map(r => r.id).join(', ')}`;
  failed[0].message = checks[0].message;
}

db.close();

const pass = failed.length === 0;
console.log(JSON.stringify({ script: 'qa-queue-health', pass, checks, failed, skipped: false, environment_error: null, duration_ms: 0 }));
process.exit(pass ? 0 : 1);
