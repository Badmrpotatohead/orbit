import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { __sivantsDispatcherTest } from '../src/server.js';
import { applyReviewPatches } from '../src/prompt-review-patches.js';

const { buildReviewPrompt, parseReviewResponse } = __sivantsDispatcherTest;

const rubricChecks = Object.fromEntries([
  'TASK_CLEAR',
  'SELF_CONSISTENT',
  'EXPOSURE',
  'PLAIN_LANGUAGE',
].map((key) => [key, `PASS — ${key} cites ## Task`]));

function needsFixResponse() {
  return JSON.stringify({
    verdict: 'NEEDS_FIX',
    findings: [
      { severity: 'IMPORTANT', category: 'verification', message: 'Add a concrete test command.' },
      { severity: 'IMPORTANT', category: 'regression', message: 'Preserve the raw response on failure.' },
    ],
    patches: [],
    rubricChecks,
  });
}

test('buildReviewPrompt requires the four prompt-only rubric checks', () => {
  const prompt = buildReviewPrompt('[Orbit] Prompt #1 - Update queue UI', 'test-model');

  assert.match(prompt, /TASK_CLEAR: Is the task specified clearly and completely enough/);
  assert.match(prompt, /SELF_CONSISTENT: Does the task contradict itself/);
  assert.doesNotMatch(prompt, /OUTCOME_CHECKABLE/);
  assert.match(prompt, /EXPOSURE: Does an action the task says it will perform create a security exposure/);
  assert.match(prompt, /PLAIN_LANGUAGE: Evaluate only when the task adds or changes user-visible text/);
  assert.match(prompt, /"rubricChecks": \{/);
  assert.match(prompt, /"findings": \[/);
  assert.match(prompt, /"verdict": "<READY, NEEDS_FIX, or HIGH_RISK — derived from findings>"/);
  assert.ok(prompt.indexOf('"findings"') < prompt.indexOf('"verdict"'));
  assert.doesNotMatch(prompt, /"verdict": "READY",[\s\S]*"findings": \[\]/);
  assert.match(prompt, /It must contain every rubric key exactly as listed in the schema/);
  assert.match(prompt, /Each value must start with "PASS — ", "FAIL — ", or "COULD NOT VERIFY — "/);
  assert.match(prompt, /PLAIN_LANGUAGE may be exactly "NOT_APPLICABLE"/);
  assert.match(prompt, /PASS may be brief, but must name the specific concern assessed/);
  assert.match(prompt, /FAIL and COULD NOT VERIFY values must cite concrete task text/);
  assert.match(prompt, /PASS names the concern assessed; FAIL and COULD NOT VERIFY cite task-text evidence/);
  assert.doesNotMatch(prompt, /Each PASS value must cite a quoted phrase from the task/);
  assert.match(prompt, /Populate findings before anything else/);
  assert.match(prompt, /the bar to file is deliberately lower than the bar to escalate/);
  assert.match(prompt, /expect most findings to be OPTIONAL/);
  assert.match(prompt, /OPTIONAL "scope" finding recommending separate prompts/);
  assert.match(prompt, /SKIP_RISK: When a prompt bundles multiple deliverables/);
  assert.match(prompt, /feature most likely to be skipped first/);
  assert.match(prompt, /Create patches for BLOCKER, IMPORTANT, and OPTIONAL findings/);
  assert.match(prompt, /OPTIONAL finding must remain advisory: it must never influence the verdict/);
  assert.match(prompt, /review with only OPTIONAL findings must stay READY/);
});

test('parseReviewResponse accepts PASS/FAIL/COULD NOT VERIFY-prefixed rubric checks and warns when FAIL lacks findings', () => {
  const logs = [];
  const failingRubricChecks = { ...rubricChecks, TASK_CLEAR: 'FAIL — see finding 0: ## Task is contradictory.' };

  const result = parseReviewResponse(
    JSON.stringify({ verdict: 'READY', findings: [], patches: [], rubricChecks: failingRubricChecks }),
    'test-model',
    null,
    message => logs.push(message),
  );

  assert.equal(result.verdict, 'READY');
  assert.deepEqual(result.rubricChecks, failingRubricChecks);
  assert.match(logs.join('\n'), /FAIL rubric checks but no findings/);
  assert.match(logs.join('\n'), /READY with FAIL rubric checks/);
});

test('parseReviewResponse accepts could-not-verify rubric checks without treating them as malformed', () => {
  const logs = [];
  const uncertainRubricChecks = {
    ...rubricChecks,
    EXPOSURE: 'COULD NOT VERIFY — existing auth middleware cannot be assessed from task text.',
  };

  const result = parseReviewResponse(
    JSON.stringify({ verdict: 'READY', findings: [], patches: [], rubricChecks: uncertainRubricChecks }),
    'test-model',
    null,
    message => logs.push(message),
  );

  assert.equal(result.verdict, 'READY');
  assert.deepEqual(result.rubricChecks, uncertainRubricChecks);
  assert.doesNotMatch(logs.join('\n'), /malformed rubricChecks/);
});

test('parseReviewResponse accepts NOT_APPLICABLE for backend-only PLAIN_LANGUAGE', () => {
  const backendRubricChecks = { ...rubricChecks, PLAIN_LANGUAGE: 'NOT_APPLICABLE' };
  const result = parseReviewResponse(
    JSON.stringify({ verdict: 'READY', findings: [], patches: [], rubricChecks: backendRubricChecks }),
    'test-model',
    null,
    () => {},
  );

  assert.equal(result.verdict, 'READY');
  assert.deepEqual(result.rubricChecks, backendRubricChecks);
});

test('parseReviewResponse rejects NOT_APPLICABLE for always-applicable dimensions', () => {
  const logs = [];
  const invalidRubricChecks = { ...rubricChecks, EXPOSURE: 'NOT_APPLICABLE' };
  const result = parseReviewResponse(
    JSON.stringify({ verdict: 'READY', findings: [], patches: [], rubricChecks: invalidRubricChecks }),
    'test-model',
    null,
    message => logs.push(message),
  );

  assert.equal(result.verdict, 'READY');
  assert.equal(result.rubricChecks, null);
  assert.match(logs.join('\n'), /malformed rubricChecks/);
  assert.match(logs.join('\n'), /EXPOSURE/);
});

test('parseReviewResponse returns only the five recognized keys', () => {
  const result = parseReviewResponse(
    JSON.stringify({
      verdict: 'READY',
      findings: [],
      patches: [],
      rubricChecks: {
        ...rubricChecks,
        CALLER_IMPACT: 'FAIL — deleted key',
        REGRESSION_RISKS: 'FAIL — deleted key',
        WRONG_SURFACE: 'FAIL — deleted key',
        SEQUENTIAL_COLLISION: 'FAIL — deleted key',
        FAILURE_VISIBLE: 'FAIL — deleted key',
        SHIP_VERIFIABLE: 'FAIL — deleted key',
      },
    }),
    'test-model',
    null,
    () => {},
  );

  assert.deepEqual(Object.keys(result.rubricChecks), Object.keys(rubricChecks));
});

test('parseReviewResponse discards absence findings without a resolved-facts index miss', () => {
  const logs = [];
  const result = parseReviewResponse(
    JSON.stringify({
      verdict: 'NEEDS_FIX',
      findings: [{
        severity: 'BLOCKER',
        category: 'other',
        message: 'parseReviewResponse is missing from src/server.js.',
      }],
      patches: [],
      rubricChecks,
    }),
    'test-model',
    null,
    message => logs.push(message),
  );

  assert.equal(result.verdict, 'READY');
  assert.deepEqual(result.findings, []);
  assert.match(logs.join('\n'), /discarded unsupported absence finding/);
});

test('parseReviewResponse discards verification-adequacy findings and their patches across categories', () => {
  const logs = [];
  const result = parseReviewResponse(
    JSON.stringify({
      verdict: 'NEEDS_FIX',
      findings: [{
        severity: 'IMPORTANT',
        category: 'TASK_CLEAR',
        message: 'The task lacks a defined procedure to verify that the imported records reached queue.db.',
        anchor: '## Task',
      }],
      patches: [{
        operation: 'insert_after',
        anchor: '## Verification',
        replacement: 'Confirm the imported records.',
        reason: 'Add verification.',
        findingIndex: 0,
      }],
      rubricChecks,
    }),
    'test-model',
    null,
    message => logs.push(message),
  );

  assert.equal(result.verdict, 'READY');
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.patches, []);
  assert.match(logs.join('\n'), /discarded banned verification-adequacy finding/);
});

test('parseReviewResponse permits a resolved-facts index miss when it is not phrased as codebase absence', () => {
  const result = parseReviewResponse(
    JSON.stringify({
      verdict: 'NEEDS_FIX',
      findings: [{
        severity: 'IMPORTANT',
        category: 'other',
        message: 'The resolved-facts block reports an index miss: parseReviewResponse was not found in the index.',
      }],
      patches: [],
      rubricChecks,
    }),
    'test-model',
    null,
    () => {},
  );

  assert.equal(result.verdict, 'NEEDS_FIX');
  assert.equal(result.findings.length, 1);
});

test('parseReviewResponse accepts JSON with fences, whitespace, and surrounding prose', () => {
  const response = needsFixResponse();
  for (const text of [
    response,
    `\`\`\`json\n${response}\n\`\`\``,
    `\n\`\`\`json\n${response}\n\`\`\``,
    `Here is the review.\n${response}`,
    `${response}\nPlease apply these fixes.`,
  ]) {
    const result = parseReviewResponse(text, 'test-model', null, () => {});
    assert.equal(result.verdict, 'NEEDS_FIX');
    assert.equal(result.findings.length, 2);
  }
});

test('parseReviewResponse repairs trailing commas and retains honest recovery provenance', () => {
  const clean = needsFixResponse();
  const malformed = clean.replace(/}$/, ',\n}');
  const result = parseReviewResponse(malformed, 'gpt-5.6-luna', null, () => {});

  assert.equal(result.verdict, 'NEEDS_FIX');
  assert.equal(result.findings.length, 2);
  assert.equal(result.recovery.status, 'recovered');
  assert.match(result.recovery.parseError, /JSON|property name|position|column/i);
  assert.deepEqual(result.recovery.lostParts, []);
  assert.match(result.fullText, /^RECOVERED REVIEW/);
  assert.match(result.fullText, /Original parse error:/);
});

