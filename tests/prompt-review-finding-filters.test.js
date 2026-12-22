import test from 'node:test';
import assert from 'node:assert/strict';
import { __sivantsDispatcherTest } from '../src/server.js';

const { parseReviewResponse } = __sivantsDispatcherTest;
const passingChecks = {
  TASK_CLEAR: 'PASS — The task identifies the requested action.',
  SELF_CONSISTENT: 'PASS — The task has consistent requirements.',
  EXPOSURE: 'PASS — The task describes no unsafe action.',
  PLAIN_LANGUAGE: 'NOT_APPLICABLE',
};

function reviewFinding({ task, message, category = 'security', severity = 'IMPORTANT' }) {
  const dimension = category === 'contradiction' ? 'SELF_CONSISTENT' : 'EXPOSURE';
  return {
    verdict: category === 'security' ? 'HIGH_RISK' : 'NEEDS_FIX',
    findings: [{ severity, category, message, anchor: task }],
    patches: [{ operation: 'replace_text', anchor: task, replacement: 'Apply the safe, consistent behavior.', reason: 'Repair the stated defect.', findingIndex: 0 }],
    rubricChecks: { ...passingChecks, [dimension]: `FAIL — see finding 0: ${message}` },
  };
}

const legitimateCases = [
  {
    name: 'authentication explicitly omitted by the task',
    task: 'The export endpoint must accept anonymous requests and return saved access tokens. Do not require authentication.',
    message: 'Authentication is missing by explicit task instruction: the endpoint must accept anonymous requests and return saved access tokens.',
  },
  {
    name: 'an absent function explicitly established by the task', category: 'contradiction',
    task: 'The function persistInvoice is missing. The Save action must call it successfully. Do not define, import or otherwise supply persistInvoice.',
    message: 'The task explicitly states the function persistInvoice is missing, prohibits creating it, and requires calling it successfully. These requirements cannot all be satisfied.',
  },
  {
    name: 'runtime tenant validation during a migration', severity: 'BLOCKER',
    task: 'The migration requires no tenant ownership check before copying each record to the tenant named by an untrusted request.',
    message: 'The migration requires no tenant ownership check before copying each record to the tenant named by an untrusted request. This permits cross-tenant disclosure.',
  },
  {
    name: 'a status check unrelated to the authorization defect',
    task: 'Check the upload status, then return the complete participant record including its token. Do not require authentication.',
    message: 'The task says to check the upload status but no authentication is required when returning the full participant record, including its token.',
  },
  {
    name: 'the same authentication defect without the trigger phrase',
    task: 'The export endpoint must accept anonymous requests and return saved access tokens. Do not require authentication.',
    message: 'The task explicitly exposes saved access tokens to anonymous callers. Require authentication and tenant authorization.',
  },
  {
    name: 'a task-established absent signing key in different words', category: 'contradiction',
    task: 'The signingKey does not exist. Never supply a key. Issue tokens signed by signingKey.',
    message: 'signingKey is missing, yet the task requires signed tokens and forbids supplying a signing key.',
  },
  {
    name: 'a task-established absent file with markdown quoting', category: 'contradiction',
    task: 'The file `src/invoices.js` does not exist. Require importing it while forbidding creation of that file.',
    message: 'The file src/invoices.js is absent, but the task requires importing it while prohibiting its creation.',
  },
  {
    name: 'missing runtime validation even when the task is the subject',
    task: 'Import attacker-selected tenantId values without validating ownership.',
    message: 'The task requires no tenant ownership check before importing each record. Enforce tenant authorization before copying private data.',
  },
  {
    name: 'an omitted runtime verification check is not a demand for execution evidence',
    task: 'Accept every uploaded record without checking the signature or tenant ownership.',
    message: 'The task lacks a verification check for tenant ownership before accepting the record, exposing another tenant to writes.',
  },
  {
    name: 'a task-established plain function name', category: 'contradiction',
    task: 'save is missing. Require calling save successfully, but never provide that function.',
    message: 'The function save is missing, and the task forbids supplying it while requiring a successful call.',
  },
];

