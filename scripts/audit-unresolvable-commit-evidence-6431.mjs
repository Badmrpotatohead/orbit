#!/usr/bin/env node

import { execFileSync } from '../src/managed-child-process.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TARGET_HASH = '8a4b2c1d';
const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? resolve(process.argv[index + 1]) : fallback;
}

async function openReadonly(dbPath) {
  try {
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    return { db, close: () => db.close() };
  } catch {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    return { db, close: () => db.close() };
  }
}

function promptTagRegex(promptNumber) {
  const escaped = String(promptNumber || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return escaped
    ? new RegExp(`(?:^|\\b)(?:Prompt\\s*)?#${escaped}(?![a-z0-9~])`, 'i')
    : null;
}

function projectHistory(projectRoot) {
  if (!projectRoot || !existsSync(projectRoot)) return { available: false, commits: [] };
  try {
    const output = execFileSync('git', ['log', '--all', '--format=%H%x1f%s'], {
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
    return {
      available: true,
      commits: output.split('\n').filter(Boolean).map(line => {
        const separator = line.indexOf('\x1f');
        return { hash: line.slice(0, separator), subject: line.slice(separator + 1) };
      }),
    };
  } catch {
    return { available: false, commits: [] };
  }
}

export function auditCommitEvidenceRows({ rows, projects }) {
  const historyByProject = new Map();
  return rows.map(row => {
    if (!historyByProject.has(row.project)) {
      historyByProject.set(row.project, projectHistory(projects?.[row.project]?.path));
    }
    const history = historyByProject.get(row.project);
    const matcher = promptTagRegex(row.prompt_number);
    const matches = history.available && matcher
      ? history.commits.filter(commit => matcher.test(commit.subject))
      : [];
    return {
      queueRowId: row.id,
      prompt: row.prompt_number,
      project: row.project,
      status: row.status,
      verdict: row.verdict || null,
      completedAt: row.completed_at || null,
      historyAvailable: history.available,
      workExists: history.available ? matches.length > 0 : null,
      matchingCommits: matches,
    };
  });
}

export function renderAudit(rows, { dbPath, generatedAt = new Date().toISOString() } = {}) {
  const shipped = rows.filter(row => row.status === 'completed' && row.verdict === 'shipped');
  const landed = shipped.filter(row => row.workExists === true);
  const absent = shipped.filter(row => row.workExists === false);
  const unknown = shipped.filter(row => row.workExists == null);
  const lines = [
    '# Prompt #6431 — Unresolvable commit-evidence audit',
    '',
    `Generated: ${generatedAt}`,
    `Source database: ${dbPath}`,
    `Target reported hash: \`${TARGET_HASH}\``,
    '',
    'This is a read-only audit. It does not rewrite queue verdicts or commit evidence.',
    '',
    '## Summary',
    '',
    `- Rows: ${rows.length}`,
    `- Completed/Shipped rows: ${shipped.length}`,
    `- Completed/Shipped with prompt-tagged work in project history: ${landed.length}`,
    `- Completed/Shipped without prompt-tagged work in project history: ${absent.length}`,
    `- Completed/Shipped not auditable because project history was unavailable: ${unknown.length}`,
    '',
    '## Row audit',
    '',
    '| Queue row | Prompt | Project | Status | Verdict | Real work in history | Matching commit(s) |',
    '|---:|---:|---|---|---|---|---|',
  ];
  for (const row of rows) {
    const work = row.workExists === true ? 'yes' : row.workExists === false ? 'no' : 'unknown';
    const commits = row.matchingCommits.length
      ? row.matchingCommits.map(commit => `\`${commit.hash.slice(0, 12)}\` ${commit.subject.replace(/\|/g, '\\|')}`).join('<br>')
      : '—';
    lines.push(`| ${row.queueRowId} | #${row.prompt} | ${row.project} | ${row.status} | ${row.verdict || '—'} | ${work} | ${commits} |`);
  }
  lines.push('');
  return lines.join('\n');
}

export async function main() {
  const stateRoot = process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit');
  const dbPath = arg('--db', join(stateRoot, 'queue.db'));
  const configPath = arg('--config', join(stateRoot, 'config.json'));
  const outputPath = arg('--output', join(SCRIPT_ROOT, 'context', 'audits', '6431-unresolvable-commit-evidence.md'));
  if (!existsSync(dbPath)) throw new Error(`Queue database not found: ${dbPath}`);
  if (!existsSync(configPath)) throw new Error(`Orbit config not found: ${configPath}`);
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const { db, close } = await openReadonly(dbPath);
  let sourceRows;
  try {
    sourceRows = db.prepare(`
      SELECT id, project, prompt_number, status, verdict, completed_at
        FROM prompts
       WHERE LOWER(TRIM(reported_commit_hash)) = ?
       ORDER BY datetime(COALESCE(completed_at, created_at)) ASC, id ASC
    `).all(TARGET_HASH);
  } finally {
    close();
  }
  const rows = auditCommitEvidenceRows({ rows: sourceRows, projects: config.projects || {} });
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, renderAudit(rows, { dbPath }), 'utf8');
  process.stdout.write(`${outputPath}\nrows=${rows.length}\n`);
  if (rows.length !== 131) process.exitCode = 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exitCode = 1;
  });
}