test('parseReviewResponse salvages an independently parseable findings array from a corrupt tail', () => {
  const raw = `{
    "findings": [{"severity":"IMPORTANT","category":"security","message":"Authenticate the webhook before changing order state.","anchor":"## Task"}],
    "patches": THIS TAIL IS CORRUPT
  `;
  const result = parseReviewResponse(raw, 'gpt-5.6-luna', null, () => {});

  assert.equal(result.verdict, 'HIGH_RISK');
  assert.equal(result.findings.length, 1);
  assert.deepEqual(result.patches, []);
  assert.equal(result.recovery.status, 'partial');
  assert.ok(result.recovery.recoveredParts.includes('findings'));
  assert.ok(result.recovery.lostParts.includes('patches'));
  assert.match(result.fullText, /^PARTIAL REVIEW — recovered: findings; lost:/);
  assert.match(result.fullText, /Original parse error:/);
});

test('store #111 malformed Luna review replay recovers its three findings and two anchored patches', () => {
  // Reconstructed from the retained response shown on the #111 card: the
  // structural defect is between otherwise independently valid JSON fields.
  const store111Review = `{
    "findings": [
      {"severity":"BLOCKER","category":"security","message":"The unauthenticated Resend delivery-webhook path lets spoofed events change order status.","anchor":"Add the Resend delivery webhook."},
      {"severity":"IMPORTANT","category":"task_clear","message":"Orders with no recorded result have no defined representation.","anchor":"Display the order result."},
      {"severity":"OPTIONAL","category":"plain_language","message":"Receipt emailed overclaims delivery when only sending was attempted.","anchor":"Receipt emailed"}
    ],
    "patches": [
      {"operation":"insert_after","anchor":"Add the Resend delivery webhook.","replacement":" Verify the webhook signature before processing.","reason":"Prevent spoofed delivery events.","findingIndex":0},
      {"operation":"insert_after","anchor":"Display the order result.","replacement":" Define the empty-result state.","reason":"Make the no-result representation explicit.","findingIndex":1}
    ],
    STRAY_TOKEN,
    "rubricChecks": {
      "TASK_CLEAR":"FAIL — the no-result representation is undefined.",
      "SELF_CONSISTENT":"PASS — order-status behavior is otherwise consistent.",
      "EXPOSURE":"FAIL — the task describes an unauthenticated webhook.",
      "PLAIN_LANGUAGE":"FAIL — Receipt emailed overclaims delivery."
    },
    "verdict":"HIGH_RISK"
  }`;
  const result = parseReviewResponse(store111Review, 'gpt-5.6-luna', null, () => {});

  assert.equal(result.recovery.status, 'partial');
  assert.equal(result.findings.length, 3);
  assert.equal(result.patches.length, 2);
  assert.match(result.rubricChecks.TASK_CLEAR, /^FAIL/);
  assert.equal(result.verdict, 'HIGH_RISK');
});

