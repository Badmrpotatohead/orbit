import test from 'node:test';
import assert from 'node:assert/strict';
import { checkSecurityVisualSummary } from '../scripts/check-security-sweep-visual.mjs';

function summary(overrides = {}) {
  return {
    latestRun: { scope: 'full', checkedSurfaceIds: ['security.overview', 'security.confirm'] },
    surfaces: [
      { id: 'security.overview', status: 'match', runEvidence: { design: 'overview.design.png' } },
      { id: 'security.confirm', status: 'match', runEvidence: { design: 'confirm.design.png' } },
    ],
    ...overrides,
  };
}

test('visual gate passes authored references and ignores reference-less setup surfaces', () => {
  const result = checkSecurityVisualSummary(summary(), ['security.overview', 'security.confirm']);
  assert.deepEqual(result, { ok: true, failures: [] });
});

function adjudicatedDiff(decisions = ['out'], overrides = {}) {
  return {
    id: 'security.overview',
    status: 'diff',
    evidenceLayers: { vlm: { status: 'judged' } },
    vlm: { driftVerdict: 'match', items: [] },
    actionableCount: decisions.length,
    items: decisions.map((decision, index) => ({
      sev: 'med',
      title: `finding ${index + 1}`,
      ...(decision === undefined ? {} : { vlmDecision: { decision } }),
    })),
    ...overrides,
  };
}

test('visual gate accepts a raw diff when every actionable finding is explicitly adjudicated out', () => {
  const result = checkSecurityVisualSummary(summary({
    surfaces: [
      { id: 'security.overview', status: 'diff', runEvidence: { design: 'overview.design.png' } },
      { id: 'security.confirm', status: 'match', runEvidence: { design: 'confirm.design.png' } },
    ],
  }), ['security.overview', 'security.confirm'], null, {
    'security.overview': adjudicatedDiff(['out', 'out']),
  });
  assert.deepEqual(result, { ok: true, failures: [] });
});

test('visual gate rejects an in-scope or undecided actionable finding', () => {
  const diffSummary = summary({
    surfaces: [
      { id: 'security.overview', status: 'diff', runEvidence: { design: 'overview.design.png' } },
      { id: 'security.confirm', status: 'match', runEvidence: { design: 'confirm.design.png' } },
    ],
  });
  const inScope = checkSecurityVisualSummary(diffSummary, ['security.overview', 'security.confirm'], null, {
    'security.overview': adjudicatedDiff(['out', 'in']),
  });
  assert.equal(inScope.ok, false);
  assert.match(inScope.failures[0], /security\.overview.*finding 2.*decision in/);

  const undecided = checkSecurityVisualSummary(diffSummary, ['security.overview', 'security.confirm'], null, {
    'security.overview': adjudicatedDiff(['out', undefined]),
  });
  assert.equal(undecided.ok, false);
  assert.match(undecided.failures[0], /security\.overview.*finding 2.*decision missing/);
});

test('visual gate evaluates actionable findings even when context items are interleaved', () => {
  const report = adjudicatedDiff(['out', undefined]);
  report.items.splice(1, 0, { sev: 'info', title: 'structural context' });
  const result = checkSecurityVisualSummary(summary({
    surfaces: [
      { id: 'security.overview', status: 'diff', runEvidence: { design: 'overview.design.png' } },
      { id: 'security.confirm', status: 'match', runEvidence: { design: 'confirm.design.png' } },
    ],
  }), ['security.overview', 'security.confirm'], null, { 'security.overview': report });
  assert.equal(result.ok, false);
  assert.match(result.failures[0], /security\.overview.*finding 2.*decision missing/);
});

test('visual gate rejects VLM-originated actionable findings', () => {
  const report = adjudicatedDiff([], {
    vlm: { driftVerdict: 'match', items: [{ title: 'Visible layout drift' }] },
  });
  const result = checkSecurityVisualSummary(summary({
    surfaces: [
      { id: 'security.overview', status: 'diff', runEvidence: { design: 'overview.design.png' } },
      { id: 'security.confirm', status: 'match', runEvidence: { design: 'confirm.design.png' } },
    ],
  }), ['security.overview', 'security.confirm'], null, { 'security.overview': report });
  assert.equal(result.ok, false);
  assert.match(result.failures[0], /security\.overview.*Visible layout drift/);
});

test('visual gate rejects a diff with missing detailed or VLM evidence', () => {
  const diffSummary = summary({
    surfaces: [
      { id: 'security.overview', status: 'diff', runEvidence: { design: 'overview.design.png' } },
      { id: 'security.confirm', status: 'match', runEvidence: { design: 'confirm.design.png' } },
    ],
  });
  const missingReport = checkSecurityVisualSummary(diffSummary, ['security.overview', 'security.confirm']);
  assert.equal(missingReport.ok, false);
  assert.match(missingReport.failures[0], /security\.overview.*missing its detailed visual report/);

  const missingVlm = checkSecurityVisualSummary(diffSummary, ['security.overview', 'security.confirm'], null, {
    'security.overview': { ...adjudicatedDiff(['out']), vlm: {} },
  });
  assert.equal(missingVlm.ok, false);
  assert.match(missingVlm.failures[0], /security\.overview.*explicit VLM match verdict/);
});

test('visual gate rejects incomplete actionable finding evidence', () => {
  const result = checkSecurityVisualSummary(summary({
    surfaces: [
      { id: 'security.overview', status: 'diff', runEvidence: { design: 'overview.design.png' } },
      { id: 'security.confirm', status: 'match', runEvidence: { design: 'confirm.design.png' } },
    ],
  }), ['security.overview', 'security.confirm'], null, {
    'security.overview': { ...adjudicatedDiff(['out']), actionableCount: 2 },
  });
  assert.equal(result.ok, false);
  assert.match(result.failures[0], /security\.overview.*incomplete actionable finding evidence/);
});

test('visual gate rejects missing authored evidence but permits selected reference subsets', () => {
  const result = checkSecurityVisualSummary(summary({
    latestRun: { scope: 'partial', checkedSurfaceIds: ['security.overview'] },
  }), ['security.overview', 'security.confirm'], ['security.overview']);
  assert.deepEqual(result, { ok: true, failures: [] });

  const selected = checkSecurityVisualSummary(summary({
    latestRun: { scope: 'full', checkedSurfaceIds: ['security.overview'] },
    surfaces: [{ id: 'security.overview', status: 'match', runEvidence: { design: 'overview.design.png' } }],
  }), ['security.overview', 'security.confirm'], ['security.overview']);
  assert.deepEqual(selected, { ok: true, failures: [] });
});

test('selected visual gate still rejects a selected authored reference that was not checked', () => {
  const result = checkSecurityVisualSummary(summary({
    latestRun: { scope: 'partial', checkedSurfaceIds: ['security.overview'] },
  }), ['security.overview', 'security.confirm'], ['security.confirm']);
  assert.equal(result.ok, false);
  assert.match(result.failures[0], /security\.confirm.*not checked/);
});
