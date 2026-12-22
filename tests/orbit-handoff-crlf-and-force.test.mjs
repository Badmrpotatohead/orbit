import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { updateCategorizedHandoff } from '../src/handoff.js';

const fixturePath = path.resolve('tests/fixtures/worldgen-d389efa.md');
const fixtureContent = fs.readFileSync(fixturePath, 'utf8');

// Ensure CRLF and LF versions of the fixture
const crlfFixture = fixtureContent.replace(/\r?\n/g, '\r\n');
const lfFixture = fixtureContent.replace(/\r?\n/g, '\n');

function createTestAppConfig(tmpDir) {
  return {
    projects: {
      imagestudio: {
        path: tmpDir,
        display_name: 'Image Studio',
        context_dir: 'context',
      }
    }
  };
}

test('Test 1: CRLF handoff file, normal write (no force) succeeds, preserves summaries and reports count correctly', () => {
  const tmpDir = path.resolve('tests/fixtures/tmp-crlf-test-1-pass');
  const contextDir = path.join(tmpDir, 'context', 'handoffs');
  fs.mkdirSync(contextDir, { recursive: true });

  const targetFile = path.join(contextDir, 'worldgen.md');
  fs.writeFileSync(targetFile, crlfFixture, 'utf8');

  const appConfig = createTestAppConfig(tmpDir);

  const result = updateCategorizedHandoff('imagestudio', 'worldgen', 'Session summary for prompt 1001 test 1', appConfig);

  assert.equal(result.error, undefined, `Should not error on CRLF normal write: ${result.error}`);
  assert.ok(result.preservedSummaries > 0, `Preserved summaries count should be > 0 (got ${result.preservedSummaries})`);
  assert.ok(result.handoff.includes('Session summary for prompt 1001 test 1'), 'New summary should be present');
  assert.ok(result.handoff.includes('\r\n'), 'File should preserve CRLF line endings');

  // Verify file on disk
  const written = fs.readFileSync(targetFile, 'utf8');
  assert.ok(written.includes('\r\n'), 'Disk content should be CRLF');
  assert.ok(written.length > 15000, 'Disk file should retain all prior session summaries');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Test 2: CRLF handoff file, forced write succeeds and preserves prior summaries (preventing data loss)', () => {
  const tmpDir = path.resolve('tests/fixtures/tmp-crlf-test-2-pass');
  const contextDir = path.join(tmpDir, 'context', 'handoffs');
  fs.mkdirSync(contextDir, { recursive: true });

  const targetFile = path.join(contextDir, 'worldgen.md');
  fs.writeFileSync(targetFile, crlfFixture, 'utf8');

  const appConfig = createTestAppConfig(tmpDir);

  const result = updateCategorizedHandoff('imagestudio', 'worldgen', 'Session summary for prompt 1001 test 2 forced', appConfig, { force: true });

  assert.equal(result.error, undefined, `Force write on CRLF should succeed: ${result.error}`);
  assert.ok(result.preservedSummaries > 0, `Preserved summaries count should be > 0 (got ${result.preservedSummaries})`);
  assert.ok(result.handoff.includes('Session summary for prompt 1001 test 2 forced'), 'New summary should be present');
  assert.ok(result.handoff.includes('\r\n'), 'File should preserve CRLF line endings');

  // Verify file on disk
  const written = fs.readFileSync(targetFile, 'utf8');
  assert.ok(written.includes('\r\n'), 'Disk content should be CRLF');
  assert.ok(written.length > 15000, 'Disk file should retain all prior session summaries under force');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Test 3: LF handoff file, normal write has unchanged behavior and no regression', () => {
  const tmpDir = path.resolve('tests/fixtures/tmp-lf-test-3-pass');
  const contextDir = path.join(tmpDir, 'context', 'handoffs');
  fs.mkdirSync(contextDir, { recursive: true });

  const targetFile = path.join(contextDir, 'worldgen.md');
  fs.writeFileSync(targetFile, lfFixture, 'utf8');

  const appConfig = createTestAppConfig(tmpDir);

  const result = updateCategorizedHandoff('imagestudio', 'worldgen', 'Session summary for prompt 1001 test 3 LF', appConfig);

  assert.equal(result.error, undefined, `Normal write on LF should succeed: ${result.error}`);
  assert.ok(result.preservedSummaries > 0, `Preserved summaries count should be > 0 (got ${result.preservedSummaries})`);
  assert.ok(!result.handoff.includes('\r\n'), 'File should preserve LF line endings');

  const written = fs.readFileSync(targetFile, 'utf8');
  assert.ok(!written.includes('\r\n'), 'Disk content should stay LF');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Test 4: File with N prior summaries has N+1 present after write, newest first, none corrupted', () => {
  const tmpDir = path.resolve('tests/fixtures/tmp-n-summaries-test-4');
  fs.rmSync(tmpDir, { recursive: true, force: true });
  const contextDir = path.join(tmpDir, 'context', 'handoffs');
  fs.mkdirSync(contextDir, { recursive: true });

  const targetFile = path.join(contextDir, 'worldgen.md');

  // Start with fresh creation
  const appConfig = createTestAppConfig(tmpDir);

  // Write session 1
  const res1 = updateCategorizedHandoff('imagestudio', 'worldgen', 'Session 1 summary content', appConfig);
  assert.equal(res1.error, undefined);

  // Write session 2
  const res2 = updateCategorizedHandoff('imagestudio', 'worldgen', 'Session 2 summary content', appConfig);
  assert.equal(res2.error, undefined);
  assert.equal(res2.preservedSummaries, 1);

  // Write session 3
  const res3 = updateCategorizedHandoff('imagestudio', 'worldgen', 'Session 3 summary content', appConfig);
  assert.equal(res3.error, undefined);
  assert.equal(res3.preservedSummaries, 2);

  const finalContent = fs.readFileSync(targetFile, 'utf8');
  assert.ok(finalContent.includes('Session 3 summary content'), 'Session 3 should be present');
  assert.ok(finalContent.includes('Session 2 summary content'), 'Session 2 should be preserved');
  assert.ok(finalContent.includes('Session 1 summary content'), 'Session 1 should be preserved');

  // Order check: Session 3 (current) comes before Session 2/1 in file
  const idx3 = finalContent.indexOf('Session 3 summary content');
  const idx2 = finalContent.indexOf('Session 2 summary content');
  const idx1 = finalContent.indexOf('Session 1 summary content');

  assert.ok(idx3 < idx2 && idx2 < idx1, 'Sessions should be ordered newest first');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Test 5: NEGATIVE CONTROL (mandatory) - Unrecognizable structure without session markers is REFUSED in both normal and force modes', () => {
  const tmpDir = path.resolve('tests/fixtures/tmp-negative-control-test-5');
  const contextDir = path.join(tmpDir, 'context', 'handoffs');
  fs.mkdirSync(contextDir, { recursive: true });

  const targetFile = path.join(contextDir, 'worldgen.md');
  const corruptContent = '# Random Document\n\nThis is arbitrary markdown text with no session summary headers.\nIt has substantial text content.\nLine 4\nLine 5\nLine 6\nLine 7\nLine 8\nLine 9\nLine 10\n'.repeat(5);
  fs.writeFileSync(targetFile, corruptContent, 'utf8');

  const appConfig = createTestAppConfig(tmpDir);

  // Normal mode write must be refused
  const resNormal = updateCategorizedHandoff('imagestudio', 'worldgen', 'New summary on corrupt file', appConfig);
  assert.ok(resNormal.error, 'Normal mode must refuse malformed file without session headers');

  // Forced mode write MUST ALSO be refused to prevent data loss
  const resForce = updateCategorizedHandoff('imagestudio', 'worldgen', 'New summary on corrupt file force', appConfig, { force: true });
  assert.ok(resForce.error, 'Forced mode must ALSO refuse file without session headers to prevent data loss');

  // Verify file was NOT modified
  const contentAfter = fs.readFileSync(targetFile, 'utf8');
  assert.equal(contentAfter, corruptContent, 'Corrupt file content must remain completely untouched on disk');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Test 6: Line-ending preservation - CRLF stays CRLF, LF stays LF', () => {
  const tmpDir = path.resolve('tests/fixtures/tmp-line-ending-test-6');
  const contextDir = path.join(tmpDir, 'context', 'handoffs');
  fs.mkdirSync(contextDir, { recursive: true });

  const appConfig = createTestAppConfig(tmpDir);

  // CRLF test
  const crlfFile = path.join(contextDir, 'crlf.md');
  fs.writeFileSync(crlfFile, crlfFixture, 'utf8');
  updateCategorizedHandoff('imagestudio', 'crlf', 'Test CRLF preservation', appConfig);
  const crlfResult = fs.readFileSync(crlfFile, 'utf8');
  assert.ok(crlfResult.includes('\r\n'), 'CRLF file must remain CRLF after write');

  // LF test
  const lfFile = path.join(contextDir, 'lf.md');
  fs.writeFileSync(lfFile, lfFixture, 'utf8');
  updateCategorizedHandoff('imagestudio', 'lf', 'Test LF preservation', appConfig);
  const lfResult = fs.readFileSync(lfFile, 'utf8');
  assert.ok(!lfResult.includes('\r\n'), 'LF file must remain LF after write');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Integration Test: Real artifact round-trip verification (Image Studio d389efa worldgen.md)', () => {
  const tmpDir = path.resolve('tests/fixtures/tmp-real-artifact-integration');
  const contextDir = path.join(tmpDir, 'context', 'handoffs');
  fs.mkdirSync(contextDir, { recursive: true });

  const targetFile = path.join(contextDir, 'worldgen.md');
  fs.writeFileSync(targetFile, crlfFixture, 'utf8');

  const appConfig = createTestAppConfig(tmpDir);

  // Perform round-trip update
  const result = updateCategorizedHandoff('imagestudio', 'worldgen', 'Integration test session summary for prompt 1001', appConfig);

  assert.equal(result.error, undefined, `Real artifact update should succeed: ${result.error}`);
  assert.ok(result.preservedSummaries > 0, `Real artifact should preserve prior session summaries (got ${result.preservedSummaries})`);
  
  const written = fs.readFileSync(targetFile, 'utf8');
  assert.ok(written.includes('Integration test session summary for prompt 1001'), 'New summary should be present');
  assert.ok(written.includes('CANONICAL FIXED POINTS'), 'Historical worldgen content should be intact');
  assert.ok(written.includes('SCORING POLICY v4'), 'Historical scoring section should be intact');
  assert.ok(written.includes('\r\n'), 'Real artifact CRLF line endings should be preserved');
  assert.ok(written.length > 15000, 'Written file length should preserve all session history');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
