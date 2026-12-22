import { appendMainEntry } from '../../src/completion-log.js';

const [legacyLogPath, label] = process.argv.slice(2);
const hash = String(label).padStart(40, 'a').slice(-40).replace(/[^a-f0-9]/gi, 'a');
const entry = `## PROMPT #${label} — Concurrent writer ${label}\n` +
  `**Status:** ✅ Shipped\n` +
  `**Date:** 2026-08-11\n` +
  `**Commit:** ${hash}\n` +
  `**Files changed:** src/example-${label}.js\n` +
  `**Notes:** concurrent writer ${label}\n\n`;

appendMainEntry(legacyLogPath, entry);
