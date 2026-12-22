import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  classifyLanguage,
  classifyPromptCategory,
  classifyPromptLength,
} from '../src/benchmark-corpus-classifier.js';
import { createCorpusConsentService } from '../src/benchmark-corpus-consent.js';
import { extractCorpusContribution } from '../src/benchmark-corpus-extractor.js';
import { createCorpusContributionOutbox } from '../src/benchmark-corpus-outbox.js';
import { validateCorpusContribution } from '../src/benchmark-corpus-schema.js';

const FIXED_ID = '123e4567-e89b-42d3-a456-426614174000';
const FIXED_NOW = '2026-08-27T12:00:00.000Z';

function sourceRecord(overrides = {}) {
  return {
    provider: 'openai',
    model: 'gpt-5.6-sol',
    mode: 'api',
    responseFormat: 'diff',
    effortRequested: 'high',
    effortRequestApplied: true,
    timingMs: { total: 1000, egress: 600, apply: 100, verify: 200, static: 100 },
    egress: {
      usage: { input: 120, output: 45, cached: 20 },
      costUSD: 0.12,
      textPreview: 'PRIVATE_CODE_SENTINEL',
    },
    staticHealth: {
      files_modified: 2,
      lines_added: 8,
      lines_removed: 3,
      lines_changed: 11,
      in_scope_files: 1,
      out_of_scope_files: 1,
      lint_ran: true,
      lint_passed: false,
      lint_violations: 2,
    },
    apply: {
      filesChanged: ['src/private-name.ts', 'tests/private-name.test.ts'],
      diff: 'PRIVATE_DIFF_SENTINEL',
    },
    verification: { ran: true, passed: false, timedOut: false, command: 'PRIVATE_VERIFY_SENTINEL' },
    verificationCommand: 'PRIVATE_VERIFY_SENTINEL',
    failureMode: 'verification_failed',
    memtrace: { blastRadius: 4, dups: 1, structuralBasis: 'baseline-graph', rawNodes: ['never-copy'] },
    review: { verdict: 'partial', commentary: 'PRIVATE_REVIEW_SENTINEL' },
    project: 'PRIVATE_PROJECT_SENTINEL',
    accountId: 'PRIVATE_ACCOUNT_SENTINEL',
    ...overrides,
  };
}

function extractionContext(overrides = {}) {
  return {
    consentKey: 'job-1',
    prompt: 'Fix PRIVATE_PROMPT_SENTINEL in the parser',
    fileNames: ['src/private-name.ts', 'tests/private-name.test.ts'],
    verificationProvided: true,
    mode: 'api',
    contextMode: 'clean',
    modelConfigs: [{
      provider: 'openai',
      model: 'gpt-5.6-sol',
      effort: 'high',
      contextMode: 'clean',
      baseUrl: 'https://private.invalid',
      authMode: 'api-key',
      opaque: { request: 'PRIVATE_REQUEST_SENTINEL' },
    }],
    ...overrides,
  };
}

function extract(record = sourceRecord(), context = extractionContext()) {
  return extractCorpusContribution(record, context, {
    idFactory: () => FIXED_ID,
    now: () => FIXED_NOW,
  });
}

function memoryOutbox() {
  let state = { version: 1, contributionDefault: false, entries: [] };
  const outbox = createCorpusContributionOutbox({
    load: () => structuredClone(state),
    save: (next) => { state = structuredClone(next); },
  });
  return {
    outbox,
    adapter: {
      getContributionDefault: () => outbox.getContributionDefault(),
      listPending: () => outbox.listPendingCorpusContributions(),
      writeMany: (entries) => outbox.writeCorpusContributions(entries),
      setContributionDefault: (enabled) => outbox.setContributionDefault(enabled),
      revoke: () => outbox.revoke(),
    },
  };
}

