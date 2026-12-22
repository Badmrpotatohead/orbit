// Stream-oriented completion-log indexing. Extracts prompt numbers and queue
// row IDs without retaining the full file string in caches or scan closures.

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { extractEntryMetadata } from './completion-log.js';

const PROMPT_HEADING_RE = /^#{1,4}\s*(?:PROMPT\s*)?#(\d+(?:[a-z]+)?(?:~\d+)?)\b/i;
const COMPACT_ROW_RE = /^\|\s*#(\d+(?:[a-z]+)?(?:~\d+)?)\s*\|/i;
const QUEUE_ROW_RE = /\*\*(?:Status|Queue Row ID):\*\*\s*(?:q?(\d+)|([^\r\n]+))/i;
const PHANTOM_COMPACT_CHORE_RE = /^\s*chore:\s*(?:record\s+)?completion log for prompt\b/i;
const CHUNK_SIZE = 64 * 1024;
const CARRY_CAP = 8 * 1024;

function isPhantomCompactChore(description) {
  return PHANTOM_COMPACT_CHORE_RE.test(String(description || ''));
}

function scanLineForIndex(line, numbers, queueRowIds, statusHolder) {
  const heading = line.match(PROMPT_HEADING_RE);
  if (heading) numbers.push(String(heading[1]).toLowerCase());
  const compact = line.match(COMPACT_ROW_RE);
  if (compact) {
    const cells = line.split('|');
    const description = String(cells[3] || '').trim();
    if (!isPhantomCompactChore(description)) numbers.push(String(compact[1]).toLowerCase());
  }
  const token = QUEUE_ROW_RE.exec(line);
  if (!token) return;
  if (/\*\*Status:\*\*/i.test(line)) {
    statusHolder.status = String(token[2] || '').trim() || statusHolder.status;
    return;
  }
  if (token[1]) queueRowIds.push({ id: Number(token[1]), status: statusHolder.status });
}

export function extractPromptIndicesFromText(text) {
  const numbers = [];
  const queueRowIds = [];
  const statusHolder = { status: '❌ Failed' };
  for (const line of String(text || '').split(/\r?\n/)) {
    scanLineForIndex(line, numbers, queueRowIds, statusHolder);
  }
  return {
    numbers: [...new Set(numbers)],
    queueRowIds,
  };
}

function readFileChunks(filePath, onChunk) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
  } catch {
    return false;
  }
  try {
    const buf = Buffer.alloc(CHUNK_SIZE);
    let carry = '';
    let bytes = 0;
    let n;
    while ((n = readSync(fd, buf, 0, buf.length, bytes)) > 0) {
      bytes += n;
      const chunk = carry + buf.toString('utf8', 0, n);
      const lastNl = chunk.lastIndexOf('\n');
      if (lastNl < 0) {
        carry = chunk.length > CARRY_CAP ? chunk.slice(-CARRY_CAP) : chunk;
        continue;
      }
      onChunk(chunk.slice(0, lastNl));
      carry = chunk.slice(lastNl + 1);
      if (carry.length > CARRY_CAP) carry = carry.slice(-CARRY_CAP);
    }
    if (carry) onChunk(carry);
    return true;
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }
}

export function extractPromptIndicesFromFile(filePath) {
  const numbers = [];
  const queueRowIds = [];
  const statusHolder = { status: '❌ Failed' };
  const ok = readFileChunks(filePath, (block) => {
    for (const line of block.split(/\r?\n/)) {
      scanLineForIndex(line, numbers, queueRowIds, statusHolder);
    }
  });
  if (!ok) throw new Error(`could not read '${filePath}'`);
  return {
    numbers: [...new Set(numbers)],
    queueRowIds,
  };
}