test('repaired responses use the unchanged post-parse finding validation', () => {
  const payload = JSON.stringify({
    verdict: 'NEEDS_FIX',
    findings: [null, {}, { severity: 'OPTIONAL', category: 'ux', message: 'Keep this valid finding.' }],
    patches: [],
    rubricChecks,
  }).replace(/}$/, ',}');
  const result = parseReviewResponse(payload, 'test-model', null, () => {});

  assert.equal(result.recovery.status, 'recovered');
  assert.equal(result.verdict, 'READY');
  assert.deepEqual(result.findings.map(finding => finding.message), ['Keep this valid finding.']);
});

test('well-formed reviews retain the clean parse path without recovery metadata or labels', () => {
  const result = parseReviewResponse(needsFixResponse(), 'test-model', null, () => {});
  assert.equal(Object.hasOwn(result, 'recovery'), false);
  assert.doesNotMatch(result.fullText, /RECOVERED REVIEW|PARTIAL REVIEW|Original parse error/);
});

test('review cards label recovered reviews and collapse unavailable raw responses by default', () => {
  const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

  for (const source of [pipelineSource, dashboardSource]) {
    assert.match(source, /data-review-recovery/);
    assert.match(source, /Recovered review — malformed model JSON was repaired/);
    assert.match(source, /Partial review — recovered/);
    assert.match(source, /<details[^>]*data-review-raw-response|<details data-review-raw-response/);
    assert.match(source, /Show raw model response/);
    assert.doesNotMatch(source, /<details[^>]*data-review-raw-response[^>]*\sopen(?:\s|>)/);
  }
});

