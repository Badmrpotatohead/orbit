// ── Memory entry helpers (#1360) ──────────────────────────────────────────────
// Extracted from src/server.js (Phase 1 modular split — see context/server-split-phase1-plan.md).

import { existsSync, mkdirSync, copyFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { memoryDir } from './paths.js';
import { loadConfig } from './config.js';
import { log } from './logger.js';

export function _parseMemoryEntries(content) {
  if (!content) return [];
  const entries = [];
  let pendingCreated = null;
  for (const line of content.split('\n')) {
    const t = line.trim();
    if (t.startsWith('created: ')) {
      pendingCreated = t.slice('created: '.length).trim();
    } else if (t.startsWith('- ') || t.startsWith('* ')) {
      entries.push({ content: t.slice(2).trim(), created: pendingCreated || null });
      pendingCreated = null;
    } else if (t) {
      pendingCreated = null;
    }
  }
  return entries;
}

export function _serializeMemoryEntries(entries) {
  if (!entries || !entries.length) return '';
  return entries.map(e => (e.created ? `created: ${e.created}\n- ${e.content}` : `- ${e.content}`)).join('\n') + '\n';
}

export function _backupMemoryFile(key) {
  const safe = key.replace(/[^a-zA-Z0-9_-]/g, '_');
  const filePath = join(memoryDir, `${safe}.md`);
  if (!existsSync(filePath)) return null;
  const backupDir = join(memoryDir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = join(backupDir, `${safe}.md.backup-${ts}.md`);
  copyFileSync(filePath, backupPath);
  return backupPath;
}

export function _sweepMemoryAutoPrune() {
  try {
    const diskConfig = loadConfig();
    const rawDays = diskConfig.memoryAutoPruneDays;
    if (!rawDays || rawDays === 'never') return;
    const daysNum = parseInt(rawDays, 10);
    if (isNaN(daysNum)) return;
    const cutoff = Date.now() - daysNum * 24 * 60 * 60 * 1000;
    if (!existsSync(memoryDir)) return;
    const files = readdirSync(memoryDir).filter(f => f.endsWith('.md') && !f.includes('/') && !f.includes('\\'));
    for (const fname of files) {
      const fpath = join(memoryDir, fname);
      const content = readFileSync(fpath, 'utf8');
      const entries = _parseMemoryEntries(content);
      const kept = entries.filter(e => {
        if (!e.created) return true;
        const ts = new Date(e.created).getTime();
        return isNaN(ts) || ts >= cutoff;
      });
      if (kept.length < entries.length) {
        const key = fname.replace(/\.md$/, '');
        log(`[memory-prune] ${key}: removed ${entries.length - kept.length} entries older than ${daysNum}d`);
        writeFileSync(fpath, _serializeMemoryEntries(kept), 'utf8');
      }
    }
  } catch (err) {
    log(`[memory-prune] sweep error: ${err.message}`);
  }
}
