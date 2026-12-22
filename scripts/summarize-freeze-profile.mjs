#!/usr/bin/env node
// Summarize a .cpuprofile from ~/.orbit/logs/freeze-profiles: self and total
// time by function and by source file, top N (default 25).
// Usage: node scripts/summarize-freeze-profile.mjs <file.cpuprofile> [topN]
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function summarizeProfile(profile, top = 25) {
  const nodes = new Map(profile.nodes.map(node => [node.id, node]));
  const parent = new Map();
  for (const node of nodes.values()) for (const child of node.children || []) parent.set(child, node.id);
  const keyOf = {
    fn: node => {
      const { functionName, url, lineNumber } = node.callFrame;
      return `${functionName || '(anonymous)'} ${url || '(native)'}:${(lineNumber ?? -1) + 1}`;
    },
    file: node => node.callFrame.url || '(native)',
  };
  const out = {};
  const deltas = profile.timeDeltas || [];
  const samples = profile.samples || [];
  // Each sample is charged the interval that followed it.
  const weight = index => Math.max(0, deltas[index + 1] ?? 0);
  let totalUs = 0;
  for (let index = 0; index < samples.length; index++) totalUs += weight(index);
  for (const [name, key] of Object.entries(keyOf)) {
    const self = new Map();
    const total = new Map();
    for (let index = 0; index < samples.length; index++) {
      const us = weight(index);
      const leaf = nodes.get(samples[index]);
      if (!leaf) continue;
      self.set(key(leaf), (self.get(key(leaf)) || 0) + us);
      const seen = new Set(); // recursion counts once per sample
      for (let id = leaf.id; id !== undefined; id = parent.get(id)) {
        const k = key(nodes.get(id));
        if (!seen.has(k)) { seen.add(k); total.set(k, (total.get(k) || 0) + us); }
      }
    }
    const rank = map => [...map].sort((a, b) => b[1] - a[1]).slice(0, top)
      .map(([label, us]) => ({ label, ms: us / 1000 }));
    out[name] = { self: rank(self), total: rank(total) };
  }
  return { totalMs: totalUs / 1000, sampleCount: samples.length, ...out };
}

function format(summary, metadata) {
  const lines = [];
  if (metadata) lines.push(`profile ${JSON.stringify(metadata)}`);
  lines.push(`samples=${summary.sampleCount} sampledMs=${summary.totalMs.toFixed(1)}`);
  for (const [name, title] of [['fn', 'function'], ['file', 'file']]) {
    for (const kind of ['self', 'total']) {
      lines.push('', `Top ${kind} time by ${title}:`);
      for (const { label, ms } of summary[name][kind]) {
        lines.push(`${ms.toFixed(1).padStart(10)} ms ${(100 * ms / (summary.totalMs || 1)).toFixed(1).padStart(5)}%  ${label}`);
      }
    }
  }
  return lines.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [file, top] = process.argv.slice(2);
  if (!file) { console.error('Usage: node scripts/summarize-freeze-profile.mjs <file.cpuprofile> [topN]'); process.exit(1); }
  const profile = JSON.parse(readFileSync(file, 'utf8'));
  console.log(format(summarizeProfile(profile, Number(top) || 25), profile.orbitFreezeProfile));
}