test('corpus schema accepts the exact allowlist and rejects unknown, mistyped, and out-of-enum values', () => {
  const valid = extract();
  assert.equal(validateCorpusContribution(valid), valid);

  const unknownTop = structuredClone(valid);
  unknownTop.project = 'orbit';
  assert.throws(() => validateCorpusContribution(unknownTop), /unknown key/);

  const unknownNested = structuredClone(valid);
  unknownNested.modelConfigs[0].baseUrl = 'https://private.invalid';
  assert.throws(() => validateCorpusContribution(unknownNested), /unknown key/);

  const wrongType = structuredClone(valid);
  wrongType.tokens.input = '120';
  assert.throws(() => validateCorpusContribution(wrongType), /finite number/);

  const wrongEnum = structuredClone(valid);
  wrongEnum.promptCategory = 'security';
  assert.throws(() => validateCorpusContribution(wrongEnum), /out-of-enum/);
});

test('extractor emits only allowlisted data and never copies raw prompt, code, path, command, identity, or commentary text', () => {
  const output = extract();
  validateCorpusContribution(output);
  const serialized = JSON.stringify(output);
  for (const marker of [
    'PRIVATE_PROMPT_SENTINEL',
    'PRIVATE_CODE_SENTINEL',
    'PRIVATE_DIFF_SENTINEL',
    'private-name',
    'PRIVATE_VERIFY_SENTINEL',
    'PRIVATE_REVIEW_SENTINEL',
    'PRIVATE_PROJECT_SENTINEL',
    'PRIVATE_ACCOUNT_SENTINEL',
    'PRIVATE_REQUEST_SENTINEL',
    'never-copy',
  ]) {
    assert.equal(serialized.includes(marker), false, marker + ' leaked');
  }
  assert.equal(output.verificationProvided, true);
  assert.deepEqual(output.tokens, { input: 120, output: 45, cached: 20 });
  assert.deepEqual(output.memtraceMetrics, {
    blastRadius: 4,
    duplicateFunctions: 1,
    structuralBasis: 'baseline-graph',
  });
});

test('extractor fuzzed sensitive substrings never appear in output', () => {
  for (let i = 0; i < 100; i += 1) {
    const marker = 'SENSITIVE_' + i + '_zYx';
    const record = sourceRecord({
      project: marker,
      error: marker,
      egress: { ...sourceRecord().egress, textPreview: marker },
      apply: { filesChanged: [marker + '.ts'], diff: marker },
      review: { verdict: 'pass', commentary: marker },
      verificationCommand: marker,
    });
    const output = extract(record, extractionContext({
      prompt: 'Build ' + marker,
      fileNames: [marker + '.ts'],
    }));
    assert.equal(JSON.stringify(output).includes(marker), false);
  }
});

test('model config sanitization retains only provider, model, effort, and contextMode', () => {
  const output = extract();
  assert.deepEqual(Object.keys(output.modelConfigs[0]).sort(), [
    'contextMode', 'effort', 'model', 'provider',
  ]);
  assert.deepEqual(output.modelConfigs[0], {
    provider: 'openai',
    model: 'gpt-5.6-sol',
    effort: 'high',
    contextMode: 'clean',
  });
});