test('parseReviewResponse makes malformed and legacy text reviews visibly unavailable with preserved raw text', () => {
  const logs = [];
  for (const text of ['{ malformed JSON', 'VERDICT: READY']) {
    const result = parseReviewResponse(text, 'test-model', null, (message) => logs.push(message));
    assert.equal(result.verdict, 'REVIEW_UNAVAILABLE');
    assert.equal(result.findings, null);
    assert.match(result.fullText, /Review unavailable: review response was not parseable JSON/);
    assert.match(result.fullText, /--- RAW MODEL RESPONSE ---/);
    assert.match(result.fullText, new RegExp(text.replace(/[{}]/g, '\\$&')));
  }
  assert.match(logs.join('\n'), /JSON parse failed: .* — raw: \{ malformed JSON/);
  assert.match(logs.join('\n'), /JSON parse failed: .* — raw: VERDICT: READY/);
});

test('parseReviewResponse caps unavailable raw model responses and preserves existing no-raw behavior', () => {
  const raw = 'x'.repeat(20_001);
  const result = parseReviewResponse(raw, 'test-model', null, () => {});
  assert.equal(result.verdict, 'REVIEW_UNAVAILABLE');
  assert.equal(result.fullText.split('--- RAW MODEL RESPONSE ---\n')[1].length, 20_000);

  const noTextResult = parseReviewResponse('', 'test-model', null, () => {});
  assert.equal(noTextResult.fullText, 'Review unavailable: review returned no text');

  const nonObjectResult = parseReviewResponse('[]', 'test-model', null, () => {});
  assert.equal(nonObjectResult.fullText, 'Review unavailable: review JSON was not a valid object');
});

test('parseReviewResponse null-degrades prefix-less legacy rubric checks', () => {
  const logs = [];
  const result = parseReviewResponse(
    JSON.stringify({
      verdict: 'READY',
      findings: [],
      patches: [],
      rubricChecks: Object.fromEntries([
        'TASK_CLEAR',
        'SELF_CONSISTENT',
        'EXPOSURE',
        'PLAIN_LANGUAGE',
      ].map((key) => [key, key + ' was checked.'])),
    }),
    'test-model',
    null,
    message => logs.push(message),
  );

  assert.equal(result.verdict, 'READY');
  assert.equal(result.rubricChecks, null);
  assert.match(logs.join('\n'), /missing PASS\/FAIL\/COULD NOT VERIFY-prefixed or NOT_APPLICABLE values/);
});

test('parseReviewResponse keeps clean READY small with empty patches and no rewrittenPrompt', () => {
  const original = '[Orbit] Prompt #1 - Long ready prompt\ncomplexity: medium\n\n' + 'Keep behavior.\n'.repeat(200);
  const result = parseReviewResponse(
    JSON.stringify({ verdict: 'READY', findings: [], patches: [] }),
    'test-model',
    original,
    () => {},
  );

  assert.equal(result.verdict, 'READY');
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.patches, []);
  assert.equal(result.rewrittenPrompt, null);
  assert.equal(result.fullText, 'No issues found.');
  assert.equal(result.fullText.includes(original), false);
});

