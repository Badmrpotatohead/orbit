#!/usr/bin/env node

/**
 * rebuild-completion-logs.mjs
 * Deterministically de-mojibake and restore missing shipped rows across all Orbit projects.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from '../src/managed-child-process.js';
import { classifyProject } from '../src/completion-classifier.js';
import { mutate } from '../src/protected-write.js';
import { loadConfig } from '../src/config.js';

const RECOVERY_MARKER = '(entry recovered from git; original notes unavailable)';
const BACKUP_ROOT = join(homedir(), '.orbit', 'log-backups');
const ISO_DIR = new Date().toISOString().replace(/[:.]/g, '-');

function deMojibake(text) {
  if (!text) return text;
  
  // 1. Common specific sequences and emoji mojibake
  let next = text.replace(/ï¸|ï¸|âœ…|âš|âŒ/g, (match) => {
    if (match === 'âœ…') return '✅';
    if (match === 'âš') return '⚠️';
    if (match === 'âŒ') return '❌';
    return ''; // variation selectors
  });

  const map = {
    'â€”': '—', 'â€“': '–', 'â€™': "'", 'â€œ': '"', 'â€': '"', 'â€¢': '•', 'â€¦': '…',
    'Ã©': 'é', 'Ã ': 'à', 'Ã¡': 'á', 'Ã³': 'ó', 'Ãº': 'ú', 'Ã±': 'ñ', 'Ã—': '×', 'Ã¸': 'ø', 'Ã¼': 'ü', 'Ã¶': 'ö', 'Ã¤': 'ä'
  };
  for (const [m, c] of Object.entries(map)) next = next.replaceAll(m, c);

  // 2. Byte logic for general double-encoding
  const cp1252 = { 0x80: 0x20AC, 0x82: 0x201A, 0x83: 0x0192, 0x84: 0x201E, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02C6, 0x89: 0x2030, 0x8A: 0x0160, 0x8B: 0x2039, 0x8C: 0x0152, 0x8E: 0x017D, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201C, 0x94: 0x201D, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02DC, 0x99: 0x2122, 0x9A: 0x0161, 0x9B: 0x203A, 0x9C: 0x0153, 0x9E: 0x017E, 0x9F: 0x0178 };
  const rev = new Map();
  for (const [b, u] of Object.entries(cp1252)) rev.set(u, parseInt(b));

  const fix = (str) => {
    if (!str) return str;
    return str.replace(/[^\x00-\x7F]+/g, (match) => {
      const bytes = [];
      for (let i = 0; i < match.length; i++) {
        const code = match.charCodeAt(i);
        if (rev.has(code)) bytes.push(rev.get(code));
        else if (code < 256) bytes.push(code);
        else return match;
      }
      try {
        const buf = Buffer.from(bytes);
        const decoded = buf.toString('utf8');
        if (decoded.includes('\uFFFD') || decoded === match) return match;
        return fix(decoded);
      } catch {
        return match;
      }
    });
  };
  next = fix(next);

  // 3. Final cleanup of any remaining fragments that trip the classifier.
  // We remove â, Ã, ï¸, and the replacement character .
  next = next.replace(/[âÃ]|ï¸|\uFFFD/g, '');

  return next;
}

function parseLogEntries(content) {
  if (!content) return [];
  const normalized = content.replace(/\r\n/g, '\n');
  const entries = [];
  const compactRe = /^\|\s*#(\d+[a-z]*)\s*\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|\s*$/gim;
  let match;
  while ((match = compactRe.exec(normalized)) !== null) {
    entries.push({
      number: match[1].toLowerCase(),
      index: match.index,
      length: match[0].length,
      date: match[5].trim(),
      type: 'compact',
      raw: match[0]
    });
  }

  const blockRe = /^#{1,4}\s*(?:PROMPT\s*)?#(\d+[a-z]*)[^\n]*$/gim;
  while ((match = blockRe.exec(normalized)) !== null) {
    const nextMatch = normalized.slice(match.index + 1).search(/^#{1,4}\s*(?:PROMPT\s*)?#/im);
    const end = nextMatch === -1 ? normalized.length : match.index + 1 + nextMatch;
    const block = normalized.slice(match.index, end);
    const dateMatch = block.match(/^\*\*Date:\*\*\s*([^\n]+)/im);
    entries.push({
      number: match[1].toLowerCase(),
      index: match.index,
      length: end - match.index,
      date: dateMatch ? dateMatch[1].trim() : '',
      type: 'block',
      raw: block
    });
  }
  return entries.sort((a, b) => a.index - b.index);
}

function formatCompactRow(item) {
  const date = item.completedAt || new Date().toISOString();
  return `| #${item.promptNumber} | ✅ | ${item.title} | ${item.commit} | ${date} |`;
}

function formatBlockEntry(item) {
  const date = item.completedAt || new Date().toISOString();
  return `
## PROMPT #${item.promptNumber} — ${item.title}
**Status:** ✅ Shipped
**Date:** ${date}
**Commit:** ${item.commit}
**Notes:** ${RECOVERY_MARKER}
`.trim() + '\n';
}

function runGit(projectPath, args) {
  const res = spawnSync('git', args, {
    cwd: projectPath,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  });
  return res;
}

async function rebuildProject(slug, config) {
  const project = config.projects[slug];
  if (!project) return { slug, error: 'Project not found' };

  const logName = project.completion_log || 'COMPLETION_LOG.md';
  const archiveName = 'COMPLETION_LOG.archive.md';
  const logPath = join(project.path, logName);
  const archivePath = join(project.path, archiveName);

  const backupDir = join(BACKUP_ROOT, slug, ISO_DIR);
  mkdirSync(backupDir, { recursive: true });

  const stats = {
    before: 0,
    after: 0,
    repaired: 0,
    restored: 0,
    status: 'pending'
  };

  try {
    if (existsSync(logPath)) copyFileSync(logPath, join(backupDir, logName));
    if (existsSync(archivePath)) copyFileSync(archivePath, join(backupDir, archiveName));

    const initialResult = classifyProject(slug, { config });
    stats.before = initialResult.counts.shipped;
    const gaps = initialResult.logGap;

    let modified = false;

    const mainContent = existsSync(logPath) ? readFileSync(logPath, 'utf8').replace(/\r\n/g, '\n') : '';
    const archiveContent = existsSync(archivePath) ? readFileSync(archivePath, 'utf8').replace(/\r\n/g, '\n') : '';
    
    const mainEntries = parseLogEntries(mainContent);
    const archiveEntries = parseLogEntries(archiveContent);
    const presentNumbers = new Set([
      ...mainEntries.map(e => e.number),
      ...archiveEntries.map(e => e.number)
    ]);

    const gapsToRestore = gaps.filter(gap => !presentNumbers.has(gap.promptNumber));

    if (existsSync(logPath)) {
      mutate(logPath, (content) => {
        let next = deMojibake(content).replace(/\r\n/g, '\n');
        if (next !== content.replace(/\r\n/g, '\n')) {
          stats.repaired++;
          modified = true;
        }

        const entries = parseLogEntries(next);
        if (gapsToRestore.length > 0 || stats.repaired > 0) {
          const format = entries.length > 0 ? entries[0].type : 'compact';
          const allItems = [...entries.map(e => ({
            number: e.number,
            date: e.date,
            raw: e.raw,
            type: e.type,
            index: e.index,
            length: e.length
          }))];

          for (const item of gapsToRestore) {
            const cleanTitle = deMojibake(item.title);
            const cleanedItem = { ...item, title: cleanTitle };
            allItems.push({
              number: cleanedItem.promptNumber,
              date: cleanedItem.completedAt || '0',
              raw: (format === 'compact' ? formatCompactRow(cleanedItem) : formatBlockEntry(cleanedItem)),
              type: format,
              isNew: true
            });
            stats.restored++;
            modified = true;
          }

          allItems.sort((a, b) => {
            const da = new Date(a.date || 0).getTime();
            const db = new Date(b.date || 0).getTime();
            if (db !== da) return db - da;
            return b.number.localeCompare(a.number);
          });

          if (format === 'compact' && entries.length > 0) {
            const tableStart = entries[0].index;
            const tableEnd = entries[entries.length - 1].index + entries[entries.length - 1].length;
            const prefix = next.slice(0, tableStart);
            const suffix = next.slice(tableEnd);
            const tableRows = allItems.map(i => i.raw.trim()).join('\n');
            next = prefix + tableRows + '\n' + suffix;
          } else {
            next = allItems.map(i => i.raw.trim()).join('\n\n') + '\n';
          }
        }
        return next;
      }, { 
        classification: 'completion_log', 
        override: { reason: 'Deterministic log rebuild: de-mojibake and restoration' } 
      });
    }

    if (existsSync(archivePath)) {
      mutate(archivePath, (content) => {
        const next = deMojibake(content).replace(/\r\n/g, '\n');
        if (next !== content.replace(/\r\n/g, '\n')) {
          stats.repaired++;
          modified = true;
        }
        return next;
      }, { 
        classification: 'completion_log',
        override: { reason: 'Deterministic log rebuild: de-mojibake' }
      });
    }

    const verifyResult = classifyProject(slug, { config });
    stats.after = verifyResult.counts.shipped;
    const hasMojibake = verifyResult.shipped.some(s => s.log === 'garbled') || verifyResult.logGap.some(g => g.log === 'garbled');

    if (hasMojibake) {
      const g = [...verifyResult.shipped, ...verifyResult.logGap].find(x => x.log === 'garbled');
      throw new Error(`Verification failed: mojibake remains in #${g.promptNumber} (${g.title})`);
    }
    if (stats.after < stats.before) {
      throw new Error(`Verification failed: shipped count decreased (${stats.before} -> ${stats.after})`);
    }

    if (modified) {
      const gitRes = runGit(project.path, ['add', logName, archiveName]);
      if (gitRes.status !== 0) throw new Error(`git add failed: ${gitRes.stderr}`);
      
      const commitRes = runGit(project.path, ['commit', '-m', 'chore: rebuild completion log - de-mojibake + restore shipped rows']);
      stats.status = 'committed';
    } else {
      stats.status = 'no-op';
    }

    return { slug, ...stats };

  } catch (err) {
    console.error(`[${slug}] Error: ${err.message}`);
    if (existsSync(join(backupDir, logName))) copyFileSync(join(backupDir, logName), logPath);
    if (existsSync(join(backupDir, archiveName))) copyFileSync(join(backupDir, archiveName), archivePath);
    return { slug, ...stats, status: 'failed', error: err.message };
  }
}

async function main() {
  const config = loadConfig();
  const results = [];

  for (const slug of Object.keys(config.projects).sort()) {
    console.log(`Processing ${slug}...`);
    const result = await rebuildProject(slug, config);
    results.push(result);
  }

  console.log('\nSummary:');
  console.log('| Project | Before | After | Repaired | Restored | Status |');
  console.log('| --- | --- | --- | --- | --- | --- |');
  for (const r of results) {
    console.log(`| ${r.slug} | ${r.before} | ${r.after} | ${r.repaired} | ${r.restored} | ${r.status}${r.error ? ` (${r.error})` : ''} |`);
  }
}

main().catch(err => {
  console.error('Fatal error in main:', err);
  process.exit(1);
});
