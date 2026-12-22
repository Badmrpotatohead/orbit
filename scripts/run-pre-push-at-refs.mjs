#!/usr/bin/env node
// scripts/run-pre-push-at-refs.mjs
//
// Runs whole-tree gates against the TIP of each ref being pushed in one scratch
// worktree per ref, with the canonical dependency tree linked in. Credential
// introductions are inspected directly in the already resolved outgoing ranges.
//
// It judged every pushed commit separately until 2026-09-05. #7184 pushed 15 commits,
// which meant 15 checkouts and 75 test runs, about 45 minutes; master moved three times
// while it ran and the push was rejected non-fast-forward, so the range grew and the
// next attempt was slower still. Whole-tree gates judge only the tip; the
// credential gate checks history because intermediate commits remain published.
//
// ── WHY THERE IS A SWEEP AND NOT JUST A `finally` ────────────────────────────────
// Until 2026-09-07 the only thing that removed a scratch checkout was the `finally` in
// `runAtCommit`. A `finally` unwinds on a thrown error and on a clean return; it does
// NOT unwind when the process is killed — Ctrl+C on a push, a hook timeout, or Orbit
// tree-killing the run that owns the push. Every one of those left a full checkout AND
// a live junction into the canonical `node_modules` behind, and then nothing ever
// removed it: the startup reaper deliberately skipped any registration whose directory
// still existed, so it only ever collected registrations that were already dangling.
// 133 checkouts had accumulated by 2026-09-07, 128 still holding a live junction, and
// the rate was rising — 58 of them arrived on the last day alone.
//
// Cleanup is therefore three layers, and the process-death case is the one that matters:
//   1. `finally`              — the normal path, including a thrown error.
//   2. signal + exit handlers — Ctrl+C and polite kills.
//   3. `sweepScratchWorktrees()` at startup — everything else: SIGKILL, tree-kills,
//      power loss, and the backlog left by earlier versions of this script.
// All three go through `removeScratchWorktree`, which refuses any path that is not a
// `pre-push-commit-*` directory under `.orbit/tmp`, and detaches every link in it before
// anything recursive runs.
import { spawnSync } from '../src/managed-child-process.js';
import { managedWorktreeRoots } from '../src/managed-worktree-locations.js';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkDependencyTree } from './dependency-tree-preflight.mjs';
import { listPushedRanges } from './git-push-source.mjs';
import { scanOutgoingRanges } from './git-secret-introductions.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRATCH_ROOT = path.join(REPO_ROOT, '.orbit', 'tmp');
const SCRATCH_PREFIX = 'pre-push-commit-';
const PRE_PUSH_SCRATCH_WORKTREE = /[\\/]\.orbit[\\/]tmp[\\/]pre-push-commit-[^\\/]+$/i;

// A checkout younger than this may belong to a push that is still running and did not
// lock its checkout — an older build of this script, mid-migration. The hook's whole
// budget is three minutes, so fifteen is a wide margin around a live run.
const STALE_AFTER_MS = 15 * 60 * 1000;
// A large backlog must not turn one push into a half-hour cleanup job. Steady state is
// zero leaks, so this only bites while draining history; `--sweep-all` drains the rest
// deliberately, outside a push. The override exists so a test can pin how much a single
// run collects; it changes HOW MANY checkouts are swept, never WHICH paths are eligible.
const SWEEP_LIMIT_OVERRIDE = Number.parseInt(process.env.ORBIT_PRE_PUSH_SWEEP_LIMIT || '', 10);
const MAX_SWEEPS_PER_RUN = Number.isInteger(SWEEP_LIMIT_OVERRIDE) && SWEEP_LIMIT_OVERRIDE >= 0
  ? SWEEP_LIMIT_OVERRIDE
  : 12;
const LOCK_HOST = hostname();

function argumentValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] || null : null;
}

function git(args) {
  const result = spawnSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: process.platform === 'win32',
  });
  if (result.status !== 0) throw new Error((result.stderr || '').trim() || `git ${args.join(' ')} exited ${result.status}`);
  return result;
}

