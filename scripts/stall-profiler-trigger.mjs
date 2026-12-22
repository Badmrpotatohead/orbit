#!/usr/bin/env node
// Watch the running Orbit server for an event-loop stall and capture a LIVE CPU
// profile while it is happening.
//
// Why this exists: the endurance run recorded a 37.3s block attributed to
// 'unattributed-main-loop' with instrumentationGap=true — invisible to the
// stall detector's heavy-op tracking (a native module call, uninstrumented
// sync SQLite, or similar). Per "profile, don't read logs"
// (scripts/capture-boot-cpu-profile.mjs), post-hoc log reading cannot name the
// offender when the guardrail itself has no attribution. The only way to see
// what the main thread is ACTUALLY doing is to be sampling when it happens.
// This script sits in the background, polls /health, and the instant it sees
// evidence of a live or just-finished unattributed stall, it attaches to the
// server's V8 inspector (127.0.0.1:9230, same port/approach as
// capture-boot-cpu-profile.mjs) and records.
//
// USAGE:
//
//   node scripts/stall-profiler-trigger.mjs
//   node scripts/stall-profiler-trigger.mjs --keep-running
//   node scripts/stall-profiler-trigger.mjs --health-url=http://localhost:4853/health --port=9230
//
// Flags:
//   --health-url=URL     health endpoint to poll (default http://localhost:4853/health)
//   --port=N             inspector port on the server child (default 9230)
//   --interval=MS        health poll interval (default 2000)
//   --health-timeout=MS  per-probe timeout; a probe that never resolves inside
//                        this window is itself a trigger (default 1500)
//   --stall-ms=N         minimum lastStall.durationMs to treat as a trigger
//                        (default 5000)
//   --out-dir=PATH       where .cpuprofile files are written
//                        (default .orbit/tmp)
//   --keep-running       after one capture, re-arm and keep watching instead
//                        of exiting (default: exit after the first capture)
//
// Exit: Ctrl+C closes any open inspector connection and exits cleanly. With no
// trigger seen, the process just keeps polling until interrupted.

import { WebSocket } from 'ws';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const argOf = (name, fallback) => {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const HEALTH_URL = argOf('health-url', 'http://localhost:4853/health');
const PORT = Number(argOf('port', 9230));
const INTERVAL_MS = Number(argOf('interval', 2000));
const HEALTH_TIMEOUT_MS = Number(argOf('health-timeout', 1500));
const STALL_TRIGGER_MS = Number(argOf('stall-ms', 5000));
const OUT_DIR = argOf('out-dir', join('.orbit', 'tmp'));
const KEEP_RUNNING = process.argv.includes('--keep-running');

// A stall's attributionSource is not currently threaded through the /health
// payload's lastStall field (only culprit/durationMs/atMs survive that
// projection in src/server.js's _eventLoopHealthSnapshot) — so we treat the
// 'unattributed-main-loop' culprit string, or an explicit attributionSource
// field if the payload ever grows one, as equivalent evidence of an
// unattributed/gc-gap stall. Both are checked so this keeps working if that
// projection is widened later.
const UNATTRIBUTED_SOURCES = new Set(['unattributed', 'gc-gap']);
function isUnattributedStall(stall) {
  if (!stall) return false;
  if (stall.attributionSource && UNATTRIBUTED_SOURCES.has(stall.attributionSource)) return true;
  const culprit = String(stall.culprit || '');
  return culprit === 'unattributed-main-loop' || culprit.includes('unattributed') || culprit.toLowerCase().includes('gc');
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const say = (msg) => console.log(`[stall-trigger] ${msg}`);

let shuttingDown = false;
let activeWs = null;
process.on('SIGINT', () => {
  if (shuttingDown) process.exit(130);
  shuttingDown = true;
  say('Ctrl+C — shutting down.');
  try { activeWs?.close(); } catch { /* best-effort */ }
  process.exit(0);
});

async function probeHealth() {
  const startedAt = Date.now();
  try {
    const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) return { ok: false, timedOut: false, latencyMs, body: null };
    const body = await res.json().catch(() => null);
    return { ok: true, timedOut: false, latencyMs, body };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    // AbortSignal.timeout() rejects with a DOMException named TimeoutError; any
    // other failure (ECONNREFUSED, reset, etc.) also means the health probe did
    // not get a live answer inside the window — same trigger either way.
    return { ok: false, timedOut: true, latencyMs, error: err?.name || err?.message || String(err) };
  }
}

async function listInspectorTargets() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    const targets = await res.json();
    return Array.isArray(targets) && targets.length ? targets : null;
  } catch {
    return null;
  }
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { maxPayload: 1024 * 1024 * 1024 });
    const pending = new Map();
    let nextId = 1;
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      }
    });
    ws.on('error', reject);
    ws.on('open', () => resolve({
      send: (method, params = {}) => new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { resolve: res, reject: rej });
        ws.send(JSON.stringify({ id, method, params }));
      }),
      close: () => ws.close(),
    }));
  });
}

