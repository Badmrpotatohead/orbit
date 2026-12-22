#!/usr/bin/env node
// scripts/cdp-profile-main.mjs
//
// CPU-profiles the Electron MAIN process (not the renderer). Requires
// Orbit to be launched with an inspector on the main process:
//     npx electron --inspect=9229 . --dev
//
// The renderer is reachable via the normal devtools remote-debugging
// port; the main process is a Node context and only inspectable when
// launched with --inspect. This is the diagnostic for electron/main
// sitting pegged at ~100% CPU.
//
// Usage:  node scripts/cdp-profile-main.mjs [--port=9229] [--secs=N]
//
// Exit codes: 0 ok | 2 inspector unreachable | 3 no target | 4 error

import CDP from 'chrome-remote-interface';

let port = 9229;
let secs = 30;
for (const a of process.argv.slice(2)) {
  if (a.startsWith('--port=')) port = Number(a.slice('--port='.length)) || 9229;
  else if (a.startsWith('--secs=')) secs = Number(a.slice('--secs='.length)) || 30;
}

let targets;
try {
  targets = await CDP.List({ host: 'localhost', port });
} catch (err) {
  console.error(`Failed to reach the main-process inspector on port ${port}: ${err?.message || err}`);
  console.error('Launch Orbit with:  npx electron --inspect=9229 . --dev');
  process.exit(2);
}
if (!targets.length) {
  console.error(`No inspector target on port ${port}.`);
  process.exit(3);
}
// The main process exposes a single Node target.
const target = targets[0];

const client = await CDP({ target, host: 'localhost', port });
try {
  await client.send('Profiler.enable');
  await client.send('Profiler.setSamplingInterval', { interval: 200 }); // 200µs
  await client.send('Profiler.start');
  console.log(`Profiling the MAIN process for ${secs}s — leave Orbit idle...`);
  await new Promise(r => setTimeout(r, secs * 1000));
  const { profile } = await client.send('Profiler.stop');

  const nodesById = new Map();
  for (const n of profile.nodes) nodesById.set(n.id, n);

  const selfByNode = new Map();
  for (let i = 0; i < profile.samples.length; i++) {
    const id = profile.samples[i];
    const dt = profile.timeDeltas[i] || 0;
    selfByNode.set(id, (selfByNode.get(id) || 0) + dt);
  }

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
    const key = `${fn}  @ ${loc}`;
    byFunc.set(key, (byFunc.get(key) || 0) + us);
  }

  const ms = (us) => (us / 1000).toFixed(1);
  const pct = (us) => totalUs ? ((us / totalUs) * 100).toFixed(1) : '0.0';

  console.log(`\n=== MAIN-process CPU profile (${secs}s) ===`);
  console.log(`Total sampled: ${ms(totalUs)}ms`);
  console.log(`  idle:             ${ms(idleUs)}ms (${pct(idleUs)}%)`);
  console.log(`  garbage collector:${ms(gcUs)}ms (${pct(gcUs)}%)`);
  console.log(`  program/native:   ${ms(programUs)}ms (${pct(programUs)}%)`);
  console.log(`  busy (non-idle):  ${ms(totalUs - idleUs)}ms (${pct(totalUs - idleUs)}%)\n`);

  console.log(`--- Hottest functions by self-time (top 30) ---`);
  [...byFunc.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 30)
    .forEach(([k, us]) => console.log(`  ${ms(us).padStart(8)}ms  ${pct(us).padStart(5)}%   ${k}`));
  console.log('');
} catch (err) {
  console.error('Main-process profile failed:', err?.message || err);
  process.exit(4);
} finally {
  try { await client.send('Profiler.disable'); } catch {}
  await client.close();
}
