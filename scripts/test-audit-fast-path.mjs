import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { initQueue, getDb } from '../src/queue.js';
import { detectAndInsertAuditFast, handleAuditCompletion } from '../src/audit-auto-queue.js';

const projectSlug = '__audit_fast_path_test__';
const auditNumber = '999999';
const relAuditPath = `context/audits/audit-${auditNumber}-fast-path-test.md`;
const sessionResult = `Audit complete. See ${relAuditPath} for full results.`;
const projectPath = join(tmpdir(), `orbit-audit-fast-path-${Date.now()}`);
const auditPath = join(projectPath, relAuditPath);
const projectConfig = { path: projectPath, completion_log: 'COMPLETION_LOG.md' };
const events = [];
const provenance = { origin: 'commissioned', disposition: 'pending' };

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function auditMarkdown(fixPrompt) {
  return `# Audit #${auditNumber} - Fast Path Test
**Date:** 2026-05-21
**Status:** Read-only diagnostic

## Root Cause
Test content.

## Ready-to-Queue Fix Prompt

\`\`\`prompt
${fixPrompt}
\`\`\`
`;
}

function cleanup() {
  try {
    getDb().prepare('DELETE FROM audits WHERE project_slug = ? AND audit_number = ?').run(projectSlug, auditNumber);
  } catch {}
  try { rmSync(projectPath, { recursive: true, force: true }); } catch {}
}

await initQueue();
cleanup();
mkdirSync(join(projectPath, 'context', 'audits'), { recursive: true });
writeFileSync(join(projectPath, 'COMPLETION_LOG.md'), '## PROMPT #2318\n', 'utf8');

const log = () => {};
const broadcastDeployEvent = (event) => events.push({ ...event, at: Date.now() });

try {
  writeFileSync(auditPath, auditMarkdown('[Orbit] Prompt #NEXT - raw fast path\ncomplexity: low'), 'utf8');
  const fastResult = detectAndInsertAuditFast(projectSlug, sessionResult, projectConfig, { log, broadcastDeployEvent, ...provenance });
  assert(fastResult?.inserted, 'fast path did not insert an available audit file');

  const rowAfterFast = getDb().prepare(
    'SELECT extracted_fix_prompt FROM audits WHERE project_slug = ? AND audit_number = ?',
  ).get(projectSlug, auditNumber);
  assert(rowAfterFast?.extracted_fix_prompt?.includes('raw fast path'), 'raw fix prompt was not inserted');

  writeFileSync(auditPath, auditMarkdown('[Orbit] Prompt #NEXT - raw concurrent\ncomplexity: low'), 'utf8');
  getDb().prepare('DELETE FROM audits WHERE project_slug = ? AND audit_number = ?').run(projectSlug, auditNumber);
  events.length = 0;

  const callGeminiApi = async () => {
    await new Promise(resolve => setTimeout(resolve, 25));
    return { candidates: [{ content: { parts: [{ text: '[Orbit] Prompt #2319 - Apollo refined\ncomplexity: low' }] } }] };
  };

  await Promise.all([
    detectAndInsertAuditFast(projectSlug, sessionResult, projectConfig, { log, broadcastDeployEvent, ...provenance }),
    handleAuditCompletion(projectSlug, '', sessionResult, projectConfig, {
      log,
      callSivants: callGeminiApi,
      broadcastDeployEvent,
      commitAuditFileFn: async () => null,
      ...provenance,
    }),
  ]);

  const finalRow = getDb().prepare(
    'SELECT extracted_fix_prompt FROM audits WHERE project_slug = ? AND audit_number = ?',
  ).get(projectSlug, auditNumber);
  assert(finalRow?.extracted_fix_prompt?.includes('Apollo refined'), 'Apollo refinement was not persisted');
  const auditEvents = events.filter(event => event.type === 'audit-updated').sort((a, b) => a.at - b.at);
  for (let i = 1; i < auditEvents.length; i++) {
    assert(auditEvents[i].at - auditEvents[i - 1].at >= 500, 'audit-updated broadcast was duplicated within 500ms');
  }

  console.log('audit fast-path verification passed');
} finally {
  cleanup();
}
