import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { getGlobalContextDir, getProject, loadConfig } from './config.js';
import { ORBIT_SCRATCH_CONTRACT } from './scratch-conventions.js';
import { renderPromptContract } from './prompt-contract.js';
import { CLAUDE_PROJECT_MCP_MANAGED_FILENAME } from './claude-project-mcp-config.js';
import {
  ORBIT_SCAFFOLD_WRITTEN_PATHS,
  PROJECT_RULES_BEGIN,
  PROJECT_RULES_END,
  PROJECT_RULES_SECTION_HEADING,
  PROJECT_RULES_SOURCE_PATH,
  PROJECT_WIKI_SECTION,
  AGENT_WORK_SECTION,
  AGENT_ACTIVITY_LINE,
  RUN_CONTRACT_PRECEDENCE_SECTION,
  buildRuleContractMarker,
} from './project-rule-file-contract.js';

export const REGENERABLE_PROJECT_PATHS = Object.freeze([
  ...ORBIT_SCAFFOLD_WRITTEN_PATHS,
  CLAUDE_PROJECT_MCP_MANAGED_FILENAME.replace(/\\/g, '/'),
]);

const PROJECT_CONTEXT_LIMIT = 4000;
const GLOBAL_CONTEXT_LIMIT = 2000;
// `rules.md` is deliberately absent: it is the durable project-rule source and
// is embedded verbatim and untruncated in its own section, not sampled here.
const PREFERRED_PROJECT_CONTEXT = [
  'tech-stack.md',
  'conventions.md',
  'workflow.md',
  'workflow-notes.md',
  'project.md',
  'readme.md',
];
const GLOBAL_CONTEXT_FILES = ['conventions.md', 'workflow.md'];
const PROJECT_RULES_FILE_NAME = PROJECT_RULES_SOURCE_PATH.split('/').pop();
const PROJECT_CONVENTIONS_FILE_NAME = 'conventions.md';
const ORBIT_PACKAGE_NAME = 'orbit';
const ORBIT_PROCESS_SAFETY = '## ORBIT PROCESS SAFETY\nNever run `npm start`, `npm run start`, or otherwise restart Orbit from an agent session. Restarting kills the operator\'s running Orbit instance and every in-flight agent. For verification, use the Electron test runner (`node scripts/run-electron-node-test.mjs <suite>`) or diagnostics supported by the already-running instance; do not launch a second Orbit process.';

function _asNonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function _appendLimitedSection(parts, title, content, limitState) {
  if (!content) return;
  const normalized = String(content).trim();
  if (!normalized) return;
  if (limitState.remaining <= 0) {
    parts.push(
      `### ${title}\n> ${normalized.length} characters omitted by the context sampling budget; `
      + `open the complete ${title} context file or use \`orbit_code_search\`.`,
    );
    return;
  }
  const chunk = normalized.slice(0, limitState.remaining).trimEnd();
  limitState.remaining -= chunk.length;
  const omitted = normalized.length - chunk.length;
  const notice = omitted > 0
    ? `\n\n> ${omitted} more characters are available in the complete ${title} context file or via \`orbit_code_search\`.`
    : '';
  parts.push(`### ${title}\n${chunk}${notice}`);
}

function _readContextFile(contextDir, name) {
  const filePath = join(contextDir, name);
  try {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) return '';
    return readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
}

function _readContextFiles(contextDir, names, limit) {
  const parts = [];
  const limitState = { remaining: limit };
  for (const name of names) {
    const filePath = join(contextDir, name);
    try {
      if (!existsSync(filePath) || !statSync(filePath).isFile()) continue;
      _appendLimitedSection(parts, basename(name), readFileSync(filePath, 'utf8'), limitState);
    } catch { /* ignore unreadable context files */ }
  }
  return parts.join('\n\n');
}

