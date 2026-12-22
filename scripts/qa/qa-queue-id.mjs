// qa-queue-id.mjs — Orbit-specific QA script
// Verifies every Pipeline feed entry has a numeric queueRowId (SQLite row ID)

const PORT = process.env.ORBIT_PORT || 4853;
const BASE = `http://localhost:${PORT}`;

const checks = [];
const failed = [];

function check(name, pass, message) {
  checks.push({ name, pass, message: pass ? 'OK' : message });
  if (!pass) failed.push({ name, message });
  return pass;
}

let res, data;
try {
  res = await fetch(`${BASE}/agent/pipeline?days=30`);
  data = await res.json();
} catch (err) {
  check('pipeline feed reachable', false, `Cannot reach ${BASE}/agent/pipeline: ${err.message}`);
  console.log(JSON.stringify({ script: 'qa-queue-id', pass: false, checks, failed, skipped: false, environment_error: err.message, duration_ms: 0 }));
  process.exit(1);
}

check('response status 200', res.status === 200, `Expected 200, got ${res.status}`);

const items = Array.isArray(data) ? data : [];
check('pipeline feed returns array', Array.isArray(data), `Expected array, got ${typeof data}`);

if (!Array.isArray(data)) {
  console.log(JSON.stringify({ script: 'qa-queue-id', pass: false, checks, failed, skipped: false, environment_error: null, duration_ms: 0 }));
  process.exit(1);
}

if (items.length === 0) {
  console.log(JSON.stringify({
    script: 'qa-queue-id',
    pass: true,
    checks: [{ name: 'pipeline feed returns array', pass: true, message: 'OK' }],
    failed: [],
    skipped: true,
    notes: 'Pipeline feed is empty — skipping queueRowId checks',
    duration_ms: 0,
  }));
  process.exit(0);
}

// Queue-sourced items: have source='queue' or id starts with 'queued-'
// Excluded: 'done-*' items (from COMPLETION_LOG, no queueRowId), 'running-*' manual sessions
const missing = [];
for (const item of items) {
  const isQueueSourced = item.source === 'queue' || item.id?.startsWith('queued-');
  if (!isQueueSourced) continue;

  const id = item.queueRowId;
  if (id === null || id === undefined || typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
    missing.push({ itemId: item.id, status: item.status, source: item.source, queueRowId: id });
  }
}

check(
  'all queue items have numeric queueRowId',
  missing.length === 0,
  `${missing.length} item(s) missing valid queueRowId: ${JSON.stringify(missing.map(m => m.itemId))}`
);

const pass = failed.length === 0;
const notes = pass
  ? `Checked ${items.length} item(s), all queue-sourced entries have valid numeric queueRowId`
  : `${missing.length} item(s) missing valid queueRowId`;

console.log(JSON.stringify({ script: 'qa-queue-id', pass, checks, failed, skipped: false, environment_error: null, duration_ms: 0, notes }));
process.exit(pass ? 0 : 1);