// Same self-time frame accounting as capture-boot-cpu-profile.mjs, trimmed to
// the top 5 requested here.
function topSelfFrames(profile, n = 5) {
  const byId = new Map(profile.nodes.map(node => [node.id, node]));
  const label = (node) => {
    const f = node.callFrame;
    const name = f.functionName || '(anonymous)';
    const file = (f.url || '').replace(/^file:\/+/, '').split(/[\\/]/).slice(-2).join('/');
    return file ? `${name} — ${file}:${f.lineNumber + 1}` : name;
  };
  const self = new Map();
  const samples = profile.samples || [];
  const deltas = profile.timeDeltas || [];
  for (let i = 0; i < samples.length; i++) {
    const node = byId.get(samples[i]);
    if (!node) continue;
    const ms = (deltas[i] || 0) / 1000;
    if (ms <= 0) continue;
    const key = label(node);
    self.set(key, (self.get(key) || 0) + ms);
  }
  return [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

// Attach with retries: during a real stall the inspector's HTTP /json/list
// endpoint and the WS handshake are served off Node's platform/libuv layer,
// not the blocked JS main thread, so they generally still answer — and once
// attached, Profiler.start's sampling itself runs off a separate profiler
// thread, so it keeps sampling even while JS execution is frozen. But if the
// stall is bad enough to wedge the inspector's own transport too, retry
// rather than give up immediately.
async function attachWithRetries(deadlineMs) {
  const start = Date.now();
  let attempts = 0;
  while (Date.now() < deadlineMs) {
    attempts++;
    const targets = await listInspectorTargets();
    if (targets) {
      try {
        const cdp = await connect(targets[0].webSocketDebuggerUrl);
        return { cdp, target: targets[0], attempts, attachedAfterMs: Date.now() - start };
      } catch {
        // fall through to retry
      }
    }
    await sleep(500);
  }
  return null;
}

async function captureOnce(trigger) {
  say(`TRIGGER: ${trigger.reason}`);
  const stallStartedAtMs = trigger.stallStartedAtMs ?? Date.now();
  const attachDeadlineMs = Date.now() + 15_000; // give the attach loop 15s to find the inspector
  const attached = await attachWithRetries(attachDeadlineMs);
  if (!attached) {
    say('could not attach to the inspector within the retry window — capture skipped.');
    return false;
  }
  activeWs = attached.cdp;

  const stillBlocked = (await probeHealth()).timedOut;
  say(
    `attached to ${attached.target.title || attached.target.id} after ${attached.attempts} attempt(s), `
    + `${attached.attachedAfterMs}ms since trigger — capture begins ${stillBlocked ? 'DURING' : 'AFTER'} the stall.`
  );

  const { cdp } = attached;
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 1000 }); // microseconds
  await cdp.send('Profiler.start');

  const hardCapMs = 60_000;
  const recordingDeadline = Date.now() + hardCapMs;
  let recoveredAtMs = null;
  while (Date.now() < recordingDeadline) {
    await sleep(Math.min(INTERVAL_MS, 1000));
    const probe = await probeHealth();
    if (!probe.timedOut && probe.ok) {
      recoveredAtMs = recoveredAtMs ?? Date.now();
      // Run min(60s, until health responds again + 5s): once recovered, give it
      // 5 more seconds of sampling then stop.
      if (Date.now() - recoveredAtMs >= 5000) break;
    }
  }

  const { profile } = await cdp.send('Profiler.stop');
  cdp.close();
  activeWs = null;

  mkdirSync(OUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = join(OUT_DIR, `stall-${stamp}.cpuprofile`);
  writeFileSync(outPath, JSON.stringify(profile));

  const top5 = topSelfFrames(profile, 5);
  const wallMs = (profile.timeDeltas || []).reduce((a, b) => a + b, 0) / 1000;
  say(`wrote ${outPath} (${profile.samples?.length ?? 0} samples over ${Math.round(wallMs)}ms)`);
  say(`began capture ${stillBlocked ? 'DURING' : 'AFTER'} the stall; stall first observed at ${new Date(stallStartedAtMs).toISOString()}`);
  say('TOP 5 SELF-TIME FRAMES:');
  top5.forEach(([label, ms], i) => say(`  ${i + 1}. ${Math.round(ms)}ms  ${label}`));

  return true;
}

async function watch() {
  say(`polling ${HEALTH_URL} every ${INTERVAL_MS}ms (health-timeout=${HEALTH_TIMEOUT_MS}ms, stall-ms>=${STALL_TRIGGER_MS})...`);
  let lastSeenStallAtMs = null;

  for (;;) {
    if (shuttingDown) return;
    const probe = await probeHealth();

    let trigger = null;
    if (probe.timedOut) {
      trigger = { reason: `health probe timed out after ${probe.latencyMs}ms (${probe.error || 'no response'}) — loop appears blocked right now`, stallStartedAtMs: Date.now() };
    } else if (probe.ok && probe.body) {
      const stall = probe.body?.eventLoop?.lastStall;
      const durationMs = Number(stall?.durationMs) || 0;
      // A "fresh" stall is one whose atMs we have not already reacted to — the
      // guardrail leaves lastStall in place until the next breach, so without
      // this dedup every subsequent poll would re-trigger a capture for the
      // same, already-profiled event.
      const isFresh = stall?.atMs != null && stall.atMs !== lastSeenStallAtMs;
      if (stall && isFresh && durationMs >= STALL_TRIGGER_MS && isUnattributedStall(stall)) {
        lastSeenStallAtMs = stall.atMs;
        trigger = {
          reason: `eventLoop.lastStall durationMs=${Math.round(durationMs)}ms culprit=${stall.culprit} atMs=${stall.atMs}`,
          stallStartedAtMs: stall.atMs,
        };
      }
    }

    if (trigger) {
      const captured = await captureOnce(trigger);
      if (!KEEP_RUNNING) {
        say(captured ? 'capture complete — exiting (pass --keep-running to re-arm instead).' : 'exiting after failed capture (pass --keep-running to keep watching).');
        return;
      }
      say('re-armed — resuming watch.');
      continue;
    }

    await sleep(INTERVAL_MS);
  }
}

await watch();
