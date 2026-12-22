// ============================================================
// Orbit — Apollo system-prompt tests (Phase 0)
// ============================================================
// Run via: node --test src/apollo/system-prompt.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSystemPrompt } from './system-prompt.js';

const BASE_CONTEXT = {
  activeProject: { slug: 'orbit', name: 'Orbit', path: 'C:/Sivants Projects/orbit', color: '#0EA5E9' },
  queueState: { pending: [], running: [], waiting: [] },
  recentCompletions: [],
  serverStatus: {},
  sandboxState: {},
  runningSessions: [],
  capturedAt: '2026-05-08T23:52:13.332Z',
};

// Verbatim paragraph that must appear in every system prompt (exact string match).
const SUMMARY_ECHO_VERBATIM =
  'Every binding you call returns an envelope with a `summary` field. In every reply that follows a binding call, you MUST echo or paraphrase that summary. The summary describes what actually happened — if you cannot produce one, you did not read the response and must not claim the operation succeeded. Fabricating success without a real summary is the failure mode this rule prevents.';

// ── Summary echo enforcement ───────────────────────────────────────────────

test('output contains verbatim summary echo enforcement paragraph', () => {
  const prompt = buildSystemPrompt(BASE_CONTEXT);
  assert.ok(prompt.includes(SUMMARY_ECHO_VERBATIM), 'verbatim summary-echo paragraph not found');
});

// ── State context header ───────────────────────────────────────────────────

test('output contains Current Orbit State header with capturedAt timestamp', () => {
  const prompt = buildSystemPrompt(BASE_CONTEXT);
  assert.ok(
    prompt.includes('## Current Orbit State (capturedAt: 2026-05-08T23:52:13.332Z)'),
    'capturedAt state header not found'
  );
});

test('capturedAt appears in the state header for a different timestamp', () => {
  const ctx = { ...BASE_CONTEXT, capturedAt: '2025-01-15T10:30:00.000Z' };
  const prompt = buildSystemPrompt(ctx);
  assert.ok(
    prompt.includes('## Current Orbit State (capturedAt: 2025-01-15T10:30:00.000Z)'),
    'capturedAt state header not found for alternate timestamp'
  );
});

// ── capturedAt validation ──────────────────────────────────────────────────

test('throws TypeError when capturedAt is missing', () => {
  const ctx = { ...BASE_CONTEXT, capturedAt: undefined };
  assert.throws(() => buildSystemPrompt(ctx), TypeError);
});

test('throws TypeError when capturedAt is empty string', () => {
  const ctx = { ...BASE_CONTEXT, capturedAt: '' };
  assert.throws(() => buildSystemPrompt(ctx), TypeError);
});

test('throws TypeError when capturedAt is whitespace only', () => {
  const ctx = { ...BASE_CONTEXT, capturedAt: '   ' };
  assert.throws(() => buildSystemPrompt(ctx), TypeError);
});

test('throws TypeError when capturedAt is not a valid ISO string', () => {
  const ctx = { ...BASE_CONTEXT, capturedAt: 'not-a-date' };
  assert.throws(() => buildSystemPrompt(ctx), TypeError);
});

test('throws TypeError when capturedAt is a number', () => {
  const ctx = { ...BASE_CONTEXT, capturedAt: 1234567890 };
  assert.throws(() => buildSystemPrompt(ctx), TypeError);
});

// ── Context is null/undefined ─────────────────────────────────────────────

test('throws when context is null', () => {
  assert.throws(() => buildSystemPrompt(null), TypeError);
});

test('throws when context is undefined', () => {
  assert.throws(() => buildSystemPrompt(undefined), TypeError);
});

// ── Output content checks ─────────────────────────────────────────────────

test('output includes role definition mentioning Apollo and Orbit', () => {
  const prompt = buildSystemPrompt(BASE_CONTEXT);
  assert.ok(prompt.includes('Apollo'), 'Apollo must appear in prompt');
  assert.ok(prompt.includes('Orbit'), 'Orbit must appear in prompt');
});

test('prompt explains the queue-backed recent completion snapshot truthfully', () => {
  const prompt = buildSystemPrompt(BASE_CONTEXT);
  assert.match(prompt, /N most recent queue\s+completion records, ordered by finished time descending/);
  assert.match(prompt, /scoped to that project/);
  assert.match(prompt, /queue-assigned prompt number, title\/description, status, model, finished-at\s+time/);
  assert.match(prompt, /Call `orbit_get_completions` with a\s+higher count/);
  assert.doesNotMatch(prompt, /does not have full prompt text|lacks titles|without titles/i);
});

test('output includes hard limits section', () => {
  const prompt = buildSystemPrompt(BASE_CONTEXT);
  assert.ok(prompt.includes('Hard Limits') || prompt.includes('hard limits') || prompt.includes('cannot'));
});

test('outcome reviews directive requires a concise evidence-based recommendation', () => {
  const prompt = buildSystemPrompt(BASE_CONTEXT);
  assert.match(prompt, /## Outcome Reviews/);
  assert.match(prompt, /In 2 to 4 sentences, clearly explain whether the work was committed and whether it was pushed/);
  assert.match(prompt, /End with exactly one concrete recommendation: `Move to Shipped`, `Retry`, or `Needs Human`\./);
});

test('reachable Sivants Studio prompt advertises only exposed canonical image tool', () => {
  const prompt = buildSystemPrompt({ ...BASE_CONTEXT, isReachable: true });
  assert.ok(prompt.includes('`orbit_image_generate`'), 'canonical image tool missing');
  assert.doesNotMatch(prompt, /is\.(generateImages|generateIconBatch|getCredits|topupCredits|editorKontextEdit|editorInpaint|editorOutpaint|editorRestorePhoto|worldGenStart)/);
});

test('stale stash workflow requires autonomous inventory and tree checks', () => {
  const prompt = buildSystemPrompt(BASE_CONTEXT);
  assert.ok(prompt.includes('Stale stash investigation workflow'), 'stash investigation workflow missing');
  assert.ok(prompt.includes('Inventory first'), 'stash inventory-first instruction missing');
  assert.ok(prompt.includes('Tree check'), 'stash tree-check instruction missing');
  assert.ok(prompt.includes('Do not ask "which stash?" or "pop or drop?"'), 'anti-punt stash instruction missing');
  assert.ok(prompt.includes('Apply Stash'), 'Apply Stash recommendation label missing');
  assert.ok(prompt.includes('manual fallback command'), 'confirmation-card fallback instruction missing');
});

test('output includes active project name when project provided', () => {
  const prompt = buildSystemPrompt(BASE_CONTEXT);
  assert.ok(prompt.includes('Orbit'), 'active project name not found');
  assert.ok(prompt.includes('orbit'), 'active project slug not found');
});

test('output says None for active project when null', () => {
  const ctx = { ...BASE_CONTEXT, activeProject: null };
  const prompt = buildSystemPrompt(ctx);
  assert.ok(prompt.includes('None'), 'expected "None" when no active project');
});
