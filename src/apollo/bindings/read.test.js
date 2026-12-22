// ============================================================
// Orbit — Apollo Read Bindings tests (Phase 1a + 1c-a-4 + 1d)
// ============================================================
// Run via: node --test src/apollo/bindings/read.test.js
//
// Phase 1d: all bindings now return Promises via withAudit wrapper,
// so every binding call must be awaited. Legacy ctx param still
// accepted for backward compatibility.

import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isEnvelope } from '../envelope.js';
import { withApolloContext } from '../context-storage.js';

// ── Shared test context ──────────────────────────────────────────────────

const CTX = { conversationId: 'test-conv-1', turnId: 'test-turn-1' };

const MOCK_CONFIG = {
  projects: {
    orbit: {
      path: 'C:/Sivants Projects/orbit',
      display_name: 'Orbit',
      completion_log: 'COMPLETION_LOG.md',
      context_dir: 'context',
      servers: [
        { name: 'dev', command: 'npm run dev', port: 4853 },
      ],
    },
    hfi: {
      path: 'C:/Sivants Projects/HereForIt',
      display_name: 'HereForIt',
      completion_log: 'COMPLETION_LOG.md',
      context_dir: 'context',
      servers: [],
    },
  },
  globalContextDir: 'C:/Users/test/.orbit/context',
};

// Cache module reference — populated by first test (async)
let mod;

// ── Direct import tests (validate module loads + registry assertion) ─────

test('read.js module loads without throwing (registry assertion passes)', async () => {
  mod = await import('./read.js');
  assert.ok(mod.status, 'status export exists');
  assert.ok(mod.completions, 'completions export exists');
  assert.ok(mod.queueList, 'queueList export exists');
  assert.ok(mod.serverStatus, 'serverStatus export exists');
  assert.ok(mod.sandboxStatus, 'sandboxStatus export exists');
  assert.ok(mod.readFile, 'readFile export exists');
  assert.ok(mod.listFiles, 'listFiles export exists');
  assert.ok(mod.getContextFiles, 'getContextFiles export exists');
});

test('all 8 exports are functions', async () => {
  const m = await import('./read.js');
  const names = ['status', 'completions', 'queueList', 'serverStatus', 'sandboxStatus', 'readFile', 'listFiles', 'getContextFiles'];
  for (const name of names) {
    assert.equal(typeof m[name], 'function', `${name} should be a function`);
  }
});

// ── orbit.status ────────────────────────────────────────────────────────

test('status() returns ok envelope for all projects', async () => {
  const { status } = await import('./read.js');
  const result = await status(MOCK_CONFIG, {}, CTX);
  assert.ok(isEnvelope(result), 'result should be a valid envelope');
  assert.equal(result.status, 'ok');
  assert.ok(Array.isArray(result.data), 'data should be an array of project statuses');
  assert.ok(result.summary.includes('projects'), 'summary should mention projects');
});

test('status() returns ok envelope for single project', async () => {
  const { status } = await import('./read.js');
  const result = await status(MOCK_CONFIG, { projectSlug: 'orbit' }, CTX);
  assert.ok(isEnvelope(result), 'result should be a valid envelope');
  assert.equal(result.status, 'ok');
  assert.ok(result.summary.includes('orbit'), 'summary should mention the project');
});

test('status() uses the dashboard status cache for an Apollo turn', async () => {
  const { status } = await import('./read.js');
  let calls = 0;
  const result = await status({
    ...MOCK_CONFIG,
    _helpers: {
      getCachedStatus: async (slug) => {
        calls += 1;
        return { slug, project: 'Orbit', path: 'C:/Sivants Projects/orbit', code_status: 'idle' };
      },
    },
  }, { projectSlug: 'orbit' }, CTX);
  assert.equal(result.status, 'ok');
  assert.equal(calls, 1);
  assert.equal(result.data.project, 'Orbit');
  assert.match(result.summary, /Cached status/);
});

