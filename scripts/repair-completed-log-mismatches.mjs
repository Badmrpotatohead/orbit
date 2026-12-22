#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { acquireFinalizationLock } from '../src/finalization-lock.js';
import { getDb, initQueue, setVerdict } from '../src/queue.js';

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const projectArg = process.argv.find((arg) => arg.startsWith('--project='));
const projectFilter = projectArg ? projectArg.slice('--project='.length) : null;

function warn(message) {
  console.error(`[repair-completed-log-mismatches] ${message}`);
}

function normalizeStatus(value) {
  const text = String(value || '').toLowerCase();
  if (/✅|âœ…|shipped|completed/.test(text)) return 'completed';
  if (/❌|âŒ|failed|failure/.test(text)) return 'failed';
  if (/⚠|âš|partial|needs input/.test(text)) return 'partial';
  return null;
}

function parsePromptNumber(content) {
  const firstLine = String(content || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
  const match = firstLine.match(/(?:^|\b)Prompt\s+#(\d+[a-z]?)/i) || firstLine.match(/#(\d+[a-z]?)/i);
  return match ? match[1].toLowerCase() : null;
}

function parseCompactRows(content, source) {
  const rows = new Map();
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  const rowRe = /^\|\s*#(\d+[a-z]?)\s*\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|\s*$/i;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line.trim().startsWith('| #')) continue;
    const match = line.match(rowRe);
    if (!match) {
      warn(`${source}:${index + 1}: corrupted compact row skipped`);
      continue;
    }
    const status = normalizeStatus(match[2]);
    const date = match[5].trim();
    if (!status || !/^\d{4}-\d{2}-\d{2}/.test(date)) {
      warn(`${source}:${index + 1}: compact row missing strict status/date fields; skipped`);
      continue;
    }
    rows.set(match[1].toLowerCase(), {
      number: match[1].toLowerCase(),
      status,
      description: match[3].trim(),
      commit: match[4].trim(),
      date,
      source,
      line: index + 1,
      complete: false,
    });
  }
  return rows;
}

function parseFullBlocks(content, source) {
  const normalized = String(content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const headingRe = /^## PROMPT #(\d+[a-z]?)[^\n]*$/gim;
  const matches = [...normalized.matchAll(headingRe)];
  const blocks = new Map();
  for (let index = 0; index < matches.length; index++) {
    const match = matches[index];
    const start = match.index;
    const end = index + 1 < matches.length ? matches[index + 1].index : normalized.length;
    const block = normalized.slice(start, end);
    const number = match[1].toLowerCase();
    const status = normalizeStatus(block.match(/^\*\*Status:\*\*\s*([^\n]+)/im)?.[1]);
    const date = block.match(/^\*\*Date:\*\*\s*([^\n]+)/im)?.[1]?.trim() || '';
    const commit = block.match(/^\*\*Commit:\*\*\s*([^\n]+)/im)?.[1]?.trim() || '';
    const notes = block.match(/^\*\*Notes:\*\*\s*([\s\S]+)/im)?.[1]?.trim() || '';
    const hasSeparator = /\n---\s*(?:\n|$)/.test(block) || index + 1 < matches.length;
    if (!status || !date || Number.isNaN(Date.parse(date)) || !commit || !notes || !hasSeparator) {
      warn(`${source}: PROMPT #${number} is truncated or missing required fields; skipped`);
      continue;
    }
    blocks.set(number, {
      number,
      status,
      date,
      commit,
      source,
      complete: true,
    });
  }
  return blocks;
}

function readLogTruth(projectPath, completionLogName) {
  const logPath = join(projectPath, completionLogName || 'COMPLETION_LOG.md');
  if (!existsSync(logPath)) return new Map();
  const active = readFileSync(logPath, 'utf8');
  const isCompact = active.includes('Orbit Compact Log') || /^\|\s*#\d+[a-z]?\s*\|/im.test(active);
  const strictEntries = isCompact ? parseCompactRows(active, logPath) : parseFullBlocks(active, logPath);

  const archivePath = logPath.replace(/COMPLETION_LOG\.md$/i, 'COMPLETION_LOG.archive.md');
  const fullEntries = new Map(isCompact ? [] : strictEntries);
  if (existsSync(archivePath)) {
    for (const [number, entry] of parseFullBlocks(readFileSync(archivePath, 'utf8'), archivePath)) {
      if (!fullEntries.has(number)) fullEntries.set(number, entry);
    }
  }

  if (!isCompact) return strictEntries;

  const completeCompactEntries = new Map();
  for (const [number, row] of strictEntries) {
    const full = fullEntries.get(number);
    if (!full || full.status !== row.status || !full.complete) {
      warn(`${logPath}: compact row #${number} has no matching complete archive entry; skipped`);
      continue;
    }
    completeCompactEntries.set(number, { ...row, complete: true });
  }
  return completeCompactEntries;
}

function withBusyRetry(label, fn) {
  const delays = [50, 100, 200, 400, 800, 1600];
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (err?.code !== 'SQLITE_BUSY' || attempt === delays.length) throw err;
      const end = Date.now() + delays[attempt];
      while (Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      warn(`${label}: SQLITE_BUSY, retrying`);
    }
  }
  return null;
}

const config = loadConfig();
await initQueue();
const db = getDb();
db.pragma('busy_timeout = 5000');

let repaired = 0;
let skipped = 0;

for (const [slug, project] of Object.entries(config.projects || {})) {
  if (projectFilter && slug !== projectFilter) continue;
  const logTruth = readLogTruth(project.path, project.completion_log || 'COMPLETION_LOG.md');
  if (!logTruth.size) continue;

  const rows = withBusyRetry(`${slug}:select`, () => db.prepare(
    `SELECT id, project, content, prompt_number, status
       FROM prompts
      WHERE project = ? AND status = 'completed'`
  ).all(slug));

  for (const row of rows) {
    const number = String(row.prompt_number || parsePromptNumber(row.content) || '').toLowerCase();
    if (!number) { skipped++; continue; }
    const truth = logTruth.get(number);
    if (!truth || !truth.complete || !['failed', 'partial'].includes(truth.status)) continue;

    const lock = acquireFinalizationLock(slug, row.id, { reason: 'historical repair' });
    if (!lock.acquired) {
      skipped++;
      warn(`${slug}: q${row.id} lock busy; skipped`);
      continue;
    }
    try {
      const current = withBusyRetry(`${slug}:read:q${row.id}`, () => db.prepare('SELECT status FROM prompts WHERE id = ?').get(row.id));
      if (!current || current.status !== 'completed') { skipped++; continue; }
      const message = `Historical repair: COMPLETION_LOG records prompt #${number} as ${truth.status}, so completed queue row was marked failed for retry.`;
      if (!dryRun) {
        withBusyRetry(`${slug}:update:q${row.id}`, () => setVerdict(row.id, truth.status, {
          source: 'agent_report',
          evidence: { writer: 'repair-completed-log-mismatches', promptNumber: number, logStatus: truth.status },
          error: message,
        }));
      }
      repaired++;
      console.log(`${dryRun ? 'DRY-RUN ' : ''}repaired ${slug} q${row.id} prompt #${number}: log=${truth.status}`);
    } finally {
      lock.release();
    }
  }
}

db.close();
console.log(`${dryRun ? 'dry-run ' : ''}complete: repaired=${repaired} skipped=${skipped}`);
