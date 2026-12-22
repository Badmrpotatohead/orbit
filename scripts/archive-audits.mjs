#!/usr/bin/env node
// archive-audits.mjs — sweep a project's context/audits/ pile into
// context/audits/archive/. Pure Node stdlib + git CLI; safe to run from any
// machine against any project repo.
//
// Usage:
//   node scripts/archive-audits.mjs <project-path> [--days 14] [--allowlist file] [--dry-run]
//
// A file is KEPT (not archived) when any of:
//   • its last git commit touching it is within --days (default 14)
//   • its name appears in the optional allowlist file (one filename per line)
//   • it is referenced from the project's src/ code (grep for the filename)
// Everything else moves via `git mv` into context/audits/archive/.
// Recency is decided from git history, NOT mtime — worktree syncs rewrite
// mtimes wholesale and make them useless.

import { execFileSync } from '../src/managed-child-process.js';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const projectPath = args.find(a => !a.startsWith('--'));
if (!projectPath) {
  console.error('Usage: node archive-audits.mjs <project-path> [--days N] [--allowlist file] [--dry-run]');
  process.exit(2);
}
const flag = name => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : null;
};
const days = Number(flag('days') || 14);
const dryRun = args.includes('--dry-run');
const allowlistPath = flag('allowlist');

const root = resolve(projectPath);
const auditsDir = join(root, 'context', 'audits');
const archiveDir = join(auditsDir, 'archive');
if (!existsSync(auditsDir)) {
  console.error(`No context/audits directory at ${auditsDir}`);
  process.exit(1);
}

const git = (a, opts = {}) => execFileSync('git', a, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });

const allowlist = new Set(
  allowlistPath && existsSync(allowlistPath)
    ? readFileSync(allowlistPath, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
    : [],
);

// One history walk: last commit epoch per path under context/audits/.
const lastCommitMs = new Map();
{
  const out = git(['log', '--format=%ct', '--name-only', '--', 'context/audits']);
  let epoch = 0;
  for (const line of out.split('\n')) {
    const t = line.trim();
    if (/^\d+$/.test(t)) { epoch = Number(t) * 1000; continue; }
    if (t.startsWith('context/audits/') && !lastCommitMs.has(t)) lastCommitMs.set(t, epoch);
  }
}

// Filenames referenced from source code stay put.
const referenced = new Set();
{
  let out = '';
  try {
    out = git(['grep', '-h', '-o', '-I', String.raw`context/audits/[A-Za-z0-9._-]*\.md`, '--', 'src', 'scripts', 'electron']);
  } catch { /* no matches or no such dirs */ }
  for (const m of out.split('\n')) {
    const name = m.trim().replace(/^context\/audits\//, '');
    if (name) referenced.add(name);
  }
}

const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
const entries = readdirSync(auditsDir, { withFileTypes: true })
  .filter(e => e.isFile() && /\.md$/i.test(e.name));

const toArchive = [];
const kept = [];
for (const e of entries) {
  const rel = `context/audits/${e.name}`;
  const recent = (lastCommitMs.get(rel) || 0) >= cutoffMs;
  const isAllowed = allowlist.has(e.name);
  const isReferenced = referenced.has(e.name);
  if (recent || isAllowed || isReferenced) {
    kept.push({ name: e.name, why: recent ? `git<${days}d` : isAllowed ? 'allowlist' : 'code-ref' });
  } else {
    toArchive.push(e.name);
  }
}

console.log(`context/audits: ${entries.length} files — keeping ${kept.length}, archiving ${toArchive.length}${dryRun ? ' (DRY RUN)' : ''}`);
for (const k of kept) console.log(`  keep ${k.name} [${k.why}]`);
if (!dryRun && toArchive.length) {
  mkdirSync(archiveDir, { recursive: true });
  for (const name of toArchive) {
    git(['mv', `context/audits/${name}`, `context/audits/archive/${name}`]);
  }
  console.log(`Archived ${toArchive.length} files into context/audits/archive/ (staged — review and commit).`);
}
