import { spawnSync } from '../src/managed-child-process.js';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const ZERO_SHA_RE = /^0+$/;

function git(repoRoot, args, options = {}) {
  const result = spawnSync('git', args, {
    cwd: repoRoot,
    encoding: options.encoding,
    input: options.input,
    maxBuffer: options.maxBuffer || 256 * 1024 * 1024,
    windowsHide: process.platform === 'win32',
  });
  if (result.status !== 0) {
    const stderr = Buffer.isBuffer(result.stderr) ? result.stderr.toString('utf8') : String(result.stderr || '');
    throw new Error(stderr.trim() || `git ${args.join(' ')} exited ${result.status}`);
  }
  return result.stdout;
}

export function readPushRefs(refsFile) {
  if (!refsFile) throw new Error('--refs-file is required for pushed-commit mode');
  if (!existsSync(refsFile)) throw new Error(`refs file does not exist: ${refsFile}`);
  const lines = readFileSync(refsFile, 'utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) throw new Error(`refs file is empty: ${refsFile}`);
  for (const line of lines) {
    const parts = line.split(/\s+/);
    if (parts.length !== 4 || !parts[1] || !parts[3]) throw new Error(`malformed pre-push ref update: ${line}`);
  }
  return lines;
}

// The base a push is measured against is normally the remote sha. A brand-new ref has
// none, and then the tip's parents are the honest stand-in — every parent, not just the
// first, since a merge tip inherits from both sides.
export function commitParents(repoRoot, commit) {
  const output = String(git(repoRoot, ['rev-list', '--parents', '-n', '1', commit], { encoding: 'utf8' })).trim();
  if (!output) return [];
  return output.split(/\s+/).slice(1).filter(Boolean);
}

export function changedFilesAtCommit(repoRoot, commit) {
  const output = String(git(repoRoot, [
    'diff-tree', '--root', '-m', '--no-commit-id', '--name-only', '-r', '--diff-filter=ACM', commit,
  ], { encoding: 'utf8' }));
  return [...new Set(output.split(/\r?\n/).map((file) => file.trim().replace(/\\/g, '/')).filter(Boolean))].sort();
}

function parseTreeListing(output) {
  return String(output).split('\0').filter(Boolean).map((entry) => {
    const tab = entry.indexOf('\t');
    if (tab < 1) throw new Error(`unexpected git ls-tree entry: ${entry}`);
    return { object: entry.slice(0, tab), file: entry.slice(tab + 1).replace(/\\/g, '/') };
  });
}

function parseBatchObjects(output, entries) {
  const sources = new Map();
  let offset = 0;
  for (const entry of entries) {
    const newline = output.indexOf(0x0a, offset);
    if (newline < 0) throw new Error(`git cat-file omitted a header for ${entry.file}`);
    const header = output.subarray(offset, newline).toString('utf8');
    const match = /^([0-9a-f]+) blob (\d+)$/.exec(header);
    if (!match || match[1] !== entry.object) throw new Error(`unexpected git cat-file header for ${entry.file}: ${header}`);
    const size = Number(match[2]);
    const start = newline + 1;
    const end = start + size;
    if (!Number.isSafeInteger(size) || end > output.length) throw new Error(`truncated git blob for ${entry.file}`);
    sources.set(entry.file, output.subarray(start, end).toString('utf8'));
    offset = end + 1;
  }
  return sources;
}

export function readCommitSources(repoRoot, commit, pathspecs = ['src', 'electron']) {
  const listing = git(repoRoot, [
    'ls-tree', '-r', '-z', '--format=%(objectname)%x09%(path)', commit, '--', ...pathspecs,
  ], { encoding: 'utf8' });
  const entries = parseTreeListing(listing);
  if (!entries.length) return new Map();
  const input = Buffer.from(`${entries.map((entry) => entry.object).join('\n')}\n`, 'utf8');
  const output = git(repoRoot, ['cat-file', '--batch'], { input });
  return parseBatchObjects(output, entries);
}

export function repoRelativePath(repoRoot, value) {
  return path.relative(repoRoot, path.resolve(value)).replace(/\\/g, '/');
}

// ── Pushed RANGES, not pushed commits ─────────────────────────────────────────
// A push is judged at the tree it will leave behind, once. `listPushedRanges`
// returns the tip being pushed and the remote sha it is measured against, so a
// gate can compare "what stands at the tip" with "what already stood on the
// remote" instead of re-deriving that per commit. See the #7184 measurement in
// .githooks/pre-push for why per-commit judging was removed.
export function listPushedRanges(repoRoot, refsFile) {
  const refs = readPushRefs(refsFile);
  const ranges = [];
  const seen = new Set();
  for (const line of refs) {
    const [, localSha, , remoteSha] = line.split(/\s+/);
    if (ZERO_SHA_RE.test(localSha)) continue;
    if (seen.has(localSha)) continue;
    seen.add(localSha);
    ranges.push({ tip: localSha, base: ZERO_SHA_RE.test(remoteSha) ? null : remoteSha });
  }
  return ranges;
}

// Files the range changed: everything that differs between the remote sha and the
// tip. With no remote sha (a brand-new ref) the tip's own diff against its parents
// is the honest answer.
export function changedFilesInRange(repoRoot, tip, base) {
  if (!base) return changedFilesAtCommit(repoRoot, tip);
  const output = String(git(repoRoot, [
    'diff-tree', '-r', '--no-commit-id', '--name-only', '--diff-filter=ACM', base, tip,
  ], { encoding: 'utf8' }));
  return [...new Set(output.split(/\r?\n/).map((file) => file.trim().replace(/\\/g, '/')).filter(Boolean))].sort();
}

// The tip's basis for comparison: the remote sha when the push has one, otherwise the
// tip's parents (a new branch has no remote side to measure against).
export function rangeBaseCommits(repoRoot, tip, base) {
  if (base) return [base];
  return commitParents(repoRoot, tip);
}
