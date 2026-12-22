// #7620 — how the process ended is recorded, and an unexplained exit stays
// unexplained.
//
// 2026-09-17, q12278: the row carried only `Claude Code exited with code null`.
// The honest answer — neither Orbit nor the broker recorded terminating that
// process — had to be reconstructed by hand from kill-audit.log and
// broker-termination-evidence.jsonl. These tests pin the record, its bound, its
// redaction, and the refusal to blame a killer that did not act.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  BROKER_EVIDENCE_TAIL_MAX_BYTES,
  RUN_PROCESS_EXIT_TAIL_MAX_BYTES,
  boundUtf8Tail,
  buildRunProcessExitDiagnostic,
  processExitDiagnosticSummary,
  readBrokerTerminationObservation,
  recordRunProcessExitDiagnostic,
  sanitizeProcessExitTail,
} from '../src/run-process-exit-diagnostic.js';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });

test('a killed run records the signal and the termination source Orbit observed', () => {
  const killed = buildRunProcessExitDiagnostic({
    code: null,
    signal: 'SIGKILL',
    stderrTail: 'last line before the kill',
    observations: { killedByLiveMonitor: true },
  });
  assert.equal(killed.exitCode, null);
  assert.equal(killed.signal, 'SIGKILL');
  assert.equal(killed.terminationSource, 'orbit-live-monitor');
  assert.equal(killed.terminationActor, 'orbit');
  assert.match(processExitDiagnosticSummary(killed), /termination=orbit-live-monitor actor=orbit/);

  const cancelled = buildRunProcessExitDiagnostic({
    code: null,
    signal: 'SIGTERM',
    observations: { cancelledByUser: true, killedByLiveMonitor: true },
  });
  assert.equal(cancelled.terminationSource, 'orbit-operator-cancellation', 'the operator cancellation is the earlier, more specific fact');

  const agentExit = buildRunProcessExitDiagnostic({ code: 1, observations: {} });
  assert.equal(agentExit.terminationSource, 'agent-exit');
  assert.equal(agentExit.terminationActor, 'agent');
});

