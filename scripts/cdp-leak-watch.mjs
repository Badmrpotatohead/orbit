#!/usr/bin/env node
// scripts/cdp-leak-watch.mjs
//
// Detects a DOM-node / event-listener leak in Orbit's renderer by taking
// two snapshots N seconds apart and diffing them. Reports WHICH container
// subtree grew and WHICH tag/class is accumulating — i.e. names the leak.
//
// The renderer's "DOM Nodes" count (DevTools Performance Monitor) was
// observed climbing from ~2,100 to 15,000+ over a session. This pins the
// source: leaks driven by setInterval/SSE re-render code grow even while
// the app sits idle, so just let Orbit sit while this runs.
//
// Usage:
//   node scripts/cdp-leak-watch.mjs                # default 120s window
//   node scripts/cdp-leak-watch.mjs --wait=N       # N-second window
//
// Requires: orbit config devtools.remoteDebugging = true, Orbit running.
//
// Exit codes: 0 ok | 2 CDP unreachable | 3 no target | 4 error

import CDP from 'chrome-remote-interface';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

let waitSec = 120;
for (const a of process.argv.slice(2)) {
  if (a.startsWith('--wait=')) waitSec = Number(a.slice('--wait='.length)) || 120;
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

// Snapshot: total element count, count bucketed by nearest id-ancestor
// (attributes every node to a named container), count by tag, count by
// class token, and total event-listener-bearing nodes is not directly
// available — but detached-node growth shows up as bucket growth.
const SNAPSHOT_EXPR = `(() => {
  const buckets = {};
  const byTag = {};
  const byClass = {};
  const els = document.getElementsByTagName('*');
  for (const el of els) {
    byTag[el.tagName] = (byTag[el.tagName] || 0) + 1;
    let p = el, id = null;
    while (p) { if (p.id) { id = p.id; break; } p = p.parentElement; }
    const key = id || '(no-id-ancestor)';
    buckets[key] = (buckets[key] || 0) + 1;
    if (typeof el.className === 'string' && el.className) {
      for (const c of el.className.trim().split(/\\s+/)) {
        byClass[c] = (byClass[c] || 0) + 1;
      }
    }
  }
  return { total: els.length, buckets, byTag, byClass };
})()`;

const client = await CDP({ target, host: 'localhost', port });
try {
  const evalSnap = async () => {
    const { result, exceptionDetails } = await client.send('Runtime.evaluate', {
      expression: SNAPSHOT_EXPR,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(JSON.stringify(exceptionDetails));
    return result.value;
  };

  console.log(`Target: ${target.url}`);
  const a = await evalSnap();
  console.log(`Snapshot A: ${a.total} elements. Waiting ${waitSec}s...`);
  console.log(`(Let Orbit sit or use it normally — interval/SSE leaks grow either way.)`);
  await new Promise(r => setTimeout(r, waitSec * 1000));
  const b = await evalSnap();
  console.log(`Snapshot B: ${b.total} elements.\n`);

  const delta = b.total - a.total;
  const rate = (delta / waitSec * 60).toFixed(0);
  console.log(`=== NET CHANGE: ${delta >= 0 ? '+' : ''}${delta} elements in ${waitSec}s  (~${rate}/min) ===`);
  if (delta <= 2) {
    console.log(`No meaningful leak observed in this window. The leak may be`);
    console.log(`interaction-driven — re-run while hovering / switching tabs.\n`);
  }

  const diffMap = (label, A, B, minDelta) => {
    const keys = new Set([...Object.keys(A), ...Object.keys(B)]);
    const rows = [];
    for (const k of keys) {
      const d = (B[k] || 0) - (A[k] || 0);
      if (Math.abs(d) >= minDelta) rows.push([k, A[k] || 0, B[k] || 0, d]);
    }
    rows.sort((x, y) => y[3] - x[3]);
    if (!rows.length) return;
    console.log(`--- ${label} (grew by >= ${minDelta}) ---`);
    for (const [k, av, bv, d] of rows.slice(0, 15)) {
      console.log(`  ${d >= 0 ? '+' : ''}${String(d).padStart(5)}   ${String(av).padStart(5)} -> ${String(bv).padEnd(5)}   ${k}`);
    }
    console.log('');
  };

  diffMap('Growth by container (nearest #id ancestor)', a.buckets, b.buckets, 2);
  diffMap('Growth by tag', a.byTag, b.byTag, 2);
  diffMap('Growth by class token', a.byClass, b.byClass, 3);
} catch (err) {
  console.error('Leak watch failed:', err?.message || err);
  process.exit(4);
} finally {
  await client.close();
}
