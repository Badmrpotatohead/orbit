import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { orbitManagedGitignoreRules } from './git-exclude.js';

export const ORBIT_TMP_RULE = '.orbit/tmp/';
export const ORBIT_SCRATCH_CONTRACT =
  'Put probe and diagnostic files in `.orbit/tmp/`; this keeps generated scratch out of the project root. This is per-run disposable scratch, not material work or salvage content. Pool reuse may delete it only after existing slot reuse/ownership checks pass and the previous owner row is terminal or its exact attempt has a durable outcome with confirmed operation and child exit. Live, unknown, and newer owners keep their files. Keep durable output in `.orbit/artifacts/`, which is never scratch cleanup scope.';

export const ORBIT_TMP_GITIGNORE_BLOCK = [
  '# BEGIN ORBIT MANAGED SCRATCH RULES',
  '# Orbit-generated project metadata and OS metadata stay out of source control.',
  ...orbitManagedGitignoreRules(),
  '# END ORBIT MANAGED SCRATCH RULES',
].join('\n');

export function orbitTmpGitignoreContent() {
  return `${ORBIT_TMP_GITIGNORE_BLOCK}\n`;
}

export const ORBIT_ROOT_IGNORE_CANDIDATES = Object.freeze([
  { pattern: '/read-*.cjs', reason: 'Root probe scripts are always-generated diagnostics, never source.' },
  { pattern: '/read-*.mjs', reason: 'Root probe modules are always-generated diagnostics, never source.' },
  { pattern: '/memtrace-cortex-debug-*.json', reason: 'Root Memtrace Cortex dumps are always-generated diagnostics, never source.' },
]);

function normalizedRule(line) {
  return String(line || '').trim().replace(/\r$/, '');
}

function matchesOrbitTmp(rule) {
  const value = normalizedRule(rule).replace(/^\/+/, '');
  return value === ORBIT_TMP_RULE || value === ORBIT_TMP_RULE.slice(0, -1)
    || value === '.orbit/' || value === '.orbit';
}

function broadlyIgnoresOrbitDir(rule) {
  const value = normalizedRule(rule).replace(/^\/+/, '');
  return value === '.orbit/' || value === '.orbit';
}

function unignoresOrbitTmp(rule) {
  const value = normalizedRule(rule);
  if (!value.startsWith('!')) return false;
  const target = value.slice(1).replace(/^\/+/, '');
  return target === '.orbit' || target === '.orbit/' || target.startsWith('.orbit/tmp');
}

export function mergeOrbitTmpGitignore(projectPath, { dryRun = false } = {}) {
  const resolvedPath = resolve(projectPath);
  const gitignorePath = join(resolvedPath, '.gitignore');
  if (!existsSync(resolvedPath) || !statSync(resolvedPath).isDirectory()) {
    return { status: 'path_missing', path: gitignorePath, appendedBlock: null };
  }

  let existing = '';
  if (existsSync(gitignorePath)) existing = readFileSync(gitignorePath, 'utf8');
  const lines = existing.split(/\r?\n/);
  const hasBegin = lines.some((line) => normalizedRule(line) === '# BEGIN ORBIT MANAGED SCRATCH RULES');
  const hasEnd = lines.some((line) => normalizedRule(line) === '# END ORBIT MANAGED SCRATCH RULES');

  const requiredRules = orbitManagedGitignoreRules();
  const hasRequiredRules = requiredRules.every((rule) => lines.some((line) => normalizedRule(line) === rule));
  if (hasBegin !== hasEnd || (hasBegin && !lines.some((line) => matchesOrbitTmp(line)))) {
    return { status: 'conflict', path: gitignorePath, appendedBlock: null, reason: 'an incomplete or conflicting Orbit scratch block exists' };
  }
  if (lines.some((line) => unignoresOrbitTmp(line))) {
    return { status: 'conflict', path: gitignorePath, appendedBlock: null, reason: 'a user rule unignores .orbit/tmp/' };
  }
  if ((hasBegin && hasRequiredRules)
    || (lines.some((line) => broadlyIgnoresOrbitDir(line)) && lines.some((line) => normalizedRule(line) === '.DS_Store'))) {
    return { status: 'already_covered', path: gitignorePath, appendedBlock: null };
  }

  if (hasBegin) {
    const missingRules = requiredRules.filter((rule) => !lines.some((line) => normalizedRule(line) === rule));
    const appendedBlock = `${existing.length > 0 && !/\r?\n$/u.test(existing) ? '\n' : ''}${missingRules.join('\n')}\n`;
    if (!dryRun) appendFileSync(gitignorePath, appendedBlock, { encoding: 'utf8', mode: 0o644 });
    return {
      status: dryRun ? 'would_modify' : 'modified',
      path: gitignorePath,
      appendedBlock,
    };
  }

  const appendedBlock = `${existing.length > 0 && !/\r?\n$/u.test(existing) ? '\n' : ''}${ORBIT_TMP_GITIGNORE_BLOCK}\n`;
  if (!dryRun) appendFileSync(gitignorePath, appendedBlock, { encoding: 'utf8', mode: 0o644 });
  return {
    status: dryRun ? 'would_modify' : 'modified',
    path: gitignorePath,
    appendedBlock,
  };
}

export function migrateOrbitTmpGitignores(projects, { dryRun = false } = {}) {
  const results = Object.entries(projects || {}).map(([slug, project]) => ({
    slug,
    ...(project?.path
      ? mergeOrbitTmpGitignore(project.path, { dryRun })
      : { status: 'path_missing', path: null, appendedBlock: null }),
  }));
  return {
    dryRun,
    results,
    modifiedFiles: results.filter((result) => result.status === 'modified').map((result) => result.path),
    wouldModifyFiles: results.filter((result) => result.status === 'would_modify').map((result) => result.path),
  };
}
