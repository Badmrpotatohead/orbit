#!/usr/bin/env node
/**
 * verify-agent-files-sync.mjs
 *
 * Verifies that CLAUDE.md and AGENTS.md are byte-for-byte copies of ORBIT.md.
 * ORBIT.md is the canonical source; the other two are generated copies.
 *
 * Scope note (#6850): this script is for THIS repository's hand-maintained root
 * rule files, which the rule-file service classifies as `custom` and therefore
 * never rewrites. For registered projects, the authority is
 * `src/project-rule-file-service.js` — see `orbit rules` and
 * `context/project-rule-files.md`. Do not extend this script to other projects.
 *
 * Usage:
 *   node scripts/verify-agent-files-sync.mjs          # check only, exit 1 if out of sync
 *   node scripts/verify-agent-files-sync.mjs --fix    # copy ORBIT.md → CLAUDE.md, AGENTS.md
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const CANONICAL = resolve(ROOT, 'ORBIT.md');
const COPIES = [
  resolve(ROOT, 'CLAUDE.md'),
  resolve(ROOT, 'AGENTS.md'),
];

const FIX_MODE = process.argv.includes('--fix');

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

if (!existsSync(CANONICAL)) {
  console.error('[agent-sync] ERROR: ORBIT.md not found at ' + CANONICAL);
  process.exit(1);
}

const canonicalBuf = readFileSync(CANONICAL);
const canonicalHash = sha256(canonicalBuf);

let allInSync = true;

for (const copyPath of COPIES) {
  const name = basename(copyPath);

  if (!existsSync(copyPath)) {
    if (FIX_MODE) {
      writeFileSync(copyPath, canonicalBuf);
      console.log('[agent-sync] CREATED ' + name + ' (was missing)');
    } else {
      console.error('[agent-sync] OUT OF SYNC: ' + name + ' does not exist');
      allInSync = false;
    }
    continue;
  }

  const copyBuf = readFileSync(copyPath);
  const copyHash = sha256(copyBuf);

  if (copyHash === canonicalHash) {
    if (!FIX_MODE) {
      console.log('[agent-sync] OK: ' + name);
    }
  } else {
    if (FIX_MODE) {
      writeFileSync(copyPath, canonicalBuf);
      console.log('[agent-sync] FIXED ' + name);
    } else {
      console.error('[agent-sync] OUT OF SYNC: ' + name + ' differs from ORBIT.md');
      console.error('  ORBIT.md  : ' + canonicalHash.slice(0, 16) + '...');
      console.error('  ' + name + '  : ' + copyHash.slice(0, 16) + '...');
      allInSync = false;
    }
  }
}

if (FIX_MODE) {
  console.log('[agent-sync] Done. CLAUDE.md and AGENTS.md are now copies of ORBIT.md.');
} else if (allInSync) {
  console.log('[agent-sync] All agent files are in sync with ORBIT.md.');
} else {
  console.error('');
  console.error('[agent-sync] SYNC FAILURE: Edit ORBIT.md, then run:');
  console.error('  node scripts/verify-agent-files-sync.mjs --fix');
  process.exit(1);
}
