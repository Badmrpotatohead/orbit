// project-rule-file-service.js — the single convergence authority for Orbit's
// project rule files.
//
// Every path that creates, synchronizes, registers, updates, launches, or
// composes a prompt against ORBIT.md / AGENTS.md / CLAUDE.md goes through this
// module. Before #6850 those were separate drift-prone code paths, and prompt
// composition trusted a filename instead of the content behind it.
//
// Guarantees:
//   - Nothing recognizably hand-written is ever overwritten without an explicit
//     adopt request, and an adopt always leaves a backup.
//   - Reconciliation is idempotent: a second run writes nothing.
//   - Writes land through a staged temp+rename transaction with rollback, so an
//     interrupted run cannot leave a half-migrated rule-file set.
//   - Prompt composition always ends with exactly one effective canonical
//     contract — never zero, never two conflicting copies.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { loadConfig } from './config.js';
import {
  AUTO_REPAIRABLE_RULE_STATUSES,
  FALLBACK_RULE_FILE,
  ORBIT_RULE_CONTRACT_VERSION,
  PROJECT_RULES_SOURCE_PATH,
  REQUIRED_PROJECT_RULE_FILES,
  RULE_BACKUP_DIR,
  RULE_FILE_ACTION,
  RULE_FILE_READ_ORDER,
  RULE_FILE_STATUS,
  applyManagedBlock,
  autoLoadedRuleFileForRunner,
  looksLikeLegacyGeneratedRules,
  managedBlockIsCurrent,
  parseManagedBlock,
  parseRuleContractMarker,
} from './project-rule-file-contract.js';
import {
  _buildProjectRuleContent,
  buildExecutionRuleContent,
  _resolveProjectRuleTarget,
  readDurableProjectRules,
} from './project-rule-files.js';

// Injectable so tests can simulate a write failure mid-transaction without
// monkey-patching node:fs for the whole process.
const DEFAULT_IO = Object.freeze({
  existsSync,
  statSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  copyFileSync,
  unlinkSync,
});

function _io(override) {
  return override ? { ...DEFAULT_IO, ...override } : DEFAULT_IO;
}

