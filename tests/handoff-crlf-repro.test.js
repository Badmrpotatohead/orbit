import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { updateCategorizedHandoff } from '../src/handoff.js';

const fixturePath = path.resolve('tests/fixtures/worldgen-d389efa.md');
const fixtureContent = fs.readFileSync(fixturePath, 'utf8');

// Ensure CRLF version of the fixture for tests
const crlfFixture = fixtureContent.replace(/\r?\n/g, '\r\n');

test('PRE-FIX DEMO: Test 1 - CRLF handoff file normal write fails with header error on current code', () => {
  const tmpDir = path.resolve('tests/fixtures/tmp-crlf-test-1');
  const contextDir = path.join(tmpDir, 'context', 'handoffs');
  fs.mkdirSync(contextDir, { recursive: true });

  const targetFile = path.join(contextDir, 'worldgen.md');
  fs.writeFileSync(targetFile, crlfFixture, 'utf8');

  const appConfig = {
    projects: {
      imagestudio: {
        path: tmpDir,
        display_name: 'Image Studio',
        context_dir: 'context',
      }
    }
  };

  const result = updateCategorizedHandoff('imagestudio', 'worldgen', 'New test session content for prompt 1000', appConfig);

  console.log('[PRE-FIX Test 1 Result]', result.error || `Success (preserved: ${result.preservedSummaries})`);
  
  // Clean up
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('PRE-FIX DEMO: Test 2 - CRLF handoff file forced write loses all session summaries on current code', () => {
  const tmpDir = path.resolve('tests/fixtures/tmp-crlf-test-2');
  const contextDir = path.join(tmpDir, 'context', 'handoffs');
  fs.mkdirSync(contextDir, { recursive: true });

  const targetFile = path.join(contextDir, 'worldgen.md');
  fs.writeFileSync(targetFile, crlfFixture, 'utf8');

  const appConfig = {
    projects: {
      imagestudio: {
        path: tmpDir,
        display_name: 'Image Studio',
        context_dir: 'context',
      }
    }
  };

  const result = updateCategorizedHandoff('imagestudio', 'worldgen', 'New test session content for prompt 1000', appConfig, { force: true });

  console.log('[PRE-FIX Test 2 Result]', result.error || `Success (preservedSummaries: ${result.preservedSummaries}, written len: ${result.handoff?.length})`);

  // Clean up
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
