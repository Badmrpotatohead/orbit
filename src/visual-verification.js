// ── Visual-evidence contract (#4719) ────────────────────────────────────────
// A UI-changing coding completion must include one of:
//   - a valid screenshot / Sweep artifact path, or
//   - a specific visual-verification skip reason.
//
// This module is the single source of truth for BOTH layers that enforce it:
//   1. Prompt assembly  — infer visualVerificationNeeded from prompt text +
//      expected files before the agent runs, and inject instructions.
//   2. Finalization      — infer it again from the ACTUAL changed files +
//      completion report text, parse the exact VISUAL_* report block, validate
//      reported artifact paths, and raise the `missing_visual_evidence` flag.
//
// It is deliberately project-agnostic: no hardcoding to any project (BLC) or to
// Sweep. Sweep references are accepted as evidence when present, but a first-run
// browser screenshot artifact is equally valid.

import { existsSync, readFileSync } from 'fs';
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'path';

export const MISSING_VISUAL_EVIDENCE_FLAG = 'missing_visual_evidence';

const LIVE_SCREENSHOT_OPT_OUT_KEYS = [
  'skipLiveVisualVerification',
  'skipLiveScreenshotVerification',
  'disableLiveVisualVerification',
];

function projectSettingEnabled(projectMeta, key) {
  if (!projectMeta || typeof projectMeta !== 'object') return false;
  const settings = projectMeta.settings && typeof projectMeta.settings === 'object'
    ? projectMeta.settings
    : {};
  return projectMeta[key] === true || settings[key] === true;
}

/**
 * True when a project still needs UI verification, but should not drive a live
 * browser against the running app surface. This is project-config driven so any
 * active/live project can opt into the lighter static fallback.
 *
 * @param {object|null} projectMeta
 * @returns {boolean}
 */
export function skipsLiveVisualVerification(projectMeta) {
  return LIVE_SCREENSHOT_OPT_OUT_KEYS.some((key) => projectSettingEnabled(projectMeta, key));
}

// ── Trigger vocabulary ───────────────────────────────────────────────────────
// Prompt-text keywords. Matched on word boundaries, case-insensitive. Multi-word
// phrases are matched as-is. Kept broad on purpose — copy-only UI changes count.
const UI_TEXT_KEYWORDS = [
  'screen', 'page', 'route', 'dashboard', 'panel', 'drawer', 'modal',
  'onboarding', 'form', 'empty state', 'toast', 'banner', 'card',
  'navigation', 'sidebar', 'layout', 'mobile view', 'responsive', 'styling',
  'visual', 'ui', 'ux', 'button label', 'visible copy', 'hero',
  'landing page', 'settings panel', 'profile screen', 'reskin', 'restyle',
];

// Visual file extensions.
const UI_EXTENSIONS = ['.tsx', '.jsx', '.vue', '.svelte', '.css', '.scss', '.html'];

// Directory-shaped path fragments that indicate UI pages/components/assets.
const UI_PATH_FRAGMENTS = [
  /(^|\/)src\/pages\//i,
  /(^|\/)src\/app\//i,
  /(^|\/)app\/.+\/page\./i,
  /(^|\/)pages\//i,
  /(^|\/)components\//i,
  /(^|\/)src\/components\//i,
  /(^|\/)www\//i,
  /(^|\/)public\//i,
];

// Specific filenames that carry UI code even without a UI extension.
const UI_FILENAMES = [/(^|\/)dashboard\.html$/i, /(^|\/)index\.html$/i, /(^|\/)app\.js$/i];

// Denylist — these must NOT trigger visual verification BY THEMSELVES. A change
// set consisting only of these paths is treated as non-visual.
const DENYLIST_PATTERNS = [
  /(^|\/)tests?\//i,
  /\.test\.[a-z0-9]+$/i,
  /\.spec\.[a-z0-9]+$/i,
  /\.md$/i,
  /(^|\/)migrations?\//i,
  /\.sql$/i,
  /(^|\/)db\//i,
  /(^|\/)scripts?\//i,
  /(^|\/)context\//i,
  /COMPLETION_LOG(?:\.archive)?\.md$/i,
  /\.(?:json|ya?ml|toml|ini|lock|env)$/i,
  /(^|\/)run-notes?\//i,
];

function normalizeFilePath(file) {
  return String(file || '').trim().replace(/\\/g, '/').replace(/^\.\/+/, '');
}

