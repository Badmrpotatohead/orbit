#!/usr/bin/env node
import { projectLedgerKey } from '../src/project-identity.js';
import { retryPrimaryBusy } from '../src/prompt-number-busy.js';
import { npmCliPath } from './npm-cli-path.mjs';
import { execFileSync } from '../src/managed-child-process.js';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { configPath } from '../src/paths.js';
import { resolveOrbitPort } from '../src/orbit-port.js';
import {
  bindPromptNumberCommitWithDb,
  ensurePromptNumberAssignmentSchema,
  promptNumberHoldersWithDb,
  recordPromptNumberLabelWithDb,
} from '../src/prompt-number-block-leases.js';
import { promptTagFromPushSubject } from '../src/prompt-number-push-gate.js';

const SHA_RE = /^[0-9a-f]{7,64}$/i;

function value(argv, name) {
  const index = argv.indexOf(name);
  return index < 0 ? null : argv[index + 1];
}

function git(args, cwd) {
  return String(execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })).trim();
}

export function verifyPromptNumberCommit({ number, commit, gitExec }) {
  const requestedNumber = Number(number);
  const candidate = String(commit || '').trim();
  if (!Number.isInteger(requestedNumber) || requestedNumber <= 0) {
    throw new Error('--number must be a positive integer');
  }
  if (!SHA_RE.test(candidate)) throw new Error('--bind-commit must be an explicit Git commit SHA');
  let fullHash;
  try {
    gitExec(['cat-file', '-e', `${candidate}^{commit}`]);
    fullHash = gitExec(['rev-parse', '--verify', `${candidate}^{commit}`]).toLowerCase();
  } catch {
    throw new Error(`--bind-commit ${candidate} does not identify a local commit`);
  }
  const subject = gitExec(['show', '-s', '--format=%s', fullHash]);
  if (promptTagFromPushSubject(subject) !== String(requestedNumber)) {
    throw new Error(`Commit ${fullHash} subject does not cite Prompt #${requestedNumber}`);
  }
  return { fullHash, subject };
}

// The project's registered checkout, read from config.json without loading
// src/config.js (which runs migrations and can write the config). This is the
// path orbit_register_completion verifies against.
export function registeredProjectPath(project, readConfig = () => readFileSync(configPath, 'utf8')) {
  try {
    const config = JSON.parse(readConfig());
    const path = config.projects?.[projectLedgerKey(config, project)]?.path;
    return typeof path === 'string' && path.trim() ? path : null;
  } catch {
    return null;
  }
}

