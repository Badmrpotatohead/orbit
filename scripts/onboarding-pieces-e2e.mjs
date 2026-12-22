#!/usr/bin/env node
// End-to-end harness for the guided-onboarding "game pieces" route (Icon Gen).
//
// WHY: the embedded Icon Gen flow (Apollo composes a prompt → user hits Plan my
// set → Build the set → Generate → Pick Winners → Send to Apollo) kept failing in
// ways that only showed up after an app restart + manual click-through. This drives
// the REAL HTTP endpoints the embedded renderer depends on, so breaks surface here
// instead of via whack-a-mole in the UI.
//
// It exercises, in order:
//   1. IS health
//   2. Planner        POST  {IS}/api/apollo/chat         (the "Plan my set" LLM call)
//   3. Generate       POST  {IS}/api/icon-gen/generate   (SSE — the actual pieces)
//   4. Pick Winners   GET   {IS}/api/icon-passes/:proj   (WITH the gen outputDir)
//   5. Location trap  GET   {IS}/api/icon-passes/:proj   (WITHOUT outputDir — the
//                                                          "generated but empty" bug)
//   6. Handoff        POST  {ORBIT}/api/apollo/receive-icons   (opt-in; destructive)
//
// Usage:
//   node scripts/onboarding-pieces-e2e.mjs            # full run (spends a few credits)
//   SKIP_GEN=1 node scripts/onboarding-pieces-e2e.mjs # skip generation (no credits)
//   DO_HANDOFF=1 node scripts/onboarding-pieces-e2e.mjs  # also embed into Qubic (destructive)
//
// Env: IS_BASE (default http://127.0.0.1:4854), ORBIT_BASE (default http://127.0.0.1:4853),
//      OUT_DIR (default a fresh tmp dir).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const IS_BASE = process.env.IS_BASE || 'http://127.0.0.1:4854';
const ORBIT_BASE = process.env.ORBIT_BASE || 'http://127.0.0.1:4853';
const SKIP_GEN = process.env.SKIP_GEN === '1';
const DO_HANDOFF = process.env.DO_HANDOFF === '1';
const OUT_DIR = process.env.OUT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'pieces-e2e-'));
const PROJECT = 'qubic';
const SESSION_ID = 'e2e-fixed-session'; // fixed (no Math.random — deterministic reruns)

let pass = 0, fail = 0;
const log = (...a) => console.log(...a);
const ok = (name, extra = '') => { pass++; log(`  \x1b[32mPASS\x1b[0m ${name}${extra ? ' — ' + extra : ''}`); };
const bad = (name, extra = '') => { fail++; log(`  \x1b[31mFAIL\x1b[0m ${name}${extra ? ' — ' + extra : ''}`); };

async function readSse(res, onEvent) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, idx); buf = buf.slice(idx + 2);
      for (const line of chunk.split('\n')) {
        const m = line.match(/^data:\s?(.*)$/);
        if (!m) continue;
        try { onEvent(JSON.parse(m[1])); } catch { /* non-JSON keepalive */ }
      }
    }
  }
}

