import { randomUUID } from 'node:crypto';
import { buildVaultMergeRows } from './vault-compare.js';
import { isMachineSpecificVaultService } from './vault-transfer-policy.js';

export function incomingVaultService(service, nodeLabel) {
  const suffix = String(nodeLabel).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!suffix) throw new Error('INVALID_NODE_LABEL');
  return `${service}-from-${suffix}`;
}

// Server-owned choices and snapshots; the renderer receives metadata only.
export function createVaultMergeManager(deps) {
  const sessions = new Map();
  function prune() {
    for (const [id, session] of sessions) if (!session.busy && session.expires < Date.now()) {
      session.comparisons.forEach(c => c.dispose()); sessions.delete(id);
    }
  }
  async function compare(nodes) {
    prune();
    const outcomes = await Promise.all(nodes.map(async node => {
      try { return { comparison: { ...await deps.compare(node.nodeId), nodeLabel: node.nodeLabel } }; }
      catch { return { failure: { nodeId: node.nodeId, nodeLabel: node.nodeLabel, error: 'Comparison failed. Check the connection and try again.' } }; }
    }));
    const failures = outcomes.flatMap(o => o.failure ? [o.failure] : []);
    const comparisons = outcomes.flatMap(o => o.comparison ? [o.comparison] : []);
    // An incomplete roster is not a safe merge plan. Retry compare first.
    if (failures.length) { comparisons.forEach(c => c.dispose()); return { failures, rows: [], sessionId: null }; }
    const rows = buildVaultMergeRows(comparisons);
    const sessionId = randomUUID();
    sessions.set(sessionId, { comparisons, rows, completed: new Map(), expires: Date.now() + 5 * 60 * 1000, busy: false });
    const excluded = deps.list().filter(e => e.system || isMachineSpecificVaultService(e.service))
      .map(e => ({ service: e.service, scope: e.project_id || null, label: e.label, classification: 'machine-specific' }));
    return { sessionId, rows, excluded, failures };
  }
  async function apply(sessionId, choices, onCode = () => {}) {
    prune();
    const session = sessions.get(sessionId);
    if (!session || session.busy) throw new Error('Merge expired or already applying. Compare again.');
    if (!Array.isArray(choices) || new Set(choices.map(c => c.id)).size !== choices.length) throw new Error('Invalid choices.');
    // Validate the whole plan before the first write; conflicts never get a fallback.
    const plan = choices.map(choice => {
      const row = session.rows.find(r => r.id === choice.id);
      if (!row || isMachineSpecificVaultService(row.service)) throw new Error('Invalid row.');
      const action = String(choice.action || '');
      if (action === 'skip') return { row, action };
      const source = row.versions.find(v => action === `use:${v.nodeId}`);
      if (!source && action !== 'both') throw new Error('Choose an action for each conflict and disabled entry.');
      return { row, action, source };
    });
    session.busy = true;
    const results = [];
    try {
      for (const { row, action, source } of plan) {
        let progress = session.completed.get(row.id);
        if (progress && progress.action !== action) {
          if (progress.steps.size) {
            results.push({ id: row.id, status: 'failed', message: 'Some writes already succeeded. Compare again before changing this choice.' }); continue;
          }
          progress = null;
        }
        if (!progress) { progress = { action, steps: new Set() }; session.completed.set(row.id, progress); }
        if (action === 'skip') { results.push({ id: row.id, status: 'skipped' }); continue; }
        const step = async (id, operation) => { if (!progress.steps.has(id)) { await operation(); progress.steps.add(id); } };
        const comparisonFor = nodeId => session.comparisons.find(c => c.nodeId === nodeId);
        const pull = async (version, destinationService) => {
          const c = comparisonFor(version.nodeId);
          const alias = destinationService !== row.service;
          const result = await deps.import(version.nodeId, [row.service], { onCode: code => onCode(code, version.nodeLabel),
            mergeSelection: { compareId: c.compareId, scope: row.scope, destinationService,
              assertLocal: () => c.assertLocal(destinationService, row.scope, alias ? null : undefined) } });
          if (result.imported !== 1 || result.failures?.length) throw new Error('Import was denied, stale, or failed.');
          session.comparisons.forEach(peer => peer.acceptLocal(destinationService, row.scope));
        };
        try {
          if (action === 'both') {
            // Each incoming version is saved locally under its own node suffix.
            const incoming = row.versions.filter(v => v.nodeId !== 'local');
            const aliases = incoming.map(v => incomingVaultService(row.service, v.nodeLabel));
            if (new Set(aliases).size !== aliases.length) throw new Error('Computer names collide. Rename them before keeping both.');
            for (let i = 0; i < incoming.length; i++) await step(`alias:${incoming[i].nodeId}`, () => pull(incoming[i], aliases[i]));
          } else {
            if (source.nodeId !== 'local') await step('local', () => pull(source, row.service));
            for (const c of session.comparisons) {
              if (c.nodeId === source.nodeId) continue;
              const pair = row.pairs.find(p => p.nodeId === c.nodeId);
              if (source.nodeId === 'local' && pair.classification === 'identical') continue;
              await step(c.nodeId, async () => {
                c.assertLocal(row.service, row.scope);
                const record = deps.read(row.service, row.scope);
                if (!record) throw new Error('Local key unavailable.');
                const result = await deps.sync(c.nodeId, { service: row.service, scope: row.scope,
                  label: record.label, value: record.key, disabled: record.disabled,
                  mergeGuard: { compareId: c.compareId } });
                if (result.status !== 'updated') throw new Error('Destination write failed.');
              });
            }
          }
          results.push({ id: row.id, status: 'updated' });
        } catch {
          results.push({ id: row.id, status: 'failed', message: 'Not completed. Successful copies were kept. Retry this row or compare again if a key changed.' });
        }
      }
    } finally { session.busy = false; }
    return { results, summary: { updated: results.filter(r => r.status === 'updated').length,
      failed: results.filter(r => r.status === 'failed').length, skipped: results.filter(r => r.status === 'skipped').length } };
  }
  return { compare, apply };
}