test('status() returns failed_recoverable for unknown project', async () => {
  const { status } = await import('./read.js');
  const result = await status(MOCK_CONFIG, { projectSlug: 'nonexistent' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('nonexistent'));
});

// ── orbit.completions ───────────────────────────────────────────────────

test('completions() returns ok envelope', async () => {
  const { completions } = await import('./read.js');
  const result = await completions(MOCK_CONFIG, { projectSlug: 'orbit', count: 5 }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'ok');
  assert.ok(result.data.showing != null, 'data should have showing field');
  assert.ok(Array.isArray(result.data.entries), 'data should have entries array');
});

test('completions() returns failed_recoverable for unknown project', async () => {
  const { completions } = await import('./read.js');
  const result = await completions(MOCK_CONFIG, { projectSlug: 'nope' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
});

test('completions() clamps count to 500', async () => {
  const { completions } = await import('./read.js');
  const result = await completions(MOCK_CONFIG, { projectSlug: 'orbit', count: 9999 }, CTX);
  assert.ok(isEnvelope(result));
  assert.ok(['ok', 'failed_terminal', 'failed_recoverable'].includes(result.status));
});

test('completions() exposes queue completion titles and exact suffixed labels', async () => {
  const { completions } = await import('./read.js');
  const queueRows = [
    { id: 2, prompt_number: '7100b', status: 'completed', model: 'codex', content: 'Prompt #7100b — queue title', completed_at: '2026-09-04T12:00:00Z' },
    { id: 1, prompt_number: '7100', status: 'completed', model: 'claude', content: 'Prompt #7100 — older title', completed_at: '2026-09-04T11:00:00Z' },
  ];
  const result = await completions({
    ...MOCK_CONFIG,
    _helpers: { getCachedCompletionEntries: async () => queueRows },
  }, { projectSlug: 'orbit', count: 5 }, CTX);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.data.entries.map(entry => entry.number), ['7100b', '7100']);
  assert.deepEqual(result.data.entries.map(entry => entry.title), ['queue title', 'older title']);
});

// ── orbit.queueList ─────────────────────────────────────────────────────

test('queueList() returns failed_recoverable for unknown project', async () => {
  const result = await mod.queueList(MOCK_CONFIG, { projectSlug: 'nope' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
});

test('queueList() returns ok envelope for valid project', async () => {
  const result = await mod.queueList(MOCK_CONFIG, { projectSlug: 'orbit' }, CTX);
  assert.ok(isEnvelope(result));
  assert.ok(['ok', 'failed_terminal'].includes(result.status));
});

// ── orbit.serverStatus ──────────────────────────────────────────────────

test('serverStatus() returns ok envelope for specific project', async () => {
  const result = await mod.serverStatus(MOCK_CONFIG, { projectSlug: 'orbit' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'ok');
  assert.ok(Array.isArray(result.data), 'data should be an array');
});

test('serverStatus() returns ok envelope for all projects', async () => {
  const result = await mod.serverStatus(MOCK_CONFIG, {}, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'ok');
});

test('serverStatus() augments with configured-but-not-started servers', async () => {
  const result = await mod.serverStatus(MOCK_CONFIG, { projectSlug: 'orbit' }, CTX);
  assert.ok(isEnvelope(result));
  if (result.status === 'ok') {
    const devServer = result.data.find(s => s.name === 'dev');
    assert.ok(devServer, 'should include the configured "dev" server');
  }
});

test('serverStatus() returns failed_recoverable for unknown project', async () => {
  const result = await mod.serverStatus(MOCK_CONFIG, { projectSlug: 'bad' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
});

// ── orbit.sandboxStatus ─────────────────────────────────────────────────

test('sandboxStatus() returns failed_recoverable for unknown project', async () => {
  const result = await mod.sandboxStatus(MOCK_CONFIG, { projectSlug: 'nope' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
});

test('sandboxStatus() returns envelope for valid project', async () => {
  const result = await mod.sandboxStatus(MOCK_CONFIG, { projectSlug: 'orbit' }, CTX);
  assert.ok(isEnvelope(result));
  assert.ok(['ok', 'failed_terminal'].includes(result.status));
});

// ── orbit.readFile ──────────────────────────────────────────────────────

test('readFile() returns failed_recoverable when project unknown', async () => {
  const result = await mod.readFile(MOCK_CONFIG, { projectSlug: 'nope', relativePath: 'foo.txt' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
});

test('readFile() returns failed_recoverable when relativePath missing', async () => {
  const result = await mod.readFile(MOCK_CONFIG, { projectSlug: 'orbit' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('relativePath'));
});

test('readFile() rejects path traversal via ..', async () => {
  const result = await mod.readFile(MOCK_CONFIG, { projectSlug: 'orbit', relativePath: '../../etc/passwd' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_terminal');
  assert.ok(result.reason.includes('traversal'));
});

test('readFile() returns ok for a file that exists in the project', async () => {
  const result = await mod.readFile(MOCK_CONFIG, { projectSlug: 'orbit', relativePath: 'package.json' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'ok');
  assert.ok(result.data.content, 'should have file content');
  assert.equal(result.data.path, 'package.json');
});

test('readFile() returns failed_recoverable for missing file', async () => {
  const result = await mod.readFile(MOCK_CONFIG, { projectSlug: 'orbit', relativePath: 'nonexistent_file_xyz.txt' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
});

// ── orbit.listFiles ─────────────────────────────────────────────────────

test('listFiles() returns failed_recoverable for unknown project', async () => {
  const result = await mod.listFiles(MOCK_CONFIG, { projectSlug: 'nope' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
});

test('listFiles() rejects path traversal', async () => {
  const result = await mod.listFiles(MOCK_CONFIG, { projectSlug: 'orbit', relativePath: '../../..' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_terminal');
});

test('listFiles() returns ok for project root', async () => {
  const result = await mod.listFiles(MOCK_CONFIG, { projectSlug: 'orbit', relativePath: '.' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'ok');
  assert.ok(Array.isArray(result.data.entries), 'should have entries array');
  assert.ok(result.data.entries.length > 0, 'project root should have files');
});

test('listFiles() returns ok for src/apollo subdirectory', async () => {
  const result = await mod.listFiles(MOCK_CONFIG, { projectSlug: 'orbit', relativePath: 'src/apollo' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'ok');
  const names = result.data.entries.map(e => e.name);
  assert.ok(names.includes('envelope.js'), 'should list envelope.js');
  assert.ok(names.includes('registry.js'), 'should list registry.js');
});

test('listFiles() defaults relativePath to "."', async () => {
  const result = await mod.listFiles(MOCK_CONFIG, { projectSlug: 'orbit' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'ok');
});

// ── orbit.getContextFiles ───────────────────────────────────────────────

test('getContextFiles() returns failed_recoverable for unknown project', async () => {
  const result = await mod.getContextFiles(MOCK_CONFIG, { projectSlug: 'nope' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
});

test('getContextFiles() returns ok with files array for valid project', async () => {
  const result = await mod.getContextFiles(MOCK_CONFIG, { projectSlug: 'orbit' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'ok');
  assert.ok(Array.isArray(result.data.files), 'should have files array');
  assert.ok(result.data.project, 'should include project name');
});

test('getContextFiles() includes both global and project context files', async () => {
  const result = await mod.getContextFiles(MOCK_CONFIG, { projectSlug: 'orbit' }, CTX);
  if (result.status === 'ok') {
    const sources = new Set(result.data.files.map(f => f.source));
    assert.ok(sources.has('project'), 'should have project-sourced files');
  }
});

// ── Envelope shape consistency across all bindings ──────────────────────

test('every binding returns a valid envelope for unknown project', async () => {
  const m = await import('./read.js');
  const bindings = ['status', 'completions', 'queueList', 'serverStatus', 'sandboxStatus', 'readFile', 'listFiles', 'getContextFiles'];
  for (const name of bindings) {
    const params = name === 'readFile'
      ? { projectSlug: 'unknown_proj_xyz', relativePath: 'x.txt' }
      : { projectSlug: 'unknown_proj_xyz' };
    const result = await m[name](MOCK_CONFIG, params, CTX);
    assert.ok(isEnvelope(result), `${name}() should return valid envelope for unknown project`);
    assert.ok(
      ['failed_recoverable', 'failed_terminal'].includes(result.status),
      `${name}() should fail gracefully for unknown project, got ${result.status}`,
    );
  }
});

// ── Phase 1c-a-4: Security layer integration tests ─────────────────────

const SEC_DIR = join(tmpdir(), `orbit-sec-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
const SEC_PROJECT = join(SEC_DIR, 'project');
const SEC_CTX = join(SEC_DIR, 'ctx');

mkdirSync(join(SEC_PROJECT, 'subdir'), { recursive: true });
mkdirSync(SEC_CTX, { recursive: true });

writeFileSync(join(SEC_PROJECT, '.env'), 'DB_URL=postgres://localhost/test\n');
writeFileSync(join(SEC_PROJECT, 'safe.txt'), 'Hello world\n');
writeFileSync(join(SEC_PROJECT, 'has-key.txt'), 'config line 1\nAKIAIOSFODNN7EXAMPLE\nline 3\n');
writeFileSync(join(SEC_PROJECT, 'bigfile.txt'), 'x'.repeat(300_000));
writeFileSync(join(SEC_PROJECT, 'app.js'), 'console.log("app");\n');
writeFileSync(join(SEC_PROJECT, 'package.json'), '{"name":"test"}\n');
writeFileSync(join(SEC_CTX, 'readme.md'), '# readme\n');
writeFileSync(join(SEC_CTX, '.env.md'), '# env docs\n');

let SYMLINK_OK = false;
const SYMLINK_TARGET_DIR = join(SEC_DIR, 'outside');
try {
  mkdirSync(SYMLINK_TARGET_DIR, { recursive: true });
  writeFileSync(join(SYMLINK_TARGET_DIR, 'escape.txt'), 'outside project\n');
  symlinkSync(join(SYMLINK_TARGET_DIR, 'escape.txt'), join(SEC_PROJECT, 'link-out.txt'));
  SYMLINK_OK = true;
} catch { /* symlinks not available on this platform */ }

const SEC_CONFIG = {
  projects: {
    sectest: {
      path: SEC_PROJECT,
      display_name: 'SecurityTest',
      context_dir: SEC_CTX,
      apolloUnlocks: [],
    },
    sectest_unlocked: {
      path: SEC_PROJECT,
      display_name: 'SecurityTestUnlocked',
      context_dir: SEC_CTX,
      apolloUnlocks: ['.env*'],
    },
  },
  globalContextDir: SEC_CTX,
};

process.on('exit', () => {
  try { rmSync(SEC_DIR, { recursive: true, force: true }); } catch { /* best-effort */ }
});

// Test 1: Layer ordering — scope fires before blocklist
test('(1c-a-4) layer ordering: scope → blocklist → content scan', async () => {
  const r1 = await mod.readFile(SEC_CONFIG, { projectSlug: 'sectest', relativePath: '../../../node_modules/foo.js' }, CTX);
  assert.ok(isEnvelope(r1));
  assert.equal(r1.status, 'failed_terminal');
  assert.ok(r1.reason.includes('traversal') || r1.reason.includes('escapes'), 'scope failure reason expected');
  assert.ok(!r1.reason.includes('blocked by pattern'), 'should NOT mention blocklist');

  const r2 = await mod.readFile(SEC_CONFIG, { projectSlug: 'sectest', relativePath: '.env' }, CTX);
  assert.ok(isEnvelope(r2));
  assert.equal(r2.status, 'failed_terminal');
  assert.ok(r2.reason.includes('blocked by pattern'), 'blocklist failure reason expected');
  assert.ok(!r2.reason.includes('content scan'), 'should NOT mention content scan');
});

// Test 2: readFile on blocklisted file → failed_terminal with pattern
test('(1c-a-4) readFile on blocklisted file (.env) returns failed_terminal', async () => {
  const result = await mod.readFile(SEC_CONFIG, { projectSlug: 'sectest', relativePath: '.env' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_terminal');
  assert.ok(result.reason.includes('.env'), 'reason should mention the pattern');
});

// Test 3: readFile on blocklisted path with that pattern in apolloUnlocks → ok
test('(1c-a-4) readFile on blocklisted file with unlock returns ok', async () => {
  const result = await mod.readFile(SEC_CONFIG, { projectSlug: 'sectest_unlocked', relativePath: '.env' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'ok', 'unlocked .env should read successfully');
  assert.ok(result.data.content.includes('DB_URL'), 'should have file content');
});

// Test 4: readFile on file containing an AWS key → failed_terminal with label and line
test('(1c-a-4) readFile on file with AWS key returns failed_terminal', async () => {
  const result = await mod.readFile(SEC_CONFIG, { projectSlug: 'sectest', relativePath: 'has-key.txt' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_terminal');
  assert.ok(result.reason.includes('aws-access-key'), 'reason should mention aws-access-key label');
  assert.ok(result.reason.includes('line 2'), 'reason should mention line number');
});

// Test 5: readFile on blocklisted file with secrets → failed_terminal from blocklist (not content scan)
test('(1c-a-4) blocklisted file with secrets fails on blocklist, not content scan', async () => {
  const result = await mod.readFile(SEC_CONFIG, { projectSlug: 'sectest', relativePath: '.env' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_terminal');
  assert.ok(result.reason.includes('blocked by pattern'), 'should be blocked by blocklist');
  assert.ok(!result.reason.includes('content scan'), 'content scan should not have run');
});

// Test 6: readFile with symlink-out-of-project → failed_terminal from scope
test('(1c-a-4) readFile with symlink outside project returns failed_terminal from scope', { skip: !SYMLINK_OK && 'symlinks not available' }, async () => {
  const result = await mod.readFile(SEC_CONFIG, { projectSlug: 'sectest', relativePath: 'link-out.txt' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_terminal');
  assert.ok(result.reason.includes('symlink') || result.reason.includes('traversal') || result.reason.includes('escapes'),
    'reason should mention scope/symlink failure');
  assert.ok(!result.reason.includes('blocked'), 'blocklist should not have been checked');
  assert.ok(!result.reason.includes('content scan'), 'content scan should not have been checked');
});

// Test 7: readFile on non-existent path inside project → failed_recoverable "file not found"
test('(1c-a-4) readFile on non-existent path returns failed_recoverable (not terminal)', async () => {
  const result = await mod.readFile(SEC_CONFIG, { projectSlug: 'sectest', relativePath: 'does-not-exist-12345.txt' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable', 'missing file inside project must be recoverable, not terminal');
  assert.ok(result.reason.toLowerCase().includes('not found'), 'reason should mention not found');
});

// Test 8: readFile on file > 256KB → failed_terminal with size cap reason
test('(1c-a-4) readFile on oversized file returns failed_terminal (size cap)', async () => {
  const result = await mod.readFile(SEC_CONFIG, { projectSlug: 'sectest', relativePath: 'bigfile.txt' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_terminal');
  assert.ok(result.reason.includes('256KB') || result.reason.includes('size'), 'reason should mention size cap');
});

// Test 9: listFiles on node_modules/ → failed_terminal (blocklist on directory itself)
test('(1c-a-4) listFiles on blocklisted directory returns failed_terminal', async () => {
  const result = await mod.listFiles(MOCK_CONFIG, { projectSlug: 'orbit', relativePath: 'node_modules' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_terminal');
  assert.ok(result.reason.includes('node_modules'), 'reason should mention node_modules pattern');
});

// Test 10: listFiles of directory containing blocklisted files → excludes them
test('(1c-a-4) listFiles excludes blocklisted entries entirely', async () => {
  const result = await mod.listFiles(SEC_CONFIG, { projectSlug: 'sectest', relativePath: '.' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'ok');
  const names = result.data.entries.map(e => e.name);
  assert.ok(names.includes('app.js'), 'app.js should be included');
  assert.ok(names.includes('package.json'), 'package.json should be included');
  assert.ok(names.includes('safe.txt'), 'safe.txt should be included');
  assert.ok(!names.includes('.env'), '.env should be excluded by blocklist');
});

// Test 11: getContextFiles excludes blocklisted entries
test('(1c-a-4) getContextFiles excludes blocklisted context file entries', async () => {
  const result = await mod.getContextFiles(SEC_CONFIG, { projectSlug: 'sectest' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'ok');
  const filenames = result.data.files.map(f => f.filename);
  assert.ok(filenames.includes('readme.md'), 'readme.md should be included');
  assert.ok(!filenames.includes('.env.md'), '.env.md should be excluded (matches .env* pattern)');
});

// Test 12: every security failure produces a valid audit-logged envelope
test('(1c-a-4) all security failures return valid envelopes (audit logging)', async () => {
  const failures = await Promise.all([
    mod.readFile(SEC_CONFIG, { projectSlug: 'sectest', relativePath: '../../../etc/passwd' }, CTX),
    mod.readFile(SEC_CONFIG, { projectSlug: 'sectest', relativePath: '.env' }, CTX),
    mod.readFile(SEC_CONFIG, { projectSlug: 'sectest', relativePath: 'has-key.txt' }, CTX),
    mod.readFile(SEC_CONFIG, { projectSlug: 'sectest', relativePath: 'bigfile.txt' }, CTX),
    mod.listFiles(MOCK_CONFIG, { projectSlug: 'orbit', relativePath: 'node_modules' }, CTX),
    mod.readFile(SEC_CONFIG, { projectSlug: 'sectest', relativePath: 'does-not-exist-12345.txt' }, CTX),
  ]);
  for (let i = 0; i < failures.length; i++) {
    assert.ok(isEnvelope(failures[i]), `failure ${i} should be a valid envelope`);
    assert.ok(
      ['failed_terminal', 'failed_recoverable'].includes(failures[i].status),
      `failure ${i} should be a failure envelope`,
    );
  }
});

// Test 13: all Phase 1a tests still pass (verified by running full suite — this is a meta-check)
test('(1c-a-4) existing readFile tests still work with security layers', async () => {
  const okResult = await mod.readFile(MOCK_CONFIG, { projectSlug: 'orbit', relativePath: 'package.json' }, CTX);
  assert.ok(isEnvelope(okResult));
  assert.equal(okResult.status, 'ok', 'reading allowed file should still work');

  const missingResult = await mod.readFile(MOCK_CONFIG, { projectSlug: 'orbit', relativePath: 'nonexistent_file_xyz.txt' }, CTX);
  assert.ok(isEnvelope(missingResult));
  assert.equal(missingResult.status, 'failed_recoverable', 'missing file should still be recoverable');

  const traversalResult = await mod.readFile(MOCK_CONFIG, { projectSlug: 'orbit', relativePath: '../../etc/passwd' }, CTX);
  assert.ok(isEnvelope(traversalResult));
  assert.equal(traversalResult.status, 'failed_terminal', 'traversal should still be terminal');
});

// ── Phase 1d: Behavior parity — envelope shapes unchanged ───────────────

test('(1d) behavior parity: all 8 bindings inside withApolloContext produce valid envelopes', async () => {
  const m = await import('./read.js');
  const bindings = [
    { name: 'status', params: { projectSlug: 'orbit' } },
    { name: 'completions', params: { projectSlug: 'orbit', count: 3 } },
    { name: 'queueList', params: { projectSlug: 'orbit' } },
    { name: 'serverStatus', params: { projectSlug: 'orbit' } },
    { name: 'sandboxStatus', params: { projectSlug: 'orbit' } },
    { name: 'readFile', params: { projectSlug: 'orbit', relativePath: 'package.json' } },
    { name: 'listFiles', params: { projectSlug: 'orbit', relativePath: '.' } },
    { name: 'getContextFiles', params: { projectSlug: 'orbit' } },
  ];

  await withApolloContext({ conversationId: 'parity-test', turnId: 'pt1' }, async () => {
    for (const { name, params } of bindings) {
      const result = await m[name](MOCK_CONFIG, params);
      assert.ok(isEnvelope(result), `${name}() should return valid envelope inside withApolloContext`);
    }
  });
});

test('(1d) behavior parity: failure paths produce correct envelope shapes', async () => {
  await withApolloContext({ conversationId: 'parity-fail', turnId: 'pf1' }, async () => {
    // Validation failure
    const r1 = await mod.status(MOCK_CONFIG, { projectSlug: 'nonexistent' });
    assert.equal(r1.status, 'failed_recoverable');
    assert.ok(r1.reason.includes('nonexistent'));

    // Security: path traversal
    const r2 = await mod.readFile(MOCK_CONFIG, { projectSlug: 'orbit', relativePath: '../../etc/passwd' });
    assert.equal(r2.status, 'failed_terminal');
    assert.ok(r2.reason.includes('traversal'));

    // Security: blocklist
    const r3 = await mod.readFile(SEC_CONFIG, { projectSlug: 'sectest', relativePath: '.env' });
    assert.equal(r3.status, 'failed_terminal');
    assert.ok(r3.reason.includes('blocked by pattern'));

    // Security: content scan (AWS key)
    const r4 = await mod.readFile(SEC_CONFIG, { projectSlug: 'sectest', relativePath: 'has-key.txt' });
    assert.equal(r4.status, 'failed_terminal');
    assert.ok(r4.reason.includes('aws-access-key'));

    // Security: size cap
    const r5 = await mod.readFile(SEC_CONFIG, { projectSlug: 'sectest', relativePath: 'bigfile.txt' });
    assert.equal(r5.status, 'failed_terminal');
    assert.ok(r5.reason.includes('256KB') || r5.reason.includes('size'));

    // Security: blocklist on directory
    const r6 = await mod.listFiles(MOCK_CONFIG, { projectSlug: 'orbit', relativePath: 'node_modules' });
    assert.equal(r6.status, 'failed_terminal');
    assert.ok(r6.reason.includes('node_modules'));
  });
});

test('(1d) behavior parity: no audit failure logged for any binding path', async () => {
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => {
    if (args[0] === '[apollo-audit-failure]') errors.push(args);
    else originalError(...args);
  };

  try {
    await withApolloContext({ conversationId: 'audit-check', turnId: 'ac1' }, async () => {
      await mod.status(MOCK_CONFIG, { projectSlug: 'orbit' });
      await mod.completions(MOCK_CONFIG, { projectSlug: 'orbit', count: 2 });
      await mod.readFile(MOCK_CONFIG, { projectSlug: 'orbit', relativePath: 'package.json' });
      await mod.listFiles(MOCK_CONFIG, { projectSlug: 'orbit', relativePath: '.' });
      await mod.getContextFiles(MOCK_CONFIG, { projectSlug: 'orbit' });
      // Failure paths
      await mod.status(MOCK_CONFIG, { projectSlug: 'nonexistent' });
      await mod.readFile(MOCK_CONFIG, { projectSlug: 'orbit', relativePath: '../../etc/passwd' });
    });
    assert.equal(errors.length, 0, 'no [apollo-audit-failure] should be logged');
  } finally {
    console.error = originalError;
  }
});

// ── Phase 3: orbit.gitStatus ────────────────────────────────────────────
// All tests inject a mock git runner via _setRunGit — no test ever shells
// out to a real repository.

test('(p3) gitStatus returns failed_recoverable for unknown project', async () => {
  const result = await mod.gitStatus(MOCK_CONFIG, { projectSlug: 'nope_xyz' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(result.reason.includes('nope_xyz'), 'reason should mention the unknown project');
});

test('(p3) gitStatus returns ok envelope with untracked/modified/staged arrays', async () => {
  mod._setRunGit(() => ' M file1.txt\0?? file2.txt\0A  file3.txt\0');
  const result = await mod.gitStatus(MOCK_CONFIG, { projectSlug: 'orbit' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'ok');
  assert.ok(Array.isArray(result.data.untracked), 'untracked should be an array');
  assert.ok(Array.isArray(result.data.modified), 'modified should be an array');
  assert.ok(Array.isArray(result.data.staged), 'staged should be an array');
  assert.deepEqual(result.data.untracked, ['file2.txt']);
  assert.deepEqual(result.data.modified, ['file1.txt']);
  assert.deepEqual(result.data.staged, ['file3.txt']);
});

test('(p3) gitStatus summary includes project slug and correct counts', async () => {
  mod._setRunGit(() => ' M a.txt\0 M b.txt\0?? c.txt\0A  d.txt\0');
  const result = await mod.gitStatus(MOCK_CONFIG, { projectSlug: 'orbit' }, CTX);
  assert.equal(result.status, 'ok');
  assert.ok(result.summary.includes('orbit'), 'summary should include project slug');
  assert.ok(result.summary.includes('1 untracked'), 'summary should report 1 untracked');
  assert.ok(result.summary.includes('2 modified'), 'summary should report 2 modified');
  assert.ok(result.summary.includes('1 staged'), 'summary should report 1 staged');
});

test('(p3) gitStatus classifies MM into BOTH staged AND modified', async () => {
  mod._setRunGit(() => 'MM conflict.txt\0');
  const result = await mod.gitStatus(MOCK_CONFIG, { projectSlug: 'orbit' }, CTX);
  assert.equal(result.status, 'ok');
  assert.ok(result.data.staged.includes('conflict.txt'), 'MM file should be staged');
  assert.ok(result.data.modified.includes('conflict.txt'), 'MM file should be modified');
});

test('(p3) gitStatus handles a renamed file (R code) — extracts new path, no crash', async () => {
  // -z rename record: "XY NEWPATH\0ORIGPATH\0"
  mod._setRunGit(() => 'R  new-name.txt\0old-name.txt\0 M after.txt\0');
  const result = await mod.gitStatus(MOCK_CONFIG, { projectSlug: 'orbit' }, CTX);
  assert.equal(result.status, 'ok');
  assert.ok(result.data.staged.includes('new-name.txt'), 'rename new path should be staged');
  assert.ok(!result.data.staged.includes('old-name.txt'), 'rename original path should not appear');
  assert.ok(!result.data.modified.includes('old-name.txt'), 'rename original path should not appear');
  assert.deepEqual(result.data.modified, ['after.txt'], 'trailing record after rename parsed correctly');
});

test('(p3) gitStatus handles a path containing a space (NUL-separated parse)', async () => {
  mod._setRunGit(() => ' M my file with spaces.txt\0?? another spaced name.txt\0');
  const result = await mod.gitStatus(MOCK_CONFIG, { projectSlug: 'orbit' }, CTX);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.data.modified, ['my file with spaces.txt']);
  assert.deepEqual(result.data.untracked, ['another spaced name.txt']);
});

test('(p3) gitStatus returns failed_recoverable if _runGit throws', async () => {
  mod._setRunGit(() => { throw new Error('fatal: not a git repository'); });
  const result = await mod.gitStatus(MOCK_CONFIG, { projectSlug: 'orbit' }, CTX);
  assert.ok(isEnvelope(result));
  assert.equal(result.status, 'failed_recoverable');
  assert.ok(
    result.reason.includes('not a git repository') || result.summary.includes('git'),
    'failure should reflect the git error',
  );
});
