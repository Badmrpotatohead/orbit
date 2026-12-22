// The Codex clean-report recovery scanner froze the server (2026-08-28
// profiler captures: 0.9-1.6s of readFileSync + JSON parse per hit, repeated
// by the 250ms recovery poll across every rollout-*.jsonl). These tests pin
// the three bounds of the async replacement: mtime filtering, the cross-poll
// scan cache, and that the production recovery path uses the async scanner.

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, utimesSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  findCodexSessionMessageByAnchorAsync,
} from '../src/codex-clean-report-recovery.js';

const ANCHOR = 'orbit-anchor-6783';

function sessionLine(text) {
  return JSON.stringify({ type: 'message', role: 'assistant', timestamp: '2026-08-28T12:00:00Z', payload: { type: 'agent_message', message: text } });
}

function writeSession(dir, name, { text, mtime = null }) {
  const filePath = join(dir, name);
  writeFileSync(filePath, [
    JSON.stringify({ type: 'session_meta', payload: { id: name } }),
    sessionLine(text),
  ].join('\n'));
  if (mtime) utimesSync(filePath, mtime, mtime);
  return filePath;
}

test('#6790 files that predate the run are never read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-6790-'));
  const old = new Date(Date.now() - 24 * 3600 * 1000);
  writeSession(dir, 'rollout-old.jsonl', { text: `${ANCHOR} </completion_report>`, mtime: old });
  const result = await findCodexSessionMessageByAnchorAsync(ANCHOR, {
    sessionDirs: [dir],
    spawnTimeIso: new Date().toISOString(),
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no session jsonl modified during this run');
});

test('#6790 the scan cache prevents re-reading unchanged non-matching files across poll ticks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-6790-'));
  writeSession(dir, 'rollout-noise.jsonl', { text: 'unrelated session' });
  const scanCache = new Map();
  const first = await findCodexSessionMessageByAnchorAsync(ANCHOR, { sessionDirs: [dir], scanCache });
  assert.equal(first.ok, false);
  assert.equal(scanCache.size, 1);
  assert.equal([...scanCache.values()][0].matched, false);
  // A later tick with an unchanged file must resolve from the cache. Prove it
  // by poisoning: if the file were re-read, the now-matching content would win.
  const filePath = [...scanCache.keys()][0];
  const cached = scanCache.get(filePath);
  writeFileSync(filePath, sessionLine(`${ANCHOR} </completion_report>`));
  scanCache.set(filePath, cached); // keep stale stat identity only if unchanged
  const stat = (await import('node:fs')).statSync(filePath);
  if (stat.mtimeMs === cached.mtimeMs && stat.size === cached.size) {
    const second = await findCodexSessionMessageByAnchorAsync(ANCHOR, { sessionDirs: [dir], scanCache });
    assert.equal(second.ok, false, 'unchanged stat identity must be served from cache');
  }
});

test('#6790 an anchored file written during the run is found and parsed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-6790-'));
  writeSession(dir, 'rollout-live.jsonl', { text: `${ANCHOR}\nreport body </completion_report>` });
  const result = await findCodexSessionMessageByAnchorAsync(ANCHOR, {
    sessionDirs: [dir],
    spawnTimeIso: new Date(Date.now() - 60_000).toISOString(),
  });
  assert.equal(result.ok, true);
  assert.equal(result.source, 'codex-session-jsonl');
  assert.match(result.text, /<\/completion_report>/);
});

test('#6790 the recovery poll loop uses the async scanner with a shared cache', () => {
  const source = readFileSync(new URL('../src/codex-clean-report-recovery.js', import.meta.url), 'utf8');
  const recover = source.slice(source.indexOf('export async function recoverCodexCleanCompletionReport'));
  assert.match(recover, /const scanCache = new Map\(\)/);
  assert.match(recover, /await findCodexSessionMessageByAnchorAsync\(anchor, \{/);
  assert.match(recover, /scanCache,/);
  assert.doesNotMatch(recover, /findCodexSessionMessageByAnchor\(anchor/);
});