async function main() {
  log(`\n=== Onboarding pieces E2E ===`);
  log(`IS ${IS_BASE} · Orbit ${ORBIT_BASE}`);
  log(`outputDir ${OUT_DIR}\n`);

  // 1. Health ---------------------------------------------------------------
  log('1. IS health');
  try {
    const r = await fetch(`${IS_BASE}/api/health`, { signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    if (r.ok && j.ok) ok('health', `mode=${j.mode} port=${j.port}`);
    else bad('health', JSON.stringify(j));
  } catch (e) { bad('health', e.message); return finish(); }

  // 2. Planner (Plan my set) ------------------------------------------------
  log('\n2. Planner /api/apollo/chat  (the "Plan my set" LLM call)');
  try {
    const r = await fetch(`${IS_BASE}/api/apollo/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(45000),
      body: JSON.stringify({
        systemPrompt: 'You are an icon-set planner. Reply in one short sentence.',
        messages: [{ role: 'user', content: 'Plan a two-icon set: a coffin and a crucifix, Dracula theme.' }],
      }),
    });
    const j = await r.json();
    if (j.error) bad('planner', `endpoint returned error: ${JSON.stringify(j.error)}`);
    else if (j.text && j.text.trim()) ok('planner', `model=${j.model} · "${j.text.trim().slice(0, 60)}…"`);
    else bad('planner', `no text in response: ${JSON.stringify(j).slice(0, 120)}`);
  } catch (e) { bad('planner', e.message); }

  // 3. Generate -------------------------------------------------------------
  const genFiles = [];
  if (SKIP_GEN) {
    log('\n3. Generate — SKIPPED (SKIP_GEN=1)');
  } else {
    log('\n3. Generate /api/icon-gen/generate  (flux-schnell, 1 icon)');
    try {
      const r = await fetch(`${IS_BASE}/api/icon-gen/generate`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(120000),
        body: JSON.stringify({
          icons: [{ name: 'coffin', prompt: 'a coffin game token, bold, clean, centered, 3D-rendered, transparent background, no text' }],
          provider: 'flux-schnell', passCount: 1, sessionId: SESSION_ID, sessionName: 'E2E Dracula',
          projectId: PROJECT, outputDir: OUT_DIR, size: '1024x1024',
        }),
      });
      if (!r.ok && !String(r.headers.get('content-type')).includes('event-stream')) {
        const t = await r.text(); bad('generate', `HTTP ${r.status}: ${t.slice(0, 160)}`);
      } else {
        let errored = null;
        await readSse(r, (ev) => {
          if (ev.type === 'icon-done' && ev.filePath) genFiles.push(ev.filePath);
          if (ev.type === 'error' || ev.type === 'error-global') errored = ev.message || ev.error || 'unknown';
        });
        if (errored) bad('generate', `stream error: ${errored}`);
        else if (!genFiles.length) bad('generate', 'stream closed with zero icon-done filePaths');
        else {
          const existing = genFiles.filter(f => fs.existsSync(f));
          if (existing.length === genFiles.length) ok('generate', `${genFiles.length} file(s) written to disk`);
          else bad('generate', `${genFiles.length} reported but only ${existing.length} exist on disk`);
        }
      }
    } catch (e) { bad('generate', e.message); }
  }

  // 4. Pick Winners can see them (WITH outputDir) ---------------------------
  log('\n4. Pick Winners /api/icon-passes  (WITH gen outputDir)');
  try {
    const u = `${IS_BASE}/api/icon-passes/${PROJECT}?outputDir=${encodeURIComponent(OUT_DIR)}&sessionId=${encodeURIComponent(SESSION_ID)}&showAll=true`;
    const r = await fetch(u, { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    const list = Array.isArray(j) ? j : (j.passes || j.icons || []);
    if (SKIP_GEN) log(`  (info) ${list.length} pass(es) listed (gen skipped, so may be 0)`);
    else if (list.length >= genFiles.length && genFiles.length) ok('pick-winners-with-dir', `${list.length} pass(es) listed`);
    else bad('pick-winners-with-dir', `generated ${genFiles.length} but list shows ${list.length}`);
  } catch (e) { bad('pick-winners-with-dir', e.message); }

  // 5. No-output-dir round trip — the regression guard for the default-path fix.
  //    Generate with NO outputDir (only a projectId), then read passes with NO outputDir.
  //    Both must resolve to OUTPUT_BASE/<projectId>. Before the fix, generate defaulted to
  //    bare OUTPUT_BASE and this read found 0 ("generated but nothing in Pick Winners").
  //    Uses a throwaway projectId so it never pollutes the real Qubic passes.
  if (SKIP_GEN) {
    log('\n5. No-output-dir round trip — SKIPPED (SKIP_GEN=1)');
  } else {
    log('\n5. No-output-dir round trip  (generate + Pick Winners, both WITHOUT outputDir)');
    const NODIR_PROJECT = 'e2e-nodir';
    const nodirFiles = [];
    try {
      const r = await fetch(`${IS_BASE}/api/icon-gen/generate`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(120000),
        body: JSON.stringify({
          icons: [{ name: 'crucifix', prompt: 'a crucifix game token, bold, clean, centered, transparent background, no text' }],
          provider: 'flux-schnell', passCount: 1, sessionId: SESSION_ID, projectId: NODIR_PROJECT, size: '1024x1024',
          // deliberately NO outputDir
        }),
      });
      await readSse(r, (ev) => { if (ev.type === 'icon-done' && ev.filePath) nodirFiles.push(ev.filePath); });
    } catch (e) { bad('no-dir round trip (generate)', e.message); }

    if (!nodirFiles.length) {
      bad('no-dir round trip', 'generate produced no files');
    } else {
      try {
        const r = await fetch(`${IS_BASE}/api/icon-passes/${NODIR_PROJECT}?showAll=true`, { signal: AbortSignal.timeout(8000) });
        const j = await r.json();
        const list = Array.isArray(j) ? j : (j.passes || j.icons || []);
        if (list.length >= 1) ok('no-dir round trip', `Pick Winners found ${list.length} pass(es) with no outputDir set`);
        else bad('no-dir round trip', `generated ${nodirFiles.length} with no outputDir but Pick Winners (no outputDir) shows 0 — default-path mismatch is back`);
      } catch (e) { bad('no-dir round trip (read)', e.message); }
    }
  }

  // 5b. Nano Banana (Gemini) via Icon Gen — opt-in (set NANO=1). Verifies the gemini
  //     provider branch in /api/icon-gen/generate (fal has no gemini route).
  if (process.env.NANO === '1' && !SKIP_GEN) {
    log('\n5b. Nano Banana via Icon Gen /api/icon-gen/generate  (provider=gemini)');
    const nanoFiles = [];
    try {
      const r = await fetch(`${IS_BASE}/api/icon-gen/generate`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(120000),
        body: JSON.stringify({
          icons: [{ name: 'bat', prompt: 'a small bat game token, bold, centered, transparent background, no text' }],
          provider: 'gemini', passCount: 1, sessionId: SESSION_ID, projectId: PROJECT, outputDir: OUT_DIR, size: '1024x1024',
        }),
      });
      let err = null;
      await readSse(r, (ev) => {
        if (ev.type === 'icon-done' && ev.filePath) nanoFiles.push(ev.filePath);
        if (ev.type === 'icon-error' || ev.type === 'error') err = ev.error || ev.message;
      });
      if (err) bad('nano-banana-icongen', `stream error: ${err}`);
      else if (nanoFiles.length && nanoFiles.every(f => fs.existsSync(f))) ok('nano-banana-icongen', `${nanoFiles.length} icon(s) via Gemini`);
      else bad('nano-banana-icongen', `no files produced (${nanoFiles.length} reported)`);
    } catch (e) { bad('nano-banana-icongen', e.message); }
  }

  // 6. Handoff (opt-in, destructive) ----------------------------------------
  if (DO_HANDOFF && genFiles.length) {
    log('\n6. Handoff /api/apollo/receive-icons  (DESTRUCTIVE — embeds into Qubic)');
    try {
      const uri = 'file://' + genFiles[0];
      const r = await fetch(`${ORBIT_BASE}/api/apollo/receive-icons`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(30000),
        body: JSON.stringify({ x_icon: uri, o_icon: uri, app_icon: uri, project: PROJECT }),
      });
      const j = await r.json();
      if (j.success) ok('handoff', `embedded=${j.embedded} guided=${j.guided || false}`);
      else bad('handoff', j.error || JSON.stringify(j));
    } catch (e) { bad('handoff', e.message); }
  } else {
    log('\n6. Handoff — SKIPPED (set DO_HANDOFF=1 to run; it embeds into the real Qubic project)');
  }

  finish();
}

function finish() {
  log(`\n=== ${pass} passed, ${fail} failed ===\n`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('harness crashed:', e); process.exit(2); });
