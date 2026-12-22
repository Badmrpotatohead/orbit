// ============================================================
// Orbit - Apollo secret scanning primitive (Phase 1c-a-2)
// ============================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIZE_CAP = 256_000;
// Large diffs are normal for committed PWA bundles. Scan them in bounded
// windows instead of treating an unscanned patch as a positive secret result.
const CHUNK_OVERLAP = 16_384;
const MAX_SCAN_BYTES = 8_000_000;
const REDACT_PATTERN_LABELS = new Set(['bearer-token', 'sk-key', 'jwt', 'orbit-path']);

function parseRegexLiteral(literal) {
  if (!literal.startsWith('/')) return null;

  let escaped = false;
  let inClass = false;
  for (let index = 1; index < literal.length; index += 1) {
    const char = literal[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '[') inClass = true;
    if (char === ']') inClass = false;
    if (char === '/' && !inClass) {
      return new RegExp(literal.slice(1, index), literal.slice(index + 1));
    }
  }

  return null;
}

function loadRedactPatterns() {
  const dirname = path.dirname(fileURLToPath(import.meta.url));
  const redactPath = path.resolve(dirname, '..', 'redact.js');
  const source = fs.readFileSync(redactPath, 'utf8');
  const entries = [];

  for (const line of source.split('\n')) {
    const labelMatch = line.match(/label:\s*'([^']+)'/);
    const reIndex = line.indexOf('re:');
    if (!labelMatch || reIndex === -1) continue;

    const label = labelMatch[1];
    if (!REDACT_PATTERN_LABELS.has(label)) continue;
    const regexLiteral = line
      .slice(reIndex + 're:'.length, labelMatch.index)
      .replace(/,\s*$/, '')
      .trim();
    const re = parseRegexLiteral(regexLiteral);
    if (re) entries.push({ re, label });
  }

  return entries;
}

export const PATTERNS = [
  ...loadRedactPatterns(),
  { re: /AKIA[0-9A-Z]{16}/g, label: 'aws-access-key' },
  { re: /ghp_[A-Za-z0-9]{36,}/g, label: 'github-pat' },
  { re: /github_pat_[A-Za-z0-9_]{82,}/g, label: 'github-fine-grained-pat' },
  { re: /xox[baprs]-[A-Za-z0-9-]{10,}/g, label: 'slack-token' },
  { re: /sk_live_[A-Za-z0-9]{24,}/g, label: 'stripe-live-key' },
  { re: /AIza[0-9A-Za-z\-_]{35}/g, label: 'google-api-key' },
  { re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g, label: 'private-key-header' },
  { re: /^[A-Z_]+_(SECRET|TOKEN|KEY|PASSWORD)\s*=\s*['"]?[A-Za-z0-9+/=_\-]{20,}['"]?$/gm, label: 'env-style-secret' },
];

function lineFromIndex(index, text) {
  return text.substring(0, index).split('\n').length;
}

export function scanForSecrets(text) {
  if (text.length > MAX_SCAN_BYTES) {
    return { found: false, matches: [], scanned: false, reason: 'work-cap' };
  }

  const matches = [];
  const seen = new Set();
  const windows = text.length > SIZE_CAP
    ? Array.from({ length: Math.ceil(text.length / SIZE_CAP) }, (_, index) => {
      const start = index * SIZE_CAP;
      return { start: Math.max(0, start - CHUNK_OVERLAP), end: Math.min(text.length, start + SIZE_CAP + CHUNK_OVERLAP) };
    })
    : [{ start: 0, end: text.length }];

  for (const { re, label } of PATTERNS) {
    for (const window of windows) {
      const chunk = text.slice(window.start, window.end);
      re.lastIndex = 0;
      const match = re.exec(chunk);
      re.lastIndex = 0;
      if (!match) continue;

      const index = window.start + match.index;
      const key = `${label}:${index}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push({
        pattern: re.source,
        label,
        line: lineFromIndex(index, text),
      });
      // Preserve the historical contract: report one occurrence per pattern.
      break;
    }
  }

  return { found: matches.length > 0, matches };
}
