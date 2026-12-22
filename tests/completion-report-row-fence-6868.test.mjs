import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  findCodexSessionMessageByAnchorAsync,
  recoverCodexCleanCompletionReport,
  resolveCodexRunAnchorFromRow,
} from '../src/codex-clean-report-recovery.js';
import { ingestReportBeforeClassification, recoverStructuredReport } from '../src/completion-report-ingestion.js';
import { selectNewestSessionInRun } from '../src/terminal-report-recovery-gate.js';

const STARTED_AT = '2026-08-31T01:35:00.000Z';
const ENDED_AT = '2026-08-31T01:36:00.000Z';
const OWN_COMMIT = '2dc11b2e7a3f4567890123456789012345678901';
const FOREIGN_COMMIT = '5b31047d2e3d4567890123456789012345678901';

function anchor(rowId, nonce) {
  return `ORBIT_CODEX_RUN_ANCHOR:orbit:${rowId}:orbit--q${rowId}:${nonce}`;
}

function report(summary, commit) {
  return [
    '<completion_report>',
    'STATUS: Shipped',
    `SUMMARY: ${summary}`,
    'FILES: src/danceos.js',
    `COMMIT: ${commit}`,
    'NOTES: none',
    '</completion_report>',
  ].join('\n');
}

async function writeRollout(dir, name, { runAnchor, startedAt, summary, commit }) {
  await writeFile(path.join(dir, `rollout-${name}.jsonl`), [
    JSON.stringify({ timestamp: startedAt, type: 'session_meta', payload: { id: name } }),
    JSON.stringify({ timestamp: startedAt, payload: { type: 'message', role: 'user', text: `<!-- ${runAnchor} -->` } }),
    JSON.stringify({ timestamp: startedAt, payload: { type: 'agent_message', message: report(summary, commit) } }),
  ].join('\n'), 'utf8');
}

