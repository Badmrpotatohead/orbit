import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanTerminalWriterSource } from './helpers/verdict-writer-scan.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const srcRoot = join(root, 'src');

// #5992 (4ede21949, "Collapse terminal completion authority") reduced the former
// 72-site status/verdict allowlist to the only three direct terminal publishers:
// one additive enum migration, one NULL-only legacy import, and the canonical
// production write gate. Verified: re-running this scanner against src/queue.js
// at 4ede21949 returns exactly these three sites.
//
// Two of the three fingerprints have since moved because the SQL inside the
// SAME function changed. Neither is a new writer:
//
//   fa1760d9a33ff4c9 -> 7285ddc609766ca5  ensureCanonicalVerdictMigration
//     #6325 (083f5faed, "preserve failed-run work") appended another additive
//     enum-widening step, renaming verdict -> verdict_pre_6325. Still a
//     migration, still additive.
//
//   b9a564b91080b0fb -> 2da6bc02fd43c963  applyCanonicalVerdict
//     #6422 (fabfc3fb3, "Delete finalize waiting states") collapsed the
//     report_status CASE to a bound parameter and made the gate NULL the
//     finalizing_* deadline columns as part of the terminal write. Still the
//     sole production terminal publisher.
//
//   2da6bc02fd43c963 -> a5e5a65d41cb3908  applyCanonicalVerdict
//   3197089dc3493225 -> f3e9f726d464d6d4  importLegacyTerminalVerdicts
//     2026-08-29 (Chris's decision, round-7 false partials): report_status
//     records what the AGENT reported and no grader rewrites it, so both writes
//     became `report_status = COALESCE(report_status, ?)`. The bound parameter
//     is unchanged; it now only fills the field for rows that never produced a
//     report. applyCanonicalVerdict additionally keeps a
//     `CASE WHEN ? = 1 THEN ? ELSE COALESCE(...) END` arm so the three
//     report-sourced writers (agent_report, completion_log,
//     result_file_recovery) still record the agent's own late report over an
//     earlier placeholder. Neither is a new writer, and neither gained a field.
const CANONICAL_TERMINAL_WRITERS = new Map([
  ['src/queue.js:ensureCanonicalVerdictMigration:7285ddc609766ca5', 'additive verdict enum migration (#6325 refingerprint)'],
  ['src/queue.js:importLegacyTerminalVerdicts:f3e9f726d464d6d4', 'one-time NULL-only compatibility import (2026-08-29 refingerprint)'],
  ['src/queue.js:applyCanonicalVerdict:f34d73752a7afa32', 'sole production terminal publisher (2026-08-29 refingerprint)'],
]);

// KNOWN DEBT, NOT A BLESSING.
//
// Every entry below writes a terminal field with its own SQL instead of going
// through applyCanonicalVerdict. Each was audited individually (see the note on
// each entry); none of them route through the gate. They are enumerated here so
// that the guardrail keeps doing the job it was built for — refusing a NEW
// around-the-gate writer — instead of sitting permanently red and being ignored.
//
// This map must only ever SHRINK. Adding an entry means a new bypass shipped and
// requires the same commit to justify it here; the count assertion below makes
// growth a test failure, and removing a fixed entry is also a failure until the
// map is updated, so neither direction can happen silently.
// RELEASED 2026-08-20 — src/queue.js:resolvePartialAsSuperseded. It was the most
// serious entry here: a regression against #5992 introduced by #6117 (f59d32502),
// which deleted its applyCanonicalVerdict call and wrote `status = 'superseded'`
// directly, deliberately leaving the prior verdict in place "for audit". Fixing it
// required a behavior decision rather than a mechanical refactor. Chris decided
// (board #20): a supersession PUBLISHES a superseded verdict; the original outcome
// is retained in terminal_reason.evidence.originalOutcome and in the verdict
// history. The gate call is restored, the function now writes only
// replaced_by_queue_id, and a refused verdict rolls that link back. Pinned by
// tests/operator-supersession-verdict-6520.test.mjs.
// RELEASED 2026-08-20 — src/queue-db-maintenance.js:settleAdvisoryVerificationRows
// and its async twin, the LAST structural bypass and the one that published
// verdict = 'shipped'. Its git-reachability evidence was always sound; its
// AUTHORITY was absent: the raw write left verdict_source, verdict_rank,
// verdict_write_seq and verdict_written_at null with no verdict-history row, and
// it had no precedence at all — a partial a human had deliberately set was
// upgraded to shipped by a background pass. Chris chose (board #23) to move the
// settlement to a caller that can reach the gate rather than lazily importing
// queue.js into a maintenance module. The sweep now PROPOSES: it returns its plan
// and the server hands it queue.publishAdvisoryVerificationSettlement, which
// publishes at git_commit authority. A manual verdict now correctly outranks it.
// Pinned by tests/advisory-settlement-through-gate-6522.test.mjs, red at the
// pre-fix revision on both the missing rank and the missing server wiring.
const QUARANTINED_TERMINAL_WRITERS = new Map([
  [
    'src/queue.js:promoteShippedWaitingRow:0caa8e996031ce1f',
    // #6417 (9a6456d97). Bounded contradiction repair: the UPDATE is guarded on
    // `LOWER(verdict) = 'shipped' AND LOWER(status) != 'completed'`, writes NO
    // verdict column, and can only move status/report_status into agreement with
    // a verdict the gate already published. It cannot invent or change a verdict.
    'status-only repair of a shipped/not-completed contradiction; verdict untouched',
  ],
  [
    'src/queue.js:settleWaitingLifecycleRow:ce8751dfe8b5daef',
    // DOWNGRADED 2026-08-20 from the second real hole to the benign class.
    //
    // #6417 (9a6456d97) wrapped its applyCanonicalVerdict call in
    // `try { ... } catch { /* fall through to in-place close */ }` and then wrote
    // verdict = 'failed', verdict_source = 'inferred' with its own SQL. The catch
    // was written for a throw, but the fall-through also fired on a plain gate
    // REFUSAL — including the gate's own lower-precedence DROP. Reproduced with no
    // fault injection: a manual 'shipped' parked in a retired waiting status with
    // no attributable commit made exit attribution propose 'failed' at classifier
    // rank, the gate correctly dropped it, and the fallback published 'failed'
    // anyway, stranding verdict_rank 50 against verdict_source 'inferred' and
    // recording no accepted transition. Pinned by
    // tests/waiting-lifecycle-gate-bypass-6521.test.mjs, which is red at the
    // pre-fix revision on exactly that row.
    //
    // The verdict write is gone. What remains is the bounded repair the gate
    // structurally cannot perform (an unchanged verdict with a correction reason
    // is rejected): when the row's recorded verdict is ALREADY 'failed' and only
    // its status lags in a retired waiting state, move status/report_status into
    // agreement. Guarded on `LOWER(COALESCE(verdict,'')) = 'failed'`, writes no
    // verdict column, and can only REMOVE a status/verdict contradiction. Same
    // sanctioned shape as promoteShippedWaitingRow, mirrored for failure. Every
    // other refusal now returns the gate's reason instead of routing around it.
    'status-only reconcile of a failed-verdict/waiting-status contradiction; verdict untouched',
  ],
  [
    'src/chain-recovery.js:cancelRemainingChain:5a25513e3ac4f3fe',
    // #6023 (32d35a3d5, "Chain workspace: recovery and conservative cleanup").
    // The explicit, user-initiated chain cancel. Writes status = 'cancelled' and
    // terminal_reason only, never verdict, and only for members that
    // classifyMemberTerminal says are not already terminal. The module header
    // states the constraint it is honoring: nothing in chain recovery touches a
    // prompt's verdict.
    'user-initiated chain cancel; status/terminal_reason only, never verdict',
  ],
]);

