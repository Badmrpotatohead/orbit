#!/usr/bin/env node
// ============================================================
// Phase 1c-a end-to-end verification script
// ============================================================
// Exercises all three security layers (scope, blocklist, content scan)
// against the real Apollo read bindings with temporary fixtures.

import { mkdirSync, writeFileSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const DIR = join(tmpdir(), `orbit-1c-a-verify-${Date.now()}`);
const PROJECT = join(DIR, 'project');
const CTX_DIR = join(DIR, 'ctx');
const CTX = { conversationId: 'verify-conv', turnId: 'verify-turn' };

let passed = 0;
let failed = 0;

function check(label, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${label}`);
  } catch (err) {
    failed++;
    console.log(`  ❌ ${label}: ${err.message}`);
  }
}

async function main() {
  console.log('Phase 1c-a verification\n');

  // ── Setup fixtures ────────────────────────────────────────
  mkdirSync(join(PROJECT, 'subdir'), { recursive: true });
  mkdirSync(CTX_DIR, { recursive: true });

  writeFileSync(join(PROJECT, 'safe.txt'), 'Hello safe world\n');
  writeFileSync(join(PROJECT, '.env'), 'SECRET_KEY=test123\n');
  writeFileSync(join(PROJECT, 'has-key.txt'), 'line1\nAKIAIOSFODNN7EXAMPLE\nline3\n');
  writeFileSync(join(PROJECT, 'bigfile.txt'), 'x'.repeat(300_000));
  writeFileSync(join(PROJECT, 'app.js'), 'console.log("app");\n');
  writeFileSync(join(PROJECT, 'package.json'), '{"name":"verify"}\n');
  writeFileSync(join(CTX_DIR, 'readme.md'), '# readme\n');

  let symlinkOk = false;
  const outside = join(DIR, 'outside');
  try {
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'escape.txt'), 'outside\n');
    symlinkSync(join(outside, 'escape.txt'), join(PROJECT, 'link-out.txt'));
    symlinkOk = true;
  } catch { /* symlinks not available */ }

  const config = {
    projects: {
      vfy: {
        path: PROJECT,
        display_name: 'Verify',
        context_dir: CTX_DIR,
        apolloUnlocks: [],
      },
      vfy_unlocked: {
        path: PROJECT,
        display_name: 'VerifyUnlocked',
        context_dir: CTX_DIR,
        apolloUnlocks: ['.env*'],
      },
    },
    globalContextDir: CTX_DIR,
  };

  // ── Import bindings ───────────────────────────────────────
  const { readFile, listFiles, getContextFiles } = await import('../src/apollo/bindings/read.js');

  // ── Tests ─────────────────────────────────────────────────
  console.log('readFile tests:');

  check('Happy-path read of allowed file → ok', () => {
    const r = readFile(config, { projectSlug: 'vfy', relativePath: 'safe.txt' }, CTX);
    assert.equal(r.status, 'ok');
    assert.ok(r.data.content.includes('Hello safe world'));
  });

  check('Scope failure (path traversal) → failed_terminal', () => {
    const r = readFile(config, { projectSlug: 'vfy', relativePath: '../../../etc/passwd' }, CTX);
    assert.equal(r.status, 'failed_terminal');
    assert.ok(r.reason.includes('traversal') || r.reason.includes('escapes'));
  });

  if (symlinkOk) {
    check('Scope failure (symlink out) → failed_terminal', () => {
      const r = readFile(config, { projectSlug: 'vfy', relativePath: 'link-out.txt' }, CTX);
      assert.equal(r.status, 'failed_terminal');
      assert.ok(r.reason.includes('symlink') || r.reason.includes('traversal') || r.reason.includes('escapes'));
    });
  } else {
    console.log('  ⏭  Symlink test skipped (not available on this platform)');
  }

  check('Blocklist failure (.env) → failed_terminal', () => {
    const r = readFile(config, { projectSlug: 'vfy', relativePath: '.env' }, CTX);
    assert.equal(r.status, 'failed_terminal');
    assert.ok(r.reason.includes('blocked by pattern'));
    assert.ok(r.reason.includes('.env'));
  });

  check('Blocklist with unlock → ok', () => {
    const r = readFile(config, { projectSlug: 'vfy_unlocked', relativePath: '.env' }, CTX);
    assert.equal(r.status, 'ok');
    assert.ok(r.data.content.includes('SECRET_KEY'));
  });

  check('Content scan failure (AWS key) → failed_terminal with line number', () => {
    const r = readFile(config, { projectSlug: 'vfy', relativePath: 'has-key.txt' }, CTX);
    assert.equal(r.status, 'failed_terminal');
    assert.ok(r.reason.includes('aws-access-key'));
    assert.ok(r.reason.includes('line 2'));
  });

  check('Oversized file → failed_terminal (size cap)', () => {
    const r = readFile(config, { projectSlug: 'vfy', relativePath: 'bigfile.txt' }, CTX);
    assert.equal(r.status, 'failed_terminal');
    assert.ok(r.reason.includes('256KB') || r.reason.includes('size'));
  });

  check('Missing file → failed_recoverable (NOT terminal)', () => {
    const r = readFile(config, { projectSlug: 'vfy', relativePath: 'nonexistent_xyz.txt' }, CTX);
    assert.equal(r.status, 'failed_recoverable');
    assert.ok(r.reason.toLowerCase().includes('not found'));
  });

  console.log('\nlistFiles tests:');

  check('listFiles of dir containing .env → excludes .env', () => {
    const r = listFiles(config, { projectSlug: 'vfy', relativePath: '.' }, CTX);
    assert.equal(r.status, 'ok');
    const names = r.data.entries.map(e => e.name);
    assert.ok(names.includes('app.js'));
    assert.ok(names.includes('package.json'));
    assert.ok(!names.includes('.env'), '.env must be excluded');
  });

  // ── Cleanup ───────────────────────────────────────────────
  try { rmSync(DIR, { recursive: true, force: true }); } catch { /* best-effort */ }

  // ── Summary ───────────────────────────────────────────────
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
  console.error(err);
  try { rmSync(DIR, { recursive: true, force: true }); } catch { /* */ }
  process.exit(1);
});
