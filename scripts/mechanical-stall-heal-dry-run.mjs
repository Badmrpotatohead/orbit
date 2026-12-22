#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { getDatabase } from '../src/db-driver.js';
import { runMechanicalStallHealSweep } from '../src/mechanical-stall-healer.js';

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

const dbPath = option('--db');
const configPath = option('--config');
if (!dbPath || !configPath) {
  console.error('Usage: node scripts/mechanical-stall-heal-dry-run.mjs --db <queue.db> --config <config.json>');
  process.exitCode = 2;
} else {
  const config = JSON.parse(readFileSync(resolve(configPath), 'utf8'));
  const projects = config.projects || {};
  const projectRootsBySlug = Object.fromEntries(Object.entries(projects)
    .filter(([, project]) => project?.path)
    .map(([slug, project]) => [slug, resolve(project.path)]));
  const canonicalRefsBySlug = Object.fromEntries(Object.entries(projects).map(([slug, project]) => {
    const branch = String(project?.canonicalBranch || project?.canonical_branch || project?.defaultBranch || project?.default_branch || '').trim();
    return [slug, branch ? (branch.startsWith('refs/') ? branch : `refs/heads/${branch}`) : 'HEAD'];
  }));
  const db = getDatabase(resolve(dbPath), { readonly: true, fileMustExist: true });
  const resolveDependencies = (entry, { approved }) => {
    const deps = String(entry.depends_on || '').split(',').map(value => value.trim()).filter(Boolean);
    const evaluations = deps.map(dependency => {
      const match = /^(?:(.+?)#)?#?([0-9]+[a-z]?)$/i.exec(dependency);
      if (!match) return { dependency, satisfied: false, resolvedState: 'MISSING' };
      const project = String(match[1] || entry.project).trim().toLowerCase();
      const number = match[2];
      const row = db.prepare(`SELECT status, verdict FROM prompts
        WHERE LOWER(project) = ? AND LOWER(CAST(prompt_number AS TEXT)) = LOWER(?)
        ORDER BY id DESC LIMIT 1`).get(project, number);
      const state = String(row?.verdict || row?.status || 'MISSING').toUpperCase();
      return {
        dependency: number,
        satisfied: ['SHIPPED', 'COMPLETED', 'COMPLETE', 'SUPERSEDED'].includes(state),
        resolvedState: state,
      };
    });
    const satisfied = evaluations.length > 0 && evaluations.every(evaluation => evaluation.satisfied);
    return {
      deps,
      evaluations,
      ready: Boolean(approved && satisfied),
      nextStatus: approved ? 'pending' : 'pending_approval',
    };
  };
  try {
    const report = await runMechanicalStallHealSweep({
      db,
      projectRootsBySlug,
      canonicalRefsBySlug,
      dryRun: true,
      resolveDependencies,
      log: message => console.error(message),
    });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    db.close();
  }
}