test('parseReviewResponse normalizes IMPORTANT finding with localized patch', () => {
  const original = '## Task\nDo the thing.\n\n## Verification\nRun tests.';
  const result = parseReviewResponse(
    JSON.stringify({
      verdict: 'NEEDS_FIX',
      findings: [{
        severity: 'IMPORTANT',
        category: 'failure_condition',
        message: 'Verification needs a concrete command.',
        anchor: '## Verification',
      }],
      patches: [{
        operation: 'replace_text',
        anchor: 'Run tests.',
        replacement: 'Run `npm test`.',
        reason: 'Make verification concrete.',
        findingIndex: 0,
      }],
    }),
    'test-model',
    original,
    () => {},
  );

  assert.equal(result.verdict, 'NEEDS_FIX');
  assert.equal(result.findings[0].severity, 'IMPORTANT');
  assert.equal(result.findings[0].message, 'Verification needs a concrete command.');
  assert.equal(result.patches.length, 1);
  assert.equal(result.patchApplication.ok, true);
  assert.equal(result.patchApplication.content, '## Task\nDo the thing.\n\n## Verification\nRun `npm test`.');
  assert.equal(result.rewrittenPrompt, null);
});

test('parseReviewResponse treats OPTIONAL-only review as READY and preserves localized patches', () => {
  const logs = [];
  const result = parseReviewResponse(
    JSON.stringify({
      verdict: 'NEEDS_FIX',
      findings: [{
        severity: 'OPTIONAL',
        category: 'ux',
        message: 'Consider friendlier wording.',
        anchor: '## Context',
      }],
      patches: [{
        operation: 'replace_text',
        anchor: ' terse ',
        replacement: ' friendly ',
        reason: 'Optional copy polish.',
        findingIndex: 0,
      }],
    }),
    'test-model',
    '## Context\nSome terse copy.',
    message => logs.push(message),
  );

  assert.equal(result.verdict, 'READY');
  assert.equal(result.findings[0].severity, 'OPTIONAL');
  assert.equal(result.patches.length, 1);
  assert.equal(result.patchApplication?.ok, true);
  assert.equal(result.patchApplication?.content, '## Context\nSome friendly copy.');
  assert.match(logs.join('\n'), /optional-only findings treated as READY/);
});

