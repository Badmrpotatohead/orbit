import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  applyPromptVerificationVerdictGate,
  evaluatePromptVerification,
  extractPromptVerificationSpecs,
} from '../src/completion-report-integrity.js';
import { createIoGovernor, PROMPT_VERIFICATION_IO_LANE } from '../src/io-governor.js';
import {
  readPromptVerificationEvidence,
  runMarkedPromptVerification,
  writePromptVerificationEvidence,
} from '../src/prompt-verification-runner.js';

const TMP_ROOT = resolve('.orbit/tmp');
mkdirSync(TMP_ROOT, { recursive: true });

function fixture() {
  const root = mkdtempSync(join(TMP_ROOT, 'verification-6187-'));
  const canonicalPath = join(root, 'canonical');
  const worktreePath = join(root, 'run-worktree');
  mkdirSync(canonicalPath);
  mkdirSync(worktreePath);
  return {
    root,
    canonicalPath,
    worktreePath,
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }),
  };
}

function prompt(items) {
  return `Task.\n\n## Verification\n${items.map(item => `- ${item}`).join('\n')}\n\n## FAILURE CONDITIONS\n- none`;
}

function runnerOptions(fx, promptText, extra = {}) {
  return {
    promptText,
    worktreePath: fx.worktreePath,
    canonicalPath: fx.canonicalPath,
    ioGovernor: createIoGovernor({ getHealthSnapshot: () => ({ status: 'ok' }) }),
    queueRowId: 6187,
    getUid: () => 501,
    ...extra,
  };
}

test('#6187 parser marks only an exact list-prefix [run: ...] opt-in', () => {
  const specs = extractPromptVerificationSpecs(prompt([
    '[run: node -e "process.exit(0)"] marked',
    'prose mentions [run: node -e "process.exit(9)"] but is unmarked',
    '[RUN: printf ok] case-insensitive marker',
    '[run: node -e "console.log([1])"] ambiguous boundary is fail-closed',
  ]));
  assert.deepEqual(specs.map(item => ({ runnable: item.runnable, command: item.command })), [
    { runnable: true, command: 'node -e "process.exit(0)"' },
    { runnable: false, command: null },
    { runnable: true, command: 'printf ok' },
    { runnable: false, command: null },
  ]);
});

