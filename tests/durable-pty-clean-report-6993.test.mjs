import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { parseCompletionReport } from '../src/completion-log.js';
import { evaluatePromptVerification } from '../src/completion-report-integrity.js';
import { repairVerificationEvidenceFromDurableLog } from '../src/completion-report-verification-repair.js';
import { createPromptLogWriter } from '../src/prompt-log.js';
import { createPtyScreenMirror } from '../src/pty-screen-mirror.js';

// The reviewed fixture is stored LF-normalized; node-pty delivers the terminal
// stream with CRLF line discipline, which matters when replaying CHA sequences.
const rawFixture = readFileSync(new URL('./fixtures/q885-repainted-ledger-6993.txt', import.meta.url), 'utf8').replace(/\n/g, '\r\n');
const prompt = `[Orbit] Prompt #6993 — durable PTY log recovery

## Verification
${[
  'Fresh Git head', 'Validator output', 'Production disabled', 'No superseded runner',
  'Raw replay retained', 'Clean sidecar persisted', 'Database preflight', 'Live deployment proof',
  'Fresh deployment equals authorization', 'Production deployment exactly matches',
].map((item, index) => `${index + 1}. ${item}`).join('\n')}`;

function repairCandidate() {
  return {
    id: 6993,
    content: prompt,
    log_path: 'C:/durable/q885.log',
    report_seen_at: '2026-09-02T00:00:00.000Z',
    report_status: 'Shipped',
    terminal_reason: JSON.stringify({
      state: 'SHIPPED',
      evidence: {
        verificationState: 'verification_unreported',
        verificationParseDiagnostic: '(no verification report content)',
        verificationChecklist: [],
      },
    }),
  };
}

async function resolvedFixture() {
  const mirror = createPtyScreenMirror({ cols: 220, rows: 50 });
  try {
    mirror.feed(rawFixture);
    return await mirror.snapshotText();
  } finally {
    mirror.dispose();
  }
}

test('#6993 resolves CSI CHA repaint fragments before durable report parsing', async () => {
  const rawParsed = parseCompletionReport(rawFixture);
  assert.equal(rawParsed.report.VERIFICATION.includes('PASxS'), true, 'the raw stream remains unsafe to parse');

  const resolved = await resolvedFixture();
  const parsed = parseCompletionReport(resolved);
  const evaluation = evaluatePromptVerification({ promptText: prompt, report: parsed.report, rawReport: parsed.report.VERIFICATION });

  assert.equal(parsed.found, true);
  assert.equal(parsed.report.VERIFICATION.includes('PASxS'), false);
  assert.equal(evaluation.items.filter(item => item.status === 'pass').length, 6);
  assert.equal(evaluation.items.filter(item => item.status === 'not-run').length, 2);
  assert.equal(evaluation.items.filter(item => item.status === 'fail').length, 2);
  assert.equal(evaluation.state, 'verification_failed');
});

test('#6993 persists resolved evidence beside the byte-exact raw PTY replay and repairs from it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-6993-'));
  try {
    const writer = createPromptLogWriter({ promptNumber: '6993', queueId: 'orbit--q885', logsRoot: dir });
    writer.append('stdout', rawFixture);
    writer.appendRawPty(Buffer.from(rawFixture));
    writer.appendResolvedPtySnapshot(await resolvedFixture());
    await writer.close();

    assert.deepEqual(readFileSync(writer.rawPtyPath), Buffer.from(rawFixture), 'raw replay remains byte-exact');
    const clean = readFileSync(writer.cleanPath, 'utf8');
    const repaired = repairVerificationEvidenceFromDurableLog(repairCandidate(), clean);
    assert.ok(repaired);
    assert.equal(repaired.evidence.verificationState, 'verification_failed');
    assert.equal(repaired.evidence.verificationChecklist.filter(item => item.status === 'pass').length, 6);
    assert.equal(repaired.evidence.verificationChecklist.filter(item => item.status === 'not-run').length, 2);
    assert.equal(repaired.evidence.verificationChecklist.filter(item => item.status === 'fail').length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#6993 distinguishes a parser loss from an agent omitting verification', () => {
  const unparseable = evaluatePromptVerification({
    promptText: prompt,
    report: null,
    rawReport: '<completion_report>\nSTATUS: Shipped\n</completion_report>',
  });
  const omitted = evaluatePromptVerification({
    promptText: prompt,
    report: { STATUS: 'Shipped' },
    rawReport: '<completion_report>\nSTATUS: Shipped\n</completion_report>',
  });

  assert.equal(unparseable.state, 'verification_parse_failed');
  assert.equal(unparseable.unreportedKind, 'parser-loss');
  assert.equal(omitted.state, 'verification_unreported');
  assert.equal(omitted.unreportedKind, 'omitted');
});
