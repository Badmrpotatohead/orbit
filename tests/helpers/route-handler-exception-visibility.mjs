// #6418 — every route-handler catch that answers with a 5xx must log the
// exception or put its message on the wire. A catch that does neither is the
// class that hid the requeue throw and the dcg binary-path refusal.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export function findMatchingBrace(source, openIndex) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (lineComment) {
      if (ch === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') {
      lineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function lineOf(source, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (source[i] === '\n') line += 1;
  return line;
}

export function findCatchBlocks(source) {
  const blocks = [];
  const catchPattern = /\bcatch\b/g;
  let match;
  while ((match = catchPattern.exec(source))) {
    let i = catchPattern.lastIndex;
    while (/\s/.test(source[i] || '')) i += 1;
    let binding = null;
    if (source[i] === '(') {
      const open = i;
      let depth = 1;
      i += 1;
      while (i < source.length && depth > 0) {
        if (source[i] === '(') depth += 1;
        if (source[i] === ')') depth -= 1;
        i += 1;
      }
      const inner = source.slice(open + 1, i - 1).trim();
      binding = inner.replace(/^\{[\s\S]*\}$/, '').split('=')[0].trim() || null;
      if (binding && !/^[A-Za-z_$][\w$]*$/.test(binding)) binding = null;
      while (/\s/.test(source[i] || '')) i += 1;
    }
    if (source[i] !== '{') continue;
    const end = findMatchingBrace(source, i);
    if (end === -1) continue;
    blocks.push({
      start: match.index,
      line: lineOf(source, match.index),
      binding,
      body: source.slice(i + 1, end),
    });
    catchPattern.lastIndex = end + 1;
  }
  return blocks;
}

export function sendsServerError(body) {
  return /\bres\s*\.\s*status\s*\(\s*5\d\d\s*\)/.test(body)
    || /\bstatusCode\s*:\s*5\d\d\b/.test(body)
    || /\bres\s*\.\s*status\s*\(\s*(?:Number\([^)]+\)\s*\|\|\s*)?5\d\d/.test(body)
    || /\bres\s*\.\s*status\s*\(\s*[^)]*statusCode[^)]*\)/.test(body);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function logsError(body, binding) {
  if (!binding) return false;
  const name = escapeRegExp(binding);
  return new RegExp(String.raw`\b(?:log|logRouteException|console\.(?:error|warn|log|info))\s*\([\s\S]{0,800}?\b${name}\b`).test(body);
}

export function propagatesMessage(body, binding) {
  if (!binding) return false;
  const name = escapeRegExp(binding);
  return new RegExp(String.raw`\b${name}\s*\??\.\s*(?:message|stack)\b|\bString\s*\(\s*${name}\s*\)|\b(?:queueTechnicalErrorText|publicError|_gitApiErrorMessage|describeRouteException|logRouteException)\s*\(\s*(?:['"][^'"]+['"]\s*,\s*)?${name}\b`).test(body);
}

export function nearestRoute(source, catchIndex) {
  const before = source.slice(0, catchIndex);
  const matches = [...before.matchAll(/app\.(get|post|put|patch|delete)\(\s*(['"`])([^'"`]+)\2/gi)];
  const last = matches.at(-1);
  return last ? `${last[1].toUpperCase()} ${last[3]}` : 'unknown-route';
}

export function responseToken(body) {
  const helper = body.match(/\b(queueError|bridgeError|settingsError|mcpConnectionError|onboardingError|deployFailedResponse)\s*\(/);
  if (helper) return helper[1];
  const code = body.match(/error:\s*['"]([^'"]+)['"]/);
  if (code) return code[1];
  return body.replace(/\s+/g, ' ').trim().slice(0, 80);
}

export function swallowSignature(file, route, token) {
  return `${file} :: ${route} :: ${token}`;
}

export function findSwallowedRouteCatches(source, file) {
  const violations = [];
  for (const block of findCatchBlocks(source)) {
    if (!sendsServerError(block.body)) continue;
    if (logsError(block.body, block.binding) || propagatesMessage(block.body, block.binding)) continue;
    const route = nearestRoute(source, block.start);
    const token = responseToken(block.body);
    violations.push({
      file,
      line: block.line,
      binding: block.binding,
      route,
      token,
      signature: swallowSignature(file, route, token),
    });
  }
  return violations;
}

export function listRouteHandlerFiles(root) {
  const files = [];
  const routesDir = path.join(root, 'src', 'routes');
  for (const name of readdirSync(routesDir)) {
    if (!name.endsWith('.js') || name.endsWith('.test.js')) continue;
    files.push(path.join('src', 'routes', name).split(path.sep).join('/'));
  }
  files.push('src/server.js');
  return files.sort();
}

export function auditRouteHandlerExceptionVisibility({ root, files, expectedFailures = {} }) {
  const bySignature = new Map();
  for (const file of files) {
    let source;
    try { source = readFileSync(path.join(root, file), 'utf8'); } catch { continue; }
    for (const violation of findSwallowedRouteCatches(source, file)) {
      if (!bySignature.has(violation.signature)) bySignature.set(violation.signature, violation);
    }
  }
  const found = [...bySignature.keys()].sort();
  const expectedKeys = Object.keys(expectedFailures).sort();
  return {
    found,
    bySignature,
    unexpected: found.filter(key => !expectedKeys.includes(key)),
    stale: expectedKeys.filter(key => !found.includes(key)),
  };
}

export function formatVisibilityAudit(report) {
  const lines = [];
  for (const key of report.unexpected) {
    const site = report.bySignature.get(key);
    lines.push(`  unexpected swallow ${key} at ${site?.file}:${site?.line}`);
  }
  for (const key of report.stale) {
    lines.push(`  stale reviewed swallow ${key} — delete the allowlist entry`);
  }
  return lines.join('\n');
}