// npm run git:claim always runs from the Orbit repo root (the Electron runner
// pins its cwd), so a commit in another project's repository was never found.
// Look in the claimed project's registered checkout first, then in cwd.
function verifyCommitInProjectRepos({ number, commit, repos }) {
  const seen = new Set();
  const candidates = repos.filter(Boolean).map(repo => resolve(repo)).filter((repo) => {
    const key = process.platform === 'win32' ? repo.toLowerCase() : repo;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  for (const repo of candidates) {
    const gitExec = args => git(args, repo);
    try {
      return { ...verifyPromptNumberCommit({ number, commit, gitExec }), gitExec };
    } catch (error) {
      if (!/does not identify a local commit/.test(error?.message || '')) throw error;
    }
  }
  throw new Error(`--bind-commit ${String(commit || '').trim()} does not identify a local commit in ${candidates.join(' or ')}`);
}

// A direct session binds #N, then adds another #N commit before publishing.
// Moving the binding to the new tip is the same work, so it is allowed only
// when the old binding is an ancestor of the new commit and no remote-tracking
// ref holds it yet. Published history keeps its binding; new work needs a
// fresh number (#8542).
export function forwardRebindSource({ db, project, number, fullHash, gitExec }) {
  const held = promptNumberHoldersWithDb(db, project, number)
    .filter(row => row.queue_row_id == null && ['assigned', 'orphaned'].includes(String(row.state || '').toLowerCase()));
  if (held.length !== 1) return null;
  const existing = String(held[0].bound_commit_hash || '').trim().toLowerCase();
  if (!existing || existing === fullHash) return null;
  try {
    gitExec(['merge-base', '--is-ancestor', existing, fullHash]);
  } catch {
    throw new Error(`Prompt #${number} is already bound to commit ${existing}, which ${fullHash} does not follow; `
      + `refusing to rebind it. Claim a fresh number for unrelated work: npm run git:claim -- --project ${project}`);
  }
  let publishedOn = '';
  try {
    publishedOn = gitExec(['branch', '-r', '--contains', existing, '--format=%(refname:short)']);
  } catch {
    throw new Error(`Prompt #${number} is bound to ${existing}; could not check whether it is published, refusing to rebind it.`);
  }
  if (String(publishedOn).trim()) {
    throw new Error(`Prompt #${number} is bound to ${existing}, which is already published `
      + `(${String(publishedOn).trim().split(/\r?\n/)[0]}); refusing to rebind it. Claim a fresh number for follow-up work: npm run git:claim -- --project ${project}`);
  }
  return existing;
}

export function runPromptNumberClaim({
  argv = process.argv.slice(2),
  cwd = process.cwd(),
  DatabaseImpl = Database,
  gitExec = null,
  resolveProjectPath = registeredProjectPath,
  randomId = randomUUID,
  writeOutput = console.log,
  requestReservation = requestAuthorityReservation,
} = {}) {
  let project = value(argv, '--project');
  const requested = value(argv, '--number');
  const bindCommit = value(argv, '--bind-commit');
  const dbPath = value(argv, '--db')
    || join(process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit'), 'queue.db');
  if (!project) {
    throw new Error('Usage: npm run git:claim -- --project <project> [--number N] [--bind-commit <sha>]');
  }
  if (!requested && !bindCommit) {
    const requestKey = value(argv, '--request-key') || `git-claim:${randomId()}`;
    return requestReservation({ project, requestKey }).then(assignment => {
      writeOutput(`#${assignment.canonicalNumber}`);
      return assignment;
    });
  }
  if (!existsSync(dbPath)) throw new Error(`Prompt-number ledger not found: ${dbPath}`);
  // A commit tag may carry a suffixed label (#33a, #113b, #6803a). The ledger
  // number stays an integer; the label is the thing the push gate matches, and
  // before 2026-08-30 there was no way to mint one -- so a suffixed commit that
  // no queue row happened to be named for could never be allocated at all, and
  // every push carrying it failed with no supported remedy.
  const suffixMatch = String(requested || '').trim().toLowerCase().match(/^(\d+)([a-z]+)$/);
  if (requested && !/^\d+$/.test(requested) && !suffixMatch) {
    throw new Error('--number must be a positive integer, optionally with a lowercase suffix (e.g. 6803a)');
  }
  if (bindCommit && !requested) throw new Error('--bind-commit requires --number <n>');
  if (bindCommit && suffixMatch) throw new Error('--bind-commit takes a plain integer --number');

  const registryPath = join(dirname(dbPath), 'config.json');
  if (existsSync(registryPath)) {
    project = projectLedgerKey(JSON.parse(readFileSync(registryPath, 'utf8')), project) || project;
  }
  const db = new DatabaseImpl(dbPath);
  try {
    ensurePromptNumberAssignmentSchema(db);
    const now = new Date().toISOString();
    const requestedNumber = Number(requested || 0);
    if (bindCommit) {
      const verified = gitExec
        ? { ...verifyPromptNumberCommit({ number: requestedNumber, commit: bindCommit, gitExec }), gitExec }
        : verifyCommitInProjectRepos({
          number: requestedNumber,
          commit: bindCommit,
          repos: [resolveProjectPath(project), cwd],
        });
      const supersedesBoundCommit = forwardRebindSource({
        db, project, number: requestedNumber, fullHash: verified.fullHash, gitExec: verified.gitExec,
      });
      const bound = bindPromptNumberCommitWithDb(db, {
        project,
        number: requestedNumber,
        commitHash: verified.fullHash,
        provenance: 'operator:git:claim --bind-commit',
        supersedesBoundCommit,
        now,
      });
      writeOutput(`#${bound.canonicalNumber} bound to ${bound.boundCommitHash}`);
      return bound;
    }
    if (suffixMatch) {
      const label = `${suffixMatch[1]}${suffixMatch[2]}`;
      // Register existing history for the publication gate; never mint a
      // guessed suffix for new work on a disconnected node.
      const args = ['log', '--all', '--format=%s'];
      const subjects = gitExec ? gitExec(args) : git(args, resolveProjectPath(project) || cwd);
      if (!String(subjects).split(/\r?\n/).some(subject => promptTagFromPushSubject(subject) === label)) {
        throw new Error(`Prompt #${label} has no existing Git history. Fresh numbers require the live authority; omit --number.`);
      }
      recordPromptNumberLabelWithDb(db, {
        project,
        label,
        authorityNodeId: 'out-of-band',
        requestKey: `out-of-band:${randomId()}`,
        assignmentId: randomId(),
        now,
      });
      writeOutput(`#${label}`);
      return { canonicalNumber: label };
    }
    if (requestedNumber > 0) {
      // A suffixed allocation holds the same integer deliberately: #6803a is a
      // label on that number's lineage, not a competing claim to the number.
      const used = promptNumberHoldersWithDb(db, project, requestedNumber).some(row => row.number_label == null);
      if (used) throw new Error(`Prompt #${requestedNumber} is already allocated; choose a free number or omit --number.`);
      throw new Error('Fresh numbers require the live authority. Omit --number to request a reservation; --number with --bind-commit records existing Git history only.');
    }
    throw new Error('--number must be a positive integer');
  } finally {
    db.close();
  }
}

// API for primary-side claim probes. Use the installed npm JavaScript entry
// point with an absolute runtime, matching Orbit's build helpers; no PATH spawn.
export function primaryNpmClaim({ project, requestKey, cwd = process.cwd(),
  nodePath = process.env.ORBIT_NODE_EXECUTABLE || process.env.npm_node_execpath || process.execPath,
  npmPath = npmCliPath(nodePath), exec = execFileSync, env = process.env,
} = {}) {
  // npm lifecycle scripts invoke `node`; supply the same absolute runtime's
  // directory even when the service inherited no PATH from a login shell.
  const claimEnv = { ...env, PATH: `${dirname(nodePath)}${delimiter}${env.PATH || env.Path || ''}`, ELECTRON_RUN_AS_NODE: '1' };
  return exec(nodePath, [npmPath, 'run', 'git:claim', '--', '--project', project,
    '--request-key', requestKey], { cwd, env: claimEnv, encoding: 'utf8', windowsHide: true });
}

export async function requestAuthorityReservation({ project, requestKey, readConfig = () => readFileSync(configPath, 'utf8'), fetchImpl = fetch, resolvePort = resolveOrbitPort }) {
  const config = JSON.parse(readConfig());
  const key = projectLedgerKey(config, project);
  if (!key) throw new Error(`Project '${project}' is not registered.`);
  project = key;
  // Contact this node's service. It alone knows the authenticated primary
  // transport; the CLI must never fall back to its local queue.db.
  const port = resolvePort({ configuredPort: config.port });
  const assignment = await retryPrimaryBusy(async () => {
    const response = await fetchImpl(`http://127.0.0.1:${port}/api/projects/${encodeURIComponent(project)}/prompt-number/reserve`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestKey }),
    });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error || 'The live numbering authority refused the reservation.'), { code: result.code });
    const assignment = result.assignment;
    if (assignment?.project !== project || assignment?.state !== 'assigned'
      || !assignment.assignmentId || !Number.isSafeInteger(assignment.canonicalNumber)
      || assignment.canonicalNumber < 1 || assignment.provisional === true) {
      throw new Error('The service returned no canonical authority reservation.');
    }
    return assignment;
  }, { onBusy: message => console.error(message) });
  return assignment;
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  try {
    await runPromptNumberClaim();
  } catch (error) {
    console.error(error?.message || String(error));
    process.exitCode = 1;
  }
}
