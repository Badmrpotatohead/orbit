import test from 'node:test';
import assert from 'node:assert/strict';

import { parseGradedScore, runVerification } from './benchmark-verify.js';

test('parseGradedScore accepts the trailing SCORE line and preserves first-metric primacy', () => {
  const score = parseGradedScore('setup\nSCORE macroF1=0.71 archwayRecall=5e-1 barrelRecall=+1.0\n\n');
  assert.equal(score.raw, 'SCORE macroF1=0.71 archwayRecall=5e-1 barrelRecall=+1.0');
  assert.equal(score.primaryKey, 'macroF1');
  assert.equal(score.primaryValue, 0.71);
  assert.equal(Object.getPrototypeOf(score.metrics), null);
  assert.deepEqual({ ...score.metrics }, { macroF1: 0.71, archwayRecall: 0.5, barrelRecall: 1 });
});

test('parseGradedScore ignores SCORE lines that are not the final non-empty line', () => {
  assert.equal(parseGradedScore('SCORE macroF1=0.71\ncleanup complete\n'), undefined);
  assert.equal(parseGradedScore('SCORE stale=0.1\nSCORE later=0.2\nfinished'), undefined);
});

test('parseGradedScore considers only the true trailing SCORE line', () => {
  const score = parseGradedScore('SCORE ignored=0.1\nnoise\nSCORE final=0.9 second=0.4');
  assert.equal(score.primaryKey, 'final');
  assert.deepEqual({ ...score.metrics }, { final: 0.9, second: 0.4 });
});

test('parseGradedScore rejects every malformed line atomically without throwing', () => {
  const invalid = [
    'SCORE metric=NaN',
    'SCORE metric=Infinity',
    'SCORE metric=1 metric=2',
    'SCORE =1',
    'SCORE __proto__=1',
    'SCORE constructor=1',
    'SCORE prototype=1',
    'SCORE metric=not-a-number',
    'SCORE valid=1 malformed',
    'SCORE valid=1  second=2',
    'SCORE',
    'SCORE\tmetric=1',
    'SCORE 1metric=1',
    'SCORE metric=1e999',
  ];
  for (const stdout of invalid) {
    assert.doesNotThrow(() => parseGradedScore(stdout));
    assert.equal(parseGradedScore(stdout), undefined, stdout);
  }
});

test('parseGradedScore rejects metric-count and raw-line length over the caps', () => {
  const tooMany = `SCORE ${Array.from({ length: 21 }, (_, i) => `m${i}=1`).join(' ')}`;
  const tooLong = `SCORE metric=${'1'.repeat(2_000)}`;
  assert.equal(parseGradedScore(tooMany), undefined);
  assert.equal(parseGradedScore(tooLong), undefined);
});

test('parseGradedScore omits absent scores rather than returning null', () => {
  assert.equal(parseGradedScore('tests passed\n'), undefined);
  assert.equal(parseGradedScore(''), undefined);
});

test('runVerification parses full stdout before storage truncation and keeps failure authoritative', async () => {
  const command = `node -e "process.stdout.write('x'.repeat(70000) + '\\nSCORE macroF1=0.71\\n'); process.exit(7)"`;
  const result = await runVerification(process.cwd(), command, { runId: 42 });
  assert.equal(result.passed, false);
  assert.notEqual(result.exitCode, 0);
  assert.equal(result.stdout.length, 64 * 1024);
  assert.equal(result.stdout.includes('SCORE macroF1'), false, 'stored stdout remains capped');
  assert.equal(result.gradedScore.primaryKey, 'macroF1');
  assert.equal(result.gradedScore.primaryValue, 0.71);
});

test('runVerification leaves the legacy result shape unchanged when no score is reported', async () => {
  const result = await runVerification(process.cwd(), `node -e "process.stdout.write('ok\\n')"`, { runId: 43 });
  assert.equal(Object.hasOwn(result, 'gradedScore'), false);
  assert.deepEqual(Object.keys(result).sort(), [
    'durationMs', 'error', 'exitCode', 'passed', 'ran', 'shell', 'signal', 'stderr', 'stdout', 'timedOut',
  ]);
  // #8670 — the result names the shell that ran the command.
  assert.match(result.shell, /^(pwsh|cmd|powershell|bash)$/);
});

const printVerificationEnv = `node -e "console.log(JSON.stringify({ keys: Object.keys(process.env), flag: process.env.BENCH_VERIFY_FLAG }))"`;

test('runVerification inherits an allowlisted environment and accepts explicit settings', async (t) => {
  const parentEnv = {
    OPENAI_API_KEY: 'fake-openai',
    ANTHROPIC_API_KEY: 'fake-anthropic',
    DATABASE_URL: 'fake-database',
    NODE_ENV: 'production',
    ELECTRON_RUN_AS_NODE: '1',
    BENCH_VERIFY_PARENT_ONLY: 'not-allowlisted',
  };
  for (const [key, value] of Object.entries(parentEnv)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }

  const result = await runVerification(process.cwd(), printVerificationEnv, {
    env: { BENCH_VERIFY_FLAG: 'declared' },
  });
  assert.equal(result.passed, true, result.stderr || result.error);
  const { keys, flag } = JSON.parse(result.stdout);
  const names = new Set(keys.map(key => key.toUpperCase()));
  assert.ok(names.has('PATH'));
  assert.deepEqual(Object.keys(parentEnv).filter(key => names.has(key)), []);
  assert.equal(flag, 'declared');
});

test('runVerification filters denied names even in explicit replay environment overrides', async () => {
  const denied = {
    openai_api_key: 'fake-key',
    BENCH_TOKEN: 'fake-token',
    BENCH_SECRET: 'fake-secret',
    DATABASE_URL: 'fake-database',
    BENCH_DATABASE_URL: 'fake-other-database',
    NODE_ENV: 'production',
    ELECTRON_RUN_AS_NODE: '1',
  };
  const result = await runVerification(process.cwd(), printVerificationEnv, {
    env: { ...denied, BENCH_VERIFY_FLAG: 'declared' },
  });
  assert.equal(result.passed, true, result.stderr || result.error);
  const { keys, flag } = JSON.parse(result.stdout);
  const names = new Set(keys.map(key => key.toUpperCase()));
  assert.deepEqual(Object.keys(denied).filter(key => names.has(key.toUpperCase())), []);
  assert.equal(flag, 'declared');
});

test('runVerification logs only a bounded reason and run id for malformed SCORE output', async () => {
  const calls = [];
  const originalWarn = console.warn;
  console.warn = (...args) => calls.push(args.join(' '));
  try {
    const result = await runVerification(
      process.cwd(),
      `node -e "process.stdout.write('private output\\nSCORE macroF1=1 macroF1=2\\n')"`,
      { runId: 'run/44' },
    );
    assert.equal(Object.hasOwn(result, 'gradedScore'), false);
  } finally {
    console.warn = originalWarn;
  }
  assert.deepEqual(calls, ['graded-score parse skipped: duplicate key macroF1; run run_44']);
  assert.equal(calls[0].includes('private output'), false);
  assert.equal(calls[0].includes('SCORE'), false);
});
