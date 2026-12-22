import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  readCodexLastMessageFile,
  recoverCodexCleanCompletionReport,
} from '../src/codex-clean-report-recovery.js';
import {
  ingestReportBeforeClassification,
  recoverStructuredReport,
} from '../src/completion-report-ingestion.js';
import { evaluateParkedPtyTwoSignalGate } from '../src/pty-two-signal.js';
import { selectNewestSessionInRun } from '../src/terminal-report-recovery-gate.js';

const COMMIT = '1234567890abcdef1234567890abcdef12345678';
const REPORT = [
  '<completion_report>',
  'STATUS: Shipped',
  `COMMIT: ${COMMIT}`,
  'SUMMARY: Clean semantic report arrived after exact Git verification.',
  'FILES: src/ordered.js',
  'NOTES: raw PTY was deliberately unusable',
  '</completion_report>',
].join('\n');
const SPAWN_TIME = '2026-07-26T00:00:00.000Z';

function parseTime(value) {
  return Date.parse(value);
}

function recover(args) {
  return recoverCodexCleanCompletionReport({
    slug: 'orbit',
    queueRowId: 5865,
    sessionId: 'orbit--q5865',
    spawnTimeIso: SPAWN_TIME,
    timestampMs: parseTime,
    selectNewestSessionInRun,
    waitMs: 0,
    pollMs: 0,
    delay: async () => {},
    log: () => {},
    ...args,
  });
}

