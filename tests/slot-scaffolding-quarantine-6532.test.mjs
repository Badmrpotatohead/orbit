// #6532 — Orbit must not quarantine a pooled slot over files Orbit itself wrote.
//
// Orbit stamps the slot's own absolute path into each generated rule file when it
// provisions a dependency-pool worktree:
//
//   -Path: C:\Sivants Projects\HereForIt
//   +Path: C:\Sivants Projects\HereForIt\.worktrees\dependency-pool\slot-1
//
// So every pooled slot is dirty BY CONSTRUCTION. gitProtectionEvidence filtered
// used a separate filename set, so newly generated files could survive,
// dirty became true, and inspectSlotOwnershipProtection reports
// `unintegrated: dirty || unintegrated`. slot-state-leases then quarantines the
// slot as "lease expired with unintegrated work on the run branch" — while the
// run branch is a confirmed ancestor of the canonical ref. Nothing re-evaluates a
// quarantined slot, so the capacity loss is permanent until an operator clicks
// Release. Measured live on 2026-08-20: hereforit slot-1 and blc slot-1.
//
// src/recovery-ref.js already declares the canonical answer —
// RECOVERY_SCAFFOLDING_PATHS is now derived from the declarations consumed by
// the scaffold writers. This suite pins that relationship and, just as
// importantly, that GENUINE uncommitted work still protects the slot.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RECOVERY_SCAFFOLDING_PATHS } from '../src/recovery-ref.js';
import { ORBIT_SCAFFOLD_WRITTEN_PATHS } from '../src/project-rule-file-contract.js';
import { buildOrbitWorktreeScaffoldPaths, isOrbitWorktreeScaffoldPath } from '../src/worktree-scaffold-paths.js';
import { inspectSlotOwnershipProtection } from '../src/slot-ownership-reconciler.js';

const RUN_TIP = 'a'.repeat(40);
const CANONICAL_TIP = 'b'.repeat(40);

function gitStub(statusStdout, { integrated = true } = {}) {
  return async (_cwd, args) => {
    const joined = args.join(' ');
    if (joined.startsWith('status --porcelain')) return { ok: true, stdout: statusStdout, stderr: '' };
    if (joined.startsWith('show-ref --verify')) return { ok: true, stdout: '', stderr: '' };
    if (joined.includes('refs/heads/run/q10688^{commit}')) return { ok: true, stdout: RUN_TIP, stderr: '' };
    if (joined.includes('refs/heads/master^{commit}')) return { ok: true, stdout: CANONICAL_TIP, stderr: '' };
    // `merge-base --is-ancestor` is a predicate read through `status`, not `ok`:
    // 0 means integrated, 1 is a clean "no". Anything else is an unreadable repo.
    if (joined.startsWith('merge-base --is-ancestor')) {
      return { ok: integrated, status: integrated ? 0 : 1, stdout: '', stderr: '' };
    }
    return { ok: true, status: 0, stdout: '', stderr: '' };
  };
}

function candidateFor(worktreePath) {
  return {
    slug: 'hereforit',
    queueRowId: 10688,
    worktreePath,
    ownership: { runBranch: 'run/q10688', canonicalRef: 'refs/heads/master', baselineCommit: null },
  };
}

async function probe(statusStdout, options) {
  const worktreePath = mkdtempSync(join(tmpdir(), 'orbit-slot-scaffold-6532-'));
  try {
    return await inspectSlotOwnershipProtection({
      candidate: candidateFor(worktreePath),
      projectRoot: worktreePath,
      canonicalRef: 'refs/heads/master',
      detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
      detectPersistentServices: async () => ({ services: [], diagnostics: [] }),
      runGit: gitStub(statusStdout, options),
    });
  } finally {
    rmSync(worktreePath, { recursive: true, force: true });
  }
}

test('the scaffolding set names the files Orbit rewrites into every slot', () => {
  for (const path of ['AGENTS.md', 'CLAUDE.md', 'ORBIT.md', '.orbit-pool-owner.json']) {
    assert.equal(RECOVERY_SCAFFOLDING_PATHS.has(path), true, `${path} must be recognised as scaffolding`);
  }
});

test('a newly declared scaffold file automatically joins the exclusion', () => {
  const hypotheticalRuleFiles = [...ORBIT_SCAFFOLD_WRITTEN_PATHS, 'CODEX.md'];
  const derived = buildOrbitWorktreeScaffoldPaths({ projectRuleFiles: hypotheticalRuleFiles });
  assert.equal(derived.includes('CODEX.md'), true);
});

test('CodeWhale state descendants use the scaffold exclusion without hiding project config', () => {
  assert.equal(isOrbitWorktreeScaffoldPath('.codewhale/state/subagents.v1.lock'), true);
  assert.equal(isOrbitWorktreeScaffoldPath('.orbit/codewhale-home/q12234/config.toml'), true);
  assert.equal(isOrbitWorktreeScaffoldPath('.claude/settings.local.json'), false);
  assert.equal(isOrbitWorktreeScaffoldPath('.gemini/settings.json'), false);
  assert.equal(isOrbitWorktreeScaffoldPath('src/.codewhale/state.log'), false);
});

test('a slot dirty ONLY with Orbit scaffolding is not treated as unintegrated work', async () => {
  // Verbatim porcelain from the live quarantined slot.
  const protection = await probe(' M AGENTS.md\n M CLAUDE.md\n M ORBIT.md\n?? .orbit-pool-owner.json\n');
  assert.equal(protection.dirty, false, 'Orbit-authored scaffolding must not make a slot dirty');
  assert.equal(
    protection.unintegrated,
    false,
    'a slot whose run branch is integrated must not be quarantined for scaffolding Orbit wrote',
  );
  assert.equal(protection.integrationStatus, 'integrated');
});

test('genuine uncommitted work still protects the slot', async () => {
  const protection = await probe(' M AGENTS.md\n M CLAUDE.md\n M src/services/ai.ts\n?? .orbit-pool-owner.json\n');
  assert.equal(protection.dirty, true, 'real source edits must still count as dirty');
  assert.equal(protection.unintegrated, true, 'a slot holding real uncommitted work must stay protected');
});

test('a slot dirty only with CodeWhale state is released, but real untracked work still protects it', async () => {
  const stateOnly = await probe('?? .codewhale/state/subagents.v1.lock\n');
  assert.equal(stateOnly.dirty, false, 'CodeWhale state is harness-owned, not agent work');
  assert.equal(stateOnly.unintegrated, false, 'harness state alone must not pin an integrated slot');

  const withAgentWork = await probe('?? .codewhale/state/subagents.v1.lock\n?? src/new-file.ts\n');
  assert.equal(withAgentWork.dirty, true, 'real untracked source work still protects the slot');
  assert.deepEqual(withAgentWork.dirtyFilePaths, ['src/new-file.ts']);
});

test('an unintegrated run branch is still protected even when the tree is clean', async () => {
  const protection = await probe(' M AGENTS.md\n M CLAUDE.md\n?? .orbit-pool-owner.json\n', { integrated: false });
  assert.equal(protection.dirty, false);
  assert.equal(protection.unintegrated, true, 'a genuinely unintegrated run branch must stay protected');
});

test('a scaffolding-named file in a subdirectory is NOT exempt', async () => {
  // The exemption is for the repo-root files Orbit stamps, not any file whose
  // name happens to end in AGENTS.md.
  const protection = await probe(' M docs/AGENTS.md\n?? .orbit-pool-owner.json\n');
  assert.equal(protection.dirty, true, 'only the root scaffolding files are exempt');
});