function parseWorktreeList(output) {
  return output
    .split(/\r?\n\r?\n/)
    .map((block) => {
      const lines = block.split(/\r?\n/);
      const worktree = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length) || null;
      const lockedLine = lines.find((line) => line === 'locked' || line.startsWith('locked '));
      return {
        worktree,
        locked: Boolean(lockedLine),
        lockReason: lockedLine?.slice('locked'.length).trim() || null,
      };
    })
    .filter(({ worktree }) => worktree);
}

// ── The path guard ───────────────────────────────────────────────────────────────
// Nothing below removes anything until this has passed. Two independent conditions,
// because the cost of being wrong is the repository: the resolved path must sit under
// `.orbit/tmp`, and it must be a `pre-push-commit-*` leaf. A caller that hands this a
// worktree belonging to the dependency pool, a run, or the canonical checkout gets an
// exception, not a deletion.
//
// The name test alone is not enough, and a live example proves it: a dependency-pool slot
// is itself a worktree, so `.worktrees/dependency-pool/slot-1/.orbit/tmp/pre-push-commit-*`
// is registered, matches the name pattern, and belongs to someone else entirely. Only
// THIS checkout's `.orbit/tmp` is ours to collect.
function isScratchCheckout(target) {
  const resolved = path.resolve(target);
  const relative = path.relative(path.resolve(SCRATCH_ROOT), resolved);
  const contained = Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
  return contained && PRE_PUSH_SCRATCH_WORKTREE.test(resolved);
}

function assertScratchCheckout(target) {
  const resolved = path.resolve(target);
  if (!isScratchCheckout(resolved)) {
    throw new Error(`refusing to touch a path that is not a pre-push scratch checkout under .orbit/tmp: ${resolved}`);
  }
  return resolved;
}

// ── Detach every link before anything recursive runs ─────────────────────────────
//
// This is the guard the 2026-09-01 incident bought. The runner junctions
// `checkout/node_modules` at the real `node_modules`; `git worktree remove --force`
// walks THROUGH the junction on Windows and deletes the target's contents. Eight gates
// per push, two pushes, and `debug`, `acorn`, `chokidar` and `better-sqlite3` were gone
// from the real tree. It is the same hazard CLAUDE.md documents for `npm ci` through a
// worktree link, arriving by a different route.
//
// The link must be gone BEFORE anything recursive touches this directory. On Windows it
// is a junction: `rmdirSync` removes the reparse point itself and never follows it —
// that is the whole reason it is used here instead of `rmSync(recursive)`. On
// macOS/Linux it is a plain symlink, which `rmdirSync` cannot remove (ENOTDIR);
// `unlinkSync(link)` removes the symlink itself and never follows it either. Using
// rmdirSync everywhere is why every push on the Mac left a 500 MB scratch checkout
// behind (37 of them by 2026-09-03).
//
// It sweeps the whole top level rather than `node_modules` alone. The sweep inherits
// checkouts this version of the script did not create, and "the only link is the one we
// made" is an assumption about code that is no longer running. Anything link-shaped is
// detached, so nothing recursive can ever follow one.
function detachDependencyLinks(checkout) {
  const target = assertScratchCheckout(checkout);
  let entries;
  try {
    entries = readdirSync(target, { withFileTypes: true });
  } catch (error) {
    // Already gone: nothing to detach, and nothing that could be followed.
    if (error?.code === 'ENOENT') return { linkDetached: true, remaining: [], error: null };
    return { linkDetached: false, remaining: [], error: `${error.code || ''} ${error.message}`.trim() };
  }

  const remaining = [];
  let lastError = null;
  for (const entry of entries) {
    const link = path.join(target, entry.name);
    const linkStat = lstatSync(link, { throwIfNoEntry: false });
    if (!linkStat || !linkStat.isSymbolicLink()) continue;

    // A Windows directory junction needs rmdirSync; a Windows file symlink needs
    // unlinkSync. Neither one follows the link, so trying both in turn is safe.
    try {
      if (process.platform === 'win32') rmdirSync(link); else unlinkSync(link);
    } catch (error) {
      lastError = `${error.code || ''} ${error.message}`.trim();
      try {
        unlinkSync(link);
        lastError = null;
      } catch (fallbackError) {
        lastError = `${fallbackError.code || ''} ${fallbackError.message}`.trim();
      }
    }
    if (lstatSync(link, { throwIfNoEntry: false })) remaining.push(link);
  }
  return { linkDetached: remaining.length === 0, remaining, error: lastError };
}

