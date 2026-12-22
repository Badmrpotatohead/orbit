import test from 'node:test';
import assert from 'node:assert/strict';
import { __sivantsDispatcherTest } from '../src/server.js';

const {
  buildReviewPrompt,
  APOLLO_REVIEW_MAX_OUTPUT_TOKENS,
  APOLLO_DEEPSEEK_REVIEW_MAX_OUTPUT_TOKENS,
} = __sivantsDispatcherTest;

function extractRubric(promptText) {
  const match = promptText.match(/Review rubric \(populate "findings" entries from these dimensions\):\n([\s\S]*?)\n\nRules:/);
  assert.ok(match, 'review prompt should include the rubric block');
  return match[1];
}

const ALWAYS_ON_KEYS = [
  'TASK_CLEAR',
  'SELF_CONSISTENT',
  'EXPOSURE',
  'PLAIN_LANGUAGE',
];

const DELETED_KEYS = [
  'CALLER_IMPACT',
  'REGRESSION_RISKS',
  'WRONG_SURFACE',
  'SEQUENTIAL_COLLISION',
  'FAILURE_VISIBLE',
  'SHIP_VERIFIABLE',
];

test('buildReviewPrompt requests patches and does not request rewrittenPrompt', () => {
  const promptText = buildReviewPrompt('Fix prompt body', 'deepseek-v4-pro');

  assert.match(promptText, /"patches": \[/);
  assert.match(promptText, /"verdict": "<READY, NEEDS_FIX, or HIGH_RISK — derived from findings>"/);
  assert.match(promptText, /rewrittenPrompt MUST be an empty string/);
  assert.match(promptText, /never reproduce or echo the original prompt/);
  assert.doesNotMatch(promptText, /reproduce the original prompt unchanged/);
  assert.doesNotMatch(promptText, /"rewrittenPrompt": "<full prompt text>"/);
});

test('buildReviewPrompt reserves full rewrites for exceptional explicit Deep Review blockers', () => {
  const promptText = buildReviewPrompt('Fix prompt body', 'deepseek-v4-pro', { allowFullRewrite: true });

  assert.match(promptText, /explicit Deep Review/);
  assert.match(promptText, /unless a BLOCKER makes the task structurally unusable/);
  assert.match(promptText, /cannot be corrected with localized patches/);
  assert.doesNotMatch(promptText, /rewrittenPrompt MUST be an empty string/);
});

test('buildReviewPrompt permits only injected verified citation facts beyond task text', () => {
  const promptText = buildReviewPrompt('Fix prompt body', 'deepseek-v4-pro', {
    contextBundle: {
      fileContext: 'CONTEXT_SENTINEL_FILE',
      projectContext: 'CONTEXT_SENTINEL_PROJECT',
      filesIncluded: ['src/private.js'],
      truncated: true,
    },
  });

  assert.match(promptText, /Your only evidence is the task text, plus any verified Orbit completion-log facts/);
  assert.doesNotMatch(promptText, /CONTEXT_SENTINEL|Review evidence bundle|Project context \(rules|resolved-facts block|facts block is empty/);
});

test('buildReviewPrompt includes exactly the four prompt-only rubric dimensions', () => {
  const rubric = extractRubric(buildReviewPrompt('Fix prompt body', 'deepseek-v4-pro'));

  ALWAYS_ON_KEYS.forEach(name => assert.match(rubric, new RegExp(name)));
  DELETED_KEYS.forEach(name => assert.doesNotMatch(rubric, new RegExp(name)));
  assert.match(rubric, /TASK_CLEAR: Is the task specified clearly and completely enough/);
  assert.match(rubric, /SELF_CONSISTENT: Does the task contradict itself/);
  assert.doesNotMatch(rubric, /OUTCOME_CHECKABLE|verification step/);
});

test('buildReviewPrompt scopes EXPOSURE to described acts and preserves evidence-gap handling', () => {
  const promptText = buildReviewPrompt('Fix prompt body', 'deepseek-v4-pro');

  assert.match(promptText, /logging a full error object \(keys or PII can enter logs\)/);
  assert.match(promptText, /adding an endpoint with no authentication requirement/);
  assert.match(promptText, /storing a token in config/);
  assert.match(promptText, /returning a full participant record/);
  assert.match(promptText, /existing middleware is sufficient/);
  assert.match(promptText, /must answer COULD NOT VERIFY/);
  assert.match(promptText, /An evidence gap is a rubric value, never a finding/);
  assert.match(promptText, /evidence gap must never become a finding at any severity/);
  assert.match(promptText, /PASS may be brief, but must name the specific concern assessed/);
  assert.doesNotMatch(promptText, /a PASS value that cites nothing is invalid/);
  assert.match(promptText, /Rank by what breaks if unaddressed/);
});

test('buildReviewPrompt makes PLAIN_LANGUAGE conditional and requires replacement copy', () => {
  const promptText = buildReviewPrompt('Fix prompt body', 'deepseek-v4-pro');

  assert.match(promptText, /only when the task adds or changes user-visible text/);
  assert.match(promptText, /Otherwise answer NOT_APPLICABLE/);
  assert.match(promptText, /state the exact plain-language wording that should replace it/);
  assert.match(promptText, /PLAIN_LANGUAGE must be NOT_APPLICABLE when the task adds or changes no user-visible text/);
});

test('buildReviewPrompt preserves absence-assertion and no-evidence-finding bans', () => {
  const promptText = buildReviewPrompt('Fix prompt body', 'deepseek-v4-pro');

  assert.match(promptText, /Never file a finding whose substance is that you lacked evidence/);
  assert.match(promptText, /"the codebase is not provided"/);
  assert.match(promptText, /Put an evidence gap in rubricChecks as "COULD NOT VERIFY/);
  assert.match(promptText, /Findings asserting that a symbol, function, file, or line does not exist are always invalid/);
  assert.match(promptText, /a project path falls under an exclusion rule unless the task text itself explicitly states that fact/);
  assert.match(promptText, /BLOCKER: executing the task as written will produce a wrong or harmful result/);
  assert.match(promptText, /Missing codebase evidence is never a BLOCKER/);
});

test('review schema uses the new keys without changing dashboard rendering', () => {
  const promptText = buildReviewPrompt('Fix prompt body', 'deepseek-v4-pro');
  const schemaBlock = promptText.match(/"rubricChecks": \{([\s\S]*?)\n  \},\n  "verdict"/)?.[1] || '';
  const schemaKeys = [...schemaBlock.matchAll(/^    "([A-Z_]+)":/gm)].map(match => match[1]);
  assert.deepEqual(schemaKeys, ALWAYS_ON_KEYS);
  DELETED_KEYS.forEach(name => assert.doesNotMatch(schemaBlock, new RegExp(name)));
});

test('review schema and rendered shape include the advisory complexity assessment', () => {
  const promptText = buildReviewPrompt('Fix prompt body', 'deepseek-v4-pro');
  const topLevelKeys = [...promptText.matchAll(/^  "([A-Za-z]+)":/gm)].map(match => match[1]);

  assert.deepEqual(topLevelKeys, ['findings', 'patches', 'rubricChecks', 'complexityAssessment', 'verdict', 'rewrittenPrompt']);
  assert.match(promptText, /"declared": "<the complexity: value read from the task text, or UNSTATED>"/);
  assert.match(promptText, /"recommended": "<low, medium, high, or SAME>"/);
  assert.match(promptText, /This assessment must never affect verdict, receive a patch, or block approval/);
  assert.match(promptText, /also emit an OPTIONAL finding in the "scope" category/);
});

test('buildReviewPrompt bans unfalsifiable procedural demands while preserving real risks', () => {
  const promptText = buildReviewPrompt('Fix prompt body', 'deepseek-v4-pro');

  assert.match(promptText, /IMPORTANT: a real gap that will likely cause the agent to build the wrong thing or miss a required outcome/);
  assert.match(promptText, /not mere under-specification of an otherwise-runnable step/);
  assert.match(promptText, /CLASS-LEVEL PROHIBITION/);
  assert.match(promptText, /does not specify how to verify, check, confirm, validate, or prove an outcome/);
  assert.match(promptText, /This includes verification of any sub-step, record, migration, backfill, import, or state transition/);
  assert.match(promptText, /must never receive a patch/);
  assert.match(promptText, /Orbit verifies shipped work from git evidence after execution/);
  assert.match(promptText, /do not relocate it to TASK_CLEAR, SELF_CONSISTENT/);
  assert.match(promptText, /procedural-mechanism demands/);
  assert.match(promptText, /file, function, entry point, component, API, service, implementation mechanism/);
  assert.match(promptText, /expected to determine while implementing a named problem and class of fix/);
  assert.match(promptText, /Never repackage this prohibited demand as ambiguity, scope, UX, TASK_CLEAR/);
  assert.match(promptText, /investigate, trace, or confirm first, then build/);
  assert.match(promptText, /normal autonomous agentic workflow/);
  assert.match(promptText, /MANDATORY SELF-CHECK BEFORE TASK_CLEAR, ambiguity, UX, OR SCOPE FINDINGS/);
  assert.match(promptText, /Scan the task's Verification and Failure Conditions sections before filing the finding/);
  assert.match(promptText, /If either section already answers the proposed concern about reporting, scoping, handling, documenting, or completing an investigation, drop the finding/);
  assert.match(promptText, /do not suppress a genuine SELF_CONSISTENT contradiction or an EXPOSURE finding/);
  assert.match(promptText, /does not specify an error path, routine failure handling, rollback, or retry/);
  assert.match(promptText, /OPTIONAL — never IMPORTANT or BLOCKER/);
  assert.match(promptText, /unless omitting it would cause data loss, an irreversible or destructive write, or a security exposure/);
  assert.match(promptText, /Adding routine error handling around a described call is the executing agent's job, not a prompt defect/);
  assert.match(promptText, /FAILURE CONDITIONS presence is checked by Orbit's deterministic structural lint outside this review/);
  assert.match(promptText, /never assess its quality, specificity, coverage/);
});

test('buildReviewPrompt preserves prompt-text engineering checks and has no numeric finding target', () => {
  const promptText = buildReviewPrompt('Fix prompt body', 'deepseek-v4-pro');

  assert.match(promptText, /custom titlebar task that omits drag-region behavior/);
  assert.match(promptText, /outcome-recording task that omits the required ledger entry/);
  assert.doesNotMatch(promptText, /verification step with no executable or queryable evidence/);
  assert.match(promptText, /synchronous process execution placed in a described critical path/);
  assert.match(promptText, /unvalidated regex output described as being sent to an external API/);
  assert.match(promptText, /There is no target number/);
  assert.doesNotMatch(promptText, /at least \d+|minimum of \d+|target of \d+/i);
});

test('normal Apollo review output cap prevents routine full-prompt output', () => {
  assert.equal(APOLLO_REVIEW_MAX_OUTPUT_TOKENS, 1536);
  assert.equal(APOLLO_DEEPSEEK_REVIEW_MAX_OUTPUT_TOKENS, 8192);
  assert.ok(APOLLO_DEEPSEEK_REVIEW_MAX_OUTPUT_TOKENS > APOLLO_REVIEW_MAX_OUTPUT_TOKENS);
});
