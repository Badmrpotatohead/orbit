#!/usr/bin/env node
// Backfill missing operator completion entries from the durable sources left by
// completed queue work. This is intentionally a one-shot operator command: it
// never changes queue truth and it never pushes non-Orbit repositories.

import Database from 'better-sqlite3';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from '../src/managed-child-process.js';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendMainEntry, getCompletionArchivePath, readCompletionLog } from '../src/completion-log.js';
import { parseCompletionReport } from '../src/completion-log.js';
import { normalizeCompletionReport } from '../src/completion-report-ingestion.js';

export const BACKFILL_CUTOFF = '2026-07-25';
export const BACKFILL_NOTE_PREFIX = 'Backfilled from git on 2026-09-08:';
const PEOPLE_PC_REF = 'origin/pc-history-2026-06-12-to-08-29';

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] || null : null;
}

function command(cwd, args, { allowFailure = false } = {}) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (error) {
    if (allowFailure) return '';
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${error.stderr?.toString().trim() || error.message}`);
  }
}

function normalizeNumber(value) {
  const number = String(value || '').trim().replace(/^#/, '');
  return /^\d+(?:[a-z]+)?(?:~\d+)?$/i.test(number) ? number.toLowerCase() : null;
}

function projectName(slug, project) {
  return String(project?.name || project?.displayName || slug || 'Project').trim();
}

function canonicalBranch(project) {
  return String(project?.gitPublish?.branch || project?.canonicalBranch || project?.canonical_branch || 'master')
    .trim().replace(/^refs\/heads\//, '') || 'master';
}

function promptDescription(content, number) {
  const first = String(content || '').split(/\r?\n/).find(line => line.trim()) || '';
  return first
    .replace(new RegExp(`^\\s*(?:\\[[^\]]+\\]\\s*)?(?:PROMPT\\s*)?#${String(number).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[—–:-]*\\s*`, 'i'), '')
    .trim() || 'Completion backfill';
}

function completionStatus(status) {
  const normalized = String(status || '').trim().toLowerCase();
  if (['completed', 'shipped'].includes(normalized)) return '✅ Shipped';
  if (normalized === 'partial') return '⚠️ Partial';
  return '❌ Failed';
}

function dateOnly(value) {
  const text = String(value || '').trim();
  const direct = text.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  if (direct) return direct;
  const time = Date.parse(text);
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : BACKFILL_CUTOFF;
}

function filesForCommit(projectPath, hash) {
  if (!hash) return [];
  return command(projectPath, ['show', '--format=', '--name-only', hash], { allowFailure: true })
    .split(/\r?\n/).map(value => value.trim()).filter(Boolean);
}

function commitForPrompt(projectPath, ref, number) {
  const escaped = String(number).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const output = command(projectPath, ['log', ref, '--format=%H%x1f%cs%x1f%s', '--grep', `#${number}`, '--regexp-ignore-case'], { allowFailure: true });
  for (const line of output.split(/\r?\n/)) {
    const [hash, date, subject] = line.split('\x1f');
    if (hash && new RegExp(`(?:PROMPT\\s*)?#${escaped}(?:\\b|[^0-9a-z])`, 'i').test(subject || '')) {
      return { hash, date, subject: subject || '', filesChanged: filesForCommit(projectPath, hash) };
    }
  }
  return null;
}

function logCandidates(row, orbitDir) {
  const direct = String(row.log_path || '').trim();
  const candidates = direct ? [direct, direct.replace(/\.log$/i, '.clean.log')] : [];
  const folder = join(orbitDir, 'logs', 'prompts', 'prompts');
  if (existsSync(folder)) {
    const suffix = `--q${row.id}.clean.log`;
    for (const file of readdirSync(folder)) {
      if (file.endsWith(suffix)) candidates.push(join(folder, file));
    }
  }
  return [...new Set(candidates)];
}

function reportForRow(row, orbitDir) {
  for (const path of logCandidates(row, orbitDir)) {
    if (!existsSync(path)) continue;
    try {
      const report = normalizeCompletionReport(parseCompletionReport(readFileSync(path, 'utf8')));
      if (report?.status) return { ...report, path };
    } catch { /* try the next durable log */ }
  }
  return null;
}

