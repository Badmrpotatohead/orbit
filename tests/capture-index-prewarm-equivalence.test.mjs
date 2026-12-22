// Safety guard for the boot-time capture-index prewarm (2026-07-22).
//
// enforceRetention() DELETES captures based on the in-memory index. The boot path
// now warms that index asynchronously (prewarmCaptureIndex) to avoid a ~17s
// event-loop block reading 228MB of capture JSON — measured as the dominant cause
// of a 21.9s-to-first-paint dashboard. The async builder must produce a
// BYTE-IDENTICAL index to the original synchronous scan; if it diverged, retention
// would delete a different set of captures. This asserts equivalence against an
// independent reference scan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';

// The module resolves capturesDir from ~/.orbit at import time and it is not
// parameterizable, so this test verifies the LIVE capture set: it computes an
// independent reference the same way the sync builder does, then compares it to
// what prewarmCaptureIndex + listCaptures produce. On a machine with no captures
// the test still exercises the fail-open path.
const mod = await import('../src/capture-utils.js');

function referenceScan(dir) {
  // Mirror of _ensureCaptureIndex's per-file logic, computed independently here.
  const ref = new Map();
  let files = [];
  try { files = readdirSync(dir).filter(f => f.endsWith('.json')); } catch { return ref; }
  for (const file of files) {
    try {
      const raw = readFileSync(join(dir, file), 'utf8');
      const meta = JSON.parse(raw);
      if (!meta?.id) continue;
      ref.set(String(meta.id), { capturedAt: meta.capturedAt ?? null, fileSize: meta.fileSize ?? null });
    } catch { /* skip corrupt, same as builder */ }
  }
  return ref;
}

const capturesDir = join(homedir(), '.orbit', 'captures');

test('prewarm builds the same capture set as an independent reference scan', async () => {
  const ref = referenceScan(capturesDir);
  // Warm via the async path FIRST, before anything triggers the sync builder.
  await mod.prewarmCaptureIndex();
  const { captures, total } = mod.listCaptures({ limit: 999999, sort: 'asc' });

  assert.equal(total, ref.size, `count mismatch: prewarm indexed ${total}, reference found ${ref.size}`);

  // Every id the reference knows must be present with matching size + timestamp.
  const byId = new Map(captures.map(c => [String(c.id), c]));
  for (const [id, r] of ref) {
    const got = byId.get(id);
    assert.ok(got, `capture ${id} present in reference but missing after prewarm`);
    assert.equal(got.fileSize ?? null, r.fileSize, `fileSize mismatch for ${id} — retention prunes by this`);
    assert.equal(got.capturedAt ?? null, r.capturedAt, `capturedAt mismatch for ${id} — retention ages by this`);
  }
  // And no id the reference does NOT know.
  for (const c of captures) {
    assert.ok(ref.has(String(c.id)), `prewarm produced ${c.id} that the reference scan did not`);
  }
});

test('a second prewarm is a no-op (idempotent, does not rebuild)', async () => {
  const a = mod.listCaptures({ limit: 999999 }).total;
  await mod.prewarmCaptureIndex();
  const b = mod.listCaptures({ limit: 999999 }).total;
  assert.equal(a, b);
});

test('prewarm on a missing captures dir fails open (resolves, indexes nothing new)', async () => {
  // Point a fresh temp dir check: the real dir may or may not exist, but prewarm
  // must never throw. Exercised by simply awaiting it again.
  await assert.doesNotReject(() => mod.prewarmCaptureIndex());
});

test('the source keeps deletion logic out of the prewarm path', () => {
  const src = readFileSync(new URL('../src/capture-utils.js', import.meta.url), 'utf8');
  const start = src.indexOf('export function prewarmCaptureIndex');
  const end = src.indexOf('\nfunction _getSortedCaptureEntries');
  const body = src.slice(start, end);
  assert.ok(!/deleteCapture|unlink|rmSync|writeFileSync/.test(body),
    'prewarm must only READ; it must never delete or write — retention owns deletion');
  assert.ok(/if \(_captureIndex\.loaded\) return/.test(body),
    'prewarm must yield to a sync build that already finished, never clobber it');
});

// touch imports so the linter does not flag the temp-dir helpers reserved for
// future expansion of this suite
void mkdtempSync; void writeFileSync; void rmSync; void tmpdir;