test('parseReviewResponse passes complexityAssessment through without changing verdict', () => {
  const complexityAssessment = {
    declared: 'low',
    recommended: 'high',
    reason: 'The described task spans multiple surfaces and includes a migration.',
  };
  const result = parseReviewResponse(
    JSON.stringify({
      verdict: 'HIGH_RISK',
      findings: [{
        severity: 'OPTIONAL',
        category: 'other',
        message: 'The runnable node --test check could name a specific test path.',
        anchor: '## Verification',
      }],
      patches: [],
      rubricChecks,
      complexityAssessment,
    }),
    'test-model',
    null,
    () => {},
  );

  assert.equal(result.verdict, 'READY');
  assert.equal(result.findings[0].severity, 'OPTIONAL');
  assert.deepEqual(result.complexityAssessment, complexityAssessment);
});

test('parseReviewResponse preserves localized OPTIONAL patches while keeping READY', () => {
  const result = parseReviewResponse(
    JSON.stringify({
      verdict: 'READY',
      findings: [{
        severity: 'OPTIONAL',
        category: 'ux',
        message: 'Use plain wording for the picker label.',
        anchor: 'Mission Control (<slug>)',
      }],
      patches: [{
        operation: 'replace_text',
        anchor: 'Mission Control (<slug>)',
        replacement: 'Mission Control',
        reason: 'Avoid exposing an internal-looking slug.',
        findingIndex: 0,
      }],
      rubricChecks,
    }),
    'test-model',
    'Mission Control (<slug>)',
    () => {},
  );

  assert.equal(result.verdict, 'READY');
  assert.deepEqual(result.patches, [{
    operation: 'replace_text',
    anchor: 'Mission Control (<slug>)',
    replacement: 'Mission Control',
    reason: 'Avoid exposing an internal-looking slug.',
    findingIndex: 0,
  }]);
  assert.equal(result.patchApplication?.ok, true);
  assert.equal(result.patchApplication?.content, 'Mission Control');
});

test('parseReviewResponse tolerates older responses without complexityAssessment', () => {
  const result = parseReviewResponse(
    JSON.stringify({ verdict: 'READY', findings: [], patches: [], rubricChecks }),
    'test-model',
    null,
    () => {},
  );

  assert.equal(result.verdict, 'READY');
  assert.equal(result.complexityAssessment, undefined);
});

test('applyReviewPatches validates all anchors against original before mutation', () => {
  const original = 'Alpha\nBeta\nGamma';
  const result = applyReviewPatches(original, [
    { operation: 'replace_text', anchor: 'Alpha', replacement: 'One' },
    { operation: 'replace_text', anchor: 'Missing', replacement: 'Two' },
  ]);

  assert.equal(result.ok, false);
  assert.equal(result.content, original);
  assert.match(result.failures[0].message, /Searched for: "Missing"/);
});

test('applyReviewPatches rejects duplicate anchors without mutation', () => {
  const original = 'Repeat\nRepeat';
  const result = applyReviewPatches(original, [
    { operation: 'replace_text', anchor: 'Repeat', replacement: 'Once' },
  ]);

  assert.equal(result.ok, false);
  assert.equal(result.content, original);
  assert.match(result.failures[0].message, /matched 2 places/);
});

