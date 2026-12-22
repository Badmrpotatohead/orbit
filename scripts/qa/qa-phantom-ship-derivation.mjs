#!/usr/bin/env node

import Database from 'better-sqlite3';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../../src/config.js';
import { queueDb } from '../../src/paths.js';
import { deriveCompletionStatus, isAuditPromptRequiringArtifact } from '../../src/queue-finalization.js';

const daysArg = process.argv.find(arg => arg.startsWith('--days='));
const days = daysArg ? Math.max(1, Math.min(90, Number(daysArg.slice('--days='.length)) || 7)) : 7;
const projectArg = process.argv.find(arg => arg.startsWith('--project='));
const projectFilter = projectArg ? projectArg.slice('--project='.length).trim() : null;
const failOnDemotion = process.argv.includes('--fail-on-demotion');

function normalizePromptNumber(value) {
  return String(value || '').trim().toLowerCase();
}

function parsePromptNumber(content) {
  const firstLine = String(content || '').split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
  const match = firstLine.match(/(?:^|\b)Prompt\s+#(\d+[a-z]?)/i) || firstLine.match(/#(\d+[a-z]?)/i);
  return match ? normalizePromptNumber(match[1]) : null;
}

function hasRealCommit(value) {
  const text = String(value || '').trim().toLowerCase();
  return !!text && !['none', '(none)', 'n/a', 'null', 'pending', '(pending)', 'no commit detected'].includes(text);
}

function hasUsableSummary(value) {
  const text = String(value || '').trim();
  return text.length >= 12
    && !/^PTY parked-completion safety-net/i.test(text)
    && !/no run summary captured/i.test(text)
    && !/did not produce a structured completion report/i.test(text);
}

function normalizeStatus(value) {
  const text = String(value || '').toLowerCase();
  if (/shipped|completed|✅|âœ…/.test(text)) return 'completed';
  if (/partial|needs input|⚠|âš/.test(text)) return 'partial';
  if (/failed|failure|❌|âŒ/.test(text)) return 'failed';
  return null;
}

function parseCompactRows(content) {
  const entries = new Map();
  const rowRe = /^\|\s*#(\d+[a-z]?)\s*\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|\s*$/i;
  for (const line of String(content || '').replace(/\r\n/g, '\n').split('\n')) {
    const match = line.match(rowRe);
    if (!match) continue;
    const status = normalizeStatus(match[2]);
    if (!status) continue;
    entries.set(normalizePromptNumber(match[1]), {
      status,
      description: match[3].trim(),
      commit: match[4].trim(),
      date: match[5].trim(),
      summary: match[3].trim(),
    });
  }
  return entries;
}

function parseFullBlocks(content) {
  const entries = new Map();
  const normalized = String(content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const headingRe = /^## PROMPT #(\d+[a-z]?)[^\n]*$/gim;
  const matches = [...normalized.matchAll(headingRe)];
  for (let index = 0; index < matches.length; index++) {
    const match = matches[index];
    const start = match.index;
    const end = index + 1 < matches.length ? matches[index + 1].index : normalized.length;
    const block = normalized.slice(start, end);
    const number = normalizePromptNumber(match[1]);
    const status = normalizeStatus(block.match(/^\*\*Status:\*\*\s*([^\n]+)/im)?.[1]);
    if (!status) continue;
    entries.set(number, {
      status,
      description: block.match(/^\*\*Description:\*\*\s*([^\n]+)/im)?.[1]?.trim() || '',
      commit: block.match(/^\*\*Commit:\*\*\s*([^\n]+)/im)?.[1]?.trim() || '',
      date: block.match(/^\*\*Date:\*\*\s*([^\n]+)/im)?.[1]?.trim() || '',
      summary: block.match(/^\*\*Notes:\*\*\s*([\s\S]*?)(?:\n---\s*$|$)/im)?.[1]?.trim() || '',
    });
  }
  return entries;
}

function readProjectLogEntries(project) {
  const logPath = join(project.path, project.completion_log || 'COMPLETION_LOG.md');
  const entries = new Map();
  for (const path of [logPath, logPath.replace(/COMPLETION_LOG\.md$/i, 'COMPLETION_LOG.archive.md')]) {
    if (!existsSync(path)) continue;
    const content = readFileSync(path, 'utf8');
    const parsed = content.includes('Orbit Compact Log') || /^\|\s*#\d+[a-z]?\s*\|/im.test(content)
      ? parseCompactRows(content)
      : parseFullBlocks(content);
    for (const [number, entry] of parsed) {
      if (!entries.has(number) || path.endsWith('archive.md')) entries.set(number, entry);
    }
  }
  return entries;
}

const config = loadConfig();
const db = new Database(queueDb, { readonly: true });
db.pragma('busy_timeout = 5000');

const rows = db.prepare(`
  SELECT id, project, content, prompt_number, status, completed_at
    FROM prompts
   WHERE status = 'completed'
     AND completed_at >= datetime('now', ?)
   ORDER BY completed_at DESC
`).all(`-${days} days`);

let checked = 0;
let missingLog = 0;
const wouldDemote = [];

for (const [slug, project] of Object.entries(config.projects || {})) {
  if (projectFilter && slug !== projectFilter) continue;
  const projectRows = rows.filter(row => row.project === slug);
  if (!projectRows.length) continue;
  const logEntries = readProjectLogEntries(project);

  for (const row of projectRows) {
    const number = normalizePromptNumber(row.prompt_number) || parsePromptNumber(row.content);
    if (!number) continue;
    const entry = logEntries.get(number);
    if (!entry) {
      missingLog++;
      continue;
    }
    const expectsCommit = row?.content ? !isAuditPromptRequiringArtifact(row.content) : true;
    const derived = deriveCompletionStatus({
      status: 'completed',
      hasResolvedCommit: hasRealCommit(entry.commit),
      hasUsableSummary: hasUsableSummary(entry.summary || entry.description),
      expectsCommit,
    });
    checked++;
    if (derived !== 'completed') {
      wouldDemote.push({
        project: slug,
        queueRowId: row.id,
        promptNumber: number,
        commit: entry.commit || 'none',
        completedAt: row.completed_at,
        expectsCommit,
        derived,
      });
    }
  }
}

db.close();

console.log(`phantom-ship derivation audit: days=${days} checked=${checked} missingLog=${missingLog} wouldDemote=${wouldDemote.length}`);
for (const item of wouldDemote.slice(0, 50)) {
  console.log(`${item.project} q${item.queueRowId} #${item.promptNumber}: commit=${item.commit} expectsCommit=${item.expectsCommit} -> ${item.derived}`);
}
if (wouldDemote.length > 50) {
  console.log(`... ${wouldDemote.length - 50} additional demotions omitted`);
}

if (failOnDemotion && wouldDemote.length > 0) {
  process.exitCode = 1;
}

process.exit(process.exitCode || 0);