// Read-only companion to `detachDependencyLinks`, for `--sweep-all --dry-run`: names the
// links a real sweep would have to detach first, so a backlog can be inspected before
// anything is deleted. A junction in this list is the whole reason the dry run exists.
function listTopLevelLinks(checkout) {
  const target = assertScratchCheckout(checkout);
  try {
    return readdirSync(target, { withFileTypes: true })
      .map((entry) => path.join(target, entry.name))
      .filter((link) => lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink())
      .map((link) => path.basename(link));
  } catch {
    return [];
  }
}

function unlockScratchWorktree(target, registration) {
  if (!registration?.locked) return;
  try {
    git(['worktree', 'unlock', target]);
  } catch {
    // An unlock failure is not fatal by itself; the removal below reports the real error.
  }
}

// The single removal path. Nothing else in this file removes a worktree.
function removeScratchWorktree(checkout, registration = null) {
  const target = assertScratchCheckout(checkout);
  const { linkDetached, remaining, error } = detachDependencyLinks(target);

  if (!linkDetached) {
    // REFUSE rather than force. A leftover scratch directory is a tidiness problem
    // someone notices; deleting through a live link to the canonical dependency tree is
    // a repo-wide outage. Leaving it also leaves the evidence — and unlike before, the
    // startup sweep retries it on the next push, once whatever held the link let go.
    console.error(`[pre-push-commit] REFUSING to remove ${target}: ${remaining.length} link(s) could not be detached${error ? ` (${error})` : ''}.`);
    for (const stillLinked of remaining) console.error(`[pre-push-commit]   still linked: ${stillLinked}`);
    console.error('[pre-push-commit] Remove the junction manually before deleting that directory — a recursive delete would follow it into the real dependency tree.');
    return false;
  }

  unlockScratchWorktree(target, registration);

  try {
    git(['worktree', 'remove', '--force', target]);
    return true;
  } catch (removeError) {
    // Git refused — a stray file handle is the usual reason on Windows. Every link is
    // already detached and the path has passed `assertScratchCheckout`, so a recursive
    // delete cannot reach outside the scratch directory. Deleting the tree and then
    // clearing the registration is the honest fallback. Deliberately NOT
    // `git worktree prune`, which would also drop unrelated absent registrations owned
    // by dependency-pool and run machinery.
    try {
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (deleteError) {
      console.error(`[pre-push-commit] Could not remove ${target}: ${removeError.message} / ${deleteError.message}`);
      return false;
    }
    if (existsSync(target)) {
      console.error(`[pre-push-commit] Could not remove ${target}: ${removeError.message}`);
      return false;
    }
    try {
      git(['worktree', 'remove', '--force', target]);
    } catch {
      // The directory is gone; a surviving registration is cosmetic, and the next sweep
      // collects it through the absent-registration path.
    }
    return true;
  }
}

// ── Who owns a scratch checkout ──────────────────────────────────────────────────
// A sweep must never collect a checkout belonging to a push that is still running, and
// two pushes can overlap. Each run locks its own checkout with its pid and host, so the
// sweep can ask "is that process still alive?" instead of guessing from a clock.
function lockReasonFor(pid) {
  return `pre-push scratch pid=${pid} host=${LOCK_HOST}`;
}

function parseLockOwner(lockReason) {
  const match = /^pre-push scratch pid=(\d+) host=(.+)$/.exec(lockReason || '');
  if (!match) return null;
  return { pid: Number(match[1]), host: match[2] };
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user — still alive.
    return error?.code === 'EPERM';
  }
}

