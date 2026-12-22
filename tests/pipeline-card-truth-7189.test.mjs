// #7189 — Pipeline cards must tell the truth about what ran, what landed, and
// what proved it. See .orbit/tmp/overnight-performance-monitor/reconciliation-2026-09-05.md
// section F for the observed defects this covers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';

import { normalizeCompletionReport } from '../src/completion-report-ingestion.js';
import { resolveDisplayedOutcome } from '../src/displayed-outcome.js';

const require = createRequire(import.meta.url);
const actionPolicy = require('../src/modules/pipeline-action-policy.cjs');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pipelineSource = readFileSync(join(root, 'src', 'modules', 'pipeline.js'), 'utf8');

function extractFunction(name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(pipelineSource);
  assert.ok(match, `${name} must exist in the desktop pipeline source`);
  const open = pipelineSource.indexOf('{', match.index);
  let depth = 1;
  let index = open + 1;
  let quote = null;
  let escaped = false;
  while (index < pipelineSource.length && depth > 0) {
    const char = pipelineSource[index++];
    if (escaped) { escaped = false; continue; }
    if (quote) {
      if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth++;
    else if (char === '}') depth--;
  }
  return pipelineSource.slice(match.index, index);
}

// ── Item 1: strip CSI cursor codes from the STATUS field, canonical vocabulary only ──

test('#7189 CSI cursor codes are stripped from report_status whether or not the ESC byte survives', () => {
  assert.equal(normalizeCompletionReport({ status: 'Shipped\x1b[92C', commit: 'abc1234' }).status, 'Shipped');
  assert.equal(normalizeCompletionReport({ status: 'Shipped[92C', commit: 'abc1234' }).status, 'Shipped');
  assert.equal(normalizeCompletionReport({ status: 'Partial[K', commit: 'abc1234' }).status, 'Partial');
  assert.equal(normalizeCompletionReport({ status: 'Shipped[203C', commit: 'abc1234' }).status, 'Shipped');
  assert.equal(normalizeCompletionReport({ status: 'partial\x1b[K', commit: 'abc1234' }).status, 'partial');
});

test('#7189 a status token outside the canonical vocabulary is rejected, not stored verbatim', () => {
  const normalized = normalizeCompletionReport({ status: '<<garbled blob>>', commit: 'abc1234' });
  assert.equal(normalized.status, null);
  assert.equal(normalizeCompletionReport({ status: 'Cancelled', commit: 'abc1234' }).status, null);
});

test('#7189 an ordinary clean status is unaffected', () => {
  assert.equal(normalizeCompletionReport({ status: 'Shipped', commit: 'abc1234' }).status, 'Shipped');
  assert.equal(normalizeCompletionReport({ status: 'Failed', commit: 'abc1234' }).status, 'Failed');
});

// ── Item 3: verified run commit not on canonical -> Integrate is primary, Retry demoted ──

test('#7189 a FAILED row with a verified run commit blocks Retry and allows Integrate (not gated on status===partial)', () => {
  const item = {
    id: 7139, queueRowId: 7139, status: 'failed',
    runCommitHash: 'a'.repeat(40),
    commitVerifiedHash: 'a'.repeat(40),
    hasIntegrationOwnership: true,
    integrationProjectAvailable: true,
  };
  const retry = actionPolicy.evaluatePipelineAction('retry', item);
  assert.equal(retry.allowed, false, 'a verified run commit means retry would rerun already-finished work');
  assert.match(retry.disabledReason, /already saved/i);
  const integrate = actionPolicy.evaluatePipelineAction('integrate', item);
  assert.equal(integrate.allowed, true, 'the same evidence must make Integrate available for a FAILED row, not only a partial one');
});

test('#7189 a FAILED row with no commit evidence keeps ordinary Retry available', () => {
  const item = { id: 7140, queueRowId: 7140, status: 'failed' };
  assert.equal(actionPolicy.evaluatePipelineAction('retry', item).allowed, true);
  assert.equal(actionPolicy.evaluatePipelineAction('integrate', item).allowed, false);
});

test('#7189 the FAILED-card renderer wires Integrate as primary and demotes Retry into a warned secondary menu', () => {
  assert.match(pipelineSource, /rpPipelineIntegratePendingWork\(\$\{item\.queueRowId\},'\$\{escJsAttr\(item\.project\)\}'\)/);
  assert.match(pipelineSource, /rp-secondary-menu/);
  assert.match(pipelineSource, /Retrying reruns finished work already saved as/);
});

// ── Item 4: supersession proof falls back to the successor row's own evidence ──

const evidenceLine = new Function(
  `${extractFunction('_rpCompletedElsewhereEvidence')}\n${extractFunction('_rpCompletedElsewhereEvidenceLine')}\nreturn _rpCompletedElsewhereEvidenceLine;`,
)();

test('#7189 with no successor supplied, behavior is unchanged (backward compatible)', () => {
  assert.equal(
    evidenceLine({ status: 'superseded', terminalReason: { evidence: {} } }),
    'Resolved without direct evidence — review recommended.',
  );
});

test('#7189 a superseded row with no direct evidence falls back to the successor row\'s verified commit + summary', () => {
  const original = { status: 'superseded', terminalReason: { evidence: {} } };
  const successor = { queueRowId: 11647, commit: 'f4d9046e9', reportSummary: 'Landed the fix.' };
  assert.equal(
    evidenceLine(original, successor),
    'Fulfilled by commit f4d9046e9 — Landed the fix.',
  );
});

test('#7189 a successor with no commit still falls through to the honest fallback', () => {
  const original = { status: 'superseded', terminalReason: { evidence: {} } };
  const successor = { queueRowId: 11649, reportSummary: 'no commit here' };
  assert.equal(
    evidenceLine(original, successor),
    'Resolved without direct evidence — review recommended.',
  );
});

test('#7189 the compact-card renderer passes the resolved successor row into the evidence line', () => {
  assert.match(pipelineSource, /_rpCompletedElsewhereEvidenceLine\(item, child\)/);
});

// ── Item 5: never label a row Partial when nothing ran ──

test('#7189 a row with two provisioning timeouts and nothing else displays launch-failed, not Partial', () => {
  const result = resolveDisplayedOutcome({
    row: {
      id: 7142, status: 'partial', verdict: 'partial',
      launch_failure_count: 2,
      metadata: JSON.stringify({ launchRetry: { attempt: 2, failureStage: 'stage_timeout', failureClass: 'launch_deadline_wait' } }),
      terminal_reason: JSON.stringify({ state: 'WORK_NOT_COMMITTED' }),
    },
  });
  assert.equal(result.status, 'launch_failed');
  assert.equal(result.state, 'LAUNCH_FAILED');
  assert.match(result.headline, /no run ever reached a registered process/);
});

test('#7189 a genuinely partial run (ran, hit an integration error) is unaffected', () => {
  const result = resolveDisplayedOutcome({
    hasVerifiedOwnedTaskCommit: false,
    row: {
      id: 6014, status: 'partial', verdict: 'partial',
      terminal_reason: JSON.stringify({ state: 'WORKTREE_INTEGRATION_ERROR', retryable: true }),
    },
  });
  assert.equal(result.state, 'WORK_NOT_COMMITTED');
  assert.equal(result.status, 'partial');
});

test('#7189 a manual partial decision is never second-guessed by the never-ran check', () => {
  const result = resolveDisplayedOutcome({
    row: {
      id: 9001, status: 'partial',
      launch_failure_count: 3,
      terminal_reason: JSON.stringify({
        state: 'WORK_NOT_COMMITTED',
        headline: 'Manually marked partial',
        evidence: { source: 'manual', manualOverride: true, actor: 'operator' },
      }),
    },
  });
  assert.equal(result.manualOverride, true);
  assert.equal(result.status, 'partial');
});

// ── Item 6: remote-status honesty — consume #7187 facts, say "remote not checked" not "unknown" ──

const guidanceContext = vm.createContext({
  OrbitPipelineActionPolicy: actionPolicy,
  _rpCoordinatorMetadataFromItem: () => null,
});
vm.runInContext(
  [
    extractFunction('_rpReportedCommitOwnerNumber'),
    extractFunction('_rpStatusPathList'),
    extractFunction('_rpGuidanceModel'),
    extractFunction('rpTerminalGuidanceModel'),
    extractFunction('rpTerminalGuidance'),
    'this.rpTerminalGuidance = rpTerminalGuidance;',
    'this.rpTerminalGuidanceModel = rpTerminalGuidanceModel;',
  ].join('\n'),
  guidanceContext,
);
const guidance = guidanceContext.rpTerminalGuidance;

test('REMOTE_STATUS_UNKNOWN without the stored remote fact says confirmation is pending', () => {
  const item = {
    status: 'evidence_incomplete',
    commitVerifiedHash: 'f'.repeat(40),
    terminalReason: {
      state: 'REMOTE_STATUS_UNKNOWN',
      evidence: { observations: { publication: 'unavailable' } },
    },
  };
  const sentence = guidance(item);
  assert.match(sentence, /remote confirmation is pending/);
  assert.doesNotMatch(sentence, /\bunknown\b/i);
});

test('a stale publication envelope cannot claim remote confirmation', () => {
  const item = {
    status: 'evidence_incomplete',
    commitVerifiedHash: 'f'.repeat(40),
    terminalReason: {
      state: 'REMOTE_STATUS_UNKNOWN',
      evidence: { observations: { publication: 'present' } },
    },
  };
  const sentence = guidance(item);
  assert.match(sentence, /remote confirmation is pending/);
});

test('an absent publication fact cannot claim the commit is not pushed', () => {
  const item = {
    status: 'evidence_incomplete',
    commitVerifiedHash: 'f'.repeat(40),
    terminalReason: {
      state: 'REMOTE_STATUS_UNKNOWN',
      evidence: { observations: { publication: 'absent' } },
    },
  };
  const sentence = guidance(item);
  assert.match(sentence, /remote confirmation is pending/);
});

test('a shipped card with stored remote confirmation has no guidance or project checkout warning', () => {
  const item = {
    status: 'completed', verdict: 'shipped', pushConfirmedAt: 'confirmed',
    metadata: { autoPushRecovery: { status: 'published', summary: "This project's checkout is dirty and cannot advance." } },
    terminalReason: { state: 'REMOTE_STATUS_UNKNOWN' },
    commitVerifiedHash: 'f'.repeat(40),
  };
  assert.equal(guidance(item), '');
});

// ── Item 7: spawn payload ceiling refused at first detection, not after three attempts ──

test('#7189 an oversized spawn payload check is wired to refuse without consuming the retry budget', () => {
  const source = readFileSync(join(root, 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');
  assert.match(source, /Queued spawn payload too large.*injected context/s);
  assert.match(source, /failLaunchSetup\(_oversizeReason, _oversizeReason, \{ maxAttempts: 1 \}\)/);
  const serverSource = readFileSync(join(root, 'src', 'server.js'), 'utf8');
  assert.match(serverSource, /maxAttemptsOverride/);
});

// Isolated Electron subprocess, matching tests/report-status-is-the-agents-word-11210.test.mjs's
// established pattern: queue.js resolves its DB path from ORBIT_CONFIG_DIR at
// initQueue() time, so a fresh process is what actually isolates it — setting
// the env var mid-process against an already-imported queue.js module (shared
// across every file in the same test batch) would not reliably repoint it.
test('#7189 a deterministic oversize-payload failure exhausts on attempt 1, not after three parked attempts', async () => {
  const { execFile } = await import('node:child_process');
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { promisify } = await import('node:util');
  const os = await import('node:os');
  const execFileAsync = promisify(execFile);

  const scratchRoot = join(root, '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const dir = mkdtempSync(join(scratchRoot, 'payload-ceiling-7189-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ projects: {} }));
  try {
    const electronNode = join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
    const queueUrl = new URL('../src/queue.js', import.meta.url).href;
    const script = `
      process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(dir)};
      const queue = await import(${JSON.stringify(queueUrl)});
      await queue.initQueue();
      const db = queue.getDb();
      db.prepare("INSERT INTO prompts (id, project, content, status, launch_attempt_id) VALUES (77189, 'orbit', '[Orbit] test', 'launching', 'attempt-1')").run();
      const result = queue.recordLaunchAttemptFailure(77189, 'Queued spawn payload too large: 31863 bytes exceeds 30000 byte ceiling', {
        launchAttemptId: 'attempt-1',
        claimedBy: null,
        failureStage: 'prompt-payload',
        maxAttempts: 1,
      });
      const row = db.prepare('SELECT status FROM prompts WHERE id = 77189').get();
      console.log(JSON.stringify({ result: { changed: result.changed, exhausted: result.exhausted, attempt: result.attempt }, row }));
    `;
    const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
      cwd: root,
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      maxBuffer: 8 * 1024 * 1024,
    });
    const out = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(out.result.changed, true);
    assert.equal(out.result.exhausted, true);
    assert.equal(out.result.attempt, 1, 'a deterministic oversize failure must exhaust on the first attempt');
    assert.equal(out.row.status, 'launch_failed', 'the row settles launch_failed on attempt 1, not after three parked attempts');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a successful onboarding row shows no verification guidance; a failed one keeps it', () => {
  // Onboarding cards (the Qubic build and the pieces, app icon and worlds actions) read
  // "verification warning ... re-check the attributed commit" to a first-time user watching
  // the tour succeed. Orbit's own deterministic steps are not agent reports.
  const model = guidanceContext.rpTerminalGuidanceModel;
  const shippedRemoteUnknown = {
    status: 'completed',
    verdict: 'shipped',
    commitVerifiedHash: 'f'.repeat(40),
    terminalReason: { state: 'REMOTE_STATUS_UNKNOWN', evidence: { observations: { publication: 'unavailable' } } },
  };
  assert.equal(model({ ...shippedRemoteUnknown, onboardingAction: 'embed-pieces', source: 'onboarding-action' }).sentence, '');
  assert.equal(model({ ...shippedRemoteUnknown, source: 'onboarding-build' }).sentence, '');
  assert.notEqual(model(shippedRemoteUnknown).sentence, '', 'an ordinary agent row keeps its guidance');
  const failedOnboarding = {
    status: 'failed',
    source: 'onboarding-action',
    onboardingAction: 'embed-app',
    terminalReason: { state: 'FAILED', headline: 'Could not write icon.png' },
  };
  assert.notEqual(model(failedOnboarding).sentence, '', 'a failed onboarding row still says what happened');
});
