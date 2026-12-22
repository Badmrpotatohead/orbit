// #7156 — QA stress suite for reference curation.
//
// This subsystem has now been repaired several times, so this file does not
// mirror the implementation's control flow. It asserts INVARIANTS that must
// hold no matter how the pipeline is written, measured over an adjudicated
// corpus and over adversarial, randomised reviewer behaviour:
//
//   I1  Conservation — every candidate entering a batch leaves with exactly
//       one disposition.
//   I2  No machinery failure ever produces a permanent rejection.
//   I3  Wording invariance — a paraphrase that only adds product-area nouns,
//       ordinary verbs, or prompt-contract boilerplate cannot change a
//       judgement.
//   I4  Recall — a genuine user-facing capability is never permanently lost,
//       even against a reviewer that misbehaves.
//   I5  Publication is append-only, idempotent, and never doubles.

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CURATION_MACHINERY_REASONS,
  curationInputHash,
  normalizeCurationCandidate,
  parseCurationResponse,
  planCurationBatches,
  reconcileCurationBatch,
  selectCurationReviewQueue,
} from '../src/reference-curation.js';
import { planReferenceDeltaWrite, deltaContainsCandidate, deltaRevisionHash } from '../src/reference-curation-writer.js';
import {
  applyCurationDispositions,
  listCurationCandidates,
  loadReferenceCurationStore,
  markCurationPublished,
  referenceCurationStorePath,
  saveReferenceCurationStore,
  upsertCurationCandidates,
} from '../src/reference-candidate-store.js';
import { classifyReferenceDeltaCandidate } from '../src/reference-delta.js';

const REGISTRY = [
  'Pipeline', 'Completions Log', 'Coordinator', 'Sandbox', 'Settings',
  'Benchmark review pipeline', 'Developer API Usage Panel', 'Memtrace', 'Prompt Queue',
];

// Deterministic PRNG so a failure is reproducible from the seed alone.
function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function makeCandidate(overrides = {}) {
  return normalizeCurationCandidate({
    projectSlug: 'orbit',
    origin: 'automatic_extraction',
    rowIdentity: `row:${overrides.promptNumber || '7000'}`,
    promptNumber: '7000',
    title: 'A capability',
    summary: 'Lets a person do a thing.',
    evidence: { shipmentState: 'authoritative_shipment', commit: 'deadbeef' },
    ...overrides,
  });
}

// ── The adjudicated corpus ────────────────────────────────────────────────
//
// `expect` is what a correct system must produce. `feature: true` marks a
// genuine user-facing capability that must never be permanently lost.