test('#6187 pass and non-zero exit record exact command, exit code, and Orbit provenance', async () => {
  const fx = fixture();
  try {
    const promptText = prompt([
      '[run: node  -e "console.log(process.cwd()); console.log(\'real-output\'); process.exit(0)"] passing item',
      '[run: node -e "console.error(\'real-error\'); process.exit(3)"] failing item',
    ]);
    const results = await runMarkedPromptVerification(runnerOptions(fx, promptText));
    assert.deepEqual(results.map(item => item.status), ['pass', 'fail']);
    assert.deepEqual(results.map(item => item.exitCode), [0, 3]);
    assert.ok(results.every(item => item.provenance === 'orbit'));
    assert.match(results[0].evidence, /command: node  -e "console\.log\(process\.cwd\(\)\); console\.log\('real-output'\); process\.exit\(0\)"/);
    assert.match(results[0].evidence, /exit code: 0/);
    assert.match(results[0].evidence, /real-output/);
    assert.match(results[0].evidence, new RegExp(fx.worktreePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(results[1].evidence, /exit code: 3/);
    assert.match(results[1].evidence, /real-error/);
    assert.doesNotMatch(results[1].evidence, /outcome: pass/);
  } finally {
    fx.cleanup();
  }
});

test('#6358 observed runnable outcomes include duration and never veto shipping', async () => {
  const fx = fixture();
  try {
    const promptText = prompt([
      '[run: node -e "console.log(\'observed-pass\'); process.exit(0)"] passing item',
      '[run: node -e "console.error(\'observed-failure\'); process.exit(3)"] failing item',
      'the operator confirms the rendered card',
    ]);
    const results = await runMarkedPromptVerification(runnerOptions(fx, promptText));
    assert.deepEqual(results.map(item => item.status), ['pass', 'fail']);
    assert.ok(results.every(item => Number.isFinite(item.durationMs) && item.durationMs >= 0));
    assert.match(results[0].evidence, /duration: \d+ms/);

    const evaluated = evaluatePromptVerification({ promptText, executedOutcomes: results });
    assert.equal(evaluated.items[0].answered, true);
    assert.equal(evaluated.items[0].exitCode, 0);
    assert.equal(evaluated.items[0].provenance, 'orbit');
    assert.equal(evaluated.items[1].answered, true);
    assert.equal(evaluated.items[1].status, 'fail');
    assert.equal(evaluated.items[1].command, 'node -e "console.error(\'observed-failure\'); process.exit(3)"');
    assert.match(evaluated.items[1].output, /observed-failure/);
    assert.ok(Number.isFinite(evaluated.items[1].durationMs));
    assert.equal(evaluated.items[2].answered, false);

    const settlement = applyPromptVerificationVerdictGate({
      verdict: 'shipped',
      promptText,
      terminalReason: {
        state: 'SHIPPED',
        evidence: { verificationChecklist: evaluated.items },
      },
    });
    assert.equal(settlement.verdict, 'shipped');
    assert.equal(settlement.gated, false);
    assert.equal(settlement.terminalReason.state, 'SHIPPED');
    assert.equal(settlement.terminalReason.evidence.verificationState, 'verification_failed');
  } finally {
    fx.cleanup();
  }
});

test('#6187 unmarked prose is never executed and remains agent-reported', async () => {
  const fx = fixture();
  try {
    const markerPath = join(fx.worktreePath, 'must-not-exist.txt');
    const promptText = prompt([
      `node -e "require('node:fs').writeFileSync('${markerPath}', 'bad')" should not run`,
      '[run: node -e "process.exit(0)"] explicitly marked',
      'the mobile card is visually correct',
    ]);
    const results = await runMarkedPromptVerification(runnerOptions(fx, promptText));
    assert.equal(results.length, 1);
    assert.equal(results[0].item, '[run: node -e "process.exit(0)"] explicitly marked');
    assert.throws(() => readFileSync(markerPath), /ENOENT/);

    const evaluated = evaluatePromptVerification({
      promptText,
      executedOutcomes: results,
      report: { verification: '- NOT-RUN | the mobile card is visually correct | device unavailable' },
    });
    assert.equal(evaluated.items[0].status, 'unreported');
    assert.equal(evaluated.items[0].provenance, undefined);
    assert.equal(evaluated.items[1].status, 'pass');
    assert.equal(evaluated.items[1].provenance, 'orbit');
    assert.equal(evaluated.items[2].status, 'not-run');
    assert.equal(evaluated.items[2].provenance, 'agent');
    assert.equal(evaluated.state, 'verification_unreported');
  } finally {
    fx.cleanup();
  }
});

test('#6187 an agent claim cannot satisfy an Orbit-owned runnable item', () => {
  const promptText = prompt(['[run: node -e "process.exit(0)"] Orbit owns this']);
  const evaluated = evaluatePromptVerification({
    promptText,
    report: { verification: '- PASS | [run: node -e "process.exit(0)"] Orbit owns this | agent says it passed' },
  });
  assert.equal(evaluated.state, 'verification_unreported');
  assert.equal(evaluated.items[0].status, 'unreported');
});

test('#6187 timeout is distinct from FAIL and PASS', async () => {
  const fx = fixture();
  try {
    const promptText = prompt(['[run: node -e "setTimeout(() => {}, 5000)"] bounded timeout']);
    const [result] = await runMarkedPromptVerification(runnerOptions(fx, promptText, {
      perCommandTimeoutMs: 75,
      totalTimeoutMs: 200,
    }));
    assert.equal(result.status, 'timeout');
    assert.equal(result.outcome, 'timeout');
    assert.equal(result.executed, true);
    assert.equal(result.exitCode, null);
    assert.match(result.evidence, /outcome: timeout/);
    assert.doesNotMatch(result.evidence, /outcome: pass/);

    const evaluated = evaluatePromptVerification({ promptText, executedOutcomes: [result] });
    assert.equal(evaluated.state, 'verification_failed');
    assert.equal(evaluated.firstFailed.status, 'timeout');
  } finally {
    fx.cleanup();
  }
});

test('#6187 captured output is capped and visibly marked truncated', async () => {
  const fx = fixture();
  try {
    const promptText = prompt(['[run: node -e "process.stdout.write(\'x\'.repeat(10000))"] output cap']);
    const [result] = await runMarkedPromptVerification(runnerOptions(fx, promptText, { outputMaxBytes: 64 }));
    assert.equal(result.status, 'pass');
    assert.equal(result.outputTruncated, true);
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 64, `captured ${Buffer.byteLength(result.output, 'utf8')} bytes`);
    assert.match(result.evidence, /captured output \[truncated\]/);
  } finally {
    fx.cleanup();
  }
});

test('#6187 total verification time is capped and later commands are not started', async () => {
  const fx = fixture();
  try {
    const markerPath = join(fx.worktreePath, 'total-cap-must-not-run.txt');
    const promptText = prompt([
      '[run: node -e "process.exit(0)"] first',
      `[run: node -e "require('node:fs').writeFileSync('${markerPath}', 'bad')"] second`,
    ]);
    const clock = [0, 0, 6000];
    const results = await runMarkedPromptVerification(runnerOptions(fx, promptText, {
      totalTimeoutMs: 5000,
      now: () => clock.shift() ?? 6000,
    }));
    assert.deepEqual(results.map(item => item.status), ['pass', 'timeout']);
    assert.equal(results[1].executed, false);
    assert.match(results[1].evidence, /total verification limit 5000ms exhausted before execution/);
    assert.throws(() => readFileSync(markerPath), /ENOENT/);
  } finally {
    fx.cleanup();
  }
});

test('#6222 verification uses its reserved lane while default settlement work is stuck', async () => {
  const fx = fixture();
  const governor = createIoGovernor({ getHealthSnapshot: () => ({ status: 'ok' }) });
  let releaseBlocker;
  const blocker = governor.run('fixture.blocker', () => new Promise(resolveBlocker => {
    releaseBlocker = resolveBlocker;
  }));
  try {
    await new Promise(resolveWait => setTimeout(resolveWait, 10));
    const [result] = await runMarkedPromptVerification(runnerOptions(
      fx,
      prompt(['[run: node -e "console.log(\'reserved-lane-ran\'); process.exit(0)"] reserved governor lane']),
      {
        ioGovernor: governor,
        queueTimeoutMs: 1000,
        totalTimeoutMs: 5000,
      },
    ));
    assert.equal(result.status, 'pass');
    assert.equal(result.exitCode, 0);
    assert.equal(result.executed, true);
    assert.match(result.output, /reserved-lane-ran/);
  } finally {
    releaseBlocker?.();
    await blocker;
    fx.cleanup();
  }
});

test('#6222 same-lane queue expiry is queue-starvation and never a spawn failure', async () => {
  const fx = fixture();
  const governor = createIoGovernor({ getHealthSnapshot: () => ({ status: 'ok' }) });
  let releaseBlocker;
  const blocker = governor.run('verification.blocker', () => new Promise(resolveBlocker => {
    releaseBlocker = resolveBlocker;
  }), { lane: PROMPT_VERIFICATION_IO_LANE });
  try {
    await new Promise(resolveWait => setTimeout(resolveWait, 10));
    let spawned = false;
    const [result] = await runMarkedPromptVerification(runnerOptions(
      fx,
      prompt(['[run: node -e "process.exit(0)"] bounded governor wait']),
      {
        ioGovernor: governor,
        queueTimeoutMs: 20,
        totalTimeoutMs: 100,
        spawnImpl: () => { spawned = true; throw new Error('must not spawn'); },
      },
    ));
    assert.equal(spawned, false);
    assert.equal(result.status, 'queue-starvation');
    assert.equal(result.outcome, 'queue-starvation');
    assert.equal(result.executed, false);
    assert.match(result.evidence, /command never started because io governor job/);
    assert.match(result.evidence, /exceeded queue wait 20ms/);
    assert.doesNotMatch(result.evidence, /outcome: spawn-failure/);
    const evaluated = evaluatePromptVerification({
      promptText: prompt(['[run: node -e "process.exit(0)"] bounded governor wait']),
      executedOutcomes: [result],
    });
    assert.equal(evaluated.state, 'verification_failed');
    assert.equal(evaluated.firstFailed.status, 'queue-starvation');
  } finally {
    releaseBlocker?.();
    await blocker;
    fx.cleanup();
  }
});

test('#6187 canonical checkout and elevated execution are refused without spawning', async () => {
  const fx = fixture();
  try {
    const promptText = prompt(['[run: node -e "process.exit(0)"] must be contained']);
    const [canonical] = await runMarkedPromptVerification(runnerOptions(fx, promptText, {
      worktreePath: fx.canonicalPath,
    }));
    assert.equal(canonical.status, 'spawn-failure');
    assert.match(canonical.evidence, /refused to execute against the canonical checkout/);

    const [elevated] = await runMarkedPromptVerification(runnerOptions(fx, promptText, {
      getUid: () => 0,
    }));
    assert.equal(elevated.status, 'spawn-failure');
    assert.match(elevated.evidence, /elevated privileges/);

    const [requested] = await runMarkedPromptVerification(runnerOptions(
      fx,
      prompt(['[run: sudo node -e "process.exit(0)"] no elevation']),
    ));
    assert.equal(requested.status, 'spawn-failure');
    assert.match(requested.evidence, /refused command that requests elevated privileges/);

    const [spawnFailure] = await runMarkedPromptVerification(runnerOptions(fx, promptText, {
      spawnImpl: () => { throw new Error('simulated spawn error'); },
    }));
    assert.equal(spawnFailure.status, 'spawn-failure');
    assert.equal(spawnFailure.executed, false);
    assert.match(spawnFailure.evidence, /simulated spawn error/);
  } finally {
    fx.cleanup();
  }
});

test('#6187 every user-facing surface labels execution provenance', () => {
  const sources = {
    pipeline: readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8'),
    completionLog: readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8'),
    mobile: readFileSync(new URL('../orbit-mobile/src/components/Pipeline.tsx', import.meta.url), 'utf8'),
  };
  for (const [name, source] of Object.entries(sources)) {
    assert.match(source, /data-verification-provenance/, `${name} exposes provenance`);
    assert.match(source, /Orbit executed/, `${name} names Orbit execution`);
    assert.match(source, /Agent reported/, `${name} names agent reports`);
    assert.match(source, /Needs operator/, `${name} assigns prose checks to the operator`);
    assert.match(source, /Verification:.*checked/, `${name} distinguishes checked items from operator work`);
    assert.match(source, /queue.starvation/i, `${name} labels queue starvation distinctly`);
  }
});

test('#6187 executed evidence survives finalizer handoff in a bounded sidecar', async () => {
  const fx = fixture();
  try {
    const resultPath = join(fx.root, '.orbit', 'runs', '6187.result.json');
    const outcomes = [{
      item: '[run: node -e "process.exit(0)"] pass',
      command: 'node -e "process.exit(0)"',
      status: 'pass',
      exitCode: 0,
      provenance: 'orbit',
      evidence: 'real evidence',
    }];
    await writePromptVerificationEvidence(resultPath, outcomes);
    assert.deepEqual(await readPromptVerificationEvidence(resultPath), outcomes);
  } finally {
    fx.cleanup();
  }
});
