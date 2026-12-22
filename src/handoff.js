// ============================================================
// Orbit — Session Handoff Generation
// ============================================================
// Assembles a complete handoff document for pasting into
// a new Claude chat or Code session.
// After generation, optionally auto-updates the global
// user-profile via Gemini Flash diff.

import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync, statSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listContextFiles } from './context.js';
import { buildStatusForProject, parseCompletionEntries } from './parser.js';
import { sanitizeInteractiveChatContext } from './interactive-context-sanitizer.js';

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Read all files in a context directory and return a markdown section.
 * @param {string} dir
 * @returns {{ title: string, content: string }[]}
 */
function readContextFiles(dir) {
  const files = listContextFiles(dir);
  return files.map((file) => {
    let content;
    try {
      content = readFileSync(join(dir, file.filename), 'utf8').trim();
    } catch {
      content = '_Error reading file._';
    }
    return { title: file.title, content };
  });
}

// ---------------------------------------------------------------------------
// Handoff generator
// ---------------------------------------------------------------------------

function rejectUnsafeHandoffPart(value, label) {
  const raw = String(value ?? '').trim();
  if (!raw) return `${label} is required.`;
  if (raw.includes('..') || raw.includes('/') || raw.includes('\\')) {
    return `${label} cannot contain path traversal sequences or path separators.`;
  }
  return null;
}

function normalizeHandoffCategory(category) {
  const raw = String(category || '').trim();
  if (!raw) return null;
  const normalized = raw.toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(normalized)) return null;
  return normalized;
}

function getRegisteredHandoffProjects(appConfig) {
  const manifest = String(process.env.ORBIT_PROJECT_MANIFEST || '').trim();
  if (manifest) {
    try {
      const parsed = JSON.parse(manifest);
      const entries = Array.isArray(parsed)
        ? parsed.map((project) => [project.slug || project.project || project.name, project])
        : Object.entries(parsed);
      const projects = {};
      for (const [slug, project] of entries) {
        const safeSlug = String(slug || '').trim();
        if (!safeSlug || rejectUnsafeHandoffPart(safeSlug, 'project')) continue;
        const path = typeof project === 'string' ? project : project?.path;
        if (!path) continue;
        projects[safeSlug] = {
          ...(typeof project === 'object' && project ? project : {}),
          path,
        };
      }
      if (Object.keys(projects).length) return projects;
    } catch {
      // Fall back to the loaded Orbit config. The MCP server already builds it
      // from the registered project manifest used by the running environment.
    }
  }
  return appConfig.projects || {};
}

function resolveHandoffPath(project, category) {
  const contextDir = resolve(project.path, project.context_dir || 'context');
  const handoffsDir = resolve(contextDir, 'handoffs');
  const targetPath = resolve(handoffsDir, `${category}.md`);
  const rel = relative(handoffsDir, targetPath);
  if (rel.startsWith('..') || rel.includes(`..${sep}`) || resolve(targetPath) === resolve(handoffsDir)) {
    return { error: 'Resolved handoff path escaped the handoffs directory.' };
  }
  return { handoffsDir, targetPath };
}

function isValidHandoffMarkdown(content) {
  const text = String(content || '').trim();
  if (!text) return false;
  return /^#\s+\S.+$/m.test(text);
}

function writeFileAtomic(targetPath, content) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, content, 'utf8');
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* best effort cleanup */ }
    throw err;
  }
}

