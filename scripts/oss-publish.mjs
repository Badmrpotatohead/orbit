// Publish a snapshot of this repository to the public Orbit repository.
//
//   npm run oss:publish              preview: export, run the export gate, list what would change
//   npm run oss:publish -- --push    the same, then commit the snapshot and push it
//
// Options: --ref <git ref> (default origin/master), --remote <url> (default
// ORBIT_PUBLIC_REPO or the public GitHub repository), --from <dir> (use an
// export that already exists instead of making one).
// Each snapshot is one commit on the public repository's master. The private
// history never leaves this repository.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from '../src/managed-child-process.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
export const DEFAULT_REMOTE = 'https://github.com/Badmrpotatohead/orbit.git';
const IDENTITY = ['-c', 'user.name=Sivants LLC', '-c', 'user.email=support@sivants.com'];

function git(cwd, args, options = {}) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...options });
}

export function parseArgs(argv) {
  const opts = { ref: 'origin/master', remote: process.env.ORBIT_PUBLIC_REPO || DEFAULT_REMOTE, from: null, push: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--push') opts.push = true;
    else if (['--ref', '--remote', '--from'].includes(arg)) {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('Missing value for ' + arg);
      opts[arg.slice(2)] = value;
    } else throw new Error('Unknown option ' + arg);
  }
  return opts;
}

export function snapshotMessage({ version, sha }) {
  return 'Snapshot of Orbit ' + (version ? version + ' ' : '') + '(' + sha.slice(0, 9) + ')';
}

export function summarize(nameStatus) {
  const counts = { added: 0, modified: 0, deleted: 0 };
  const files = [];
  for (const line of nameStatus.split('\n').filter(Boolean)) {
    const [status, ...rest] = line.split('\t');
    const kind = status[0] === 'A' ? 'added' : status[0] === 'D' ? 'deleted' : 'modified';
    counts[kind]++;
    files.push({ kind, path: rest[rest.length - 1] });
  }
  return { ...counts, files };
}

// Put the public repository's history under exportDir, stage the export, and
// commit and push it when push is true. Returns what changed.
export function syncSnapshot({ exportDir, remote, message, push, log = console.log }) {
  if (fs.existsSync(path.join(exportDir, '.git'))) throw new Error('The export already has a .git folder');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-public-clone-'));
  try {
    git(work, ['clone', '--quiet', '--depth', '1', '--no-checkout', remote, 'clone']);
    const clone = path.join(work, 'clone');
    const hasHistory = spawnSync('git', ['-C', clone, 'rev-parse', '--verify', '--quiet', 'HEAD'], { stdio: 'ignore' }).status === 0;
    fs.cpSync(path.join(clone, '.git'), path.join(exportDir, '.git'), { recursive: true });
    if (hasHistory) git(exportDir, ['reset', '--quiet']);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  git(exportDir, ['add', '-A']);
  const result = summarize(git(exportDir, ['diff', '--cached', '--name-status', '--no-renames']));
  if (!result.files.length) {
    log('The public repository already matches this snapshot. Nothing to publish.');
    return { ...result, pushed: false, commit: null };
  }
  log(`Changes since the last public snapshot: ${result.added} added, ${result.modified} changed, ${result.deleted} deleted.`);
  for (const file of result.files.slice(0, 40)) log(`  ${file.kind.padEnd(8)} ${file.path}`);
  if (result.files.length > 40) log(`  ...and ${result.files.length - 40} more`);
  if (!push) {
    log('Preview only. Run again with --push to publish this snapshot.');
    return { ...result, pushed: false, commit: null };
  }
  git(exportDir, [...IDENTITY, 'commit', '--quiet', '-m', message]);
  const commit = git(exportDir, ['rev-parse', 'HEAD']).trim();
  git(exportDir, ['push', '--quiet', 'origin', 'HEAD:refs/heads/master'], { stdio: ['ignore', 'pipe', 'pipe'] });
  log(`Published ${commit.slice(0, 9)}: ${message}`);
  return { ...result, pushed: true, commit };
}

function exportSnapshot(ref) {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-public-export-'));
  const run = spawnSync(process.execPath, [path.join(here, 'open-source-export.mjs'), '--ref', ref, dest],
    { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) {
    fs.rmSync(dest, { recursive: true, force: true });
    throw new Error('The export gate refused this snapshot. Nothing was published.\n' + (run.stderr || run.stdout || '').trim());
  }
  return dest;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.ref.startsWith('origin/')) git(repo, ['fetch', '--quiet', 'origin', opts.ref.slice('origin/'.length)]);
  const sha = git(repo, ['rev-parse', '--verify', '--end-of-options', opts.ref + '^{commit}']).trim();
  let version = null;
  try { version = JSON.parse(git(repo, ['show', sha + ':package.json'])).version; } catch { /* no version */ }
  const exportDir = opts.from ? path.resolve(opts.from) : exportSnapshot(sha);
  try {
    syncSnapshot({ exportDir, remote: opts.remote, message: snapshotMessage({ version, sha }), push: opts.push });
  } finally {
    if (!opts.from) fs.rmSync(exportDir, { recursive: true, force: true });
    else fs.rmSync(path.join(exportDir, '.git'), { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
