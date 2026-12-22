// ============================================================
// Orbit — Context File Serving
// ============================================================
// Reads markdown files from project and global context directories.
// All functions return gracefully when directories or files don't exist.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname, basename, extname, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAsarPathSegment } from './no-asar-fs.js';

const _contextDir  = dirname(fileURLToPath(import.meta.url));
const _projectRoot = join(_contextDir, '..');
const MANIFEST_INLINE_FILE_CAP_BYTES = 2 * 1024;
const MANIFEST_INLINE_TOTAL_BUDGET_BYTES = 6 * 1024;

// ---------------------------------------------------------------------------
// Defaults directory
// ---------------------------------------------------------------------------

/**
 * Resolve the root of Orbit's bundled defaults directory.
 * ORBIT_DEFAULTS_DIR env var is set by server-manager in Electron (dev + packaged);
 * packaged builds point it at <resources>/defaults. CLI mode falls back to
 * <repo-root>/defaults/. Docs that ship at the root of that tree (the alpha
 * tester guide, the fresh-install procedure) live here, not under global/ or core/.
 * @returns {string}
 */
export function getDefaultsRootDir() {
  return process.env.ORBIT_DEFAULTS_DIR || join(_projectRoot, 'defaults');
}

/**
 * Resolve the defaults global context directory.
 * CLI mode falls back to <repo-root>/defaults/global/.
 * @returns {string}
 */
export function getDefaultsGlobalDir() {
  return join(getDefaultsRootDir(), 'global');
}

/**
 * Resolve bundled read-only default core docs.
 * These are searchable/on-demand assets, not global context files.
 * @returns {string}
 */
export function getDefaultsCoreDir() {
  return join(getDefaultsRootDir(), 'core');
}

/**
 * Resolve Orbit's bundled core context directory.
 * Dev uses <repo-root>/context/core; installed Electron builds use resources/core-context.
 * @returns {string}
 */
export function getCoreContextDir() {
  if (process.env.ORBIT_CORE_CONTEXT_DIR) return process.env.ORBIT_CORE_CONTEXT_DIR;
  const defaultsCoreDir = getDefaultsCoreDir();
  if (existsSync(defaultsCoreDir)) return defaultsCoreDir;
  if (process.resourcesPath && existsSync(join(process.resourcesPath, 'core-context'))) {
    return join(process.resourcesPath, 'core-context');
  }
  return join(_projectRoot, 'context', 'core');
}

export function getProjectCoreContextDir(projectConfig) {
  if (!projectConfig?.path) return null;
  return join(projectConfig.path, projectConfig.context_dir || 'context', 'core');
}

