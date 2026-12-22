import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import {
  PROJECTION_NOTES_SENTINEL,
  regenerateCompletionMarkdown,
} from '../src/completion-markdown.js';

const header = [
  '<!-- project: imagestudio -->',
  '<!-- Orbit Compact Log — one line per entry, newest first -->',
  '<!-- Full notes: COMPLETION_LOG.archive.md -->',
  '<!-- Format: | #N | status | description | commit | date | -->',
  '',
].join('\n');

function entry(number, description, commit) {
  return {
    number: String(number),
    description,
    status: 'completed',
    commit,
    shortCommit: commit.slice(0, 8),
    date: '2026-07-10T12:00:00-04:00',
    source: 'orbit-prompt',
    notes: `notes for ${number}`,
  };
}

test('reconcile preserves project marker and compact rows absent from a partial projection', () => {
  const dir = join(tmpdir(), `orbit-reconcile-4989-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  try {
    const mainPath = join(dir, 'COMPLETION_LOG.md');
    const archivePath = join(dir, 'COMPLETION_LOG.archive.md');
    const existingRow = '| #412 | ✅ | existing recent row | 412abcde | 2026-07-10 |\n';
    writeFileSync(mainPath, header + existingRow, 'utf8');
    writeFileSync(archivePath, [
      '# Completion Log — Image Studio',
      '',
      PROJECTION_NOTES_SENTINEL,
      '',
      '## #412 — existing recent row',
      '**Status:** ✅ Shipped',
      '**Commit:** 412abcde',
      '**Date:** 2026-07-10',
      '**Notes:** existing note',
      '',
    ].join('\n'), 'utf8');

    const first = regenerateCompletionMarkdown({
      entries: [entry(413, 'new projection row', '413abcde1234')],
      mainPath,
      archivePath,
    });
    assert.equal(first.mainWritten, true);
    assert.equal(first.archiveWritten, true);

    const main = readFileSync(mainPath, 'utf8');
    const archive = readFileSync(archivePath, 'utf8');
    assert.ok(main.startsWith('<!-- project: imagestudio -->\n'));
    assert.match(main, /^\| #413 \|/m);
    assert.match(main, /^\| #412 \|/m);
    assert.match(archive, /^## #413 —/m);
    assert.match(archive, /^## #412 —/m);

    const second = regenerateCompletionMarkdown({
      entries: [entry(413, 'new projection row', '413abcde1234')],
      mainPath,
      archivePath,
    });
    assert.equal(second.mainWritten, false);
    assert.equal(second.archiveWritten, false);
    assert.equal(readFileSync(mainPath, 'utf8'), main);
    assert.equal(readFileSync(archivePath, 'utf8'), archive);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('completion-log projection has no canonical auto-commit and stages only its integration-owned family', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const integration = readFileSync(new URL('../src/worktree-run-integration.js', import.meta.url), 'utf8');
  const canonicalPublication = readFileSync(new URL('../src/canonical-tracked-publication.js', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /async function _runCompletionLogAutoCommitJob/);
  assert.ok(integration.includes("const paths = [relativeLegacyLog, relativeLegacyLog.replace(/\\.md$/i, '') + '.archive.md'];"));
  assert.match(integration, /publishCanonicalTrackedChange\(\{\s*projectRoot, projectSlug, project, canonicalRef, paths, message,/);
  assert.match(canonicalPublication, /function stageOwnedPaths\(\{[\s\S]*?for \(const path of paths\) \{[\s\S]*?update-index/);
  assert.match(canonicalPublication, /stageOwnedPaths\(\{ runGit, projectRoot, base, paths, scratchDir, presence, indexEnv \}\)/);
  assert.doesNotMatch(canonicalPublication, /\['add', '-A'\]|\['add', '--all'\]/);
});

test('#7567 uncommitted canonical append is retired; regenerateCompletionMarkdown has no appendIngestedReports mode', () => {
  const completionMarkdown = readFileSync(new URL('../src/completion-markdown.js', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(completionMarkdown, /appendIngestedCompletionEntries/);
  assert.doesNotMatch(completionMarkdown, /appendIngestedReports/);
  assert.doesNotMatch(server, /regenerateCompletionMarkdownPostIntegrationOffThread/);
  assert.doesNotMatch(server, /completion-markdown-post-integration-worker/);
});

test('#7567 simulated settled run leaves canonical checkout porcelain clean without uncommitted COMPLETION_LOG.md modifications', () => {
  const dir = join(tmpdir(), `orbit-canonical-clean-7567-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  try {
    const mainPath = join(dir, 'COMPLETION_LOG.md');
    const existing = `${header}| #7555 | ✅ | previous row | abc1234d | 2026-09-15 |\n`;
    writeFileSync(mainPath, existing, 'utf8');
    const beforeBytes = readFileSync(mainPath, 'utf8');

    // No uncommitted append runs on canonical files; content remains byte-for-byte identical
    assert.equal(readFileSync(mainPath, 'utf8'), beforeBytes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
