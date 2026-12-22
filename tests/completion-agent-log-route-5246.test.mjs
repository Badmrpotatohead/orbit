import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { completionAgentCleanSiblingPath, readCompletionAgentLogFile } from '../src/completion-agent-log.js';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('completion routes explicitly split clean-preferred and raw behavior', () => {
  assert.match(
    serverSource,
    /app\.get\('\/api\/completions\/:slug\/:promptNum\/log', \(req, res\) => _handleCompletionAgentLogRequest\(req, res, \{ preferClean: true \}\)\)/,
  );
  assert.match(
    serverSource,
    /app\.get\('\/api\/completions\/:slug\/:promptNum\/raw-log', \(req, res\) => _handleCompletionAgentLogRequest\(req, res, \{ preferClean: false \}\)\)/,
  );
  assert.match(serverSource, /const filename = basename\(selectedLog\.path\)/);
  assert.match(serverSource, /res\.send\(selectedLog\.buffer\.toString\('utf8'\)\)/);
  assert.match(serverSource, /const selectedLog = readCompletionAgentLogFile\(logPath, \{ preferClean \}\)/);
  assert.match(serverSource, /formatCompletionAgentLogPreview\(selectedLog\.buffer\)/);
});

test('PTY replay resolves a surviving sidecar before declaring the base log missing', () => {
  assert.match(serverSource, /resolveNewestPromptReplayArtifact/);
  assert.match(serverSource, /artifact = selectArtifactForLog\(lookup\.found \? lookup\.logPath : null\)/);
  assert.match(serverSource, /artifact = await resolveNewestPromptReplayArtifact\(promptNum, slug\)/);
  assert.match(serverSource, /source: artifact\.source/);
  assert.match(serverSource, /artifact\.source === 'pty\.raw' \? existsSync\(`\$\{artifact\.path\}\.complete`\) : true/);
});

test('completed-card log helper uses the exact non-empty clean sibling', () => {
  const rawPath = join('tests', 'fixtures', '5246-attempt--q5246.log');
  const cleanPath = completionAgentCleanSiblingPath(rawPath);
  assert.equal(cleanPath, join('tests', 'fixtures', '5246-attempt--q5246.clean.log'));

  const reads = new Map([
    [rawPath, Buffer.from('RAW ATTEMPT')],
    [cleanPath, Buffer.from('CLEAN ATTEMPT')],
  ]);
  const result = readCompletionAgentLogFile(rawPath, { preferClean: true, readFile: (path) => reads.get(path) });

  assert.equal(result.path, cleanPath);
  assert.equal(basename(result.path), '5246-attempt--q5246.clean.log');
  assert.equal(result.buffer.toString('utf8'), 'CLEAN ATTEMPT');
});

test('empty, missing, and unreadable clean siblings fall back to the same raw path', () => {
  const rawPath = join('tests', 'fixtures', '5246-fallback--q5246.log');
  const cleanPath = completionAgentCleanSiblingPath(rawPath);
  const rawBuffer = Buffer.from('RAW FALLBACK');

  for (const readFile of [
    (path) => path === cleanPath ? Buffer.alloc(0) : rawBuffer,
    (path) => path === cleanPath ? (() => { throw new Error('missing'); })() : rawBuffer,
    (path) => path === cleanPath ? (() => { throw new Error('unreadable'); })() : rawBuffer,
  ]) {
    const result = readCompletionAgentLogFile(rawPath, { preferClean: true, readFile });
    assert.equal(result.path, rawPath);
    assert.equal(result.buffer, rawBuffer);
  }
});

test('raw-log helper remains raw and queue-row pairing outranks other attempts', () => {
  const firstRaw = join('tests', 'fixtures', '5246-orbit--q1001.log');
  const secondRaw = join('tests', 'fixtures', '5246-orbit--q1002.log');
  const reads = new Map([
    [firstRaw, Buffer.from('RAW FIRST')],
    [completionAgentCleanSiblingPath(firstRaw), Buffer.from('CLEAN FIRST')],
    [secondRaw, Buffer.from('RAW SECOND')],
    [completionAgentCleanSiblingPath(secondRaw), Buffer.from('CLEAN SECOND')],
  ]);

  const exactPair = readCompletionAgentLogFile(secondRaw, { preferClean: true, readFile: (path) => reads.get(path) });
  const rawRoute = readCompletionAgentLogFile(secondRaw, { preferClean: false, readFile: (path) => reads.get(path) });

  assert.equal(exactPair.path, completionAgentCleanSiblingPath(secondRaw));
  assert.equal(exactPair.buffer.toString('utf8'), 'CLEAN SECOND');
  assert.equal(rawRoute.path, secondRaw);
  assert.equal(rawRoute.buffer.toString('utf8'), 'RAW SECOND');
});