function scratchAgeMs(target) {
  try {
    const stat = statSync(target);
    return Date.now() - Math.min(stat.mtimeMs, stat.birthtimeMs || stat.mtimeMs);
  } catch {
    return Number.POSITIVE_INFINITY; // absent: nothing can be using it
  }
}

const activeCheckouts = new Set();

// ── Layer 3: the backstop ────────────────────────────────────────────────────────
// Collects scratch checkouts that no live push owns: registered-but-dangling (all the
// old reaper did) and, now, registered-or-loose directories still on disk — which
// nothing collected, which is why 133 accumulated. Unrelated worktrees stay untouchable:
// the prefix test and `isScratchCheckout` both have to pass.
function sweepScratchWorktrees({ all = false, dryRun = false } = {}) {
  const candidates = new Map();
  for (const registration of parseWorktreeList(git(['worktree', 'list', '--porcelain']).stdout)) {
    if (!PRE_PUSH_SCRATCH_WORKTREE.test(registration.worktree)) continue;
    if (!isScratchCheckout(registration.worktree)) {
      // Same name, different repository root — a dependency-pool slot or a run worktree
      // has its own `.orbit/tmp`. Skipping is the whole point of the containment check;
      // aborting the sweep over it would let one foreign registration stop all cleanup.
      console.error(`[pre-push-commit] Not ours, leaving alone: ${registration.worktree}`);
      continue;
    }
    candidates.set(path.resolve(registration.worktree), registration);
  }
  try {
    for (const entry of readdirSync(SCRATCH_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(SCRATCH_PREFIX)) continue;
      const loose = path.resolve(SCRATCH_ROOT, entry.name);
      if (!candidates.has(loose)) candidates.set(loose, null);
    }
  } catch {
    // No scratch root yet — nothing to sweep.
  }

  // Eligibility first, then ORDER, because a capped sweep has to spend its budget on the
  // checkouts it is most certain about. A checkout whose recorded owner pid is gone is
  // provably abandoned; an unlocked one is only probably abandoned, inferred from a clock.
  const eligible = [];
  for (const [target, registration] of candidates) {
    if (activeCheckouts.has(target)) continue;

    const owner = parseLockOwner(registration?.lockReason);
    if (owner && owner.host === LOCK_HOST && owner.pid !== process.pid && processIsAlive(owner.pid)) {
      continue; // another push is using it right now
    }
    if (!owner && !all && scratchAgeMs(target) < STALE_AFTER_MS) {
      // Unlocked and recently touched: a concurrent push from a build that predates the
      // locking scheme, or a `git worktree add` still in flight. Leave it to the next sweep.
      continue;
    }
    if (registration?.locked && !owner && registration.lockReason && registration.lockReason !== 'initializing') {
      console.error(`[pre-push-commit] Leaving locked worktree registered (${registration.lockReason}): ${target}`);
      continue;
    }
    const ageMs = scratchAgeMs(target);
    const present = existsSync(target);
    eligible.push({ target, registration, present, priority: owner ? 0 : 1, ageMs });
  }
  // Present-and-provably-abandoned first, then present-and-stale, oldest first. The cap
  // exists to bound wall time, and deleting a directory is where the time goes — so a
  // dangling registration whose directory is already gone costs nothing and is never
  // deferred behind one.
  eligible.sort((a, b) => Number(a.present) - Number(b.present) || a.priority - b.priority || b.ageMs - a.ageMs);

  let swept = 0;
  let deferred = 0;
  for (const { target, registration, present } of eligible) {
    if (present && !all && swept >= MAX_SWEEPS_PER_RUN) {
      deferred += 1;
      continue;
    }
    if (dryRun) {
      const links = present ? listTopLevelLinks(target) : [];
      console.error(`[pre-push-commit] would sweep: ${target}${links.length ? ` — detaching first: ${links.join(', ')}` : ''}`);
      if (present) swept += 1;
      continue;
    }
    if (removeScratchWorktree(target, registration)) {
      if (present) swept += 1;
      console.error(`[pre-push-commit] Swept stale scratch checkout: ${target}`);
    }
  }

  if (swept) console.error(`[pre-push-commit] ${dryRun ? 'Would sweep' : 'Swept'} ${swept} stale scratch checkout(s).`);
  if (deferred) {
    console.error(`[pre-push-commit] ${deferred} more stale scratch checkout(s) remain; they are collected a few per push, or all at once with: node scripts/run-pre-push-at-refs.mjs --sweep-all`);
  }
  return { swept, deferred };
}