function _isOrbitSourceRepo(projectPath) {
  const packagePath = join(projectPath, 'package.json');
  const testRunnerPath = join(projectPath, 'scripts', 'run-electron-node-test.mjs');
  try {
    if (!existsSync(packagePath) || !statSync(packagePath).isFile()) return false;
    if (!existsSync(testRunnerPath) || !statSync(testRunnerPath).isFile()) return false;
    const packageJson = JSON.parse(readFileSync(packagePath, 'utf8'));
    return packageJson?.name === ORBIT_PACKAGE_NAME;
  } catch {
    return false;
  }
}

function _readProjectContextFiles(contextDir, names, limit) {
  const parts = [];
  const limitState = { remaining: limit };
  for (const name of names) {
    const content = _readContextFile(contextDir, name);
    if (!content) continue;
    if (name.toLowerCase() === PROJECT_CONVENTIONS_FILE_NAME) {
      // Project conventions are standing instructions, not optional context.
      // Embed the complete current file even when earlier sampled files have
      // exhausted the general project-context budget.
      parts.push(`### ${basename(name)}\n${content}`);
    } else {
      _appendLimitedSection(parts, basename(name), content, limitState);
    }
  }
  return parts.join('\n\n');
}

function _withoutContextSection(content, title) {
  const normalized = String(content || '').trim();
  if (!normalized) return '';
  const heading = `### ${title}`;
  const start = normalized.indexOf(heading);
  if (start === -1) return normalized;
  const next = normalized.indexOf('\n\n### ', start + heading.length);
  return `${normalized.slice(0, start)}${next === -1 ? '' : normalized.slice(next + 2)}`.trim();
}

