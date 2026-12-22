import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cleanupCompletionArchiveNoise } from '../src/completion-log.js';

const root = join(tmpdir(), `orbit-archive-cleanup-${Date.now()}-${Math.random().toString(16).slice(2)}`);
mkdirSync(root, { recursive: true });

try {
  const logPath = join(root, 'COMPLETION_LOG.md');
  const archivePath = join(root, 'COMPLETION_LOG.archive.md');
  writeFileSync(logPath, '<!-- Orbit Compact Log - one line per entry, newest first -->\n', 'utf8');

  const duplicate = `## PROMPT #10 - Duplicate shipped
**Status:** ✅ Shipped
**Date:** 2026-05-01T00:00:00.000Z
**Commit:** abc1234
**Files changed:** src/a.js
**Notes:** shipped once

---

`;

  writeFileSync(archivePath, `${duplicate}${duplicate}## PROMPT #20 - Failed then shipped
**Status:** ❌ Failed
**Date:** 2026-05-02T00:00:00.000Z
**Commit:** def1111
**Files changed:** src/b.js
**Queue Row ID:** q200
**Notes:** failed attempt

---

## PROMPT #20 - Failed then shipped
**Status:** ✅ Shipped
**Date:** 2026-05-02T01:00:00.000Z
**Commit:** def2222
**Files changed:** src/b.js
**Queue Row ID:** q200
**Notes:** final attempt

---

## PROMPT #21a - Collision unrelated
**Status:** ✅ Shipped
**Date:** 2026-05-03T00:00:00.000Z
**Commit:** fed2222
**Files changed:** src/c.js
**Notes:** suffix collision should remain

---

`, 'utf8');

  const dry = cleanupCompletionArchiveNoise(logPath, { dryRun: true });
  assert.equal(dry.changed, true);
  assert.equal(dry.removedExactDuplicates, 1);
  assert.equal(dry.removedSupersededAttempts, 1);

  const result = cleanupCompletionArchiveNoise(logPath, { reason: 'test cleanup' });
  assert.equal(result.changed, true);
  assert.equal(result.removedExactDuplicates, 1);
  assert.equal(result.removedSupersededAttempts, 1);

  const cleaned = readFileSync(archivePath, 'utf8');
  assert.equal((cleaned.match(/^## PROMPT #10\b/gm) || []).length, 1);
  assert.equal((cleaned.match(/^## PROMPT #20\b/gm) || []).length, 1);
  assert.match(cleaned, /^\*\*Status:\*\* ✅ Shipped$/m);
  assert.match(cleaned, /^## PROMPT #21a\b/m);

  const second = cleanupCompletionArchiveNoise(logPath);
  assert.equal(second.changed, false);

  console.log('completion archive cleanup regression passed');
} finally {
  rmSync(root, { recursive: true, force: true });
}
