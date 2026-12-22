// Run: node src/completion-integrity.test.js
// Unit tests for the completion-integrity scanner (#3455). Pure scanRow over a
// row + fake git/process deps — one assertion per discrepancy class, plus a
// clean SHIPPED row that must yield NONE and a class-filter check.

import { scanRow, INTEGRITY_CLASS, SEVERITY, ALL_CLASSES, CHEAP_CLASSES } from './completion-integrity.js';

let passed = 0;
let failed = 0;
function assert(condition, msg) {
  if (condition) { console.log(`  ✓ ${msg}`); passed++; }
  else { console.error(`  ✗ FAIL: ${msg}`); failed++; }
}
function has(flags, cls) { return flags.some(f => f.class === cls); }
function only(flags, cls) { return flags.length === 1 && flags[0].class === cls; }

const NOW = 1_700_000_000_000;
const isoBefore = (ms) => new Date(NOW - ms).toISOString();

// Process deps the cheap classes need. Default: a live pid.
const aliveDeps = (overrides = {}) => ({
  sessionId: 'proj--q5',
  getSessionPid: () => 4242,
  isPidAlive: () => true,
  now: NOW,
  stuckPendingThresholdMs: 30 * 60 * 1000,
  ...overrides,
});

async function run() {
  // ── clean SHIPPED row → NO flags ──
  {
    const row = { id: 1, project: 'proj', prompt_number: '100', status: 'completed', terminal_reason: { state: 'SHIPPED' }, started_at: isoBefore(60000) };
    const deps = {
      ...aliveDeps(),
      attribution: { nonLogHash: 'abc123', shareCount: 1, attributedHash: 'abc123', attributedMessage: '#100 — real feature', attributedSource: 'tag', logOnlyCommits: [] },
      dirty: { files: [], diffStat: '' },
      outcomePaths: [],
    };
    const flags = await scanRow(row, deps, { classes: ALL_CLASSES });
    assert(flags.length === 0, 'clean SHIPPED row yields NO flags');
  }

  // ── GHOST_SHIP: shipped but only COMPLETION_LOG commit ──
  {
    const row = { id: 2, project: 'proj', prompt_number: '101', status: 'completed', terminal_reason: { state: 'SHIPPED' } };
    const deps = {
      ...aliveDeps(),
      attribution: { nonLogHash: null, shareCount: 0, attributedHash: null, attributedMessage: '', attributedSource: 'none', logOnlyCommits: [{ hash: 'log1', message: '[orbit] #101 completion log' }] },
      dirty: { files: [], diffStat: '' },
      outcomePaths: [],
    };
    const flags = await scanRow(row, deps, { classes: ALL_CLASSES });
    assert(has(flags, INTEGRITY_CLASS.GHOST_SHIP), 'GHOST_SHIP fires when only a COMPLETION_LOG commit backs a shipped row');
    assert(flags.find(f => f.class === INTEGRITY_CLASS.GHOST_SHIP).severity === SEVERITY.HIGH, 'GHOST_SHIP severity is high');
  }

  // ── WORK_NOT_COMMITTED: partial with dirty declared outcome path, no commit ──
  {
    const row = { id: 3, project: 'proj', prompt_number: '102', status: 'partial', terminal_reason: { state: 'WORK_NOT_COMMITTED' }, started_at: isoBefore(60000) };
    const deps = {
      ...aliveDeps(),
      attribution: { nonLogHash: null, shareCount: 0, attributedHash: null, attributedMessage: '', attributedSource: 'none', logOnlyCommits: [] },
      dirty: { files: ['src/foo.js'], diffStat: ' src/foo.js | 4 ++' },
      outcomePaths: ['src/foo.js'],
    };
    const flags = await scanRow(row, deps, { classes: ALL_CLASSES });
    assert(has(flags, INTEGRITY_CLASS.WORK_NOT_COMMITTED), 'WORK_NOT_COMMITTED fires when declared outcome path is dirty and uncommitted');
    assert(!has(flags, INTEGRITY_CLASS.GHOST_SHIP), 'GHOST_SHIP does NOT fire on a non-shipped row');
  }

  // ── MISATTRIBUTED: attributed commit subject tags a DIFFERENT number ──
  {
    const row = { id: 4, project: 'proj', prompt_number: '3447', status: 'completed', terminal_reason: { state: 'SHIPPED' } };
    const deps = {
      ...aliveDeps(),
      attribution: { nonLogHash: 'def456', shareCount: 1, attributedHash: 'def456', attributedMessage: '[orbit] Prompt #3441 — unrelated work', attributedSource: 'run-window', logOnlyCommits: [] },
      dirty: { files: [], diffStat: '' },
      outcomePaths: [],
    };
    const flags = await scanRow(row, deps, { classes: ALL_CLASSES });
    assert(has(flags, INTEGRITY_CLASS.MISATTRIBUTED), 'MISATTRIBUTED fires when attributed commit subject tags #3441 for prompt #3447');
    const ev = flags.find(f => f.class === INTEGRITY_CLASS.MISATTRIBUTED).evidence;
    assert(ev.subjectNumber === '3441', 'MISATTRIBUTED evidence records the foreign subject number');
  }

  // ── MISATTRIBUTED: 2+ commits share this #N ──
  {
    const row = { id: 5, project: 'proj', prompt_number: '103', status: 'completed', terminal_reason: { state: 'SHIPPED' } };
    const deps = {
      ...aliveDeps(),
      attribution: { nonLogHash: 'aaa', shareCount: 2, attributedHash: 'aaa', attributedMessage: '#103 — feature', attributedSource: 'tag', logOnlyCommits: [] },
      dirty: { files: [], diffStat: '' },
      outcomePaths: [],
    };
    const flags = await scanRow(row, deps, { classes: ALL_CLASSES });
    assert(has(flags, INTEGRITY_CLASS.MISATTRIBUTED), 'MISATTRIBUTED fires when 2+ commits share tag #103 (duplicate-tag collision)');
  }

  // ── ORPHANED: running row, dead session PID, no terminal_reason ──
  {
    const row = { id: 6, project: 'proj', prompt_number: '104', status: 'running', terminal_reason: null, started_at: isoBefore(120000) };
    const deps = aliveDeps({ getSessionPid: () => 9999, isPidAlive: () => false });
    const flags = await scanRow(row, deps, { classes: ALL_CLASSES });
    assert(only(flags, INTEGRITY_CLASS.ORPHANED), 'ORPHANED fires (and only ORPHANED) for a running row whose session PID is dead');
    assert(flags[0].evidence.pid === 9999, 'ORPHANED evidence records the resolved session PID');
  }
  {
    // Negative: running row with a LIVE pid → no orphan flag
    const row = { id: 7, project: 'proj', prompt_number: '105', status: 'running', terminal_reason: null };
    const flags = await scanRow(row, aliveDeps(), { classes: ALL_CLASSES });
    assert(!has(flags, INTEGRITY_CLASS.ORPHANED), 'ORPHANED does NOT fire when the session PID is alive');
  }
  {
    // Negative: running row WITH a terminal_reason is not orphaned
    const row = { id: 8, project: 'proj', prompt_number: '106', status: 'running', terminal_reason: { state: 'SHIPPED' } };
    const flags = await scanRow(row, aliveDeps({ getSessionPid: () => 1, isPidAlive: () => false }), { classes: ALL_CLASSES });
    assert(!has(flags, INTEGRITY_CLASS.ORPHANED), 'ORPHANED does NOT fire when a terminal_reason is already set');
  }

  // ── STUCK_PENDING: pending past threshold, never ran ──
  {
    const row = { id: 9, project: 'proj', prompt_number: '107', status: 'pending', started_at: null, created_at: isoBefore(40 * 60 * 1000) };
    const flags = await scanRow(row, aliveDeps(), { classes: ALL_CLASSES });
    assert(only(flags, INTEGRITY_CLASS.STUCK_PENDING), 'STUCK_PENDING fires for a pending row older than the threshold that never ran');
  }
  {
    // Negative: recently created pending row is not stuck
    const row = { id: 10, project: 'proj', prompt_number: '108', status: 'pending', started_at: null, created_at: isoBefore(60 * 1000) };
    const flags = await scanRow(row, aliveDeps(), { classes: ALL_CLASSES });
    assert(!has(flags, INTEGRITY_CLASS.STUCK_PENDING), 'STUCK_PENDING does NOT fire for a freshly-created pending row');
  }
  {
    // Negative: pending row that already started is not "never ran"
    const row = { id: 11, project: 'proj', prompt_number: '109', status: 'pending', started_at: isoBefore(50 * 60 * 1000), created_at: isoBefore(60 * 60 * 1000) };
    const flags = await scanRow(row, aliveDeps(), { classes: ALL_CLASSES });
    assert(!has(flags, INTEGRITY_CLASS.STUCK_PENDING), 'STUCK_PENDING does NOT fire when the row has a started_at');
  }

  // ── STALE_PARTIAL: partial/failed but a real #N commit now exists ──
  {
    const row = { id: 12, project: 'proj', prompt_number: '110', status: 'partial', terminal_reason: { state: 'WORK_NOT_COMMITTED' }, started_at: isoBefore(60000) };
    const deps = {
      ...aliveDeps(),
      attribution: { nonLogHash: 'shipcommit', shareCount: 1, attributedHash: 'shipcommit', attributedMessage: '#110 — done', attributedSource: 'tag', logOnlyCommits: [] },
      dirty: { files: [], diffStat: '' },
      outcomePaths: [],
    };
    const flags = await scanRow(row, deps, { classes: ALL_CLASSES });
    assert(has(flags, INTEGRITY_CLASS.STALE_PARTIAL), 'STALE_PARTIAL fires when a partial row already has a substantive commit');
    assert(!has(flags, INTEGRITY_CLASS.WORK_NOT_COMMITTED), 'WORK_NOT_COMMITTED does NOT fire once a commit exists');
  }

  // ── class filter: scanning ONLY cheap classes never emits a git-class flag ──
  {
    const row = { id: 13, project: 'proj', prompt_number: '111', status: 'completed', terminal_reason: { state: 'SHIPPED' } };
    const deps = {
      ...aliveDeps(),
      attribution: { nonLogHash: null, shareCount: 0, attributedHash: null, attributedMessage: '', attributedSource: 'none', logOnlyCommits: [{ hash: 'l', message: 'completion log' }] },
      dirty: { files: [], diffStat: '' },
      outcomePaths: [],
    };
    const ghosted = await scanRow(row, deps, { classes: ALL_CLASSES });
    const cheap = await scanRow(row, deps, { classes: CHEAP_CLASSES });
    assert(has(ghosted, INTEGRITY_CLASS.GHOST_SHIP), 'full scan detects the ghost');
    assert(!has(cheap, INTEGRITY_CLASS.GHOST_SHIP), 'cheap-only scan does NOT evaluate git classes');
  }

  // ── deterministic / pure: scanning twice yields identical results ──
  {
    const row = { id: 14, project: 'proj', prompt_number: '112', status: 'running', terminal_reason: null };
    const deps = aliveDeps({ getSessionPid: () => 7, isPidAlive: () => false });
    const a = await scanRow(row, deps, { classes: ALL_CLASSES });
    const b = await scanRow(row, deps, { classes: ALL_CLASSES });
    assert(JSON.stringify(a) === JSON.stringify(b), 'scanRow is deterministic across identical inputs');
  }

  console.log(`\ncompletion-integrity: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run().catch(err => { console.error(err); process.exit(1); });