export function extractPromptEvidenceFromText(text) {
  const observations = [];
  const pending = [];
  const flush = () => {
    if (!pending.length) return;
    const entry = pending.join('\n');
    pending.length = 0;
    const metadata = extractEntryMetadata(entry);
    if (!metadata || isPhantomCompactChore(metadata.description)) return;
    observations.push({
      label: String(metadata.number).toLowerCase(),
      commit_hash: metadata.commit || null,
      queue_row_id: metadata.queueRowId == null ? null : Number(metadata.queueRowId),
      summary: metadata.description,
      sources: ['completion-log'],
    });
  };
  for (const line of String(text || '').split(/\r?\n/)) {
    if (PROMPT_HEADING_RE.test(line)) {
      flush();
      pending.push(line);
      continue;
    }
    if (pending.length) {
      pending.push(line);
      continue;
    }
    const compact = line.match(/^\|\s*#(\d+(?:[a-z]+)?(?:~\d+)?)\s*\|([^|]*)\|([^|]*)\|([^|]*)\|/i);
    if (!compact) continue;
    const summary = String(compact[3] || '').trim();
    if (isPhantomCompactChore(summary)) continue;
    observations.push({
      label: String(compact[1]).toLowerCase(),
      commit_hash: String(compact[4] || '').trim() || null,
      queue_row_id: null,
      summary,
      sources: ['completion-log'],
    });
  }
  flush();
  return observations;
}

export function extractPromptEvidenceFromFile(filePath) {
  const observations = [];
  const pending = [];
  const flush = () => {
    if (!pending.length) return;
    const entry = pending.join('\n');
    pending.length = 0;
    const metadata = extractEntryMetadata(entry);
    if (!metadata || isPhantomCompactChore(metadata.description)) return;
    observations.push({
      label: String(metadata.number).toLowerCase(),
      commit_hash: metadata.commit || null,
      queue_row_id: metadata.queueRowId == null ? null : Number(metadata.queueRowId),
      summary: metadata.description,
      sources: ['completion-log'],
    });
  };
  const ok = readFileChunks(filePath, (block) => {
    for (const line of block.split(/\r?\n/)) {
      if (PROMPT_HEADING_RE.test(line)) {
        flush();
        pending.push(line);
        continue;
      }
      if (pending.length) {
        pending.push(line);
        if (pending.length > 400) flush();
        continue;
      }
      const compact = line.match(/^\|\s*#(\d+(?:[a-z]+)?(?:~\d+)?)\s*\|([^|]*)\|([^|]*)\|([^|]*)\|/i);
      if (!compact) continue;
      const summary = String(compact[3] || '').trim();
      if (isPhantomCompactChore(summary)) continue;
      observations.push({
        label: String(compact[1]).toLowerCase(),
        commit_hash: String(compact[4] || '').trim() || null,
        queue_row_id: null,
        summary,
        sources: ['completion-log'],
      });
    }
  });
  if (!ok) throw new Error(`could not read '${filePath}'`);
  flush();
  return observations;
}

export function hashFileInto(hasher, filePath) {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(CHUNK_SIZE);
    let bytes = 0;
    let n;
    while ((n = readSync(fd, buf, 0, buf.length, bytes)) > 0) {
      bytes += n;
      hasher.update(buf.subarray(0, n));
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function hashCompletionLogFiles(files = []) {
  const contentHash = createHash('sha256');
  let hasFiles = false;
  for (const file of files) {
    const path = file?.path || '';
    const exists = file?.exists === true;
    if (exists && file.kind !== 'active') hasFiles = true;
    if (!exists) {
      contentHash.update(`${path}\0absent\0`);
      continue;
    }
    let size = file.size;
    if (size == null) {
      try { size = statSync(path).size; } catch { size = null; }
    }
    contentHash.update(`${path}\0${size ?? 'absent'}\0`);
    if (size == null) continue;
    try { hashFileInto(contentHash, path); } catch { /* unreadable treated as empty body */ }
    contentHash.update('\0');
  }
  return { contentSig: contentHash.digest('hex'), hasFiles };
}