test('PROMPT #5865e commit-before-report converges through Codex output-last-message, never Git alone', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbit-codex-clean-5865e-'));
  try {
    const outputPath = path.join(root, 'codex-last-message.txt');
    await writeFile(outputPath, REPORT, 'utf8');

    const gitOnly = evaluateParkedPtyTwoSignalGate({
      reportSeen: false,
      reportedCommit: COMMIT,
      commitVerified: true,
    });
    assert.deepEqual(gitOnly, { action: 'wait', reason: 'missing-report' });

    const recovered = await recover({
      anchor: 'ORBIT_CODEX_RUN_ANCHOR:orbit:5865:output',
      outputLastMessagePath: outputPath,
      sessionDirs: [],
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.source, 'codex-output-last-message');
    assert.equal(recovered.text, REPORT);

    const writes = [];
    const ingestion = await ingestReportBeforeClassification({
      row: { id: 5865 },
      route: 'codex-clean-output-last-message',
      ptyReport: null,
      logTailText: recovered.text,
      applyAgentReportVerdict: (row, decision) => {
        writes.push({ row, decision });
        return { changed: true };
      },
      log: () => {},
    });
    assert.equal(ingestion.ingested, true);
    assert.equal(ingestion.skipClassifier, true);
    assert.equal(ingestion.report.status, 'Shipped');
    assert.equal(ingestion.report.summary, 'Clean semantic report arrived after exact Git verification.');
    assert.equal(ingestion.attributedCommit, COMMIT);
    assert.equal(writes.length, 1);

    const converged = evaluateParkedPtyTwoSignalGate({
      reportSeen: true,
      reportedCommit: ingestion.attributedCommit,
      commitVerified: true,
    });
    assert.deepEqual(converged, { action: 'ship', reason: 'both-signals' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('PROMPT #5865e missing output close tag falls back to the matching anchored Codex session JSONL', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbit-codex-session-5865e-'));
  try {
    const outputPath = path.join(root, 'codex-last-message.txt');
    const sessions = path.join(root, 'sessions');
    await mkdir(sessions, { recursive: true });
    await writeFile(outputPath, REPORT.replace('</completion_report>', ''), 'utf8');

    const anchor = 'ORBIT_CODEX_RUN_ANCHOR:orbit:5865:exact';
    const wrongAnchor = 'ORBIT_CODEX_RUN_ANCHOR:orbit:5865:wrong';
    await writeFile(path.join(sessions, 'rollout-wrong.jsonl'), [
      JSON.stringify({ timestamp: '2026-07-26T00:00:01.000Z', type: 'session_meta', payload: { id: 'wrong' } }),
      JSON.stringify({ timestamp: '2026-07-26T00:00:02.000Z', payload: { type: 'message', role: 'user', text: wrongAnchor } }),
      JSON.stringify({ timestamp: '2026-07-26T00:00:03.000Z', payload: { type: 'agent_message', message: REPORT } }),
    ].join('\n'), 'utf8');
    await writeFile(path.join(sessions, 'rollout-exact.jsonl'), [
      JSON.stringify({ timestamp: '2026-07-26T00:00:01.000Z', type: 'session_meta', payload: { id: 'exact-session' } }),
      JSON.stringify({ timestamp: '2026-07-26T00:00:02.000Z', payload: { type: 'message', role: 'user', text: anchor } }),
      JSON.stringify({ timestamp: '2026-07-26T00:00:03.000Z', payload: { type: 'agent_message', message: REPORT } }),
    ].join('\n'), 'utf8');

    const recovered = await recover({
      anchor,
      outputLastMessagePath: outputPath,
      sessionDirs: [sessions],
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.source, 'codex-session-jsonl');
    assert.equal(recovered.sessionId, 'exact-session');
    assert.equal(recovered.text, REPORT);

    const parsed = await recoverStructuredReport({
      ptyReport: null,
      logTailText: recovered.text,
    });
    assert.equal(parsed.status, 'Shipped');
    assert.equal(parsed.commit, COMMIT);
    assert.equal(parsed.summary, 'Clean semantic report arrived after exact Git verification.');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('PROMPT #5865e wrong anchor, stale output, missing close tag, and raw PTY noise cannot authorize Shipped', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbit-codex-negative-5865e-'));
  try {
    const sessions = path.join(root, 'sessions');
    await mkdir(sessions, { recursive: true });
    const staleOutput = path.join(root, 'stale-last-message.txt');
    await writeFile(staleOutput, REPORT, 'utf8');
    utimesSync(staleOutput, new Date('2020-01-01T00:00:00.000Z'), new Date('2020-01-01T00:00:00.000Z'));
    assert.equal(readCodexLastMessageFile(staleOutput, {
      spawnTimeIso: SPAWN_TIME,
      timestampMs: parseTime,
    }).reason, 'output-last-message file predates this run');
    const wrongAnchor = 'ORBIT_CODEX_RUN_ANCHOR:orbit:5865:wrong-only';
    await writeFile(path.join(sessions, 'rollout-wrong-only.jsonl'), [
      JSON.stringify({ timestamp: '2026-07-26T00:00:01.000Z', type: 'session_meta', payload: { id: 'wrong-only' } }),
      JSON.stringify({ timestamp: '2026-07-26T00:00:02.000Z', payload: { type: 'message', role: 'user', text: wrongAnchor } }),
      JSON.stringify({ timestamp: '2026-07-26T00:00:03.000Z', payload: { type: 'agent_message', message: REPORT } }),
    ].join('\n'), 'utf8');

    const rejected = await recover({
      anchor: 'ORBIT_CODEX_RUN_ANCHOR:orbit:5865:not-present',
      outputLastMessagePath: staleOutput,
      sessionDirs: [sessions],
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, 'no anchored session jsonl found');

    const incompleteOutput = path.join(root, 'incomplete-last-message.txt');
    await writeFile(incompleteOutput, REPORT.replace('</completion_report>', ''), 'utf8');
    const incomplete = await recover({
      anchor: 'ORBIT_CODEX_RUN_ANCHOR:orbit:5865:not-present',
      outputLastMessagePath: incompleteOutput,
      sessionDirs: [],
    });
    assert.equal(incomplete.ok, false);

    const rawPty = await recoverStructuredReport({
      ptyReport: null,
      logTailText: 'STATUS Shipped-ish COMMIT maybe ' + COMMIT,
    });
    assert.equal(rawPty, null);
    assert.deepEqual(evaluateParkedPtyTwoSignalGate({
      reportSeen: false,
      reportedCommit: COMMIT,
      commitVerified: true,
    }), { action: 'wait', reason: 'missing-report' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
