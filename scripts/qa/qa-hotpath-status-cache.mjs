// qa-hotpath-status-cache.mjs — Orbit-specific QA script (Prompt #2142)
//
// Verifies the hot-path caches added by Prompt #2142:
//   HOTPATH-001 — parseCompletionLogAsync mtime+size cache (the `/status` path)
//   HOTPATH-005 — readExternalEntries mtime+size cache (the `/completions` path)
//   HOTPATH-003 — `/status` invokes getQueue() exactly once per request
//
// Cache-read assertion technique: write content A, prime the cache, then
// overwrite the file with same-byte-length content B and restore the original
// mtime via utimesSync. The stat signature (mtimeMs + size) is then identical,
// so a correct cache MUST return the cached A result — if it re-reads the file
// it would surface B. This is an observational "zero reads" proof: a cache hit
// performs no archive/log read, so the stale B content is never seen.

import { mkdtempSync, writeFileSync, statSync, utimesSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { parseCompletionLogAsync } from '../../src/parser.js';
import { readExternalEntries } from '../../src/completion-log.js';

const checks = [];
const failed = [];
const notes = [];
function check(name, pass, message) {
  checks.push({ name, pass, message: pass ? 'OK' : message });
  if (!pass) failed.push({ name, message });
  return pass;
}

const start = Date.now();
let envError = null;
const tmp = mkdtempSync(join(tmpdir(), 'orbit-hotpath-'));

try {
  // ── HOTPATH-001 — parseCompletionLogAsync mtime+size cache ────────────────
  const logPath  = join(tmp, 'COMPLETION_LOG.md');
  const contentA = '# Completion Log\n\n## PROMPT #100 — Alpha\n**Status:** Shipped\n';
  const contentB = '# Completion Log\n\n## PROMPT #200 — Bravo\n**Status:** Shipped\n';
  if (contentA.length !== contentB.length) {
    envError = 'test fixture error: content A/B length mismatch';
    throw new Error(envError);
  }

  // Pin mtime to a whole-second Date so it is represented as an exact integer
  // ms — utimesSync with a sub-ms Date rounds, which would drift the signature.
  const fixedTime = new Date(Math.floor(Date.now() / 1000) * 1000);
  writeFileSync(logPath, contentA);
  utimesSync(logPath, fixedTime, fixedTime);
  const st = statSync(logPath);
  const r1 = await parseCompletionLogAsync(logPath);
  check('HOTPATH-001 first call (cache MISS) parses content A',
    !!r1.lastCompleted && r1.lastCompleted.number === '100',
    `expected lastCompleted #100, got ${JSON.stringify(r1.lastCompleted)}`);
  notes.push(`HOTPATH-001 call 1 (miss): 1 log read+parse, lastCompleted=#${r1.lastCompleted && r1.lastCompleted.number}`);

  writeFileSync(logPath, contentB);                 // file now holds #200
  utimesSync(logPath, fixedTime, fixedTime);        // same mtime, same size
  const st2 = statSync(logPath);
  if (st2.mtimeMs !== st.mtimeMs || st2.size !== st.size) {
    envError = `could not hold stat signature (mtime ${st.mtimeMs}->${st2.mtimeMs}, size ${st.size}->${st2.size})`;
    throw new Error(envError);
  }
  const r2 = await parseCompletionLogAsync(logPath);
  check('HOTPATH-001 second call (cache HIT) performs ZERO log/archive reads',
    !!r2.lastCompleted && r2.lastCompleted.number === '100',
    `cache miss — file was re-read (got #${r2.lastCompleted && r2.lastCompleted.number}, expected cached #100)`);
  notes.push(`HOTPATH-001 call 2 (hit, identical mtime+size): 0 reads — stale on-disk #200 NOT surfaced, served cached #100`);

  const contentC = contentB + '\n## PROMPT #300 — Charlie\n**Status:** Shipped\n';
  writeFileSync(logPath, contentC);                 // genuine change: size + mtime differ
  const r3 = await parseCompletionLogAsync(logPath);
  check('HOTPATH-001 cache invalidates on a real file change',
    !!r3.lastCompleted && r3.lastCompleted.number === '300' && r3.count === 2,
    `expected #300/count2 after change, got #${r3.lastCompleted && r3.lastCompleted.number}/count${r3.count}`);
  notes.push(`HOTPATH-001 call 3 (miss, file changed): 1 read+parse, lastCompleted=#${r3.lastCompleted && r3.lastCompleted.number}`);

  // ── HOTPATH-005 — readExternalEntries mtime+size cache ────────────────────
  const extPath = join(tmp, 'EXT_LOG.md');
  const extHead =
    '# Completion Log\n\n## PROMPT #1 — Seed\n**Status:** Shipped\n\n' +
    '<!-- ORBIT_EXTERNAL_CHANGES_START -->\n' +
    '| Commit | Description | Date | Source |\n' +
    '|--------|-------------|------|--------|\n';
  const extA = extHead + '| abc1234 | First | 2026-05-17 | cli |\n';
  const extB = extHead + '| def5678 | First | 2026-05-17 | cli |\n';   // same length, diff commit
  if (extA.length !== extB.length) {
    envError = 'test fixture error: external A/B length mismatch';
    throw new Error(envError);
  }

  writeFileSync(extPath, extA);
  utimesSync(extPath, fixedTime, fixedTime);
  const est = statSync(extPath);
  const e1 = readExternalEntries(extPath);
  check('HOTPATH-005 first call (cache MISS) parses external section A',
    e1.length === 1 && e1[0].commit === 'abc1234',
    `expected 1 row commit abc1234, got ${JSON.stringify(e1)}`);
  notes.push(`HOTPATH-005 call 1 (miss): 1 log read, ${e1.length} external row(s)`);

  writeFileSync(extPath, extB);                      // file now holds def5678
  utimesSync(extPath, fixedTime, fixedTime);         // same mtime, same size
  const est2 = statSync(extPath);
  if (est2.mtimeMs !== est.mtimeMs || est2.size !== est.size) {
    envError = `could not hold external stat signature (mtime ${est.mtimeMs}->${est2.mtimeMs}, size ${est.size}->${est2.size})`;
    throw new Error(envError);
  }
  const e2 = readExternalEntries(extPath);
  check('HOTPATH-005 second call (cache HIT) performs ZERO log/archive reads',
    e2.length === 1 && e2[0].commit === 'abc1234',
    `cache miss — file was re-read (got commit ${e2[0] && e2[0].commit}, expected cached abc1234)`);
  notes.push(`HOTPATH-005 call 2 (hit, identical mtime+size): 0 reads — stale on-disk def5678 NOT surfaced, served cached abc1234`);

  const extC = extB + '| 9990000 | Second | 2026-05-17 | cli |\n';
  writeFileSync(extPath, extC);                      // genuine change
  const e3 = readExternalEntries(extPath);
  check('HOTPATH-005 cache invalidates on a real file change',
    e3.length === 2 && e3[0].commit === 'def5678' && e3[1].commit === '9990000',
    `expected 2 rows after change, got ${JSON.stringify(e3)}`);
  notes.push(`HOTPATH-005 call 3 (miss, file changed): 1 read, ${e3.length} external row(s)`);

  // ── HOTPATH-003 — `/status` calls getQueue() exactly once per request ─────
  const here       = dirname(fileURLToPath(import.meta.url));
  const serverPath = resolve(here, '../../src/server.js');
  const serverSrc  = readFileSync(serverPath, 'utf8');

  function routeBlock(src, marker) {
    const i = src.indexOf(marker);
    if (i === -1) return null;
    // Walk to the end of the arrow-function handler: first `});` after the marker.
    const end = src.indexOf('\n  });', i);
    return end === -1 ? src.slice(i) : src.slice(i, end + 6);
  }
  const occurrences = (s, sub) => s.split(sub).length - 1;

  const statusBlock = routeBlock(serverSrc, "app.get('/status', async");
  if (!statusBlock) { envError = "could not locate `/status` route in server.js"; throw new Error(envError); }
  const statusGetQueue = occurrences(statusBlock, 'getQueue(');
  check('HOTPATH-003 `/status` invokes getQueue() exactly once',
    statusGetQueue === 1,
    `getQueue() appears ${statusGetQueue}× in the /status handler (expected 1)`);
  check('HOTPATH-003 `/status` passes the shared queue into enrichWithColor',
    /enrichWithColor\(\s*s\s*,\s*queue\s*\)/.test(statusBlock) && !/\.map\(enrichWithColor\)/.test(statusBlock),
    'expected `enrichWithColor(s, queue)` and no bare `.map(enrichWithColor)` in /status');
  notes.push(`HOTPATH-003 /status getQueue() call count = ${statusGetQueue} (was 1 per project = 13 before #2142)`);

  const checkBlock = routeBlock(serverSrc, "app.get('/check/:nonce', async");
  if (checkBlock) {
    const checkGetQueue = occurrences(checkBlock, 'getQueue(');
    check('HOTPATH-003 `/check/:nonce` invokes getQueue() exactly once',
      checkGetQueue === 1,
      `getQueue() appears ${checkGetQueue}× in the /check/:nonce handler (expected 1)`);
  }

  const guardOk = /function enrichWithColor\(status, queueArg\)/.test(serverSrc)
    && /Array\.isArray\(queueArg\)\s*\?\s*queueArg\s*:\s*getQueue\(\)/.test(serverSrc);
  check('HOTPATH-003 enrichWithColor has the Array.isArray queue guard',
    guardOk,
    'enrichWithColor should accept (status, queueArg) and guard with Array.isArray');
} catch (err) {
  if (!envError) {
    check('qa-hotpath-status-cache ran without error', false, String(err && err.message || err));
  }
} finally {
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
}

const pass = failed.length === 0 && !envError;
for (const n of notes) console.error('  · ' + n);
console.error(`qa-hotpath-status-cache: ${pass ? 'PASS' : 'FAIL'} — ${checks.length} checks, ${failed.length} failed`);
console.log(JSON.stringify({
  script: 'qa-hotpath-status-cache',
  pass,
  checks,
  failed,
  skipped: false,
  environment_error: envError,
  duration_ms: Date.now() - start,
}));
process.exit(pass ? 0 : 1);