export function existingCompletionKinds(logPath) {
  const source = readCompletionLog(logPath, { scope: 'family', includeRotated: false });
  const text = source.content || '';
  const normal = new Set();
  const pc = new Set();
  for (const match of text.matchAll(/^##\s+(?:PROMPT\s+)?#(\d+(?:[a-z]+)?(?:~\d+)?)([^\n]*)$/gim)) {
    const number = normalizeNumber(match[1]);
    if (!number) continue;
    if (/\(PC,\s*pre-baseline\)/i.test(match[2] || '')) pc.add(number);
    else normal.add(number);
  }
  for (const match of text.matchAll(/^\|\s*#(\d+(?:[a-z]+)?(?:~\d+)?)\s*\|/gim)) normal.add(normalizeNumber(match[1]));
  return { normal, pc };
}

export function renderBackfillEntry(entry) {
  const title = entry.pcPreBaseline ? `PROMPT #${entry.number} (PC, pre-baseline)` : `PROMPT #${entry.number}`;
  const files = Array.isArray(entry.filesChanged) ? entry.filesChanged.join(', ') : String(entry.filesChanged || 'none');
  return [
    `## ${title} — ${entry.description || 'Completion backfill'}`,
    `**Status:** ${completionStatus(entry.status)}`,
    `**Date:** ${dateOnly(entry.date)}`,
    `**Commit:** ${entry.commit || 'none'}`,
    `**Files changed:** ${files || 'none'}`,
    `**Notes:** ${BACKFILL_NOTE_PREFIX} ${entry.sourceLabel}.`,
    '',
  ].join('\n');
}

function entryFromRow(row, project, orbitDir, { ref = canonicalBranch(project), pcPreBaseline = false } = {}) {
  const report = reportForRow(row, orbitDir);
  const worldgen = String(row.project || '').toLowerCase() === 'worldgen';
  const git = pcPreBaseline || !worldgen
    ? commitForPrompt(project.path, ref, row.prompt_number)
    : null;
  const sourceLabel = report ? '(a) saved run log' : git ? '(b) canonical-branch commit' : '(c) queue row';
  return {
    number: normalizeNumber(row.prompt_number),
    description: promptDescription(row.content, row.prompt_number),
    status: report?.status || row.status,
    date: report ? (row.completed_at || row.updated_at || row.created_at) : (git?.date || row.completed_at || row.updated_at || row.created_at),
    // Worldgen's commit subjects never carried prompt numbers, so only a saved
    // report may name a commit. Its queue-only fallback is deliberately (c).
    commit: report?.commit || git?.hash || (worldgen ? 'none' : (row.commit_verified_hash || row.integrated_commit_hash || 'none')),
    filesChanged: report?.filesChanged || git?.filesChanged || [],
    sourceLabel,
    pcPreBaseline,
  };
}

function isPeople(slug, project) {
  return /studioanchor.*people|people/i.test(`${slug} ${project?.name || ''}`) && /studioanchor|people/i.test(`${slug} ${project?.path || ''}`);
}

export function planProjectBackfill({ slug, project, rows, orbitDir }) {
  const logPath = join(project.path, project.completion_log || 'COMPLETION_LOG.md');
  const existing = existingCompletionKinds(logPath);
  const planned = [];
  for (const row of rows) {
    const number = normalizeNumber(row.prompt_number);
    if (!number || existing.normal.has(number)) continue;
    planned.push(entryFromRow(row, project, orbitDir));
  }
  if (isPeople(slug, project)) {
    const pcRows = command(project.path, ['log', PEOPLE_PC_REF, '--format=%H%x1f%cs%x1f%s'], { allowFailure: true })
      .split(/\r?\n/).map(line => line.split('\x1f')).filter(parts => parts.length === 3)
      .map(([hash, date, subject]) => ({ hash, date, subject, prompt_number: subject.match(/#(\d+(?:[a-z]+)?)/i)?.[1] || null }));
    for (const row of pcRows) {
      const number = normalizeNumber(row.prompt_number);
      if (!number || existing.normal.has(number) || existing.pc.has(number)) continue;
      planned.push({
        number,
        description: row.subject.replace(/.*?#\d+(?:[a-z]+)?\s*[—–:-]*\s*/i, '').trim() || 'PC pre-baseline completion',
        status: 'completed', date: row.date, commit: row.hash, filesChanged: filesForCommit(project.path, row.hash),
        sourceLabel: '(b) PC pre-baseline branch commit', pcPreBaseline: true,
      });
    }
  }
  return planned.sort((a, b) => String(b.date).localeCompare(String(a.date)));
}

function writeEntries(project, entries) {
  const logPath = join(project.path, project.completion_log || 'COMPLETION_LOG.md');
  // appendMainEntry inserts at the top of compact/archive logs, so write oldest
  // first and leave the completed backfill range newest-first.
  for (const entry of [...entries].reverse()) appendMainEntry(logPath, renderBackfillEntry(entry));
  return [logPath, getCompletionArchivePath(logPath)].filter(existsSync);
}

function main() {
  const requested = option('--project');
  const write = process.argv.includes('--write');
  const all = process.argv.includes('--all');
  if ((requested && all) || (!requested && !all)) throw new Error('use exactly one of --project <slug> or --all');
  const orbitDir = process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit');
  const config = JSON.parse(readFileSync(join(orbitDir, 'config.json'), 'utf8'));
  const projects = Object.entries(config.projects || {}).filter(([slug]) => !requested || slug === requested);
  if (requested && projects.length !== 1) throw new Error(`unknown project: ${requested}`);
  const db = new Database(join(orbitDir, 'queue.db'), { readonly: true });
  const query = db.prepare(`SELECT id, project, prompt_number, status, content, created_at, completed_at, updated_at, log_path, commit_verified_hash, integrated_commit_hash
    FROM prompts WHERE project = ? AND status IN ('completed', 'partial')
    AND date(COALESCE(completed_at, updated_at, created_at)) >= date(?)`);
  const pushRequired = [];
  for (const [slug, project] of projects) {
    if (!project?.path || !existsSync(project.path)) {
      console.log(`[backfill] ${slug}: 0 ${write ? 'written' : 'would write'} entries (project path unavailable)`);
      continue;
    }
    const entries = planProjectBackfill({ slug, project, rows: query.all(slug, BACKFILL_CUTOFF), orbitDir });
    console.log(`[backfill] ${slug}: ${entries.length} ${write ? 'writing' : 'would write'} entries`);
    if (!write || !entries.length) continue;
    const paths = writeEntries(project, entries);
    command(project.path, ['add', '--', ...paths.map(path => path.replace(`${project.path}\\`, ''))]);
    command(project.path, ['commit', '-m', `[${projectName(slug, project)}] Completion log backfill — ${entries.length} entries from git`]);
    if (slug === 'orbit') command(project.path, ['push', 'origin', 'HEAD:master']);
    else pushRequired.push(slug);
  }
  db.close();
  if (pushRequired.length) console.log(`[backfill] operator push required: ${pushRequired.join(', ')}`);
}

if (process.argv[1] && dirname(fileURLToPath(import.meta.url)) === dirname(process.argv[1])) {
  main();
}
