#!/usr/bin/env node
// scripts/cdp-heap-detached.mjs
//
// Takes a V8 heap snapshot of Orbit's renderer and reports DETACHED DOM
// nodes — nodes removed from the document but still retained by JS, so
// the GC can't free them. This is the diagnostic for the leak where
// DevTools "DOM Nodes" (15k+) vastly exceeds the live document tree (~3k).
//
// Output:
//   - count of detached nodes, grouped by node name (tag/class) — tells
//     you WHICH render path is leaking
//   - for the biggest detached groups, a retaining edge sample — tells
//     you WHAT is holding them (array, Map, closure, listener, global)
//
// Usage:  node scripts/cdp-heap-detached.mjs
//
// Requires: orbit config devtools.remoteDebugging = true, Orbit running.
// Exit codes: 0 ok | 2 CDP unreachable | 3 no target | 4 error

import CDP from 'chrome-remote-interface';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

let port = 9222;
try {
  const cfg = JSON.parse(readFileSync(join(homedir(), '.orbit', 'config.json'), 'utf8'));
  port = cfg.devtools?.remoteDebuggingPortActive ?? cfg.devtools?.remoteDebuggingPort ?? 9222;
} catch { /* default */ }

let targets;
try {
  targets = await CDP.List({ host: 'localhost', port });
} catch (err) {
  console.error(`Failed to reach CDP on port ${port}: ${err?.message || err}`);
  process.exit(2);
}
const pageTargets = targets.filter(t => t.type === 'page' && !t.url.startsWith('devtools://'));
const target =
  pageTargets.find(t => { try { return !new URL(t.url).hash; } catch { return false; } }) ||
  pageTargets[0];
if (!target) { console.error('No page target.'); process.exit(3); }

const client = await CDP({ target, host: 'localhost', port });
try {
  await client.send('HeapProfiler.enable');
  // Force GC first so anything genuinely unreferenced is collected — what
  // survives is a real retained leak.
  await client.send('HeapProfiler.collectGarbage');

  console.log('Taking heap snapshot (this can take 10-30s)...');
  const chunks = [];
  client.on('HeapProfiler.addHeapSnapshotChunk', ({ chunk }) => chunks.push(chunk));
  await client.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false, captureNumericValue: false });
  const snap = JSON.parse(chunks.join(''));

  const meta = snap.snapshot.meta;
  const nodeFields = meta.node_fields;
  const nodeTypes = meta.node_types[0];
  const edgeFields = meta.edge_fields;
  const edgeTypes = meta.edge_types[0];
  const NODE_LEN = nodeFields.length;
  const EDGE_LEN = edgeFields.length;
  const fType = nodeFields.indexOf('type');
  const fName = nodeFields.indexOf('name');
  const fEdgeCount = nodeFields.indexOf('edge_count');
  const fDetached = nodeFields.indexOf('detachedness'); // -1 on old V8
  const eType = edgeFields.indexOf('type');
  const eName = edgeFields.indexOf('name_or_index');
  const eTo = edgeFields.indexOf('to_node');

  const nodes = snap.nodes;
  const edges = snap.edges;
  const strings = snap.strings;
  const nodeCount = nodes.length / NODE_LEN;

  // Per-node: starting edge offset (edges are laid out in node order).
  const edgeStart = new Uint32Array(nodeCount + 1);
  let acc = 0;
  for (let i = 0; i < nodeCount; i++) {
    edgeStart[i] = acc;
    acc += nodes[i * NODE_LEN + fEdgeCount];
  }
  edgeStart[nodeCount] = acc;

  const nodeName = (i) => strings[nodes[i * NODE_LEN + fName]] || '';
  const nodeTypeName = (i) => nodeTypes[nodes[i * NODE_LEN + fType]] || '';
  const isDetached = (i) => {
    if (fDetached >= 0) return nodes[i * NODE_LEN + fDetached] === 2;
    return nodeName(i).startsWith('Detached ');
  };

  // Find detached nodes, group by name.
  const detachedByName = {};
  const detachedIdx = [];
  for (let i = 0; i < nodeCount; i++) {
    if (isDetached(i)) {
      detachedIdx.push(i);
      const nm = nodeName(i) || '(unnamed)';
      detachedByName[nm] = (detachedByName[nm] || 0) + 1;
    }
  }

  console.log(`\n=== Heap snapshot: detached DOM analysis ===`);
  console.log(`Target: ${target.url}`);
  console.log(`Total heap nodes: ${nodeCount}`);
  console.log(`Detached nodes: ${detachedIdx.length}\n`);

  if (!detachedIdx.length) {
    console.log('No detached nodes flagged. Either the leak is not detached-');
    console.log('DOM, or this V8 build lacks the detachedness field. Re-run');
    console.log('after the app has been used for a few minutes.');
    process.exit(0);
  }

  console.log(`--- Detached nodes by name (top 25) ---`);
  Object.entries(detachedByName)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 25)
    .forEach(([nm, c]) => console.log(`  ${String(c).padStart(6)}  ${nm}`));

  // Build a reverse-edge index so we can name retainers of detached nodes.
  // For each detached node, look at who points AT it.
  const detachedSet = new Set(detachedIdx);
  const retainerTally = {};
  // Iterate all edges once; if an edge points to a detached node and the
  // SOURCE is not itself detached, the source is a retainer boundary.
  for (let src = 0; src < nodeCount; src++) {
    const e0 = edgeStart[src], e1 = edgeStart[src + 1];
    for (let e = e0; e < e1; e++) {
      const to = edges[e * EDGE_LEN + eTo] / NODE_LEN;
      if (!detachedSet.has(to)) continue;
      if (detachedSet.has(src)) continue; // internal detached-subtree edge
      const etName = edgeTypes[edges[e * EDGE_LEN + eType]] || '';
      const enRaw = edges[e * EDGE_LEN + eName];
      const enName = (etName === 'element' || etName === 'hidden')
        ? `[${enRaw}]`
        : (strings[enRaw] || '');
      const srcDesc = `${nodeTypeName(src)} ${nodeName(src)}`.trim();
      const key = `${srcDesc}  --${etName}:${enName}-->`;
      retainerTally[key] = (retainerTally[key] || 0) + 1;
    }
  }

  console.log(`\n--- Retainer boundaries (non-detached objects pointing INTO detached nodes) ---`);
  console.log(`These are the JS objects holding the leak alive. Top 25:\n`);
  Object.entries(retainerTally)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 25)
    .forEach(([k, c]) => console.log(`  ${String(c).padStart(6)}  ${k}`));
  console.log('');
} catch (err) {
  console.error('Heap detached analysis failed:', err?.message || err);
  process.exit(4);
} finally {
  await client.close();
}