test('an unexplained exit is recorded as unexplained, not blamed on a killer that did not act', (t) => {
  const dir = mkdtempSync(join(scratchRoot, 'exit-diag-7620-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const evidencePath = join(dir, 'broker-termination-evidence.jsonl');

  // Exactly what q12278's evidence file held: a durable grant was installed and
  // nothing was ever executed. The broker did NOT terminate this process.
  writeFileSync(evidencePath, `${JSON.stringify({
    component: 'agent-pty-broker',
    brokerPid: 68656,
    queueRowId: 12278,
    sessionId: 's1',
    source: 'grant-install',
    reason: 'durable-termination-grant-installed',
    accepted: true,
  })}\n`);

  const brokerOnly = readBrokerTerminationObservation({ filePath: evidencePath, queueRowId: 12278 });
  assert.equal(brokerOnly.terminated, false, 'a grant install is not a termination');
  assert.equal(brokerOnly.accepted, true);

  const diagnostic = buildRunProcessExitDiagnostic({
    code: null,
    signal: null,
    stderrTail: 'agent output ended here',
    brokerTermination: brokerOnly,
  });
  assert.equal(diagnostic.terminationSource, 'unexplained');
  assert.equal(diagnostic.terminationActor, 'unknown');
  assert.match(diagnostic.terminationDetail, /neither Orbit nor the broker recorded terminating it/);
  assert.equal(diagnostic.brokerObserved.terminated, false);
  assert.doesNotMatch(processExitDiagnosticSummary(diagnostic), /actor=orbit|actor=broker/);
  assert.match(processExitDiagnosticSummary(diagnostic), /exitCode=null signal=none termination=unexplained/);

  // An accepted signal the broker really sent IS a broker termination.
  writeFileSync(evidencePath, `${JSON.stringify({
    component: 'agent-pty-broker',
    queueRowId: 12278,
    source: 'terminate',
    reason: 'accepted-durable-termination-decision',
    accepted: true,
    signal: 'SIGTERM',
  })}\n`);
  const sent = readBrokerTerminationObservation({ filePath: evidencePath, queueRowId: 12278 });
  assert.equal(sent.terminated, true);
  const brokerKill = buildRunProcessExitDiagnostic({ code: null, signal: 'SIGTERM', brokerTermination: sent });
  assert.equal(brokerKill.terminationSource, 'broker-termination');
  assert.equal(brokerKill.terminationActor, 'broker');

  // Another row's evidence is never read as this row's.
  assert.equal(readBrokerTerminationObservation({ filePath: evidencePath, queueRowId: 99999 }), null);
  assert.equal(readBrokerTerminationObservation({ filePath: join(dir, 'absent.jsonl'), queueRowId: 12278 }), null);
});

test('the stored and displayed tail share one explicit bound and stay valid UTF-8', () => {
  const multibyte = 'é'.repeat(1000);
  const bounded = boundUtf8Tail(multibyte, 64);
  assert.equal(Buffer.byteLength(bounded.text, 'utf8') <= 64, true);
  assert.equal(bounded.text.isWellFormed(), true, 'no split code point and no lone surrogate');
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.text, multibyte.slice(-32));

  const huge = 'x'.repeat(RUN_PROCESS_EXIT_TAIL_MAX_BYTES * 2);
  const tail = sanitizeProcessExitTail(huge);
  assert.equal(tail.bytes <= RUN_PROCESS_EXIT_TAIL_MAX_BYTES, true);
  const displayed = processExitDiagnosticSummary(buildRunProcessExitDiagnostic({ code: 1, stderrTail: huge }));
  assert.equal(Buffer.byteLength(displayed, 'utf8') <= RUN_PROCESS_EXIT_TAIL_MAX_BYTES + 128, true, 'the display is bounded by the same number');

  // Invalid bytes decode to replacement characters rather than leaving the
  // string un-representable on a later JSON write.
  const invalid = boundUtf8Tail(Buffer.from([0xe2, 0x28, 0xa1, 0x41, 0x41]).toString('utf8'), 64);
  assert.equal(invalid.text.isWellFormed(), true);
});

test('credentials never reach the stored or displayed tail', () => {
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz012345';
  const bearer = 'Bearer abcdefghijklmnopqrstuvwxyz0123456789';
  const diagnostic = buildRunProcessExitDiagnostic({
    code: null,
    stderrTail: `auth failed for ${secret} with ${bearer}`,
  });
  assert.doesNotMatch(diagnostic.tailText, /sk-abcdefghijklmnopqrstuvwxyz012345/);
  assert.doesNotMatch(diagnostic.tailText, /abcdefghijklmnopqrstuvwxyz0123456789/);
  assert.match(diagnostic.tailText, /\[REDACTED:/);
  assert.doesNotMatch(processExitDiagnosticSummary(diagnostic), /abcdefghijklmnopqrstuvwxyz0123456789/);
});

test('the diagnosis lands on the run row and nowhere else', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, metadata TEXT)');
  db.prepare('INSERT INTO prompts (id, metadata) VALUES (?, ?)').run(12278, JSON.stringify({ promptNumber: '#7614' }));
  const diagnostic = buildRunProcessExitDiagnostic({
    code: null,
    signal: null,
    stderrTail: 'tail bytes',
    observations: {},
    brokerTermination: null,
  });

  const recorded = recordRunProcessExitDiagnostic(db, 12278, diagnostic);
  assert.equal(recorded.terminationSource, 'unexplained');
  assert.equal(recorded.tailText, 'tail bytes');
  assert.equal(recorded.tailMaxBytes, RUN_PROCESS_EXIT_TAIL_MAX_BYTES);
  const metadata = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = 12278').get().metadata);
  assert.equal(metadata.promptNumber, '#7614', 'existing metadata is preserved');
  assert.equal(metadata.runProcessExitDiagnostic.signal, null);
  assert.equal(metadata.runProcessExitDiagnostic.terminationActor, 'unknown');
  // An unknown row is a no-op rather than an error on the exit path.
  assert.equal(recordRunProcessExitDiagnostic(db, 999999, diagnostic), null);
  db.close();
});

test('the broker evidence reader is bounded by its own explicit maximum', (t) => {
  const dir = mkdtempSync(join(scratchRoot, 'exit-diag-bound-7620-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const evidencePath = join(dir, 'broker-termination-evidence.jsonl');
  const filler = `${JSON.stringify({ component: 'agent-pty-broker', queueRowId: 1, source: 'grant-install', reason: 'durable-termination-grant-installed' })}\n`;
  const padding = filler.repeat(Math.ceil((BROKER_EVIDENCE_TAIL_MAX_BYTES * 2) / filler.length));
  writeFileSync(evidencePath, `${padding}${JSON.stringify({
    component: 'agent-pty-broker', queueRowId: 12278, source: 'terminate', reason: 'accepted-durable-termination-decision', accepted: true, signal: 'SIGTERM',
  })}\n`);

  const observed = readBrokerTerminationObservation({ filePath: evidencePath, queueRowId: 12278 });
  assert.equal(observed.terminated, true);
  // The record is beyond the bound from the start of the file, which is what
  // proves the read is a tail and not a whole-file parse.
  assert.equal(observed.queueRowId, undefined);
});
