#!/usr/bin/env node
// Capture a CPU profile of the Orbit server child across a boot.
//
// Why this exists: the boot stall that blanks the dashboard is invisible to
// Orbit's own instrumentation. /api/pressure's top offender is literally
// "unattributed-main-loop", and the per-request attribution blames whichever
// asset request happened to be in flight — a route that does nothing but
// res.sendFile. Log archaeology keeps landing on bystanders. This attaches to
// the server child's V8 inspector and records what the main thread is ACTUALLY
// executing, then prints the answer directly so no Chrome DevTools trip is
// needed (the .cpuprofile is written too, for a flame chart if wanted).
//
// The server child already listens on 127.0.0.1:9230 in dev-from-source
// (src/server-manager.js: serverInspectEnabled defaults ON when not packaged).
// Packaged builds need ORBIT_SERVER_INSPECT=1.
//
// USAGE — run this BEFORE launching Orbit so it catches the boot:
//
//   1. Quit Orbit completely.
//   2. node scripts/capture-boot-cpu-profile.mjs
//      (it waits for a NEW inspector; it will not attach to a still-running one)
//   3. Launch Orbit.
//
// Flags:
//   --seconds=N    how long to record once attached (default 210)
//   --port=N       inspector port (default 9230)
//   --out=PATH     where to write the .cpuprofile
//   --now          attach to the CURRENT process instead of waiting for a new one
//                  (use to profile a stall that is happening right now)

import { listInspectorTargets, connectInspector } from '../src/inspector-cdp.js';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const argOf = (name, fallback) => {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const PORT = Number(argOf('port', 9230));
const SECONDS = Number(argOf('seconds', 210));
const ATTACH_NOW = process.argv.includes('--now');
const OUT = argOf('out', join(homedir(), '.orbit', `boot-profile-${SECONDS}s.cpuprofile`));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const say = (msg) => console.log(`[profile] ${msg}`);

async function listTargets() {
  return listInspectorTargets(PORT);
}

// A fresh boot means a NEW inspector session. Waiting for the port to go away
// first is what guarantees we attach to the new server child and not the old
// one we are about to kill — attaching to the dying process was the obvious
// way to get a profile full of nothing.
async function waitForFreshTarget() {
  const existing = await listTargets();
  if (existing) {
    say(`an inspector is already listening on ${PORT} (the currently-running server).`);
    say('Waiting for it to exit — quit Orbit now. (Use --now to profile the running process instead.)');
    while (await listTargets()) await sleep(500);
    say('previous server gone.');
  }
  say(`waiting for the new server child to open its inspector on ${PORT} — launch Orbit now...`);
  for (;;) {
    const targets = await listTargets();
    if (targets) return targets[0];
    await sleep(100);
  }
}

// V8 gives a sample stream (which node was on-CPU) plus the time between
// samples. Self time is what that exact frame was doing; total time is what it
// and everything it called were doing. Both matter: a 4s stall shows up as
// total time on the caller and self time on whatever actually burned the CPU.
function summarize(profile) {
  const byId = new Map(profile.nodes.map(n => [n.id, n]));
  const parentOf = new Map();
  for (const n of profile.nodes) for (const c of n.children || []) parentOf.set(c, n.id);

  const label = (n) => {
    const f = n.callFrame;
    const name = f.functionName || '(anonymous)';
    const file = (f.url || '').replace(/^file:\/+/, '').split(/[\\/]/).slice(-2).join('/');
    return file ? `${name} — ${file}:${f.lineNumber + 1}` : name;
  };

  const self = new Map();
  const total = new Map();
  const samples = profile.samples || [];
  const deltas = profile.timeDeltas || [];

  for (let i = 0; i < samples.length; i++) {
    const node = byId.get(samples[i]);
    if (!node) continue;
    const ms = (deltas[i] || 0) / 1000;
    if (ms <= 0) continue;

    const key = label(node);
    self.set(key, (self.get(key) || 0) + ms);

    // Walk to the root, counting each distinct frame once so recursion does not
    // multiply a single sample across the same function many times over.
    const seen = new Set();
    for (let id = samples[i]; id != null; id = parentOf.get(id)) {
      const n = byId.get(id);
      if (!n) break;
      const k = label(n);
      if (!seen.has(k)) {
        seen.add(k);
        total.set(k, (total.get(k) || 0) + ms);
      }
    }
  }

  const top = (map, n) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
  const wall = deltas.reduce((a, b) => a + b, 0) / 1000;
  return { self: top(self, 25), total: top(total, 25), wall };
}

const table = (rows, wall) => rows
  .map(([name, ms], i) => `  ${String(i + 1).padStart(2)}. ${String(Math.round(ms)).padStart(7)}ms  ${String((ms / wall * 100).toFixed(1)).padStart(5)}%  ${name}`)
  .join('\n');

// --load re-prints the summary for a profile captured earlier, so a recording is
// never spent twice just to look at it from another angle.
const LOAD = argOf('load', null);
if (LOAD) {
  const saved = JSON.parse(readFileSync(LOAD, 'utf8'));
  const { self, total, wall } = summarize(saved);
  console.log(`[profile] ${LOAD}`);
  console.log(`[profile] ${saved.samples.length} samples over ${Math.round(wall / 1000)}s of main-thread time\n`);
  console.log('=== TOP SELF TIME (what actually burned the CPU) ===');
  console.log(table(self, wall));
  console.log('\n=== TOP TOTAL TIME (this frame plus everything it called) ===');
  console.log(table(total, wall));
  process.exit(0);
}

const target = ATTACH_NOW ? (await listTargets())?.[0] : await waitForFreshTarget();
if (!target) {
  console.error(`[profile] nothing listening on 127.0.0.1:${PORT}. Is the server running? Packaged builds need ORBIT_SERVER_INSPECT=1.`);
  process.exit(1);
}

say(`attached to ${target.title || target.id}`);
const cdp = await connectInspector(target.webSocketDebuggerUrl);
await cdp.send('Profiler.enable');
await cdp.send('Profiler.setSamplingInterval', { interval: 1000 }); // microseconds
await cdp.send('Profiler.start');
say(`recording for ${SECONDS}s — let the boot run to completion...`);

for (let left = SECONDS; left > 0; left -= 15) {
  await sleep(Math.min(15, left) * 1000);
  if (left > 15) say(`${left - 15}s left`);
}

const { profile } = await cdp.send('Profiler.stop');
cdp.close();

writeFileSync(OUT, JSON.stringify(profile));
const { self, total, wall } = summarize(profile);

console.log(`\n[profile] wrote ${OUT}`);
console.log(`[profile] ${profile.samples.length} samples over ${Math.round(wall / 1000)}s of main-thread time\n`);
console.log('=== TOP SELF TIME (what actually burned the CPU) ===');
console.log(table(self, wall));
console.log('\n=== TOP TOTAL TIME (this frame plus everything it called) ===');
console.log(table(total, wall));
console.log('\nOpen the .cpuprofile in Chrome DevTools (Performance > Load profile) for a flame chart.');
