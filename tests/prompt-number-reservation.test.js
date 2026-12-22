// Tests for the atomic prompt-number reservation core (prompt-number-core.js).
// Regression guard for the allocation race that issued the same number twice
// (#3347 on two commits) and let a stale read-modify-write regress the counter
// (#3344 issued after #3347). The fix collapses read + advance into one
// synchronous reservation; these tests prove the advance is immediate, not
// deferred to completion.

import test from 'node:test';
import assert from 'node:assert/strict';
import { reservePromptNumberOnConfig, coerceStoredCounter, computePromptNumberFloor } from '../src/prompt-number-core.js';

// ── Test 1 — two back-to-back reservations return strictly increasing values ──
// This is the core contract: the advance happens in the reservation call itself,
// so a second call with NO intervening queue insert sees the advanced counter.
test('reservation advances immediately: two calls with no intervening insert are strictly increasing', () => {
  const cfg = { projects: { orbit: { nextPromptNumber: 3345 } } };
  let persists = 0;
  const persist = () => { persists++; };

  const first = reservePromptNumberOnConfig(cfg, 'orbit', { persist });
  const second = reservePromptNumberOnConfig(cfg, 'orbit', { persist });

  assert.equal(first, 3345, 'first reservation returns the stored counter value');
  assert.equal(second, 3346, 'second reservation MUST be strictly greater — advance is immediate, not deferred');
  assert.equal(cfg.projects.orbit.nextPromptNumber, 3347, 'in-memory counter advanced to candidate + 1');
  assert.equal(persists, 2, 'each reservation persists exactly once');
});

// ── Test 2 — a number already in the taken-set is skipped ─────────────────────
test('reservation skips numbers already claimed in the taken-set', () => {
  const cfg = { projects: { orbit: { nextPromptNumber: 100 } } };
  // 100 and 101 are pre-seeded as taken (e.g. present in the completion log or
  // active queue rows) — the reservation must skip them.
  const taken = new Set(['100', '101']);

  const n = reservePromptNumberOnConfig(cfg, 'orbit', { taken });

  assert.equal(n, 102, 'must skip 100 and 101 and land on the first free number');
  assert.equal(cfg.projects.orbit.nextPromptNumber, 103, 'counter advances past the skipped collisions');
});

// ── Test 3 — derive() fallback fires only when no stored counter exists ────────
test('reservation uses derive() fallback only for a fresh project and seeds the counter', () => {
  const cfg = { projects: { fresh: {} } };
  let derived = 0;

  const n = reservePromptNumberOnConfig(cfg, 'fresh', { derive: () => { derived++; return 7; } });

  assert.equal(n, 7, 'returns the derived candidate when counter is unset');
  assert.equal(derived, 1, 'derive() called exactly once');
  assert.equal(cfg.projects.fresh.nextPromptNumber, 8, 'fresh project counter seeded to candidate + 1');
});

// ── Test 4 — a stored counter ignores derive() entirely ───────────────────────
test('reservation prefers the stored counter over derive()', () => {
  const cfg = { projects: { orbit: { nextPromptNumber: 500 } } };
  let derived = 0;

  const n = reservePromptNumberOnConfig(cfg, 'orbit', { derive: () => { derived++; return 1; } });

  assert.equal(n, 500, 'stored counter is authoritative');
  assert.equal(derived, 0, 'derive() never called when a stored counter is present');
});

// ── Test 5 — coerceStoredCounter parses integers/strings and rejects junk ──────
test('coerceStoredCounter parses numeric values and rejects junk', () => {
  assert.equal(coerceStoredCounter(3345), 3345);
  assert.equal(coerceStoredCounter('3345'), 3345);
  assert.equal(coerceStoredCounter(' 3345 '), 3345);
  assert.equal(coerceStoredCounter('12a'), null);
  assert.equal(coerceStoredCounter(''), null);
  assert.equal(coerceStoredCounter(0), null);
  assert.equal(coerceStoredCounter(-5), null);
  assert.equal(coerceStoredCounter(undefined), null);
  assert.equal(coerceStoredCounter(null), null);
});

// ───────────────────────────────────────────────────────────────────────────
// Unified git-inclusive floor (audit #3443 → prompt #3445)
//
// The floor computation (computePromptNumberFloor) and the per-call floor guard
// (reservePromptNumberOnConfig's `floor` param) live in the pure core, so they are
// tested here without instantiating createApp. The server-side _computePromptNumberFloor
// wrapper only gathers sources (git/log/queue/active + suppression predicate) and
// delegates to computePromptNumberFloor — the arithmetic under test is all here.
// ───────────────────────────────────────────────────────────────────────────

// ── (i) stored counter below head → allocation result ≥ head+1 ────────────────
test('(i) stored counter below head: allocation floors at head+1, never below head or a consumed number', () => {
  // head = 3432 (lives in the completion log); the stored counter regressed to 3400.
  const floor = computePromptNumberFloor({ logNums: ['3432'] }); // max(consumed)+1 = 3433
  assert.equal(floor, 3433);
  const cfg = { projects: { orbit: { nextPromptNumber: 3400 } } };
  const taken = new Set(['3432']);
  const n = reservePromptNumberOnConfig(cfg, 'orbit', { taken, floor });
  assert.ok(n >= floor, `result ${n} must be >= head+1 (${floor})`);
  assert.ok(n >= 3400, 'never below the stored value either');
  assert.ok(!taken.has(String(n)), 'never a consumed number');
  assert.equal(n, 3433);
});