test('applyReviewPatches locates q10587-style wrapped anchors without rewriting prompt whitespace', () => {
  const original = [
    '    INVARIANT: every row present in the payload renders in exactly one section,',
    '    always. Not zero. Not conditionally.',
    '',
    '## Task',
  ].join('\n');
  const result = applyReviewPatches(original, [
    {
      operation: 'replace_text',
      anchor: 'INVARIANT: every row present in the payload renders in exactly one section, always. Not zero. Not conditionally.',
      replacement: 'INVARIANT: every payload row must render in one section.',
    },
    {
      operation: 'insert_after',
      anchor: '## Task',
      replacement: '\nKeep the payload shape stable.',
    },
  ]);

  assert.equal(result.ok, true);
  assert.equal(result.content, [
    '    INVARIANT: every payload row must render in one section.',
    '',
    '## Task',
    'Keep the payload shape stable.',
  ].join('\n'));
});

test('applyReviewPatches refuses ambiguous normalized anchors without mutation', () => {
  const original = 'Alpha\n  Beta\n\nAlpha\tBeta';
  const result = applyReviewPatches(original, [
    { operation: 'replace_text', anchor: 'Alpha Beta', replacement: 'Changed' },
  ]);

  assert.equal(result.ok, false);
  assert.equal(result.content, original);
  assert.match(result.failures[0].message, /matched 2 places/);
});

test('applyReviewPatches wraps a long replacement inside an indented wrapped block', () => {
  const original = [
    '    INVARIANT: every row present in the payload renders in exactly one section,',
    '    always. Not zero. Not conditionally.',
  ].join('\n');
  const result = applyReviewPatches(original, [{
    operation: 'replace_text',
    anchor: 'INVARIANT: every row present in the payload renders in exactly one section, always. Not zero. Not conditionally.',
    replacement: 'INVARIANT: every payload row must render in exactly one section without exceptions, regardless of how many sections are available to the operator.',
  }]);

  assert.equal(result.ok, true);
  assert.equal(result.content, [
    '    INVARIANT: every payload row must render in exactly one section without',
    '    exceptions, regardless of how many sections are available to the',
    '    operator.',
  ].join('\n'));
});

test('applyReviewPatches reports the missing anchor it searched for', () => {
  const result = applyReviewPatches('Present text.', [
    { operation: 'replace_text', anchor: 'Missing wrapped text.', replacement: 'Changed.' },
  ]);

  assert.equal(result.ok, false);
  assert.match(result.failures[0].message, /Searched for: "Missing wrapped text\."/);
});

test('parseReviewResponse preserves rewrittenPrompt only for explicit Deep Review', () => {
  const original = 'A\nB';
  const result = parseReviewResponse(
    JSON.stringify({
      verdict: 'NEEDS_FIX',
      findings: [{ severity: 'BLOCKER', category: 'scope', message: 'The task is structurally unusable.', anchor: '' }],
      patches: [],
      rewrittenPrompt: 'A\nBetter B',
    }),
    'test-model',
    original,
    () => {},
    { allowFullRewrite: true },
  );

  assert.equal(result.verdict, 'NEEDS_FIX');
  assert.equal(result.findings[0].severity, 'BLOCKER');
  assert.equal(result.rewrittenPrompt, 'A\nBetter B');
  assert.deepEqual(result.patches, []);
});

test('parseReviewResponse discards a rewrittenPrompt from a normal review', () => {
  const result = parseReviewResponse(
    JSON.stringify({
      verdict: 'NEEDS_FIX',
      findings: [{ severity: 'IMPORTANT', category: 'scope', message: 'Add detail.', anchor: 'B' }],
      patches: [{ operation: 'replace_text', anchor: 'B', replacement: 'Better B', reason: 'Add detail.', findingIndex: '0' }],
      rewrittenPrompt: 'A\nBetter B',
    }),
    'gpt-5.6-luna',
    'A\nB',
    () => {},
  );

  assert.equal(result.rewrittenPrompt, null);
  assert.equal(result.patchApplication.content, 'A\nBetter B');
});
