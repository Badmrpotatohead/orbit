#!/usr/bin/env node
// Assert the Security campaign lifecycle against an explicitly isolated
// security-sweep harness. This script never chooses a default or production
// URL and refuses to run without the fixture advancement endpoint.
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = String(process.argv.find((arg) => arg.startsWith('--url='))?.slice(6) || process.env.ORBIT_SECURITY_SWEEP_URL || '').replace(/\/$/, '');
if (!base) throw new Error('Pass --url=http://127.0.0.1:<port> or ORBIT_SECURITY_SWEEP_URL.');
if (!new URL(base).hostname.match(/^(127\.0\.0\.1|localhost|\[::1\])$/)) throw new Error('Campaign evidence requires a loopback harness URL.');

const evidenceRoot = resolve(join(fileURLToPath(new URL('.', import.meta.url)), '..', 'context', 'audits', 'security-20260912-resumed', 'sweep'));
const calls = [];
async function request(path, options = {}) {
  const method = options.method || 'GET';
  calls.push(`${method} ${path}`);
  const response = await fetch(`${base}${path}`, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const contentType = response.headers.get('content-type') || '';
  const body = contentType.includes('text/') ? await response.text() : await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${method} ${path} failed (${response.status}): ${body?.error || body?.message || body}`);
  return body;
}
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const waitFor = async (read, predicate, label, timeoutMs = 20_000) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await read();
    if (predicate(value)) return value;
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  }
  throw new Error(`Timed out waiting for ${label}.`);
};

const dashboard = await request('/api/security/dashboard');
const latestRun = dashboard.runs.find((run) => run.status === 'completed');
assert(latestRun?.baselineId, 'A completed baseline run is required.');
const project = latestRun.projects?.[0];
assert(project, 'The completed fixture run has no project.');
const checklistBefore = await request(`/api/security/checklist?baselineId=${encodeURIComponent(latestRun.baselineId)}&project=${encodeURIComponent(project)}`);
assert(Array.isArray(checklistBefore.controls) && checklistBefore.controls.length > 0, 'Checklist catalog did not load.');
const control = checklistBefore.controls[0];
const savedAssessment = await request('/api/security/checklist/assessments', {
  method: 'POST',
  body: JSON.stringify({ baselineId: latestRun.baselineId, project, controlId: control.controlId, status: 'needs-work', evidence: 'Fixture reviewer record: inspect the selected control manually.', expectedVersion: control.assessment?.version ?? 0 }),
});
assert(savedAssessment.assessment?.status === 'needs-work', 'Checklist assessment was not saved.');
const checklistAfter = await request(`/api/security/checklist?baselineId=${encodeURIComponent(latestRun.baselineId)}&project=${encodeURIComponent(project)}`);
const refreshedControl = checklistAfter.controls.find((row) => row.controlId === control.controlId);
assert(refreshedControl?.assessment?.status === 'needs-work' && refreshedControl.assessment?.evidence, 'Checklist assessment did not survive refresh.');

let plan = dashboard.plans.find((candidate) => candidate.runId === latestRun.id && candidate.status !== 'completed');
if (!plan) plan = (await request('/api/security/plans', { method: 'POST', body: JSON.stringify({ runId: latestRun.id }) })).plan;
if (plan.status !== 'campaign') plan = (await request(`/api/security/plans/${encodeURIComponent(plan.id)}/start`, { method: 'POST' })).plan;
const steps = plan.steps || plan.phases?.flatMap((phase) => phase.steps || []) || [];
const codeStep = steps.find((step) => step.kind === 'secret-code' || (step.kind === 'secret' && step.requiresRotation));
assert(codeStep?.n, 'A secret code step is required for campaign acceptance.');
const previewed = await request(`/api/security/plans/${encodeURIComponent(plan.id)}/steps/${codeStep.n}/preview`, { method: 'POST', body: '{}' });
const fixPreview = previewed.fix;
assert(fixPreview?.id && fixPreview.previewHash, 'Campaign preview did not return an approval hash.');
assert(fixPreview.preview?.before && !fixPreview.preview.before.includes('ghp_'), 'Fixture preview exposed the synthetic credential.');
const approved = await request(`/api/security/plans/${encodeURIComponent(plan.id)}/steps/${codeStep.n}/approve`, { method: 'POST', body: JSON.stringify({ previewHash: fixPreview.previewHash }) });
const approvedFix = approved.fix || (await request(`/api/security/plans/${encodeURIComponent(plan.id)}/steps/${codeStep.n}`)).fix;
assert(['queued', 'pending', 'running', 'shipping'].includes(String(approvedFix?.status || '').toLowerCase()), `Unexpected approved status: ${approvedFix?.status}`);
assert(approvedFix?.queueId, 'Approved campaign step did not retain its queue binding.');

const advanced = await request('/__fixture__/advance-queue', { method: 'POST', body: JSON.stringify({ rowId: approvedFix.queueId }) });
assert(advanced.simulated === true && advanced.sourceUpdated === true && advanced.verdict === 'shipped', 'Fixture queue advancement was not explicit and simulated.');
const shipped = await waitFor(
  () => request(`/api/security/plans/${encodeURIComponent(plan.id)}/steps/${codeStep.n}`),
  (value) => ['shipped', 'rotation_needed', 'verification_failed', 'verification_needed', 'confirmed'].includes(String(value.fix?.status || '').toLowerCase()),
  'shipped fixture receipt',
);
assert(shipped.fix?.status === 'shipped', `Expected shipped before verification, got ${shipped.fix?.status}.`);
const verification = await request(`/api/security/plans/${encodeURIComponent(plan.id)}/steps/${codeStep.n}/verify`, { method: 'POST', body: '{}' });
assert(verification.run?.id, 'Campaign verification did not start a run.');
const rotationStep = (await request(`/api/security/plans/${encodeURIComponent(plan.id)}`)).plan.steps.find((step) => step.kind === 'rotation' || step.userAction === 'confirm-rotation');
assert(rotationStep?.n, 'Campaign did not expose a separate rotation step.');
const rotationReady = await waitFor(
  () => request(`/api/security/plans/${encodeURIComponent(plan.id)}/steps/${rotationStep.n}`),
  (value) => ['rotation_needed', 'confirmed'].includes(String(value.step?.status || '').toLowerCase()) || value.finding?.codeVerified === true,
  'code verification before rotation',
);
assert(rotationReady.finding?.codeVerified === true || rotationReady.step?.status === 'rotation_needed', 'Code verification did not produce a rotation gate.');
const rotated = await request(`/api/security/plans/${encodeURIComponent(plan.id)}/steps/${rotationStep.n}/rotation`, { method: 'POST', body: '{}' });
assert(rotated.finding?.rotationConfirmed === true, 'User rotation confirmation was not recorded.');
const confirmed = await waitFor(
  () => request(`/api/security/plans/${encodeURIComponent(plan.id)}`),
  (value) => value.plan?.steps?.some((step) => Number(step.n) === Number(rotationStep.n) && step.status === 'confirmed'),
  'confirmed campaign lifecycle',
);

const evidence = {
  generatedAt: new Date().toISOString(),
  harness: { url: base, fixtureQueueAdvance: true, provenance: 'isolated synthetic project; source removal and shipped receipt were simulated by the opt-in harness endpoint; no production runner or queue dispatch.' },
  run: { id: latestRun.id, status: latestRun.status, baselineId: latestRun.baselineId, project },
  checklist: { controlId: control.controlId, savedStatus: savedAssessment.assessment.status, refreshedStatus: refreshedControl.assessment.status, assessmentVersion: refreshedControl.assessment.version },
  campaign: { planId: plan.id, codeStep: codeStep.n, previewHash: fixPreview.previewHash, previewMasked: true, queueId: approvedFix.queueId, shippedStatus: shipped.fix.status, verificationRunId: verification.run.id, rotationStep: rotationStep.n, rotationConfirmed: rotated.finding.rotationConfirmed, finalPlanStatus: confirmed.plan.status, finalRotationStatus: confirmed.plan.steps.find((step) => Number(step.n) === Number(rotationStep.n))?.status },
  requests: calls,
};
await mkdir(evidenceRoot, { recursive: true });
await writeFile(join(evidenceRoot, 'campaign-workflow.json'), `${JSON.stringify(evidence, null, 2)}\n`);
await writeFile(join(evidenceRoot, 'campaign-workflow.md'), `# Security campaign acceptance\n\n- Fixture provenance: **explicit simulated queue receipt and source update** in an isolated harness; no production dispatch.\n- Run: \`${latestRun.id}\` (${latestRun.status}), baseline \`${latestRun.baselineId}\`.\n- Checklist: ${control.controlId} saved as **Needs work** and remained present after reload (version ${refreshedControl.assessment.version}).\n- Campaign: preview → approval hash → queue ${approvedFix.queueId} → simulated shipped receipt → verification run ${verification.run.id} → user rotation → **${evidence.campaign.finalRotationStatus}**.\n- The preview assertion confirmed the synthetic credential did not appear in returned source context.\n\nThe JSON file contains the exact requests and server DTO assertions.\n`);
console.log(JSON.stringify({ ok: true, evidence: join(evidenceRoot, 'campaign-workflow.json'), planId: plan.id, codeStep: codeStep.n, rotationStep: rotationStep.n, finalRotationStatus: evidence.campaign.finalRotationStatus }, null, 2));