// ── Layer 2: signals and exit ────────────────────────────────────────────────────
// `finally` covers a thrown error; it does not cover the process being killed. Ctrl+C on
// a push and a polite kill both arrive as signals, and both used to leave a checkout and
// a live junction behind. SIGKILL still cannot be caught — that is what the sweep is for.
function cleanupActiveCheckouts() {
  for (const target of [...activeCheckouts]) {
    try {
      removeScratchWorktree(target, { locked: true, lockReason: lockReasonFor(process.pid) });
    } catch (error) {
      console.error(`[pre-push-commit] cleanup failed for ${target}: ${error.message}`);
    }
    activeCheckouts.delete(target);
  }
}

let handlersInstalled = false;
function installCleanupHandlers() {
  if (handlersInstalled) return;
  handlersInstalled = true;
  process.on('exit', cleanupActiveCheckouts);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    try {
      process.on(signal, () => {
        cleanupActiveCheckouts();
        process.exit(1);
      });
    } catch {
      // Not every signal exists on every platform.
    }
  }
}

function parseCommands() {
  const firstNamedCommand = process.argv.indexOf('--command');
  if (firstNamedCommand < 0) {
    const separator = process.argv.indexOf('--');
    const argv = separator >= 0 ? process.argv.slice(separator + 1) : [];
    if (!argv.length) throw new Error('command is required after --');
    return [{ name: argv.join(' '), argv }];
  }

  const commands = [];
  let index = firstNamedCommand;
  while (index < process.argv.length) {
    if (process.argv[index] !== '--command') throw new Error(`unexpected argument after command groups: ${process.argv[index]}`);
    const name = process.argv[index + 1];
    if (!name) throw new Error('each --command requires a gate name');
    index += 2;
    const argv = [];
    while (index < process.argv.length && process.argv[index] !== '--command') {
      argv.push(process.argv[index]);
      index += 1;
    }
    if (!argv.length) throw new Error(`gate "${name}" requires a command`);
    commands.push({ name, argv });
  }
  return commands;
}

