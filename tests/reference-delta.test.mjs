import assert from 'node:assert/strict';
import test from 'node:test';
import {
  advanceReferenceDeltaCursor,
  classifyReferenceDeltaCandidate,
  classifyReferenceDeltaBlock,
  referenceDeltaMarkdownMatchesSchema,
  selectReferenceDeltaRowsSinceBoundary,
  splitReferenceDeltaBlocks,
  validateGeneratedReferenceDeltaEntry,
} from '../src/reference-delta.js';

const existingFeatures = [
  'Benchmark review pipeline',
  'Completions Log',
  'Coordinator',
  'Developer API Usage Panel',
  'Pipeline',
  'Settings',
  'Prompt Queue',
];

function block(title, summary, promptNumber = 4607) {
  return [
    `### ${title}`,
    '- **UI location:** Pipeline panel',
    '- **MCP tool:** none',
    `- **Status:** Shipped (#${promptNumber})`,
    `- **Summary:** ${summary}`,
    '- **Deep dive:** spec needed',
  ].join('\n');
}

test('classifyReferenceDeltaBlock accepts a real new capability', () => {
  const candidate = block(
    'Reference delta capability filter',
    'Adds a deterministic write-time classifier that only appends distinct new feature entries to the reference delta log.',
  );

  const result = classifyReferenceDeltaBlock(candidate, existingFeatures);

  assert.equal(result.classification, 'new_capability');
  assert.equal(referenceDeltaMarkdownMatchesSchema(candidate), true);
});

test('classifyReferenceDeltaBlock treats exact v3 feature title as an increment', () => {
  const result = classifyReferenceDeltaBlock(block(
    'Benchmark review pipeline',
    'Adds another benchmark report view to the existing benchmark review workflow.',
  ), existingFeatures);

  assert.equal(result.classification, 'increment_existing');
  assert.equal(result.parentFeature, 'Benchmark review pipeline');
});

test('classifyReferenceDeltaBlock rejects Settings redesigns as cosmetic', () => {
  const result = classifyReferenceDeltaBlock(block(
    'Settings redesign',
    'Updates the Settings layout, spacing, and copy for a cleaner Intelligence panel.',
  ), existingFeatures);

  assert.equal(result.classification, 'cosmetic_or_fix');
});

test('classifyReferenceDeltaBlock rejects banner dismiss fixes as cosmetic or fix work', () => {
  const result = classifyReferenceDeltaBlock(block(
    'Queue banner dismiss fix',
    'Prevents the banner from reappearing after users dismiss it.',
  ), existingFeatures);

  assert.equal(result.classification, 'cosmetic_or_fix');
});

test('classifyReferenceDeltaBlock accepts Guided Phase 3 setup guide as new capability', () => {
  const result = classifyReferenceDeltaBlock(block(
    'Guided Phase 3 setup guide',
    'Adds a guided setup surface that walks users through Phase 3 configuration from the dashboard.',
  ), existingFeatures);

  assert.equal(result.classification, 'new_capability');
});

test('classifyReferenceDeltaBlock rejects independent-scroll layout work', () => {
  const result = classifyReferenceDeltaBlock(block(
    'Pipeline cards scroll independently',
    'Makes Pipeline panel cards scroll independently so long prompt content does not move the full page.',
  ), existingFeatures);

  assert.notEqual(result.classification, 'new_capability');
  assert.equal(result.classification, 'cosmetic_or_fix');
});

test('classifyReferenceDeltaBlock rejects wide-viewport dock layout work', () => {
  const result = classifyReferenceDeltaBlock(block(
    'Live dock at wide viewports',
    'Adds a live dock behavior at wide viewports for the existing Pipeline rail.',
  ), existingFeatures);

  assert.notEqual(result.classification, 'new_capability');
  assert.equal(result.classification, 'cosmetic_or_fix');
});

test('classifyReferenceDeltaBlock rejects metric reordering as cosmetic', () => {
  const result = classifyReferenceDeltaBlock(block(
    'Developer API usage metrics reorder',
    'Reorders metrics in the Developer API Usage Panel so totals appear before per-call values.',
  ), existingFeatures);

  assert.notEqual(result.classification, 'new_capability');
  assert.equal(result.classification, 'cosmetic_or_fix');
});

test('classifyReferenceDeltaBlock merges number-collision auto-split into Completions Log', () => {
  const result = classifyReferenceDeltaBlock(block(
    'Number collision auto-split',
    'Automatically separates duplicate prompt number collisions in completion entries and raw logs.',
  ), existingFeatures);

  assert.equal(result.classification, 'increment_existing');
  assert.equal(result.parentFeature, 'Completions Log');
});

test('classifyReferenceDeltaBlock merges coordinator confirmation dialog into Coordinator', () => {
  const result = classifyReferenceDeltaBlock(block(
    'Coordinator confirmation dialog',
    'Adds a confirmation dialog before coordinator Gate 1 and Gate 2 decomposition actions continue.',
  ), existingFeatures);

  assert.equal(result.classification, 'increment_existing');
  assert.equal(result.parentFeature, 'Coordinator');
});

test('selectReferenceDeltaRowsSinceBoundary scans beyond the old latest-25 window', () => {
  const rows = Array.from({ length: 40 }, (_, index) => {
    const number = 4561 + index;
    return {
      id: number,
      status: 'completed',
      prompt_number: String(number),
      content: `[Orbit] Prompt #${number} - ${number === 4570 ? 'Guided Phase 3 setup guide' : 'Routine prompt'}`,
    };
  }).reverse();

  const boundary = advanceReferenceDeltaCursor(null, [rows.find(row => row.prompt_number === '4565')]);
  const selected = selectReferenceDeltaRowsSinceBoundary(rows, boundary);

  assert.equal(selected.some(row => row.prompt_number === '4570'), true);
  assert.equal(selected[0].prompt_number, '4566');
  assert.equal(selected.at(-1).prompt_number, '4600');
});

