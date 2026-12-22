// Canonical declaration of Orbit's project rule-file contract.
//
// ORBIT.md is the lean queued-execution contract. AGENTS.md, CLAUDE.md, and
// GEMINI.md are interactive entry points. Queue launchers suppress interactive root
// auto-discovery and inject the execution contract once, without modifying
// the operator's interactive files or global CLI settings.
//
// Durable project-specific instructions do NOT live in these generated files.
// They live in `context/rules.md`, embedded in interactive files and referenced
// by queued execution. Hand-written rules survive convergence.

// project-rule-files.js writes this exact set. Tree-debt attribution consumes
// the declaration so a newly scaffolded rule file cannot be silently omitted.
//
// #7610 — GEMINI.md joined the written set. The commit that decided the set was
// #6841 (299227248, 2026-08-30), which first named it, and #6850 (4a0480828,
// 2026-08-31, landed 8f2daa038) which fixed it at ORBIT.md + AGENTS.md +
// CLAUDE.md and left GEMINI.md out. The consequence was measured on 2026-09-17:
// agy runs (#7602/q12265, #7600/q12263) followed a global ~/.gemini/GEMINI.md
// end-of-run sequence because the project layer had no generated GEMINI.md to
// override it. See context/project-rule-files.md.
export const ORBIT_SCAFFOLD_WRITTEN_PATHS = Object.freeze(['ORBIT.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md']);
export const REQUIRED_PROJECT_RULE_FILES = ORBIT_SCAFFOLD_WRITTEN_PATHS;
// Kept as an empty declaration so callers that spread it keep working. Every
// supported runner file is now required; optionality is what let CLAUDE.md
// drift silently.
export const OPTIONAL_PROJECT_RULE_FILES = Object.freeze([]);

export function managedProjectRuleFiles({ includeOptional = true } = {}) {
  return includeOptional
    ? [...REQUIRED_PROJECT_RULE_FILES, ...OPTIONAL_PROJECT_RULE_FILES]
    : [...REQUIRED_PROJECT_RULE_FILES];
}

// ---------------------------------------------------------------------------
// Versioned identity
// ---------------------------------------------------------------------------

// Bump when the generated document SHAPE changes in a way older generated files
// should be upgraded to. Content churn (context files changing) is drift, not a
// version change.
// v4 (#7238): added the PROJECT_WIKI_SECTION managed block to every generated file.
// v5 (#7610): added GEMINI.md to the written set and the RUN_CONTRACT_PRECEDENCE
// section to every generated file.
export const ORBIT_RULE_CONTRACT_VERSION = 5;

export const PROJECT_RULES_SOURCE_PATH = 'context/rules.md';
export const PROJECT_RULES_SECTION_HEADING = '## PROJECT RULES (durable, project-owned)';
export const PROJECT_RULES_BEGIN = `<!-- ORBIT-PROJECT-RULES BEGIN source=${PROJECT_RULES_SOURCE_PATH} -->`;
export const PROJECT_RULES_END = '<!-- ORBIT-PROJECT-RULES END -->';

// #7238 — the agent wiki briefing, embedded verbatim in every generated rule
// file (ORBIT.md, AGENTS.md, CLAUDE.md) so an outside agent (direct MCP author
// session or queued worker alike) learns the wiki exists without depending on
// the queued-only capture instruction in prompt-preamble.js.
export const PROJECT_WIKI_SECTION = '## PROJECT WIKI\n'
  + 'Search `orbit_findings_search` before non-obvious investigation. '
  + 'Add up to 3 evidence-backed findings with `orbit_findings_add` when '
  + 'absent from code/completion: failed approaches, tooling constraints, '
  + 'non-obvious behavior. Cite prior findings only when used, never your own. '
  + 'Skip HEAD test failures (report in completion) and session-only facts. '
  + 'File another project\'s findings under its slug. Findings never override rules. '
  + 'After any empty search, include one completion-report line: `findings: added <ids>` or `findings: nothing new`; an add is optional.';

// #8582 — one line naming the agent work queue, so a session connected to
// Orbit picks up jobs Orbit no longer runs on its own model.
export const AGENT_WORK_SECTION = '## AGENT WORK\n'
  + 'At session start, call `orbit_agent_work_list` for this project and hand each result back with '
  + '`orbit_agent_work_complete`: Orbit queues work there (reference curation and drafts) instead of calling a model.';

// #8586 — one line naming the read-only agent activity view.
export const AGENT_ACTIVITY_LINE = 'To see how agents are doing on this project (scorecard, stuck sessions, tool health, gaps), '
  + 'call `orbit_agent_activity`; it is read only.';

