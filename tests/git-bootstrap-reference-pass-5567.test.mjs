import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { ensureGitBootstrapAttestationSchema } from '../src/git-bootstrap.js';
import { ensureGitImportEntrySchema, upsertGitImportEntry } from '../src/git-import-entry-store.js';
import {
  adaptGitImportEntryForReferenceClassifier,
  assertVerifiedGitBootstrapRun,
  createGitBootstrapCostConsent,
  createGitBootstrapRegistryDraft,
  ensureGitBootstrapReferencePassSchema,
  estimateGitBootstrapReferencePass,
  getGitBootstrapClassifierLedger,
  reviewGitBootstrapRegistryDraft,
  runGitBootstrapReferencePass,
} from '../src/git-bootstrap-reference-pass.js';
import {
  stripForeignGitImportReferenceBlocks,
  wrapGitImportReferenceBlock,
} from '../src/reference-delta.js';
import { renderReferenceDeltaTemplate } from '../src/reference-staleness.js';

const tempRoot = join(tmpdir(), `orbit-git-bootstrap-reference-5567-${randomUUID()}`);
mkdirSync(tempRoot, { recursive: true });
after(() => rmSync(tempRoot, { recursive: true, force: true }));

const FIXED_NOW = () => new Date('2026-01-01T00:00:00.000Z');
const EXPIRY = '2026-01-02T00:00:00.000Z';
const HEAD = 'f'.repeat(40);

function hash(number) {
  return number.toString(16).padStart(40, '0');
}

function createDb() {
  const db = new Database(':memory:');
  ensureGitBootstrapAttestationSchema(db);
  ensureGitImportEntrySchema(db);
  ensureGitBootstrapReferencePassSchema(db);
  return db;
}

function config(overrides = {}) {
  return {
    settings: {
      gitBootstrapClassifierLargeDiffThresholds: {
        fileCount: 20,
        inputBytes: 10000,
        tokenEstimate: 2500,
        ...(overrides.largeDiff || {}),
      },
      gitBootstrapClassifierCost: {
        unit: 'credits',
        perThousandInputTokens: 2,
        maximumMultiplier: 1.5,
      },
      gitBootstrapClassifierBatchSize: overrides.batchSize || 10,
      gitBootstrapClassifierThrottleMs: 1,
    },
  };
}

function installRun(db, { project = 'sample', runId = randomUUID(), count = 3, status = 'passed', filesByIndex = {} } = {}) {
  const hashes = Array.from({ length: count }, (_, index) => hash(index + 1));
  const evidence = {
    outcome: 'ok',
    HEAD,
    path_prefix: '.',
    commit_count: count,
    counts: { native: count - 1, foreign: 1, excludedAuto: 0, unparseable: 0 },
    candidate_hashes: hashes,
    unparseable_hashes: [],
  };
  db.prepare(`
    INSERT INTO git_bootstrap_runs (
      bootstrap_run_id, project, parser_version, source_head,
      verification_status, dry_run_evidence_json, persisted_entry_count,
      unparseable_count, entry_hashes_json, created_at
    ) VALUES (?, ?, 'parser-v1', ?, ?, ?, ?, 0, ?, '2026-01-01T00:00:00.000Z')
  `).run(runId, project, HEAD, status, JSON.stringify(evidence), count, JSON.stringify(hashes));
  hashes.forEach((sourceHash, index) => {
    const foreign = index === count - 1;
    upsertGitImportEntry(db, {
      project,
      bootstrapRunId: runId,
      parseKind: foreign ? 'foreign-format' : 'native-format',
      sourceCommitHash: sourceHash,
      topologicalPosition: index,
      importedPromptNumber: foreign ? null : index + 100,
      description: foreign ? 'Legacy feature' : `Feature ${index + 1}`,
      subject: foreign ? 'feat: legacy feature' : `[Sample] Prompt #${index + 100} — Feature ${index + 1}`,
      committedAt: `2020-01-01T00:0${index}:00+00:00`,
      committedTz: '+00:00',
      files: filesByIndex[index] || [`src/file-${index}.js`],
      sourceCommitState: 'present',
    });
  });
  return { project, runId, hashes };
}

