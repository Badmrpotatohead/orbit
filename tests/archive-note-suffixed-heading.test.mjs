// Archive notes filed under a suffixed heading must be reachable from the unsuffixed
// number the compact index uses.
//
// Real shape, from DanceOS (Reach):
//   COMPLETION_LOG.md        | #513 | ✅ | Seed rich Ryla demo conversation | b3da6b9 | … |
//   COMPLETION_LOG.archive.md  ## PROMPT #513a — Seed rich Ryla demo conversation
//                              **Notes:** Seeded the demo org with a fictional 11-turn …
//
// getCompletionArchiveNotesMap keyed only the exact heading ("513a"), so a lookup for
// "513" missed and the caller fell back to a synthesized "Deterministic note" built from
// the diff. Every suffixed entry across every project displayed that way — 73 suffixed
// headings in this one archive — while the agent's real prose sat in the file untouched.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getCompletionArchiveNotesMap,
  completionNoteFromArchiveMap,
  isSynthesizedCompletionNote,
} from '../src/completion-summary-resolver.js';

const REAL_NOTE = 'Seeded the demo org with a fictional 11-turn Ryla design conversation, R2-backed seed photo assets, and final All Styles Social email HTML.';
const PLACEHOLDER = '[Agent did not produce a structured completion report]';

function archive(body) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-archive-'));
  const path = join(dir, 'COMPLETION_LOG.archive.md');
  writeFileSync(path, body, 'utf8');
  return path;
}

describe('archive notes — suffixed headings', () => {
  test('a suffixed entry is reachable from the unsuffixed index number', () => {
    const path = archive(`## PROMPT #513a — Seed rich Ryla demo conversation
**Status:** ✅ Shipped
**Commit:** b3da6b9
**Notes:** ${REAL_NOTE}

---
`);
    const map = getCompletionArchiveNotesMap(path);
    assert.equal(completionNoteFromArchiveMap(map, '513'), REAL_NOTE, 'the index asks for 513');
    assert.equal(completionNoteFromArchiveMap(map, '513a'), REAL_NOTE, 'and the exact key still works');
  });

  test('a placeholder sibling does not shadow the suffixed entry that has real prose', () => {
    // The real pair from #510: a plain heading whose agent report was never captured,
    // and a suffixed heading carrying the same commit and the actual note.
    const path = archive(`## PROMPT #510 — — Fix Resend domain provisioning
**Commit:** 4b0b964
**Notes:** ${PLACEHOLDER}

---
## PROMPT #510a — Fix Resend domain provisioning
**Commit:** 4b0b964
**Notes:** ${REAL_NOTE}

---
`);
    const map = getCompletionArchiveNotesMap(path);
    assert.equal(completionNoteFromArchiveMap(map, '510'), REAL_NOTE);
  });

  test('an exact unsuffixed entry with a real note stays authoritative over a suffixed one', () => {
    const path = archive(`## PROMPT #600a — earlier attempt
**Notes:** suffixed variant note

---
## PROMPT #600 — the real one
**Notes:** unsuffixed authoritative note

---
`);
    const map = getCompletionArchiveNotesMap(path);
    assert.equal(completionNoteFromArchiveMap(map, '600'), 'unsuffixed authoritative note');
    assert.equal(completionNoteFromArchiveMap(map, '600a'), 'suffixed variant note');
  });

  test('two suffixed variants do not collide destructively — the first real note holds the base', () => {
    const path = archive(`## PROMPT #700a — first
**Notes:** first real note

---
## PROMPT #700b — second
**Notes:** second real note

---
`);
    const map = getCompletionArchiveNotesMap(path);
    assert.equal(completionNoteFromArchiveMap(map, '700'), 'first real note');
    assert.equal(completionNoteFromArchiveMap(map, '700b'), 'second real note');
  });

  test('an archive of only placeholders yields no note rather than a false one', () => {
    const path = archive(`## PROMPT #800a — nothing captured
**Notes:** ${PLACEHOLDER}

---
`);
    const map = getCompletionArchiveNotesMap(path);
    assert.equal(completionNoteFromArchiveMap(map, '800'), null);
  });
});

describe('archive notes — synthesized vs agent prose', () => {
  // Real shape from Reach #513/#510: an immediate PTY kill on 2026-07-07 beheaded the
  // report turn, so finalization wrote a "Deterministic note" under the plain heading.
  // The recovered agent prose landed under the suffixed one. Both are in the file.
  const DETERMINISTIC = 'Deterministic note: Shipped b3da6b9f. Updated marketing-site/assets/screens/campaign-analytics@2x.png';

  test('agent prose wins over a synthesized note — prose second in the file', () => {
    const path = archive(`## PROMPT #513 — Seed rich Ryla demo conversation
**Notes:** ${DETERMINISTIC}

---
## PROMPT #513a — Seed rich Ryla demo conversation
**Notes:** ${REAL_NOTE}

---
`);
    assert.equal(completionNoteFromArchiveMap(getCompletionArchiveNotesMap(path), '513'), REAL_NOTE);
  });

  test('agent prose wins even when it appears FIRST — precedence is order-independent', () => {
    const path = archive(`## PROMPT #513a — Seed rich Ryla demo conversation
**Notes:** ${REAL_NOTE}

---
## PROMPT #513 — Seed rich Ryla demo conversation
**Notes:** ${DETERMINISTIC}

---
`);
    assert.equal(completionNoteFromArchiveMap(getCompletionArchiveNotesMap(path), '513'), REAL_NOTE);
  });

  test('a synthesized note is still shown when it is all that exists', () => {
    const path = archive(`## PROMPT #514 — no agent report was captured
**Notes:** ${DETERMINISTIC}

---
`);
    assert.equal(completionNoteFromArchiveMap(getCompletionArchiveNotesMap(path), '514'), DETERMINISTIC);
  });

  test('the synthesized-note detector matches both observed shapes and not real prose', () => {
    assert.equal(isSynthesizedCompletionNote(DETERMINISTIC), true);
    assert.equal(isSynthesizedCompletionNote('Status: ⚠️ Partial. Files changed: (none). Commit: none.'), true);
    assert.equal(isSynthesizedCompletionNote(REAL_NOTE), false);
    assert.equal(isSynthesizedCompletionNote(''), false);
  });
});
