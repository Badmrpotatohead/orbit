#!/usr/bin/env node
/**
 * dev-resume-onboarding.mjs — DEV launcher that resumes guided onboarding at a
 * chosen step, then boots Orbit. No running server, no devtools fetch.
 *
 * It rewrites ~/.orbit/config.json to the exact state that step expects, prunes
 * anything produced AFTER that step (so the resume is clean), and launches Orbit
 * with `npm start`.
 *
 *   Pre-build target  → deletes the Qubic project (config entry + on-disk dir).
 *   Icon-phase target → keeps Qubic, resets icon state so those steps replay.
 *   Foundation target → keeps Qubic + icons, replays the foundation narration.
 *
 * Usage:
 *   node scripts/dev-resume-onboarding.mjs            # interactive menu
 *   node scripts/dev-resume-onboarding.mjs <step>     # jump straight to a step
 *   node scripts/dev-resume-onboarding.mjs <step> --dry   # preview, don't write/launch
 *
 * Double-click entry point: "Resume Onboarding.command" at the repo root.
 */

import { readFileSync, writeFileSync, copyFileSync, existsSync, rmSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, execSync } from '../src/managed-child-process.js';
import readline from 'node:readline';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(__dirname);
const ORBIT_DIR = process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit');
const CONFIG_PATH = join(ORBIT_DIR, 'config.json');