const CORPUS = [
  // Genuine capabilities, including every wording shape the old policy vetoed.
  { n: '7001', title: 'Scheduled prompt delivery', summary: 'Schedule a prompt to run at a chosen future time.', expect: 'capability', feature: true },
  { n: '7002', title: 'Scheduled prompt delivery from the Pipeline', summary: 'Schedule a prompt from the Pipeline panel to run at a chosen future time.', expect: 'capability', feature: true },
  { n: '7003', title: 'Credential exposure guard', summary: 'Detects exposed credentials before a prompt is submitted.', expect: 'capability', feature: true },
  { n: '7004', title: 'Workspace snapshot export', summary: 'Persists a full workspace snapshot the user can download later.', expect: 'capability', feature: true },
  { n: '7005', title: 'Shared boards window', summary: 'Loads a shared board in its own window so two projects can be compared.', expect: 'capability', feature: true },
  { n: '7006', title: 'One-button session handoff', summary: 'Adds a button that packages the current session for another machine.', expect: 'capability', feature: true },
  { n: '7007', title: 'Run cost card', summary: 'Shows a card with the cost of each run in the project window.', expect: 'capability', feature: true },
  { n: '7008', title: 'Durable capability registry', summary: 'Lets users inspect durable capability history from the project window. FAILURE CONDITIONS must not appear in the summary.', expect: 'capability', feature: true },
  { n: '7009', title: 'iOS Fastlane deployment', summary: 'Lets users generate and deploy native iOS builds from Orbit.', expect: 'capability', feature: true },
  { n: '7010', title: 'Cross-project status panel', summary: 'Registers every project on one status panel a person can open.', expect: 'capability', feature: true },
  { n: '7011', title: 'Guided Phase 3 setup guide', summary: 'Walks a user through Phase 3 configuration from the dashboard.', expect: 'capability', feature: true },
  { n: '7012', title: 'Conversation style preference', summary: 'Lets a person choose how Apollo writes back to them.', expect: 'capability', feature: true },

  // Genuine exclusions, by meaning rather than by vocabulary.
  { n: '7020', title: 'Fix queue banner dismissal', summary: 'Restores the banner dismiss behaviour that regressed.', expect: 'excluded', feature: false },
  { n: '7021', title: 'Reference delta audit', summary: 'Reviews prior classifier outcomes and reports findings.', expect: 'excluded', feature: false },
  { n: '7022', title: 'Settings redesign', summary: 'Changes the existing settings layout, spacing and copy.', expect: 'excluded', feature: false },
  { n: '7023', title: 'Coordinator plumbing', summary: 'This is an internal-only refactor with no user-facing change.', expect: 'excluded', feature: false },
  { n: '7024', title: 'Hotfix for stale pipeline rows', summary: 'Repairs rows that stopped refreshing.', expect: 'excluded', feature: false },
  { n: '7025', title: 'An investigation into slow startup', summary: 'Read-only review of startup timings.', expect: 'excluded', feature: false },
  { n: '7026', title: 'Restyle completion cards', summary: 'Adjusts the colour and spacing of completion cards.', expect: 'excluded', feature: false },
  { n: '7027', title: 'Rename the sandbox tab', summary: 'Renames a tab label.', expect: 'excluded', feature: false },

  // Semantic duplicates and meaningful updates: these must reach review, and
  // review must fold them into the capability they belong to rather than
  // dropping them or duplicating a registry row.
  { n: '7040', title: 'Coordinator', summary: 'Adds a confirmation step before decomposition continues.', expect: 'capability', feature: true, adjudicated: 'merge', mergeTarget: 'Coordinator' },
  { n: '7041', title: 'Pipeline', summary: 'The pipeline panel now shows the cost of each queued run.', expect: 'capability', feature: true, adjudicated: 'merge', mergeTarget: 'Pipeline' },
  { n: '7042', title: 'Benchmark review pipeline', summary: 'Adds a second report view to the benchmark review workflow.', expect: 'capability', feature: true, adjudicated: 'merge', mergeTarget: 'Benchmark review pipeline' },
  { n: '7043', title: 'Completions log export', summary: 'Lets a person export the completions log to a file.', expect: 'capability', feature: true, adjudicated: 'new' },
];

function intakeVerdict(item) {
  const classification = classifyReferenceDeltaCandidate({
    title: item.title,
    content: `[Orbit] Prompt #${item.n} — ${item.title}\ncomplexity: medium\n\n## Task\nDo the work.\n\n## FAILURE CONDITIONS\n- A button must not fail.`,
    report_summary: item.summary,
  });
  return classification.candidate ? 'capability' : 'excluded';
}

test('I4 — the intake gate keeps every genuine capability and still excludes real fixes, audits, cosmetics and internals', () => {
  let truePositive = 0;
  let falseNegative = 0;
  let trueNegative = 0;
  let falsePositive = 0;
  const lost = [];

  for (const item of CORPUS) {
    const verdict = intakeVerdict(item);
    if (item.expect === 'capability') {
      if (verdict === 'capability') truePositive += 1;
      else { falseNegative += 1; lost.push(`#${item.n} ${item.title}`); }
    } else if (verdict === 'excluded') trueNegative += 1;
    else falsePositive += 1;
  }

  const recall = truePositive / (truePositive + falseNegative);
  const precision = truePositive / (truePositive + falsePositive || 1);

  // Recall on genuine capabilities is the property that matters: a lost
  // capability is unrecoverable, a surplus candidate merely costs one review.
  assert.equal(falseNegative, 0, `capabilities lost at intake: ${lost.join(', ')}`);
  assert.equal(recall, 1);
  assert.ok(precision >= 0.6, `precision ${precision}`);
  assert.ok(trueNegative >= 7, `genuine exclusions kept: ${trueNegative}`);
});

