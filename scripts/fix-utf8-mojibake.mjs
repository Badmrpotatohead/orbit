#!/usr/bin/env node
/**
 * Fix CP1252-as-UTF8 mojibake in completion logs.
 *
 * Root cause: files were read as CP1252 (Windows-1252) and written back as
 * UTF-8, so each byte of a multi-byte UTF-8 sequence was decoded to its CP1252
 * character and then re-encoded as UTF-8.
 *
 * Repair: scan for sequences starting with a char whose CP1252 byte value is a
 * UTF-8 lead byte (0xC0–0xF7), try to reverse-decode as UTF-8, and replace if
 * the result is valid. Code blocks are skipped to avoid touching code snippets.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { basename } from 'node:path';
import { protectedWrite } from '../src/protected-write.js';

// CP1252 0x80–0x9F: chars that differ from Latin-1 (the rest are code == byte)
const CP1252_SPECIAL = {
  '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84,
  '…': 0x85, '†': 0x86, '‡': 0x87, 'ˆ': 0x88,
  '‰': 0x89, 'Š': 0x8A, '‹': 0x8B, 'Œ': 0x8C,
  'Ž': 0x8E, '‘': 0x91, '’': 0x92, '“': 0x93,
  '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97,
  '˜': 0x98, '™': 0x99, 'š': 0x9A, '›': 0x9B,
  'œ': 0x9C, 'ž': 0x9E, 'Ÿ': 0x9F,
};

function charToByte(c) {
  if (c in CP1252_SPECIAL) return CP1252_SPECIAL[c];
  const code = c.codePointAt(0);
  if (code <= 0xFF) return code;
  return null; // Multi-codepoint char: cannot be a single CP1252 byte
}

function utf8ContinuationCount(leadByte) {
  if (leadByte >= 0xC0 && leadByte <= 0xDF) return 1;
  if (leadByte >= 0xE0 && leadByte <= 0xEF) return 2;
  if (leadByte >= 0xF0 && leadByte <= 0xF7) return 3;
  return 0;
}

function repairLine(line) {
  let result = '';
  let repairs = 0;
  const chars = [...line]; // spread handles surrogate pairs
  let i = 0;

  while (i < chars.length) {
    const leadByte = charToByte(chars[i]);

    if (leadByte !== null && leadByte >= 0xC0 && leadByte <= 0xF7) {
      const contCount = utf8ContinuationCount(leadByte);

      if (contCount > 0 && i + contCount < chars.length) {
        const bytes = [leadByte];
        let valid = true;

        for (let j = 1; j <= contCount; j++) {
          const nb = charToByte(chars[i + j]);
          if (nb === null || nb < 0x80 || nb > 0xBF) { valid = false; break; }
          bytes.push(nb);
        }

        if (valid) {
          const decoded = Buffer.from(bytes).toString('utf8');
          // Accept if: no replacement chars, and we decoded to fewer code points
          if (!decoded.includes('�') && [...decoded].length < bytes.length) {
            result += decoded;
            i += contCount + 1;
            repairs++;
            continue;
          }
        }
      }
    }

    result += chars[i];
    i++;
  }

  return { line: result, repairs };
}

function hasBOM(buffer) {
  return buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF;
}

function processFile(filePath, { skipCodeBlocks = true } = {}) {
  if (!existsSync(filePath)) return { status: 'not_found' };

  let buffer;
  try { buffer = readFileSync(filePath); }
  catch (err) { return { status: 'error', reason: `Read error: ${err.message}` }; }

  const bom = hasBOM(buffer);
  // Strip BOM bytes before converting to string so ﻿ isn't written back
  const content = bom ? buffer.slice(3).toString('utf8') : buffer.toString('utf8');
  const originalLength = content.length;
  const hasCRLF = content.includes('\r\n');
  const lines = content.split(/\r?\n/);

  let totalRepairs = 0;
  const repairedLines = [];
  let inCodeBlock = false;

  for (const line of lines) {
    if (skipCodeBlocks && line.trim().startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      repairedLines.push(line);
      continue;
    }

    if (skipCodeBlocks && inCodeBlock) {
      repairedLines.push(line);
      continue;
    }

    const { line: repaired, repairs } = repairLine(line);
    repairedLines.push(repaired);
    totalRepairs += repairs;
  }

  if (totalRepairs === 0 && !bom) return { status: 'clean' };

  const result = repairedLines.join(hasCRLF ? '\r\n' : '\n');

  if (result.length === 0)
    return { status: 'error', reason: 'Result is empty after repair' };
  if (result.length < originalLength * 0.5)
    return { status: 'error', reason: `Suspiciously short: ${result.length} vs ${originalLength}` };

  // Warn about any remaining high-byte sequences that weren't decoded
  const remaining = result.match(/[âÃÂã][^\x00-\x7F]+/g);
  if (remaining) {
    const unique = [...new Set(remaining.map(s => s.slice(0, 6)))].slice(0, 5);
    console.log(`  ⚠ Unhandled sequences (manual review): ${unique.join(', ')}`);
  }

  try {
    if (/(?:^|[\\/])COMPLETION_LOG(?:\.archive)?\.md$/i.test(filePath)) {
      protectedWrite({
        path: filePath,
        content: result,
        classification: 'completion_log',
        override: { reason: 'repair completion-log UTF-8 encoding' },
      });
    } else {
      writeFileSync(filePath, result, { encoding: 'utf8' });
    }
  }
  catch (err) { return { status: 'error', reason: `Write error: ${err.message}` }; }

  return { status: 'fixed', repairs: totalRepairs, hadBOM: bom };
}

// Archive files contain complex nested code blocks that defeat the simple
// toggle heuristic, so we skip code-block detection for them.
// Mojibake sequences (â€", âœ…, â•, etc.) never appear in real JavaScript code,
// so applying repairs inside code blocks in archive files is safe.
const TARGET_FILES = [
  { path: 'C:\\Sivants Projects\\orbit\\COMPLETION_LOG.md', skipCodeBlocks: true },
  { path: 'C:\\Sivants Projects\\orbit\\COMPLETION_LOG.archive.md', skipCodeBlocks: false },
  { path: 'C:\\Sivants Projects\\BLC\\COMPLETION_LOG.md', skipCodeBlocks: true },
  { path: 'C:\\Sivants Projects\\BLC\\COMPLETION_LOG.archive.md', skipCodeBlocks: false },
  { path: 'C:\\Sivants Projects\\HereForIt\\COMPLETION_LOG.md', skipCodeBlocks: true },
  { path: 'C:\\Sivants Projects\\HereForIt\\COMPLETION_LOG.archive.md', skipCodeBlocks: false },
  { path: 'C:\\Sivants Projects\\sivants-api\\COMPLETION_LOG.md', skipCodeBlocks: true },
  { path: 'C:\\Sivants Projects\\sivants-api\\COMPLETION_LOG.archive.md', skipCodeBlocks: false },
  { path: 'C:\\Sivants Projects\\Image Studio\\COMPLETION_LOG.md', skipCodeBlocks: true },
  { path: 'C:\\Sivants Projects\\Image Studio\\COMPLETION_LOG.archive.md', skipCodeBlocks: false },
];

console.log('=== UTF-8 Mojibake Repair ===\n');
const summary = { fixed: [], clean: [], not_found: [], errored: [] };

for (const { path: filePath, skipCodeBlocks } of TARGET_FILES) {
  const label = `${filePath.split('\\').slice(-2, -1)[0]}/${basename(filePath)}`;
  process.stdout.write(`${label} ... `);
  const r = processFile(filePath, { skipCodeBlocks });

  if (r.status === 'fixed') {
    console.log(`FIXED (${r.repairs} sequences${r.hadBOM ? ', stripped BOM' : ''})`);
    summary.fixed.push(filePath);
  } else if (r.status === 'clean') {
    console.log('clean');
    summary.clean.push(filePath);
  } else if (r.status === 'not_found') {
    console.log('not found');
    summary.not_found.push(filePath);
  } else {
    console.log(`ERROR: ${r.reason}`);
    summary.errored.push({ path: filePath, reason: r.reason });
  }
}

console.log(`
=== Summary ===
Fixed:     ${summary.fixed.length}
Clean:     ${summary.clean.length}
Not found: ${summary.not_found.length}
Errors:    ${summary.errored.length}`);

if (summary.errored.length > 0) {
  summary.errored.forEach(({ path, reason }) => console.error(`  ERROR ${path}: ${reason}`));
  process.exit(1);
}
