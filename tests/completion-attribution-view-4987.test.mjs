import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { preferSpecificTerminalNote } from '../src/queue-finalization.js';
import { resolveTerminalReason, TERMINAL_STATES } from '../src/terminal-reason.js';
import { resolveAttributedCommit } from '../src/queue-finalization.js';

test('completion payload and static dashboard expose lineage and plain attribution wording', () => {
  const route = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const terminal = readFileSync(new URL('../src/terminal-reason.js', import.meta.url), 'utf8');
  for (const field of ['authoritativePromptNumber', 'rootQueueRowId', 'fallbackAttempt', 'attributableTaskCommit', 'unrelatedCommitObserved']) {
    assert.match(route, new RegExp(field));
  }
  assert.match(dashboard, /Authoritative prompt:/);
  assert.match(dashboard, /Concurrent commit observed and rejected as unrelated/);
  assert.match(terminal, /No task commit was created\. Other commits may have appeared during the run, but Orbit did not claim them\./);
  assert.match(terminal, /Orbit found a possible task commit but could not verify that this run created it\./);
  assert.match(terminal, /This commit already belongs to another queued task\./);
});

test('structured attribution evidence and specific recorded failure copy remain truthful', async () => {
  const none = await resolveTerminalReason(
    { promptNumber: '4984', expectedOutcome: 'commit', exitCode: 0 },
    {
      fetchCommits: async () => [{ hash: '4983abcd', message: '[Orbit] Prompt #4983 — unrelated', files: ['src/other.js'] }],
      scopedDirty: async () => ({ files: [] }),
      readLogTail: async () => '',
      resolveAttributedCommit,
    },
  );
  assert.equal(none.state, TERMINAL_STATES.ATTRIBUTION_NONE);
  assert.equal(none.evidence.unrelatedCommitObserved, true);

  const ambiguous = resolveAttributedCommit({
    promptNumber: '4984',
    recentCommits: [{ hash: '4984abcd', message: '[Orbit] Prompt #4984 — possible task' }],
  });
  assert.equal(ambiguous.reasonCode, 'ATTRIBUTION_AMBIGUOUS');

  const specific = preferSpecificTerminalNote({
    capturedAgentResult: 'Stopped before editing because the working tree was dirty.',
    fallbackNote: 'Superseded stale row: no live process.',
    terminalReason: { headline: 'Generic stale-row summary.' },
  });
  assert.equal(specific, 'Stopped before editing because the working tree was dirty.');
});