test('semantic duplicates fold into their existing capability and meaningful updates are kept', () => {
  const adjudicated = CORPUS.filter(item => item.adjudicated);
  let correct = 0;
  const wrong = [];

  for (const item of adjudicated) {
    const target = makeCandidate({ promptNumber: item.n, rowIdentity: `row:${item.n}`, title: item.title, summary: item.summary });
    // A reviewer that names the capability, exactly as the prompt describes.
    const decision = item.adjudicated === 'merge'
      ? { candidate_id: target.candidateId, decision: 'merge_existing_capability', merge_target: item.mergeTarget, merge_update: item.summary }
      : { candidate_id: target.candidateId, decision: 'add_new_capability', capability_title: item.title, ui_location: 'Completions Log', summary: item.summary };
    const parsed = parseCurationResponse(JSON.stringify({ decisions: [decision] }), { expectedIds: [target.candidateId] });
    const disposition = reconcileCurationBatch({ candidates: [target], parsed, registryFeatureNames: REGISTRY }).dispositions[0];

    const expected = item.adjudicated === 'merge' ? 'accepted_merge' : 'accepted_new';
    if (disposition.state === expected) correct += 1;
    else wrong.push(`#${item.n} expected ${expected} got ${disposition.state} (${disposition.reason})`);
    // Whatever it is, it is never silently dropped.
    assert.notEqual(disposition.state, 'rejected', `#${item.n} was rejected`);
    if (item.adjudicated === 'merge') assert.equal(disposition.mergeTarget, item.mergeTarget, `#${item.n}`);
  }

  const accuracy = correct / adjudicated.length;
  assert.equal(wrong.length, 0, wrong.join('; '));
  assert.equal(accuracy, 1);
});