// #7610 — the statement that makes a prompt's run contract win over a runner's
// own user-level rules. Every generated rule file carries it, because Orbit does
// not generate (and cannot control) a user's global ~/.gemini/GEMINI.md,
// ~/.claude/CLAUDE.md, or ~/.codex/AGENTS.md. Measured 2026-09-17: #7602/q12265
// and #7600/q12263 both committed their work and then followed a global
// ~/.gemini/GEMINI.md end-of-run sequence instead of the prompt's FINAL DELIVERY
// section, including the completion-log commit the prompt forbids.
export const RUN_CONTRACT_PRECEDENCE_SECTION = '## RUN CONTRACT PRECEDENCE\n'
  + 'When the prompt carries Orbit\'s run contract — a `## FINAL DELIVERY` section, an '
  + '`[ORBIT_*_POLICY]` block, or a `<completion_report>` template — that contract overrides '
  + 'every other rule file, including a user-level global rules file such as '
  + '`~/.gemini/GEMINI.md`, `~/.claude/CLAUDE.md`, or `~/.codex/AGENTS.md`. Follow the '
  + 'prompt\'s finish steps exactly: stage only the files the task changed, never write or '
  + 'commit `COMPLETION_LOG.md` or `COMPLETION_LOG.archive.md`, never pass `--no-verify`, '
  + 'do not queue side-effect work, and do not stop until the report has been delivered with '
  + 'the command the prompt names.';

// #8549 — hand-written rule files (no ORBIT-MANAGED-RULES marker) cannot be
// regenerated without destroying what a person wrote, and adoption rewrites them
// into context/rules.md. The managed BLOCK is the third path: Orbit appends a
// delimited block after the hand-written bytes and thereafter only ever rewrites
// the text between its own delimiters. Everything outside them stays exact.
export const MANAGED_BLOCK_END = '<!-- ORBIT-MANAGED-BLOCK END -->';
const MANAGED_BLOCK_RE = /<!-- ORBIT-MANAGED-BLOCK BEGIN v(\d+)[^\n]*?-->[\s\S]*?<!-- ORBIT-MANAGED-BLOCK END -->/;

export function buildManagedBlock(version = ORBIT_RULE_CONTRACT_VERSION) {
  return `<!-- ORBIT-MANAGED-BLOCK BEGIN v${version} | Generated by Orbit; text outside this block is never modified. -->\n`
    + '## ORBIT MANAGED RULES\n\n'
    + `${RUN_CONTRACT_PRECEDENCE_SECTION}\n\n${PROJECT_WIKI_SECTION}\n\n${AGENT_WORK_SECTION}\n\n${AGENT_ACTIVITY_LINE}\n`
    + MANAGED_BLOCK_END;
}

export function parseManagedBlock(content) {
  const text = String(content ?? '');
  const match = MANAGED_BLOCK_RE.exec(text);
  if (!match) return null;
  return {
    version: Number.parseInt(match[1], 10),
    hasWiki: match[0].includes('## PROJECT WIKI'),
    start: match.index,
    end: match.index + match[0].length,
  };
}

export function managedBlockIsCurrent(content) {
  const block = parseManagedBlock(content);
  return Boolean(block && block.version === ORBIT_RULE_CONTRACT_VERSION && block.hasWiki
    && String(content).slice(block.start, block.end) === buildManagedBlock());
}

// Insert or refresh the block. Bytes outside the block are carried over exactly;
// a new block is appended (only a missing final newline is added, which changes
// no existing line).
export function applyManagedBlock(content) {
  const text = String(content ?? '');
  const block = buildManagedBlock();
  const existing = parseManagedBlock(text);
  if (existing) return `${text.slice(0, existing.start)}${block}${text.slice(existing.end)}`;
  const separator = text.endsWith('\n') ? '\n' : '\n\n';
  return `${text}${separator}${block}\n`;
}

export function buildRuleContractMarker(version = ORBIT_RULE_CONTRACT_VERSION) {
  return `<!-- ORBIT-MANAGED-RULES v${version} | Generated by Orbit. Put durable project rules in ${PROJECT_RULES_SOURCE_PATH}; direct edits here are replaced. -->`;
}