const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Terminate a running Orbit so the fresh launch actually re-reads our config.
// THE bug this fixes: on mac the npm prestart sweep no-ops, so a running Orbit
// keeps port 4853 and Electron's single-instance lock just refocuses the old
// window — the config we wrote is never re-read ("loaded me to the same place").
// We target ONLY Orbit: the server pidfile + its Electron parent, plus whoever
// listens on 4853 (Orbit's port — Image Studio uses 4854, so it's untouched).
async function killRunningOrbit() {
  const pids = new Set();
  const addParent = (pid) => { try { const pp = execSync(`ps -o ppid= -p ${pid}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); if (pp && pp !== '1' && pp !== '0') pids.add(Number(pp)); } catch { /* gone */ } };
  try {
    const raw = JSON.parse(readFileSync(join(ORBIT_DIR, 'orbit.pid'), 'utf8'));
    if (raw && raw.pid) { pids.add(Number(raw.pid)); addParent(raw.pid); }
  } catch { /* no pidfile */ }
  try { execSync('lsof -ti tcp:4853', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().split(/\s+/).filter(Boolean).forEach((p) => { const n = Number(p); pids.add(n); addParent(n); }); } catch { /* nothing on 4853 */ }
  if (!pids.size) return false;
  console.log(`  Stopping running Orbit (pids: ${[...pids].join(', ')})…`);
  for (const p of pids) { try { process.kill(p, 'SIGTERM'); } catch { /* already gone */ } }
  // Wait for port 4853 to free; escalate to SIGKILL if it lingers.
  for (let i = 0; i < 20; i++) {
    await _sleep(400);
    let held = false;
    try { held = !!execSync('lsof -ti tcp:4853', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { held = false; }
    if (!held) return true;
    if (i === 8) { for (const p of pids) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } } }
  }
  console.log('  ⚠︎ Orbit port 4853 still held — the launch may refocus the old window instead of restarting.');
  return true;
}

// Clear the Apollo chat so a resume opens a clean, IN-ORDER transcript at the target step —
// otherwise the resumed step's narration appends under the old messages (out of order). Runs
// after Orbit is stopped (DB unlocked). Uses the sqlite3 CLI so we don't load the electron-built
// better-sqlite3 from plain node. The onboarding chat is the only Apollo conversation on a test
// setup, so clearing the table is the clean-slate we want.
function clearApolloChat() {
  const db = join(ORBIT_DIR, 'queue.db');
  if (!existsSync(db)) return;
  try {
    execSync(`sqlite3 ${JSON.stringify(db)} "DELETE FROM apollo_conversations;"`, { stdio: ['ignore', 'ignore', 'ignore'] });
    console.log('  Cleared the Apollo chat so the resumed step starts clean and in order.');
  } catch (e) { console.log(`  (couldn't clear Apollo chat — resume will still work, chat may be out of order: ${e.message})`); }
}

// Canonical guided-onboarding order. Keep in sync with
// src/apollo/onboarding-milestones.js → GUIDED_ONBOARDING_STATE_ORDER.
const ORDER = [
  'opening', 'path_choice', 'qubic_create', 'qubic_play_vanilla', 'q1_vibe', 'q1_vibe_confirm',
  'q3_theme', 'build_prompt_prepare', 'build_prompt_approval', 'build_prompt_queued',
  'qubic_play_themed', 'icons_intro', 'app_icon_intro', 'icons_embed',
  'foundation_agent', 'foundation_mcp', 'foundation_import', 'complete',
];

// Curated, friendly resume points. Each maps to an internal step; the state +
// pruning are DERIVED from that step's position in ORDER, so this list only
// needs a label + step.
const TARGETS = [
  { label: 'Create Qubic demo project',           step: 'qubic_create' },
  { label: 'Play Qubic in Arcade',                step: 'qubic_play_vanilla' },
  { label: 'Very start — vibe question',            step: 'q1_vibe' },
  { label: 'Theme choice (light / dark)',           step: 'q3_theme' },
  { label: 'Build prompt ready to send',            step: 'build_prompt_approval' },
  { label: 'Themed Qubic just built — play it',     step: 'qubic_play_themed' },
  { label: 'Make game pieces (X / O)',              step: 'icons_intro' },
  { label: 'App icon',                              step: 'app_icon_intro' },
  { label: 'Embed pieces + unlock worlds',          step: 'icons_embed' },
  { label: 'Connect coding agent',                  step: 'foundation_agent' },
  { label: 'Connect your AI (MCP drag guide)',      step: 'foundation_mcp' },
  { label: 'Import a real project',                 step: 'foundation_import' },
];

function idx(step) { return ORDER.indexOf(step); }

// Human summary of what each step keeps vs. wipes — shown in the menu + on apply.
function pruneSummary(step) {
  const t = idx(step);
  const qubic = t >= idx('qubic_play_vanilla');
  const icons = t >= idx('foundation_agent');
  const pieces = t >= idx('icons_embed');
  if (!qubic) return 'deletes Qubic build + all icons';
  if (!pieces) return 'keeps Qubic, resets pieces + app icon';
  if (!icons) return 'keeps Qubic + pieces, resets app icon';
  return 'keeps Qubic + icons';
}

function computeState(cfg, step, { vibe, theme }) {
  const t = idx(step);
  const at = (name) => t >= idx(name);
  const s = cfg.settings = cfg.settings || {};
  s.onboardingPlanner = 'apollo';
  s.onboardingPath = 'guided';
  s.showOnboarding = true;
  s.onboardingComplete = at('complete');

  const m = s.onboardingMilestones = s.onboardingMilestones || {};
  m.qubicBuildQueued = at('build_prompt_queued');
  m.qubicBuilt       = at('qubic_play_themed');
  m.qubicPlayed      = at('icons_intro');
  m.readyForIcons    = at('icons_intro');
  m.iconsEmbedded    = at('foundation_agent'); // all icon steps behind us
  m.appIconSet       = at('icons_embed');
  m.completedOnboarding = at('complete');

  const gs = s.apolloGuidedOnboarding = s.apolloGuidedOnboarding || {};
  gs.currentStep = step;
  gs.answers = { ...(gs.answers || {}), vibe, theme };
  gs.buildPromptPrepared = at('build_prompt_approval');
  gs.buildPromptQueued   = at('build_prompt_queued');
  gs.completedOnboarding = at('complete');
  gs.piecesPrefilled = false;
  gs.piecesExpressPending = false;
  if (!gs.pieces) gs.pieces = { selected: {}, pending: null };
  // Clear picked pieces unless we're past the whole icon phase.
  if (!at('icons_embed')) gs.pieces.selected = {};
  gs.pieces.pending = null;
  // Replay foundation narration (and its MCP drag-guide card) on every resume
  // into Phase 3 by forgetting what was already narrated.
  gs.foundationNarrated = {};
  return { qubicShouldExist: at('qubic_play_vanilla'), iconsShouldExist: at('foundation_agent') };
}

// Returns the on-disk path that WILL be deleted (or null). Does not delete —
// caller confirms first, then calls doPrune().
function planPrune(cfg, { qubicShouldExist }) {
  if (!qubicShouldExist && cfg.projects && cfg.projects.qubic) {
    const p = cfg.projects.qubic.path;
    return (p && existsSync(p)) ? p : '__entry_only__';
  }
  return null;
}

function doPrune(cfg, plan, dry, logs) {
  if (!plan) return;
  logs.push(`- remove project entry: projects.qubic`);
  if (plan !== '__entry_only__') {
    logs.push(`- delete on-disk build: ${plan}`);
    if (!dry) rmSync(plan, { recursive: true, force: true });
  }
  if (!dry) delete cfg.projects.qubic;
}

function confirm(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (ans) => { rl.close(); resolve(/^y(es)?$/i.test(String(ans || '').trim())); });
  });
}

function askMenu() {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    console.log('\n  Resume Orbit onboarding at which step?\n');
    TARGETS.forEach((tgt, i) => {
      const n = String(i + 1).padStart(2, ' ');
      console.log(`   ${n})  ${tgt.label.padEnd(34)} — ${pruneSummary(tgt.step)}`);
    });
    console.log('');
    rl.question('  Enter a number (or q to quit): ', (ans) => {
      rl.close();
      const a = String(ans || '').trim().toLowerCase();
      if (a === 'q' || a === '') return resolve(null);
      const n = parseInt(a, 10);
      if (Number.isInteger(n) && n >= 1 && n <= TARGETS.length) return resolve(TARGETS[n - 1].step);
      // also accept a raw step name
      if (ORDER.includes(a)) return resolve(a);
      console.log('  Not a valid choice.');
      return resolve(null);
    });
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const dry = argv.includes('--dry');
  const stepArg = argv.find((a) => !a.startsWith('--'));

  if (!existsSync(CONFIG_PATH)) {
    console.error(`\n  No Orbit config at ${CONFIG_PATH}. Launch Orbit once first.\n`);
    process.exit(1);
  }

  let step = stepArg;
  if (step && !ORDER.includes(step)) {
    console.error(`\n  Unknown step "${step}". Valid: ${ORDER.join(', ')}\n`);
    process.exit(1);
  }
  if (!step) step = await askMenu();
  if (!step) { console.log('  Cancelled.'); process.exit(0); }

  const cfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  const prevAnswers = cfg.settings?.apolloGuidedOnboarding?.answers || {};
  const vibe = prevAnswers.vibe || 'matrix';
  const theme = prevAnswers.theme || 'dark';

  const derived = computeState(cfg, step, { vibe, theme });
  const plan = planPrune(cfg, derived);

  console.log(`\n  → Resuming at: ${step}  (vibe=${vibe}, theme=${theme})`);
  console.log(`    ${pruneSummary(step)}`);

  // Confirm before any real on-disk delete (skipped with --yes or --dry).
  if (plan && plan !== '__entry_only__' && !dry && !argv.includes('--yes')) {
    const ok = await confirm(`\n  This deletes the folder:\n    ${plan}\n  Continue? [y/N]: `);
    if (!ok) { console.log('  Cancelled — nothing changed.'); process.exit(0); }
  }

  const logs = [];
  doPrune(cfg, plan, dry, logs);
  logs.forEach((l) => console.log(`    ${l}`));

  if (dry) {
    console.log('\n  --dry: no changes written, Orbit not launched.\n');
    process.exit(0);
  }

  // Stop any running Orbit BEFORE writing, so its shutdown can't clobber our config and the
  // fresh launch actually re-reads it. Only when we're really launching on the real ~/.orbit
  // (skip for a scratch ORBIT_CONFIG_DIR or DEV_RESUME_NO_LAUNCH test run).
  if (process.env.DEV_RESUME_NO_LAUNCH !== '1' && !process.env.ORBIT_CONFIG_DIR) {
    try { await killRunningOrbit(); } catch (e) { console.log(`  (couldn't stop running Orbit: ${e.message})`); }
    clearApolloChat();
  }

  // Back up, then write atomically.
  try { copyFileSync(CONFIG_PATH, CONFIG_PATH + '.bak-resume'); } catch { /* best-effort */ }
  const tmp = CONFIG_PATH + '.tmp-resume';
  writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
  renameSync(tmp, CONFIG_PATH);
  console.log(`\n  State written.`);

  if (process.env.DEV_RESUME_NO_LAUNCH === '1') {
    console.log('  DEV_RESUME_NO_LAUNCH=1 — state written, Orbit not launched.\n');
    process.exit(0);
  }
  console.log(`  Launching Orbit…\n`);

  const child = spawn('npm', ['start'], { cwd: REPO_ROOT, stdio: 'inherit' });
  child.on('exit', (code) => process.exit(code || 0));
}

main().catch((err) => { console.error(err); process.exit(1); });
