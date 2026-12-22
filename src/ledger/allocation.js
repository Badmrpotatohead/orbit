import { safeMinor } from './money.js';

export function splitAllocation(amount, spec) {
  if (!spec) return { rows: [], reason: 'No project mapping or allocation rule' };
  const basis = spec.basis;
  if (!['vendor','assign','even','metric','overhead'].includes(basis)) throw new Error('Invalid allocation basis');
  let projects = basis === 'overhead' ? [{ project: 'Overhead', weight: 1 }] : (spec.projects || [])
    .map(p => typeof p === 'string' ? { project: p, weight: 1 } : { ...p });
  projects.sort((a,b) => a.project < b.project ? -1 : a.project > b.project ? 1 : 0);
  if (!projects.length || projects.some(p => !p.project || p.project === 'Unallocated') || new Set(projects.map(p => p.project)).size !== projects.length)
    throw new Error('Allocation requires unique named projects');
  if (basis === 'assign' && projects.length !== 1) throw new Error('Direct assignment requires one project');
  if (basis === 'vendor' && projects.length > 1 && spec.projects.some(p => typeof p === 'string' || p.weight == null)) throw new Error('Vendor splits require line amounts');
  if (basis === 'metric' && (!spec.complete || !spec.metric_name || !spec.metric_version || projects.some(p => p.weight == null)))
    return { rows: [], reason: spec.reason || 'Metric coverage incomplete or metric version missing' };
  const weights = projects.map(p => BigInt(safeMinor(basis === 'metric' || basis === 'vendor' ? p.weight ?? 1 : 1)));
  if (weights.some(w => w < 0n)) throw new Error('Metric weights cannot be negative');
  const denominator = weights.reduce((n,w) => n+w, 0n);
  if (!denominator) return { rows: [], reason: 'Metric denominator is zero' };
  let remaining = BigInt(safeMinor(amount));
  const rows = projects.map((p,i) => {
    const last = i === projects.length - 1;
    const part = last ? remaining : BigInt(amount) * weights[i] / denominator;
    remaining -= part;
    return { orbit_project: p.project, amount_minor: safeMinor(part), allocation_fidelity: basis === 'vendor' ? 'vendor' : 'rule',
      rule_id: spec.id || null, basis_metric: spec.metric_name || basis, basis_version: spec.metric_version || spec.version || null,
      residual: last ? 1 : 0 };
  });
  return { rows, reason: null };
}
