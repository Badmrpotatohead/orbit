#!/usr/bin/env node
// scripts/cdp-profile.mjs
//
// Captures a sampled CPU profile of Orbit's renderer and reports the
// hottest functions by self-time. This is the diagnostic for periodic
// CPU spikes (e.g. "100% every 3-5s") that are pure JS compute and so
// are invisible to a DOM MutationObserver.
//
// Usage:  node scripts/cdp-profile.mjs [--secs=N]
//
// Requires: orbit config devtools.remoteDebugging = true, Orbit running.
// Exit codes: 0 ok | 2 CDP unreachable | 3 no target | 4 error

import CDP from 'chrome-remote-interface';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

let secs = 30;
for (const a of process.argv.slice(2)) {
  if (a.startsWith('--secs=')) secs = Number(a.slice('--secs='.length)) || 30;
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

const client = await CDP({ target, host: 'localhost', port });
try {
  await client.send('Profiler.enable');
  await client.send('Profiler.setSamplingInterval', { interval: 200 }); // 200µs
  await client.send('Profiler.start');
  console.log(`Profiling renderer for ${secs}s — leave Orbit idle...`);
  await new Promise(r => setTimeout(r, secs * 1000));
  const { profile } = await client.send('Profiler.stop');

  const nodesById = new Map();
  for (const n of profile.nodes) nodesById.set(n.id, n);

  // Self-time per node, summed from sample timeDeltas (microseconds).
  const selfByNode = new Map();
  for (let i = 0; i < profile.samples.length; i++) {
    const id = profile.samples[i];
    const dt = profile.timeDeltas[i] || 0;
    selfByNode.set(id, (selfByNode.get(id) || 0) + dt);
  }

  // Aggregate self-time by call frame (functionName + file:line).
  const byFunc = new Map();
  let idleUs = 0, gcUs = 0, programUs = 0, totalUs = 0;
  for (const [id, us] of selfByNode) {
    totalUs += us;
    const n = nodesById.get(id);
    if (!n) continue;
    const cf = n.callFrame || {};
    const fn = cf.functionName || '(anonymous)';
    if (fn === '(idle)') { idleUs += us; continue; }
    if (fn === '(garbage collector)') { gcUs += us; continue; }
    if (fn === '(program)') { programUs += us; continue; }
    const file = cf.url ? cf.url.split(/[/\\]/).pop().split('?')[0] : '';
    const loc = file ? `${file}:${(cf.lineNumber ?? 0) + 1}` : '(native)';
    const key = `${fn || '(anonymous)'}  @ ${loc}`;
    byFunc.set(key, (byFunc.get(key) || 0) + us);
  }

  const ms = (us) => (us / 1000).toFixed(1);
  const pct = (us) => ((us / totalUs) * 100).toFixed(1);

  console.log(`\n=== CPU profile (${secs}s) ===`);
  console.log(`Target: ${target.url}`);
  console.log(`Total sampled time: ${ms(totalUs)}ms`);
  console.log(`  idle:             ${ms(idleUs)}ms (${pct(idleUs)}%)`);
  console.log(`  garbage collector:${ms(gcUs)}ms (${pct(gcUs)}%)`);
  console.log(`  program/native:   ${ms(programUs)}ms (${pct(programUs)}%)`);
  const busyUs = totalUs - idleUs;
  console.log(`  busy (non-idle):  ${ms(busyUs)}ms (${pct(busyUs)}%)\n`);

  console.log(`--- Hottest functions by self-time (top 30) ---`);
  [...byFunc.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 30)
    .forEach(([k, us]) => {
      console.log(`  ${ms(us).padStart(8)}ms  ${pct(us).padStart(5)}%   ${k}`);
    });
  console.log('');
} catch (err) {
  console.error('CPU profile failed:', err?.message || err);
  process.exit(4);
} finally {
  try { await client.send('Profiler.disable'); } catch {}
  await client.close();
}