// A push can originate in a plain `git worktree add` checkout, which intentionally
// has no dependency tree of its own.  Resolve the source before materializing the
// disposable gate checkout; the link itself is still created only inside that
// checkout and removed by `removeScratchWorktree` before any recursive cleanup.
export function resolveDependencySource({
  repoRoot = REPO_ROOT,
  commonGitDir = null,
  exists = existsSync,
  readDirectory = readdirSync,
} = {}) {
  const pushingWorktree = path.join(repoRoot, 'node_modules');
  const resolvedCommonGitDir = commonGitDir || git(['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim();
  const mainWorktree = path.dirname(path.resolve(resolvedCommonGitDir));
  const canonicalWorktree = path.join(mainWorktree, 'node_modules');
  const dependencyPools = managedWorktreeRoots(mainWorktree).map(root => path.join(root, 'dependency-pool'));
  const poolPatterns = dependencyPools.map(root => path.join(root, 'slot-*', 'node_modules'));
  const tried = [pushingWorktree, canonicalWorktree, ...poolPatterns];

  if (exists(pushingWorktree)) return { path: pushingWorktree, source: 'pushing worktree', tried };
  if (exists(canonicalWorktree)) return { path: canonicalWorktree, source: 'main worktree', tried };

  for (const dependencyPool of dependencyPools) {
    try {
      const slots = readDirectory(dependencyPool, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^slot-[^\\/]+$/i.test(entry.name))
        .map((entry) => path.join(dependencyPool, entry.name, 'node_modules'))
        .sort((left, right) => left.localeCompare(right));
      const readySlot = slots.find((candidate) => exists(candidate));
      if (readySlot) return { path: readySlot, source: 'dependency-pool slot', tried };
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  throw new Error(`dependency tree is missing; tried pushing worktree (${pushingWorktree}), main worktree (${canonicalWorktree}), and dependency-pool slots (${poolPatterns.join(', ')})`);
}

function runAtCommit(commit, commands) {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const checkout = path.resolve(mkdtempSync(path.join(SCRATCH_ROOT, SCRATCH_PREFIX)));
  // Registered before the worktree exists, so a signal arriving mid-`worktree add` still
  // finds the path to clean up.
  activeCheckouts.add(checkout);
  rmSync(checkout, { recursive: true, force: true });
  git(['worktree', 'add', '--quiet', '--detach', checkout, commit]);
  try {
    // Claims the checkout for this process, so a concurrent push's sweep leaves it alone.
    git(['worktree', 'lock', '--reason', lockReasonFor(process.pid), checkout]);
  } catch {
    // Losing the lock costs the sweep its precise signal, not its safety: the age guard
    // still keeps a live checkout out of another run's sweep.
  }
  console.error(`[pre-push-commit] materialized ${commit}: ${checkout}`);
  try {
    const dependency = resolveDependencySource();
    const dependencySource = dependency.path;
    console.error(`[pre-push-commit] dependency source (${dependency.source}): ${dependencySource}`);
    symlinkSync(dependencySource, path.join(checkout, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    // Gates never inherit the invoking Electron/server configuration.  Their
    // source tree is a disposable checkout and their state directory is a
    // disposable sibling, so an accidental queue import cannot discover or
    // initialise the operator's ~/.orbit.
    const isolatedConfigDir = path.join(checkout, '.orbit-gate-config');
    mkdirSync(isolatedConfigDir, { recursive: true });
    return commands.map(({ name, argv }) => {
      console.error(`[pre-push-commit] ${commit} — ${name}: ${argv.join(' ')}`);
      const [executable, ...args] = argv;
      const startedAt = Date.now();
      const result = spawnSync(executable, args, {
        cwd: checkout,
        encoding: 'utf8',
        windowsHide: process.platform === 'win32',
        env: { ...process.env, ORBIT_PRE_PUSH_COMMIT: commit, ORBIT_CONFIG_DIR: isolatedConfigDir },
        maxBuffer: 64 * 1024 * 1024,
      });
      const output = [result.stdout, result.stderr].filter(Boolean).join(result.stdout && result.stderr ? '\n' : '');
      return {
        name,
        elapsedMs: Date.now() - startedAt,
        status: result.error ? 1 : result.status ?? 1,
        output: result.error ? `${output}${output ? '\n' : ''}${result.error.message}` : output,
      };
    });
  } finally {
    // Clean return, gate failure, and thrown error all land here. Removal detaches every
    // link first and refuses any path that is not a scratch checkout — see
    // `removeScratchWorktree`, which is also what the signal handlers and the sweep call.
    removeScratchWorktree(checkout, { locked: true, lockReason: lockReasonFor(process.pid) });
    activeCheckouts.delete(checkout);
  }
}

function tailLines(output, count = 25) {
  return output.trimEnd().split(/\r?\n/).slice(-count).join('\n');
}

function reportResults(commands, resultsByName, resultsFile) {
  const ledger = [];
  let failed = false;
  for (const { name } of commands) {
    const runs = resultsByName.get(name) || [];
    const seconds = (runs.reduce((total, run) => total + (run.elapsedMs || 0), 0) / 1000).toFixed(1);
    const failures = runs.filter(({ status }) => status !== 0);
    if (!failures.length) {
      console.log(`[pre-push] ${name}... ok (${seconds}s)`);
      ledger.push(`PASS|${name}`);
      continue;
    }

    failed = true;
    console.log(`[pre-push] ${name}... FAILED (${seconds}s)`);
    ledger.push(`FAIL|${name}`);
    for (const failure of failures) {
      console.error(`[pre-push-commit] ${failure.commit} failed ${name}`);
      const tail = tailLines(failure.output);
      if (tail) console.error(tail);
    }
  }
  if (resultsFile) writeFileSync(resultsFile, `${ledger.join('\n')}\n`, 'utf8');
  return failed ? 1 : 0;
}

function main() {
  installCleanupHandlers();

  // Deliberate, unbounded drain of a backlog. Run it outside a push, never from the hook.
  // Pair it with --dry-run first: the listing names every link that would be detached, and
  // a junction into the canonical dependency tree is exactly what you want to see named
  // before anything is deleted.
  if (process.argv.includes('--sweep-all')) {
    const dryRun = process.argv.includes('--dry-run');
    const { swept } = sweepScratchWorktrees({ all: true, dryRun });
    console.log(`[pre-push-commit] ${dryRun ? 'would sweep' : 'swept'} ${swept} scratch checkout(s).`);
    return;
  }

  const refsFile = argumentValue('--refs-file');
  const resultsFile = argumentValue('--results-file');
  const commands = parseCommands();
  // Before anything is materialized: without a dependency tree every gate would fail
  // for the same reason, which reads as six separate regressions (#8015).
  if (!checkDependencyTree({ purpose: 'pre-push', repoRoot: REPO_ROOT })) {
    process.exitCode = 1;
    return;
  }
  sweepScratchWorktrees();

  // ── Tip-only ────────────────────────────────────────────────────────────────
  // One checkout per pushed REF, at the tip that will become the remote's tree —
  // not one per commit in the range. Intermediate commits are never materialized:
  // what lands is the tip, and judging a commit that no one will ever check out
  // cost #7184 fifteen checkouts and ~45 minutes, longer than the interval between
  // landings on master, so the push lost the race every time.
  const ranges = listPushedRanges(REPO_ROOT, refsFile);
  const tips = ranges.map(({ tip }) => tip);
  const resultsByName = new Map(commands.map(({ name }) => [name, []]));
  if (process.argv.includes('--secrets')) {
    try {
      const result = scanOutgoingRanges(REPO_ROOT, ranges);
      console.error(`[credential-gate] Vault known-secret enrichment: ${result.knownSecretEnrichment}.`);
      for (const finding of result.findings) console.error(`[credential-gate] ${finding.ruleId}: ${finding.path}:${finding.line} (commit ${finding.commit})`);
      if (result.findings.length) {
        console.error(`[credential-gate] Pre-push rejected: ${result.findings.length} introduced credential(s) in outgoing history.`);
        console.error('This credential exists in local Git history. Removing it in a later commit is not enough. Rewrite the unpublished history and rotate the real credential.');
      }
      resultsByName.set('Credential history', [{ status: result.findings.length ? 1 : 0, elapsedMs: 0, output: '', commit: 'outgoing history' }]);
    } catch {
      console.error('[credential-gate] Pre-push rejected: outgoing history could not be scanned.');
      resultsByName.set('Credential history', [{ status: 1, elapsedMs: 0, output: '', commit: 'outgoing history' }]);
    }
  }
  for (const tip of tips) {
    for (const result of runAtCommit(tip, commands)) {
      resultsByName.get(result.name).push({ ...result, commit: tip });
    }
  }
  console.error(`[pre-push-commit] materialized ${tips.length} checkout(s) for ${tips.length} pushed ref tip(s).`);
  process.exitCode = reportResults(process.argv.includes('--secrets') ? [{ name: 'Credential history' }, ...commands] : commands, resultsByName, resultsFile);
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (invokedDirectly) {
  try {
    main();
  } catch (error) {
    console.error(`[pre-push-commit] ${error.message}`);
    process.exitCode = 1;
  }
}
