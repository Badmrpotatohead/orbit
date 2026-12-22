import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildPresenceCheckInput,
  buildSemanticDiffInput,
  createVerificationTrimAuditLogger,
  estimateInputTokens,
  extractImportDependencyHeaders,
  normalizeApiUsageCallType,
  SEMANTIC_DIFF_SYSTEM_PROMPT,
} from '../src/verification-input-trim.js';
import { isPromptCommitSubject, normalizeSemanticDiffMatch, PROMPT_NUM_RE, PROMPT_TITLE_IDENTITY_RE, resolveSemanticDiffCommitRange } from '../src/semantic-diff-helpers.js';
import { _summarizeUserApiUsageForSettings } from '../src/routes/devtools.js';
import { DEFAULT_API_PRICING } from '../src/config.js';
import { orbitDir, verificationTrimAuditPath } from '../src/paths.js';

const highSeverityCatchCases = [
  ['deleted exported route', 'src/server.js', 'export function mountBillingRoutes(app) {', '-export function mountBillingRoutes(app) {'],
  ['dropped auth middleware', 'src/auth.js', 'export function requireLocalhost(req, res, next) {', '-export function requireLocalhost(req, res, next) {'],
  ['removed schema validator', 'src/schema.js', 'export const validateCompletionEntry = (entry) => {', '-export const validateCompletionEntry = (entry) => {'],
  ['bypassed spend gate', 'src/spend.js', 'export async function enforceSpendGate(payload) {', '-export async function enforceSpendGate(payload) {'],
  ['deleted queue finalizer', 'src/queue.js', 'export function finalizePromptRun(row) {', '-export function finalizePromptRun(row) {'],
  ['removed JSON parse guard', 'src/parser.js', 'export function parseCompletionReport(text) {', '-export function parseCompletionReport(text) {'],
  ['dropped audit write', 'src/audit.js', 'export async function appendAuditEntry(entry) {', '-export async function appendAuditEntry(entry) {'],
  ['removed websocket heartbeat', 'src/ws.js', 'export function attachHeartbeat(ws) {', '-export function attachHeartbeat(ws) {'],
  ['disabled file lock guard', 'src/file-locks.js', 'export function checkFileLockViolations(files) {', '-export function checkFileLockViolations(files) {'],
  ['removed prompt number reservation', 'src/prompt-numbering.js', 'export function reservePromptNumberOnConfig(config) {', '-export function reservePromptNumberOnConfig(config) {'],
];

test('semantic_diff trimmed regression suite preserves ten high-severity catch signals', () => {
  for (const [title, file, signature, deletion] of highSeverityCatchCases) {
    const symbol = signature.match(/\b(function|const)\s+([A-Za-z0-9_$]+)/)?.[2];
    const diff = [
      `diff --git a/${file} b/${file}`,
      'index 1111111..2222222 100644',
      `--- a/${file}`,
      `+++ b/${file}`,
      '@@ -1,7 +1,7 @@',
      " import { log } from './logger.js';",
      " import { requireLocalhost } from './auth.js';",
      deletion,
      '+// removed by mistake',
      '   return true;',
      ' }',
    ].join('\n');
    const headers = extractImportDependencyHeaders(`import { ${symbol} } from './${symbol}.js';\n${signature}\n  return true;\n}`, new Set([symbol]));
    const trimmed = buildSemanticDiffInput({
      promptDescription: `Fix ${title}`,
      completionNotes: `High severity check should catch ${symbol}`,
      diffOutput: diff,
      fileHeadersByPath: new Map([[file, headers]]),
      targetTokenCap: 3000,
    });

    assert.equal(detectHighSeverity(diff, symbol), detectHighSeverity(trimmed.text, symbol), title);
    assert.ok(estimateInputTokens(trimmed.text) <= 3000, title);
    assert.match(trimmed.systemPrompt, /Return JSON only/);
    assert.match(trimmed.systemPrompt, /full\|partial\|mismatch\|unreadable/);
  }
});

test('semantic_diff keeps the output contract outside the capped diff and notes', () => {
  const diffOutput = `diff --git a/src/large.js b/src/large.js\n${'+large change\n'.repeat(4000)}`;
  const built = buildSemanticDiffInput({
    promptDescription: 'Update the large module safely',
    completionNotes: 'Completed the requested change.',
    diffOutput,
    targetTokenCap: 3000,
  });
  const prompt = `${built.systemPrompt}\n${built.text}`;

  assert.ok(estimateInputTokens(built.text) <= 3000);
  assert.equal(built.systemPrompt, SEMANTIC_DIFF_SYSTEM_PROMPT);
  assert.match(prompt, /full\|partial\|mismatch\|unreadable/);
  assert.match(prompt, /Return JSON only/);
  assert.doesNotMatch(built.text, /Return JSON only/);
});

test('semantic_diff maps unknown match values to unreadable', () => {
  for (const value of ['unknown', 'FULLY', '', null, undefined, 7]) {
    assert.equal(normalizeSemanticDiffMatch(value), 'unreadable');
  }
  for (const value of ['full', 'partial', 'mismatch', 'unreadable']) {
    assert.equal(normalizeSemanticDiffMatch(value), value);
  }
});

