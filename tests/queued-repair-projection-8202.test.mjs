import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';

const scratch = resolve('.orbit/tmp'); mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(scratch, 'projection-8202-'));
process.env.ORBIT_CONFIG_DIR = root;
writeFileSync(join(root, 'config.json'), JSON.stringify({ projects: {} }));
const { buildQueueAllPayload } = await import('../src/queue-all-builder.js');
const { completionVerdictForRow } = await import('../src/completion-verdict-authority.js');

test('published repairs retain failed verification; missing all-seven recovery retains Partial', t => {
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const commit = 'a'.repeat(40);
  const rows = ['8198', '8199', '8200', '8201'].map((number, index) => ({ id: 12856 + index, project: 'orbit', prompt_number: number,
    content: `[Orbit] Prompt #${number} — original repair`, status: index === 3 ? 'partial' : 'completed',
    verdict: index === 3 ? 'partial' : 'shipped', report_status: index === 3 ? 'Partial' : 'Shipped',
    implementation_completeness: index === 3 ? 'incomplete' : 'complete', verification_status: 'failed',
    missing_scope: index === 3 ? 'Cadenze slot 1 recovery' : 'none',
    commit_verified_hash: commit, integrated_commit_hash: commit, integration_push_state: 'pushed', push_confirmed_at: 'confirmed',
    report_summary: 'npm test failed; inspect retained full evidence and repair causal errors.',
    terminal_reason: JSON.stringify({ state: index === 3 ? 'PARTIAL' : 'SHIPPED', evidence: {
      observations: { acceptance: 'pending' }, failedCommand: 'npm test', cause: 'recorded failure', remainingAction: 'repair and rerun', evidencePath: '.orbit/runs/original/report.md' } }) }));
  const payload = buildQueueAllPayload({ dbReader: { readSnapshot: () => ({ rows, total: rows.length }) },
    params: { activeOnly: false, showAll: true, days: 0, limit: 100 }, config: { projects: {} } });
  const items = JSON.parse(payload.body).items;
  const context = vm.createContext({ console });
  for (const file of ['completion-verdict-reader.cjs', 'modules/pipeline-item-contract.js', 'modules/pipeline-store.js']) {
    vm.runInContext(readFileSync(join('src', file), 'utf8'), context);
  }
  for (const row of rows) {
    const outcome = completionVerdictForRow(row);
    const item = items.find(value => value.queueRowId === row.id);
    assert.equal(item.deliveryStatus, row.id === 12859 ? 'partial_implementation' : 'shipped');
    assert.equal(item.verificationStatus, 'failed');
    assert.equal(context.OrbitPipelineStore.derivePresentation(item).badge.label, outcome.outcomeLabel);
    assert.match(item.reportSummary, /npm test failed/);
    assert.equal(item.terminalReason.evidence.observations.acceptance, 'pending');
    assert.equal(item.terminalReason.evidence.failedCommand, 'npm test');
  }
});