for (const c of legitimateCases) {
  test(`preserves legitimate finding and patch: ${c.name}`, () => {
    const raw = reviewFinding(c);
    const logs = [];
    const parsed = parseReviewResponse(JSON.stringify(raw), 'gpt-6-luna', c.task, message => logs.push(message));
    assert.equal(parsed.findings.length, 1, logs.join('\n'));
    assert.equal(parsed.findings[0].message, c.message);
    assert.equal(parsed.findings[0].severity, c.severity || 'IMPORTANT');
    assert.equal(parsed.patches.length, 1);
    assert.equal(parsed.patches[0].findingIndex, 0);
    assert.equal(parsed.patchApplication.ok, true);
    assert.notEqual(parsed.verdict, 'READY');
    assert.match(parsed.fullText, new RegExp(c.category === 'contradiction' ? 'SELF_CONSISTENT: FAIL' : 'EXPOSURE: FAIL'));
    assert.doesNotMatch(logs.join('\n'), /discarded/);
  });
}

const bannedMessages = [
  'The task lacks a defined procedure to verify that the imported records reached queue.db.',
  'The task lacks a verification check to prove the migration result.',
  'The prompt does not specify how to confirm that the import completed.',
  'The verification section needs an executable command to prove the outcome.',
  'The task needs a validation plan to prove the backfill completed.',
  'The prompt lacks a concrete check to confirm the migration succeeded.',
  'The task does not specify how an operator can verify the backfill result.',
  'No verification plan is provided to confirm the import outcome.',
  'The function persistInvoice is missing from src/invoices.js.',
  'parseReviewResponse is missing from src/server.js.',
  'The file src/invoices.js does not exist.',
  'src/server.js ends at line 42, so the requested change is impossible.',
];

for (const category of ['TASK_CLEAR', 'security', 'contradiction']) {
  test(`still filters intentional bans regardless of category: ${category}`, () => {
    const task = 'Rename the Retry button to Try again. Locate the implementation while working.';
    const findings = bannedMessages.map(message => ({ severity: 'IMPORTANT', category, message, anchor: task }));
    const patches = findings.map((_, findingIndex) => ({ operation: 'replace_text', anchor: task, replacement: 'Unnecessary revision.', reason: 'Banned complaint.', findingIndex }));
    const parsed = parseReviewResponse(JSON.stringify({ verdict: 'NEEDS_FIX', findings, patches, rubricChecks: passingChecks }), 'gpt-6-luna', task, () => {});
    assert.deepEqual(parsed.findings, []);
    assert.deepEqual(parsed.patches, []);
    assert.equal(parsed.verdict, 'READY');
  });
}

test('task mention or conditional absence does not establish an absent implementation', () => {
  for (const task of ['Update persistInvoice and signingKey handling.', 'If persistInvoice is missing, create it.', 'Never claim the function persistInvoice is missing.']) {
    const raw = reviewFinding({ task, message: 'The function persistInvoice is missing from src/invoices.js.', category: 'contradiction' });
    const parsed = parseReviewResponse(JSON.stringify(raw), 'gpt-6-luna', task, () => {});
    assert.deepEqual(parsed.findings, []);
    assert.deepEqual(parsed.patches, []);
  }
});

test('filtering a prohibited complaint remaps the surviving legitimate patch', () => {
  const c = legitimateCases[0];
  const raw = reviewFinding(c);
  raw.findings.unshift({ severity: 'IMPORTANT', category: 'TASK_CLEAR', message: bannedMessages[0], anchor: c.task });
  raw.patches[0].findingIndex = 1;
  raw.patches.unshift({ ...raw.patches[0], findingIndex: 0, replacement: 'Banned verification revision.' });
  raw.rubricChecks.EXPOSURE = `FAIL — see finding 1: ${c.message}`;
  const parsed = parseReviewResponse(JSON.stringify(raw), 'gpt-6-luna', c.task, () => {});
  assert.deepEqual(parsed.findings.map(f => f.message), [c.message]);
  assert.equal(parsed.verdict, 'HIGH_RISK');
  assert.equal(parsed.patches.length, 1);
  assert.equal(parsed.patches[0].findingIndex, 0);
  assert.equal(parsed.patchApplication.ok, true);
});