function isDenylistedPath(file) {
  const path = normalizeFilePath(file);
  if (!path) return true;
  return DENYLIST_PATTERNS.some((re) => re.test(path));
}

/**
 * True when a single file path is a UI-changing surface (and not denylisted).
 * @param {string} file
 * @returns {boolean}
 */
export function isUiFile(file) {
  const path = normalizeFilePath(file);
  if (!path) return false;
  if (isDenylistedPath(path)) return false;
  const lower = path.toLowerCase();
  if (UI_EXTENSIONS.some((ext) => lower.endsWith(ext))) return true;
  if (UI_FILENAMES.some((re) => re.test(path))) return true;
  if (UI_PATH_FRAGMENTS.some((re) => re.test(path))) return true;
  return false;
}

function normalizeFileList(files) {
  if (!files) return [];
  const list = Array.isArray(files)
    ? files
    : String(files).split(/[\r\n,]+/);
  return list
    .map(normalizeFilePath)
    .filter((f) => f && f !== '(none)');
}

function hasUiTextSignal(text) {
  const raw = String(text || '');
  if (!raw.trim()) return { signal: false, matched: [] };
  const lower = raw.toLowerCase();
  const matched = [];
  for (const kw of UI_TEXT_KEYWORDS) {
    // Word-boundary match so "ui" doesn't hit "build" and "page" doesn't hit "pageant".
    const re = new RegExp(`(^|[^a-z0-9])${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i');
    if (re.test(lower)) matched.push(kw);
  }
  return { signal: matched.length > 0, matched };
}

/**
 * Decide whether visual verification is needed. Pure and side-effect free.
 *
 * @param {object} opts
 * @param {string} [opts.promptText]  prompt / task text (assembly) or prompt content (finalization)
 * @param {string|string[]} [opts.files]  expected files (assembly) or changed files (finalization)
 * @param {object} [opts.projectMeta]  reserved for project-level hints
 * @param {('assembly'|'finalization')} [opts.phase]
 * @returns {{ needed:boolean, fileSignal:boolean, textSignal:boolean, uiFiles:string[], matchedKeywords:string[], reasons:string[] }}
 */
export function detectVisualVerificationNeeded({ promptText = '', files = [], projectMeta = null, phase = 'assembly' } = {}) {
  const fileList = normalizeFileList(files);
  const uiFiles = fileList.filter(isUiFile);
  const fileSignal = uiFiles.length > 0;
  const { signal: textSignal, matched: matchedKeywords } = hasUiTextSignal(promptText);

  // Finalization has ground-truth changed files. When a real change set exists
  // and none of it is UI, that is authoritative: backend-only work is not
  // burdened even if the prompt prose incidentally mentions a UI keyword.
  let needed;
  if (phase === 'finalization' && fileList.length > 0) {
    needed = fileSignal;
  } else {
    needed = fileSignal || textSignal;
  }

  const reasons = [];
  if (fileSignal) reasons.push(`ui-files:${uiFiles.slice(0, 5).join(',')}`);
  if (textSignal && needed) reasons.push(`ui-keywords:${matchedKeywords.slice(0, 5).join(',')}`);

  return { needed, fileSignal, textSignal, uiFiles, matchedKeywords, reasons };
}

// ── Report parsing ───────────────────────────────────────────────────────────
// Exact block the agent is asked to emit:
//   VISUAL_CHECK: passed | failed | skipped
//   VISUAL_ARTIFACTS:
//   - <path>
//   VISUAL_NOTES:
//   - route: <route or URL>
//   - viewport: <viewport if known>
//   - state: <state or blocker>
//   - notes: <brief result or specific skip reason>

const VALID_CHECK_VALUES = new Set(['passed', 'failed', 'skipped']);

function stripListMarker(line) {
  return String(line || '').replace(/^\s*[-*]\s*/, '').trim();
}

/**
 * Parse the exact VISUAL_* report block out of raw completion output.
 * Tolerant of surrounding prose and terminal chrome but strict about field names.
 *
 * @param {string} rawText
 * @returns {{ present:boolean, check:(string|null), artifacts:string[], notes:object, notesText:string, raw:string }}
 */
export function parseVisualReport(rawText) {
  const text = String(rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const checkMatch = text.match(/^[ \t]*VISUAL_CHECK[ \t]*:[ \t]*([A-Za-z]+)/im);
  const hasArtifactsHeader = /^[ \t]*VISUAL_ARTIFACTS[ \t]*:/im.test(text);
  const hasNotesHeader = /^[ \t]*VISUAL_NOTES[ \t]*:/im.test(text);
  const present = !!checkMatch || hasArtifactsHeader || hasNotesHeader;

  let check = null;
  if (checkMatch) {
    const value = checkMatch[1].toLowerCase();
    check = VALID_CHECK_VALUES.has(value) ? value : null;
  }

  const lines = text.split('\n');
  const artifacts = [];
  const notes = {};
  const notesLines = [];
  let section = null; // 'artifacts' | 'notes'

  for (const rawLine of lines) {
    const line = rawLine.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
    const header = line.match(/^[ \t]*(VISUAL_CHECK|VISUAL_ARTIFACTS|VISUAL_NOTES)[ \t]*:(.*)$/i);
    if (header) {
      const key = header[1].toUpperCase();
      if (key === 'VISUAL_ARTIFACTS') { section = 'artifacts'; continue; }
      if (key === 'VISUAL_NOTES') { section = 'notes'; continue; }
      section = null; // VISUAL_CHECK is a single-line field
      continue;
    }
    // A blank line or a non-list, non-indented line ends the current list section.
    const isListItem = /^\s*[-*]\s+/.test(line);
    if (section === 'artifacts') {
      if (isListItem) {
        const item = stripListMarker(line);
        if (item) artifacts.push(item);
        continue;
      }
      if (!line.trim()) continue;
      section = null;
    } else if (section === 'notes') {
      if (isListItem || /^\s{2,}\S/.test(line)) {
        const item = stripListMarker(line);
        if (!item) continue;
        notesLines.push(item);
        const kv = item.match(/^([A-Za-z_]+)\s*:\s*(.*)$/);
        if (kv) notes[kv[1].toLowerCase()] = kv[2].trim();
        continue;
      }
      if (!line.trim()) continue;
      section = null;
    }
  }

  return {
    present,
    check,
    artifacts,
    notes,
    notesText: notesLines.join('\n'),
    raw: present ? text : '',
  };
}

// ── Does this project have a Sweep target? ───────────────────────────────────
//
// A project that carries a Sweep screen map has a registered Sweep target: its
// screens are mapped, and Sweep can capture and compare them. For such a project
// "I could not look at it" is not true, and the static-review skip below stops
// being an acceptable answer.
//
// Why this gate exists (#7054). Preferences shipped visibly broken through three
// layers that each passed it, and the third was this one: `skipLiveVisualVerification`
// is set for Orbit (src/config.js, ~/.orbit/config.json since #4807), so every
// UI-changing prompt could answer
//   VISUAL_CHECK: skipped / route: static review /
//   state: project setting skipLiveVisualVerification active
// and satisfy the contract without a single rendered pixel. Reading source and
// calling it verification is exactly the failure the contract was written to stop.
//
// Which file is the map (#8021). Sweep reads `<repoPath>/<mapPath>`, and mapPath
// defaults to `.sweep/surfaces.js` (Sweep's config/targets-store.js and
// harness/load-surfaces.js); its viewer's "New project" flow seeds that file. Orbit's
// own map is `.sweep/surfaces.cjs` because an ESM project cannot `require` a bare
// .js written with module.exports (loadSweepSurfaces in sweep-reviewer.js prefers
// .cjs for that reason). Checking only .cjs left every project onboarded through
// Sweep's UI without a target here. Both default names count, and so does any
// mapPath Sweep's generated targets registry records for this project.
export const SWEEP_TARGET_MARKERS = Object.freeze(['.sweep/surfaces.cjs', '.sweep/surfaces.js']);
const SWEEP_DEFAULT_MAP_PATH = '.sweep/surfaces.js';

function _samePath(a, b) {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

// Map paths Sweep's generated targets registries (`<sweep>/config/targets.generated.json`)
// record for this project. A registry's relative repoPath resolves from its Sweep
// repo root, as in Sweep. An unreadable or corrupt registry contributes nothing.
export function registeredSweepMapPaths(projectPath, registryFiles = []) {
  const root = String(projectPath || '').trim();
  if (!root) return [];
  const mapPaths = [];
  for (const file of registryFiles || []) {
    if (!file) continue;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const sweepRoot = dirname(dirname(resolve(file)));
    for (const pointer of Object.values(parsed)) {
      if (!pointer?.repoPath || typeof pointer.repoPath !== 'string') continue;
      if (!_samePath(resolve(sweepRoot, pointer.repoPath), root)) continue;
      mapPaths.push(String(pointer.mapPath || SWEEP_DEFAULT_MAP_PATH));
    }
  }
  return mapPaths;
}

export function hasSweepTarget(projectPath, { registryFiles = [] } = {}) {
  const root = String(projectPath || '').trim();
  if (!root) return false;
  try {
    const candidates = [...SWEEP_TARGET_MARKERS, ...registeredSweepMapPaths(root, registryFiles)];
    return candidates.some((mapPath) => {
      if (isAbsolute(mapPath)) return false;
      const rel = relative(resolve(root), resolve(root, mapPath));
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
      return existsSync(join(root, rel));
    });
  } catch {
    return false;
  }
}

// ── Skip-reason quality ──────────────────────────────────────────────────────
// A skip must name a concrete blocker. Generic "not possible" / "unsupported
// environment" is rejected.
//
// These two are the STATIC-REVIEW family: they say the project has told Orbit not
// to look. They stay concrete for a project with no Sweep target, and stop being
// concrete for one that has a target, because there the surface is reachable.
const STATIC_REVIEW_SKIP_PATTERNS = [
  /project\s+(?:setting|configuration|config).*(?:skip|disable).*(?:live\s+)?(?:visual|screenshot|browser|playwright)/i,
  /(?:skipLiveVisualVerification|skipLiveScreenshotVerification|disableLiveVisualVerification)\s+(?:project\s+)?(?:setting|config|enabled|active)/i,
  /live\s+(?:browser|screenshot|visual|playwright)\s+(?:verification|capture|session).*disabled\s+by\s+project/i,
  /route:\s*static\s+review/i,
  /static\s+review/i,
];

const CONCRETE_SKIP_PATTERNS = [
  ...STATIC_REVIEW_SKIP_PATTERNS,
  /no\s+(?:runnable\s+)?dev\s+server/i,
  /dev\s+server\s+(?:command|script|missing|not\s+found|absent)/i,
  /no\s+(?:start|dev|serve)\s+(?:command|script)/i,
  /(?:required\s+)?app\s+setup\s+(?:missing|required|incomplete)/i,
  /browser\s+tooling\s+(?:unavailable|missing|not\s+installed)/i,
  /playwright\s+(?:unavailable|missing|not\s+installed|not\s+available)/i,
  /puppeteer\s+(?:unavailable|missing|not\s+installed)/i,
  /app\s+(?:start|boot|launch)\s+(?:failure|failed|error)/i,
  /(?:failed|unable)\s+to\s+(?:start|boot|launch)\s+(?:the\s+)?(?:app|server|dev)/i,
  /unknown\s+route/i,
  /(?:server|dev\s+server|app)\s+start\s+tim(?:e)?d?\s*out/i,
  /server\s+start\s+timeout/i,
  /no\s+package\.json/i,
  /missing\s+(?:build|start)\s+script/i,
  /port\s+\d+\s+(?:in\s+use|unavailable|conflict)/i,
  /build\s+failed/i,
  /no\s+display|headless\s+(?:only|environment)\s+(?:without|lacking)/i,
];

const GENERIC_SKIP_PATTERNS = [
  /^\s*not\s+possible\s*\.?\s*$/i,
  /^\s*unsupported\s+environment\s*\.?\s*$/i,
  /^\s*n\/a\s*\.?\s*$/i,
  /^\s*none\s*\.?\s*$/i,
  /^\s*could\s+not\s*\.?\s*$/i,
  /^\s*unable\s*\.?\s*$/i,
];

/**
 * True when a skip reason names a concrete, actionable blocker.
 *
 * `sweepTargetRegistered` narrows what counts. With a Sweep target the screens are
 * mapped and reachable, so "the project told me not to look" describes a decision,
 * not a blocker — and a decision is not evidence. Every other blocker (no dev
 * server, app start failure, port conflict) still counts, because those are things
 * that actually stop a capture.
 *
 * @param {string} reasonText
 * @param {{ sweepTargetRegistered?: boolean }} [options]
 * @returns {boolean}
 */
export function isConcreteVisualSkipReason(reasonText, { sweepTargetRegistered = false } = {}) {
  const text = String(reasonText || '').trim();
  if (!text) return false;
  if (GENERIC_SKIP_PATTERNS.some((re) => re.test(text))) return false;
  const patterns = sweepTargetRegistered
    ? CONCRETE_SKIP_PATTERNS.filter((re) => !STATIC_REVIEW_SKIP_PATTERNS.includes(re))
    : CONCRETE_SKIP_PATTERNS;
  if (!patterns.some((re) => re.test(text))) return false;
  // With a target, a reason that ALSO leans on static review is only concrete
  // because of its other half; a reason that is nothing BUT static review is not.
  return true;
}

// ── Artifact validation ──────────────────────────────────────────────────────
// A Sweep artifact/check reference (non-filesystem) is accepted structurally; a
// filesystem path is validated against disk when a projectPath is available.
function isSweepReference(ref) {
  const value = String(ref || '').trim();
  if (!value) return false;
  return /^sweep:/i.test(value)
    || /(^|\/)\.sweep\//i.test(value)
    || /(^|\/)sweep-(?:artifacts|checks|captures)\//i.test(value)
    || /sweep[-_]?check[-_:]/i.test(value);
}

function looksLikeImageArtifact(ref) {
  return /\.(?:png|jpe?g|webp|gif|pdf)$/i.test(String(ref || '').trim());
}

/**
 * Validate reported artifact paths. Local paths are checked on disk when
 * projectPath is provided (or when absolute). Sweep references are accepted as
 * structural evidence. Returns which artifacts count and which are missing.
 *
 * @param {string[]} artifacts
 * @param {string} [projectPath]
 * @returns {{ valid:string[], missing:string[], sweep:string[], validatable:boolean }}
 */
export function validateVisualArtifacts(artifacts, projectPath = '') {
  const list = Array.isArray(artifacts) ? artifacts.map((a) => String(a || '').trim()).filter(Boolean) : [];
  const valid = [];
  const missing = [];
  const sweep = [];
  let validatable = false;

  for (const ref of list) {
    if (isSweepReference(ref)) { sweep.push(ref); valid.push(ref); continue; }
    // Resolve a filesystem candidate.
    let abs = null;
    if (isAbsolute(ref)) abs = ref;
    else if (projectPath) abs = join(projectPath, ref);
    if (abs) {
      validatable = true;
      if (existsSync(normalize(abs))) valid.push(ref);
      else missing.push(ref);
    } else {
      // No project root to resolve against — accept image-shaped paths as
      // structurally plausible (can't validate), reject obvious non-artifacts.
      if (looksLikeImageArtifact(ref)) valid.push(ref);
      else missing.push(ref);
    }
  }

  return { valid, missing, sweep, validatable };
}

/**
 * Evaluate whether a UI-changing completion satisfies the visual-evidence
 * contract. The single decision point for the `missing_visual_evidence` flag.
 *
 * @param {object} opts
 * @param {boolean} opts.needed  result of detectVisualVerificationNeeded().needed
 * @param {(string|object)} opts.report  raw completion text OR a parseVisualReport() object
 * @param {string} [opts.projectPath]
 * @param {string[]} [opts.sweepRegistryFiles]  Sweep generated targets registries to consult
 * @returns {{ ok:boolean, flag:(string|null), check:(string|null), present:boolean,
 *   hasValidEvidence:boolean, hasConcreteSkip:boolean, validatedArtifacts:string[],
 *   missingArtifacts:string[], detail:string }}
 */
export function evaluateVisualEvidence({
  needed, report, projectPath = '', sweepTargetRegistered = null, sweepRegistryFiles = [],
} = {}) {
  if (!needed) {
    return {
      ok: true, flag: null, check: null, present: false,
      hasValidEvidence: false, hasConcreteSkip: false,
      validatedArtifacts: [], missingArtifacts: [], detail: 'not-required',
    };
  }

  const parsed = (report && typeof report === 'object' && 'present' in report)
    ? report
    : parseVisualReport(report);

  // Detected from the project itself unless the caller already knows.
  const hasTarget = sweepTargetRegistered === null
    ? hasSweepTarget(projectPath, { registryFiles: sweepRegistryFiles })
    : !!sweepTargetRegistered;
  const { valid, missing, sweep } = validateVisualArtifacts(parsed.artifacts, projectPath);
  const skipReasonText = [parsed.notes?.notes, parsed.notes?.state, parsed.notesText]
    .filter(Boolean)
    .join(' ');
  const failureNoteText = [parsed.notes?.notes, parsed.notes?.state, parsed.notesText]
    .filter(Boolean)
    .join(' ')
    .trim();

  let hasValidEvidence = false;
  let hasConcreteSkip = false;
  let detail = '';

  if (parsed.check === 'passed') {
    hasValidEvidence = valid.length > 0;
    // With a Sweep target, "passed" has to be backed by Sweep's own artifacts from
    // this run. A screenshot the agent took by hand is fine everywhere else; here
    // the project has a mapped surface set and a comparison lane, and the point of
    // #7054 is that those actually run.
    if (hasValidEvidence && hasTarget && sweep.length === 0) {
      hasValidEvidence = false;
      detail = 'passed with artifacts, but none of them are Sweep artifacts from this run';
    } else {
      detail = hasValidEvidence
        ? `passed with ${valid.length} validated artifact(s)${hasTarget ? `, ${sweep.length} from Sweep` : ''}`
        : 'passed but no valid artifact path';
    }
  } else if (parsed.check === 'failed') {
    // A genuine failure that produced an artifact/log path and a specific note
    // counts as visual work having been done (not "missing evidence").
    hasValidEvidence = valid.length > 0 && failureNoteText.length > 0;
    if (hasValidEvidence && hasTarget && sweep.length === 0) {
      hasValidEvidence = false;
      detail = 'failed with an artifact, but none of them are Sweep artifacts from this run';
    } else {
      detail = hasValidEvidence
        ? 'failed with artifact and note'
        : 'failed without artifact/log or specific note';
    }
  } else if (parsed.check === 'skipped') {
    hasConcreteSkip = isConcreteVisualSkipReason(skipReasonText, { sweepTargetRegistered: hasTarget });
    detail = hasConcreteSkip
      ? 'skipped with concrete blocker'
      : (hasTarget
        ? 'skipped, but this project has a Sweep target — static review is not a blocker'
        : 'skipped without a concrete blocker');
  } else if (!parsed.present) {
    detail = 'no visual report block present';
  } else {
    detail = 'visual report present but VISUAL_CHECK missing/invalid';
  }

  const ok = hasValidEvidence || hasConcreteSkip;
  return {
    ok,
    flag: ok ? null : MISSING_VISUAL_EVIDENCE_FLAG,
    check: parsed.check,
    present: parsed.present,
    hasValidEvidence,
    hasConcreteSkip,
    sweepTargetRegistered: hasTarget,
    sweepArtifacts: sweep,
    validatedArtifacts: valid,
    missingArtifacts: missing,
    detail,
  };
}

// ── Agent instructions ───────────────────────────────────────────────────────
export const VISUAL_VERIFICATION_INSTRUCTIONS = `## Visual Verification Required (this prompt changes UI)

This prompt modifies a user-facing surface (screen, page, panel, drawer, modal,
onboarding, layout, styling, or visible copy). Your completion must include
rendered visual evidence OR a concrete reason it could not be captured.

Do ONE of the following, in order of preference:
1. Run the project's Sweep check / surface capture for the changed screen and
   report the produced artifact/check path.
2. Open the changed screen with browser/Playwright tooling and save a screenshot
   artifact. Save it to Orbit's per-prompt artifact directory or a central
   Orbit-managed artifacts path — NEVER commit screenshots into app source.
3. If neither is possible, report VISUAL_CHECK: skipped with a SPECIFIC blocker
   (e.g. "no runnable dev server command in package.json", "browser tooling
   unavailable", "app start failure", "unknown route", "server start timeout").
   Generic reasons like "not possible" or "unsupported environment" are rejected.

IF THIS PROJECT HAS A SWEEP TARGET (it carries \`.sweep/surfaces.cjs\` or
\`.sweep/surfaces.js\`, or Sweep's targets registry maps it), option 1
is the only one that satisfies the contract, and "static review" is NOT a blocker.
The screens are mapped and reachable, so a skip that only says the project is
configured to skip live visual verification is a decision, not an obstacle — and a
decision is not evidence. Finalization flags it \`missing_visual_evidence\`.

HOW TO RUN SWEEP AGAINST AN ISOLATED ORBIT SERVER (never against the operator's
running Orbit, and never restart theirs):

    # 1. an isolated Orbit on its own config dir and port — the documented shape
    #    from context/sandbox-mode.md
    ORBIT_CONFIG_DIR=~/.orbit-sweep ORBIT_AGENT_SESSIONS=1 \\
      node <worktree>/src/server.js --port 4856

    # 2. point Sweep at it and run the registered target
    cd <Sweep repo>
    ORBIT_BASE_URL=http://127.0.0.1:4856/ SWEEP_TARGET=orbit \\
      node harness/check.js --target orbit

    # 3. stop the isolated server. The operator's Orbit on 4853 must be untouched:
    #    check the PID listening on 4853 before and after.

Sweep writes \`out/orbit/verdict.json\`, \`out/orbit/smoke/_summary.md\` and the
per-surface captures. Report those paths as VISUAL_ARTIFACTS.

Append this EXACT block to your completion output (in addition to the
<completion_report> block):

VISUAL_CHECK: passed | failed | skipped
VISUAL_ARTIFACTS:
- <path or sweep reference>
VISUAL_NOTES:
- route: <route or URL>
- viewport: <viewport if known>
- state: <state or blocker>
- notes: <brief result or specific skip reason>

Rules:
- passed requires at least one real screenshot path or Sweep artifact produced
  during THIS run. Reported paths must be real files — hallucinated paths are
  rejected by finalization.
- for a project WITH a Sweep target, at least one reported artifact must be a
  Sweep artifact from this run (a \`sweep:\` reference or a path under the
  target's Sweep output). Hand-taken screenshots alone do not satisfy it.
- failed requires a specific failure note and any artifact/log path produced.
- skipped requires a concrete blocker in VISUAL_NOTES.`;

export const STATIC_VISUAL_VERIFICATION_INSTRUCTIONS = `## Visual Verification Required (static fallback)

This prompt modifies a user-facing surface, but this project is configured to
skip live browser screenshot verification. Do not open a browser, Playwright,
Puppeteer, or any live session against this project's running app/dashboard.

Use a lighter fallback instead:
1. Review the changed UI code, selectors, copy, and styling for the affected
   screen.
2. Run an available static or non-interactive check when practical, such as a
   syntax check, unit/smoke test, or build check.
3. Report the fallback explicitly so finalization can distinguish this from
   silently skipping verification.

Append this EXACT block to your completion output (in addition to the
<completion_report> block):

VISUAL_CHECK: skipped
VISUAL_ARTIFACTS:
- none
VISUAL_NOTES:
- route: static review
- viewport: n/a
- state: project setting skipLiveVisualVerification active
- notes: Static UI verification performed: <briefly name the code/static checks run>

Rules:
- Do not create or report a live screenshot artifact for this project.
- The notes must mention the project setting and the static verification work performed.`;

// This instruction is independent of whether a particular prompt is classified
// as UI work. Agents frequently discover a need for browser automation only
// after execution begins, so the safe launcher must be discoverable in every
// coding run, including the hand-written capture-script path from #851.
export const AGENT_BROWSER_SAFETY_INSTRUCTIONS = `## Managed browser automation

Use \`node "$env:ORBIT_AGENT_BROWSER_HELPER" -- <command> [args...]\`. Orbit forces
browser launches headless, hidden, with absolute run profiles; limited to one retry.
Failures surface on the queue row. Do not pass --user-data-dir. Visible sessions
require the operator-owned browser controller.`;

export function appendAgentBrowserSafetyInstructions(promptBody, { enabled = true } = {}) {
  if (!enabled) return promptBody || '';
  return `${promptBody || ''}\n\n${AGENT_BROWSER_SAFETY_INSTRUCTIONS}`;
}

/**
 * Build the visual-verification instruction block for injection into a prompt.
 * Returns '' when visual verification is not needed.
 *
 * @param {object} opts  same shape as detectVisualVerificationNeeded
 * @returns {string}
 */
export function buildVisualVerificationSection(opts = {}) {
  const detection = detectVisualVerificationNeeded(opts);
  if (!detection.needed) return '';
  if (skipsLiveVisualVerification(opts.projectMeta)) return STATIC_VISUAL_VERIFICATION_INSTRUCTIONS;
  return VISUAL_VERIFICATION_INSTRUCTIONS;
}

/**
 * Append the visual-verification instructions to a prompt body when needed.
 * No-op (returns body unchanged) when not needed.
 *
 * @param {string} promptBody
 * @param {object} opts  same shape as detectVisualVerificationNeeded
 * @returns {string}
 */
export function appendVisualVerificationInstructions(promptBody, opts = {}) {
  const section = buildVisualVerificationSection({ ...opts, phase: 'assembly' });
  if (!section) return promptBody || '';
  return `${promptBody || ''}\n\n${section}`;
}