test('prompt title matchers recognize an em dash separator', () => {
  const title = '[Orbit] Prompt #8095 — Semantic diff review';
  assert.equal(title.match(PROMPT_NUM_RE)?.[1], '8095');
  assert.equal(title.match(PROMPT_NUM_RE)?.[2], 'Semantic diff review');
  assert.equal(title.replace(PROMPT_TITLE_IDENTITY_RE, '').trim(), 'Semantic diff review');
  assert.equal(isPromptCommitSubject('[Orbit] Prompt #8095 — Semantic diff review', '8095'), true);
  assert.equal(isPromptCommitSubject('[Orbit] Prompt #8095a — Another task', '8095'), false);
});

test('semantic_diff selects the prompt commit instead of a merge-from-master commit', () => {
  const range = resolveSemanticDiffCommitRange({
    commitHash: 'merge-hash',
    promptNumber: '8095',
    parents: ['merge-hash', 'run-parent', 'master-parent'],
    commits: [
      { hash: 'later-prompt', subject: '[Orbit] Prompt #8095a — Neighbor prompt' },
      { hash: 'task-commit', subject: '[Orbit] Prompt #8095 — Semantic diff review' },
    ],
  });
  assert.deepEqual(range, {
    base: 'task-commit^1',
    target: 'task-commit',
    semanticCommitHash: 'task-commit',
    resolvedPromptCommit: true,
  });
  assert.deepEqual(resolveSemanticDiffCommitRange({ commitHash: 'plain-commit', promptNumber: '8095' }), {
    base: 'plain-commit~1',
    target: 'plain-commit',
    semanticCommitHash: 'plain-commit',
    resolvedPromptCommit: false,
  });
});

test('presence_check trimmed input sends signatures, not file bodies, under cap', () => {
  const content = [
    "import { verifyToken } from './auth.js';",
    "import { recordAudit } from './audit.js';",
    '',
    'export async function verifyTokenAndRecordAudit(req) {',
    '  const token = req.headers.authorization;',
    "  const repeated = 'body text '.repeat(2000);",
    '  await recordAudit(repeated);',
    '  return verifyToken(token);',
    '}',
  ].join('\n');

  const result = buildPresenceCheckInput({
    promptNumber: '4042',
    notes: 'Added verifyTokenAndRecordAudit in src/auth-flow.js and recordAudit wiring.',
    fileContents: [{ rel: 'src/auth-flow.js', content }],
    hunkByRelPath: new Map([['src/auth-flow.js', '@@ -1,5 +1,7 @@\n+export async function verifyTokenAndRecordAudit(req) {']]),
    targetTokenCap: 4000,
  });

  assert.ok(estimateInputTokens(result.text) <= 4000);
  assert.match(result.text, /export async function verifyTokenAndRecordAudit/);
  assert.doesNotMatch(result.text, /body text/);
  assert.match(result.text, /Return JSON: \{ "verified": \["item"\]/);
});

test('verification trim audit logger flushes asynchronously with stall metrics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orbit-trim-audit-'));
  const auditPath = join(dir, 'audit-input-trim.md');
  const logger = createVerificationTrimAuditLogger({ auditPath, flushDelayMs: 5 });
  logger.record({
    callType: 'semantic_diff',
    mode: 'trimmed',
    tokens: 1200,
    cap: 3000,
    diffHunkLines: 20,
    boilerplateLines: 6,
    headersIncluded: 2,
  });
  assert.equal(logger.size(), 1);
  await logger.flush();
  const text = await readFile(auditPath, 'utf8');
  assert.match(text, /semantic_diff mode=trimmed/);
  assert.match(text, /event_loop_lag_ms=/);
  assert.match(text, /flush_ms=/);
  await rm(dir, { recursive: true, force: true });
});

test('verification trim audit is wired to Orbit runtime data instead of the source checkout', async () => {
  assert.equal(verificationTrimAuditPath, join(orbitDir, 'audit-input-trim.md'));
  const serverSource = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const loggerWiring = serverSource.slice(
    serverSource.indexOf('const verificationTrimAuditLogger'),
    serverSource.indexOf('const verificationTrimGuardrail'),
  );
  assert.match(loggerWiring, /auditPath:\s*verificationTrimAuditPath/);
  assert.doesNotMatch(loggerWiring, /context.*audits.*audit-input-trim/);
});

test('api usage call type normalization merges apollo-chat into apollo_chat', () => {
  assert.equal(normalizeApiUsageCallType('apollo-chat'), 'apollo_chat');
  const now = Date.now();
  const summary = _summarizeUserApiUsageForSettings([
    { ts: now, provider: 'google', model: 'gemini-3.1-flash-lite', call_type: 'apollo-chat', prompt_tokens: 100, completion_tokens: 10, billing_source: 'sivants' },
    { ts: now, provider: 'google', model: 'gemini-3.1-flash-lite', call_type: 'apollo_chat', prompt_tokens: 200, completion_tokens: 20, billing_source: 'sivants' },
  ], DEFAULT_API_PRICING, 7, now - 1000, now + 1000);
  assert.equal(summary.by_call_type_model.length, 1);
  assert.equal(summary.by_call_type_model[0].call_type, 'apollo_chat');
  assert.equal(summary.by_call_type_model[0].calls, 2);
});

function detectHighSeverity(text, symbol) {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^-\\s*export\\s+(function|const)\\s+${escaped}\\b`, 'm').test(text) ? 'flagged' : 'clean';
}