function normalizeCoreContextName(name) {
  const rawName = String(name ?? '').trim().replace(/\\/g, '/');
  if (!rawName || rawName.includes('\0') || rawName.includes('..')) return null;
  return rawName.replace(/^core\//i, '').replace(/\.md$/i, '');
}

function resolveProjectCoreContextFile(projectConfig, name) {
  const normalizedName = normalizeCoreContextName(name);
  const projectCoreDir = getProjectCoreContextDir(projectConfig);
  if (!normalizedName || !projectCoreDir) return null;
  const filePath = resolve(projectCoreDir, `${normalizedName}.md`);
  if (!isInsideContextDir(projectCoreDir, filePath)) return null;
  return existsSync(filePath) ? filePath : null;
}

function resolveCoreContextFile(projectConfig, coreContextDir, name) {
  const projectPath = resolveProjectCoreContextFile(projectConfig, name);
  if (projectPath) return { path: projectPath, fileSource: 'project_core' };
  const normalizedName = normalizeCoreContextName(name);
  if (!normalizedName || !coreContextDir) return null;
  const corePath = resolveContextFilePath(coreContextDir, normalizedName);
  if (corePath && existsSync(corePath)) return { path: corePath, fileSource: 'core' };
  return null;
}

// ---------------------------------------------------------------------------
// Context manifest
// ---------------------------------------------------------------------------

export const DEFAULT_CONTEXT_MANIFEST = Object.freeze({
  manifestVersion: '1.0',
  rules: [
    {
      id: 'agent-operating-rules',
      path: 'global/agent-operating-rules.md',
      scope: 'global',
      loadPolicy: 'always_inject',
      description: 'Core operational and safety boundaries for Orbit agents',
    },
    {
      id: 'orbit-workflow',
      path: 'global/orbit-workflow.md',
      scope: 'global',
      loadPolicy: 'workflow_specific',
      classifications: ['queued', 'workflow'],
      description: 'Standardized prompt and execution lifecycle workflow rules',
    },
    {
      id: 'ux-rubric',
      path: 'global/ux-rubric.md',
      scope: 'global',
      loadPolicy: 'ui_specific',
      classifications: ['ui'],
      description: 'User experience guidelines and UI quality rubric',
    },
    {
      id: 'orbit-product-defaults',
      path: 'global/orbit-product-defaults.md',
      scope: 'global',
      loadPolicy: 'always_inject',
      description: 'General Orbit product behavior and prompt routing defaults',
    },
    {
      id: 'sivants-design-principles',
      path: 'global/sivants-design-principles.md',
      scope: 'global',
      loadPolicy: 'ui_specific',
      classifications: ['ui'],
      description: 'High-level visual design philosophy and principles',
    },
    {
      id: 'orbit-reference',
      path: 'core/orbit-reference.md',
      scope: 'core',
      loadPolicy: 'on_demand',
      description: 'Locked canonical reference for product features',
    },
    {
      id: 'orbit-prompt-review-guide',
      path: 'core/orbit-prompt-review-guide.md',
      scope: 'core',
      loadPolicy: 'on_demand',
      description: 'Review and safety protocols for staged prompts',
    },
    {
      id: 'orbit-writing-style',
      path: 'core/orbit-writing-style.md',
      scope: 'core',
      loadPolicy: 'on_demand',
      description: 'Guidelines for AI communication style',
    },
    {
      id: 'apollo-is-integration',
      path: 'core/apollo-is-integration.md',
      scope: 'core',
      loadPolicy: 'on_demand',
      description: 'Integration documentation for Sivants Studio',
    },
    {
      id: 'apollo-onboarding-planner',
      path: 'core/apollo-onboarding-planner.md',
      scope: 'core',
      loadPolicy: 'on_demand',
      description: 'Onboarding system implementation and planning details',
    },
  ],
});

const MANIFEST_POLICIES = new Set(['always_inject', 'workflow_specific', 'ui_specific', 'on_demand']);

function cloneDefaultManifest() {
  return JSON.parse(JSON.stringify(DEFAULT_CONTEXT_MANIFEST));
}

function warnContextManifest(message, logger = null) {
  const line = `[context-manifest] WARNING: ${message}`;
  if (typeof logger === 'function') logger(line);
  else console.warn(line);
}

function normalizeManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('manifest root must be an object');
  }
  if (!Array.isArray(raw.rules)) {
    throw new Error('manifest.rules must be an array');
  }

  const rules = raw.rules.map((rule, index) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      throw new Error(`rule ${index} must be an object`);
    }
    const id = String(rule.id || '').trim();
    const rawPath = String(rule.path || '').replace(/\\/g, '/').trim();
    const scope = rule.scope === 'core' ? 'core' : rule.scope === 'global' ? 'global' : null;
    const loadPolicy = String(rule.loadPolicy || '').trim();
    if (!id) throw new Error(`rule ${index} is missing id`);
    if (!scope) throw new Error(`rule ${id} has invalid scope`);
    if (!MANIFEST_POLICIES.has(loadPolicy)) throw new Error(`rule ${id} has invalid loadPolicy`);
    if (!rawPath || rawPath.includes('\0') || rawPath.includes('..') || rawPath.startsWith('/')) {
      throw new Error(`rule ${id} has invalid path`);
    }
    const expectedPrefix = `${scope}/`;
    if (!rawPath.startsWith(expectedPrefix) || !rawPath.endsWith('.md')) {
      throw new Error(`rule ${id} path must be ${expectedPrefix}*.md`);
    }
    const classifications = Array.isArray(rule.classifications)
      ? rule.classifications.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean)
      : [];
    return {
      id,
      path: rawPath,
      scope,
      loadPolicy,
      classifications,
      description: String(rule.description || '').trim(),
      inline: rule.inline === true,
    };
  });

  return {
    manifestVersion: String(raw.manifestVersion || '1.0'),
    rules,
  };
}

/**
 * Load the context manifest. Missing/corrupt manifests intentionally fall back
 * to hardcoded behavior so prompt assembly keeps working on damaged installs.
 */