test('#6868 concurrent Codex rows recover only the rollout named by their row-owned anchor', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbit-row-fence-6868-'));
  const sessions = path.join(root, 'sessions');
  await mkdir(sessions, { recursive: true });
  try {
    const firstAnchor = anchor(869, 'first');
    const secondAnchor = anchor(868, 'second');
    await writeRollout(sessions, 'q869', {
      runAnchor: firstAnchor,
      startedAt: '2026-08-31T01:35:07.000Z',
      summary: 'orbit q869',
      commit: OWN_COMMIT,
    });
    await writeRollout(sessions, 'q868', {
      runAnchor: secondAnchor,
      startedAt: '2026-08-31T01:35:12.000Z',
      summary: 'danceos q868',
      commit: FOREIGN_COMMIT,
    });

    for (const expected of [
      { rowId: 869, runAnchor: firstAnchor, summary: 'orbit q869' },
      { rowId: 868, runAnchor: secondAnchor, summary: 'danceos q868' },
    ]) {
      const rowIdentity = resolveCodexRunAnchorFromRow({
        id: expected.rowId,
        project: 'orbit',
        content: `queued row ${expected.rowId}\n<!-- ${expected.runAnchor} -->`,
      });
      assert.equal(rowIdentity.ok, true);
      const recovered = await findCodexSessionMessageByAnchorAsync(rowIdentity.anchor, {
        sessionDirs: [sessions],
        spawnTimeIso: STARTED_AT,
        endedAtIso: ENDED_AT,
        expectedQueueRowId: expected.rowId,
        expectedSlug: 'orbit',
        selectNewestSessionInRun,
      });
      assert.equal(recovered.ok, true);
      assert.match(recovered.text, new RegExp(`SUMMARY: ${expected.summary}`));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('#6868 a drifted active-process entry cannot override the queue row anchor', () => {
  const rowAnchor = anchor(869, 'row-owner');
  const row = {
    id: 869,
    project: 'orbit',
    content: `approved prompt\n\n<!-- ${rowAnchor} -->`,
  };
  const driftedEntry = { queueRowId: 868, _codexRunAnchor: anchor(868, 'drifted-neighbour') };

  const resolved = resolveCodexRunAnchorFromRow(row, driftedEntry);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.anchor, rowAnchor);
  assert.notEqual(resolved.anchor, driftedEntry._codexRunAnchor);
  assert.equal(resolved.source, 'row-content');

  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function _ensureTerminalReportRecovery');
  const end = source.indexOf('async function _finalizeRecoveredReportThroughCoordinator', start);
  assert.ok(start >= 0 && end > start);
  const recovery = source.slice(start, end);
  assert.match(recovery, /resolveCodexRunAnchorFromRow\(freshRow\)/);
  assert.doesNotMatch(recovery, /anchor:\s*entry\?\._codexRunAnchor/);
});

test('#6868 an anchor carrying another queue row id is rejected before any clean report is accepted', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbit-anchor-mismatch-6868-'));
  try {
    const outputPath = path.join(root, 'codex-last-message.txt');
    await writeFile(outputPath, report('wrong row', FOREIGN_COMMIT), 'utf8');
    const recovered = await recoverCodexCleanCompletionReport({
      slug: 'orbit',
      queueRowId: 869,
      sessionId: 'orbit--q869',
      anchor: anchor(868, 'wrong-row'),
      spawnTimeIso: STARTED_AT,
      endedAtIso: ENDED_AT,
      outputLastMessagePath: outputPath,
      waitMs: 0,
    });
    assert.equal(recovered.ok, false);
    assert.match(recovered.reason, /does not match queue row 869/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('#6868 duplicate rollout matches are an attribution error instead of a recency tie', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbit-anchor-duplicate-6868-'));
  const sessions = path.join(root, 'sessions');
  await mkdir(sessions, { recursive: true });
  try {
    const runAnchor = anchor(869, 'duplicate');
    await writeRollout(sessions, 'duplicate-a', {
      runAnchor,
      startedAt: '2026-08-31T01:35:07.000Z',
      summary: 'first',
      commit: OWN_COMMIT,
    });
    await writeRollout(sessions, 'duplicate-b', {
      runAnchor,
      startedAt: '2026-08-31T01:35:12.000Z',
      summary: 'second',
      commit: OWN_COMMIT,
    });
    const recovered = await findCodexSessionMessageByAnchorAsync(runAnchor, {
      sessionDirs: [sessions],
      spawnTimeIso: STARTED_AT,
      endedAtIso: ENDED_AT,
      expectedQueueRowId: 869,
      expectedSlug: 'orbit',
      selectNewestSessionInRun,
    });
    assert.equal(recovered.ok, false);
    assert.match(recovered.reason, /refusing ambiguous unique anchor/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('#6868 an unresolved log commit cannot outrank a valid PTY report', async () => {
  const ptyReport = {
    status: 'Failed',
    summary: 'The row-owned lint run failed.',
    commit: OWN_COMMIT,
  };
  const logTailText = report('A neighbouring repository shipped.', FOREIGN_COMMIT);
  const unresolved = await recoverStructuredReport({
    ptyReport,
    logTailText,
    isCommitResolvable: async commit => commit !== FOREIGN_COMMIT,
  });
  assert.equal(unresolved.summary, ptyReport.summary);
  assert.equal(unresolved.commit, OWN_COMMIT);

  const ingested = await ingestReportBeforeClassification({
    row: { id: 869, project: 'orbit' },
    ptyReport,
    logTailText,
    isCommitResolvable: async () => false,
    applyAgentReportVerdict: () => ({ changed: true }),
  });
  assert.equal(ingested.ingested, true);
  assert.equal(ingested.report.summary, ptyReport.summary);
  assert.equal(ingested.attributedCommit, OWN_COMMIT);

  const resolved = await recoverStructuredReport({
    ptyReport,
    logTailText,
    isCommitResolvable: async commit => commit === FOREIGN_COMMIT,
  });
  assert.equal(resolved.summary, 'A neighbouring repository shipped.');
  assert.equal(resolved.commit, FOREIGN_COMMIT);
});

test('#6868 a missing run end never creates an implicit now-bounded selection', () => {
  const candidate = { startTimestampMs: Date.parse('2026-08-31T01:35:07.000Z') };
  assert.equal(selectNewestSessionInRun([candidate], {
    startedAt: STARTED_AT,
    timestampMs: Date.parse,
  }), null);
});