async function sourceFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await sourceFiles(path));
    else if (entry.isFile() && /\.(?:js|mjs|cjs)$/.test(entry.name)) out.push(path);
  }
  return out;
}

async function currentTerminalWriterSites() {
  const sites = [];
  for (const path of await sourceFiles(srcRoot)) {
    const file = relative(root, path).replaceAll('\\', '/');
    sites.push(...scanTerminalWriterSource(await readFile(path, 'utf8'), file));
  }
  return sites;
}

test('only the canonical gate and bounded migrations directly publish terminal fields', async () => {
  const sites = await currentTerminalWriterSites();

  assert.equal(
    CANONICAL_TERMINAL_WRITERS.size,
    3,
    'the #5992 canonical set is three sites: the enum migration, the legacy import, and applyCanonicalVerdict',
  );
  assert.deepEqual(
    [...CANONICAL_TERMINAL_WRITERS.keys()].filter(id => !sites.some(site => site.id === id)),
    [],
    'a canonical terminal writer moved or vanished; find the commit that changed it before refingerprinting',
  );
  assert.deepEqual(
    sites
      .filter(site => !CANONICAL_TERMINAL_WRITERS.has(site.id) && !QUARANTINED_TERMINAL_WRITERS.has(site.id))
      .map(site => ({ id: site.id, sql: site.sql })),
    [],
    'rogue direct terminal writer found; route the write through applyCanonicalVerdict, '
      + 'or justify it in QUARANTINED_TERMINAL_WRITERS in the same commit',
  );
});

test('the around-the-gate quarantine is enumerated exactly and may only shrink', async () => {
  const sites = await currentTerminalWriterSites();
  const quarantined = sites.filter(site => QUARANTINED_TERMINAL_WRITERS.has(site.id));

  assert.deepEqual(
    [...QUARANTINED_TERMINAL_WRITERS.keys()].filter(id => !sites.some(site => site.id === id)),
    [],
    'a quarantined writer was fixed or moved — remove or refingerprint its entry; '
      + 'a stale quarantine entry silently widens the sanctioned set',
  );
  assert.equal(
    quarantined.length,
    QUARANTINED_TERMINAL_WRITERS.size,
    'every quarantined entry must match exactly one live site',
  );
  assert.equal(
    sites.length,
    CANONICAL_TERMINAL_WRITERS.size + QUARANTINED_TERMINAL_WRITERS.size,
    'direct terminal writer count changed; route production writes through applyCanonicalVerdict',
  );
  // Ratchet: 6 at #5800; 5 after resolvePartialAsSuperseded returned to the gate
  // (2026-08-20); 3 after the advisory settlement sweep and its async twin
  // followed it the same day. The three that remain are audited benign — every
  // one writes status only and never touches a verdict. Lower it again as they
  // retire; never raise it — a new bypass needs its own decision, not a bigger
  // ceiling.
  assert.ok(
    QUARANTINED_TERMINAL_WRITERS.size <= 3,
    'the around-the-gate quarantine may only shrink; a new bypass needs its own decision, not a bigger ceiling',
  );
});

test('the terminal scanner rejects rogue verdict and literal terminal status writes', () => {
  const rogue = scanTerminalWriterSource(`
    function bad(db) {
      db.prepare("UPDATE prompts SET verdict = 'shipped' WHERE id = ?").run(1);
      db.prepare("UPDATE prompts SET status = 'failed' WHERE id = ?").run(1);
    }
  `, 'src/temporary-rogue-writer.js');
  assert.equal(rogue.length, 2);
  assert.ok(rogue.every(site => !CANONICAL_TERMINAL_WRITERS.has(site.id) && !QUARANTINED_TERMINAL_WRITERS.has(site.id)));
});
