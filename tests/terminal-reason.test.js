import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveTerminalReason,
  TERMINAL_STATES,
  statusForTerminalState,
  EVIDENCE_CAP_BYTES,
} from '../src/terminal-reason.js';
import { resolveAttributedCommit } from '../src/queue-finalization.js';

const baseDeps = {
  resolveAttributedCommit,
  fetchCommits: async () => [],
  scopedDirty: async () => ({ files: [], diffStat: '' }),
  readLogTail: async () => '',
};

// ── SHIPPED ─────────────────────────────────────────────────────────────────

test('SHIPPED: tag-matched commit → Shipped headline with hash + number', async () => {
  const commits = [
    { hash: '5ca7423abc', shortHash: '5ca7423', committedAt: '2026-06-12T10:00:00Z', message: '[Orbit] Prompt #631 — do the thing', files: ['src/thing.js'] },
  ];
  const r = await resolveTerminalReason(
    { promptNumber: '631', startedAt: '2026-06-12T09:00:00Z' },
    { ...baseDeps, fetchCommits: async () => commits },
  );
  assert.equal(r.state, TERMINAL_STATES.SHIPPED);
  assert.match(r.headline, /Shipped as #631 · 5ca7423/);
  assert.equal(r.evidence.committedUnder, '631');
  assert.equal(statusForTerminalState(r.state), 'completed');
});

test('SHIPPED: declared audit accepts a context/audits-only report commit', async () => {
  const r = await resolveTerminalReason(
    { promptNumber: '947', startedAt: '2026-07-10T09:00:00Z', promptType: 'audit', expectedOutcome: 'none' },
    { ...baseDeps, fetchCommits: async () => [{ hash: 'audit947', committedAt: '2026-07-10T10:00:00Z', message: '[Orbit] Prompt #947 — report', files: ['context/audits/prompt-947.md'] }] },
  );
  assert.equal(r.state, TERMINAL_STATES.SHIPPED);
});

test('WORK_NOT_COMMITTED: title-only audit report commit is excluded from attribution', async () => {
  const r = await resolveTerminalReason(
    { promptNumber: '948', startedAt: '2026-07-10T09:00:00Z', expectedOutcome: 'commit', title: 'Audit the implementation' },
    { ...baseDeps, fetchCommits: async () => [{ hash: 'title948', committedAt: '2026-07-10T10:00:00Z', message: '[Orbit] Prompt #948 — report', files: ['context/audits/report.md'] }] },
  );
  assert.equal(r.state, TERMINAL_STATES.ATTRIBUTION_NONE);
});

test('SHIPPED: manifest claim mismatch is surfaced without changing verdict', async () => {
  const commits = [
    { hash: '5ca7423abc', shortHash: '5ca7423', committedAt: '2026-06-12T10:00:00Z', message: '[Orbit] Prompt #631 — do the thing', files: ['src/thing.js'] },
  ];
  const r = await resolveTerminalReason(
    {
      promptNumber: '631',
      startedAt: '2026-06-12T09:00:00Z',
      claimCheck: {
        manifest: true,
        hallucinatedCount: 2,
        claimedNotModified: ['src/missing-a.js', 'src/missing-b.js'],
        ignoredCount: 4,
      },
    },
    { ...baseDeps, fetchCommits: async () => commits },
  );
  assert.equal(r.state, TERMINAL_STATES.SHIPPED);
  assert.equal(r.claimIntegrity, 'mismatch');
  assert.deepEqual(r.claimedNotModified, ['src/missing-a.js', 'src/missing-b.js']);
  assert.equal(r.claimCheck.ignoredCount, 4);
});

test('SHIPPED: honest manifest is marked clean', async () => {
  const commits = [
    { hash: '5ca7423abc', shortHash: '5ca7423', committedAt: '2026-06-12T10:00:00Z', message: '[Orbit] Prompt #631 — do the thing', files: ['src/thing.js'] },
  ];
  const r = await resolveTerminalReason(
    {
      promptNumber: '631',
      startedAt: '2026-06-12T09:00:00Z',
      claimCheck: { manifest: true, hallucinatedCount: 0, claimedNotModified: [], ignoredCount: 3 },
    },
    { ...baseDeps, fetchCommits: async () => commits },
  );
  assert.equal(r.state, TERMINAL_STATES.SHIPPED);
  assert.equal(r.claimIntegrity, 'clean');
  assert.equal('claimedNotModified' in r, false);
});

test('SHIPPED: manifest-less shipped rows omit claim integrity', async () => {
  const commits = [
    { hash: '5ca7423abc', shortHash: '5ca7423', committedAt: '2026-06-12T10:00:00Z', message: '[Orbit] Prompt #631 — do the thing', files: ['src/thing.js'] },
  ];
  const r = await resolveTerminalReason(
    { promptNumber: '631', startedAt: '2026-06-12T09:00:00Z' },
    { ...baseDeps, fetchCommits: async () => commits },
  );
  assert.equal(r.state, TERMINAL_STATES.SHIPPED);
  assert.equal(r.claimIntegrity, undefined);
  assert.equal(r.claimedNotModified, undefined);
});

test('ATTRIBUTION_NONE: offset tag is not recovered from the run window', async () => {
  // #632 is an orphan tag; the #632-tagged commit lands in #631's run window and
  // is not claimed by any real prompt → run-window recovery attributes it.
  const commits = [
    { hash: '5ca7423def', shortHash: '5ca7423', committedAt: '2026-06-12T10:05:00Z', message: '[Orbit] Prompt #632 — orphan-numbered work' },
  ];
  const r = await resolveTerminalReason(
    { promptNumber: '631', startedAt: '2026-06-12T09:00:00Z' },
    {
      ...baseDeps,
      fetchCommits: async () => commits,
      isTagOwnerKnown: () => false, // #632 is not a known real row → eligible
    },
  );
  assert.equal(r.state, TERMINAL_STATES.ATTRIBUTION_NONE);
});

test('SHIPPED guard: a commit tagged for a DIFFERENT known prompt is NOT stolen', async () => {
  const commits = [
    { hash: 'aaaa111', shortHash: 'aaaa111', committedAt: '2026-06-12T10:05:00Z', message: '[Orbit] Prompt #999 — someone else work' },
  ];
  const r = await resolveTerminalReason(
    { promptNumber: '631', startedAt: '2026-06-12T09:00:00Z' },
    { ...baseDeps, fetchCommits: async () => commits, isTagOwnerKnown: (n) => n === '999' },
  );
  // #999 is a known foreign row → run-window must skip it → not SHIPPED.
  assert.notEqual(r.state, TERMINAL_STATES.SHIPPED);
});

test('SHIPPED guard: attributed commit must be reachable from active branch', async () => {
  const commits = [
    { hash: 'eecf5a65a555', shortHash: 'eecf5a6', committedAt: '2026-06-12T10:00:00Z', message: '[Orbit] Prompt #4532 — dangling tagged work' },
  ];
  const r = await resolveTerminalReason(
    { promptNumber: '4532', startedAt: '2026-06-12T09:00:00Z', exitCode: 0 },
    {
      ...baseDeps,
      fetchCommits: async () => commits,
      isCommitReachable: () => false,
    },
  );
  assert.notEqual(r.state, TERMINAL_STATES.SHIPPED);
});

// ── WAITING_ON_YOU ───────────────────────────────────────────────────────────

test('WAITING_ON_YOU: needsInput question parks the row', async () => {
  const r = await resolveTerminalReason(
    { promptNumber: '3406', startedAt: '2026-06-12T09:00:00Z', needsInputQuestion: 'Which database should I target, prod or staging?' },
    baseDeps,
  );
  assert.equal(r.state, TERMINAL_STATES.WAITING_ON_YOU);
  assert.match(r.headline, /Waiting on you: Which database/);
  assert.match(r.evidence.question, /prod or staging/);
});

test('precedence: SHIPPED beats WAITING_ON_YOU when both present', async () => {
  const commits = [{ hash: 'b1b1b1b', shortHash: 'b1b1b1b', committedAt: '2026-06-12T10:00:00Z', message: '#42 — work', files: ['src/work.js'] }];
  const r = await resolveTerminalReason(
    { promptNumber: '42', startedAt: '2026-06-12T09:00:00Z', needsInputQuestion: 'still asking?' },
    { ...baseDeps, fetchCommits: async () => commits },
  );
  assert.equal(r.state, TERMINAL_STATES.SHIPPED);
});

// ── WORK_NOT_COMMITTED ────────────────────────────────────────────────────────

test('WORK_NOT_COMMITTED: scoped dirty files with no commit', async () => {
  const r = await resolveTerminalReason(
    { promptNumber: '500', startedAt: '2026-06-12T09:00:00Z' },
    { ...baseDeps, scopedDirty: async () => ({ files: ['a.js', 'b.js', 'c.js', 'd.js'], diffStat: ' 4 files changed' }) },
  );
  assert.equal(r.state, TERMINAL_STATES.WORK_NOT_COMMITTED);
  assert.equal(r.headline, 'Wrote 4 files, never committed');
  assert.equal(r.evidence.fileCount, 4);
});

test('WORK_NOT_COMMITTED singular file grammar', async () => {
  const r = await resolveTerminalReason(
    { promptNumber: '501', startedAt: '2026-06-12T09:00:00Z' },
    { ...baseDeps, scopedDirty: async () => ({ files: ['only.js'], diffStat: '' }) },
  );
  assert.equal(r.headline, 'Wrote 1 file, never committed');
});

// ── FAILED ─────────────────────────────────────────────────────────────────

test('FAILED: no commit / no question / no dirt → log tail populates the reason', async () => {
  const r = await resolveTerminalReason(
    { promptNumber: '700', startedAt: '2026-06-12T09:00:00Z', exitCode: 1 },
    { ...baseDeps, readLogTail: async () => 'some output\nERROR: ENOENT no such file\n' },
  );
  assert.equal(r.state, TERMINAL_STATES.FAILED);
  assert.match(r.headline, /Failed: ERROR: ENOENT/);
  assert.ok(r.evidence.logTail && r.evidence.logTail.length > 0);
});

test('FAILED: empty log falls back to exit-code phrasing', async () => {
  const r = await resolveTerminalReason(
    { promptNumber: '701', startedAt: '2026-06-12T09:00:00Z', exitCode: 137 },
    baseDeps,
  );
  assert.equal(r.state, TERMINAL_STATES.FAILED);
  assert.match(r.headline, /Failed: exited 137/);
});

// ── artifact / audit ──────────────────────────────────────────────────────────

test('artifact run (expectsCommit=false) with summary → SHIPPED, not FAILED', async () => {
  const r = await resolveTerminalReason(
    { promptNumber: '949', startedAt: '2026-06-12T09:00:00Z', expectsCommit: false, agentSummary: 'Audit complete. 3 issues found.' },
    baseDeps,
  );
  assert.equal(r.state, TERMINAL_STATES.SHIPPED);
  assert.match(r.headline, /Completed — Audit complete/);
});

// ── DEPLOYED (#3514) ──────────────────────────────────────────────────────────

test('DEPLOYED: clean-finish bare push (deploy, no commit, no dirt) → Deployed/Done', async () => {
  const r = await resolveTerminalReason(
    { promptNumber: '149', startedAt: '2026-06-12T09:00:00Z', expectedOutcome: 'deploy', exitCode: 0 },
    baseDeps, // no commit, no scoped dirt, deploy verifier unimplemented → not ok
  );
  assert.equal(r.state, TERMINAL_STATES.DEPLOYED);
  assert.equal(statusForTerminalState(r.state), 'completed');
  assert.match(r.headline, /Deployed/);
});

test('DEPLOYED: parked deploy with null exit (no marker) still resolves Done, not partial', async () => {
  const r = await resolveTerminalReason(
    { promptNumber: '150', startedAt: '2026-06-12T09:00:00Z', expectedOutcome: 'deploy' /* exitCode null */ },
    baseDeps,
  );
  assert.equal(r.state, TERMINAL_STATES.DEPLOYED);
  assert.equal(statusForTerminalState(r.state), 'completed');
});

test('deploy WITH run-scoped dirty work → WORK_NOT_COMMITTED, not Deployed', async () => {
  const r = await resolveTerminalReason(
    { promptNumber: '151', startedAt: '2026-06-12T09:00:00Z', expectedOutcome: 'deploy', exitCode: 0 },
    { ...baseDeps, scopedDirty: async () => ({ files: ['src/left-behind.js'], diffStat: ' 1 file changed' }) },
  );
  assert.equal(r.state, TERMINAL_STATES.WORK_NOT_COMMITTED);
});

test('deploy that hard-failed (non-zero exit, no dirt) → not Deployed', async () => {
  const r = await resolveTerminalReason(
    { promptNumber: '152', startedAt: '2026-06-12T09:00:00Z', expectedOutcome: 'deploy', exitCode: 1 },
    baseDeps,
  );
  assert.notEqual(r.state, TERMINAL_STATES.DEPLOYED);
});

test('a real shipped commit on a deploy prompt still wins SHIPPED over Deployed', async () => {
  const commits = [{ hash: 'dep1234', shortHash: 'dep1234', committedAt: '2026-06-12T10:00:00Z', message: '#149 — deploy config', files: ['src/deploy.js'] }];
  const r = await resolveTerminalReason(
    { promptNumber: '149', startedAt: '2026-06-12T09:00:00Z', expectedOutcome: 'deploy', exitCode: 0 },
    { ...baseDeps, fetchCommits: async () => commits },
  );
  assert.equal(r.state, TERMINAL_STATES.SHIPPED);
});

// ── evidence cap ──────────────────────────────────────────────────────────────

test('evidence is capped to ~2KB', async () => {
  const huge = 'x'.repeat(10000);
  const r = await resolveTerminalReason(
    { promptNumber: '800', startedAt: '2026-06-12T09:00:00Z', needsInputQuestion: huge },
    baseDeps,
  );
  assert.ok(r.evidence.question.length <= EVIDENCE_CAP_BYTES);
});

// ── never bare "Partial" ──────────────────────────────────────────────────────

test('no path returns a bare "Partial" state', async () => {
  const r = await resolveTerminalReason({ promptNumber: '900', startedAt: '2026-06-12T09:00:00Z' }, baseDeps);
  assert.ok(Object.values(TERMINAL_STATES).includes(r.state));
  assert.doesNotMatch(r.headline, /^partial$/i);
});

test('ANSI escapes (color SGR and \x1b[48;34H) are stripped from logTail in failedReason', async () => {
  const r = await resolveTerminalReason(
    { promptNumber: '702', startedAt: '2026-06-12T09:00:00Z', exitCode: 1 },
    { ...baseDeps, readLogTail: async () => 'some output\n\x1b[31;1mERROR:\x1b[0m \x1b[48;34HENOENT no such file\n' },
  );
  assert.equal(r.state, TERMINAL_STATES.FAILED);
  assert.match(r.headline, /Failed: ERROR: ENOENT no such file/);
  assert.equal(r.evidence.logTail, 'some output\nERROR: ENOENT no such file');
});

test('ANSI escapes are stripped from question text in waitingReason', async () => {
  const r = await resolveTerminalReason(
    { promptNumber: '3407', startedAt: '2026-06-12T09:00:00Z', needsInputQuestion: '\x1b[1;33mAre you sure?\x1b[0m \x1b[48;34HConfirm.' },
    baseDeps,
  );
  assert.equal(r.state, TERMINAL_STATES.WAITING_ON_YOU);
  assert.match(r.headline, /Waiting on you: Are you sure\? Confirm\./);
  assert.equal(r.evidence.question, 'Are you sure? Confirm.');
});