export function loadContextManifest(globalContextDir, defaultsGlobalDir, { logger = null } = {}) {
  const candidates = [
    globalContextDir ? join(globalContextDir, 'context-manifest.json') : null,
    defaultsGlobalDir ? join(defaultsGlobalDir, 'context-manifest.json') : null,
  ].filter(Boolean);

  for (const manifestPath of candidates) {
    if (!existsSync(manifestPath)) continue;
    try {
      return { manifest: normalizeManifest(JSON.parse(readFileSync(manifestPath, 'utf8'))), source: manifestPath, fallback: false };
    } catch (err) {
      warnContextManifest(`failed to parse ${manifestPath}: ${err.message}; using hardcoded defaults`, logger);
      return { manifest: cloneDefaultManifest(), source: 'hardcoded-default', fallback: true, warning: err.message };
    }
  }

  warnContextManifest('context-manifest.json missing; using hardcoded defaults', logger);
  return { manifest: cloneDefaultManifest(), source: 'hardcoded-default', fallback: true, warning: 'missing' };
}

function normalizePromptClassification(classification) {
  const value = String(classification || '').trim().toLowerCase();
  if (['ui', 'apollo', 'chat'].includes(value)) return 'ui';
  if (['queued', 'queue', 'workflow', 'code', 'coding'].includes(value)) return 'queued';
  return 'queued';
}

function ruleAppliesToClassification(rule, classification) {
  const cls = normalizePromptClassification(classification);
  if (rule.loadPolicy === 'always_inject') return true;
  if (rule.loadPolicy === 'on_demand') return false;
  if (rule.classifications?.length) return rule.classifications.includes(cls);
  if (rule.loadPolicy === 'workflow_specific') return cls === 'queued';
  if (rule.loadPolicy === 'ui_specific') return cls === 'ui';
  return false;
}