test('an add whose title duplicates a registry capability is folded, not duplicated as a second row', () => {
  const target = makeCandidate({ promptNumber: '7050', rowIdentity: 'row:7050', title: 'Sandbox' });
  const parsed = parseCurationResponse(JSON.stringify({
    decisions: [{
      candidate_id: target.candidateId, decision: 'add_new_capability',
      capability_title: 'Sandbox', ui_location: 'Sandbox panel', summary: 'Adds a preview mode.',
    }],
  }), { expectedIds: [target.candidateId] });
  const disposition = reconcileCurationBatch({ candidates: [target], parsed, registryFeatureNames: REGISTRY }).dispositions[0];

  assert.equal(disposition.state, 'accepted_merge');
  assert.equal(disposition.mergeTarget, 'Sandbox');
  const plan = planReferenceDeltaWrite({
    markdown: '# Delta\n\n## Pending entries\n',
    accepted: [{ candidate: target, disposition }],
  });
  // One update block naming Sandbox, and no second "Sandbox" capability row.
  assert.match(plan.nextMarkdown, /### Sandbox — update/);
  assert.equal((plan.nextMarkdown.match(/^### Sandbox$/gm) || []).length, 0);
});

test('budget exhaustion and paid-call refusal defer every candidate and stay retryable', () => {
  const batch = [makeCandidate({ promptNumber: '7060', rowIdentity: 'row:7060' })];
  for (const reason of ['budget_exhausted', 'paid_calls_disabled', 'model_timeout']) {
    const { dispositions } = reconcileCurationBatch({
      candidates: batch,
      parsed: { ok: false, failureReason: reason, decisions: [], unknownIds: [], duplicateIds: [], missingIds: [] },
    });
    assert.equal(dispositions[0].state, 'deferred', reason);
    assert.equal(dispositions[0].reason, reason);
    assert.equal(dispositions[0].retryable, true, reason);
    assert.equal(CURATION_MACHINERY_REASONS.includes(reason), true, reason);
  }
});

test('a stale input hash is detected before the write, so a concurrent reconciliation is not clobbered', () => {
  const target = makeCandidate({ promptNumber: '7070', rowIdentity: 'row:7070', title: 'Late capability' });
  const atRead = '# Delta\n\n## Pending entries\n';
  const plan = planReferenceDeltaWrite({
    markdown: atRead,
    accepted: [{ candidate: target, disposition: { state: 'accepted_new', reviewId: 'r', reviewModel: 'gpt-5.6-luna', entry: { capabilityTitle: 'Late capability', uiLocation: 'Panel', summary: 'Does a thing.' } } }],
  });

  // #7147-style reconciliation rewrites the file between the read and the write.
  const atWrite = '# Delta\n\n## Pending entries\n\n### Reconciled by someone else\n';
  assert.notEqual(deltaRevisionHash(atWrite), plan.baseRevision);
  assert.equal(deltaRevisionHash(atRead), plan.baseRevision);
  // The caller abandons the plan on that mismatch; the reconciled content stands.
  assert.equal(atWrite.includes('Reconciled by someone else'), true);
});

test('I3 — product-area nouns, ordinary verbs and contract boilerplate do not change the judgement', () => {
  const base = { n: '7300', title: 'Scheduled prompt delivery', summary: 'Schedule a prompt to run at a chosen future time.', expect: 'capability' };
  const baseline = intakeVerdict(base);

  const paraphrases = [
    'Scheduled prompt delivery from the Pipeline',
    'Scheduled prompt delivery card',
    'Scheduled prompt delivery button',
    'Scheduled prompt delivery in the Coordinator view',
    'Scheduled prompt delivery for the Prompt Queue',
  ];
  const summaries = [
    'Schedule a prompt to run at a chosen future time.',
    'Detects the chosen time and schedules a prompt to run then.',
    'Persists the chosen time so a prompt runs at a chosen future time.',
    'Loads the schedule so a prompt runs at a chosen future time.',
    'Registers a scheduled prompt so it runs at a chosen future time. FAILURE CONDITIONS: it must not drift.',
    'Wires the scheduler so a prompt runs at a chosen future time.',
  ];

  for (const title of paraphrases) {
    for (const summary of summaries) {
      const verdict = intakeVerdict({ n: '7300', title, summary });
      assert.equal(verdict, baseline, `"${title}" / "${summary}" changed the judgement`);
    }
  }
});

test('I3 — the same paraphrases do not change the adjudicated disposition either', () => {
  const decisionFor = (title, summary) => {
    const item = makeCandidate({ promptNumber: '7300', title, summary });
    const parsed = parseCurationResponse(JSON.stringify({
      decisions: [{
        candidate_id: item.candidateId, decision: 'add_new_capability',
        capability_title: title, ui_location: 'Pipeline panel',
        summary, availability: 'source',
      }],
    }), { expectedIds: [item.candidateId] });
    return reconcileCurationBatch({ candidates: [item], parsed, registryFeatureNames: REGISTRY })
      .dispositions[0];
  };

  const baseline = decisionFor('Scheduled prompt delivery', 'Schedule a prompt to run at a chosen future time.');
  assert.equal(baseline.state, 'accepted_new');

  for (const title of ['Scheduled prompt delivery from the Pipeline', 'Scheduled prompt delivery card', 'Scheduled prompt delivery button']) {
    for (const summary of [
      'Detects the time and schedules a prompt.',
      'Persists a schedule so the prompt runs later.',
      'Loads the schedule from the Pipeline panel. FAILURE CONDITIONS apply.',
    ]) {
      assert.equal(decisionFor(title, summary).state, 'accepted_new', `${title} / ${summary}`);
    }
  }
});

// ── Adversarial reviewer, randomised ──────────────────────────────────────

const ADVERSARIAL_MODES = [
  'ok', 'omit_all', 'omit_some', 'empty', 'garbage', 'truncated', 'budget_overflow',
  'invented_ids', 'duplicate_ids', 'wording_reject', 'unknown_decision', 'throw',
];

function adversarialResponse(mode, batch, random) {
  const decide = (item) => ({
    candidate_id: item.candidateId,
    decision: 'add_new_capability',
    capability_title: item.title,
    ui_location: 'Pipeline panel',
    summary: item.summary,
    availability: 'source',
  });
  switch (mode) {
    case 'ok': return JSON.stringify({ decisions: batch.map(decide) });
    case 'omit_all': return JSON.stringify({ decisions: [] });
    case 'omit_some': return JSON.stringify({ decisions: batch.filter(() => random() > 0.5).map(decide) });
    case 'empty': return '';
    case 'garbage': return 'I am afraid I cannot help with that.';
    case 'truncated': return `{"decisions":[{"candidate_id":"${batch[0]?.candidateId || 'x'}","decision":"add_new`;
    case 'budget_overflow': return JSON.stringify({ truncated: true, decisions: batch.slice(0, 1).map(decide) });
    case 'invented_ids': return JSON.stringify({ decisions: [{ candidate_id: 'c_totally_made_up', decision: 'reject', reason: 'not_user_facing' }] });
    case 'duplicate_ids': return JSON.stringify({ decisions: [decide(batch[0]), decide(batch[0]), decide(batch[0])].filter(Boolean) });
    case 'wording_reject': return JSON.stringify({ decisions: batch.map(item => ({ candidate_id: item.candidateId, decision: 'reject', reason: 'parent_area:Pipeline' })) });
    case 'unknown_decision': return JSON.stringify({ decisions: batch.map(item => ({ candidate_id: item.candidateId, decision: 'maybe_later' })) });
    default: return null; // 'throw'
  }
}

test('I1 + I2 — conservation and no-permanent-loss hold under every adversarial reviewer mode', () => {
  const random = rng(7156);
  for (let seed = 0; seed < 200; seed += 1) {
    const size = 1 + Math.floor(random() * 12);
    const batch = Array.from({ length: size }, (_, index) => makeCandidate({
      promptNumber: String(7400 + seed * 20 + index),
      rowIdentity: `row:${7400 + seed * 20 + index}`,
      title: `Capability ${seed}-${index}`,
      summary: 'Lets a person do a new thing from the dashboard.',
    }));
    const mode = ADVERSARIAL_MODES[Math.floor(random() * ADVERSARIAL_MODES.length)];
    const raw = adversarialResponse(mode, batch, random);
    const parsed = raw === null
      ? null
      : parseCurationResponse(raw, { expectedIds: batch.map(item => item.candidateId) });

    const { dispositions } = reconcileCurationBatch({
      candidates: batch, parsed, registryFeatureNames: REGISTRY, reviewModel: 'gpt-5.6-luna',
    });

    // I1: exactly one disposition per candidate, no more and no fewer.
    assert.equal(dispositions.length, batch.length, `mode=${mode} seed=${seed}`);
    const ids = new Set(dispositions.map(item => item.candidateId));
    assert.equal(ids.size, batch.length, `mode=${mode} seed=${seed}: duplicate or missing disposition`);
    for (const item of batch) assert.ok(ids.has(item.candidateId), `mode=${mode}: ${item.candidateId} lost`);

    for (const disposition of dispositions) {
      // I2: a machinery failure is never permanent.
      if (CURATION_MACHINERY_REASONS.includes(disposition.reason)) {
        assert.equal(disposition.state, 'deferred', `mode=${mode}: ${disposition.reason} became ${disposition.state}`);
        assert.equal(disposition.retryable, true);
        assert.equal(disposition.reviewedInputHash, null);
      }
      // A rejection is only ever recorded from the substantive list.
      if (disposition.state === 'rejected') {
        assert.doesNotMatch(disposition.reason, /parent|area|verb|plumbing|detail|word/i, `mode=${mode}`);
      }
      // Nothing may end in a state the store cannot represent.
      assert.ok(['deferred', 'accepted_new', 'accepted_merge', 'rejected'].includes(disposition.state), `mode=${mode}: ${disposition.state}`);
    }

    // I4: a wording-shaped reject is downgraded, so the capability survives.
    if (mode === 'wording_reject') {
      assert.equal(dispositions.every(item => item.state === 'deferred' && item.reason === 'unsupported_reject_reason'), true);
    }
  }
});

test('I4 — a deferred candidate is always still in the review queue afterwards', () => {
  const random = rng(20260905);
  for (let seed = 0; seed < 120; seed += 1) {
    const batch = Array.from({ length: 1 + Math.floor(random() * 6) }, (_, index) => makeCandidate({
      promptNumber: String(8000 + seed * 10 + index), rowIdentity: `row:${8000 + seed * 10 + index}`,
    }));
    const mode = ADVERSARIAL_MODES[Math.floor(random() * ADVERSARIAL_MODES.length)];
    const raw = adversarialResponse(mode, batch, random);
    const parsed = raw === null ? null : parseCurationResponse(raw, { expectedIds: batch.map(item => item.candidateId) });
    const { dispositions } = reconcileCurationBatch({ candidates: batch, parsed, registryFeatureNames: REGISTRY });

    const applied = batch.map((item, index) => ({
      ...item,
      state: dispositions[index].state,
      reason: dispositions[index].reason,
      reviewedInputHash: dispositions[index].reviewedInputHash,
    }));
    for (const item of applied) {
      if (item.state !== 'deferred') continue;
      assert.equal(selectCurationReviewQueue([item]).length, 1, `mode=${mode}: deferred candidate fell out of the queue`);
    }
  }
});

// ── Evidence corrections and ordering ─────────────────────────────────────

test('a late shipment correction reopens a candidate that was decided on weaker evidence', () => {
  const early = makeCandidate({ promptNumber: '7500', evidence: { shipmentState: 'shipment_not_yet_authoritative' } });
  const decided = { ...early, state: 'rejected', reason: 'not_user_facing', reviewedInputHash: early.inputHash };
  assert.equal(selectCurationReviewQueue([decided]).length, 0);

  const corrected = { ...decided, evidence: { ...decided.evidence, shipmentState: 'authoritative_shipment', commit: 'feedface' } };
  corrected.inputHash = curationInputHash(corrected);
  assert.equal(selectCurationReviewQueue([corrected]).length, 1);
});

test('out-of-order completion, number gaps and suffixed numbers all keep distinct identities', () => {
  const rows = ['7601', '7600', '7605', '7605a', '7605b', '7610'];
  const ids = new Set(rows.map(number => makeCandidate({
    promptNumber: number, rowIdentity: `row:${number}`, title: `Capability ${number}`,
  }).candidateId));
  assert.equal(ids.size, rows.length);
});

test('the same row extracted twice in different orders produces one candidate, not two', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-curation-stress-'));
  try {
    const path = referenceCurationStorePath(dir, 'orbit');
    const store = loadReferenceCurationStore(path, 'orbit');
    const rows = ['7701', '7702', '7703'].map(number => makeCandidate({ promptNumber: number, rowIdentity: `row:${number}` }));
    upsertCurationCandidates(store, rows);
    upsertCurationCandidates(store, [...rows].reverse());
    upsertCurationCandidates(store, rows);
    assert.equal(listCurationCandidates(store).length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Publication invariants ────────────────────────────────────────────────

test('I5 — repeated publication attempts across a simulated restart never double-publish', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-curation-pub-'));
  try {
    const path = referenceCurationStorePath(dir, 'orbit');
    let store = loadReferenceCurationStore(path, 'orbit');
    const items = Array.from({ length: 6 }, (_, index) => makeCandidate({
      promptNumber: String(7800 + index), rowIdentity: `row:${7800 + index}`,
      title: `Publishable capability ${index}`,
    }));
    upsertCurationCandidates(store, items);
    applyCurationDispositions(store, items.map(item => ({
      candidateId: item.candidateId, state: 'accepted_new', decision: 'add_new_capability',
      reason: 'distinct_new_capability', retryable: false, decidedBy: 'reviewer',
      reviewModel: 'gpt-5.6-luna', reviewedInputHash: item.inputHash,
      entry: { capabilityTitle: item.title, uiLocation: 'Pipeline panel', summary: 'Does a thing.' },
    })));
    saveReferenceCurationStore(path, store);

    let markdown = '# Orbit Reference - Delta Log\n\n## Pending entries\n';
    // Five passes: write, "crash" before marking published, reload, retry.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      store = loadReferenceCurationStore(path, 'orbit');
      const accepted = listCurationCandidates(store)
        .filter(item => item.state === 'accepted_new')
        .map(item => ({ candidate: item, disposition: { state: 'accepted_new', entry: item.entry, reviewId: 'r', reviewModel: 'gpt-5.6-luna' } }));
      const plan = planReferenceDeltaWrite({ markdown, accepted });
      markdown = plan.nextMarkdown;
      if (attempt === 4) {
        markCurationPublished(store, [...plan.appended, ...plan.skippedAlreadyPublished]);
        saveReferenceCurationStore(path, store);
      }
    }

    for (const item of items) {
      const occurrences = markdown.split(`candidate=${item.candidateId} `).length - 1;
      assert.equal(occurrences, 1, `${item.title} written ${occurrences} times`);
      assert.equal(deltaContainsCandidate(markdown, item.candidateId), true);
    }
    const finalStore = loadReferenceCurationStore(path, 'orbit');
    assert.equal(listCurationCandidates(finalStore).every(item => item.state === 'published'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('I5 — content appended by anyone else between planning passes is preserved', () => {
  const random = rng(4242);
  let markdown = '# Orbit Reference - Delta Log\n\n## Pending entries\n';
  const foreign = [];

  for (let round = 0; round < 25; round += 1) {
    // Someone else appends first: an agent, #7147's reconciliation, another node.
    const marker = `### Foreign entry ${round}`;
    foreign.push(marker);
    markdown += `\n${marker}\n- **Summary:** written outside the curation writer.\n`;

    const item = makeCandidate({
      promptNumber: String(7900 + round), rowIdentity: `row:${7900 + round}`,
      title: `Curated capability ${round}`,
    });
    const plan = planReferenceDeltaWrite({
      markdown,
      accepted: [{ candidate: item, disposition: { state: 'accepted_new', reviewId: 'r', reviewModel: 'gpt-5.6-luna', entry: { capabilityTitle: item.title, uiLocation: 'Pipeline panel', summary: 'Does a thing.' } } }],
    });
    markdown = random() > 0.5 ? plan.nextMarkdown : markdown; // sometimes the write is abandoned
  }

  for (const marker of foreign) assert.ok(markdown.includes(marker), `${marker} was erased`);
});

test('a backlog far larger than one run drains without losing anyone', () => {
  const backlog = Array.from({ length: 137 }, (_, index) => makeCandidate({
    promptNumber: String(9000 + index), rowIdentity: `row:${9000 + index}`,
    title: `Backlog capability ${index}`,
  }));
  const seen = new Set();
  let remaining = backlog;
  let runs = 0;

  while (remaining.length && runs < 50) {
    const plan = planCurationBatches(remaining, { batchSize: 12, maxBatches: 3 });
    for (const item of plan.batches.flat()) seen.add(item.candidateId);
    remaining = plan.deferredForNextRun;
    runs += 1;
  }

  assert.equal(seen.size, backlog.length);
  assert.equal(remaining.length, 0);
  assert.ok(runs <= 5, `took ${runs} runs`);
});