test('splitReferenceDeltaBlocks ignores schema headings inside fenced code blocks', () => {
  const content = [
    '```md',
    '### [Feature Name]',
    '- **Summary:** template only',
    '```',
    '',
    block('Guided Phase 3 setup guide', 'Adds a guided setup surface that walks users through Phase 3 configuration from the dashboard.'),
  ].join('\n');

  const blocks = splitReferenceDeltaBlocks(content);

  assert.equal(blocks.length, 1);
  assert.match(blocks[0], /^### Guided Phase 3 setup guide/m);
});

test('generated-entry validator rejects absent or backend-only UI locations', () => {
  const emptyUi = block('Candidate', 'Lets users do a new thing.').replace('Pipeline panel', '');
  const backendOnly = block('Candidate', 'Lets users do a new thing.').replace('Pipeline panel', 'none yet (backend only)');

  assert.equal(validateGeneratedReferenceDeltaEntry(emptyUi).reason, 'no_user_facing_ui_location');
  assert.equal(validateGeneratedReferenceDeltaEntry(backendOnly).reason, 'no_user_facing_ui_location');
});

test('generated-entry validator rejects unshipped status, plumbing summaries, and details inside known capabilities', () => {
  const mockData = block('Candidate', 'Lets users do a new thing.').replace('Shipped (#4607)', 'Shipped (#4607); backend pending; mock data');
  const plumbing = block('Candidate', 'Persist detected coding agents for later use.');
  const detail = block('Benchmark structural metrics', 'Shows a new metric column in the Benchmark verdict view.');

  assert.equal(validateGeneratedReferenceDeltaEntry(mockData).reason, 'capability_not_end_to_end_shipped');
  assert.equal(validateGeneratedReferenceDeltaEntry(plumbing).reason, 'plumbing_summary_verb');
  assert.equal(validateGeneratedReferenceDeltaEntry(detail, ['Benchmark Review']).reason, 'detail_inside_existing_capability');
});

test('generated-entry validator keeps legitimate iOS deployment and destructive command guard capabilities', () => {
  const ios = [
    '### iOS Fastlane Deployment',
    '- **UI location:** Project Window > Deployments',
    '- **MCP tool:** orbit_deploy_ios',
    '- **Status:** Shipped (#5508)',
    '- **Summary:** Lets users generate and deploy native iOS .ipa files from Orbit.',
    '- **Deep dive:** spec needed',
  ].join('\n');
  const guard = [
    '### Destructive Command Guard',
    '- **UI location:** Agent session command interception / Local CLI hooks',
    '- **MCP tool:** none',
    '- **Status:** Shipped (#5299)',
    '- **Summary:** Intercepts destructive shell commands before they execute across supported agents.',
    '- **Deep dive:** spec needed',
  ].join('\n');

  assert.equal(validateGeneratedReferenceDeltaEntry(ios).valid, true);
  assert.equal(validateGeneratedReferenceDeltaEntry(guard).valid, true);
});

test('candidate policy ignores prompt-contract boilerplate including FAILURE CONDITIONS', () => {
  const row = {
    prompt_number: '6944',
    content: `[Orbit] Prompt #6944 — Durable capability registry\ncomplexity: high\n\n## Task\nAdd the capability.\n\n## FAILURE CONDITIONS\n- A button must not fail.`,
    report_summary: 'Lets users inspect durable capability history from the project window.',
  };
  const result = classifyReferenceDeltaCandidate(row);
  assert.equal(result.candidate, true);
  assert.equal(result.candidateSource, 'normalized_title+queue.report_summary');
  assert.doesNotMatch(result.matchedText, /FAILURE CONDITIONS/);
});

test('incidental UI and delivery nouns do not reject genuine capabilities', () => {
  const titles = [
    'Cross-project status panel',
    'Addressable recovery card history',
    'One-button workspace export',
    'Configurable board layout manager',
    'Reusable copy library',
    'Conversation style preference',
    'Automatic fix history dashboard',
  ];
  for (const [index, title] of titles.entries()) {
    const result = classifyReferenceDeltaCandidate({
      prompt_number: String(7000 + index),
      content: `[Orbit] Prompt #${7000 + index} — ${title}`,
      report_summary: `Lets users access ${title} as a distinct workflow.`,
    });
    assert.equal(result.candidate, true, title);
  }
});

test('structured exclusions persist specific audit, cosmetic, defect, and internal reasons', () => {
  const cases = [
    ['Reference delta audit', 'Reviews prior outcomes.', 'audit'],
    ['Settings redesign', 'Changes the existing settings appearance.', 'cosmetic_only'],
    ['Fix queue banner dismissal', 'Restores existing behavior.', 'defect_only_fix'],
    ['Coordinator plumbing', 'This is an internal-only refactor.', 'internal_only'],
  ];
  for (const [title, summary, reason] of cases) {
    const result = classifyReferenceDeltaCandidate({ title, report_summary: summary });
    assert.equal(result.candidate, false, title);
    assert.equal(result.reason, reason, title);
    assert.notEqual(result.rule, 'unspecified');
    assert.ok(result.matchedText);
  }
});