function resolveManifestRuleFile(rule, globalContextDir, defaultsGlobalDir, coreContextDir, projectConfig = null) {
  const rel = rule.path.replace(/\\/g, '/').replace(/^(global|core)\//, '');
  if (rule.scope === 'global') {
    const userPath = globalContextDir ? join(globalContextDir, rel) : null;
    if (userPath && existsSync(userPath)) return { path: userPath, fileSource: 'custom' };
    const defaultPath = defaultsGlobalDir ? join(defaultsGlobalDir, rel) : null;
    if (defaultPath && existsSync(defaultPath)) return { path: defaultPath, fileSource: 'default' };
    return null;
  }
  return resolveCoreContextFile(projectConfig, coreContextDir, rel);
}

export function getContextManifestRulesForClassification(globalContextDir, defaultsGlobalDir, coreContextDir, classification = 'queued', options = {}) {
  const { manifest, source, fallback, warning } = loadContextManifest(globalContextDir, defaultsGlobalDir, options);
  const normalizedClassification = normalizePromptClassification(classification);
  const productDefaultsRelevant = normalizedClassification === 'ui'
    || /(?:product[-_ ]?defaults?|prompt[-_ ]?routing)/i.test(String(classification || ''));
  const rules = manifest.rules
    .filter((rule) => {
      if (rule.id === 'orbit-product-defaults' && !productDefaultsRelevant) return false;
      return ruleAppliesToClassification(rule, classification);
    })
    .map((rule) => ({ ...rule, resolved: resolveManifestRuleFile(rule, globalContextDir, defaultsGlobalDir, coreContextDir, options.projectConfig) }))
    .filter((rule) => rule.resolved);
  return { rules, manifestSource: source, manifestFallback: fallback, manifestWarning: warning || null };
}

export function buildManifestContextSection(globalContextDir, defaultsGlobalDir, coreContextDir, classification = 'queued', options = {}) {
  const { rules, manifestSource, manifestFallback, manifestWarning } = getContextManifestRulesForClassification(
    globalContextDir,
    defaultsGlobalDir,
    coreContextDir,
    classification,
    options,
  );
  if (rules.length === 0) return '';

  const normalizedClassification = normalizePromptClassification(classification);
  const inlineFileCap = Number.isFinite(Number(options.inlineFileCapBytes))
    ? Math.max(0, Number(options.inlineFileCapBytes))
    : MANIFEST_INLINE_FILE_CAP_BYTES;
  const inlineTotalBudget = Number.isFinite(Number(options.inlineTotalBudgetBytes))
    ? Math.max(0, Number(options.inlineTotalBudgetBytes))
    : MANIFEST_INLINE_TOTAL_BUDGET_BYTES;
  const pointerIndex = normalizedClassification === 'queued' && options.inlineAll !== true;
  const lines = [`## Orbit Context (${normalizedClassification})`];
  if (pointerIndex) {
    lines.push('Read the listed context files before starting work when they are relevant to the task. Files marked inline were explicitly opted in by the manifest and constrained by the inline byte budget.');
  }
  let inlineBytesUsed = 0;
  for (const rule of rules) {
    const title = filenameToTitle(rule.path.split('/').pop());
    if (pointerIndex) {
      lines.push(`### ${title}`);
      lines.push(`- Path: ${resolve(rule.resolved.path)}`);
      lines.push(`- Purpose: ${rule.description || rule.id || 'Context reference'}`);
      if (rule.inline !== true) continue;
    }
    let content = '';
    try {
      content = readFileSync(rule.resolved.path, 'utf8').trim();
    } catch {
      content = '_Error reading file._';
    }
    if (!content) continue;
    if (pointerIndex) {
      const contentBytes = Buffer.byteLength(content, 'utf8');
      if (contentBytes > inlineFileCap) {
        lines.push(`_Inline skipped: ${contentBytes} bytes exceeds ${inlineFileCap} byte per-file cap._`);
        continue;
      }
      if (inlineBytesUsed + contentBytes > inlineTotalBudget) {
        lines.push(`_Inline skipped: manifest inline budget exhausted (${inlineBytesUsed}/${inlineTotalBudget} bytes used)._`);
        continue;
      }
      inlineBytesUsed += contentBytes;
      lines.push('_Inline content:_');
    } else {
      lines.push(`### ${title}`);
    }
    lines.push(content);
  }

  if (lines.length === 1) return '';
  if (manifestFallback) {
    lines.push(`_Context manifest fallback active: ${manifestWarning || 'unknown'}._`);
  }
  return lines.join('\n\n');
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Convert a filename to a readable title.
 * tech-stack.md → "Tech Stack"
 * @param {string} filename
 * @returns {string}
 */
export function filenameToTitle(filename) {
  return basename(filename, extname(filename))
    .replace(/[-_]/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function isInsideContextDir(contextDir, targetPath) {
  const baseDir = resolve(contextDir);
  const rel = relative(baseDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function resolveContextFilePath(contextDir, name) {
  const rawName = String(name ?? '').trim();
  if (!rawName || rawName.includes('\0') || rawName.includes('..')) {
    return null;
  }

  const normalizedName = rawName.replace(/\.md$/i, '');
  const filePath = resolve(contextDir, `${normalizedName}.md`);
  if (!isInsideContextDir(contextDir, filePath)) {
    return null;
  }

  return filePath;
}

// ---------------------------------------------------------------------------
// Directory listing
// ---------------------------------------------------------------------------

/**
 * List markdown files in a directory with metadata.
 * Returns empty array if directory doesn't exist or can't be read.
 * @param {string} contextDir — absolute path to context directory
 * @param {{ recursive?: boolean, subdirectory?: string }} [options]
 * @returns {{ name: string, filename: string, title: string, sizeBytes: number, lastModified: string }[]}
 */
export function listContextFiles(contextDir, options = {}) {
  const recursive = options.recursive === true;
  const subdirectory = String(options.subdirectory ?? '').trim();
  if (subdirectory.includes('..') || subdirectory.includes('\0')) {
    return [];
  }

  const rootDir = resolve(contextDir);
  const targetDir = subdirectory ? resolve(rootDir, subdirectory) : rootDir;
  if (!isInsideContextDir(rootDir, targetDir)) {
    return [];
  }

  try {
    const files = [];
    const visit = (dir) => {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const entryPath = join(dir, entry.name);
        if (entry.isDirectory() && !isAsarPathSegment(entryPath)) {
          if (recursive) visit(entryPath);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.md')) {
          continue;
        }

        const relativePath = relative(rootDir, entryPath).split('\\').join('/');
        const stat = statSync(entryPath);
        files.push({
          name: relativePath.replace(/\.md$/i, ''),
          filename: relativePath,
          title: filenameToTitle(entry.name),
          sizeBytes: stat.size,
          lastModified: stat.mtime.toISOString(),
        });
      }
    };

    if (recursive) {
      visit(targetDir);
    } else {
      const entries = readdirSync(targetDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) {
          continue;
        }
        const entryPath = join(targetDir, entry.name);
        const relativePath = relative(rootDir, entryPath).split('\\').join('/');
        const stat = statSync(entryPath);
        files.push({
          name: relativePath.replace(/\.md$/i, ''),
          filename: relativePath,
          title: filenameToTitle(entry.name),
          sizeBytes: stat.size,
          lastModified: stat.mtime.toISOString(),
        });
      }
    }

    return files.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Single file access
// ---------------------------------------------------------------------------

/**
 * Read a single context file by name (without .md extension).
 * @param {string} contextDir
 * @param {string} name — e.g. "tech-stack"
 * @param {string} [globalContextDir]
 * @returns {{ content: string, title: string } | null}
 */
export function getContextFile(contextDir, name, globalContextDir) {
  const filePath = resolveContextFilePath(contextDir, name);
  if (!filePath) {
    return null;
  }
  const filename = `${String(name ?? '').trim().replace(/\.md$/i, '')}.md`;
  try {
    const content = readFileSync(filePath, 'utf8');
    const isCategorizedHandoff = /^handoffs[\\/]/i.test(name);
    const isHandoffFile = name !== 'handoff-default' && !isCategorizedHandoff && /handoff/i.test(name);
    if (isHandoffFile && globalContextDir) {
      try {
        const handoffDefaultPath = join(globalContextDir, 'handoff-default.md');
        const handoffDefaultContent = readFileSync(handoffDefaultPath, 'utf8');
        return {
          content: `<!-- ORBIT_AUTO_PREPENDED handoff-default -->\n<required-reading>\nThe following is the canonical handoff-default template. Read it\nin full before reading the rest of this file. The content below\nthese tags is project-specific handoff notes and may be\nincomplete; the conventions in handoff-default take precedence\nover anything in the project notes.\n</required-reading>\n\n${handoffDefaultContent}\n\n<!-- END ORBIT_AUTO_PREPENDED -->\n\n# Project-specific handoff notes follow\n\n${content}`,
          title: filenameToTitle(filename),
        };
      } catch {
        // Fall through to the original content when the shared handoff template is unavailable.
      }
    }
    return { content, title: filenameToTitle(filename) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Defaults-aware global context helpers
// ---------------------------------------------------------------------------

/**
 * List all global context files, merging core docs, installer defaults, and user overrides.
 * - Files present in multiple layers: user wins over default, default wins over core
 * - Files only in user dir: shown as fileSource='custom', hasDefault=false
 * - Files only in defaults: shown as fileSource='default', hasDefault=true
 * - Files only in core: shown as fileSource='core', hasDefault=false
 *
 * @param {string} globalContextDir — user's the canonical global context directory
 * @param {string} [defaultsGlobalDir] — installer defaults/global/
 * @param {string} [coreContextDir] — bundled read-only Orbit product docs
 * @returns {Array<{name,filename,title,sizeBytes,lastModified,fileSource,hasDefault}>}
 */
export function listGlobalFilesWithSource(globalContextDir, defaultsGlobalDir, coreContextDir, options = {}) {
  const manifestInfo = loadContextManifest(globalContextDir, defaultsGlobalDir);
  const manifestByName = new Map();
  for (const rule of manifestInfo.manifest.rules) {
    const name = rule.path.replace(/\\/g, '/').replace(/^(global|core)\//, '').replace(/\.md$/i, '');
    manifestByName.set(name, rule);
  }

  const withManifest = (file) => {
    const rule = manifestByName.get(file.name);
    const injectedFor = [];
    if (rule) {
      if (ruleAppliesToClassification(rule, 'queued')) injectedFor.push('queued');
      if (ruleAppliesToClassification(rule, 'ui')) injectedFor.push('ui');
    }
    const loadPolicy = rule?.loadPolicy || (file.fileSource === 'core' ? 'on_demand' : 'on_demand');
    return {
      ...file,
      loadPolicy,
      injectedFor,
      active: injectedFor.length > 0,
      searchable: file.fileSource === 'core' || file.fileSource === 'project_core' || loadPolicy === 'on_demand',
      readOnly: file.fileSource === 'core' || file.fileSource === 'default',
      contextRole: file.fileSource === 'core' || file.fileSource === 'project_core'
        ? 'searchable'
        : injectedFor.length > 0
          ? 'injected'
          : 'available',
      manifestDescription: rule?.description || '',
    };
  };

  const userMap = new Map();
  for (const f of listContextFiles(globalContextDir)) {
    userMap.set(f.name, { ...f, fileSource: 'custom', hasDefault: false });
  }
  const defaultMap = new Map();
  for (const f of listContextFiles(defaultsGlobalDir || '')) {
    defaultMap.set(f.name, { ...f, fileSource: 'default', hasDefault: true });
  }
  const coreMap = new Map();
  if (coreContextDir) {
    for (const f of listContextFiles(coreContextDir)) {
      if (!userMap.has(f.name) && !defaultMap.has(f.name)) {
        const resolvedCore = resolveCoreContextFile(options.projectConfig, coreContextDir, f.filename || f.name);
        if (resolvedCore?.fileSource === 'project_core') {
          try {
            const st = statSync(resolvedCore.path);
            coreMap.set(f.name, {
              ...f,
              sizeBytes: st.size,
              lastModified: st.mtime.toISOString(),
              fileSource: 'project_core',
              hasDefault: true,
              absolutePath: resolvedCore.path,
            });
          } catch {
            coreMap.set(f.name, { ...f, fileSource: 'core', hasDefault: false });
          }
        } else {
          coreMap.set(f.name, { ...f, fileSource: 'core', hasDefault: false });
        }
      }
    }
  }

  // Start with core, overlay defaults, then user overrides.
  const merged = new Map(coreMap);
  for (const [name, f] of defaultMap) {
    merged.set(name, f);
  }
  for (const [name, f] of userMap) {
    merged.set(name, { ...f, fileSource: 'custom', hasDefault: defaultMap.has(name) });
  }

  return Array.from(merged.values()).map(withManifest).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Get a single global context file, user file wins over installer default.
 * @param {string} globalContextDir
 * @param {string} [defaultsGlobalDir]
 * @param {string} [coreContextDir]
 * @param {string} name — filename without .md
 * @returns {{ content: string, title: string } | null}
 */
export function getGlobalContextFileResolved(globalContextDir, defaultsGlobalDir, coreContextDir, name, options = {}) {
  const resolvedCore = resolveCoreContextFile(options.projectConfig, coreContextDir, name);
  return getContextFile(globalContextDir, name)
    || (defaultsGlobalDir ? getContextFile(defaultsGlobalDir, name) : null)
    || (resolvedCore ? getContextFile(dirname(resolvedCore.path), basename(resolvedCore.path, '.md')) : null);
}

export function syncProjectCoreContextToDefaults(projectConfig, writtenPath, content, options = {}) {
  const logger = typeof options.logger === 'function' ? options.logger : null;
  try {
    const projectCoreDir = getProjectCoreContextDir(projectConfig);
    if (!projectCoreDir || !writtenPath) return { synced: false, reason: 'not_project_core' };
    const resolvedWrittenPath = resolve(writtenPath);
    if (!isInsideContextDir(projectCoreDir, resolvedWrittenPath)) return { synced: false, reason: 'not_project_core' };

    const rel = relative(resolve(projectCoreDir), resolvedWrittenPath).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || rel.includes('\0') || !rel.toLowerCase().endsWith('.md')) {
      return { synced: false, reason: 'not_project_core_markdown' };
    }
    if (rel.toLowerCase() === 'handoff-default.md') {
      return { synced: false, reason: 'canonical_handoff_default_excluded' };
    }

    const defaultsCoreDir = options.defaultsCoreDir || getDefaultsCoreDir();
    const defaultPath = resolve(defaultsCoreDir, rel);
    if (!isInsideContextDir(defaultsCoreDir, defaultPath) || !existsSync(defaultPath)) {
      return { synced: false, reason: 'no_default_counterpart' };
    }

    const nextContent = typeof content === 'string' ? content : readFileSync(resolvedWrittenPath, 'utf8');
    writeFileSync(defaultPath, nextContent, 'utf8');
    return { synced: true, path: defaultPath };
  } catch (err) {
    const message = `[context-core-sync] failed to sync ${writtenPath}: ${err.message}`;
    if (logger) logger(message);
    else console.warn(message);
    return { synced: false, reason: 'sync_failed', error: err.message };
  }
}

/**
 * Get just the installer-default version of a file (for "View default" button).
 * @param {string} defaultsGlobalDir
 * @param {string} name
 * @returns {{ content: string, title: string } | null}
 */
export function getDefaultContextFile(defaultsGlobalDir, name) {
  if (!defaultsGlobalDir) return null;
  return getContextFile(defaultsGlobalDir, name);
}

export function seedGlobalContextDefaults(globalContextDir, defaultsGlobalDir, { logger = null } = {}) {
  if (!globalContextDir || !defaultsGlobalDir || !existsSync(defaultsGlobalDir)) return [];
  const copied = [];
  try {
    mkdirSync(globalContextDir, { recursive: true });
  } catch (err) {
    throw new Error(`Unable to create global context directory ${globalContextDir}: ${err.message}`);
  }

  let entries;
  try {
    entries = readdirSync(defaultsGlobalDir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`Unable to read bundled global defaults from ${defaultsGlobalDir}: ${err.message}`);
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith('.md') && entry.name !== 'context-manifest.json') continue;
    const sourcePath = join(defaultsGlobalDir, entry.name);
    const destinationPath = join(globalContextDir, entry.name);
    if (existsSync(destinationPath)) continue;
    try {
      copyFileSync(sourcePath, destinationPath);
      copied.push(entry.name);
      if (typeof logger === 'function') logger(`[startup] seeded ${entry.name} into the canonical global context directory`);
    } catch (err) {
      throw new Error(`Unable to copy ${entry.name} into ${globalContextDir}: ${err.message}`);
    }
  }
  return copied;
}

// ---------------------------------------------------------------------------
// Section builder (internal)
// ---------------------------------------------------------------------------

// HOTPATH-007 — getAllContext concatenates every context .md synchronously.
// Without limits a single oversized file (or a large corpus) produces a payload
// that exceeds every model context window. These guards keep the merged document
// bounded: any single file over PER_FILE_INLINE_LIMIT is never inlined, and once
// total inlined content reaches TOTAL_PAYLOAD_CAP the remaining files are listed
// (not inlined). Skipped files are surfaced in a plain truncation notice so the
// agent can fetch them individually via orbit_get_context_file.
const PER_FILE_INLINE_LIMIT = 100 * 1024;  // 100 KB — max size of any single inlined file
const TOTAL_PAYLOAD_CAP     = 256 * 1024;  // 256 KB — max total inlined content across all sections

/**
 * Build a markdown section from all files in a directory.
 * @param {string} dir — absolute path to read from
 * @param {string} sectionHeading — e.g. "## Global Context"
 * @param {string} headingLevel — heading prefix for each file, e.g. "###"
 * @param {{used:number, skipped:Array}|null} [budget] — shared payload budget; when
 *        supplied, oversized files and files past the total cap are skipped and
 *        recorded in budget.skipped instead of being inlined.
 * @returns {string | null} — null if directory is empty/missing or nothing was inlined
 */
function buildContextSection(dir, sectionHeading, headingLevel = '###', budget = null) {
  const files = listContextFiles(dir);
  if (files.length === 0) return null;

  const lines = [sectionHeading];
  for (const file of files) {
    // Per-file size guard — never read or inline a file over the per-file limit.
    if (budget && file.sizeBytes > PER_FILE_INLINE_LIMIT) {
      budget.skipped.push({ name: file.name, sizeBytes: file.sizeBytes, reason: 'oversized' });
      continue;
    }
    const filePath = join(dir, file.filename);
    let content;
    try {
      content = readFileSync(filePath, 'utf8').trim();
    } catch {
      content = '_Error reading file._';
    }
    // Total-payload cap — once the cap is reached, list the file instead of inlining it.
    if (budget) {
      const contentBytes = Buffer.byteLength(content, 'utf8');
      if (budget.used + contentBytes > TOTAL_PAYLOAD_CAP) {
        budget.skipped.push({ name: file.name, sizeBytes: file.sizeBytes, reason: 'cap' });
        continue;
      }
      budget.used += contentBytes;
    }
    lines.push(`${headingLevel} ${file.title}`);
    lines.push(content);
  }
  if (lines.length === 1) return null; // heading only — every file was skipped
  return lines.join('\n\n');
}

/**
 * Build a markdown section from merged global + defaults files.
 * User files win; falls back to installer defaults for missing files.
 * @param {{used:number, skipped:Array}|null} [budget] — shared payload budget (see buildContextSection).
 */
function buildGlobalContextSection(globalContextDir, defaultsGlobalDir, sectionHeading, headingLevel = '###', budget = null) {
  const files = listGlobalFilesWithSource(globalContextDir, defaultsGlobalDir).filter((file) => file.active);
  if (files.length === 0) return null;

  const lines = [sectionHeading];
  for (const file of files) {
    // Per-file size guard — never read or inline a file over the per-file limit.
    if (budget && file.sizeBytes > PER_FILE_INLINE_LIMIT) {
      budget.skipped.push({ name: file.name, sizeBytes: file.sizeBytes, reason: 'oversized' });
      continue;
    }
    const dir = file.fileSource === 'custom' ? globalContextDir : defaultsGlobalDir;
    const filePath = join(dir, file.filename);
    let content;
    try {
      content = readFileSync(filePath, 'utf8').trim();
    } catch {
      content = '_Error reading file._';
    }
    // Total-payload cap — once the cap is reached, list the file instead of inlining it.
    if (budget) {
      const contentBytes = Buffer.byteLength(content, 'utf8');
      if (budget.used + contentBytes > TOTAL_PAYLOAD_CAP) {
        budget.skipped.push({ name: file.name, sizeBytes: file.sizeBytes, reason: 'cap' });
        continue;
      }
      budget.used += contentBytes;
    }
    lines.push(`${headingLevel} ${file.title}`);
    lines.push(content);
  }
  if (lines.length === 1) return null; // heading only — every file was skipped
  return lines.join('\n\n');
}

// ---------------------------------------------------------------------------
// Merged context (global + project)
// ---------------------------------------------------------------------------

/**
 * Build the full merged context document for a project.
 * Includes global context first, then project-specific context.
 *
 * @param {string} projectSlug
 * @param {object} projectConfig — project entry with defaults applied: { path, display_name, context_dir }
 * @param {string} globalContextDir — absolute path to the canonical global context directory
 * @param {string} [defaultsGlobalDir] — installer defaults/global/ for fallback
 * @returns {string} — full markdown document
 */
export function getAllContext(projectSlug, projectConfig, globalContextDir, defaultsGlobalDir, coreContextDir = null, options = {}) {
  const displayName = projectConfig?.display_name || projectSlug;
  const parts = [];

  // Shared payload budget — threaded through both section builders so the
  // per-file guard and total cap apply across global + project context together.
  const budget = { used: 0, skipped: [] };

  parts.push(`# Project Context — ${displayName}`);
  parts.push(`Generated: ${new Date().toISOString()}`);

  // ── Global context (user overrides + installer defaults) ──
  if (globalContextDir || defaultsGlobalDir) {
    const globalSection = buildManifestContextSection(
      globalContextDir || '',
      defaultsGlobalDir || '',
      coreContextDir || getCoreContextDir(),
      options.classification || 'queued',
      { logger: options.logger || null, projectConfig },
    ) || buildGlobalContextSection(globalContextDir || '', defaultsGlobalDir || '', '## Global Context', '###', budget);
    if (globalSection) parts.push('---', globalSection);
  }

  // ── Project context ──
  if (projectConfig) {
    const projectContextDir = join(projectConfig.path, projectConfig.context_dir);
    const projectSection = buildContextSection(projectContextDir, '## Project Context', '###', budget);
    if (projectSection) parts.push('---', projectSection);
  }

  // ── Truncation notice — list any files that were not inlined ──
  // Plain-language by design: the agent must be able to tell exactly what was
  // omitted and how to retrieve it. Never drop a large file silently.
  if (budget.skipped.length > 0) {
    const capKB     = Math.round(TOTAL_PAYLOAD_CAP / 1024);
    const perFileKB = Math.round(PER_FILE_INLINE_LIMIT / 1024);
    const noticeLines = [
      '## Context Files Not Shown',
      `${budget.skipped.length} context file(s) were not included above to keep this document within the ${capKB} KB payload cap (single files over ${perFileKB} KB are never inlined). Fetch any of them individually with the orbit_get_context_file tool:`,
      ...budget.skipped.map((f) => {
        const sizeKB = (f.sizeBytes / 1024).toFixed(1);
        const why = f.reason === 'oversized'
          ? `over the ${perFileKB} KB per-file limit`
          : `payload cap reached`;
        return `- \`${f.name}\` — ${sizeKB} KB (${why})`;
      }),
    ];
    parts.push('---', noticeLines.join('\n'));
  }

  if (parts.length === 2) {
    // Only header + generated line — no content
    parts.push('No context files found.');
  }

  return parts.join('\n\n');
}
