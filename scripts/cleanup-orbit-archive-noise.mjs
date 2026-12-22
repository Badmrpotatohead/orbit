#!/usr/bin/env node
/**
 * Safe cleanup for Orbit's public completion archive.
 *
 * Removes only:
 * - exact duplicate PROMPT blocks, keeping the latest copy
 * - failed/partial same-queue attempts that are followed by a shipped same-queue entry
 *
 * Usage:
 *   node scripts/cleanup-orbit-archive-noise.mjs --dry-run
 *   node scripts/cleanup-orbit-archive-noise.mjs
 */

import { join } from 'node:path';
import { cleanupCompletionArchiveNoise } from '../src/completion-log.js';

const dryRun = process.argv.includes('--dry-run');
const logPath = join(process.cwd(), 'COMPLETION_LOG.md');

const result = cleanupCompletionArchiveNoise(logPath, {
  dryRun,
  reason: 'manual safe archive noise cleanup',
});

const removed = result.removedExactDuplicates + result.removedSupersededAttempts;
console.log(JSON.stringify({
  archivePath: result.archivePath,
  dryRun,
  changed: result.changed,
  totalEntries: result.totalEntries,
  keptEntries: result.keptEntries,
  removed,
  removedExactDuplicates: result.removedExactDuplicates,
  removedSupersededAttempts: result.removedSupersededAttempts,
  removedEntries: result.removedEntries,
}, null, 2));
