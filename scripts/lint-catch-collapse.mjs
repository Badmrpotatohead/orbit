#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const root = path.resolve(process.cwd());
const srcRoot = path.join(root, 'src');
const allowlistPath = path.join(root, 'scripts', 'catch-collapse-allowlist.txt');
const sourceExtensions = new Set(['.cjs', '.js', '.mjs']);
const collapsePattern = /\breturn\s+(null|\{\s*\}|\[\s*\]|(['"])(?:\s|error|failed|failure|unknown|unavailable|not found|not configured|invalid|timeout|abort(?:ed)?|network error|api error|request failed)\2)\s*;?/i;

function walk(dir, files = []) {
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, files);
    } else if (sourceExtensions.has(path.extname(entry.name))) {
      files.push(full);
    }
  }
  return files;
}

function lineOf(source, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

function findMatchingBrace(source, openIndex) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;

  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];

    if (lineComment) {
      if (ch === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      lineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockComment = true;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth++;
    if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findCatchBlocks(source) {
  const blocks = [];
  const catchPattern = /\bcatch\b/g;
  let match;
  while ((match = catchPattern.exec(source))) {
    let i = catchPattern.lastIndex;
    while (/\s/.test(source[i] || '')) i++;
    if (source[i] === '(') {
      let depth = 1;
      i++;
      while (i < source.length && depth > 0) {
        if (source[i] === '(') depth++;
        if (source[i] === ')') depth--;
        i++;
      }
      while (/\s/.test(source[i] || '')) i++;
    }
    if (source[i] !== '{') continue;
    const end = findMatchingBrace(source, i);
    if (end === -1) continue;
    blocks.push({ start: match.index, bodyStart: i + 1, bodyEnd: end });
    catchPattern.lastIndex = end + 1;
  }
  return blocks;
}

function normalizeRel(file) {
  return path.relative(root, file).replaceAll(path.sep, '/');
}

function loadAllowlist() {
  if (!fs.existsSync(allowlistPath)) return new Set();
  return new Set(
    fs.readFileSync(allowlistPath, 'utf8')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line && !line.startsWith('#')),
  );
}

function signature(relPath, line, returnValue) {
  return `${relPath}:${line}:${returnValue.replace(/\s+/g, ' ')}`;
}

const allowlist = loadAllowlist();
const hits = [];

for (const file of walk(srcRoot)) {
  const relPath = normalizeRel(file);
  const source = fs.readFileSync(file, 'utf8');
  for (const block of findCatchBlocks(source)) {
    const body = source.slice(block.bodyStart, block.bodyEnd);
    const match = body.match(collapsePattern);
    if (!match) continue;
    const absoluteReturnIndex = block.bodyStart + match.index;
    const line = lineOf(source, absoluteReturnIndex);
    const entry = signature(relPath, line, match[1]);
    hits.push({
      relPath,
      line,
      entry,
      allowed: allowlist.has(entry),
      value: match[1],
    });
  }
}

for (const hit of hits) {
  const label = hit.allowed ? 'allowed' : 'new';
  console.log(`${label}: ${hit.relPath}:${hit.line} catch collapses to ${hit.value}`);
}

const failures = hits.filter(hit => !hit.allowed);
if (failures.length > 0) {
  console.error(`Found ${failures.length} new catch-collapse violation(s).`);
  process.exit(1);
}
