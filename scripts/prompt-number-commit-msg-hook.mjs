#!/usr/bin/env node
import { execFileSync } from '../src/managed-child-process.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computePromptNumberFloor } from '../src/prompt-number-core.js';

const PROMPT_TAG_RE = /(?:^|\W)(?:Prompt\s*#|#)(\d+[a-z]*)(?![a-z\d])/i;
const PROMPT_TAG_GLOBAL_RE = /(?:^|\W)(?:Prompt\s*#|#)(\d+[a-z]*)(?![a-z\d])/gi;

function repoRoot() {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      timeout: 5000,
      ...(process.platform === 'win32' && { windowsHide: true }),
    }).trim();
  } catch {
    return resolve(dirname(fileURLToPath(import.meta.url)), '..');
  }
}

function subjectFromMessageFile(file) {
  const text = readFileSync(file, 'utf8');
  return String(text || '').split(/\r?\n/)[0];
}

function parsePromptTagFromSubject(subject) {
  const m = String(subject || '').match(PROMPT_TAG_RE);
  return m ? m[1].toLowerCase() : null;
}

function baseNumber(label) {
  const n = parseInt(String(label || ''), 10);
  return Number.isFinite(n) ? n : null;
}

function collectTagsFromText(text) {
  const tags = [];
  const source = String(text || '');
  for (const m of source.matchAll(PROMPT_TAG_GLOBAL_RE)) {
    tags.push(m[1].toLowerCase());
  }
  return tags;
}

function collectGitTags(root) {
  try {
    const stdout = execFileSync('git', ['log', '--no-merges', '--format=%s'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 15000,
      maxBuffer: 32 * 1024 * 1024,
      ...(process.platform === 'win32' && { windowsHide: true }),
    });
    return collectTagsFromText(stdout);
  } catch {
    return [];
  }
}

function readIfExists(path) {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : '';
  } catch {
    return '';
  }
}

function collectConsumed(root) {
  const gitNums = collectGitTags(root);
  const logNums = [
    ...collectTagsFromText(readIfExists(resolve(root, 'COMPLETION_LOG.md'))),
    ...collectTagsFromText(readIfExists(resolve(root, 'COMPLETION_LOG.archive.md'))),
  ];
  return { gitNums, logNums, activeNums: [] };
}

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function installHook(root) {
  const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 5000,
    ...(process.platform === 'win32' && { windowsHide: true }),
  }).trim();
  const hooksDir = resolve(root, gitDir, 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  const scriptPath = resolve(dirname(fileURLToPath(import.meta.url)), 'prompt-number-commit-msg-hook.mjs');
  const hookPath = resolve(hooksDir, 'commit-msg');
  const hook = [
    '#!/bin/sh',
    '# Orbit prompt-number guard. Warn-only; never blocks commits.',
    `node ${shellSingleQuote(scriptPath)} "$1"`,
    'exit 0',
    '',
  ].join('\n');
  writeFileSync(hookPath, hook, { mode: 0o755 });
  console.log(`Installed warn-only prompt-number commit-msg hook at ${hookPath}`);
}

function checkMessageFile(messageFile, root = repoRoot()) {
  const subject = subjectFromMessageFile(messageFile);
  const tag = parsePromptTagFromSubject(subject);
  if (!tag) return;

  const inventory = collectConsumed(root);
  const floor = computePromptNumberFloor(inventory);
  const consumed = new Set([
    ...inventory.gitNums,
    ...inventory.logNums,
    ...inventory.activeNums,
  ].map(n => String(n).toLowerCase()));
  const base = baseNumber(tag);
  const warnings = [];

  if (consumed.has(tag)) warnings.push(`#${tag} is already present in git/completion/queue history`);
  if (floor > 0 && base !== null && base < floor) warnings.push(`#${tag} is below the current prompt-number floor (#${floor})`);

  if (warnings.length) {
    console.error(`[orbit prompt-number guard] Warning for commit subject: ${subject}`);
    for (const warning of warnings) console.error(`[orbit prompt-number guard] ${warning}.`);
    console.error('[orbit prompt-number guard] Commit is allowed; this hook is warn-only.');
  }
}

const args = process.argv.slice(2);
try {
  const root = repoRoot();
  if (args.includes('--install')) {
    installHook(root);
  } else if (args[0]) {
    checkMessageFile(args[0], root);
  } else {
    console.error('Usage: node scripts/prompt-number-commit-msg-hook.mjs --install | <commit-msg-file>');
  }
} catch (err) {
  console.error(`[orbit prompt-number guard] Warning: hook check failed: ${err?.message || err}`);
}

process.exit(0);