function _contextDirFor(projectConfig, projectPath) {
  const configured = typeof projectConfig?.context_dir === 'string' && projectConfig.context_dir.trim()
    ? projectConfig.context_dir.trim()
    : 'context';
  return resolve(projectPath, configured);
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

export function classifyRuleFileContent(content, expectedContent) {
  if (content === null || content === undefined) return { status: RULE_FILE_STATUS.MISSING, version: null };
  const text = String(content);
  if (!text.trim()) return { status: RULE_FILE_STATUS.MISSING, version: null };

  const marker = parseRuleContractMarker(text);
  if (marker) {
    if (marker.version > ORBIT_RULE_CONTRACT_VERSION) {
      return {
        status: RULE_FILE_STATUS.BLOCKED,
        version: marker.version,
        reason: `written by a newer Orbit rule contract (v${marker.version} > v${ORBIT_RULE_CONTRACT_VERSION}); refusing to downgrade`,
      };
    }
    if (marker.version < ORBIT_RULE_CONTRACT_VERSION) {
      return { status: RULE_FILE_STATUS.GENERATED_LEGACY, version: marker.version };
    }
    if (expectedContent !== null && expectedContent !== undefined && text === expectedContent) {
      return { status: RULE_FILE_STATUS.CURRENT, version: marker.version };
    }
    return { status: RULE_FILE_STATUS.GENERATED_DRIFT, version: marker.version };
  }

  if (looksLikeLegacyGeneratedRules(text)) {
    return { status: RULE_FILE_STATUS.GENERATED_LEGACY, version: 1 };
  }

  return { status: RULE_FILE_STATUS.CUSTOM, version: null };
}

function _readRuleFile(io, path) {
  try {
    if (!io.existsSync(path)) return { present: false, content: null, error: null };
    if (!io.statSync(path).isFile()) {
      return { present: true, content: null, error: new Error('path is not a regular file') };
    }
    return { present: true, content: io.readFileSync(path, 'utf8'), error: null };
  } catch (err) {
    return { present: true, content: null, error: err };
  }
}

/**
 * Inspect a project's rule files without mutating anything.
 */
export function inspectProjectRuleFiles({
  projectConfig = null,
  projectPath = null,
  slug = null,
  io: ioOverride = null,
} = {}) {
  const io = _io(ioOverride);
  let resolved;
  try {
    resolved = _resolveProjectRuleTarget(projectConfig, projectPath, slug);
  } catch (err) {
    return {
      ok: false,
      slug: slug || 'unknown',
      projectPath: projectPath ? resolve(projectPath) : null,
      projectConfig: projectConfig || null,
      contractVersion: ORBIT_RULE_CONTRACT_VERSION,
      expectedContent: null,
      expectedError: err.message,
      files: [],
      projectRulesPath: null,
      hasProjectRules: false,
      summary: { current: 0, missing: 0, generatedDrift: 0, generatedLegacy: 0, custom: 0, customManaged: 0, blocked: 0 },
      overall: 'blocked',
    };
  }

  let expectedContent = null;
  let expectedError = null;
  let executionContent = null;
  try {
    executionContent = buildExecutionRuleContent(resolved.projectConfig, resolved.projectPath, resolved.slug);
    expectedContent = _buildProjectRuleContent(resolved.projectConfig, resolved.projectPath, resolved.slug);
  } catch (err) {
    expectedError = err.message;
  }

  const contextDir = _contextDirFor(resolved.projectConfig, resolved.projectPath);
  const durable = readDurableProjectRules(contextDir);

  const files = REQUIRED_PROJECT_RULE_FILES.map((name) => {
    const path = join(resolved.projectPath, name);
    const read = _readRuleFile(io, path);
    if (read.error) {
      return {
        name,
        path,
        status: RULE_FILE_STATUS.BLOCKED,
        version: null,
        reason: `unreadable: ${read.error.message}`,
        bytes: null,
      };
    }
    const classified = classifyRuleFileContent(read.content, name === 'ORBIT.md' ? executionContent : expectedContent);
    const managedBlock = classified.status === RULE_FILE_STATUS.CUSTOM ? parseManagedBlock(read.content) : null;
    return {
      name,
      path,
      status: classified.status,
      version: classified.version,
      hasWiki: read.content === null ? false : String(read.content).includes('## PROJECT WIKI'),
      managedBlockVersion: managedBlock ? managedBlock.version : null,
      managedBlockCurrent: classified.status === RULE_FILE_STATUS.CUSTOM && managedBlockIsCurrent(read.content),
      reason: classified.reason || null,
      bytes: read.content === null ? null : Buffer.byteLength(read.content, 'utf8'),
    };
  });

  const summary = {
    current: files.filter((f) => f.status === RULE_FILE_STATUS.CURRENT).length,
    missing: files.filter((f) => f.status === RULE_FILE_STATUS.MISSING).length,
    generatedDrift: files.filter((f) => f.status === RULE_FILE_STATUS.GENERATED_DRIFT).length,
    generatedLegacy: files.filter((f) => f.status === RULE_FILE_STATUS.GENERATED_LEGACY).length,
    // A hand-written file whose Orbit managed block is current is converged,
    // not drift (#8549); only custom files lacking a current block count here.
    custom: files.filter((f) => f.status === RULE_FILE_STATUS.CUSTOM && !f.managedBlockCurrent).length,
    customManaged: files.filter((f) => f.status === RULE_FILE_STATUS.CUSTOM && f.managedBlockCurrent).length,
    blocked: files.filter((f) => f.status === RULE_FILE_STATUS.BLOCKED).length,
  };

  let overall = 'current';
  if (summary.blocked || expectedError) overall = 'blocked';
  else if (summary.custom) overall = 'custom-drift';
  else if (summary.missing || summary.generatedDrift || summary.generatedLegacy) overall = 'repairable';

  return {
    ok: true,
    slug: resolved.slug,
    projectPath: resolved.projectPath,
    projectConfig: resolved.projectConfig,
    contractVersion: ORBIT_RULE_CONTRACT_VERSION,
    expectedContent,
    executionContent,
    expectedError,
    files,
    projectRulesPath: durable.path,
    hasProjectRules: durable.exists && !durable.error,
    summary,
    overall,
  };
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

/**
 * Turn an inspection into the exact set of proposed actions. Pure — never
 * touches disk.
 */
export function planProjectRuleReconciliation(inspection, { adoptCustom = false, augmentCustom = false } = {}) {
  const actions = inspection.files.map((file) => {
    if (file.status === RULE_FILE_STATUS.BLOCKED) {
      return { ...file, action: RULE_FILE_ACTION.BLOCKED, detail: file.reason || 'blocked' };
    }
    if (!inspection.expectedContent) {
      return {
        ...file,
        action: RULE_FILE_ACTION.BLOCKED,
        detail: `canonical contract could not be generated: ${inspection.expectedError || 'unknown error'}`,
      };
    }
    switch (file.status) {
      case RULE_FILE_STATUS.CURRENT:
        return { ...file, action: RULE_FILE_ACTION.NONE, detail: `already at contract v${inspection.contractVersion}` };
      case RULE_FILE_STATUS.MISSING:
        return { ...file, action: RULE_FILE_ACTION.CREATE, detail: `write contract v${inspection.contractVersion}` };
      case RULE_FILE_STATUS.GENERATED_LEGACY:
        return { ...file, action: RULE_FILE_ACTION.UPGRADE, detail: `upgrade generated v${file.version ?? 1} to v${inspection.contractVersion}` };
      case RULE_FILE_STATUS.GENERATED_DRIFT:
        return { ...file, action: RULE_FILE_ACTION.REGENERATE, detail: 'regenerate Orbit-managed content from current sources' };
      case RULE_FILE_STATUS.CUSTOM:
        if (file.managedBlockCurrent && !adoptCustom) {
          return { ...file, action: RULE_FILE_ACTION.NONE, detail: `hand-written; Orbit managed block already at contract v${inspection.contractVersion}` };
        }
        if (augmentCustom && !adoptCustom) {
          return { ...file, action: RULE_FILE_ACTION.AUGMENT, detail: `keep hand-written content exactly; ${file.managedBlockVersion ? `refresh managed block v${file.managedBlockVersion}` : 'append managed block'} at contract v${inspection.contractVersion}` };
        }
        return adoptCustom
          ? { ...file, action: RULE_FILE_ACTION.ADOPT, detail: `back up, migrate body into ${PROJECT_RULES_SOURCE_PATH}, then write contract v${inspection.contractVersion}` }
          : { ...file, action: RULE_FILE_ACTION.PRESERVE, detail: `custom content preserved; re-run with adoptCustom to migrate it into ${PROJECT_RULES_SOURCE_PATH}` };
      default:
        return { ...file, action: RULE_FILE_ACTION.BLOCKED, detail: `unhandled status ${file.status}` };
    }
  });

  const writable = new Set([
    RULE_FILE_ACTION.CREATE,
    RULE_FILE_ACTION.UPGRADE,
    RULE_FILE_ACTION.REGENERATE,
    RULE_FILE_ACTION.ADOPT,
    RULE_FILE_ACTION.AUGMENT,
  ]);

  return {
    actions,
    writeTargets: actions.filter((a) => writable.has(a.action)),
    adoptTargets: actions.filter((a) => a.action === RULE_FILE_ACTION.ADOPT),
    preserved: actions.filter((a) => a.action === RULE_FILE_ACTION.PRESERVE),
    blocked: actions.filter((a) => a.action === RULE_FILE_ACTION.BLOCKED),
    unchanged: actions.filter((a) => a.action === RULE_FILE_ACTION.NONE),
  };
}

// ---------------------------------------------------------------------------
// Atomic application
// ---------------------------------------------------------------------------

const TEMP_SUFFIX = '.orbit-rules-tmp';
// Context files change often, so a launch-time regeneration is routine. Keep
// enough history to recover from a bad convergence without letting backups grow
// without bound in every worktree.
const BACKUP_RETENTION = 5;

function _backupRootFor(projectPath) {
  return join(projectPath, ...RULE_BACKUP_DIR.split('/'));
}

function _backupDirFor(projectPath, stamp) {
  return join(_backupRootFor(projectPath), stamp);
}

function _backupStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function _pruneBackups(projectPath) {
  const root = _backupRootFor(projectPath);
  try {
    const stamps = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    for (const stamp of stamps.slice(0, Math.max(0, stamps.length - BACKUP_RETENTION))) {
      rmSync(join(root, stamp), { recursive: true, force: true });
    }
  } catch { /* pruning is best-effort; never fail a converged run over it */ }
}

/**
 * Stage every write to a sibling temp file, then rename them all into place.
 * Any failure restores the pre-write bytes from the backup set and removes
 * files this call created, so the rule-file set is never left half-migrated.
 */
function _applyRuleFileWrites(writes, { backupDir, io }) {
  const backups = [];
  const createdTargets = [];
  const temps = [];
  const renamed = [];

  try {
    for (const write of writes) {
      if (io.existsSync(write.path)) {
        io.mkdirSync(backupDir, { recursive: true });
        const backupPath = join(backupDir, `${write.name}.bak`);
        io.copyFileSync(write.path, backupPath);
        backups.push({ target: write.path, backupPath });
      } else {
        createdTargets.push(write.path);
      }
    }

    for (const write of writes) {
      const tempPath = `${write.path}${TEMP_SUFFIX}`;
      io.mkdirSync(dirname(write.path), { recursive: true });
      io.writeFileSync(tempPath, write.content, 'utf8');
      temps.push(tempPath);
    }

    for (const write of writes) {
      io.renameSync(`${write.path}${TEMP_SUFFIX}`, write.path);
      renamed.push(write.path);
    }

    return { backups, backupDir: backups.length ? backupDir : null };
  } catch (err) {
    for (const backup of backups) {
      try { io.copyFileSync(backup.backupPath, backup.target); } catch { /* best-effort restore */ }
    }
    for (const target of createdTargets) {
      if (!renamed.includes(target)) continue;
      try { io.unlinkSync(target); } catch { /* best-effort cleanup */ }
    }
    for (const temp of temps) {
      try { if (io.existsSync(temp)) io.unlinkSync(temp); } catch { /* best-effort cleanup */ }
    }
    const failure = new Error(`Project rule-file write failed and was rolled back: ${err.message}`);
    failure.cause = err;
    failure.rolledBack = true;
    failure.backupDir = backups.length ? backupDir : null;
    throw failure;
  }
}

function _mergeAdoptedRules(existingRules, adopted) {
  // Append-only. Existing durable rules keep their exact bytes and position, so
  // migration can add but never rewrite what a project already declared.
  const blocks = [];
  const seen = new Map();
  const base = String(existingRules || '');
  for (const entry of adopted) {
    const body = String(entry.content || '').trim();
    if (!body) continue;
    if (base.includes(body)) continue;
    const existing = seen.get(body);
    if (existing) {
      // Identical bodies across ORBIT.md/AGENTS.md/CLAUDE.md are one rule set,
      // not three; record every source on the single migrated block.
      existing.sources.push(entry.name);
      continue;
    }
    const block = { sources: [entry.name], body };
    seen.set(body, block);
    blocks.push(block);
  }
  if (!blocks.length) return { changed: false, content: base };

  const rendered = blocks
    .map((block) => `## Migrated from ${block.sources.join(', ')}\n\n${block.body}\n`)
    .join('\n');
  const header = base.trim()
    ? `${base.replace(/\s*$/, '')}\n\n`
    : `# Project rules\n\nDurable, project-owned instructions. Orbit embeds this file verbatim into\nORBIT.md, AGENTS.md, CLAUDE.md, and GEMINI.md on every regeneration.\n\n`;
  return { changed: true, content: `${header}${rendered}` };
}

/**
 * The convergence entry point. Registration, updates, launches, the regenerate
 * route, and the fleet audit all call this.
 */
export function reconcileProjectRuleFiles({
  projectConfig = null,
  projectPath = null,
  slug = null,
  dryRun = false,
  adoptCustom = false,
  augmentCustom = false,
  io: ioOverride = null,
} = {}) {
  const io = _io(ioOverride);
  const inspection = inspectProjectRuleFiles({ projectConfig, projectPath, slug, io: ioOverride });
  const plan = planProjectRuleReconciliation(inspection, { adoptCustom, augmentCustom });

  const base = {
    ok: inspection.ok && !plan.blocked.length,
    dryRun,
    slug: inspection.slug,
    projectPath: inspection.projectPath,
    contractVersion: inspection.contractVersion,
    overall: inspection.overall,
    actions: plan.actions.map((a) => ({
      name: a.name, path: a.path, status: a.status, action: a.action, detail: a.detail,
    })),
    changedPaths: [],
    unchangedPaths: plan.unchanged.map((a) => a.path),
    preservedPaths: plan.preserved.map((a) => a.path),
    blockedPaths: plan.blocked.map((a) => a.path),
    migratedRulesPath: null,
    backupDir: null,
    // Backwards-compatible fields for callers that predate #6850.
    orbitMdPath: join(inspection.projectPath || '.', 'ORBIT.md'),
    agentsMdPath: join(inspection.projectPath || '.', 'AGENTS.md'),
    claudeMdPath: join(inspection.projectPath || '.', 'CLAUDE.md'),
    geminiMdPath: join(inspection.projectPath || '.', 'GEMINI.md'),
  };

  if (!inspection.ok) {
    base.error = inspection.expectedError;
    return base;
  }

  if (dryRun) {
    base.wouldChangePaths = plan.writeTargets.map((a) => a.path);
    return base;
  }

  if (plan.blocked.length && !plan.writeTargets.length) return base;

  const writes = [];
  let expectedContent = inspection.expectedContent;
  let migratedRulesPath = null;

  if (plan.adoptTargets.length) {
    const contextDir = _contextDirFor(
      inspection.projectConfig || projectConfig,
      inspection.projectPath,
    );
    const durable = readDurableProjectRules(contextDir);
    if (durable.error) {
      throw new Error(`Cannot migrate custom rule files: ${durable.path} is unreadable (${durable.error.message}).`);
    }
    const adopted = plan.adoptTargets.map((target) => ({
      name: target.name,
      content: _readRuleFile(io, target.path).content,
    }));
    const merged = _mergeAdoptedRules(durable.content, adopted);
    if (merged.changed) {
      writes.push({ name: PROJECT_RULES_SOURCE_PATH.split('/').pop(), path: durable.path, content: merged.content });
      migratedRulesPath = durable.path;
      // The canonical contract embeds the durable rules, so regenerate against
      // the post-migration source or the very next run would report drift.
      expectedContent = _buildProjectRuleContent(
        inspection.projectConfig || projectConfig,
        inspection.projectPath,
        inspection.slug,
        { projectRules: merged.content },
      );
    }
  }

  // Every file Orbit is allowed to own is compared against its audience-specific
  // content, not just the ones the plan flagged. A custom adoption rewrites
  // context/rules.md, which changes the expected contract for files the plan
  // had already marked `none` — leaving them stale would report drift on the
  // very next run and break idempotence.
  const ownable = plan.actions.filter((action) => action.action !== RULE_FILE_ACTION.BLOCKED
    && action.action !== RULE_FILE_ACTION.PRESERVE);
  for (const target of ownable) {
    const current = _readRuleFile(io, target.path).content;
    if (target.action === RULE_FILE_ACTION.AUGMENT) {
      // Hand-written file: only the Orbit block is added or refreshed.
      const augmented = applyManagedBlock(current);
      if (augmented !== current) writes.push({ name: target.name, path: target.path, content: augmented });
      continue;
    }
    if (target.status === RULE_FILE_STATUS.CUSTOM && target.action === RULE_FILE_ACTION.NONE) continue;
    const content = target.name === 'ORBIT.md' ? inspection.executionContent : expectedContent;
    if (current === content) continue;
    writes.push({ name: target.name, path: target.path, content });
  }

  if (!writes.length) {
    base.unchangedPaths = [...new Set([...base.unchangedPaths, ...plan.writeTargets.map((a) => a.path)])];
    return base;
  }

  const applied = _applyRuleFileWrites(writes, {
    backupDir: _backupDirFor(inspection.projectPath, _backupStamp()),
    io,
  });
  if (applied.backupDir) _pruneBackups(inspection.projectPath);

  base.changedPaths = writes.map((w) => w.path);
  base.migratedRulesPath = migratedRulesPath;
  base.backupDir = applied.backupDir;
  return base;
}

/**
 * Legacy entry point kept for every existing caller. Same convergence
 * authority, same guarantees — custom content is preserved, not overwritten.
 */
export function ensureProjectRuleFiles(projectConfig, projectPath, slug, options = {}) {
  return reconcileProjectRuleFiles({
    projectConfig,
    projectPath,
    slug,
    dryRun: options.dryRun === true,
    adoptCustom: options.adoptCustom === true,
    augmentCustom: options.augmentCustom === true,
    io: options.io || null,
  });
}

// ---------------------------------------------------------------------------
// Fleet audit
// ---------------------------------------------------------------------------

/**
 * Audit (and optionally repair) every registered project through the same
 * lifecycle. Dry-run is the default and is strictly non-mutating.
 */
export function auditProjectRuleFiles({
  projects = null,
  slugs = null,
  dryRun = true,
  adoptCustom = false,
  augmentCustom = false,
  io: ioOverride = null,
} = {}) {
  let registry = projects;
  if (!registry) {
    try { registry = loadConfig().projects || {}; } catch { registry = {}; }
  }

  const wanted = slugs && slugs.length ? new Set(slugs) : null;
  const results = [];
  for (const [slug, projectConfig] of Object.entries(registry)) {
    if (wanted && !wanted.has(slug)) continue;
    const path = typeof projectConfig?.path === 'string' ? projectConfig.path.trim() : '';
    if (!path) {
      results.push({ slug, projectPath: null, overall: 'blocked', error: 'no path configured', actions: [] });
      continue;
    }
    try {
      const result = reconcileProjectRuleFiles({
        projectConfig, projectPath: path, slug, dryRun, adoptCustom, augmentCustom, io: ioOverride,
      });
      results.push(result);
    } catch (err) {
      results.push({ slug, projectPath: resolve(path), overall: 'blocked', error: err.message, actions: [] });
    }
  }

  const totals = {
    projects: results.length,
    current: results.filter((r) => r.overall === 'current').length,
    repairable: results.filter((r) => r.overall === 'repairable').length,
    customDrift: results.filter((r) => r.overall === 'custom-drift').length,
    blocked: results.filter((r) => r.overall === 'blocked').length,
    changedFiles: results.reduce((n, r) => n + (r.changedPaths?.length || 0), 0),
    wouldChangeFiles: results.reduce((n, r) => n + (r.wouldChangePaths?.length || 0), 0),
  };

  return { dryRun, adoptCustom, contractVersion: ORBIT_RULE_CONTRACT_VERSION, projects: results, totals };
}

// ---------------------------------------------------------------------------
// Contract coverage (#8549)
// ---------------------------------------------------------------------------

/**
 * Read-only per-project, per-file table of contract version and wiki-section
 * presence. A hand-written file reports its Orbit managed block's version. A
 * file is flagged when it is missing, below the current contract version, or
 * lacks the PROJECT WIKI section — the drift this check exists to surface.
 */
export function auditRuleContractCoverage({ projects = null, slugs = null, io: ioOverride = null } = {}) {
  let registry = projects;
  if (!registry) {
    try { registry = loadConfig().projects || {}; } catch { registry = {}; }
  }
  const wanted = slugs && slugs.length ? new Set(slugs) : null;
  const rows = [];
  const flagged = [];
  for (const [slug, projectConfig] of Object.entries(registry)) {
    if (wanted && !wanted.has(slug)) continue;
    const path = typeof projectConfig?.path === 'string' ? projectConfig.path.trim() : '';
    if (!path) continue;
    let inspection;
    try {
      inspection = inspectProjectRuleFiles({ projectConfig, projectPath: path, slug, io: ioOverride });
    } catch (err) {
      flagged.push({ slug, file: '*', reason: `inspection failed: ${err.message}` });
      continue;
    }
    for (const file of inspection.files || []) {
      const version = file.status === RULE_FILE_STATUS.CUSTOM ? file.managedBlockVersion : file.version;
      const row = {
        slug, file: file.name, status: file.status, version, hasWiki: file.hasWiki === true,
      };
      rows.push(row);
      const reasons = [];
      if (file.status === RULE_FILE_STATUS.MISSING) reasons.push('missing');
      else if (file.status === RULE_FILE_STATUS.BLOCKED) reasons.push(file.reason || 'blocked');
      else {
        if (version === null || version === undefined) reasons.push('no Orbit managed block');
        else if (version < ORBIT_RULE_CONTRACT_VERSION) reasons.push(`contract v${version} < v${ORBIT_RULE_CONTRACT_VERSION}`);
        if (!row.hasWiki) reasons.push('PROJECT WIKI section missing');
      }
      if (reasons.length) flagged.push({ slug, file: file.name, reason: reasons.join('; ') });
    }
  }
  return { contractVersion: ORBIT_RULE_CONTRACT_VERSION, rows, flagged };
}

// ---------------------------------------------------------------------------
// Prompt composition
// ---------------------------------------------------------------------------

/**
 * Decide what prompt composition should do about project rules for one run.
 *
 * The contract this enforces: the assembled prompt ends up with EXACTLY ONE
 * effective canonical contract. Either the runner auto-loaded a file Orbit has
 * verified carries it, or Orbit injects it inline. A file that merely exists is
 * never treated as proof.
 */
export function resolveRuntimeRuleContract({
  projectConfig = null,
  projectPath = null,
  slug = null,
  runner = null,
  executionOnly = false,
  io: ioOverride = null,
} = {}) {
  const io = _io(ioOverride);
  const normalizedRunner = String(runner ?? '').trim().toLowerCase() || null;
  const autoLoadedRulesFile = autoLoadedRuleFileForRunner(normalizedRunner);

  const empty = {
    contractVersion: ORBIT_RULE_CONTRACT_VERSION,
    runner: normalizedRunner,
    autoLoadedRulesFile,
    autoLoadedStatus: autoLoadedRulesFile ? RULE_FILE_STATUS.MISSING : null,
    autoLoadedContent: '',
    autoLoadedVerified: false,
    canonicalSource: null,
    injectedBlock: null,
    skippedRuleBlocks: [],
    unverifiedRuleFiles: [],
    decision: 'no-project-path',
    notice: '',
    reason: 'no project path was supplied to prompt composition',
  };
  if (!projectPath) return empty;

  if (executionOnly) {
    // Queue launchers suppress interactive auto-discovery per invocation. Never
    // treat an interactive file as a copy of the execution contract.
    const content = buildExecutionRuleContent(projectConfig, projectPath, slug);
    return {
      ...empty,
      autoLoadedContent: '',
      autoLoadedStatus: autoLoadedRulesFile ? 'disabled-for-execution' : null,
      canonicalSource: 'generated-execution',
      injectedBlock: { name: 'ORBIT.md', content: content.trim() },
      decision: 'execution-only',
      notice: 'Use the queued execution contract below.',
      reason: 'queued execution uses a separate contract from interactive sessions',
    };
  }
  const inspection = inspectProjectRuleFiles({ projectConfig, projectPath, slug, io: ioOverride });
  const byName = new Map(inspection.files.map((f) => [f.name, f]));
  const autoLoaded = autoLoadedRulesFile ? byName.get(autoLoadedRulesFile) : null;
  const autoLoadedVerified = autoLoaded?.status === RULE_FILE_STATUS.CURRENT;
  // The runner loads this file whatever its classification, so downstream
  // deduplication needs the real bytes — not just the verdict about them.
  const autoLoadedContent = autoLoaded && autoLoaded.status !== RULE_FILE_STATUS.MISSING
    ? (_readRuleFile(io, autoLoaded.path).content || '').trim()
    : '';

  const unverifiedRuleFiles = inspection.files
    .filter((f) => f.status !== RULE_FILE_STATUS.CURRENT && f.status !== RULE_FILE_STATUS.MISSING)
    .map((f) => ({ name: f.name, status: f.status }));

  if (autoLoadedVerified) {
    // Only files Orbit has verified as the same canonical contract may be
    // called duplicates. A custom sibling is reported, never claimed as loaded.
    const skippedRuleBlocks = inspection.files
      .filter((f) => f.name !== 'ORBIT.md' && f.status === RULE_FILE_STATUS.CURRENT)
      .map((f) => f.name);
    return {
      contractVersion: inspection.contractVersion,
      runner: normalizedRunner,
      autoLoadedRulesFile,
      autoLoadedStatus: autoLoaded.status,
      autoLoadedContent,
      autoLoadedVerified: true,
      canonicalSource: `auto-loaded:${autoLoadedRulesFile}`,
      injectedBlock: null,
      skippedRuleBlocks,
      unverifiedRuleFiles,
      decision: 'auto-loaded-verified',
      notice: `Your project rules are in ${autoLoadedRulesFile}, verified as Orbit's canonical agent contract v${inspection.contractVersion} — the CLI has already loaded it. Skipped inline duplicates: ${skippedRuleBlocks.join(', ')}.`,
      reason: `${autoLoadedRulesFile} carries contract v${inspection.contractVersion}`,
    };
  }

  // Not verified: Orbit must supply the canonical contract itself. Prefer a
  // verified copy already on disk, then freshly generated content. Neither path
  // writes anything — a drifted checkout still gets the runtime contract.
  let source = null;
  let content = null;
  for (const name of RULE_FILE_READ_ORDER.filter((name) => name !== 'ORBIT.md')) {
    const file = byName.get(name);
    if (file?.status !== RULE_FILE_STATUS.CURRENT) continue;
    const read = _readRuleFile(io, file.path);
    if (read.content) { source = name; content = read.content.trim(); break; }
  }
  let decision = 'injected-from-disk';
  if (!content && inspection.expectedContent) {
    source = 'generated';
    content = inspection.expectedContent.trim();
    decision = 'injected-generated';
  }
  if (!content) {
    // Last resort: an unverifiable file is still better than no rules at all,
    // but the notice must not claim it is canonical.
    for (const name of RULE_FILE_READ_ORDER.filter((name) => name !== 'ORBIT.md')) {
      const file = byName.get(name);
      if (!file || file.status === RULE_FILE_STATUS.MISSING || file.status === RULE_FILE_STATUS.BLOCKED) continue;
      const read = _readRuleFile(io, file.path);
      if (read.content?.trim()) { source = name; content = read.content.trim(); decision = 'injected-unverified'; break; }
    }
  }

  if (!content) {
    return {
      ...empty,
      autoLoadedStatus: autoLoaded?.status || (autoLoadedRulesFile ? RULE_FILE_STATUS.MISSING : null),
      autoLoadedContent,
      unverifiedRuleFiles,
      decision: 'unavailable',
      reason: inspection.expectedError
        ? `canonical contract could not be generated: ${inspection.expectedError}`
        : 'no project rule content is available on disk or generatable',
    };
  }

  const autoLoadedStatus = autoLoaded?.status || (autoLoadedRulesFile ? RULE_FILE_STATUS.MISSING : null);
  const notice = autoLoadedRulesFile
    ? `Orbit injected its canonical agent contract v${inspection.contractVersion} inline because ${autoLoadedRulesFile} does not carry it (status: ${autoLoadedStatus}). Your ${autoLoadedRulesFile} is unchanged and still applies; where the two overlap, the injected Orbit contract wins.`
    : `Orbit injected its canonical agent contract v${inspection.contractVersion} inline from ${source === 'generated' ? 'the current project configuration' : source} because this runner does not auto-load a project rules file.`;

  return {
    contractVersion: inspection.contractVersion,
    runner: normalizedRunner,
    autoLoadedRulesFile,
    autoLoadedStatus,
    autoLoadedContent,
    autoLoadedVerified: false,
    canonicalSource: source,
    injectedBlock: { name: source === 'generated' ? FALLBACK_RULE_FILE : source, content },
    skippedRuleBlocks: [],
    unverifiedRuleFiles,
    decision,
    notice,
    reason: autoLoadedRulesFile
      ? `${autoLoadedRulesFile} status is ${autoLoadedStatus}, not ${RULE_FILE_STATUS.CURRENT}`
      : 'runner has no auto-load contract',
  };
}

export { AUTO_REPAIRABLE_RULE_STATUSES, RULE_FILE_ACTION, RULE_FILE_STATUS };