function listProjectHandoffs(projectSlug, project) {
  const safeProjectError = rejectUnsafeHandoffPart(projectSlug, 'project');
  if (safeProjectError) return [];
  const contextDir = resolve(project.path, project.context_dir || 'context');
  const handoffsDir = resolve(contextDir, 'handoffs');
  let entries;
  try {
    entries = readdirSync(handoffsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && !entry.name.includes('..'))
    .map((entry) => ({
      project: projectSlug,
      category: entry.name.slice(0, -3),
      path: join(handoffsDir, entry.name),
    }))
    .filter((item) => !rejectUnsafeHandoffPart(item.category, 'category'));
}

export function listCategorizedHandoffs(appConfig, projectSlug = null) {
  const projects = getRegisteredHandoffProjects(appConfig);
  if (projectSlug) {
    const safeProjectError = rejectUnsafeHandoffPart(projectSlug, 'project');
    if (safeProjectError) return { error: safeProjectError };
    const project = projects[projectSlug];
    if (!project) return { error: `Project '${projectSlug}' not found.` };
    return { handoffs: listProjectHandoffs(projectSlug, project) };
  }
  const handoffs = [];
  for (const [slug, project] of Object.entries(projects)) {
    handoffs.push(...listProjectHandoffs(slug, project));
  }
  return { handoffs };
}

export function readCategorizedHandoff(projectSlug, category, appConfig) {
  const rawCategory = String(category ?? '').trim();
  if (!rawCategory && !projectSlug) {
    return listCategorizedHandoffs(appConfig);
  }

  if (projectSlug) {
    const safeProjectError = rejectUnsafeHandoffPart(projectSlug, 'project');
    if (safeProjectError) return { error: safeProjectError };
  }

  if (!rawCategory) {
    return listCategorizedHandoffs(appConfig, projectSlug);
  }

  const safeCategoryError = rejectUnsafeHandoffPart(rawCategory, 'category');
  if (safeCategoryError) return { error: safeCategoryError };
  const normalizedCategory = normalizeHandoffCategory(rawCategory);
  if (!normalizedCategory) {
    return { error: `Invalid handoff category "${rawCategory}". Use lowercase letters, numbers, underscores, or hyphens.` };
  }

  const projects = getRegisteredHandoffProjects(appConfig);
  const readOne = (slug, project) => {
    const resolved = resolveHandoffPath(project, normalizedCategory);
    if (resolved.error) return { error: resolved.error };
    const { targetPath } = resolved;
    try {
      if (!existsSync(targetPath)) {
        const handoffDefaultResult = readHandoffDefault(project);
        if (!handoffDefaultResult.error) {
          const bootstrapHandoff = buildBootstrapHandoffReadText(slug, normalizedCategory, handoffDefaultResult.content);
          if (bootstrapHandoff) {
            return { project: slug, category: normalizedCategory, path: targetPath, handoff: bootstrapHandoff };
          }
        }
        return { error: `No handoff named '${normalizedCategory}' exists for project '${slug}'.` };
      }
      const stat = statSync(targetPath);
      if (!stat.isFile()) return { error: `Handoff path for '${normalizedCategory}' is not a file.` };
      if (stat.size === 0) return { error: `Handoff '${normalizedCategory}' for project '${slug}' is empty.` };
      const content = readFileSync(targetPath, 'utf8');
      if (!content.trim()) return { error: `Handoff '${normalizedCategory}' for project '${slug}' is empty.` };
      const handoffDefaultResult = readHandoffDefault(project);
      if (handoffDefaultResult.error) return { error: handoffDefaultResult.error };
      const displayName = project.display_name || slug;
      const refreshed = refreshHandoffDefaultForRead(
        content,
        handoffDefaultResult.content,
        `# ${displayName} Handoff - ${normalizedCategory}`,
        normalizedCategory,
      );
      if (refreshed.error) return { error: refreshed.error };
      if (!isValidHandoffMarkdown(refreshed.content)) {
        return { error: `System error: handoff '${normalizedCategory}' for project '${slug}' is not valid markdown.` };
      }
      return { project: slug, category: normalizedCategory, path: targetPath, handoff: refreshed.content };
    } catch (err) {
      if (err.code === 'EACCES' || err.code === 'EPERM') return { error: `Permission denied reading handoff '${normalizedCategory}' for project '${slug}'.` };
      return { error: `Could not read handoff '${normalizedCategory}' for project '${slug}': ${err.message}` };
    }
  };

  if (projectSlug) {
    const project = projects[projectSlug];
    if (!project) return { error: `Project '${projectSlug}' not found.` };
    return readOne(projectSlug, project);
  }

  const matches = [];
  for (const [slug, project] of Object.entries(projects)) {
    const listed = listProjectHandoffs(slug, project).find((item) => item.category === normalizedCategory);
    if (listed) matches.push({ slug, project });
  }
  if (matches.length === 1) return readOne(matches[0].slug, matches[0].project);
  if (matches.length > 1) {
    return {
      ambiguous: true,
      category: normalizedCategory,
      projects: matches.map((match) => match.slug),
      message: `Found handoffs named '${normalizedCategory}' in: ${matches.map((match) => match.slug).join(', ')} - which did you mean?`,
    };
  }
  const available = listCategorizedHandoffs(appConfig).handoffs || [];
  return {
    error: `No handoff named '${normalizedCategory}' was found in any registered project.`,
    handoffs: available,
  };
}

function extractRecentHandoffSections(content, maxSections = 2) {
  const text = String(content || '').trim();
  if (!text) return [];

  const headerRegex = /^#{2,3}\s+(?:Session Summary|History)\b[^\r\n]*$/gim;
  const matches = [...text.matchAll(headerRegex)];
  if (matches.length === 0) return [];

  const h2Regex = /^#{2,3}\s+/gim;
  return matches
    .map((match) => {
      const start = match.index;
      h2Regex.lastIndex = start + match[0].length;
      const next = h2Regex.exec(text);
      const end = next ? next.index : text.length;
      return text.slice(start, end).trim();
    })
    .filter(Boolean)
    .slice(0, maxSections);
}

export const HANDOFF_SESSION_DELIMITER_REGEX = /^#{2,3}\s+(?:Session Summary\b|Phase\s+\d+\s+close\b)[^\r\n]*/gmi;

const HANDOFF_ASSEMBLER_TIMESTAMP = '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z';
const HANDOFF_CURRENT_SESSION_REGEX = new RegExp(`^## Session Summary - ${HANDOFF_ASSEMBLER_TIMESTAMP}[ \\t]*$`, 'gm');
const HANDOFF_CURRENT_SESSION_LINE_REGEX = new RegExp(`^## Session Summary - ${HANDOFF_ASSEMBLER_TIMESTAMP}[ \\t]*$`);
const HANDOFF_HISTORICAL_SESSION_REGEX = new RegExp(`^### Session Summary - ${HANDOFF_ASSEMBLER_TIMESTAMP}[ \\t]*$`);
const HANDOFF_ASSEMBLER_TITLE_REGEX = /^# [^\r\n]+ Handoff - [a-z0-9][a-z0-9_-]*[ \t]*$/gm;
const HANDOFF_ASSEMBLER_TITLE_LIKE_REGEX = /^#[ \t]+[^\r\n]+[ \t]+Handoff[ \t]+-[^\r\n]*$/gm;
const HANDOFF_ASSEMBLER_DELIMITER_LIKE_REGEX = /^#{2,3}[ \t]+Session Summary[ \t]+-[^\r\n]*$/gmi;
const HANDOFF_SESSION_HEADING_REGEX = /^#{2,3}[ \t]+Session Summary\b[^\r\n]*$/gmi;
const HANDOFF_PREVIOUS_SESSIONS_REGEX = /^##[ \t]+Previous Sessions\b[^\r\n]*$/gmi;
const HANDOFF_DAMAGED_FILE_ERROR = "Orbit could not safely identify where this handoff's session history begins. Nothing was changed or removed.";

function cleanSessionBlockText(section) {
  let text = String(section || '').trim();
  text = text.replace(/\r?\n##\s+Previous Sessions\b[\s\S]*$/mi, '').trim();
  text = text.replace(/\r?\n_\s*No previous session summaries yet\.\s*_$/mi, '').trim();
  text = text.replace(/\r?\n-{3,}\s*$/m, '').trim();
  return text;
}

const HANDOFF_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function canonicalHandoffDefaultCandidates(options = {}) {
  const defaultsDir = Object.prototype.hasOwnProperty.call(options, 'defaultsDir')
    ? options.defaultsDir
    : process.env.ORBIT_DEFAULTS_DIR;
  const repoRoot = options.repoRoot || HANDOFF_REPO_ROOT;
  const resourcesPath = Object.prototype.hasOwnProperty.call(options, 'resourcesPath')
    ? options.resourcesPath
    : process.resourcesPath;
  const candidates = [];

  if (defaultsDir) candidates.push(join(defaultsDir, 'core', 'handoff-default.md'));
  candidates.push(join(repoRoot, 'defaults', 'core', 'handoff-default.md'));
  if (resourcesPath) {
    candidates.push(join(resourcesPath, 'defaults', 'core', 'handoff-default.md'));
    candidates.push(join(resourcesPath, 'core-context', 'handoff-default.md'));
  }

  return candidates;
}

export function resolveCanonicalHandoffDefaultPath(options = {}) {
  const pathExists = typeof options.exists === 'function' ? options.exists : existsSync;
  const candidates = canonicalHandoffDefaultCandidates(options);
  return candidates.find(candidate => pathExists(candidate)) || null;
}

const HANDOFF_DEFAULT_SESSION_SUMMARY_PATTERN = /^#{2,3}\s+Session Summary\s+-\s+\d{4}-\d{2}-\d{2}T/m;
const INHERITED_HANDOFF_UPDATE_WARNING = "This project uses Orbit's shared handoff rules. Changing the shared rules would affect every project. Choose whether to give this project its own rules or update the shared rules for all projects.";
const SHARED_HANDOFF_CONFIRMATION_WARNING = 'This will change the handoff rules for every project on this machine. Confirm to continue.';

function normalizedHandoffDefaultContent(content) {
  const normalized = String(content || '').trim();
  if (!normalized) {
    return { error: 'Handoff rules content is required.' };
  }
  if (HANDOFF_DEFAULT_SESSION_SUMMARY_PATTERN.test(normalized)) {
    return { error: 'Handoff rules cannot contain Session Summary blocks. Pass only the standing handoff rules.' };
  }
  return { content: normalized };
}

function pathsMatch(left, right) {
  if (!left || !right) return false;
  const comparisonPath = (value) => {
    try {
      return realpathSync.native(value);
    } catch {
      try {
        return join(realpathSync.native(dirname(value)), basename(value));
      } catch {
        return resolve(value);
      }
    }
  };
  const leftPath = comparisonPath(left);
  const rightPath = comparisonPath(right);
  return process.platform === 'win32'
    ? leftPath.toLowerCase() === rightPath.toLowerCase()
    : leftPath === rightPath;
}

export function updateProjectHandoffDefault(project, content, options = {}) {
  if (project?.handoffDefaultMode !== 'override') {
    return { error: INHERITED_HANDOFF_UPDATE_WARNING };
  }
  if (!project?.path) {
    return { error: 'This project does not have a valid location for its own handoff rules.' };
  }

  const normalized = normalizedHandoffDefaultContent(content);
  if (normalized.error) return normalized;

  const contextDir = join(resolve(project.path), project.context_dir || 'context');
  const defaultPath = join(contextDir, 'handoff-default.md');
  const sharedCandidates = canonicalHandoffDefaultCandidates(options.resolverOptions || {});
  if (sharedCandidates.some(candidate => pathsMatch(defaultPath, candidate))) {
    return { error: 'This project must use a project-specific location for its own handoff rules.' };
  }

  try {
    mkdirSync(contextDir, { recursive: true });
    writeFileSync(defaultPath, `${normalized.content}\n`, 'utf8');
  } catch {
    return { error: "Orbit couldn't update this project's handoff rules." };
  }

  return { path: defaultPath, length: normalized.content.length };
}

export function updateSharedHandoffDefault(content, options = {}) {
  if (options.confirm !== true) {
    return { error: SHARED_HANDOFF_CONFIRMATION_WARNING };
  }

  const normalized = normalizedHandoffDefaultContent(content);
  if (normalized.error) return normalized;

  const defaultPath = resolveCanonicalHandoffDefaultPath(options.resolverOptions || {});
  if (!defaultPath) {
    return { error: "Orbit couldn't locate the shared handoff rules." };
  }

  try {
    writeFileSync(defaultPath, `${normalized.content}\n`, 'utf8');
  } catch {
    return { error: "Orbit couldn't update the shared handoff rules." };
  }

  return { path: defaultPath, length: normalized.content.length };
}

export function readHandoffDefault(project) {
  const mode = project?.handoffDefaultMode;
  if (mode !== undefined && mode !== null && mode !== 'inherit' && mode !== 'override') {
    return { error: 'Project handoffDefaultMode must be "inherit" or "override".' };
  }

  const source = mode === 'override' ? 'project' : 'defaults';
  const defaultPath = source === 'project'
    ? join(resolve(project?.path || ''), project?.context_dir || 'context', 'handoff-default.md')
    : resolveCanonicalHandoffDefaultPath();
  if (!defaultPath) {
    return { error: 'Could not resolve canonical handoff default from Orbit defaults or packaged resources.' };
  }

  try {
    const content = readFileSync(defaultPath, 'utf8').trim();
    if (!content) {
      return { error: `handoff-default.md at ${defaultPath} is empty.` };
    }
    return { content, source, path: defaultPath };
  } catch (err) {
    return { error: `Could not read handoff-default.md at ${defaultPath}: ${err.message}` };
  }
}

function regexMatches(regex, text) {
  regex.lastIndex = 0;
  return [...text.matchAll(regex)];
}

function parseAssembledHandoffStructure(content, expectedTitle = null) {
  const text = String(content || '').replace(/\r\n/g, '\n');
  const normExpectedTitle = expectedTitle ? expectedTitle.replace(/\r\n/g, '\n') : null;
  const titleMatches = regexMatches(HANDOFF_ASSEMBLER_TITLE_REGEX, text);
  const titleLikeMatches = regexMatches(HANDOFF_ASSEMBLER_TITLE_LIKE_REGEX, text);
  const delimiterLikeMatches = regexMatches(HANDOFF_ASSEMBLER_DELIMITER_LIKE_REGEX, text);
  if (!titleLikeMatches.length && !delimiterLikeMatches.length) {
    return { handCreated: true };
  }

  const currentSessionMatches = regexMatches(HANDOFF_CURRENT_SESSION_REGEX, text);
  if (currentSessionMatches.length !== 1 || titleMatches.length !== 1) {
    return { error: HANDOFF_DAMAGED_FILE_ERROR };
  }

  const currentSession = currentSessionMatches[0];
  const titleStart = titleMatches[0].index;
  const titleMatchStr = titleMatches[0][0].trimEnd();
  const expected = (normExpectedTitle || titleMatchStr).trimEnd();

  if (currentSession.index <= titleStart) {
    return { error: HANDOFF_DAMAGED_FILE_ERROR };
  }

  const titleLine = text.slice(titleStart, titleStart + titleMatchStr.length).trimEnd();
  if (titleLine !== expected) {
    return { error: HANDOFF_DAMAGED_FILE_ERROR };
  }

  const previousSessions = regexMatches(HANDOFF_PREVIOUS_SESSIONS_REGEX, text);
  if (previousSessions.some(match => match.index < currentSession.index)) {
    return { error: HANDOFF_DAMAGED_FILE_ERROR };
  }

  const suffix = text.slice(titleStart);
  const sessionHeadings = regexMatches(/^##\s+Session Summary\b[^\r\n]*/gm, suffix);
  if (sessionHeadings.length > 1) {
    return { error: HANDOFF_DAMAGED_FILE_ERROR };
  }

  const embeddedPrefix = text.slice(0, titleStart);
  const separator = embeddedPrefix.match(/[ \t]*(?:\n[ \t]*)+$/)?.[0] || '';
  const embeddedDefault = embeddedPrefix.slice(0, embeddedPrefix.length - separator.length);
  return {
    handCreated: false,
    firstSession: currentSession.index,
    titleStart,
    suffix,
    separator,
    embeddedDefault,
  };
}

function refreshHandoffDefaultForRead(content, handoffDefault, expectedTitle, category) {
  const text = String(content || '');
  const structure = parseAssembledHandoffStructure(text, expectedTitle);
  if (structure.error) return structure;

  if (structure.handCreated) {
    return { content: `${handoffDefault}\n\n${text}` };
  }
  if (structure.embeddedDefault === handoffDefault) {
    return { content: text };
  }

  console.log(`[handoff] refreshed stale default in ${category} (${structure.embeddedDefault.length} chars replaced)`);
  const separator = structure.separator || '\n\n';
  return { content: `${handoffDefault}${separator}${structure.suffix}` };
}

export function buildBootstrapHandoffReadText(projectSlug, category, handoffDefault) {
  const defaultText = String(handoffDefault || '').trim();
  if (!defaultText) return '';

  return [
    `# Session Handoff — ${projectSlug} (${category})`,
    '_No session history yet. Starting from the project default._',
    '---',
    defaultText,
  ].join('\n\n').trim();
}

function findSessionBlocks(content) {
  const text = String(content || '').trim();
  if (!text) return [];

  let searchPos = 0;
  HANDOFF_ASSEMBLER_TITLE_REGEX.lastIndex = 0;
  const titleMatch = HANDOFF_ASSEMBLER_TITLE_REGEX.exec(text);
  if (titleMatch) {
    searchPos = titleMatch.index + titleMatch[0].length;
  }

  const searchText = text.slice(searchPos);
  HANDOFF_SESSION_DELIMITER_REGEX.lastIndex = 0;
  const matches = [...searchText.matchAll(HANDOFF_SESSION_DELIMITER_REGEX)];
  if (!matches.length) return [];

  return matches
    .map((match, index) => {
      const start = searchPos + match.index;
      const end = index + 1 < matches.length ? searchPos + matches[index + 1].index : text.length;
      return {
        heading: match[0],
        start,
        end,
        text: cleanSessionBlockText(text.slice(start, end)),
      };
    })
    .filter((block) => block.text);
}

function extractSessionBody(section) {
  return String(section || '')
    .replace(/^#{2,3}\s+Session Summary\s+-\s+[^\r\n]+(?:\r?\n)?/, '')
    .trim();
}

function validateHandoffHeaderStructure(content, handoffDefault, expectedTitle = null) {
  const text = String(content || '');
  if (!text.trim()) return { error: 'Existing handoff file is empty.' };
  if (!String(handoffDefault || '').trim()) return { error: 'Handoff rules content is required.' };

  const structure = parseAssembledHandoffStructure(text, expectedTitle);
  if (structure.error || structure.handCreated) {
    return { error: HANDOFF_DAMAGED_FILE_ERROR };
  }
  return { firstSession: structure.firstSession };
}

export function parseCategorizedHandoffSessions(content, handoffDefault, expectedTitle = null) {
  const text = String(content || '').trim();
  if (!text) return { sessions: [] };

  const headerCheck = validateHandoffHeaderStructure(text, handoffDefault, expectedTitle);
  if (headerCheck.error) return headerCheck;

  const sessions = findSessionBlocks(text);
  if (!sessions.length) {
    return { error: 'Existing handoff file is malformed: no valid Session Summary delimiters found.' };
  }
  return { sessions };
}

export function selectPreviousHandoffSession(existingContent, handoffDefault, nextCurrentSection, expectedTitle = null, opts = {}) {
  const force = !!(opts && opts.force);
  const text = String(existingContent || '').replace(/\r\n/g, '\n').trim();
  if (!text) return { previousSections: [] };

  const normHandoffDefault = String(handoffDefault || '').replace(/\r\n/g, '\n');
  const normCurrentSection = String(nextCurrentSection || '').replace(/\r\n/g, '\n');

  if (!force) {
    const headerCheck = validateHandoffHeaderStructure(text, normHandoffDefault, expectedTitle);
    if (headerCheck.error) return headerCheck;
  }

  const sessions = findSessionBlocks(text);
  if (!sessions.length) {
    if (force) {
      return { error: 'Orbit could not locate any Session Summary headings in the existing handoff file. Refusing forced write to prevent data loss. Expected "## Session Summary" or "### Session Summary" headings.' };
    }
    return { error: 'Existing handoff file is malformed: no valid Session Summary delimiters found.' };
  }

  const nextBody = extractSessionBody(normCurrentSection);
  const [existingCurrent, ...existingPrevious] = sessions;
  if (existingCurrent && extractSessionBody(existingCurrent.text) === nextBody) {
    return {
      currentSection: existingCurrent.text,
      previousSections: existingPrevious.map((s) => s.text),
    };
  }

  return { previousSections: sessions.map((s) => s.text) };
}

function demoteHandoffSectionHeading(section) {
  return String(section || '')
    .replace(/^##\s+/m, '### ');
}

function indentHandoffContent(content) {
  return String(content || '')
    .split(/\r?\n/)
    .map((line) => `    ${line}`)
    .join('\n');
}

function buildCurrentSessionSummaryBody(projectSlug, appConfig) {
  const project = appConfig.projects?.[projectSlug];
  const displayName = project?.display_name || projectSlug;
  const status = buildStatusForProject(projectSlug, project);
  const recentEntries = parseCompletionEntries(join(project.path, project.completion_log), 3);

  const lines = [];
  lines.push(`## Session Summary - ${new Date().toISOString()}`);
  lines.push('');
  lines.push(`Project: ${displayName}`);
  lines.push(`Current queue state: ${status.current_prompt ? `Active prompt #${status.current_prompt.number} - ${status.current_prompt.description}` : 'No active prompt in queue'}`);
  lines.push(`Last shipped prompt: ${status.last_completed ? `#${status.last_completed.number} - ${status.last_completed.description}${status.last_completed.commit ? ` (${status.last_completed.commit})` : ''}` : 'None'}`);
  lines.push(`Code status: ${status.code_status}`);
  lines.push(`Prompts shipped this session: ${status.prompts_completed_this_session}`);

  lines.push('');
  lines.push('Key decisions / changes made this session:');
  if (recentEntries.length > 0) {
    for (const entry of recentEntries) {
      const commit = entry.commit ? ` (${entry.commit})` : '';
      lines.push(`- #${entry.number} - ${entry.description}${commit}`);
    }
  } else {
    lines.push('- No recent completions were detected in the active completion log.');
  }

  lines.push('');
  lines.push("Active items / what's next:");
  if (status.current_prompt) {
    lines.push(`- Continue with prompt #${status.current_prompt.number}.`);
  } else {
    lines.push('- Pick up from the latest shipped prompt or queue the next prompt when ready.');
  }
  lines.push('- Review the previous sessions below before making further changes.');

  return lines.join('\n');
}

function buildCurrentSessionSummary(projectSlug, appConfig, content = undefined) {
  const lines = [`## Session Summary - ${new Date().toISOString()}`, ''];
  if (content !== undefined) {
    lines.push(indentHandoffContent(content.trim()));
    return lines.join('\n');
  }

  lines.push('[Auto-generated — AI content preferred]');
  lines.push('');
  lines.push(buildCurrentSessionSummaryBody(projectSlug, appConfig));
  return lines.join('\n');
}

function buildPreviousSessionsSection(previousSections) {
  const lines = ['## Previous Sessions', ''];
  if (!previousSections.length) {
    lines.push('_No previous session summaries yet._');
    return lines.join('\n');
  }

  previousSections.forEach((section, index) => {
    if (index > 0) {
      lines.push('');
      lines.push('---');
      lines.push('');
    }
    lines.push(demoteHandoffSectionHeading(section));
  });

  return lines.join('\n');
}

export function updateCategorizedHandoff(projectSlug, category, contentOrAppConfig, maybeAppConfig, opts) {
  let content = undefined;
  let appConfig = maybeAppConfig;
  if (maybeAppConfig === undefined && contentOrAppConfig && typeof contentOrAppConfig === 'object' && !Array.isArray(contentOrAppConfig) && contentOrAppConfig.projects) {
    appConfig = contentOrAppConfig;
  } else {
    content = contentOrAppConfig;
  }
  const force = !!(opts && opts.force);

  const safeProjectError = rejectUnsafeHandoffPart(projectSlug, 'project');
  if (safeProjectError) {
    return { error: safeProjectError };
  }

  const rawCategory = String(category ?? '').trim();
  if (!rawCategory) {
    return {
      needsInput: true,
      question: 'What handoff category is this chat? (e.g. apollo, memtrace, general)',
    };
  }

  const safeCategoryError = rejectUnsafeHandoffPart(rawCategory, 'category');
  if (safeCategoryError) {
    return { error: safeCategoryError };
  }

  const normalizedCategory = normalizeHandoffCategory(rawCategory);
  if (!normalizedCategory) {
    return {
      error: `Invalid handoff category "${rawCategory}". Use lowercase letters, numbers, underscores, or hyphens.`,
    };
  }

  const project = appConfig.projects?.[projectSlug];
  if (!project) {
    return { error: `Project '${projectSlug}' not found.` };
  }

  const resolved = resolveHandoffPath(project, normalizedCategory);
  if (resolved.error) return { error: resolved.error };
  const { handoffsDir, targetPath } = resolved;
  try {
    mkdirSync(handoffsDir, { recursive: true });
  } catch (err) {
    return { error: `Could not create handoffs directory: ${err.message}` };
  }

  const displayName = project.display_name || projectSlug;
  const existedAtRead = existsSync(targetPath);
  let initialContent = '';
  let initialStat = null;

  if (existedAtRead) {
    try {
      initialContent = readFileSync(targetPath, 'utf8');
      initialStat = statSync(targetPath);
    } catch (err) {
      return { error: `Could not read existing handoff file: ${err.message}` };
    }
  }

  const eol = (initialContent && initialContent.includes('\r\n')) ? '\r\n' : '\n';
  const normInitialContent = String(initialContent || '').replace(/\r\n/g, '\n');

  const hasChatContent = content !== undefined && content !== null && String(content).trim() !== '';
  if (!hasChatContent) {
    return { error: 'Handoff content is required. Auto-generated session summaries are disabled.' };
  }
  const handoffDefaultResult = readHandoffDefault(project);
  if (handoffDefaultResult.error) return { error: handoffDefaultResult.error };

  const handoffDefault = handoffDefaultResult.content;
  const normHandoffDefault = String(handoffDefault || '').replace(/\r\n/g, '\n');

  const draftedCurrentSection = buildCurrentSessionSummary(projectSlug, appConfig, String(content).trim());
  const expectedTitle = `# ${displayName} Handoff - ${normalizedCategory}`;

  const preserved = selectPreviousHandoffSession(normInitialContent, normHandoffDefault, draftedCurrentSection, expectedTitle, { force });
  if (preserved.error) return { error: preserved.error };

  const currentSection = preserved.currentSection || draftedCurrentSection;
  const previousSections = preserved.previousSections || [];

  const preservedSummaries = previousSections.length;
  if (existedAtRead && normInitialContent.trim().length > 100 && preservedSummaries === 0 && !preserved.currentSection) {
    return { error: 'Refusing write: zero session summaries were identified in a non-empty handoff file. No files were modified.' };
  }

  const nextParts = [
    normHandoffDefault,
    expectedTitle,
    currentSection,
    buildPreviousSessionsSection(previousSections),
  ].filter(Boolean);

  let nextContent = `${nextParts.join('\n\n').trim()}\n`;

  if (eol === '\r\n') {
    nextContent = nextContent.replace(/\r?\n/g, '\r\n');
  }

  try {
    const existsBeforeWrite = existsSync(targetPath);
    if (existsBeforeWrite !== existedAtRead) {
      return { error: `Conflict detected while updating ${targetPath}. The file changed before write; no handoff was written.` };
    }
    if (existsBeforeWrite) {
      const currentStat = statSync(targetPath);
      const currentContent = readFileSync(targetPath, 'utf8');
      if (
        currentContent !== initialContent ||
        currentStat.mtimeMs !== initialStat.mtimeMs ||
        currentStat.size !== initialStat.size
      ) {
        return { error: `Conflict detected while updating ${targetPath}. The file changed before write; no handoff was written.` };
      }
    }

    writeFileAtomic(targetPath, nextContent);
  } catch (err) {
    return { error: `Could not write handoff file: ${err.message}` };
  }

  return {
    category: normalizedCategory,
    path: targetPath,
    preservedSummaries,
    handoff: nextContent,
  };
}

/**
 * Generate a session handoff document for a project.
 *
 * @param {string} projectSlug
 * @param {object} appConfig — { projects, globalContextDir }
 * @returns {string} — full markdown handoff document
 */
export function generateHandoff(projectSlug, appConfig, opts = {}) {
  const project = appConfig.projects?.[projectSlug];
  if (!project) {
    return `# Handoff Error\n\nProject '${projectSlug}' not found.`;
  }

  const target = String(opts?.target || opts?.mode || 'coding-agent').toLowerCase();
  const isInteractiveChat = target === 'interactive-chat' || target === 'apollo';
  const displayName = project.display_name || projectSlug;
  const globalContextDir = appConfig.globalContextDir;
  const parts = [];

  // ── Title + Mandatory Instruction Block ──
  parts.push(isInteractiveChat ? `# ORBIT CHAT HANDOFF` : `# ORBIT SESSION HANDOFF`);
  if (!isInteractiveChat) {
    parts.push(`> You are receiving this from orbit_handoff. Read every word before responding.`);
  }
  parts.push(`Generated: ${new Date().toISOString()}\nProject: ${displayName}`);

  if (!isInteractiveChat) {
    parts.push(`## MANDATORY FIRST ACTIONS
Before doing anything else in this session, call these tools in order:
1. \`orbit_get_context_file\` with name="orbit-workflow" and project="orbit" — this contains all prompt formatting rules, complexity routing, communication style, and tool usage conventions. Read it fully.
2. \`orbit_status\` (no project param) — get current live state across all projects
3. \`orbit_get_completions\` with project="orbit" count=5 — confirm latest shipped prompts

Do not respond to the user until you have called all three. If any tool call fails, say so explicitly.

## CRITICAL RULE — SHIP STATUS
NEVER make any claim about what has or hasn't shipped based on conversation context.
Before saying "X hasn't shipped yet", "that's why Y is broken", or answering "has X shipped?":
→ Call orbit_get_completions first. Always. No exceptions.
Conversation context is stale. The completion log is the only truth.

When a user reports a bug or unexpected behavior:
→ First action: call orbit_status + orbit_get_completions to see what's actually running and shipped.
→ Do not reason from memory or conversation history about ship state.`);

    parts.push(`## RULES FOR THIS SESSION
- Never write a text handoff summary. If asked to "do a handoff" or "prepare context for next chat", call \`orbit_handoff\` with project="orbit". Never generate one manually.
- Never claim a prompt is queued or shipped without checking orbit_get_completions or orbit_status first
- Never queue a prompt in the same response as drafting it — always wait for explicit user approval in a separate message
- Never use the user's first name
- Use the injected current time for any timestamp reference; never shell out to fetch it.
- No positive wrap-ups, motivational closings, or suggestions to rest/end session`);

    // ── Orbit Integration Instructions ──
    parts.push('---');
    parts.push('## Orbit Integration');
    parts.push(
      `Before responding to any message, call the **orbit_status** tool with project \`"${projectSlug}"\` ` +
      `to check current Code session status. Use **orbit_get_context** to pull project knowledge. ` +
      `Never ask the user what Code did — check Orbit instead.\n\n` +
      `To send a prompt to Code: draft it, show the user, and on approval call ` +
      `**orbit_queue_prompt** with project \`"${projectSlug}"\` and the prompt content.`,
    );
  }

  // ── Global Context ──
  const globalFiles = globalContextDir ? readContextFiles(globalContextDir) : [];
  if (globalFiles.length > 0) {
    parts.push('---');
    parts.push('## Global Context');
    for (const { title, content } of globalFiles) {
      const safeContent = isInteractiveChat ? sanitizeInteractiveChatContext(content) : content;
      if (safeContent) parts.push(`### ${title}\n\n${safeContent}`);
    }
  }

  // ── Project Context ──
  const projectContextDir = join(project.path, project.context_dir);
  const projectFiles = readContextFiles(projectContextDir);
  if (projectFiles.length > 0) {
    parts.push('---');
    parts.push('## Project Context');
    for (const { title, content } of projectFiles) {
      const safeContent = isInteractiveChat ? sanitizeInteractiveChatContext(content) : content;
      if (safeContent) parts.push(`### ${title}\n\n${safeContent}`);
    }
  }

  // ── Current Status ──
  parts.push('---');
  parts.push('## Current Status');

  const status = buildStatusForProject(projectSlug, project);
  const cp = status.current_prompt;
  const lc = status.last_completed;

  const statusLines = [
    `**Current prompt:** ${cp ? `#${cp.number} — ${cp.description}` : '_None detected_'}`,
    `**Last shipped:** ${lc ? `#${lc.number} — ${lc.description}${lc.commit ? ` (\`${lc.commit}\`)` : ''}` : '_None_'}`,
    `**Code status:** ${status.code_status}`,
    `**Prompts shipped this session:** ${status.prompts_completed_this_session}`,
  ];
  parts.push(statusLines.join('\n'));

  // ── Recent Completions ──
  const logPath = join(project.path, project.completion_log);
  const recentEntries = parseCompletionEntries(logPath, 5);

  if (recentEntries.length > 0) {
    parts.push('---');
    parts.push('## Recent Completions');
    const lines = recentEntries.map((e) => {
      const icon = e.status?.includes('✅') ? '✅'
        : e.status?.includes('⚠️') ? '⚠️'
        : e.status?.includes('❌') ? '❌'
        : '';
      const dateStr = e.date ? ` | ${e.date}` : '';
      const commitStr = e.commit ? ` | \`${e.commit}\`` : '';
      return `- **#${e.number}** — ${e.description}${dateStr}${commitStr}${icon ? ` ${icon}` : ''}`;
    });
    parts.push(lines.join('\n'));
  }

  parts.push('---');

  return parts.join('\n\n');
}