// ── (ii) allocation advances the stored counter ───────────────────────────────
test('(ii) allocation advances the stored counter past the reserved number', () => {
  const floor = computePromptNumberFloor({ logNums: ['3432'] });
  const cfg = { projects: { orbit: { nextPromptNumber: 3400 } } };
  const n = reservePromptNumberOnConfig(cfg, 'orbit', { taken: new Set(['3432']), floor });
  assert.equal(cfg.projects.orbit.nextPromptNumber, n + 1, 'counter advanced to candidate + 1');
});

// ── (iii) two consecutive allocations strictly increasing ─────────────────────
test('(iii) two consecutive allocations are strictly increasing', () => {
  const floor = computePromptNumberFloor({ logNums: ['3432'] });
  const cfg = { projects: { orbit: { nextPromptNumber: 3400 } } };
  const first = reservePromptNumberOnConfig(cfg, 'orbit', { taken: new Set(['3432']), floor });
  const second = reservePromptNumberOnConfig(cfg, 'orbit', { taken: new Set(['3432']), floor });
  assert.ok(second > first, `${second} must be strictly > ${first}`);
});

// ── (iv) GUARD ISOLATION — floor enforced with NO heal anywhere in the path ───
// Test (i) can green on the heal alone; this proves the per-call guard independently.
test('(iv) GUARD ISOLATION: floor raises a below-head stored counter with no heal in the path', () => {
  // stored below head, floor exceeds stored, taken.max > stored, no heal involved.
  const cfg = { projects: { orbit: { nextPromptNumber: 3400 } } };
  const floor = 3433;
  const taken = new Set(['3432', '3433']); // max(taken) = 3433 > stored 3400
  const n = reservePromptNumberOnConfig(cfg, 'orbit', { taken, floor });
  const takenMax = Math.max(...[...taken].map(Number));
  assert.ok(n >= floor, `candidate ${n} must be >= floor ${floor}`);
  assert.ok(n >= takenMax + 1, `candidate ${n} must be >= max(taken)+1 (${takenMax + 1})`);
  assert.equal(n, 3434);

  // Prove the guard independently: the SAME inputs WITHOUT a floor regress below
  // head — candidate lands on the stored 3400 (not in taken). The floor is the only
  // thing that prevents the below-head leak; the heal is not in this path at all.
  const cfg2 = { projects: { orbit: { nextPromptNumber: 3400 } } };
  const noFloor = reservePromptNumberOnConfig(cfg2, 'orbit', { taken: new Set(['3432', '3433']) });
  assert.equal(noFloor, 3400, 'without the floor the allocator leaks a below-head number');
});

// ── (v) GIT-ONLY HEAD (#3432 reproduction) ────────────────────────────────────
// A consumed number present ONLY in the git-log source (absent from log/queue/active)
// must still floor the allocation above it. Injected via the git source seam.
test('(v) GIT-ONLY HEAD: a number present only in git-log floors above it and is never emitted', () => {
  const floor = computePromptNumberFloor({
    gitNums: [3432],            // ← present ONLY in git history
    logNums: ['3400', '3401'],  // log/queue/active are all behind it
    queueNums: ['3401'],
    activeNums: [],
  });
  assert.equal(floor, 3433, 'floor must sit ABOVE the git-only head 3432');

  const cfg = { projects: { orbit: { nextPromptNumber: 3402 } } };
  const n = reservePromptNumberOnConfig(cfg, 'orbit', { taken: new Set(['3400', '3401']), floor });
  assert.ok(n > 3432, `allocation ${n} must never emit the git-only head 3432`);
  assert.equal(n, 3433);
});

// ── (vi) SUPPRESSION — suppressed number on a queue/active row does NOT inflate ─
test('(vi) SUPPRESSION: a suppressed number on a queue/active row does not inflate the floor', () => {
  // 9999 sits on an active queue row but is suppressed (a mis-stamped range). The
  // real head is 3432 — the suppressed number must not push the floor to 10000.
  const isSuppressed = (n) => n === 9999;
  const floor = computePromptNumberFloor({
    logNums: ['3432'],
    queueNums: ['9999'],   // suppressed, on a queue row
    activeNums: ['9999'],  // suppressed, on an active row
    isSuppressed,
  });
  assert.equal(floor, 3433, 'suppressed queue/active number cannot inflate the floor past its range');
});

test('a lone high completion-log value loses to the dense prompt-number run', () => {
  const floor = computePromptNumberFloor({ logNums: ['5435', '5436', '5437', '99999'] });
  assert.equal(floor, 5438);
});

test('reservation refuses to persist a one-step counter jump beyond the outlier ceiling', () => {
  const cfg = { projects: { orbit: { nextPromptNumber: 5437 } } };
  let ceiling = null;
  const assigned = reservePromptNumberOnConfig(cfg, 'orbit', {
    floor: 99999,
    onCeiling: info => { ceiling = info; },
  });
  assert.equal(assigned, 99999);
  assert.equal(cfg.projects.orbit.nextPromptNumber, 5438);
  assert.deepEqual(ceiling && { stored: ceiling.stored, kept: ceiling.kept }, { stored: 5437, kept: 5438 });
});
