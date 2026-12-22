#!/usr/bin/env node
// Repairs shipped completion-log entries whose recorded commit hashes were
// rewritten by a fork/cherry-pick event. Dry run is the default and writes only
// the plan report; --apply requires that plan to exist first.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from '../src/managed-child-process.js';
import { protectedWrite } from '../src/protected-write.js';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ORBIT_ROOT = resolve(__dirname, '..');
const ORBIT_DIR = join(homedir(), '.orbit');
const LATEST_REPORT = join(ORBIT_ROOT, 'context', 'audits', 'verdict-integrity-latest.md');
const REPAIR_REPORT = join(ORBIT_ROOT, 'context', 'audits', 'ghost-repair-2026-07-08.md');
const DAY_MS = 86400_000;
const APPLY_COMMIT_SUBJECT = 'chore: repair ghost commit pointers (verdict integrity) [orbit-auto]';

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function canonicalPromptTagLabel(value) {
  const v = String(value ?? '').trim().replace(/^#/, '').toLowerCase();
  const m = v.match(/^0*(\d+)([a-z]*)$/);
  return m ? `${m[1]}${m[2]}` : v;
}

function promptTagRegex(promptNumber) {
  const label = canonicalPromptTagLabel(promptNumber);
  if (!label) return null;
  return new RegExp(`(?:#|Prompt\\s*#|prompt\\s*#)0*${escapeRegex(label)}(?![a-z\\d])`, 'i');
}

function isChoreSubject(subject) {
  const s = String(subject || '');
  return /\[orbit-auto\]/i.test(s)
    || /completion[_ -]log/i.test(s)
    || /^\s*MCP:/i.test(s)
    || /rebuild completion log/i.test(s)
    || /de-?mojibake/i.test(s)
    || (/\[vercel skip\]/i.test(s) && /^chore/i.test(s.trimStart()));
}

function git(projectPath, args, options = {}) {
  return execFileSync('git', args, {
    cwd: projectPath,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    ...options,
  });
}

function loadConfig() {
  return JSON.parse(readFileSync(join(ORBIT_DIR, 'config.json'), 'utf8'));
}

function parseGhosts(reportText) {
  const ghostsStart = reportText.indexOf('## Ghosts');
  if (ghostsStart < 0) return [];
  const rest = reportText.slice(ghostsStart);
  const ghostsEnd = rest.search(/\n##\s+/);
  const section = ghostsEnd >= 0 ? rest.slice(0, ghostsEnd) : rest;
  const ghosts = [];
  const re = /^###\s+([^\s]+)\s+#([\w]+)\s+\(([^)]+)\)\s*\n-\s+Missing commit:\s+`([0-9a-f]{4,64})`/gim;
  let m;
  while ((m = re.exec(section))) {
    ghosts.push({
      project: m[1],
      number: m[2],
      date: m[3],
      oldHash: m[4],
    });
  }
  return ghosts;
}

function parseArchiveLog(text, logPath) {
  const headingRe = /^##\s+(?:(?:PROMPT\s+)?#)([\w]+)(?:\s+[—-]\s*(.*))?$/gm;
  const headings = [];
  let m;
  while ((m = headingRe.exec(text))) {
    headings.push({
      number: m[1],
      subject: (m[2] || '').trim(),
      start: m.index,
    });
  }

  return headings.map((heading, i) => {
    const end = i + 1 < headings.length ? headings[i + 1].start : text.length;
    const block = text.slice(heading.start, end);
    const statusM = block.match(/\*\*Status:\*\*\s*([^\n\r]+)/m);
    const dateM = block.match(/\*\*Date:\*\*\s*([^\n\r]+)/m);
    const commitM = block.match(/^(\*\*Commit:\*\*\s*)([0-9a-f]{4,64}|none)([^\n\r]*)(\r?\n?)/im);
    return {
      type: 'archive',
      logPath,
      number: heading.number,
      subject: heading.subject,
      status: (statusM?.[1] || '').trim(),
      date: (dateM?.[1] || '').trim(),
      commit: (commitM?.[2] || '').trim(),
      start: heading.start,
      end,
      block,
      commitLine: commitM ? `${commitM[1]}${commitM[2]}${commitM[3]}` : null,
      commitLineStart: commitM ? heading.start + commitM.index : -1,
      commitValueStart: commitM ? heading.start + commitM.index + commitM[1].length : -1,
      commitValueEnd: commitM ? heading.start + commitM.index + commitM[1].length + commitM[2].length : -1,
    };
  });
}

function parseCompactLog(text, logPath) {
  const entries = [];
  const rowRe = /^\|\s*(#[\w]+)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([0-9a-f]{4,64}|none)\s*\|\s*([^|]+?)\s*\|/gmu;
  let m;
  while ((m = rowRe.exec(text))) {
    const lineStart = m.index;
    const lineEnd = text.indexOf('\n', lineStart);
    entries.push({
      type: 'compact',
      logPath,
      number: m[1].replace(/^#/, '').trim(),
      subject: m[3].trim(),
      status: m[2].trim(),
      date: m[5].trim(),
      commit: m[4].trim(),
      start: lineStart,
      end: lineEnd >= 0 ? lineEnd + 1 : text.length,
      block: text.slice(lineStart, lineEnd >= 0 ? lineEnd + 1 : text.length),
      commitLine: text.slice(lineStart, lineEnd >= 0 ? lineEnd : text.length),
      commitValueStart: lineStart + m[0].indexOf(m[4]),
      commitValueEnd: lineStart + m[0].indexOf(m[4]) + m[4].length,
    });
  }
  return entries;
}

function readProjectEntries(projectPath) {
  const logs = [
    join(projectPath, 'COMPLETION_LOG.archive.md'),
    join(projectPath, 'COMPLETION_LOG.md'),
  ];
  const entries = [];
  for (const logPath of logs) {
    if (!existsSync(logPath)) continue;
    const text = readFileSync(logPath, 'utf8');
    if (logPath.endsWith('COMPLETION_LOG.archive.md')) {
      entries.push(...parseArchiveLog(text, logPath));
    } else {
      entries.push(...parseCompactLog(text, logPath));
    }
  }
  return entries;
}

function sameCalendarDate(a, b) {
  const am = String(a).slice(0, 10);
  const bm = String(b).slice(0, 10);
  return am && bm && am === bm;
}

function findLogEntry(projectPath, ghost) {
  return readProjectEntries(projectPath).filter(entry =>
    canonicalPromptTagLabel(entry.number) === canonicalPromptTagLabel(ghost.number)
    && entry.commit.toLowerCase() === ghost.oldHash.toLowerCase()
    && /✅|shipped/i.test(entry.status)
    && sameCalendarDate(entry.date, ghost.date)
  );
}

function normalizeSubject(subject) {
  return String(subject || '').trim().replace(/\s+/g, ' ');
}

function subjectTitle(subject) {
  return normalizeSubject(subject)
    .replace(/^\[[^\]]+\]\s*/, '')
    .replace(/^(?:Prompt\s*)?#?[\w]+\s*[—-]\s*/i, '')
    .trim();
}

function findCandidates(projectPath, ghost, subject) {
  const center = new Date(ghost.date).getTime();
  if (!Number.isFinite(center)) return [];
  const after = new Date(center - 3 * DAY_MS).toISOString();
  const before = new Date(center + 3 * DAY_MS).toISOString();
  const tagRe = promptTagRegex(ghost.number);
  const wantedSubject = subjectTitle(subject);
  const out = git(projectPath, [
    'log',
    '--format=%H%x1f%s%x1f%aI',
    `--after=${after}`,
    `--before=${before}`,
    '--all',
  ]);
  const byHash = new Map();
  for (const line of out.split('\n').filter(Boolean)) {
    const [hash, commitSubject, date] = line.split('\x1f');
    if (!hash || !commitSubject || isChoreSubject(commitSubject)) continue;
    const tagged = tagRe?.test(commitSubject) === true;
    const identical = wantedSubject && subjectTitle(commitSubject) === wantedSubject;
    if (tagged || identical) byHash.set(hash, { hash, subject: commitSubject, date });
  }
  return [...byHash.values()];
}

function buildPlan() {
  if (!existsSync(LATEST_REPORT)) {
    throw new Error(`Missing integrity report: ${LATEST_REPORT}`);
  }
  const ghosts = parseGhosts(readFileSync(LATEST_REPORT, 'utf8'));
  if (ghosts.length === 0) {
    throw new Error('Integrity report lists zero ghosts; stopping without re-deriving ghosts.');
  }

  const projects = loadConfig().projects || {};
  const entries = [];
  for (const ghost of ghosts) {
    const projectPath = projects[ghost.project]?.path;
    const base = { ...ghost, projectPath: projectPath || null };
    if (!projectPath || !existsSync(projectPath)) {
      entries.push({ ...base, logMatches: [], candidates: [], decision: 'UNRESOLVABLE', reason: 'project path missing' });
      continue;
    }
    const logMatches = findLogEntry(projectPath, ghost);
    const subject = logMatches.length === 1 ? logMatches[0].subject : '';
    const candidates = findCandidates(projectPath, ghost, subject);
    entries.push({
      ...base,
      logMatches,
      candidates,
      decision: candidates.length === 1 ? 'REPAIR' : 'UNRESOLVABLE',
      reason: candidates.length === 1 ? 'exactly one history candidate' : `${candidates.length} history candidates`,
    });
  }
  return entries;
}

function formatBeforeAfter(entry, candidateHash = null) {
  const before = `**Commit:** ${entry.oldHash}`;
  const after = candidateHash ? `**Commit:** ${candidateHash}` : '(unchanged)';
  return { before, after };
}

function writePlanReport(plan) {
  mkdirSync(dirname(REPAIR_REPORT), { recursive: true });
  const lines = [
    '# Ghost Repair Report — Prompt #4764',
    `**Generated:** ${new Date().toISOString()}`,
    '**Mode:** dry-run',
    `**Source report:** ${LATEST_REPORT}`,
    `**Ghost entries:** ${plan.length}`,
    '',
    '## Dry-Run Plan',
    '',
  ];
  for (const entry of plan) {
    const candidate = entry.candidates.length === 1 ? entry.candidates[0] : null;
    const { before, after } = formatBeforeAfter(entry, candidate?.hash || null);
    lines.push(
      `### ${entry.project} #${entry.number}`,
      `- Entry date: ${entry.date}`,
      `- Project path: ${entry.projectPath || '(missing)'}`,
      `- Target log matches: ${entry.logMatches.length}`,
      `- Old hash: ${entry.oldHash}`,
      `- Candidate hash(es): ${entry.candidates.length ? entry.candidates.map(c => `${c.hash} (${c.subject})`).join('; ') : 'none'}`,
      `- Decision: ${entry.decision}`,
      `- Reason: ${entry.reason}`,
      `- Before: ${before}`,
      `- After: ${after}`,
      '',
    );
  }
  writeFileSync(REPAIR_REPORT, `${lines.join('\n')}\n`, 'utf8');
}

function countHeadings(text) {
  return (text.match(/^##\s+/gm) || []).length;
}

function headingList(text) {
  return (text.match(/^##\s+.*$/gm) || []).join('\n');
}

function diffChangedLines(before, after) {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  const max = Math.max(a.length, b.length);
  const changes = [];
  for (let i = 0; i < max; i++) {
    if (a[i] !== b[i]) changes.push({ line: i + 1, before: a[i], after: b[i] });
  }
  return changes;
}

function hasOtherDirtyLogChanges(projectPath, targetLogs) {
  const status = git(projectPath, ['status', '--porcelain', '--', 'COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md']);
  const dirty = status.split('\n').filter(Boolean).map(line => line.slice(3).replace(/\\/g, '/'));
  if (dirty.length === 0) return false;
  const targetNames = new Set(targetLogs.map(log => log.endsWith('COMPLETION_LOG.archive.md') ? 'COMPLETION_LOG.archive.md' : 'COMPLETION_LOG.md'));
  return dirty.some(path => targetNames.has(path));
}

function replaceCommitValue(text, entry, newHash) {
  return `${text.slice(0, entry.commitValueStart)}${newHash}${text.slice(entry.commitValueEnd)}`;
}

function applyProject(project, entries) {
  const projectPath = entries[0].projectPath;
  const targetLogs = [...new Set(entries.flatMap(entry => entry.logMatches.map(match => match.logPath)))];
  if (hasOtherDirtyLogChanges(projectPath, targetLogs)) {
    return entries.map(entry => ({ entry, status: 'SKIPPED-DIRTY', detail: 'target completion log already had uncommitted changes' }));
  }

  const byLog = new Map();
  const results = [];
  for (const entry of entries) {
    const candidate = entry.candidates[0];
    const matches = findLogEntry(projectPath, entry);
    if (matches.length !== 1) {
      results.push({ entry, status: 'SKIPPED-VALIDATION', detail: `expected one flagged entry, found ${matches.length}` });
      continue;
    }
    const match = matches[0];
    if (match.commit.toLowerCase() !== entry.oldHash.toLowerCase()) {
      results.push({ entry, status: 'SKIPPED-VALIDATION', detail: 'old hash mismatch' });
      continue;
    }
    if (!byLog.has(match.logPath)) {
      const before = readFileSync(match.logPath, 'utf8');
      byLog.set(match.logPath, { before, after: before, repairs: [] });
    }
    const state = byLog.get(match.logPath);
    const currentMatches = findLogEntry(projectPath, entry).filter(m => m.logPath === match.logPath);
    if (currentMatches.length !== 1) {
      results.push({ entry, status: 'SKIPPED-VALIDATION', detail: `expected one target in ${match.logPath}, found ${currentMatches.length}` });
      continue;
    }
    // Collect only — offsets come from the ORIGINAL file content, so mutating
    // state.after here would invalidate every later entry's offsets (a 7-char
    // hash becomes 40 chars, shifting the rest of the file). Replacements are
    // applied below in descending-offset order against the shared original.
    state.repairs.push({ entry, candidate, logPath: match.logPath, match: currentMatches[0] });
    results.push({ entry, status: 'PENDING', detail: match.logPath });
  }

  // Apply per log, highest offset first: descending order means each splice
  // never disturbs the offsets of the (earlier-in-file) repairs still to come.
  for (const [, state] of byLog) {
    const ordered = [...state.repairs].sort((a, b) => b.match.commitValueStart - a.match.commitValueStart);
    for (const repair of ordered) {
      state.after = replaceCommitValue(state.after, repair.match, repair.candidate.hash);
    }
  }

  for (const [logPath, state] of byLog) {
    protectedWrite({
      path: logPath,
      content: state.after,
      classification: 'completion_log',
      override: { reason: 'repair verified completion-log commit/index fields' },
    });
    const reread = readFileSync(logPath, 'utf8');
    const changes = diffChangedLines(state.before, reread);
    const expectedLines = state.repairs.length;
    const valid = countHeadings(state.before) === countHeadings(reread)
      && headingList(state.before) === headingList(reread)
      && changes.length === expectedLines
      && changes.every(change => /^\*\*Commit:\*\*/.test(change.before || '') || /^\|/.test(change.before || ''))
      && changes.every(change => /^\*\*Commit:\*\*/.test(change.after || '') || /^\|/.test(change.after || ''));
    if (!valid) {
      protectedWrite({
        path: logPath,
        content: state.before,
        classification: 'completion_log',
        override: { reason: 'restore completion log after failed repair validation' },
      });
      for (const repair of state.repairs) {
        const result = results.find(r => r.entry === repair.entry && r.status === 'PENDING');
        if (result) {
          result.status = 'FAILED-VALIDATION';
          result.detail = `restored ${logPath}; changed lines=${changes.length}, expected=${expectedLines}`;
        }
      }
    } else {
      for (const repair of state.repairs) {
        const result = results.find(r => r.entry === repair.entry && r.status === 'PENDING');
        if (result) {
          result.status = 'REPAIRED';
          result.detail = `${repair.entry.oldHash} -> ${repair.candidate.hash}`;
        }
      }
    }
  }

  const repaired = results.filter(r => r.status === 'REPAIRED');
  if (repaired.length > 0) {
    const relativeLogs = [...new Set(repaired.map(r =>
      r.entry.logMatches[0].logPath.endsWith('COMPLETION_LOG.archive.md') ? 'COMPLETION_LOG.archive.md' : 'COMPLETION_LOG.md'
    ))];
    git(projectPath, ['add', '--', ...relativeLogs]);
    git(projectPath, ['commit', '-m', APPLY_COMMIT_SUBJECT]);
    const hash = git(projectPath, ['rev-parse', 'HEAD']).trim();
    for (const result of repaired) result.commit = hash;
  }
  return results;
}

function applyPlan(plan) {
  if (!existsSync(REPAIR_REPORT)) {
    throw new Error(`Dry-run plan is required before --apply: ${REPAIR_REPORT}`);
  }
  const grouped = new Map();
  for (const entry of plan.filter(item => item.decision === 'REPAIR')) {
    if (!grouped.has(entry.project)) grouped.set(entry.project, []);
    grouped.get(entry.project).push(entry);
  }
  const results = [];
  for (const [project, entries] of grouped) {
    results.push(...applyProject(project, entries));
  }
  for (const entry of plan.filter(item => item.decision !== 'REPAIR')) {
    results.push({ entry, status: 'UNTOUCHED', detail: entry.reason });
  }
  return results;
}

function appendApplyResults(results) {
  const lines = [
    '',
    '## Apply Results',
    `**Applied at:** ${new Date().toISOString()}`,
    '',
  ];
  for (const result of results) {
    const candidate = result.entry.candidates.length === 1 ? result.entry.candidates[0] : null;
    lines.push(
      `### ${result.entry.project} #${result.entry.number}`,
      `- Status: ${result.status}`,
      `- Detail: ${result.detail}`,
      `- Repair commit: ${result.commit || 'none'}`,
      `- Before: **Commit:** ${result.entry.oldHash}`,
      `- After: ${candidate ? `**Commit:** ${candidate.hash}` : '(unchanged)'}`,
      '',
    );
  }
  writeFileSync(REPAIR_REPORT, `${readFileSync(REPAIR_REPORT, 'utf8').replace(/\s*$/, '\n')}${lines.join('\n')}\n`, 'utf8');
}

function appendPostScan(status) {
  const lines = [
    '',
    '## Post-Repair Scan',
    `**Scanned at:** ${status.scannedAt || new Date().toISOString()}`,
    `**Ghost count:** ${status.ghosts}`,
    `**False-fail count:** ${status.falseFails}`,
    `**Total disagreements:** ${status.totalDisagreements}`,
    '',
  ];
  writeFileSync(REPAIR_REPORT, `${readFileSync(REPAIR_REPORT, 'utf8').replace(/\s*$/, '\n')}${lines.join('\n')}\n`, 'utf8');
}

async function main() {
  const apply = process.argv.includes('--apply');
  const plan = buildPlan();
  if (!apply) {
    writePlanReport(plan);
    process.stdout.write(`Dry-run plan written: ${REPAIR_REPORT}\n`);
    return;
  }
  const results = applyPlan(plan);
  appendApplyResults(results);
  const { runScan } = await import('./verdict-integrity-scan.mjs');
  const status = await runScan({ silent: true });
  appendPostScan(status);
  process.stdout.write(`Apply results and post-scan count appended: ${REPAIR_REPORT}\n`);
}

main().catch(err => {
  process.stderr.write(`[repair-ghost-commits] ${err.message}\n`);
  process.exitCode = 1;
});
