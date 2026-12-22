// ============================================================
// Phase 1b Verifier — one-off integration check
// ============================================================
// Imports assembleContext and buildSystemPrompt, calls them with
// stub bindings, and asserts the full round-trip succeeds.
// Run via: node scripts/verify-phase-1b.mjs
// Exit 0 on success, 1 on failure.

import { assembleContext } from '../src/apollo/context-assembler.js';
import { buildSystemPrompt } from '../src/apollo/system-prompt.js';

const stubConfig = {
  projects: {
    orbit: {
      path: 'C:/Sivants Projects/orbit',
      display_name: 'Orbit',
      completion_log: 'COMPLETION_LOG.md',
      context_dir: 'context',
      servers: [],
    },
  },
};

const stubs = {
  status: async () => ({
    status: 'ok',
    data: { slug: 'orbit', name: 'Orbit', path: 'C:/Sivants Projects/orbit', color: '#0EA5E9' },
    summary: 'status ok',
  }),
  completions: async () => ({
    status: 'ok',
    data: { showing: 0, entries: [] },
    summary: 'completions ok',
  }),
  queueList: async () => ({
    status: 'ok',
    data: [],
    summary: 'queue ok',
  }),
  serverStatus: async () => ({
    status: 'ok',
    data: [],
    summary: 'servers ok',
  }),
  sandboxStatus: async () => ({
    status: 'ok',
    data: { active: [], all: [] },
    summary: 'sandbox ok',
  }),
};

let failed = false;

try {
  const context = await assembleContext(stubConfig, {
    activeProjectSlug: 'orbit',
    conversationId: 'verify',
    turnId: 't1',
    _bindings: stubs,
  });

  if (!context || typeof context.capturedAt !== 'string') {
    console.error('FAIL: assembleContext returned invalid context (missing capturedAt)');
    failed = true;
  }

  const prompt = buildSystemPrompt(context);

  if (typeof prompt !== 'string' || prompt.length === 0) {
    console.error('FAIL: buildSystemPrompt returned empty or invalid string');
    failed = true;
  }

  if (!failed) {
    console.log('PASS: Phase 1b round-trip verified');
    console.log(`  capturedAt:    ${context.capturedAt}`);
    console.log(`  activeProject: ${context.activeProject?.slug ?? 'null'}`);
    console.log(`  prompt length: ${prompt.length} chars`);
  }
} catch (err) {
  console.error('FAIL: unexpected error during Phase 1b verification');
  console.error(err);
  failed = true;
}

process.exit(failed ? 1 : 0);
