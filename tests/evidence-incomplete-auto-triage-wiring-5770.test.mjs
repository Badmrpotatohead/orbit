import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const queue = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
const pipeline = readFileSync(new URL('../orbit-mobile/src/components/Pipeline.tsx', import.meta.url), 'utf8');
const completionEvidence = readFileSync(new URL('../orbit-mobile/src/components/mobile/CompletionEvidence.tsx', import.meta.url), 'utf8');
const mobileApi = readFileSync(new URL('../orbit-mobile/src/services/api.ts', import.meta.url), 'utf8');

test('#5770 evidence-incomplete triage runs on status entry and a recurring schedule', () => {
  assert.match(server, /_runEvidenceIncompleteAutoTriage\(row\.id, 'status-entry'\)/);
  assert.match(server, /_armEvidenceIncompleteRecheck\(afterRow, \{ runAutoTriage: true \}\)/);
  assert.match(server, /_runEvidenceIncompleteAutoTriage\(row\.id, 'scheduled'\)/);
  assert.match(server, /_runEvidenceIncompleteAutoTriage\(rowId, 'publish-confirmed-fallback'\)/);
  assert.match(server, /fallbackDelayMs = EVIDENCE_INCOMPLETE_RECHECK_BACKOFF_MS\[0\]/);
  assert.match(server, /reason: 'awaiting-remote-publish-confirmation'/);
  assert.match(server, /5 \* 60_000/);
});

// #8582 — the attribution judgment is a needs-you agent work item, not a model
// call; a no/unsure answer from the agent still continues to the frontier offer.
test('#5770 attribution is a needs-you agent work item and a no/unsure answer continues to frontier', () => {
  assert.match(server, /kind: 'apollo_evidence_triage'/);
  assert.match(server, /needsYou: true/);
  assert.doesNotMatch(server, /callSivants\('apollo_evidence_triage'/);
  assert.match(server, /answer\.answer !== 'yes'\) return _queueFrontierEvidenceTriage/);
  assert.match(server, /headline: 'Escalated for deep review'/);
});

test('#5770 salvage history writing is guarded by an explicit human-confirmed route', () => {
  const routeStart = server.indexOf("app.post('/api/queue/:id/approve-triage-salvage'");
  const nextRoute = server.indexOf("app.post('/api/queue/:id/resolve-reported'", routeStart);
  assert.ok(routeStart > 0 && nextRoute > routeStart);
  const route = server.slice(routeStart, nextRoute);
  assert.match(route, /req\.body\?\.confirm !== true/);
  assert.match(route, /operateBindings\.gitAddCommitPush/);
  assert.match(route, /paths: files/);
  assert.match(route, /workingDiffHash !== recommendation\.workingDiffHash/);

  const automaticTier = server.slice(
    server.indexOf('async function _runEvidenceIncompleteAutoTriage'),
    server.indexOf('async function _apolloFileFingerprint'),
  );
  assert.match(automaticTier, /_autoSalvageWholeFiles/);
  assert.match(server, /evaluateWholeFileAutoSalvage/);
  assert.match(server, /pipeline-auto-salvage/);
});

test('#5770 every tier has durable audit storage and the PWA shows active and resolved history', () => {
  assert.match(queue, /CREATE TABLE IF NOT EXISTS prompt_evidence_triage_audit/);
  assert.match(queue, /export function recordEvidenceIncompleteTriageAudit/);
  assert.match(server, /_recordEvidenceTriageDecision\(row, 1/);
  assert.match(server, /_recordEvidenceTriageDecision\(\s*row,\s*2/s);
  assert.match(server, /_recordEvidenceTriageDecision\(\s*refreshed,\s*3/s);
  assert.match(pipeline, /data-orbit-evidence-triage-history/);
  assert.match(completionEvidence, /data-orbit-resolved-triage-history/);
});

test('#5770 PWA exposes Apollo recommendation, deep-review state, and one-click approval', () => {
  assert.match(pipeline, /Apollo: salvageable — commit these/);
  assert.match(pipeline, /Approve salvage commit/);
  assert.match(pipeline, /Escalated for deep review/);
  assert.match(mobileApi, /approveTriageSalvage/);
  assert.match(mobileApi, /approve-triage-salvage/);
});