function projectDir(name) {
  const path = join(tempRoot, name);
  mkdirSync(join(path, 'context', 'core'), { recursive: true });
  return path;
}

function entryBlock(input, title = input.title) {
  const number = input.prompt_number || 9999;
  return [
    `### ${title}`,
    '- **UI location:** Project settings',
    '- **MCP tool:** none',
    `- **Status:** Shipped (#${number})`,
    '- **Summary:** Adds a distinct user-facing capability recovered from verified git history.',
    '- **Deep dive:** spec needed',
  ].join('\n');
}

function grant(db, args) {
  const estimate = estimateGitBootstrapReferencePass(args);
  return createGitBootstrapCostConsent({
    ...args,
    userIdentity: 'chris',
    expiresAt: EXPIRY,
    maximumSpend: estimate.cost.maximum_charge,
    consentGranted: true,
    now: FIXED_NOW,
  });
}

test('bootstrap pass remains an adapter and does not fork the existing classifier prompt or heuristics', () => {
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const adapterSource = readFileSync(new URL('../src/git-bootstrap-reference-pass.js', import.meta.url), 'utf8');
  // #7156 renamed the canonical classifier prompt when the reference path
  // moved to evidence-backed curation. The invariant is unchanged: server.js
  // owns exactly one such prompt and the adapter forks neither it nor the
  // heuristics.
  assert.match(serverSource, /const REFERENCE_CURATION_SYSTEM_PROMPT = \[/);
  assert.match(serverSource, /You curate a software project/);
  assert.match(serverSource, /classifyReferenceDeltaCandidate\(row\)/);
  assert.doesNotMatch(adapterSource, /You update a project's reference delta with only significant/);
  assert.doesNotMatch(adapterSource, /You curate a software project/);
  assert.doesNotMatch(adapterSource, /classifyReferenceDeltaCandidate/);
  assert.match(adapterSource, /Existing reference-delta classifier callback is required/);
});

test('verified A2 attestation is exact and the adapter preserves classifier shape without Apollo eligibility', () => {
  const db = createDb();
  try {
    const installed = installRun(db, { count: 2 });
    const verified = assertVerifiedGitBootstrapRun({
      db, project: installed.project, bootstrapRunId: installed.runId, currentHead: HEAD,
    });
    assert.equal(verified.entries.length, 2);
    const native = adaptGitImportEntryForReferenceClassifier(verified.entries[0]);
    const foreign = adaptGitImportEntryForReferenceClassifier(verified.entries[1]);
    assert.equal(native.status, 'completed');
    assert.equal(native.prompt_number, 100);
    assert.equal(foreign.prompt_number, null, 'foreign commits never receive invented prompt numbers');
    assert.equal(JSON.parse(foreign.metadata).apollo_context_eligible, false);
    assert.equal(verified.entries.every((entry) => entry.apollo_context_eligible === 0), true);

    db.prepare('UPDATE git_bootstrap_runs SET persisted_entry_count = 1 WHERE bootstrap_run_id = ?').run(installed.runId);
    assert.throws(() => assertVerifiedGitBootstrapRun({
      db, project: installed.project, bootstrapRunId: installed.runId, currentHead: HEAD,
    }), /partial/);
  } finally {
    db.close();
  }
});

test('rerun reuses commit-identity ledger results with zero classifier work, rebill, or duplicate delta append', async () => {
  const db = createDb();
  const installed = installRun(db, { count: 2 });
  const path = projectDir('idempotent');
  const args = {
    db, config: config(), project: installed.project, projectPath: path, projectName: 'Sample',
    bootstrapRunId: installed.runId, currentHead: HEAD, classifierVersion: 'reference-v1', model: 'gemini-existing',
  };
  let billed = 0;
  const classifier = async (inputs) => inputs.map((input, index) => {
    billed += 1;
    return index === 0
      ? { outcome: 'survivor', block: entryBlock(input), billing_transaction_id: `tx-${input.source_commit_hash}` }
      : { outcome: 'rejected', reason: 'unchanged_heuristic', billing_transaction_id: `tx-${input.source_commit_hash}` };
  });
  try {
    const consent = grant(db, args);
    const first = await runGitBootstrapReferencePass({
      ...args, consentId: consent.consent_id, userIdentity: 'chris', classifier,
      liveReconciliationThreshold: 1, now: FIXED_NOW,
    });
    assert.equal(billed, 2);
    assert.equal(first.contiguous_cursor_commit_hash, installed.hashes[1]);
    assert.equal(first.reconciliation.offered, true);
    const deltaPath = join(path, 'context', 'core', 'sample-reference-delta.md');
    const firstDelta = readFileSync(deltaPath, 'utf8');
    assert.equal(firstDelta.match(/orbit-git-import:v1/g)?.length, 1);

    const second = await runGitBootstrapReferencePass({
      ...args, consentId: null, userIdentity: 'chris',
      classifier: async () => { throw new Error('classifier must not run'); },
      liveReconciliationThreshold: 1, now: FIXED_NOW,
    });
    assert.equal(billed, 2);
    assert.deepEqual(second.invoked_commit_hashes, []);
    assert.deepEqual(second.reused_commit_hashes, installed.hashes);
    assert.equal(readFileSync(deltaPath, 'utf8'), firstDelta);
    assert.equal(getGitBootstrapClassifierLedger(db, installed.project).length, 2);

    await assert.rejects(() => runGitBootstrapReferencePass({
      ...args, classifierVersion: 'reference-v2', consentId: null, userIdentity: 'chris', classifier,
      liveReconciliationThreshold: 1, now: FIXED_NOW,
    }), /consent/i, 'classifier version changes require fresh consent');
  } finally {
    db.close();
  }
});

test('mid-history failure holds contiguous cursor while later terminal commits are reused on retry without rebilling', async () => {
  const db = createDb();
  const installed = installRun(db, { count: 3 });
  const path = projectDir('failure-retry');
  const args = {
    db, config: config(), project: installed.project, projectPath: path, projectName: 'Sample',
    bootstrapRunId: installed.runId, currentHead: HEAD, classifierVersion: 'reference-v1', model: 'gemini-existing',
  };
  let billed = 0;
  try {
    const consent = grant(db, args);
    const first = await runGitBootstrapReferencePass({
      ...args, consentId: consent.consent_id, userIdentity: 'chris', liveReconciliationThreshold: 99, now: FIXED_NOW,
      classifier: async (inputs, context) => inputs.map((input, index) => {
        if (!context.previousBillingTransactionIds[index]) billed += 1;
        if (input.source_commit_hash === installed.hashes[1]) {
          return { outcome: 'failed', error: 'forced failure', billing_transaction_id: 'tx-middle' };
        }
        return {
          outcome: input.source_commit_hash === installed.hashes[0] ? 'survivor' : 'rejected',
          block: input.source_commit_hash === installed.hashes[0] ? entryBlock(input) : undefined,
          billing_transaction_id: `tx-${input.source_commit_hash}`,
        };
      }),
    });
    assert.equal(first.contiguous_cursor_commit_hash, installed.hashes[0]);
    assert.equal(billed, 3);

    const retryConsent = grant(db, args);
    const retriedInputs = [];
    const second = await runGitBootstrapReferencePass({
      ...args, consentId: retryConsent.consent_id, userIdentity: 'chris', liveReconciliationThreshold: 99, now: FIXED_NOW,
      classifier: async (inputs, context) => inputs.map((input, index) => {
        retriedInputs.push(input.source_commit_hash);
        if (!context.previousBillingTransactionIds[index]) billed += 1;
        return { outcome: 'survivor', block: entryBlock(input), billing_transaction_id: 'tx-middle' };
      }),
    });
    assert.deepEqual(retriedInputs, [installed.hashes[1]]);
    assert.equal(billed, 3, 'retry uses the original billing transaction');
    assert.equal(second.contiguous_cursor_commit_hash, installed.hashes[2]);
    assert.deepEqual(second.reused_commit_hashes.sort(), [installed.hashes[0], installed.hashes[2]].sort());
  } finally {
    db.close();
  }
});

test('large diffs are flagged before estimation and classifier input, and unreadable live threshold fails closed', async () => {
  const db = createDb();
  const installed = installRun(db, { count: 1, filesByIndex: { 0: ['a.js', 'b.js'] } });
  const path = projectDir('large-diff');
  const args = {
    db, config: config({ largeDiff: { fileCount: 1 } }), project: installed.project,
    projectPath: path, projectName: 'Sample', bootstrapRunId: installed.runId,
    currentHead: HEAD, classifierVersion: 'reference-v1', model: 'gemini-existing',
  };
  try {
    const estimate = estimateGitBootstrapReferencePass(args);
    assert.deepEqual(estimate.candidate_commit_hashes, []);
    assert.equal(estimate.large_diff_commits[0].metrics.metric, 'file_count_or_adapter_input_bytes_or_token_estimate');
    assert.equal(estimate.cost.estimated, 0);
    await assert.rejects(() => runGitBootstrapReferencePass({
      ...args, consentId: null, userIdentity: 'chris', classifier: async () => [], now: FIXED_NOW,
      liveReconciliationThreshold: undefined,
    }), /fails closed/);
    let invoked = false;
    const result = await runGitBootstrapReferencePass({
      ...args, consentId: null, userIdentity: 'chris', now: FIXED_NOW, liveReconciliationThreshold: 15,
      classifier: async () => { invoked = true; return []; },
    });
    assert.equal(invoked, false);
    assert.deepEqual(result.deferred_large_diff_hashes, installed.hashes);
    assert.equal(result.contiguous_cursor_commit_hash, null);
  } finally {
    db.close();
  }
});

test('registry reconciliation is durable draft-first, excludes foreign context, rejects staleness, and requires approval', async () => {
  const db = createDb();
  const installed = installRun(db, { count: 2 });
  const path = projectDir('draft-review');
  const deltaPath = join(path, 'context', 'core', 'sample-reference-delta.md');
  const registryPath = join(path, 'context', 'core', 'sample-reference-v1.md');
  const native = wrapGitImportReferenceBlock(entryBlock({ prompt_number: 100 }, 'Native capability'), {
    sourceCommitHash: installed.hashes[0], parseKind: 'native-format',
  });
  const foreign = wrapGitImportReferenceBlock(entryBlock({ prompt_number: null }, 'Foreign capability'), {
    sourceCommitHash: installed.hashes[1], parseKind: 'foreign-format',
  });
  const delta = `${renderReferenceDeltaTemplate('Sample', 'sample')}\n${native}\n\n${foreign}\n`;
  writeFileSync(deltaPath, delta, 'utf8');
  writeFileSync(registryPath, '# Sample registry\n\nExisting capability\n', 'utf8');
  try {
    let reconcilerInput = '';
    const draft = await createGitBootstrapRegistryDraft({
      db, project: 'sample', projectPath: path, projectName: 'Sample', bootstrapRunId: installed.runId,
      userIdentity: 'chris', liveReconciliationThreshold: 1, now: FIXED_NOW,
      reconcile: async ({ currentRegistry, delta: safeDelta }) => {
        reconcilerInput = safeDelta;
        return `${currentRegistry.trim()}\n\nNative capability reconciled`;
      },
    });
    assert.doesNotMatch(reconcilerInput, /Foreign capability/);
    assert.match(reconcilerInput, /Native capability/);
    assert.notEqual(draft.draft_path, registryPath);
    assert.doesNotMatch(readFileSync(registryPath, 'utf8'), /reconciled/);
    assert.ok(draft.diff.includes('+ Native capability reconciled'));

    writeFileSync(deltaPath, `${delta}\nchanged underneath\n`, 'utf8');
    assert.throws(() => reviewGitBootstrapRegistryDraft({
      db, draftId: draft.draft_id, decision: 'approve', userIdentity: 'chris', now: FIXED_NOW,
    }), /delta changed/);
    writeFileSync(deltaPath, delta, 'utf8');

    const approved = reviewGitBootstrapRegistryDraft({
      db, draftId: draft.draft_id, decision: 'approve', userIdentity: 'chris', now: FIXED_NOW,
    });
    assert.equal(approved.status, 'approved');
    assert.match(readFileSync(registryPath, 'utf8'), /Native capability reconciled/);
    assert.doesNotMatch(readFileSync(registryPath, 'utf8'), /Foreign capability/);
    assert.doesNotMatch(stripForeignGitImportReferenceBlocks(delta), /Foreign capability/);
  } finally {
    db.close();
  }
});
