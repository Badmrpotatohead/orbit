// qa-hotpath-completion-stat-sig.mjs
//
// Verifies HOTPATH-009:
// - a parser cache hit performs no rotated-archive directory scan
// - a new COMPLETION_LOG.NNN.md archive is discovered after the archive-list TTL
// - summary-cache invalidation still notices rotated archive stat changes

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  parseCompletionEntriesAsync,
  parseCompletionLogAsync,
} from '../../src/parser.js';
import {
  __getArchiveFilesReaddirCountForTest,
  __resetArchiveFilesCacheForTest,
  COMPLETION_ARCHIVE_FILES_TTL_MS,
} from '../../src/completion-log.js';

const checks = [];
const failed = [];

function check(name, pass, message) {
  checks.push({ name, pass, message: pass ? 'OK' : message });
  if (!pass) failed.push({ name, message });
}

const start = Date.now();
const tmp = mkdtempSync(join(tmpdir(), 'orbit-hotpath-009-'));
const logPath = join(tmp, 'COMPLETION_LOG.md');

try {
  writeFileSync(logPath, '# Completion Log\n\n## PROMPT #100 - Active\n**Status:** Shipped\n');
  __resetArchiveFilesCacheForTest();

  const first = await parseCompletionEntriesAsync(logPath);
  check('first parse warms entries cache',
    first.length === 1 && first[0].number === '100',
    `expected active entry #100, got ${JSON.stringify(first)}`);

  const beforeHit = __getArchiveFilesReaddirCountForTest();
  const second = await parseCompletionEntriesAsync(logPath);
  const afterHit = __getArchiveFilesReaddirCountForTest();
  check('entries cache hit performs zero rotated-archive readdirSync calls',
    beforeHit === afterHit && second.length === 1 && second[0].number === '100',
    `readdir count changed ${beforeHit}->${afterHit}, entries=${JSON.stringify(second)}`);

  const summary1 = await parseCompletionLogAsync(logPath);
  check('summary cache starts with active count',
    summary1.count === 1 && summary1.lastCompleted?.number === '100',
    `expected summary count 1/#100, got ${JSON.stringify(summary1)}`);

  const archivePath = join(tmp, 'COMPLETION_LOG.001.md');
  writeFileSync(archivePath, '# Archive\n\n## PROMPT #101 - Rotated\n**Status:** Shipped\n');

  await sleep(COMPLETION_ARCHIVE_FILES_TTL_MS + 250);

  const afterTtl = await parseCompletionEntriesAsync(logPath);
  check('new rotated archive is visible after archive-list TTL',
    afterTtl.length === 2 && afterTtl.some(e => e.number === '101'),
    `expected active + rotated entries after TTL, got ${JSON.stringify(afterTtl)}`);

  const summary2 = await parseCompletionLogAsync(logPath);
  check('summary cache invalidates after new rotated archive appears',
    summary2.count === 2 && summary2.lastCompleted?.number === '101',
    `expected summary count 2/#101, got ${JSON.stringify(summary2)}`);

  writeFileSync(archivePath, '# Archive\n\n## PROMPT #102 - Rotated Change\n**Status:** Shipped\n');
  const summary3 = await parseCompletionLogAsync(logPath);
  check('summary cache invalidates on known rotated archive mtime/size change',
    summary3.count === 2 && summary3.lastCompleted?.number === '102',
    `expected summary count 2/#102, got ${JSON.stringify(summary3)}`);
} catch (err) {
  check('qa-hotpath-completion-stat-sig ran without error', false, String(err?.stack || err?.message || err));
} finally {
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
}

const pass = failed.length === 0;
console.error(`qa-hotpath-completion-stat-sig: ${pass ? 'PASS' : 'FAIL'} - ${checks.length} checks, ${failed.length} failed`);
console.log(JSON.stringify({
  script: 'qa-hotpath-completion-stat-sig',
  pass,
  ttl_ms: COMPLETION_ARCHIVE_FILES_TTL_MS,
  readdir_count: __getArchiveFilesReaddirCountForTest(),
  checks,
  failed,
  duration_ms: Date.now() - start,
}));
process.exit(pass ? 0 : 1);