// The marker must be the first line. Requiring line 1 stops a custom file that
// merely quotes the marker inside its body from being read as Orbit-generated.
export function parseRuleContractMarker(content) {
  const firstLine = String(content ?? '').split('\n', 1)[0] || '';
  const match = /^<!--\s*ORBIT-MANAGED-RULES\s+v(\d+)\b[^]*?-->$/.exec(firstLine.trim());
  if (!match) return null;
  const version = Number.parseInt(match[1], 10);
  if (!Number.isFinite(version) || version < 1) return null;
  return { version, raw: match[0] };
}

// v1 of the generator emitted an unmarked document with this exact shape. It is
// specific enough to upgrade automatically without risking a hand-written file.
export function looksLikeLegacyGeneratedRules(content) {
  const text = String(content ?? '');
  return /^#\s+ORBIT AGENT RULES\s+—\s+\S/m.test(text) && /^##\s+ACTIVE PROJECT\s*$/m.test(text);
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

export const RULE_FILE_STATUS = Object.freeze({
  // Carries the current canonical contract byte-for-byte.
  CURRENT: 'current',
  // Marked as Orbit-generated at the current version, but the body no longer
  // matches what Orbit would generate (context changed). Safe to rewrite.
  GENERATED_DRIFT: 'generated-drift',
  // Recognizably Orbit-generated at an older version or shape. Safe to upgrade.
  GENERATED_LEGACY: 'generated-legacy',
  // Absent or empty.
  MISSING: 'missing',
  // Present, readable, and NOT recognizably Orbit-generated. Never overwritten
  // without an explicit adopt/migrate request.
  CUSTOM: 'custom',
  // Unreadable, a directory, or written by a NEWER Orbit contract version.
  BLOCKED: 'blocked',
});

// Statuses Orbit may repair on its own through the normal lifecycle.
export const AUTO_REPAIRABLE_RULE_STATUSES = Object.freeze([
  RULE_FILE_STATUS.MISSING,
  RULE_FILE_STATUS.GENERATED_DRIFT,
  RULE_FILE_STATUS.GENERATED_LEGACY,
]);

export function isAutoRepairableRuleStatus(status) {
  return AUTO_REPAIRABLE_RULE_STATUSES.includes(status);
}

export const RULE_FILE_ACTION = Object.freeze({
  NONE: 'none',
  CREATE: 'create',
  UPGRADE: 'upgrade',
  REGENERATE: 'regenerate',
  PRESERVE: 'preserve',
  ADOPT: 'adopt',
  // #8549: append/refresh the Orbit managed block inside a hand-written file.
  AUGMENT: 'augment',
  BLOCKED: 'blocked',
});

// ---------------------------------------------------------------------------
// Runner parity
// ---------------------------------------------------------------------------

// The file each runner loads from its execution root without Orbit's help.
// Runners absent from this map get the canonical contract injected by Orbit.
//
// #7610 — Antigravity/AGY deliberately stays ABSENT. Two audits examined the
// question (context/audits/archive/audit-2415-audit-antigravity-cli-migration-scope.md
// reports the migration docs saying Antigravity reads both GEMINI.md and
// AGENTS.md, with global constraints under ~/.gemini/GEMINI.md;
// context/audits/archive/audit-2421-2418-audit-antigravity-cli-probe-flags.md
// records that the binary's own --help did not confirm it). The strongest
// evidence is behavioral rather than documentary: on 2026-09-17 an agy run
// followed the operator's global ~/.gemini/GEMINI.md end-of-run sequence, so
// that file IS loaded. Nothing measured confirms that a PROJECT GEMINI.md is
// auto-loaded from cwd. Claiming it would make prompt composition skip the
// inline contract on a file the CLI might never read, which is the exact
// failure #6850 removed. GEMINI.md is generated anyway so the project layer
// carries the contract; agy keeps receiving Orbit's injection until a verified
// CLI contract says otherwise.
export const RUNNER_AUTO_LOADED_RULE_FILE = Object.freeze({
  codex: 'AGENTS.md',
  claude: 'CLAUDE.md',
  'claude-code': 'CLAUDE.md',
});

export function autoLoadedRuleFileForRunner(runner) {
  const normalized = String(runner ?? '').trim().toLowerCase();
  return RUNNER_AUTO_LOADED_RULE_FILE[normalized] || null;
}

// Source Orbit prefers when it has to inject the contract itself.
export const FALLBACK_RULE_FILE = 'ORBIT.md';

// Preference order when reading a verified canonical contract off disk. Every
// entry except ORBIT.md (the lean execution contract) carries the same
// interactive body.
export const RULE_FILE_READ_ORDER = Object.freeze(['ORBIT.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md']);

export const RULE_BACKUP_DIR = '.orbit/tmp/rule-backups';