test('classification is pure local work with zero network or API calls', () => {
  const previousFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => {
    calls += 1;
    throw new Error('network must not be called');
  };
  try {
    assert.equal(classifyPromptCategory('Refactor the parser'), 'refactor');
    assert.equal(classifyPromptLength('Fix the parser bug'), '0-127');
    assert.equal(classifyLanguage(['src/a.ts', 'src/b.ts']), 'typescript');
    assert.equal(classifyLanguage(['src/a.ts', 'tools/b.py']), 'mixed');
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('outbox revalidates writes and exposes a read-only pending query', () => {
  const { outbox } = memoryOutbox();
  const valid = extract();
  outbox.writeCorpusContribution(valid);
  assert.deepEqual(outbox.listPendingCorpusContributions(), [valid]);
  const invalid = structuredClone(valid);
  invalid.promptText = 'must fail';
  assert.throws(() => outbox.writeCorpusContribution(invalid), /unknown key/);
  assert.equal(outbox.listPendingCorpusContributions().length, 1);
});

test('consent precedence covers explicit contribute, explicit decline, and both dismissal defaults', () => {
  const makeService = () => {
    const { outbox, adapter } = memoryOutbox();
    return { outbox, service: createCorpusConsentService({ outbox: adapter }) };
  };

  {
    const { outbox, service } = makeService();
    service.stageCompletedRun(sourceRecord(), extractionContext(), { idFactory: () => FIXED_ID, now: () => FIXED_NOW });
    assert.deepEqual(service.getState('job-1').comparisonContexts, [{
      id: FIXED_ID,
      models: ['gpt-5.6-sol'],
      mode: 'api',
      language: 'typescript',
      category: 'bug-fix',
    }]);
    assert.equal(service.resolveConsent('job-1', 'contribute').contributed, true);
    assert.equal(outbox.listPendingCorpusContributions().length, 1);
  }
  {
    const { outbox, service } = makeService();
    outbox.setContributionDefault(true);
    service.stageCompletedRun(sourceRecord(), extractionContext(), { idFactory: () => FIXED_ID, now: () => FIXED_NOW });
    assert.equal(service.resolveConsent('job-1', 'decline').contributed, false);
    assert.equal(outbox.listPendingCorpusContributions().length, 1, 'the default resolved consent when the run completed');
  }
  {
    const { outbox, service } = makeService();
    service.stageCompletedRun(sourceRecord(), extractionContext(), { idFactory: () => FIXED_ID, now: () => FIXED_NOW });
    assert.equal(service.resolveConsent('job-1', 'dismiss').contributed, false);
    assert.equal(outbox.listPendingCorpusContributions().length, 0);
  }
  {
    const { outbox, service } = makeService();
    outbox.setContributionDefault(true);
    service.stageCompletedRun(sourceRecord(), extractionContext(), { idFactory: () => FIXED_ID, now: () => FIXED_NOW });
    assert.equal(service.getState('job-1').awaitingChoice, false);
    assert.equal(outbox.listPendingCorpusContributions().length, 1);
  }
});

test('revoke clears saved entries, future default, and pending per-run choices', () => {
  const { outbox, adapter } = memoryOutbox();
  const service = createCorpusConsentService({ outbox: adapter });
  service.stageCompletedRun(sourceRecord(), extractionContext(), { idFactory: () => FIXED_ID, now: () => FIXED_NOW });
  service.resolveConsent('job-1', 'contribute');
  service.stageCompletedRun(sourceRecord(), { ...extractionContext(), consentKey: 'job-2' }, {
    idFactory: () => '223e4567-e89b-42d3-a456-426614174001',
    now: () => FIXED_NOW,
  });
  assert.equal(outbox.listPendingCorpusContributions().length, 1);
  service.revoke();
  assert.equal(outbox.listPendingCorpusContributions().length, 0);
  assert.equal(outbox.getContributionDefault(), false);
  assert.equal(service.getState('job-2').awaitingChoice, false);
});

test('Phase 1 has no callable submission path and executor has one corpus hook point', async () => {
  const files = await Promise.all([
    readFile(new URL('../src/benchmark-corpus-outbox.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/benchmark-corpus-consent.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/benchmark-executor.js', import.meta.url), 'utf8'),
  ]);
  const corpusSource = files.slice(0, 2).join('\n');
  assert.equal(/submitOutboxEntry|submitCorpus|sendCorpus|transmitCorpus/.test(corpusSource), false);
  assert.equal((files[2].match(/corpusHook\(record/g) || []).length, 1);
  assert.match(files[2], /deps\.dryRun !== true && norm\.type !== 'media'/, 'dry-run benchmark jobs must not enter the corpus');
});
