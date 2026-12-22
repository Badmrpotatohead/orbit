// Orbit project scaffolding shared by local tools and MCP handlers.

import { constants } from 'node:fs';
import { ORBIT_INITIAL_COMMIT_MESSAGE } from './project-git-initializer.js';
import { accessSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getProject, loadConfig, patchProject, resolveCanonicalProjectsRoot } from './config.js';
import { bootstrapProjectQa } from './qa.js';
import { resolveReferenceDeltaPath } from './reference-delta.js';
import {
  getRequiredReferenceScaffoldFiles,
  renderReferenceDeltaTemplate,
} from './reference-staleness.js';
import { log } from './logger.js';
import { assertSafeProjectIdentity } from './project-identity-check.js';
import { PROJECT_REGISTRATION_SOURCES, registerProject } from './project-registration.js';
import { mergeOrbitTmpGitignore, orbitTmpGitignoreContent } from './scratch-conventions.js';
import { runGitInWorker } from './git-executor.js';

export const PROJECT_GIT_SETTLEMENT_WAIT_MS = 5_000;
export const PROJECT_GIT_SETTLEMENT_PENDING_MESSAGE = 'Git setup is still running. Do not run git init; Orbit will finish setup in the background.';

export async function waitForProjectGitSettlement(settlement, timeoutMs = PROJECT_GIT_SETTLEMENT_WAIT_MS) {
  let timer;
  const timedOut = new Promise((resolveResult) => {
    timer = setTimeout(() => resolveResult({
      settled: false,
      git: { state: 'pending', message: PROJECT_GIT_SETTLEMENT_PENDING_MESSAGE },
    }), timeoutMs);
  });
  try {
    return await Promise.race([
      Promise.resolve(settlement).then((value) => ({ settled: true, value })),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Resolve the bundled `defaults/` dir in BOTH dev and packaged builds. In dev it
// sits next to src/ (../defaults). In a packaged Electron build src/ lives inside
// app.asar, so `../defaults` points at app.asar/defaults — which does NOT exist,
// because `defaults` ships as an extraResource to resources/defaults (outside the
// asar). The naive path made renderProjectTemplate() return null for ORBIT.md in
// every packaged build, so ORBIT.md was silently dropped from the scaffold — which
// fails the guided-onboarding qubic_project_scaffold_valid check and force-regresses
// onboarding to qubic_create on every turn (an unbreakable loop for real testers).
// Mirror the process.resourcesPath pattern used by _resolveQubicSkeletonPath,
// handoff.js, and server-manager.js.
const DEFAULTS_DIR = (() => {
  const devDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'defaults');
  if (existsSync(devDir)) return devDir;
  if (process.resourcesPath) {
    const packaged = join(process.resourcesPath, 'defaults');
    if (existsSync(packaged)) return packaged;
  }
  return devDir;
})();

function completionLogContent() {
  return [
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '<!-- Format: | #N | status | description | commit | date | -->',
    ''
  ].join('\n');
}

function workflowTemplate(projectName) {
  return `# ${projectName} - Workflow

Use this file for project-specific workflow notes and operating conventions.
`;
}

function critiquesReadmeContent(projectName) {
  return `# ${projectName} — Blind Critiques

Archived text-only blind critiques for ${projectName}, saved as \`YYYY-MM-DD_<model-slug>_<short-hash>.md\`.

> Blind reviewers: do **not** read files in this folder before conducting a review.
`;
}

function renderSweepSurfacesContent(projectSlug) {
  const refBase = `vault:sweep/${projectSlug}`;
  return [
    'module.exports = {',
    '  TARGET: {',
    `    id: ${JSON.stringify(projectSlug)},`,
    '    sweepEnabled: true,',
    '',
    '    // Sweep auth fixture policy:',
    '    // - realLogin is required for main/prod/production runs.',
    '    // - previewBypass is allowed only in preview/dev/development/test/local.',
    '    // - publicOnly is valid only when every surface is explicitly public.',
    '    // - needsAuthDecision is the scaffold state until this target chooses a strategy.',
    '    // - never enable ALLOW_TEST_AUTH, x-test-uid, session injection, or impersonation bypasses on main/prod/production.',
    '    // - store credentials/UIDs in vault/env refs, never raw secrets.',
    '    auth: {',
    '      strategy: "needsAuthDecision",',
    '      environment: "local"',
    '',
    '      // Main/prod-safe example:',
    '      // strategy: "realLogin",',
    '      // environment: "main",',
    '      // loginUrl: "/login",',
    `      // credentialsRef: ${JSON.stringify(`${refBase}/free-student`)},`,
    '      // fixtures: [',
    '      //   {',
    '      //     id: "free-student",',
    '      //     role: "student",',
    '      //     privilege: "non-admin",',
    '      //     seeded: true,',
    `      //     credentialsRef: ${JSON.stringify(`${refBase}/free-student`)}`,
    '      //   }',
    '      // ]',
    '',
    '      // Preview/dev/test/local-only example:',
    '      // strategy: "previewBypass",',
    '      // environment: "preview",',
    '      // forbiddenOn: ["main", "prod", "production"],',
    '      // header: "x-test-uid",',
    '      // fixtures: [',
    '      //   {',
    '      //     id: "paid-student",',
    '      //     role: "student",',
    `      //     uidRef: ${JSON.stringify(`${refBase}/paid-student-uid`)}`,
    '      //   }',
    '      // ]',
    '',
    '      // Public-only example:',
    '      // strategy: "publicOnly",',
    '      // environment: "production"',
    '    }',
    '  },',
    '',
    '  SURFACES: [',
    '    // Example protected surface:',
    '    // {',
    '    //   id: "dashboard",',
    '    //   path: "/dashboard",',
    '    //   authFixture: "free-student"',
    '    // }',
    '',
    '    // Example public surface:',
    '    // {',
    '    //   id: "marketing-home",',
    '    //   path: "/",',
    '    //   public: true',
    '    // }',
    '  ]',
    '};',
    '',
  ].join('\n');
}

function assertWritableDirectory(projectPath) {
  let stats;
  try {
    stats = statSync(projectPath);
  } catch (err) {
    throw new Error(`validate directory: path is inaccessible or does not exist (${err.message})`);
  }

  if (!stats.isDirectory()) {
    throw new Error('validate directory: path is not a directory');
  }

  try {
    accessSync(projectPath, constants.R_OK | constants.W_OK);
  } catch (err) {
    throw new Error(`validate directory: path is not readable and writable (${err.message})`);
  }
}

/**
 * Sanitize a template variable for safe injection into Markdown and shell contexts.
 * Strips characters that could break Markdown formatting or shell execution.
 */
export function sanitizeTemplateVar(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')   // no embedded newlines (markdown header injection)
    .replace(/`/g, "'")        // no backticks (code-block injection)
    .replace(/\[/g, '(')       // no markdown link start
    .replace(/\]/g, ')')       // no markdown link end
    .replace(/[|]/g, '-')      // no table cells
    .trim();
}

function resolveHandoffDefaultTemplatePath() {
  const candidates = [
    join(DEFAULTS_DIR, 'project', 'handoff-default.md.template'),
    join(DEFAULTS_DIR, 'handoff-default.md.template'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) || candidates[0];
}

export function renderHandoffDefaultTemplate(projectName, projectSlug, projectPath) {
  const templatePath = resolveHandoffDefaultTemplatePath();
  if (!existsSync(templatePath)) return null;
  const replacements = {
    PROJECT_NAME: sanitizeTemplateVar(projectName),
    PROJECT_SLUG: sanitizeTemplateVar(projectSlug),
    PROJECT_PATH: sanitizeTemplateVar(projectPath),
    projectName: sanitizeTemplateVar(projectName),
    projectSlug: sanitizeTemplateVar(projectSlug),
    projectPath: sanitizeTemplateVar(projectPath),
  };
  let raw = readFileSync(templatePath, 'utf8');
  for (const [key, value] of Object.entries(replacements)) {
    raw = raw
      .replace(new RegExp(`\\{${key}\\}`, 'g'), value)
      .replace(new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'g'), value);
  }
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\s*$/u, '\n');
}

function renderProjectTemplate(templateFile, projectName, projectSlug, projectPath) {
  const templatePath = join(DEFAULTS_DIR, 'project', templateFile);
  if (!existsSync(templatePath)) return null;
  const replacements = {
    PROJECT_NAME: sanitizeTemplateVar(projectName),
    PROJECT_SLUG: sanitizeTemplateVar(projectSlug),
    PROJECT_PATH: sanitizeTemplateVar(projectPath),
    projectName: sanitizeTemplateVar(projectName),
    projectSlug: sanitizeTemplateVar(projectSlug),
    projectPath: sanitizeTemplateVar(projectPath),
  };
  let raw = readFileSync(templatePath, 'utf8');
  for (const [key, value] of Object.entries(replacements)) {
    raw = raw
      .replace(new RegExp(`\\{${key}\\}`, 'g'), value)
      .replace(new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'g'), value);
  }
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\s*$/u, '\n');
}

export function scaffoldHandoffDefault(projectPath, projectName, projectSlug) {
  const filesWritten = [];
  writeHandoffDefaultIfNeeded(projectPath, projectName, projectSlug, filesWritten);
  return filesWritten;
}

export function isGeneratedStubHandoffDefault(content) {
  // Scaffold-repair helper only. Never use file contents, markers, or this
  // function to decide whether a project owns or inherits handoff rules.
  const text = String(content || '');
  const hasGeneratedProjectSpecificMarker =
    text.includes('Auto-generated by Orbit scaffold. Replace this section with project-specific')
    || text.includes('Auto-generated by Orbit scaffold. This file is embedded at the top of every');
  return hasGeneratedProjectSpecificMarker
    && text.includes('_Update the section above with real project context. Keep it concise._')
    && text.includes('## Session Start Protocol');
}

export function repairStubHandoffDefault(projectPath, projectName, projectSlug, handoffDefaultMode = 'inherit') {
  const ctxDir = join(projectPath, 'context');
  const destPath = join(ctxDir, 'handoff-default.md');
  if (handoffDefaultMode !== 'override') {
    return { repaired: false, reason: 'project inherits the shared handoff default', path: destPath };
  }
  if (!existsSync(destPath)) {
    const filesWritten = [];
    writeHandoffDefaultIfNeeded(projectPath, projectName, projectSlug, filesWritten);
    return {
      repaired: filesWritten.includes('context/handoff-default.md'),
      reason: filesWritten.includes('context/handoff-default.md') ? 'missing' : 'template unavailable',
      path: destPath,
    };
  }

  let existing;
  try {
    existing = readFileSync(destPath, 'utf8');
  } catch (err) {
    throw new Error(`read context/handoff-default.md: ${err.message}`);
  }
  if (!isGeneratedStubHandoffDefault(existing)) {
    return { repaired: false, reason: 'customized or non-stub handoff default', path: destPath };
  }

  const content = renderHandoffDefaultTemplate(projectName, projectSlug, projectPath);
  if (!content) return { repaired: false, reason: 'template unavailable', path: destPath };
  try {
    writeFileSync(destPath, content, 'utf8');
    return { repaired: true, reason: 'generated stub replaced', path: destPath };
  } catch (err) {
    throw new Error(`write context/handoff-default.md: ${err.message}`);
  }
}

function writeHandoffDefaultIfNeeded(projectPath, projectName, projectSlug, filesWritten) {
  const ctxDir = join(projectPath, 'context');
  if (!existsSync(ctxDir)) mkdirSync(ctxDir, { recursive: true });
  const destPath = join(ctxDir, 'handoff-default.md');
  if (existsSync(destPath)) return;
  const content = renderHandoffDefaultTemplate(projectName, projectSlug, projectPath);
  if (!content) return; // template missing — skip silently
  try {
    writeFileSync(destPath, content, 'utf8');
    filesWritten.push('context/handoff-default.md');
  } catch (err) {
    throw new Error(`write context/handoff-default.md: ${err.message}`);
  }
}

function scaffoldSettingsContent() {
  return JSON.stringify({
    permissions: {
      allow: [
        "Bash(*)",
        "PowerShell(*)",
        "Edit(*)",
        "Write(*)",
        "Read(*)",
        "WebFetch(*)",
        "WebSearch(*)",
        "TodoRead(*)",
        "TodoWrite(*)"
      ],
      deny: []
    }
  }, null, 2) + '\n';
}

// Canonical project-scaffold manifest. Preview, diagnostics, Electron, HTTP,
// and CLI creation all derive allowed paths and default selection from here.
export function getScaffoldFileEntries(projectSlug = 'project') {
  return [
    { path: '.sweep/surfaces.js', label: 'Sweep surfaces', category: 'runtime', required: true, defaultIncluded: true, reason: 'Standard Sweep authentication-surface contract.' },
    { path: 'COMPLETION_LOG.md', label: 'Completion log', category: 'runtime', required: true, defaultIncluded: true, reason: 'Compact shipping-history index used by Orbit.' },
    { path: 'ORBIT.md', label: 'Orbit agent rules', category: 'runtime', required: true, defaultIncluded: true, reason: 'Project-level Orbit and agent operating contract.' },
    { path: '.gitignore', label: 'Git ignore defaults', category: 'runtime', required: false, defaultIncluded: true, reason: 'Keeps Orbit scratch files in .orbit/tmp/ out of source control.' },
    { path: '.mcp.json', label: 'MCP server config', category: 'runtime', required: true, defaultIncluded: true, reason: 'MCP configuration contract used by agents and Orbit.' },
    { path: '.claude/settings.json', label: 'Claude permissions', category: 'runtime', required: true, defaultIncluded: true, reason: 'Standard Claude permissions scaffold.' },
    {
      path: 'context/workflow.md',
      label: 'Workflow notes',
      category: 'context',
      required: false,
      defaultIncluded: true,
      reason: 'Optional project-specific operating notes.',
      consequence: 'You can add this later, but the project will not start with project-specific workflow notes.',
    },
    {
      path: 'critiques/README.md',
      label: 'Blind critique archive folder',
      category: 'context',
      required: false,
      defaultIncluded: true,
      reason: 'Stores dated, text-only blind critique archives so product quality can be tracked across releases.',
      consequence: 'The project will not start with a tracked critiques/ folder for blind review history.',
    },
    {
      path: 'tests/e2e/README.md',
      label: 'User-flow testing guide',
      category: 'testing',
      required: false,
      defaultIncluded: false,
      reason: 'Explains how to adopt the vendored twins kit and write user-visible flow tests.',
      consequence: 'The project will not include setup guidance for database-backed user-flow tests.',
    },
    {
      path: 'tests/e2e/example.e2e.mjs',
      label: 'Starter user flow',
      category: 'testing',
      required: false,
      defaultIncluded: false,
      reason: 'Provides a starter Node test that imports the vendored twins kit.',
      consequence: 'The project will not include an example flow to adapt to its API and fixtures.',
    },
    {
      path: 'tests/e2e/schema/README.md',
      label: 'Flow-test schema guide',
      category: 'testing',
      required: false,
      defaultIncluded: false,
      reason: 'Documents the disposable Postgres schema snapshot used by flow tests.',
      consequence: 'The project will need to establish its schema snapshot conventions independently.',
    },
    {
      path: '.github/workflows/flow-tests.yml',
      label: 'Pull-request flow tests',
      category: 'testing',
      required: false,
      defaultIncluded: false,
      reason: 'Runs the user-flow suite once for pull requests, with a disposable pgvector Postgres service.',
      consequence: 'Pull requests will not automatically run the user-flow suite.',
    },
    ...getRequiredReferenceScaffoldFiles(projectSlug).map((path) => ({
      path,
      label: 'Reference registry delta',
      category: 'context',
      required: true,
      defaultIncluded: true,
      reason: 'Required staging area for new registry entries; the versioned registry is created only during reconciliation.',
      consequence: 'Orbit cannot record new user-facing capabilities for this project until the delta exists.',
    })),
  ];
}

export const SCAFFOLD_FILES = getScaffoldFileEntries().map((entry) => entry.path);

export const SCAFFOLD_INFORMATIONAL_ENTRIES = Object.freeze([{
  id: 'handoff-default',
  label: 'Handoff rules',
  kind: 'informational',
  selectable: false,
  reason: 'Shared by Orbit and embedded dynamically in every handoff. A local context/handoff-default.md is created only if this project later opts into an override.',
}]);

export function resolveScaffoldSelection(projectSlug, selectedFiles) {
  const entries = getScaffoldFileEntries(projectSlug);
  const entriesByPath = new Map(entries.map((entry) => [entry.path, entry]));
  const requested = selectedFiles === undefined || selectedFiles === null
    ? entries.filter((entry) => entry.defaultIncluded).map((entry) => entry.path)
    : selectedFiles;

  if (!Array.isArray(requested)) {
    throw new Error('Scaffold file selection must be an array of manifest paths.');
  }

  const selected = new Set();
  for (const path of requested) {
    if (typeof path !== 'string' || !entriesByPath.has(path)) {
      throw new Error(`Unknown scaffold file path: ${String(path)}`);
    }
    if (selected.has(path)) {
      throw new Error(`Duplicate scaffold file path: ${path}`);
    }
    selected.add(path);
  }

  return entries.filter((entry) => entry.required || selected.has(entry.path));
}

export function getMissingScaffoldFiles(projectPath, projectSlug = 'project', selectedFiles) {
  const entries = selectedFiles === undefined
    ? getScaffoldFileEntries(projectSlug).filter((entry) => entry.required)
    : resolveScaffoldSelection(projectSlug, selectedFiles);
  return entries.map((entry) => entry.path).filter((fileName) => {
    return !existsSync(join(projectPath, fileName));
  });
}

export function buildProjectScaffoldPlan({ projectName, projectSlug, projectPath = '', selectedFiles } = {}) {
  assertSafeProjectIdentity(projectSlug, projectName);
  const referenceDeltaPath = resolveReferenceDeltaPath(projectSlug);
  const contentByPath = new Map([
    ['.sweep/surfaces.js', renderSweepSurfacesContent(projectSlug)],
    ['COMPLETION_LOG.md', completionLogContent()],
    ['ORBIT.md', renderProjectTemplate('ORBIT.md.template', projectName, projectSlug, projectPath)],
    ['.gitignore', orbitTmpGitignoreContent()],
    ['.mcp.json', JSON.stringify({ mcpServers: {} }, null, 2) + '\n'],
    ['.claude/settings.json', scaffoldSettingsContent()],
    ['context/workflow.md', workflowTemplate(projectName)],
    ['critiques/README.md', critiquesReadmeContent(projectName)],
    ['tests/e2e/README.md', renderProjectTemplate('tests/e2e/README.md.template', projectName, projectSlug, projectPath)],
    ['tests/e2e/example.e2e.mjs', renderProjectTemplate('tests/e2e/example.e2e.mjs.template', projectName, projectSlug, projectPath)],
    ['tests/e2e/schema/README.md', renderProjectTemplate('tests/e2e/schema/README.md.template', projectName, projectSlug, projectPath)],
    ['.github/workflows/flow-tests.yml', renderProjectTemplate('.github/workflows/flow-tests.yml.template', projectName, projectSlug, projectPath)],
    [referenceDeltaPath, renderReferenceDeltaTemplate(projectName, projectSlug)],
  ]);

  const files = resolveScaffoldSelection(projectSlug, selectedFiles)
    .map((entry) => ({ ...entry, content: contentByPath.get(entry.path) }))
    .filter((file) => typeof file.content === 'string' && file.content.length > 0);

  return {
    files,
    informational: SCAFFOLD_INFORMATIONAL_ENTRIES.map((entry) => ({ ...entry })),
  };
}

export function renderScaffoldPreviewFiles(projectName, projectSlug, projectPath, options = {}) {
  return buildProjectScaffoldPlan({
    projectName,
    projectSlug,
    projectPath,
    selectedFiles: options?.selectedFiles,
  }).files;
}

export function migrateLegacyReferenceDeltaFile(projectPath, projectSlug) {
  const coreDir = join(resolve(projectPath), 'context', 'core');
  const legacyPath = join(coreDir, 'orbit-reference-delta.md');
  const relativePath = resolveReferenceDeltaPath(projectSlug);
  const destinationPath = join(resolve(projectPath), ...relativePath.split('/'));

  if (legacyPath === destinationPath || existsSync(destinationPath) || !existsSync(legacyPath)) {
    return { renamed: false, relativePath, sourcePath: legacyPath, destinationPath };
  }

  mkdirSync(dirname(destinationPath), { recursive: true });
  renameSync(legacyPath, destinationPath);
  return { renamed: true, relativePath, sourcePath: legacyPath, destinationPath };
}

// Keep historical <slug>-reference.md files intact while repointing the old
// agent instruction that asked writers to append to them directly.
export function migrateLegacyClaudeReferenceRule(projectPath, projectSlug) {
  const claudePath = join(resolve(projectPath), 'CLAUDE.md');
  if (!existsSync(claudePath)) return { updated: false, path: claudePath };
  const legacyPath = `context/${projectSlug}-reference.md`;
  const deltaPath = resolveReferenceDeltaPath(projectSlug);
  const source = readFileSync(claudePath, 'utf8');
  if (!source.includes(legacyPath)) return { updated: false, path: claudePath };
  const replacement = `When a prompt ships a significant new user-facing feature, append a concise entry to \`${deltaPath}\` using that file's schema. Do not edit \`${projectSlug}-reference-vN.md\` registry snapshots or the legacy \`${legacyPath}\` history file.`;
  const updated = source.replace(/When a prompt ships a significant new feature or makes a significant change to existing user-facing behavior,\s*(?:the executing agent must )?append a brief summary to `context\/[a-z0-9-]+-reference\.md` under the relevant section header\.[\s\S]*?(?=\n## |\n# |$)/i, replacement);
  if (updated === source) return { updated: false, path: claudePath };
  writeFileSync(claudePath, updated, 'utf8');
  return { updated: true, path: claudePath };
}

export function writeProjectScaffold(projectPath, projectName, projectSlug, options = {}) {
  const resolvedPath = resolve(projectPath);
  assertWritableDirectory(resolvedPath);
  const migration = migrateLegacyReferenceDeltaFile(resolvedPath, projectSlug);
  const claudeMigration = migrateLegacyClaudeReferenceRule(resolvedPath, projectSlug);
  const plan = buildProjectScaffoldPlan({
    projectName,
    projectSlug,
    projectPath: resolvedPath,
    selectedFiles: options?.selectedFiles,
  });
  let filesToWrite = plan.files;
  if (options?.writePaths !== undefined) {
    if (!Array.isArray(options.writePaths)) throw new Error('Scaffold write paths must be an array.');
    const allowed = new Set(plan.files.map((file) => file.path));
    for (const path of options.writePaths) {
      if (!allowed.has(path)) throw new Error(`Unknown scaffold write path: ${String(path)}`);
    }
    const writeSet = new Set(options.writePaths);
    filesToWrite = plan.files.filter((file) => writeSet.has(file.path));
  }
  const filesWritten = migration.renamed ? [migration.relativePath] : [];
  if (claudeMigration.updated) filesWritten.push('CLAUDE.md');

  for (const file of filesToWrite) {
    const target = join(resolvedPath, file.path);
    if (existsSync(target)) continue;
    try {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.content, 'utf8');
      filesWritten.push(file.path);
    } catch (err) {
      throw new Error(`write ${file.path}: ${err.message}`);
    }
  }

  // Existing projects must receive the same append-only managed ignore block
  // as fresh scaffolds; never require an operator to hand-edit .gitignore.
  if (filesToWrite.some((file) => file.path === '.gitignore') && existsSync(join(resolvedPath, '.gitignore'))) {
    const ignoreMerge = mergeOrbitTmpGitignore(resolvedPath);
    if (ignoreMerge.status === 'modified' && !filesWritten.includes('.gitignore')) filesWritten.push('.gitignore');
  }

  return {
    filesWritten,
    selectedFiles: plan.files.map((file) => file.path),
    informational: plan.informational,
  };
}

function isPathInside(child, parent) {
  const c = resolve(child);
  const p = resolve(parent);
  if (process.platform === 'win32') {
    const cLower = c.toLowerCase();
    const pLower = p.toLowerCase();
    return cLower === pLower || cLower.startsWith(pLower + '\\');
  }
  return c === p || c.startsWith(p + '/');
}

export function validateProjectPath(projectPath) {
  if (typeof projectPath !== 'string' || !projectPath.trim()) {
    throw new Error('Project path must be a non-empty string');
  }

  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(projectPath) || projectPath.includes('\0')) {
    throw new Error(`Path traversal or invalid characters detected in path: ${projectPath}`);
  }

  const resolved = resolve(projectPath);

  const allowedBases = [
    resolveCanonicalProjectsRoot(loadConfig()),
  ];
  if (process.env.ORBIT_ALLOWED_BASE_DIR) {
    allowedBases.push(resolve(process.env.ORBIT_ALLOWED_BASE_DIR));
  }
  try {
    allowedBases.push(resolve(join(process.cwd(), '..')));
  } catch {}

  try {
    const config = loadConfig();
    const existingProjects = config.projects || {};
    for (const [, proj] of Object.entries(existingProjects)) {
      if (proj?.path) {
        allowedBases.push(resolve(join(proj.path, '..')));
      }
    }
  } catch {
    // config load error should not block scaffolding
  }

  const isAllowed = allowedBases.some(base => isPathInside(resolved, base));
  if (!isAllowed) {
    throw new Error(`Path validation failed: ${resolved} is not within any allowed base directory.`);
  }

  return resolved;
}

async function isGitInstalled() {
  try {
    const res = await runGitInWorker(process.cwd(), ['--version'], {
      timeout: 5000,
      windowsHide: true,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

async function initGitIfNeeded(projectPath) {
  const resolvedPath = validateProjectPath(projectPath);

  if (!await isGitInstalled()) {
    log(`[Scaffold] WARNING: git is not installed or not in PATH. Skipping git repository initialization for ${resolvedPath}.`);
    console.warn(`WARNING: git is not installed or not in PATH. Skipping git repository initialization for ${resolvedPath}.`);
    return false;
  }

  if (existsSync(join(resolvedPath, '.git'))) {
    return false;
  }

  try {
    const initResult = await runGitInWorker(resolvedPath, ['init'], {
      cwd: resolvedPath,
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
    });
    if (initResult.error || initResult.status !== 0) {
      const detail = initResult.error ? initResult.error.message : (initResult.stderr || initResult.stdout || `exit code ${initResult.status}`).trim();
      throw new Error(`git init: ${detail}`);
    }
    const addResult = await runGitInWorker(resolvedPath, ['add', '.'], {
      cwd: resolvedPath,
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
    });
    if (addResult.error || addResult.status !== 0) {
      const detail = addResult.error ? addResult.error.message : (addResult.stderr || addResult.stdout || `exit code ${addResult.status}`).trim();
      throw new Error(`git add: ${detail}`);
    }

    const commitResult = await runGitInWorker(resolvedPath, ['commit', '--allow-empty', '-m', ORBIT_INITIAL_COMMIT_MESSAGE], {
      cwd: resolvedPath,
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
    });
    if (commitResult.error || commitResult.status !== 0) {
      const detail = commitResult.error ? commitResult.error.message : (commitResult.stderr || commitResult.stdout || `exit code ${commitResult.status}`).trim();
      throw new Error(`git commit: ${detail}`);
    }

    return true;
  } catch (err) {
    log(`[Scaffold] Git initialization failed for ${resolvedPath}: ${err.message}`);
    throw err;
  }
}

/**
 * Create or repair the required Orbit files in a project directory.
 * @param {string} projectPath absolute project directory
 * @param {string} projectName display name
 * @param {string} projectSlug registered slug
 * @param {{ mode?: 'create' | 'repair', commitCompletionLog?: boolean, selectedFiles?: string[], initializeGit?: boolean }} [options]
 * @returns {{ gitInitialized: boolean, filesWritten: string[] }}
 */
export async function scaffoldProject(projectPath, projectName, projectSlug, options = {}) {
  const resolvedPath = validateProjectPath(projectPath);
  assertWritableDirectory(resolvedPath);
  const mode = options?.mode || 'create';
  const repairMode = mode === 'repair';
  const filesWritten = [];
  let gitInitialized = false;
  if (!repairMode) {
    try {
      // Preserve the protected initial-commit boundary used by existing CLI
      // scaffolds. The Sweep seam still comes from the shared manifest writer.
      const initial = writeProjectScaffold(resolvedPath, projectName, projectSlug, {
        selectedFiles: options?.selectedFiles,
        writePaths: ['.sweep/surfaces.js'],
      });
      filesWritten.push(...initial.filesWritten);
      if (options?.initializeGit !== false) gitInitialized = await initGitIfNeeded(resolvedPath);
    } catch (err) {
      throw new Error(`Project scaffold failed during ${err.message}`);
    }
  }

  let scaffoldResult;
  try {
    scaffoldResult = writeProjectScaffold(resolvedPath, projectName, projectSlug, {
      selectedFiles: options?.selectedFiles,
    });
    filesWritten.push(...scaffoldResult.filesWritten);
  } catch (err) {
    throw new Error(`Project scaffold failed during template scaffolding: ${err.message}`);
  }

  return { gitInitialized, filesWritten: [...new Set(filesWritten)], selectedFiles: scaffoldResult.selectedFiles };
}

export async function createRegisteredProject({
  slug,
  name,
  projectPath,
  watchMemtraceProject,
  bootstrapQa = bootstrapProjectQa,
}) {
  assertSafeProjectIdentity(slug, name);

  const resolvedPath = resolve(projectPath);
  let qaResult = null;
  if (!existsSync(resolvedPath)) mkdirSync(resolvedPath, { recursive: true });
  // Registration finalization owns the only Git initialization/commit attempt.
  const scaffoldResult = await scaffoldProject(resolvedPath, name, slug, { initializeGit: false });

  // Files are ready. Phase-one registration is the sole persistence boundary;
  // if it rejects, the scaffold stays on disk and the error reaches the caller.
  const registration = registerProject({
    slug,
    path: resolvedPath,
    displayName: name,
    contextDir: 'context',
    completionLog: 'COMPLETION_LOG.md',
    status: 'active',
    progress: 0,
    handoffDefaultMode: 'inherit',
    source: PROJECT_REGISTRATION_SOURCES.MCP_CREATE_PROJECT,
  });
  let project = registration.record;

  qaResult = bootstrapQa(slug, resolvedPath);

  if (watchMemtraceProject) {
    const watchResult = await watchMemtraceProject(resolvedPath, { projectSlug: slug, repoId: slug });
    const repoId = typeof watchResult?.repoId === 'string' && watchResult.repoId.trim()
      ? watchResult.repoId.trim()
      : null;
    if (repoId) project = patchProject(slug, { memtraceRepoId: repoId }) || project;
  }

  const settlement = await waitForProjectGitSettlement(registration.settlement);
  const settledProject = getProject(slug) || project;
  const git = settlement.settled
    ? {
      state: settledProject.git?.state || settlement.value?.result?.gitState || settlement.value?.gitState || null,
      failureReason: settledProject.git?.failureReason || null,
    }
    : settlement.git;

  return {
    project,
    registrationId: registration.registrationId,
    filesWritten: scaffoldResult.filesWritten,
    git,
    qaBootstrapped: !!qaResult,
  };
}