function _listProjectContextFiles(contextDir) {
  try {
    if (!existsSync(contextDir) || !statSync(contextDir).isDirectory()) return [];
    const files = readdirSync(contextDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
      .filter((entry) => entry.name.toLowerCase() !== PROJECT_RULES_FILE_NAME)
      .map((entry) => entry.name);
    return files.sort((a, b) => {
      const ai = PREFERRED_PROJECT_CONTEXT.indexOf(a.toLowerCase());
      const bi = PREFERRED_PROJECT_CONTEXT.indexOf(b.toLowerCase());
      if (ai !== -1 || bi !== -1) return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
      return a.localeCompare(b);
    });
  } catch {
    return [];
  }
}

function _resolveProjectForRuleFiles(projectConfig, projectPath, slug) {
  const resolvedPath = _asNonEmptyString(projectPath || projectConfig?.path);
  if (!resolvedPath) {
    throw new Error('Cannot generate ORBIT.md without a project path.');
  }

  let resolvedConfig = projectConfig || null;
  let resolvedSlug = _asNonEmptyString(slug);
  if (!resolvedConfig || !resolvedSlug) {
    try {
      const cfg = loadConfig();
      for (const [candidateSlug, candidateConfig] of Object.entries(cfg.projects || {})) {
        const candidatePath = _asNonEmptyString(candidateConfig?.path);
        if (candidatePath && resolve(candidatePath) === resolve(resolvedPath)) {
          resolvedConfig = resolvedConfig || candidateConfig;
          resolvedSlug = resolvedSlug || candidateSlug;
          break;
        }
      }
    } catch { /* fall through to defaults */ }
  }

  if (!resolvedConfig && resolvedSlug) {
    resolvedConfig = getProject(resolvedSlug);
  }

  return {
    projectConfig: resolvedConfig || { path: resolvedPath },
    projectPath: resolve(resolvedPath),
    slug: resolvedSlug || 'unknown',
  };
}

export function _assertNoOtherProjectPaths(content, projectPath, slug, projectConfigs = null) {
  let projects = projectConfigs;
  if (!projects) {
    try {
      projects = loadConfig().projects || {};
    } catch {
      return;
    }
  }

  const lowerContent = content.toLowerCase();
  const slashContent = lowerContent.replace(/\\/g, '/');
  const ownPath = resolve(projectPath).toLowerCase();
  const slashOwnPath = ownPath.replace(/\\/g, '/');
  // A valid project path can contain another registered project path as a text
  // prefix (for example "...\\Orbit Worktree Canary" vs. "...\\Orbit").
  // Remove exact appearances of this project's full path before checking for
  // genuinely separate cross-project references.
  const foreignContent = lowerContent.split(ownPath).join('');
  const foreignSlashContent = slashContent.split(slashOwnPath).join('');
  for (const [otherSlug, otherConfig] of Object.entries(projects)) {
    if (otherSlug === slug) continue;
    const otherPath = _asNonEmptyString(otherConfig?.path);
    if (!otherPath) continue;
    const resolvedOtherPath = resolve(otherPath);
    if (resolvedOtherPath.toLowerCase() === ownPath) continue;
    const lowerOtherPath = resolvedOtherPath.toLowerCase();
    const slashOtherPath = lowerOtherPath.replace(/\\/g, '/');
    if (foreignContent.includes(lowerOtherPath) || foreignSlashContent.includes(slashOtherPath)) {
      throw new Error(`Generated ORBIT.md for '${slug}' includes another project path: ${otherSlug}`);
    }
  }
}

// The durable source for interactive embedding and queued on-demand reading.
// Interactive copies embed it whole: a truncated
// Sweep visual-verification section is a silently lost instruction, which is
// exactly the failure this contract exists to prevent.
export function readDurableProjectRules(contextDir) {
  const rulesPath = join(contextDir, PROJECT_RULES_FILE_NAME);
  try {
    if (!existsSync(rulesPath) || !statSync(rulesPath).isFile()) {
      return { path: rulesPath, exists: false, content: '', error: null };
    }
    return { path: rulesPath, exists: true, content: readFileSync(rulesPath, 'utf8'), error: null };
  } catch (err) {
    // Unreadable durable rules must fail loudly rather than generate a contract
    // that silently drops the project's own instructions.
    return { path: rulesPath, exists: true, content: '', error: err };
  }
}

export function _buildProjectRuleContent(projectConfig, projectPath, slug, options = {}) {
  const resolved = _resolveProjectForRuleFiles(projectConfig, projectPath, slug);
  const displayName = resolved.projectConfig.display_name || resolved.projectConfig.displayName || resolved.slug;
  const contextDirName = _asNonEmptyString(resolved.projectConfig.context_dir) || 'context';
  const contextDir = resolve(resolved.projectPath, contextDirName);
  const contextRelative = relative(resolved.projectPath, contextDir);
  if (contextRelative.startsWith('..') || contextRelative === '..' || /^[A-Za-z]:/.test(contextRelative)) {
    throw new Error(`Project context directory escapes project path for '${resolved.slug}'.`);
  }

  const sections = [
    buildRuleContractMarker(),
    `# ORBIT AGENT RULES — ${displayName}`,
    // #7610 — stated before everything else this document says: a prompt's run
    // contract wins over any user-level global rules file.
    RUN_CONTRACT_PRECEDENCE_SECTION,
    `## ACTIVE PROJECT\nSlug: ${resolved.slug}\nPath: ${resolved.projectPath}\n\nYou are operating EXCLUSIVELY on this project.\nDo not read, list, or modify files outside ${resolved.projectPath}.\nAll tool calls must use paths under ${resolved.projectPath}.`,
    '## SESSION WORKTREES\nThe ACTIVE PROJECT path above identifies the project for this agent session. Queued Orbit runs use their assigned worktree or dependency-pool slot so concurrent runs do not share a Git index.\n\nThe canonical branch remains Orbit\'s integration target. Direct desktop or CLI work may use a feature branch in the current checkout when a separate worktree is unnecessary; keep unpublished commits off the canonical branch. Ordinary external MCP repository writes automatically reuse one task worktree across calls and reconnects; do not call `orbit_start_worktree_session` for that path. Explicit start, resume, and end tools are available for diagnostic or recovery sessions, and an explicitly started session must use its returned `working_directory`. Orbit injects the worktree safety policy for each run\'s actual execution mode.',
    `## SCRATCH FILES\n${ORBIT_SCRATCH_CONTRACT}`,
    '## TESTING STANDARD\nRead `~/.orbit/global/testing-standard.md` before planning or changing project tests.',
    renderPromptContract(displayName),
    '## AUDIT DECLARATION\nIf the operator asked you for an audit, write it to `context/audits/` and declare it so Orbit registers it. Do NOT declare audits you decided to write on your own. Use the `audit: true` routing tag only for the former.',
  ];
  if (_isOrbitSourceRepo(resolved.projectPath)) {
    sections.splice(4, 0, ORBIT_PROCESS_SAFETY);
  }

  // Durable project rules ride above sampled context so they are never the part
  // that a byte budget drops.
  let durableRules = options.projectRules;
  if (durableRules === undefined) {
    const read = readDurableProjectRules(contextDir);
    if (read.error) {
      throw new Error(`Cannot read durable project rules for '${resolved.slug}' at ${read.path}: ${read.error.message}`);
    }
    durableRules = read.content;
  }
  const normalizedDurableRules = String(durableRules || '').trim();
  if (normalizedDurableRules) {
    sections.push(
      `${PROJECT_RULES_SECTION_HEADING}\n`
      + `Source of truth: \`${PROJECT_RULES_SOURCE_PATH}\`. Edit that file, never this generated copy.\n\n`
      + `${PROJECT_RULES_BEGIN}\n${normalizedDurableRules}\n${PROJECT_RULES_END}`,
    );
  }

  const projectContextNames = _listProjectContextFiles(contextDir);
  const projectConventions = _readContextFile(contextDir, PROJECT_CONVENTIONS_FILE_NAME);
  const projectContext = _readProjectContextFiles(contextDir, projectContextNames, PROJECT_CONTEXT_LIMIT);
  if (projectContext) {
    sections.push(`## PROJECT CONTEXT\n${projectContext}`);
  }

  let globalContext = options.globalContext === undefined
    ? _readContextFiles(
      getGlobalContextDir(),
      projectConventions
        ? GLOBAL_CONTEXT_FILES.filter((name) => name !== PROJECT_CONVENTIONS_FILE_NAME)
        : GLOBAL_CONTEXT_FILES,
      GLOBAL_CONTEXT_LIMIT,
    )
    : String(options.globalContext || '').trim();
  if (projectConventions) {
    globalContext = _withoutContextSection(globalContext, PROJECT_CONVENTIONS_FILE_NAME);
  }
  const skillLookup = 'Orbit skills live in `~/.orbit/skills`. Check there for a matching skill before starting a benchmark or other Orbit workflow task.';
  sections.push(['## GLOBAL CONVENTIONS', skillLookup, globalContext].filter(Boolean).join('\n\n'));

  if (_asNonEmptyString(resolved.projectConfig.memtraceRepoId)) {
    sections.push(
      '## MEMTRACE\n'
      + 'Use `orbit_code_search` (MCP) for code discovery — finding where a symbol, function, or '
      + 'bit of logic lives — before grep or reading large files.\n'
      + '**Pass scope:"project" (or repo_id / an absolute file_path) when you are looking for '
      + 'something in THIS project.** As of Memtrace 1.1.0, scoped and unscoped searches return the '
      + 'same trustworthy ranking, but scoping is still roughly 6x faster (~1.0 s warm versus '
      + '~6.2 s). Scope when you know where you are looking; search unscoped freely when you want '
      + 'cross-project results.\n'
      + '**Blast radius / impact is fine to use** — fixed in 1.1.0 and no longer scales with '
      + 'fan-out. If impact calls take a minute again, check the daemon version before assuming the '
      + 'query is at fault.\n'
      + 'Before changing unfamiliar code, use `orbit_recall_decision` (MCP) to recall the WHY — past '
      + 'decisions, bans, and conventions Memtrace captured from commits and conversations.\n'
      + 'When `ORBIT_MEMTRACE_DISABLED=1`, skip Memtrace calls; Orbit intentionally disabled the integration.\n'
      + 'When multiple agents share this repo and branch, call `fleet_branch_context`, publish a '
      + '`fleet_publish_intent` before editing, and call `fleet_record_episode` after editing. Always pass '
      + 'the repo id, current branch, stable agent id, touched symbols, intent, and assignment. Resolve any '
      + 'Class C directive before continuing.\n'
      + 'After code edits, use `detect_changes` on the final diff to verify the reported file/symbol scope. '
      + 'For behavior or contract changes, also inspect relevant evolution and decision memory before reporting '
      + 'completion. These checks are fail-open only when Memtrace is explicitly unavailable.\n'
      + 'No MCP (Codex)? Query the daemon over HTTP. Check liveness with '
      + 'GET http://127.0.0.1:3030/api/repos (use this, NOT /api/health — health can block for minutes '
      + 'while indexing and that does not mean it is down). Then search with '
      + 'GET http://127.0.0.1:3030/api/search?q=<query>&repo_id=<id>&limit=10 — pass &repo_id for '
      + 'this project (ids come from /api/repos); omit it only for a deliberate cross-project '
      + 'search, because unscoped search is slower. If unreachable, fall back to direct file reads — '
      + 'do not stop or ask.',
    );
  }

  sections.push(PROJECT_WIKI_SECTION);
  sections.push(AGENT_WORK_SECTION);
  sections.push(AGENT_ACTIVITY_LINE);

  const content = `${sections.join('\n\n')}\n`;
  _assertNoOtherProjectPaths(content, resolved.projectPath, resolved.slug);
  return content;
}

// Queued execution is a separate audience from interactive planning sessions.
// Keep project documents on disk: do not sample or inline them into every run.
export function buildExecutionRuleContent(projectConfig, projectPath, slug) {
  const resolved = _resolveProjectForRuleFiles(projectConfig, projectPath, slug);
  const displayName = resolved.projectConfig.display_name || resolved.projectConfig.displayName || resolved.slug;
  const sections = [
    buildRuleContractMarker(),
    `# ORBIT EXECUTION RULES — ${displayName}`,
    RUN_CONTRACT_PRECEDENCE_SECTION,
    `Work only in ${resolved.projectPath} unless the task authorizes another project. Complete the approved task; report assumptions.`,
    'Before editing, read context/rules.md and applicable directory coding rules. Preserve security, validation, user data and unrelated work. Consult root ORBIT.md/AGENTS.md/CLAUDE.md only for custom coding rules absent there, not interactive workflows.',
    'Read relevant source/docs. Test outcomes and disclose uncertainty. Follow injected worktree, needs-input and finalization contracts with the assigned prompt number.',
    'Before planning or changing project tests, read `~/.orbit/global/testing-standard.md`.',
    'Scratch: .orbit/tmp/. Do not restart Orbit. No visible UI automation unless explicitly requested.',
  ];
  if (_asNonEmptyString(resolved.projectConfig.memtraceRepoId)) {
    sections.push('Use scoped Memtrace search and decision recall unless disabled or unavailable; verify the final diff.');
  }
  sections.push(PROJECT_WIKI_SECTION);
  const content = `${sections.join('\n\n')}\n`;
  _assertNoOtherProjectPaths(content, resolved.projectPath, resolved.slug);
  return content;
}

// Shared by the rule-file service so every convergence path resolves the same
// project identity, path, and canonical content from one place.
export function _resolveProjectRuleTarget(projectConfig, projectPath, slug) {
  const resolved = _resolveProjectForRuleFiles(projectConfig, projectPath, slug);
  if (!existsSync(resolved.projectPath) || !statSync(resolved.projectPath).isDirectory()) {
    throw new Error(`Cannot generate ORBIT.md because project path is not a directory: ${resolved.projectPath}`);
  }
  return resolved;
}
