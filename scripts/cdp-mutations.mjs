#!/usr/bin/env node
// scripts/cdp-mutations.mjs
//
// Measures DOM re-render churn in Orbit's renderer. Installs a
// MutationObserver in the live page, counts element nodes ADDED and
// REMOVED over a window, and attributes each to its container (nearest
// #id ancestor). The container with massive add+remove counts is the
// code re-rendering too often — the source of the GC-pressure jank.
//
// Usage:  node scripts/cdp-mutations.mjs [--secs=N]
//
// Requires: orbit config devtools.remoteDebugging = true, Orbit running.
// Exit codes: 0 ok | 2 CDP unreachable | 3 no target | 4 error

import CDP from 'chrome-remote-interface';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

let secs = 20;
for (const a of process.argv.slice(2)) {
  if (a.startsWith('--secs=')) secs = Number(a.slice('--secs='.length)) || 20;
}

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

const EXPR = `(() => new Promise(resolve => {
  const added = {};
  const removed = {};
  let totalAdded = 0, totalRemoved = 0, batches = 0;
  const bucket = (target) => {
    let p = target, id = null;
    while (p && p.nodeType === 1) {
      if (p.id) { id = p.id; break; }
      p = p.parentElement;
    }
    return id || (target && target.tagName ? target.tagName.toLowerCase() : 'unknown');
  };
  const obs = new MutationObserver(muts => {
    batches++;
    for (const m of muts) {
      const key = bucket(m.target);
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        totalAdded++;
        added[key] = (added[key] || 0) + 1;
      }
      for (const n of m.removedNodes) {
        if (n.nodeType !== 1) continue;
        totalRemoved++;
        removed[key] = (removed[key] || 0) + 1;
      }
    }
  });
  obs.observe(document.documentElement, { childList: true, subtree: true });
  setTimeout(() => {
    obs.disconnect();
    resolve({ seconds: ${secs}, mutationBatches: batches, totalAdded, totalRemoved, added, removed });
  }, ${secs * 1000});
}))()`;

const client = await CDP({ target, host: 'localhost', port });
try {
  console.log(`Observing DOM mutations for ${secs}s — leave Orbit idle...`);
  const { result, exceptionDetails } = await client.send('Runtime.evaluate', {
    expression: EXPR,
    returnByValue: true,
    awaitPromise: true,
  });
  if (exceptionDetails) {
    console.error('Expression threw:', JSON.stringify(exceptionDetails, null, 2));
    process.exit(4);
  }
  const d = result.value;
  console.log(`\n=== DOM mutation churn (${d.seconds}s, idle) ===`);
  console.log(`Mutation batches: ${d.mutationBatches}`);
  console.log(`Element nodes ADDED:   ${d.totalAdded}  (~${(d.totalAdded / d.seconds).toFixed(0)}/sec)`);
  console.log(`Element nodes REMOVED: ${d.totalRemoved}  (~${(d.totalRemoved / d.seconds).toFixed(0)}/sec)`);
  if (d.totalAdded < 20) {
    console.log(`\nLow churn while idle — the re-render is interaction-driven.`);
    console.log(`Re-run with --secs=30 while hovering / switching tabs.\n`);
  }
  const dump = (label, map) => {
    const rows = Object.entries(map).sort((a, b) => b[1] - a[1]);
    if (!rows.length) return;
    console.log(`\n--- ${label} (by container) ---`);
    for (const [k, c] of rows.slice(0, 15)) {
      console.log(`  ${String(c).padStart(6)}  ${k}`);
    }
  };
  dump('ADDED', d.added);
  dump('REMOVED', d.removed);
  console.log('');
} catch (err) {
  console.error('Mutation watch failed:', err?.message || err);
  process.exit(4);
} finally {
  await client.close();
}
