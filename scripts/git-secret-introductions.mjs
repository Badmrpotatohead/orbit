// Git introduction adapter shared by the hard hooks. Git objects, never the
// working tree, provide the bytes. The classifier has no Git dependency.
import { spawnSync } from '../src/managed-child-process.js';
import { classifySecrets } from '../src/security/secret-classifier.js';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_BLOB_BYTES = 8 * 1024 * 1024; // Existing ambient introduction diff bound.

function git(root, args, { binary = false } = {}) {
  const result = spawnSync('git', args, { cwd: root, encoding: binary ? null : 'utf8', maxBuffer: MAX_BLOB_BYTES + 1024 * 1024, windowsHide: process.platform === 'win32' });
  if (result.status !== 0 || result.error) throw new Error(`Git object operation failed (${args[0]})`);
  return result.stdout;
}
function baseHead(root) {
  const result = spawnSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: root, encoding: 'utf8', windowsHide: process.platform === 'win32' });
  return result.status === 0 ? result.stdout.trim() : EMPTY_TREE;
}
function entries(root, base, target) {
  const args = ['diff', '--raw', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', base];
  if (target) args.push(target); else args.splice(1, 0, '--cached');
  const data = git(root, args, { binary: true });
  const result = [];
  let offset = 0;
  while (offset < data.length) {
    const zero = data.indexOf(0, offset);
    if (zero < 0) throw new Error('Git raw diff was incomplete');
    const header = data.subarray(offset, zero).toString('utf8');
    offset = zero + 1;
    const end = data.indexOf(0, offset);
    if (end < 0) throw new Error('Git raw diff path was incomplete');
    const pathname = data.subarray(offset, end).toString('utf8');
    offset = end + 1;
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])$/.exec(header);
    if (!match) throw new Error('Git raw diff entry was malformed');
    result.push({ path: pathname, mode: match[2], object: match[4], status: match[5] });
  }
  return result;
}
function addedLines(root, base, target, pathname, addedFile) {
  if (addedFile) return null; // Every line at a new destination is introduced.
  const args = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=0'];
  if (!target) args.push('--cached');
  args.push(base);
  if (target) args.push(target);
  args.push('--', pathname);
  const diff = git(root, args);
  const lines = new Set();
  let line = null;
  for (const part of diff.split(/\r?\n/)) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(part);
    if (hunk) { line = Number(hunk[1]); continue; }
    if (line == null) continue;
    if (part.startsWith('+') && !part.startsWith('+++')) { lines.add(line); line += 1; }
    else if (part.startsWith(' ')) line += 1;
    else if (part.startsWith('diff --git ')) line = null;
  }
  return lines;
}
function binaryDiff(root, base, target, pathname) {
  const args = ['diff', '--numstat', '--no-renames'];
  if (!target) args.push('--cached');
  args.push(base);
  if (target) args.push(target);
  args.push('--', pathname);
  return git(root, args).startsWith('-\t-\t');
}
function excluded(pathname) {
  // Only dependency and cache roots that repository policy already excludes.
  return /(?:^|\/)(?:node_modules|\.git|\.orbit|\.worktrees|\.next|\.nuxt|\.turbo|\.cache)(?:\/|$)/.test(pathname.replace(/\\/g, '/'));
}
function inspectDiff(root, base, target, commit, seen, knownSecretsResult) {
  const findings = [];
  for (const entry of entries(root, base, target)) {
    if (entry.status === 'D' || entry.mode === '160000' || excluded(entry.path)) continue;
    if (!['A', 'M', 'T'].includes(entry.status)) throw new Error('Unsupported Git change status');
    if (binaryDiff(root, base, target, entry.path)) continue;
    const size = Number(git(root, ['cat-file', '-s', entry.object]).trim());
    if (!Number.isSafeInteger(size) || size > MAX_BLOB_BYTES) throw new Error(`Changed blob exceeds the existing introduction scan bound: ${entry.path}`);
    const buffer = git(root, ['cat-file', 'blob', entry.object], { binary: true });
    if (buffer.includes(0)) continue;
    const text = buffer.toString('utf8');
    const changed = addedLines(root, base, target, entry.path, entry.status === 'A');
    const classified = classifySecrets({ text, relativePath: entry.path, knownSecretsResult });
    for (const item of classified.findings) {
      if (changed && ![...changed].some(line => line >= item.line && line <= item.endLine)) continue;
      const key = `${commit || 'index'}\0${entry.path}\0${item.line}\0${item.ruleId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({ commit, path: entry.path, line: item.line, ruleId: item.ruleId });
    }
  }
  return findings;
}
export function scanStagedIndex(root, { knownSecretsResult } = {}) {
  return { findings: inspectDiff(root, baseHead(root), null, null, new Set(), knownSecretsResult), knownSecretEnrichment: knownSecretsResult?.status === 'ready' ? 'ran' : 'unavailable' };
}
export function scanOutgoingRanges(root, ranges, { knownSecretsResult } = {}) {
  const findings = []; const seen = new Set(); const commitsSeen = new Set();
  for (const { tip, base } of ranges) {
    // A new ref has no remote sha. Exclude already published remote history,
    // while retaining every commit newly reachable from this outgoing tip.
    const args = base ? ['rev-list', `${base}..${tip}`] : ['rev-list', tip, '--not', '--remotes'];
    const commits = git(root, args).trim().split(/\r?\n/).filter(Boolean);
    for (const commit of commits) {
      if (commitsSeen.has(commit)) continue;
      commitsSeen.add(commit);
      const parents = git(root, ['rev-list', '--parents', '-n', '1', commit]).trim().split(/\s+/).slice(1);
      for (const parent of parents.length ? parents : [EMPTY_TREE]) findings.push(...inspectDiff(root, parent, commit, commit, seen, knownSecretsResult));
    }
  }
  return { findings, knownSecretEnrichment: knownSecretsResult?.status === 'ready' ? 'ran' : 'unavailable', commitsInspected: commitsSeen.size };
}
