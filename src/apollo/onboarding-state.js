import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  GUIDED_ONBOARDING_ANSWER_KEYS,
  GUIDED_ONBOARDING_PERSISTED_ANSWER_STEPS,
  GUIDED_ONBOARDING_ANSWER_STEPS,
  GUIDED_ONBOARDING_STATE_ORDER,
  GUIDED_ONBOARDING_STEP_CONTRACTS,
  GUIDED_STATE_NEXT,
  ONBOARDING_PROGRESS_STEPS,
} from './onboarding-milestones.js';
import { classifyGuidedAnswerIntent, splitAnswerAndTrailingQuestion, stripGuidedTurnLeadingFillers } from './onboarding-intent.js';
import { readCompletionLog } from '../completion-log.js';

export const APOLLO_GUIDED_ONBOARDING_VERSION = 2;
export const ONBOARDING_ATTEMPT_RING_SIZE = 50;

// GUIDED_STATE_NEXT (runtime advancement allow-list) is derived from the executable step
// contracts and defined in onboarding-milestones.js — a single source of truth for step
// topology. It is re-exported here so every existing GUIDED_STATE_NEXT import site is
// unchanged. See the definition in onboarding-milestones.js for why it lives there (this
// module and that one form an import cycle).
export { GUIDED_STATE_NEXT };

export const APP_DRIVEN_TRANSITION_SOURCES = new Set([
  'reconcile:regression',
  'reconcile:advance',
  'qubic-create',
  'qubic-create-existing',
  'qubic-vanilla-played',
  'qubic-build-complete',
  'dev-resume',
  'tool:orbit_onboarding_prepare_build_prompt',
  'app:build-send',
  'app:build-phase',
  'pieces-intro',
  'app:pieces-phase',
  'post-worlds',
  'worlds-unlocked',
  'agent-already-configured',
  'app:foundation-phase',
  'foundation',
  'pieces-embed',
  'app-icon-embed',
]);

const WARNED_UNCLASSIFIED_FORCE_SOURCES = new Set();

export function isAppDrivenTransitionSource(source) {
  const value = String(source || '');
  return APP_DRIVEN_TRANSITION_SOURCES.has(value) || value.startsWith('skip:');
}

const ANSWER_STATE_BY_KEY = {
  vibe: 'q1_vibe',
  object: 'q3_theme',
  chatSurface: 'foundation_mcp',
};

const NEXT_AFTER_ANSWER = {
  vibe: 'q3_theme',
  object: 'build_prompt_prepare',
  chatSurface: 'foundation_mcp',
};

function answerStepByMilestone(milestone) {
  return GUIDED_ONBOARDING_PERSISTED_ANSWER_STEPS.find((step) => step.milestone === milestone) || null;
}

function cleanAnswer(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text || text === '<answer>') return null;
  return text.slice(0, 500);
}

// #4968 — deterministic answer normalization at record time. The raw guided answer
// (q1_vibe / q3_theme) is what persists, feeds the build prompt, and NAMES the world,
// so framing like "how about basketball?" was leaking straight into the world name
// ("How About Basketball?"). Strip leading interrogative/hedging framing and trailing
// punctuation, collapse whitespace, and title-case where appropriate — WITHOUT ever
// removing the substance (only the framing around it).
const LEADING_FRAMING_PATTERNS = [
  /^how\s+about\s+/i,
  /^what\s+about\s+/i,
  /^how\s+bout\s+/i,
  /^what\s+bout\s+/i,
  /^let'?s\s+do\s+/i,
  /^lets\s+do\s+/i,
  /^let'?s\s+go\s+with\s+/i,
  /^lets\s+go\s+with\s+/i,
  /^can\s+we\s+do\s+/i,
  /^can\s+we\s+/i,
  /^maybe\s+/i,
  /^i\s+think\s+/i,
  /^i\s+want\s+/i,
  /^i['’]d\s+like\s+/i,
  /^(?:yeah|yes|ok(?:ay)?|sure)[\s,;:—-]+/i,
];

// Only peel the edges, retaining a contiguous phrase from the user's reply.
// Repeat so stacked reactions such as "sounds great, please! lol" all disappear.
const TRAILING_FRAMING_PATTERN = /[\s,;:—-]+(?:sounds\s+(?:great|good|fun|cool)|would\s+be\s+(?:cool|fun)|please|i\s+guess|for\s+sure|lol)\s*$/i;

// Minor words kept lowercase inside a title (unless they lead the phrase).
const TITLE_CASE_LOWER_WORDS = new Set([
  'a', 'an', 'and', 'the', 'of', 'or', 'for', 'to', 'in', 'on', 'at', 'by', 'with', 'vs',
]);

function titleCaseAnswer(text) {
  return text
    .split(' ')
    .map((word, index) => {
      if (!word) return word;
      // Preserve intentional capitalization (iPhone, NASA, McDonald) verbatim.
      if (/[A-Z]/.test(word)) return word;
      const lower = word.toLowerCase();
      if (index !== 0 && TITLE_CASE_LOWER_WORDS.has(lower)) return lower;
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

// Defense in depth: a QUESTION must never become an ANSWER.
//
// The intent classifier is the first line of defense, but it is regex-based and is always one
// unenumerated phrasing away from reading a question as content. A live run proved the cost:
// "Hmm, what kinds of worlds even work for this?" was captured at q1_vibe, and the normalizer
// below then stripped the '?' and title-cased it into "Hmm, What Kinds Of Worlds Even Work For
// This" — a plausible-looking world name. It named the world, fed the build prompt, flipped the
// milestone, and got recited back to the user. Nothing downstream ever questioned it.
//
// So this check runs BEFORE the '?' strip on the normalization path — after that strip the
// evidence is gone. Returning null is the existing rejection contract: recordGuidedAnswer
// refuses to store and does NOT advance the step, so the user is simply asked again.
const ANSWER_PROPOSAL_OPENERS = /^(?:how\s+about|what\s+about|what\s+if|can\s+we\s+(?:do|make|use|go\s+with)|could\s+we\s+(?:do|make|use|go\s+with))\b/i;
const ANSWER_INTERROGATIVE_WORD = /\b(?:what|why|how|when|where|who|which|whose)\b/i;
const ANSWER_LEADING_AUX = /^(?:do|does|did|is|are|am|was|were|can|could|should|shall|will|would|have|has|had)\b/i;

export function isQuestionShapedAnswer(value) {
  const raw = String(value ?? '').trim();
  // A statement plus a trailing question still has an answer. Only a pure question is rejected.
  if (splitAnswerAndTrailingQuestion(raw).answer) return false;
  // Only '?'-terminated text can be laundered into a name by the strip below. Bare content
  // ("underwater", "a sea turtle") and statements never reach the rest of this check.
  if (!/\?\s*$/.test(raw)) return false;
  // "hmm, what kinds..." → "what kinds..." so the opener tests see the real first word.
  const core = stripGuidedTurnLeadingFillers(raw);
  // A hedged PROPOSAL is a real answer — "how about a dragon?" must still be captured.
  if (ANSWER_PROPOSAL_OPENERS.test(core)) return false;
  return ANSWER_INTERROGATIVE_WORD.test(core) || ANSWER_LEADING_AUX.test(core);
}

export function normalizeGuidedAnswer(value) {
  const base = cleanAnswer(value);
  if (!base) return null;
  const split = splitAnswerAndTrailingQuestion(base);
  if (!split.answer && isQuestionShapedAnswer(base)) return null;
  // Peel conversational filler first ("hmm, maybe underwater?" → "maybe underwater?") so the
  // framing patterns below see the real first word. Without this the filler survives into the
  // stored value and NAMES the world "Hmm, Maybe Underwater".
  // A mixed reply stores only the declarative sentences, so the saved world name has no question.
  let text = split.answer || stripGuidedTurnLeadingFillers(base);
  // Peel leading framing repeatedly ("maybe how about ..."), but never down to empty —
  // a bare "maybe" IS the substance and must survive.
  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const pattern of LEADING_FRAMING_PATTERNS) {
      const next = text.replace(pattern, '').trim();
      if (next && next !== text) {
        text = next;
        stripped = true;
        break;
      }
    }
  }
  let previous;
  do {
    previous = text;
    text = text.replace(/[?!. ,;:]+$/g, '').trim();
    const next = text.replace(TRAILING_FRAMING_PATTERN, '').trim();
    if (next) text = next; // A bare hedge/reaction may itself be the answer.
  } while (text !== previous);
  text = text.replace(/\s+/g, ' ');
  if (!text) return base; // punctuation/framing only — keep the cleaned original
  return titleCaseAnswer(text);
}

export function normalizeChatSurfaceAnswer(value) {
  const answer = cleanAnswer(value);
  if (!answer) return null;
  if (/\b(?:claude\s*code|codex|terminal|cli|command\s+line|shell)\b/i.test(answer)) return 'terminal';
  if (/\b(?:apollo|right\s+here|here\s+with\s+(?:you|me)|only\s+here)\b/i.test(answer)) return 'apollo';
  if (/\b(?:claude\.ai|chat\s*gpt|cursor|web\s+chat|browser)\b/i.test(answer) || /^claude$/i.test(answer)) return 'connector';
  return null;
}

function emptyState() {
  return {
    sessionId: randomUUID(),
    version: APOLLO_GUIDED_ONBOARDING_VERSION,
    currentStep: 'opening',
    allowedNextSteps: GUIDED_STATE_NEXT.opening,
    answers: { vibe: null, object: null, marks: null, icon: null, chatSurface: null },
    progress: {},
    qubicRegisteredInternal: false,
    qubicVisible: false,
    qubicRegistrationStatus: 'unregistered',
    qubicCreationInProgress: false,
    qubicCreationError: null,
    buildPromptPrepared: false,
    buildPromptQueued: false,
    buildPrompt: {
      status: 'idle',
      prepared: false,
      queued: false,
      promptId: null,
      queueProjectSlug: null,
      approvalId: null,
      preparedAt: null,
      queuedAt: null,
      error: null,
      approvalCard: null,
    },
    stepEvidence: {},
    stepAttempts: [],
    buildInputFingerprints: {},
    completedOnboarding: false,
    migratedFromMarkersAt: null,
    updatedAt: new Date().toISOString(),
  };
}

function answerProgress(answers) {
  const out = {};
  for (const step of GUIDED_ONBOARDING_PERSISTED_ANSWER_STEPS) {
    out[step.milestone] = !!cleanAnswer(answers?.[step.answerKey]);
  }
  return out;
}

function reachedGuidedStep(state = {}, stepName) {
  const currentIndex = GUIDED_ONBOARDING_STATE_ORDER.indexOf(state.currentStep);
  const targetIndex = GUIDED_ONBOARDING_STATE_ORDER.indexOf(stepName);
  return currentIndex >= 0 && targetIndex >= 0 && currentIndex >= targetIndex;
}

function safeReadText(path) {
  try {
    if (!path || !existsSync(path)) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function safeHasFile(path) {
  try {
    return !!path && existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function safeHasDirectory(path) {
  try {
    return !!path && existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function safeListFiles(dir) {
  try {
    if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function hasShippedCompletionEntry(project = {}) {
  const logName = project.completion_log || 'COMPLETION_LOG.md';
  const content = safeReadText(project.path ? join(project.path, logName) : null);
  if (!content) return false;
  return /\|\s*#?\d+[a-z]?\s*\|\s*[^|\r\n]*\bShipped\b/i.test(content) ||
    /\*\*Status:\*\*\s*[^\r\n]*\bShipped\b/i.test(content);
}

function hasThemedQubicIndex(project = {}) {
  const html = safeReadText(project.path ? join(project.path, 'index.html') : null);
  if (!html) return false;
  if (!/Qubic/i.test(html) || !/--mark-p1\s*:/.test(html) || !/--mark-p2\s*:/.test(html)) return false;
  return !/--mark-p1:\s*"X";/.test(html) ||
    !/--mark-p2:\s*"O";/.test(html) ||
    !/<html\b[^>]*\bdata-theme="dark"/i.test(html) ||
    /background-image:\s*var\(--mark-p[12]\)/.test(html);
}

function hasQubicIconArtifacts(project = {}) {
  if (!project.path) return false;
  const imageNames = [
    ...safeListFiles(join(project.path, 'assets', 'images')),
    ...safeListFiles(join(project.path, 'assets', 'icons')),
  ];
  if (imageNames.some((name) => /\.(png|jpe?g|webp|svg)$/i.test(name))) return true;
  return safeHasFile(join(project.path, 'icon.png'));
}

function observeQubicProjectScaffold(cfg = {}) {
  const project = cfg.projects?.qubic || null;
  const projectPath = typeof project?.path === 'string' && project.path.trim()
    ? project.path
    : null;
  const contextDir = projectPath
    ? join(projectPath, project.context_dir || 'context')
    : null;
  const completionLog = projectPath
    ? join(projectPath, project.completion_log || 'COMPLETION_LOG.md')
    : null;
  const observed = {
    gitReady: project?.role === 'build-only' || ['adopted', 'initialized_committed'].includes(project?.git?.state)
      || (project?.git?.state === 'nested_parent_repo' && Boolean(project?.git?.head)),
    registered: !!projectPath,
    directory: safeHasDirectory(projectPath),
    contextFiles: safeListFiles(contextDir).length > 0,
    orbitMd: safeHasFile(projectPath ? join(projectPath, 'ORBIT.md') : null),
    completionLog: completionLog
      ? readCompletionLog(completionLog, { includeContent: false }).existingFiles.length > 0
      : false,
  };
  return {
    met: Object.values(observed).every(Boolean),
    observed,
  };
}

function hasValidQubicProject(cfg = {}) {
  return observeQubicProjectScaffold(cfg).met;
}

function hasQubicPiecesArtifacts(project = {}) {
  if (!project.path) return false;
  return [
    ...safeListFiles(join(project.path, 'assets', 'images')),
    ...safeListFiles(join(project.path, 'assets', 'icons')),
  ].some((name) => /\.(png|jpe?g|webp|svg)$/i.test(name));
}

function isConfiguredAgentValue(value) {
  if (value === true) return true;
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return !!normalized && !['none', 'false', 'disabled', 'not_configured', 'unknown'].includes(normalized);
}

function hasCodingAgentConfigured(cfg = {}) {
  const settings = cfg.settings || {};
  return cfg.claudeAuthMode === 'api_key' ||
    settings.claudeAuthMode === 'api_key' ||
    (isConfiguredAgentValue(settings._detectedClaudePath) && settings._detectedClaudePath !== 'claude') ||
    settings._claudeCliFound === true ||
    settings.codexAuthenticated === true ||
    settings.codexAuthStatus?.authenticated === true ||
    cfg.codexAuthStatus?.authenticated === true ||
    settings.antigravityHealthy === true ||
    settings.googleCliHealthy === true ||
    isConfiguredAgentValue(cfg.agentRunner) ||
    isConfiguredAgentValue(settings.agentRunner) ||
    isConfiguredAgentValue(settings.defaultAgent);
}

function hasMcpConnectionConfigured(cfg = {}) {
  const settings = cfg.settings || {};
  const candidates = [
    cfg.mcpConnections,
    cfg.mcp_servers,
    cfg.mcpServers,
    cfg.servers,
    settings.mcpConnections,
    settings.mcp_servers,
    settings.mcpServers,
  ];
  if (candidates.some((value) => Array.isArray(value) ? value.length > 0 : value && typeof value === 'object' && Object.keys(value).length > 0)) return true;
  return Object.values(cfg.projects || {}).some((project) =>
    Array.isArray(project?.servers) && project.servers.length > 0
  );
}

function isDemoPlaceholderProject(slug, project = {}) {
  const normalizedSlug = String(slug || '').trim().toLowerCase();
  const displayName = String(project.display_name || project.name || '').trim().toLowerCase();
  const tags = Array.isArray(project.tags) ? project.tags.map((tag) => String(tag).toLowerCase()) : [];
  return normalizedSlug === 'qubic' ||
    normalizedSlug === 'demo' ||
    normalizedSlug.includes('demo') ||
    normalizedSlug.includes('sample') ||
    displayName.includes('demo') ||
    displayName.includes('sample') ||
    displayName.includes('daily dev quote') ||
    tags.includes('demo') ||
    tags.includes('sample') ||
    tags.includes('onboarding');
}

function hasFirstRealProjectImported(cfg = {}) {
  return Object.entries(cfg.projects || {}).some(([slug, project]) =>
    project?.path && !isDemoPlaceholderProject(slug, project)
  );
}

function deriveBackHalfProgress(cfg = {}, state = {}, legacyMilestones = {}) {
  const progress = state.progress || {};
  const qubicProject = cfg.projects?.qubic || {};
  const qubicBuilt = progress.qubicBuilt === true ||
    legacyMilestones.qubicBuilt === true ||
    legacyMilestones.qubicPlayed === true ||
    state.buildPrompt?.built === true ||
    state.buildPrompt?.status === 'built' ||
    hasShippedCompletionEntry(qubicProject) ||
    hasThemedQubicIndex(qubicProject);
  return {
    qubicBuilt,
    // Pieces can only be embedded AFTER the game is built, so gate the on-disk fallback
    // (icon.png / assets images) on qubicBuilt — a STALE icon.png from a prior run must not
    // check "Game pieces" before (or independent of) this session's build. Also dropped the
    // firstApolloAction OR: that's a generic "Apollo did something" milestone, not an
    // icon-embed signal, so it was wrongly ticking this step.
    iconsEmbedded: progress.iconsEmbedded === true ||
      progress.icons_embedded === true ||
      legacyMilestones.iconsEmbedded === true ||
      legacyMilestones.icons_embedded === true ||
      (qubicBuilt && hasQubicIconArtifacts(qubicProject)),
    appIconSet: progress.appIconSet === true ||
      legacyMilestones.appIconSet === true,
    worldsUnlocked: progress.worldsUnlocked === true ||
      state.worldsUnlocked === true ||
      legacyMilestones.worldsUnlocked === true,
    agentSetupComplete: progress.agentSetupComplete === true ||
      legacyMilestones.agentSetupComplete === true ||
      hasCodingAgentConfigured(cfg),
    orbitBasicsRead: progress.orbitBasicsRead === true ||
      legacyMilestones.orbitBasicsRead === true,
    firstProjectImported: progress.firstProjectImported === true ||
      legacyMilestones.firstProjectImported === true ||
      hasFirstRealProjectImported(cfg),
    // A selected chat surface and a generated guide only describe an attempted
    // setup. The external MCP server callback is the authoritative completion
    // signal and persists mcpSetupComplete in the onboarding milestones.
    mcpSetupComplete: progress.mcpSetupComplete === true ||
      legacyMilestones.mcpSetupComplete === true,
  };
}

const booleanObservation = (value) => ({ met: value === true, observed: value === true });

export function isGuidedOnboardingEngaged(cfg = {}) {
  const settings = cfg.settings || {};
  const path = settings.onboardingPath || cfg.onboarding?.pathChosen || null;
  const completed = settings.onboardingComplete === true ||
    settings.onboardingMilestones?.completedOnboarding === true ||
    cfg.firstLaunchCompleted === true;
  return path === 'guided' && !completed;
}

// Preserve a stale guided state for support diagnostics without allowing it to
// reactivate Apollo's tour on a veteran, power, or skipped install.
export function disengageInactiveGuidedOnboarding(cfg = {}, { log = console.log, observedPath = null } = {}) {
  const state = cfg.settings?.apolloGuidedOnboarding;
  const settings = cfg.settings || {};
  // observedPath is the path as it stood BEFORE a caller reset the stores in this
  // same pass. normalizeApolloGuidedOnboardingState nulls both stores when they
  // disagree and then calls straight through to here, so the guard below -- which
  // exists specifically to protect in-flight guided work -- was being handed a
  // null path by the very function that had just erased it, and archived a live
  // tour. Observed on 2026-09-11: a state sitting on icons_intro was deleted
  // mid-run, taking currentStep with it, which let later steps fire early.
  const path = settings.onboardingPath || cfg.onboarding?.pathChosen || observedPath || null;
  const completed = settings.onboardingComplete === true ||
    settings.onboardingMilestones?.completedOnboarding === true ||
    cfg.firstLaunchCompleted === true;
  // A path-less opening state is the pre-choice screen, not a veteran install.
  // A path-less state sitting at opening / path_choice is a LIVE pre-choice screen
  // (a fresh OR deliberately re-triggered onboarding), not stale veteran residue.
  // Never disengage it — even after a prior onboarding completed — because deleting
  // the guided state here removes the opening/path_choice currentStep that the
  // /api/onboarding/state path-choice-nonce mint gate requires. Without the nonce the
  // first "choose a path" click 409s and the whole guided rail dies (#5614 regression).
  const atPreChoiceScreen = !path && ['opening', 'path_choice'].includes(state?.currentStep);
  // #5614 fixed the path-less pre-choice case; this is the same over-broad delete one step
  // deeper. A user who finished onboarding once and then RE-triggered guided setup carries a
  // stale completedOnboarding flag, which forces isGuidedOnboardingEngaged() false — so an
  // ADVANCED re-onboarding (path=guided, sitting on a real rail step with recorded answers)
  // would be archived out from under them, wiping fresh progress. Never disengage a state
  // whose current path is guided and whose pointer is on a live, non-terminal rail step. This
  // cannot reactivate a veteran's tour: reactivation is gated by isGuidedOnboardingEngaged
  // (reconcileGuidedOnboardingAtTurnStart keys off engagement, not the state's mere
  // existence), and a genuinely finished veteran sits at 'complete' (excluded here) or on a
  // non-guided path.
  // "Advanced" = the pointer sits strictly past path_choice and before complete, i.e. real
  // rail work (a created Qubic, recorded answers) is in flight. Restricted to that window so a
  // completed veteran whose residual state merely idles at opening/path_choice (no work) still
  // archives as before — only a genuine in-progress re-onboarding is protected.
  const liveIdx = GUIDED_ONBOARDING_STATE_ORDER.indexOf(state?.currentStep);
  const atLiveGuidedStep = path === 'guided'
    && liveIdx > GUIDED_ONBOARDING_STATE_ORDER.indexOf('path_choice')
    && liveIdx < GUIDED_ONBOARDING_STATE_ORDER.indexOf('complete');
  if (!state || typeof state !== 'object' || isGuidedOnboardingEngaged(cfg)
      || (!path && !completed) || atPreChoiceScreen || atLiveGuidedStep) {
    return { changed: false, state: null };
  }
  if (!cfg.settings || typeof cfg.settings !== 'object') cfg.settings = {};
  cfg.settings.apolloGuidedOnboardingArchived = state;
  delete cfg.settings.apolloGuidedOnboarding;
  try { log('[guided-onboarding] disengaged'); } catch { /* diagnostic logging is best effort */ }
  return { changed: true, state };
}

export const GUIDED_ONBOARDING_EVIDENCE_REGISTRY = [
  {
    id: 'guided_path_selected',
    step: 'path_choice',
    observe: (cfg) => {
      const settingsPath = cfg.settings?.onboardingPath;
      const configuredPath = cfg.onboarding?.pathChosen;
      const guided = settingsPath === 'guided' && (!configuredPath || configuredPath === 'guided');
      return { met: guided, observed: guided ? 'guided' : 'not-guided' };
    },
  },
  {
    id: 'qubic_project_scaffold_valid',
    step: 'qubic_create',
    observe: (cfg, state) => {
      const scaffold = observeQubicProjectScaffold(cfg);
      return { ...scaffold, met: scaffold.met && state.qubicProjectShown === true };
    },
  },
  {
    id: 'vanilla_play_return_recorded',
    step: 'qubic_play_vanilla',
    observe: (cfg, state) => booleanObservation(
      state.vanillaPlayReturned === true || cfg.settings?.onboardingMilestones?.qubicVanillaPlayReturned === true,
    ),
  },
  {
    id: 'vibe_answer_recorded',
    step: 'q1_vibe',
    observe: (_cfg, state) => booleanObservation(!!cleanAnswer(state.answers?.vibe)),
  },
  {
    id: 'object_answer_recorded',
    step: 'q3_theme',
    observe: (_cfg, state) => booleanObservation(!!cleanAnswer(state.answers?.object)),
  },
  {
    id: 'build_prompt_prepared',
    step: 'build_prompt_prepare',
    observe: (_cfg, state) => booleanObservation(
      state.buildPromptPrepared === true ||
      state.buildPrompt?.prepared === true ||
      ['ready_for_approval', 'queued', 'built'].includes(state.buildPrompt?.status),
    ),
  },
  {
    id: 'build_prompt_approved_or_queued',
    step: 'build_prompt_approval',
    observe: (_cfg, state) => booleanObservation(
      state.buildPromptQueued === true ||
      state.buildPrompt?.queued === true ||
      ['queued', 'built'].includes(state.buildPrompt?.status),
    ),
  },
  {
    id: 'qubic_build_completed',
    step: 'build_prompt_queued',
    observe: (cfg, state) => {
      const project = cfg.projects?.qubic || {};
      return booleanObservation(
        state.buildPrompt?.built === true ||
        state.buildPrompt?.status === 'built' ||
        cfg.settings?.onboardingMilestones?.qubicBuilt === true ||
        hasShippedCompletionEntry(project) ||
        hasThemedQubicIndex(project),
      );
    },
  },
  {
    id: 'themed_play_return_recorded',
    step: 'qubic_play_themed',
    observe: (cfg, state) => booleanObservation(
      state.themedPlayReturned === true || cfg.settings?.onboardingMilestones?.qubicThemedPlayReturned === true,
    ),
  },
  {
    id: 'pieces_embedded',
    step: 'icons_intro',
    // No raw on-disk artifact sniff: the themed build (and stale prior-run assets) drop images
    // under assets/, which used to trip this true BEFORE the user made custom pieces and made
    // reconciliation skip the Image Studio step entirely (review finding #4). The truthful
    // signals are the embed milestone and the durable stepEvidence the real embed transition
    // records (deriveEvidenceSnapshot ORs durable evidence in) — a false negative here merely
    // re-offers the step, which is the safe direction; a false positive silently skips it.
    observe: (cfg) => booleanObservation(
      cfg.settings?.onboardingMilestones?.iconsEmbedded === true ||
      cfg.settings?.onboardingMilestones?.icons_embedded === true,
    ),
  },
  {
    id: 'app_icon_set',
    step: 'app_icon_intro',
    // Likewise no bare icon.png sniff — a STALE icon.png from a prior run must not skip the
    // app-icon step (review finding #4). Trust the milestone + durable evidence.
    observe: (cfg) => booleanObservation(
      cfg.settings?.onboardingMilestones?.appIconSet === true,
    ),
  },
  {
    id: 'embed_step_completed',
    step: 'icons_embed',
    observe: (cfg, state) => booleanObservation(
      state.worldsUnlocked === true || cfg.settings?.onboardingMilestones?.worldsUnlocked === true,
    ),
  },
  {
    id: 'coding_agent_configured',
    step: 'foundation_agent',
    observe: (cfg) => booleanObservation(
      cfg.settings?.onboardingMilestones?.agentSetupComplete === true || hasCodingAgentConfigured(cfg),
    ),
  },
  {
    id: 'mcp_connection_configured',
    step: 'foundation_mcp',
    // ONLY the onboarding-specific completion signal counts — NOT hasMcpConnectionConfigured,
    // which is true for any pre-existing MCP server the user already has. A power user with
    // connectors was auto-skipped past the MCP step (onboarding MCP = connecting THIS chat
    // surface to THIS Orbit, which a generic server does not prove). mcpSetupComplete is the
    // authoritative external-MCP-session callback, exactly as the comment on the progress
    // derivation already states.
    observe: (cfg) => booleanObservation(
      cfg.settings?.onboardingMilestones?.mcpSetupComplete === true,
    ),
  },
  {
    id: 'first_real_project_imported',
    step: 'foundation_import',
    observe: (cfg) => booleanObservation(
      cfg.settings?.onboardingMilestones?.firstProjectImported === true || hasFirstRealProjectImported(cfg),
    ),
  },
  {
    id: 'orbit_guide_completed',
    step: 'foundation_orbit_doc',
    observe: (cfg, state) => booleanObservation(
      state.orbitBasicsRead === true || cfg.settings?.onboardingMilestones?.orbitBasicsRead === true,
    ),
  },
];

const CONTRACT_ONLY_EVIDENCE_REGISTRY = [
  {
    id: 'guided_tour_declined',
    step: 'complete',
    observe: (_cfg, state) => booleanObservation(state.guidedTourDeclined === true),
  },
  {
    id: 'custom_vibe_confirmed',
    step: 'q1_vibe_confirm',
    // Reads only the durable confirmation flag — never state.progress, which is a DERIVED
    // field that evidence observation must not depend on (the evidence-purity invariant; see
    // the reconciliation test). The old `|| state.progress?.customVibeConfirmed` branch was
    // also dead: customVibeConfirmed is written nowhere, so custom_vibe_confirmed is satisfied
    // today only through the vibe_answer_did_not_require_confirmation sibling.
    observe: (_cfg, state) => booleanObservation(state.customVibeConfirmed === true),
  },
  {
    id: 'vibe_answer_did_not_require_confirmation',
    step: 'q1_vibe_confirm',
    observe: (_cfg, state) => booleanObservation(
      !!cleanAnswer(state.answers?.vibe) && state.customVibeConfirmationRequired !== true,
    ),
  },
  {
    id: 'pieces_step_declined',
    step: 'icons_intro',
    observe: (_cfg, state) => booleanObservation(state.piecesStepDeclined === true),
  },
  {
    id: 'app_icon_step_declined',
    step: 'app_icon_intro',
    observe: (_cfg, state) => booleanObservation(state.appIconStepDeclined === true),
  },
  {
    id: 'worlds_unlock_declined',
    step: 'icons_embed',
    observe: (_cfg, state) => booleanObservation(state.worldsUnlockDeclined === true),
  },
  // Skipping MCP must NOT report MCP as connected, but it must still let onboarding finish.
  // Without this the step's donePredicate could only ever be satisfied by a real external MCP
  // session, so turn-start reconciliation pulled currentStep straight back to foundation_mcp and
  // a terminal-only user was stuck at 10/13 forever.
  {
    id: 'mcp_step_declined',
    step: 'foundation_mcp',
    observe: (_cfg, state) => booleanObservation(state.mcpSetupSkipped === true),
  },
  // The import step's own copy tells the user Qubic is a real project they can keep building
  // on. Saying "done" with only Qubic is that choice, and the tour must be able to move on.
  // Without this the final step's entry check rejected the move, and on 2026-09-13 onboarding
  // narrated the Guide step it had never entered: no pulse, and the Guide click did nothing.
  {
    id: 'first_project_kept_qubic',
    step: 'foundation_import',
    observe: (_cfg, state) => booleanObservation(state.firstProjectKeptQubic === true),
  },
  {
    id: 'orbit_guide_declined',
    step: 'foundation_orbit_doc',
    observe: (_cfg, state) => booleanObservation(state.orbitGuideDeclined === true),
  },
  {
    id: 'onboarding_complete',
    step: 'complete',
    observe: (cfg, state) => booleanObservation(
      state.completedOnboarding === true || cfg.settings?.onboardingMilestones?.completedOnboarding === true,
    ),
  },
];

export const ONBOARDING_CONTRACT_EVIDENCE_REGISTRY = Object.freeze([
  ...GUIDED_ONBOARDING_EVIDENCE_REGISTRY,
  ...CONTRACT_ONLY_EVIDENCE_REGISTRY,
]);

const VALID_ATTEMPT_OUTCOMES = new Set(['started', 'succeeded', 'failed', 'declined', 'cancelled']);
export const ONBOARDING_ATTEMPT_ACTIONS_BY_STEP = Object.freeze({
  opening: ['choose_path', 'decline_tour'],
  path_choice: ['choose_path', 'decline_tour'],
  qubic_create: ['create_qubic', 'decline_tour'],
  qubic_play_vanilla: ['play_vanilla', 'decline_tour'],
  q1_vibe: ['record_vibe', 'decline_tour'],
  q1_vibe_confirm: ['confirm_custom_vibe', 'decline_tour'],
  q3_theme: ['choose_object', 'decline_tour'],
  build_prompt_prepare: ['prepare_build_prompt', 'decline_tour'],
  build_prompt_approval: ['approve_build_prompt', 'decline_tour'],
  build_prompt_queued: ['build_qubic', 'decline_tour'],
  qubic_play_themed: ['play_themed', 'decline_tour'],
  icons_intro: ['generate_game_pieces', 'skip_game_pieces', 'decline_tour'],
  app_icon_intro: ['generate_app_icon', 'skip_app_icon', 'decline_tour'],
  // The worlds unlock IS this step's action, and it records both outcomes. Without it in
  // the table every attempt was rejected as an unknown step/action pair, so the one step
  // whose completion is a deterministic server action left no attempt trail at all.
  icons_embed: ['embed_qubic_pieces', 'unlock_qubic_worlds', 'decline_tour'],
  foundation_agent: ['configure_coding_agent', 'decline_tour'],
  foundation_mcp: ['generate_mcp_guide', 'skip_mcp_setup', 'decline_tour'],
  foundation_import: ['import_first_project', 'decline_tour'],
  foundation_orbit_doc: ['review_orbit_guide', 'skip_orbit_guide', 'decline_tour'],
  complete: ['finish_onboarding'],
});

const SUCCESS_EVIDENCE_BY_ATTEMPT = Object.freeze({
  'path_choice:choose_path:succeeded': 'guided_path_selected',
  'qubic_create:create_qubic:succeeded': 'qubic_project_scaffold_valid',
  'qubic_play_vanilla:play_vanilla:succeeded': 'vanilla_play_return_recorded',
  'q1_vibe:record_vibe:succeeded': 'vibe_answer_recorded',
  'q1_vibe_confirm:confirm_custom_vibe:succeeded': 'custom_vibe_confirmed',
  'q3_theme:choose_object:succeeded': 'object_answer_recorded',
  'build_prompt_prepare:prepare_build_prompt:succeeded': 'build_prompt_prepared',
  'build_prompt_approval:approve_build_prompt:succeeded': 'build_prompt_approved_or_queued',
  'build_prompt_queued:build_qubic:succeeded': 'qubic_build_completed',
  'qubic_play_themed:play_themed:succeeded': 'themed_play_return_recorded',
  'icons_intro:generate_game_pieces:succeeded': 'pieces_embedded',
  'icons_intro:skip_game_pieces:declined': 'pieces_step_declined',
  'app_icon_intro:generate_app_icon:succeeded': 'app_icon_set',
  'app_icon_intro:skip_app_icon:declined': 'app_icon_step_declined',
  'icons_embed:embed_qubic_pieces:succeeded': 'embed_step_completed',
  'icons_embed:unlock_qubic_worlds:succeeded': 'embed_step_completed',
  'foundation_agent:configure_coding_agent:succeeded': 'coding_agent_configured',
  'foundation_mcp:skip_mcp_setup:declined': 'mcp_step_declined',
  'foundation_import:import_first_project:succeeded': 'first_real_project_imported',
  'foundation_orbit_doc:review_orbit_guide:succeeded': 'orbit_guide_completed',
  'foundation_orbit_doc:skip_orbit_guide:declined': 'orbit_guide_declined',
  'complete:finish_onboarding:succeeded': 'onboarding_complete',
});

function contractStrictMode() {
  return process.env.NODE_ENV !== 'production';
}

function traceContractViolation(code, details = {}, trace = null) {
  const payload = {
    type: 'onboarding-contract-violation',
    code,
    ...(details.evidenceId ? { evidenceId: details.evidenceId } : {}),
    ...(details.step ? { step: details.step } : {}),
    ...(details.requestedStep ? { requestedStep: details.requestedStep } : {}),
  };
  if (typeof trace === 'function') trace(payload);
  else console.error(`[onboarding-contract] ${JSON.stringify(payload)}`);
  return payload;
}

function failContractClosed(code, details = {}, trace = null) {
  if (contractStrictMode()) {
    const error = new Error(`Onboarding contract violation: ${code}`);
    error.code = code;
    error.details = details;
    throw error;
  }
  traceContractViolation(code, details, trace);
  return { met: false, unmetEvidenceIds: details.evidenceId ? [details.evidenceId] : [], invalid: true };
}

export function deriveEvidenceSnapshot(cfg = {}, state = {}, {
  registry = ONBOARDING_CONTRACT_EVIDENCE_REGISTRY,
  trace = null,
} = {}) {
  if (!Array.isArray(registry)) return failContractClosed('malformed-evidence-registry', {}, trace);
  const evidence = {};
  const steps = {};
  const ids = new Set();
  let invalid = false;
  for (const entry of registry) {
    const id = typeof entry?.id === 'string' ? entry.id : null;
    if (!id || typeof entry.observe !== 'function') {
      failContractClosed('malformed-evidence-observer', { evidenceId: id || undefined, step: entry?.step }, trace);
      invalid = true;
      continue;
    }
    if (ids.has(id)) {
      failContractClosed('duplicate-evidence-id', { evidenceId: id, step: entry.step }, trace);
      invalid = true;
      evidence[id] = false;
      continue;
    }
    ids.add(id);
    steps[id] = entry.step;
    let observed;
    try {
      observed = entry.observe(cfg, state) || {};
    } catch {
      failContractClosed('throwing-evidence-observer', { evidenceId: id, step: entry.step }, trace);
      invalid = true;
      evidence[id] = false;
      continue;
    }
    const durable = state.stepEvidence?.[id]?.met === true;
    evidence[id] = id === 'qubic_project_scaffold_valid' ? observed.met === true : durable || observed.met === true;
  }
  return { evidence, steps, knownEvidenceIds: ids, invalid, trace };
}

function referencedEvidenceIds(predicate, out = new Set()) {
  if (!predicate || typeof predicate !== 'object' || Array.isArray(predicate)) return [...out];
  if (typeof predicate.evidence === 'string') out.add(predicate.evidence);
  for (const child of predicate.allOf || predicate.anyOf || []) referencedEvidenceIds(child, out);
  if (predicate.not) referencedEvidenceIds(predicate.not, out);
  return [...out];
}

export function evaluateEvidencePredicate(predicate, snapshot) {
  const trace = snapshot?.trace || null;
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.evidence || !(snapshot.knownEvidenceIds instanceof Set)) {
    return failContractClosed('malformed-evidence-snapshot', {}, trace);
  }
  if (!predicate || typeof predicate !== 'object' || Array.isArray(predicate)) {
    return failContractClosed('malformed-predicate', {}, trace);
  }
  const keys = ['evidence', 'allOf', 'anyOf', 'not', 'constant'].filter((key) => Object.hasOwn(predicate, key));
  if (keys.length !== 1) return failContractClosed('malformed-predicate', {}, trace);
  const operator = keys[0];
  if (operator === 'evidence') {
    const id = predicate.evidence;
    if (typeof id !== 'string' || !snapshot.knownEvidenceIds.has(id)) {
      return failContractClosed('unknown-evidence-id', { evidenceId: typeof id === 'string' ? id : undefined }, trace);
    }
    const met = snapshot.invalid !== true && snapshot.evidence[id] === true;
    return { met, unmetEvidenceIds: met ? [] : [id] };
  }
  if (operator === 'constant') {
    if (typeof predicate.constant !== 'boolean') return failContractClosed('malformed-predicate', {}, trace);
    return { met: predicate.constant, unmetEvidenceIds: [] };
  }
  if (operator === 'not') {
    const child = evaluateEvidencePredicate(predicate.not, snapshot);
    if (child.invalid) return child;
    return { met: !child.met, unmetEvidenceIds: child.met ? referencedEvidenceIds(predicate.not) : [] };
  }
  const children = predicate[operator];
  if (!Array.isArray(children) || children.length === 0) {
    return failContractClosed(`empty-${operator}`, {}, trace);
  }
  const results = children.map((child) => evaluateEvidencePredicate(child, snapshot));
  if (results.some((result) => result.invalid)) {
    return { met: false, unmetEvidenceIds: [...new Set(results.flatMap((result) => result.unmetEvidenceIds || []))], invalid: true };
  }
  const met = operator === 'allOf' ? results.every((result) => result.met) : results.some((result) => result.met);
  return {
    met,
    unmetEvidenceIds: met ? [] : [...new Set(results.flatMap((result) => result.unmetEvidenceIds || []))],
  };
}

export function evaluateGuidedOnboardingStepContract(cfg, state, step) {
  const contract = GUIDED_ONBOARDING_STEP_CONTRACTS[step];
  if (!contract) return failContractClosed('missing-step-contract', { step });
  const snapshot = deriveEvidenceSnapshot(cfg, state);
  return {
    step,
    entryCondition: evaluateEvidencePredicate(contract.entryCondition, snapshot),
    donePredicate: evaluateEvidencePredicate(contract.donePredicate, snapshot),
  };
}

function recordEvidenceOnState(state, { id, at = new Date().toISOString(), source = 'app' } = {}) {
  const known = new Set(ONBOARDING_CONTRACT_EVIDENCE_REGISTRY.map((entry) => entry.id));
  if (!known.has(id)) return false;
  if (!state.stepEvidence || typeof state.stepEvidence !== 'object') state.stepEvidence = {};
  if (!state.stepEvidence[id]) {
    state.stepEvidence[id] = {
      met: true,
      at: String(at || new Date().toISOString()),
      source: String(source || 'app').slice(0, 180),
    };
  }
  return true;
}

export function recordOnboardingEvidence(cfg, { id, at = new Date().toISOString(), source = 'app' } = {}) {
  const { state } = normalizeApolloGuidedOnboardingState(cfg);
  if (!recordEvidenceOnState(state, { id, at, source })) {
    traceContractViolation('unknown-evidence-id', { evidenceId: typeof id === 'string' ? id : undefined });
    return { ok: false, reason: 'unknown-evidence-id', state };
  }
  cfg.settings.apolloGuidedOnboarding = state;
  return { ok: true, state, evidence: state.stepEvidence[id] };
}

export function recordOnboardingStepAttempt(cfg, {
  step,
  action,
  outcome,
  at = new Date().toISOString(),
} = {}) {
  const { state } = normalizeApolloGuidedOnboardingState(cfg);
  if (!VALID_ATTEMPT_OUTCOMES.has(outcome)) {
    traceContractViolation('unknown-attempt-outcome', { step });
    return { ok: false, reason: 'unknown-attempt-outcome', state };
  }
  if (!ONBOARDING_ATTEMPT_ACTIONS_BY_STEP[step]?.includes(action)) {
    traceContractViolation('unknown-step-action-pair', { step });
    return { ok: false, reason: 'unknown-step-action-pair', state };
  }
  const attempt = { step, action, outcome, at: String(at || new Date().toISOString()) };
  state.stepAttempts = [...(Array.isArray(state.stepAttempts) ? state.stepAttempts : []), attempt]
    .slice(-ONBOARDING_ATTEMPT_RING_SIZE);
  const evidenceId = SUCCESS_EVIDENCE_BY_ATTEMPT[`${step}:${action}:${outcome}`];
  if (evidenceId) recordEvidenceOnState(state, { id: evidenceId, at: attempt.at, source: `attempt:${action}:${outcome}` });
  cfg.settings.apolloGuidedOnboarding = state;
  return { ok: true, state, attempt, evidenceId: evidenceId || null };
}

export function deriveGuidedOnboardingReality(cfg = {}, state = {}) {
  if (state.guidedTourDeclined === true || state.stepEvidence?.guided_tour_declined?.met === true) {
    return { currentStep: 'complete', step: 'complete', firstUnmet: null, evidence: [] };
  }
  const evidence = GUIDED_ONBOARDING_EVIDENCE_REGISTRY.map((entry) => {
    const result = entry.observe(cfg, state) || {};
    const durable = state.stepEvidence?.[entry.id]?.met === true;
    return {
      id: entry.id,
      step: entry.step,
      met: durable || result.met === true,
      observed: result.observed,
    };
  });
  // Reality = the first step in order whose CONTRACT donePredicate is unmet — evaluated with
  // the same predicate engine transitions use, over the FULL evidence registry. The old code
  // scanned one hand-picked success id per step, so it was blind to a step satisfied by its
  // declared ALTERNATIVE (a decline/skip/confirmation whose id lives in the contract-only
  // registry). That blindness bounced a user who legitimately declined worlds-unlock/pieces
  // back onto the step every turn, and — for q1_vibe_confirm, which has no reality-registry
  // entry at all — made reconcile force an illegal advance and throw. Driving reality from
  // the contracts keeps it in lockstep with validateGuidedTransitionContracts.
  const snapshot = deriveEvidenceSnapshot(cfg, state);
  let firstUnmetStep = null;
  let firstUnmetId = null;
  for (const step of GUIDED_ONBOARDING_STATE_ORDER) {
    const contract = GUIDED_ONBOARDING_STEP_CONTRACTS[step];
    if (!contract) continue;
    const done = evaluateEvidencePredicate(contract.donePredicate, snapshot);
    if (!done.met) {
      firstUnmetStep = step;
      firstUnmetId = (done.unmetEvidenceIds && done.unmetEvidenceIds[0]) || null;
      break;
    }
  }
  const currentStep = firstUnmetStep || 'complete';
  return {
    currentStep,
    step: currentStep,
    firstUnmet: firstUnmetId,
    evidence,
  };
}

function reconciliationBriefing({ direction, to }) {
  if (to === 'qubic_create') {
    return {
      finding: "Qubic isn't in your Projects anymore.",
      action: 'I moved us back one step.',
      framing: "Qubic isn't in your Projects anymore, so I moved us back one step. I can create it again when you're ready.",
    };
  }
  const moved = direction === 'regression' ? 'back' : 'ahead';
  return {
    finding: direction === 'regression'
      ? 'Something from an earlier setup step is no longer finished.'
      : 'Orbit found that the earlier setup work is already finished.',
    action: `I moved us ${moved} to the next thing that needs your attention.`,
    framing: direction === 'regression'
      ? `Something from an earlier setup step needs attention, so I moved us ${moved}. We can take care of it together.`
      : `The earlier setup work is already finished, so I moved us ${moved} to what comes next.`,
  };
}

export function reconcileGuidedOnboardingAtTurnStart(cfg = {}) {
  if (!isGuidedOnboardingEngaged(cfg)) {
    return { changed: false, disengaged: true, direction: null, source: null, from: null, to: null, evidence: [], briefing: null };
  }
  const existingState = cfg.settings?.apolloGuidedOnboarding;
  const stateForReality = existingState && typeof existingState === 'object'
    ? existingState
    : emptyState();
  const reality = deriveGuidedOnboardingReality(cfg, stateForReality);
  const from = GUIDED_ONBOARDING_STATE_ORDER.includes(stateForReality.currentStep)
    ? stateForReality.currentStep
    : 'opening';
  const to = reality.currentStep;
  if (from === to) {
    return { changed: false, direction: null, source: null, from, to, evidence: reality.evidence, briefing: null };
  }

  normalizeApolloGuidedOnboardingState(cfg);
  const fromIndex = GUIDED_ONBOARDING_STATE_ORDER.indexOf(from);
  const toIndex = GUIDED_ONBOARDING_STATE_ORDER.indexOf(to);
  const direction = toIndex < fromIndex ? 'regression' : 'advance';
  const source = `reconcile:${direction}`;
  const transition = transitionGuidedOnboardingState(cfg, to, { source, force: true });
  if (!transition.ok) {
    throw new Error(`Guided onboarding reconciliation rejected: ${transition.reason || 'unknown'}`);
  }
  const at = new Date().toISOString();
  transition.state.lastReconciliation = {
    source,
    from,
    to,
    direction,
    evidence: reality.evidence,
    at,
  };
  cfg.settings.apolloGuidedOnboarding = transition.state;
  return {
    changed: true,
    direction,
    source,
    from,
    to,
    evidence: reality.evidence,
    briefing: reconciliationBriefing({ direction, to }),
  };
}

export function normalizeApolloGuidedOnboardingState(cfg, { persistMigration = true } = {}) {
  if (!cfg.settings || typeof cfg.settings !== 'object') cfg.settings = {};
  if (!cfg.onboarding || typeof cfg.onboarding !== 'object') cfg.onboarding = {};
  // A reset seam used to leave these stores disagreeing. Fail safe by reopening
  // path choice rather than accepting either stale value as authority.
  const settingsPath = cfg.settings.onboardingPath;
  const configuredPath = cfg.onboarding.pathChosen;
  // settings.onboardingPath predates config.onboarding.pathChosen, so preserve a
  // settings-only legacy guided session by backfilling its newer mirror. A
  // config-only value is the reset seam; it is never trusted on its own.
  const pathStoresDisagree = (configuredPath && !settingsPath) ||
    (settingsPath && configuredPath && settingsPath !== configuredPath);
  if (pathStoresDisagree) {
    cfg.settings.onboardingPath = null;
    cfg.onboarding.pathChosen = null;
  } else if (settingsPath && !configuredPath) {
    cfg.onboarding.pathChosen = settingsPath;
  }
  // Pass the path we saw on entry. When the reset above fired, cfg no longer
  // carries it, and "we just reset the path stores" is the LEAST safe moment to
  // let a delete decide it is looking at a finished veteran.
  const disengaged = disengageInactiveGuidedOnboarding(cfg, {
    observedPath: pathStoresDisagree ? (settingsPath || configuredPath || null) : null,
  });
  if (disengaged.changed) {
    return { state: null, changed: disengaged.changed || pathStoresDisagree, disengaged: true };
  }
  const hasExistingState = cfg.settings.apolloGuidedOnboarding && typeof cfg.settings.apolloGuidedOnboarding === 'object';
  let existing = cfg.settings.apolloGuidedOnboarding && typeof cfg.settings.apolloGuidedOnboarding === 'object'
    ? cfg.settings.apolloGuidedOnboarding
    : {};
  const resetForV2 = hasExistingState && existing.version !== APOLLO_GUIDED_ONBOARDING_VERSION;
  if (resetForV2) {
    // v1 encoded a different guided order. Do not partially migrate ordering-dependent
    // fields such as currentStep, answers, custom element progress, transition history,
    // or build flags; external config like account/project registration remains outside
    // this fresh v2 guided-state object.
    existing = {};
  }
  const state = { ...emptyState(), ...existing };
  state.answers = { ...emptyState().answers, ...(existing.answers || {}) };
  state.buildPrompt = { ...emptyState().buildPrompt, ...(existing.buildPrompt || {}) };
  state.stepEvidence = existing.stepEvidence && typeof existing.stepEvidence === 'object' ? { ...existing.stepEvidence } : {};
  state.stepAttempts = Array.isArray(existing.stepAttempts) ? existing.stepAttempts.slice(-ONBOARDING_ATTEMPT_RING_SIZE) : [];
  state.buildInputFingerprints = existing.buildInputFingerprints && typeof existing.buildInputFingerprints === 'object'
    ? { ...existing.buildInputFingerprints }
    : {};

  const legacyAnswers = cfg.settings.apolloOnboardingAnswers || {};
  let migrated = false;
  if (!resetForV2) {
    for (const step of GUIDED_ONBOARDING_PERSISTED_ANSWER_STEPS) {
      const legacyValue = cleanAnswer(legacyAnswers[step.milestone]);
      if (!cleanAnswer(state.answers[step.answerKey]) && legacyValue) {
        state.answers[step.answerKey] = legacyValue;
        migrated = true;
      }
    }
  }
  if (migrated && !state.migratedFromMarkersAt) state.migratedFromMarkersAt = new Date().toISOString();

  const legacyMilestones = {};
  state.qubicRegisteredInternal = state.qubicRegisteredInternal === true || hasValidQubicProject(cfg);
  state.qubicVisible = state.qubicVisible === true || legacyMilestones.qubicRevealed === true || cfg.projects?.qubic?.hiddenUntilBuilt === false;
  state.buildPromptQueued = state.buildPromptQueued === true || legacyMilestones.qubicBuildQueued === true;
  if (state.buildPromptQueued === true) state.qubicRegistrationStatus = 'build_queued';
  else if (state.qubicVisible === true) state.qubicRegistrationStatus = 'registered_visible';
  else if (state.qubicRegisteredInternal === true) state.qubicRegistrationStatus = 'registered_hidden';
  else state.qubicRegistrationStatus = 'unregistered';
  if (state.buildPromptQueued === true) {
    const existingStatus = String(state.buildPrompt.status || '').toLowerCase();
    const truthfulStatus = state.buildPrompt.built === true || existingStatus === 'built'
      ? 'built'
      : ['running', 'completed', 'failed'].includes(existingStatus)
        ? existingStatus
        : 'queued';
    state.buildPrompt = {
      ...state.buildPrompt,
      status: truthfulStatus,
      prepared: true,
      queued: true,
    };
  } else if (state.buildPromptPrepared === true && state.buildPrompt.status === 'idle') {
    state.buildPrompt = { ...state.buildPrompt, status: 'ready_for_approval', prepared: true };
  }
  state.completedOnboarding = state.completedOnboarding === true || legacyMilestones.completedOnboarding === true;
  const derivedBackHalfProgress = deriveBackHalfProgress(cfg, state, legacyMilestones);
  state.progress = {
    ...answerProgress(state.answers),
    qubicBuildQueued: state.buildPromptQueued === true,
    ...derivedBackHalfProgress,
  };

  state.allowedNextSteps = GUIDED_STATE_NEXT[state.currentStep] || [];
  state.updatedAt = state.updatedAt || new Date().toISOString();
  // Publish the normalized fields INTO the object that was already on the config rather
  // than swapping a fresh one in. Replacing it orphaned every reference a caller had taken
  // before this call - and because recordOnboardingStepAttempt / transitionGuidedOnboarding-
  // State / recordGuidedOnboardingAnswer / recordBuildInputFingerprint / goBack / revise all
  // begin by normalizing, ANY of them silently discarded a `gs.foo = ...` written afterwards.
  // That is what dropped worldsOfferPending in the app-icon skip tail and made the guided
  // worlds offer ask twice, spending the user's first "yes" (live, 21:14:22 -> 21:14:27).
  // Keeping identity stable retires the hazard class instead of policing it call site by
  // call site. `state` still carries every key `existing` had, so the delete pass only fires
  // for the v2 reset above, where `existing` was deliberately emptied and stale v1 fields
  // must not survive.
  const liveState = cfg.settings.apolloGuidedOnboarding;
  if (liveState && typeof liveState === 'object' && !Array.isArray(liveState)) {
    for (const key of Object.keys(liveState)) {
      if (!Object.prototype.hasOwnProperty.call(state, key)) delete liveState[key];
    }
    Object.assign(liveState, state);
  } else {
    cfg.settings.apolloGuidedOnboarding = state;
  }
  return {
    state: cfg.settings.apolloGuidedOnboarding,
    changed: (!existing.sessionId || migrated || resetForV2 || pathStoresDisagree || (settingsPath && !configuredPath)) && persistMigration,
  };
}

export function getGuidedSessionAnswers(state = {}) {
  const answers = state.answers || {};
  const out = {};
  for (const step of GUIDED_ONBOARDING_ANSWER_STEPS) {
    const value = cleanAnswer(answers[step.answerKey]);
    if (value) out[step.milestone] = value;
  }
  return out;
}

function applyGuidedStepPointer(state, nextStep) {
  state.currentStep = nextStep;
  state.allowedNextSteps = GUIDED_STATE_NEXT[nextStep] || [];
  return state;
}

export function currentGuidedAnswerStep(state = {}) {
  const answers = state.answers || {};
  for (const step of GUIDED_ONBOARDING_PERSISTED_ANSWER_STEPS) {
    if (!cleanAnswer(answers[step.answerKey])) {
      const expectedState = ANSWER_STATE_BY_KEY[step.answerKey];
      if (state.currentStep && state.currentStep !== expectedState) return null;
      return step;
    }
  }
  return null;
}

export function goBackGuidedOnboardingAnswer(cfg) {
  const { state } = normalizeApolloGuidedOnboardingState(cfg);
  if (!cfg.settings || typeof cfg.settings !== 'object') cfg.settings = {};

  state.answers = { ...emptyState().answers, ...(state.answers || {}), vibe: null, object: null };
  state.progress = { ...(state.progress || {}), q1_vibe_chosen: false, q3_theme_chosen: false };
  if (cfg.settings.apolloOnboardingAnswers && typeof cfg.settings.apolloOnboardingAnswers === 'object') {
    delete cfg.settings.apolloOnboardingAnswers.q1_vibe_chosen;
    delete cfg.settings.apolloOnboardingAnswers.q3_theme_chosen;
  }
  if (cfg.settings.onboardingMilestones && typeof cfg.settings.onboardingMilestones === 'object') {
    delete cfg.settings.onboardingMilestones.q1_vibe_chosen;
    delete cfg.settings.onboardingMilestones.q3_theme_chosen;
  }
  applyGuidedStepPointer(state, 'q1_vibe');
  state.updatedAt = new Date().toISOString();
  state.lastTransitionSource = 'user-back';
  cfg.settings.apolloGuidedOnboarding = state;
  return normalizeApolloGuidedOnboardingState(cfg).state;
}

export function recordGuidedOnboardingAnswer(cfg, {
  milestone,
  answerKey,
  value,
  source = 'user',
  answerIntent = null,
} = {}) {
  let { state } = normalizeApolloGuidedOnboardingState(cfg);
  const step = answerKey
    ? GUIDED_ONBOARDING_PERSISTED_ANSWER_STEPS.find((item) => item.answerKey === answerKey)
    : (answerStepByMilestone(milestone) || currentGuidedAnswerStep(state));
  if (!step) return { ok: false, reason: 'unknown-answer-key', state };

  const expected = currentGuidedAnswerStep(state);
  if (!expected || expected.answerKey !== step.answerKey) {
    return { ok: false, reason: 'illegal-transition', expected: expected?.answerKey || null, received: step.answerKey, state };
  }

  // Separate from onboarding-workflow-tools classifyOnboardingAnswerInput: that
  // broader server-side seam is a userSpoke proxy, while this guards answer persistence only.
  // Chat ingress passes the already-frozen turn result through `answerIntent` so
  // this persistence guard does not independently classify the same user turn.
  // Direct/legacy consumers retain the original string-classifier contract.
  const intent = ['proceed', 'back', 'repeat', 'stuck', 'clarify'].includes(answerIntent)
    ? answerIntent
    : classifyGuidedAnswerIntent(value);
  if (intent !== 'proceed') {
    if (intent === 'back') {
      if (step.answerKey === 'object' && cleanAnswer(state.answers?.vibe)) {
        return { ok: false, reason: 'intent', intent, state: goBackGuidedOnboardingAnswer(cfg) };
      }
      return { ok: false, reason: 'intent', intent: 'repeat', state };
    }
    return { ok: false, reason: 'intent', intent, state };
  }

  // #4968 — persist the NORMALIZED answer (framing stripped, title-cased), so the
  // clean value is what feeds the build prompt and names the world.
  let answer = step.answerKey === 'chatSurface'
    ? normalizeChatSurfaceAnswer(value)
    : normalizeGuidedAnswer(value);
  if (!answer) {
    return { ok: false, reason: step.answerKey === 'chatSurface' ? 'invalid-chat-surface-answer' : 'empty-answer', state };
  }

  state.answers[step.answerKey] = answer;
  state.progress = { ...state.progress, ...answerProgress(state.answers) };
  const nextStep = NEXT_AFTER_ANSWER[step.answerKey] || state.currentStep;
  if (nextStep !== state.currentStep) {
    const transition = transitionGuidedOnboardingState(cfg, nextStep, { source, force: false });
    if (!transition.ok) return { ...transition, step };
    state = transition.state;
  }
  if (state.currentStep === 'build_prompt_prepare') state.buildPromptPrepared = false;
  state.updatedAt = new Date().toISOString();
  state.lastAnswerSource = source;
  cfg.settings.apolloGuidedOnboarding = state;
  return { ok: true, state, step };
}

function normalizedRevisionValue(answerKey, value) {
  const normalized = normalizeGuidedAnswer(value);
  if (!normalized) return null;
  return normalized;
}

function stableAssetSelectionId(value) {
  const normalized = cleanAnswer(value);
  if (!normalized) return null;
  if (!/[\\/]|^[a-z]+:|[?&=]/i.test(normalized)) return normalized;
  let hash = 0x811c9dc5;
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `asset:${hash.toString(16).padStart(8, '0')}`;
}

export function canonicalizeBuildInputFingerprintValues(cfg = {}, state = {}) {
  const selected = state.pieces?.selected || {};
  const legacySelected = cfg.settings?.onboardingSelectedIcons || {};
  const x = stableAssetSelectionId(selected.x || legacySelected.x);
  const o = stableAssetSelectionId(selected.o || legacySelected.o);
  return {
    vibe: normalizeGuidedAnswer(state.answers?.vibe),
    object: normalizeGuidedAnswer(state.answers?.object),
    marks: x || o ? `x:${x || 'none'}|o:${o || 'none'}` : null,
    icon: stableAssetSelectionId(state.pieces?.appIcon || legacySelected.app),
  };
}

export function recordBuildInputFingerprint(cfg, stage, { at = new Date().toISOString() } = {}) {
  if (!['prepared', 'queued', 'built'].includes(stage)) {
    return { ok: false, reason: 'unknown-fingerprint-stage' };
  }
  const { state } = normalizeApolloGuidedOnboardingState(cfg);
  if (!state.buildInputFingerprints || typeof state.buildInputFingerprints !== 'object') state.buildInputFingerprints = {};
  const existed = !!state.buildInputFingerprints[stage];
  if (!state.buildInputFingerprints[stage]) {
    state.buildInputFingerprints[stage] = {
      values: canonicalizeBuildInputFingerprintValues(cfg, state),
      at: String(at || new Date().toISOString()),
    };
  }
  cfg.settings.apolloGuidedOnboarding = state;
  return { ok: true, state, fingerprint: state.buildInputFingerprints[stage], written: !existed };
}

function latestBuildInputFingerprint(state = {}) {
  const fingerprints = state.buildInputFingerprints || {};
  if (fingerprints.built) return { stage: 'built', fingerprint: fingerprints.built };
  if (fingerprints.queued) return { stage: 'queued', fingerprint: fingerprints.queued };
  if (fingerprints.prepared) return { stage: 'prepared', fingerprint: fingerprints.prepared };
  return null;
}

function sameFingerprintValues(left, right) {
  // Compare every key present on either side rather than a hardcoded list. The old list was
  // ['vibe','theme','marks','icon'] but canonicalizeBuildInputFingerprintValues emits `object`
  // (the Q2 moving-object answer), never `theme` — so `theme` compared null===null (always
  // equal) and a revised object silently matched the queued build, skipping the rebuild
  // warning. Deriving the key set keeps this immune to that drift.
  const keys = new Set([...Object.keys(left || {}), ...Object.keys(right || {})]);
  for (const key of keys) {
    if ((left?.[key] ?? null) !== (right?.[key] ?? null)) return false;
  }
  return true;
}

function guidedBuildRevisionStage(state = {}) {
  const buildPrompt = state.buildPrompt || {};
  const status = String(buildPrompt.status || '').toLowerCase();
  const queuedOrLater = state.buildPromptQueued === true
    || buildPrompt.queued === true
    || buildPrompt.built === true
    || ['queued', 'running', 'completed', 'built'].includes(status);
  if (queuedOrLater) return 'queued-or-later';
  const prepared = state.buildPromptPrepared === true
    || buildPrompt.prepared === true
    || status === 'ready_for_approval';
  return prepared ? 'prepared-not-queued' : 'before-preparation';
}

/**
 * Replace an already-recorded guided answer without moving the rail. This is a
 * dedicated revision transaction: it never creates, prepares, queues, or builds.
 */
export function reviseGuidedOnboardingAnswer(cfg, {
  answerKey,
  value,
  source = 'user-revise:unknown',
} = {}) {
  const originalState = cfg.settings?.apolloGuidedOnboarding;
  const originalCurrentStep = originalState?.currentStep;
  const originalAllowedNextSteps = Array.isArray(originalState?.allowedNextSteps)
    ? [...originalState.allowedNextSteps]
    : null;
  const { state } = normalizeApolloGuidedOnboardingState(cfg);
  const step = GUIDED_ONBOARDING_ANSWER_STEPS.find((item) => item.answerKey === answerKey) || null;
  if (!step) return { ok: false, reason: 'unknown-answer-key', state };

  const from = cleanAnswer(state.answers?.[answerKey]);
  if (!from) return { ok: false, reason: 'missing-existing-answer', state };
  const to = normalizedRevisionValue(answerKey, value);
  if (!to) return { ok: false, reason: 'invalid-revision-value', state };

  const at = new Date().toISOString();
  const safeSource = cleanAnswer(source)?.slice(0, 180) || 'user-revise:unknown';
  const buildStage = guidedBuildRevisionStage(state);
  const authoritativeFingerprint = latestBuildInputFingerprint(state);

  state.answers = { ...state.answers, [answerKey]: to };
  state.progress = { ...state.progress, ...answerProgress(state.answers) };
  if (!cfg.settings.apolloOnboardingAnswers || typeof cfg.settings.apolloOnboardingAnswers !== 'object') {
    cfg.settings.apolloOnboardingAnswers = {};
  }
  cfg.settings.apolloOnboardingAnswers[step.milestone] = to;

  if (buildStage === 'prepared-not-queued') {
    state.buildPromptPrepared = false;
    state.buildPrompt = {
      ...state.buildPrompt,
      status: 'idle',
      prepared: false,
      queued: false,
      promptId: null,
      approvalId: null,
      approvalCard: null,
      preparedAt: null,
      draftTitle: null,
      draftBody: null,
      vibe: null,
      isCustom: null,
      mode: null,
      visibleVibes: null,
      error: null,
    };
    delete state.revisionRequiresRebuild;
  } else if (buildStage === 'queued-or-later') {
    const currentValues = canonicalizeBuildInputFingerprintValues(cfg, state);
    const mismatch = !authoritativeFingerprint
      || !sameFingerprintValues(authoritativeFingerprint.fingerprint?.values, currentValues);
    if (mismatch) {
      state.revisionRequiresRebuild = {
        reason: 'buildInputMismatch',
        buildInputMismatch: true,
        answerKey,
        from,
        to,
        source: safeSource,
        at,
      };
    } else {
      delete state.revisionRequiresRebuild;
    }
  } else {
    delete state.revisionRequiresRebuild;
  }

  state.lastAnswerRevision = { answerKey, from, to, source: safeSource, at };
  if (originalCurrentStep) applyGuidedStepPointer(state, originalCurrentStep);
  if (originalAllowedNextSteps) state.allowedNextSteps = originalAllowedNextSteps;
  state.updatedAt = at;
  cfg.settings.apolloGuidedOnboarding = state;
  return {
    ok: true,
    state,
    step,
    buildStage,
    revision: state.lastAnswerRevision,
    buildInputMismatch: state.revisionRequiresRebuild?.buildInputMismatch === true,
  };
}

function recordTransitionSuccessEvidence(cfg, state, fromStep, nextStep, source) {
  const sourceKey = String(source || 'app');
  let evidenceId = null;
  if (fromStep === 'qubic_play_vanilla' && nextStep === 'q1_vibe') evidenceId = 'vanilla_play_return_recorded';
  else if (fromStep === 'build_prompt_prepare' && nextStep === 'build_prompt_approval') evidenceId = 'build_prompt_prepared';
  else if (fromStep === 'build_prompt_approval' && nextStep === 'build_prompt_queued') evidenceId = 'build_prompt_approved_or_queued';
  else if (fromStep === 'qubic_play_themed' && nextStep === 'icons_intro') evidenceId = 'themed_play_return_recorded';
  else if (fromStep === 'icons_intro' && nextStep === 'app_icon_intro') evidenceId = sourceKey.startsWith('skip:') ? 'pieces_step_declined' : 'pieces_embedded';
  else if (fromStep === 'app_icon_intro' && nextStep === 'icons_embed') evidenceId = sourceKey.startsWith('skip:') ? 'app_icon_step_declined' : 'app_icon_set';
  else if (fromStep === 'icons_embed' && nextStep === 'foundation_agent') {
    evidenceId = state.worldsUnlockDeclined === true ? 'worlds_unlock_declined' : 'embed_step_completed';
  } else if (fromStep === 'foundation_orbit_doc' && nextStep === 'complete') {
    evidenceId = sourceKey.startsWith('skip:') ? 'orbit_guide_declined' : 'orbit_guide_completed';
    recordEvidenceOnState(state, { id: 'onboarding_complete', source: sourceKey });
  }
  if (evidenceId) recordEvidenceOnState(state, { id: evidenceId, source: sourceKey });
}

function validateGuidedTransitionContracts(cfg, state, fromStep, nextStep) {
  const fromIndex = GUIDED_ONBOARDING_STATE_ORDER.indexOf(fromStep);
  const nextIndex = GUIDED_ONBOARDING_STATE_ORDER.indexOf(nextStep);
  if (nextIndex > fromIndex) {
    const current = evaluateGuidedOnboardingStepContract(cfg, state, fromStep);
    if (!current.donePredicate.met) {
      traceContractViolation('done-predicate-unmet', { step: fromStep, requestedStep: nextStep });
      return {
        ok: false,
        reason: 'done-predicate-unmet',
        currentStep: fromStep,
        requestedStep: nextStep,
        unmetEvidenceIds: current.donePredicate.unmetEvidenceIds,
        state,
      };
    }
  }
  const requested = evaluateGuidedOnboardingStepContract(cfg, state, nextStep);
  if (!requested.entryCondition.met) {
    traceContractViolation('entry-condition-unmet', { step: fromStep, requestedStep: nextStep });
    return {
      ok: false,
      reason: 'entry-condition-unmet',
      currentStep: fromStep,
      requestedStep: nextStep,
      unmetEvidenceIds: requested.entryCondition.unmetEvidenceIds,
      state,
    };
  }
  return { ok: true };
}

export function transitionGuidedOnboardingState(cfg, nextStep, { source = 'app', force = false } = {}) {
  const { state } = normalizeApolloGuidedOnboardingState(cfg);
  if (!state) return { ok: false, reason: 'guided-onboarding-disengaged', state: null };
  if (!GUIDED_ONBOARDING_STATE_ORDER.includes(nextStep)) {
    return { ok: false, reason: 'unknown-step', state };
  }
  const allowed = GUIDED_STATE_NEXT[state.currentStep] || [];
  if (!force && !allowed.includes(nextStep) && nextStep !== state.currentStep) {
    return { ok: false, reason: 'illegal-transition', state };
  }
  const fromStep = state.currentStep;
  const sourceKey = String(source || '');
  const fromIndex = GUIDED_ONBOARDING_STATE_ORDER.indexOf(fromStep);
  const nextIndex = GUIDED_ONBOARDING_STATE_ORDER.indexOf(nextStep);
  if (fromStep === 'icons_embed' && sourceKey.startsWith('skip:')) {
    traceContractViolation('step-not-skippable', { step: fromStep, requestedStep: nextStep });
    return { ok: false, reason: 'step-not-skippable', currentStep: fromStep, requestedStep: nextStep, state };
  }
  if (sourceKey === 'reconcile:regression' && !(nextIndex < fromIndex)) {
    return { ok: false, reason: 'reconcile-direction-mismatch', state };
  }
  if (sourceKey === 'reconcile:advance' && !(nextIndex > fromIndex)) {
    return { ok: false, reason: 'reconcile-direction-mismatch', state };
  }
  if (nextIndex < fromIndex && sourceKey !== 'reconcile:regression' && sourceKey !== 'user-back') {
    return { ok: false, reason: 'automatic-regression-not-allowed', state };
  }
  if (force && !isAppDrivenTransitionSource(sourceKey)) {
    state.lastUnclassifiedForce = {
      source,
      from: fromStep,
      to: nextStep,
      at: new Date().toISOString(),
    };
    if (!WARNED_UNCLASSIFIED_FORCE_SOURCES.has(sourceKey)) {
      WARNED_UNCLASSIFIED_FORCE_SOURCES.add(sourceKey);
      console.warn(`[onboarding-state] unclassified force transition: ${sourceKey} ${fromStep}->${nextStep}`);
    }
  }
  if (nextStep !== fromStep) {
    if (nextStep === 'complete' && sourceKey === 'user-decline') {
      state.guidedTourDeclined = true;
      recordEvidenceOnState(state, { id: 'guided_tour_declined', source: sourceKey });
      recordEvidenceOnState(state, { id: 'onboarding_complete', source: sourceKey });
      if (!cfg.settings.onboardingMilestones || typeof cfg.settings.onboardingMilestones !== 'object') {
        cfg.settings.onboardingMilestones = {};
      }
      cfg.settings.onboardingMilestones.completedOnboarding = true;
    }
    recordTransitionSuccessEvidence(cfg, state, fromStep, nextStep, sourceKey);
    const contractResult = sourceKey === 'user-decline'
      ? { ok: true }
      : validateGuidedTransitionContracts(cfg, state, fromStep, nextStep);
    if (!contractResult.ok) return contractResult;
  }
  applyGuidedStepPointer(state, nextStep);
  state.updatedAt = new Date().toISOString();
  state.lastTransitionSource = source;
  if (nextStep === 'qubic_play_vanilla') {
    if (!cfg.settings.onboardingMilestones || typeof cfg.settings.onboardingMilestones !== 'object') {
      cfg.settings.onboardingMilestones = {};
    }
    if (sourceKey === 'qubic-create') {
      cfg.settings.onboardingMilestones.qubicCreatedDuringOnboarding = true;
    } else if (sourceKey === 'qubic-create-existing') {
      delete cfg.settings.onboardingMilestones.qubicCreatedDuringOnboarding;
    }
  }
  if (fromStep === 'qubic_play_vanilla' && nextStep === 'q1_vibe') {
    state.vanillaPlayReturned = true;
  }
  if (fromStep === 'qubic_play_themed' && nextStep === 'icons_intro') {
    state.themedPlayReturned = true;
  }
  if (nextStep === 'build_prompt_approval') {
    state.buildPromptPrepared = true;
    state.buildPrompt = { ...state.buildPrompt, status: 'ready_for_approval', prepared: true, queued: false };
  }
  if (nextStep === 'build_prompt_queued') {
    state.buildPromptPrepared = true;
    state.buildPromptQueued = true;
    state.buildPrompt = { ...state.buildPrompt, status: 'queued', prepared: true, queued: true, error: null };
    state.progress = { ...state.progress, qubicBuildQueued: true };
  }
  if (nextStep === 'complete') state.completedOnboarding = true;
  cfg.settings.apolloGuidedOnboarding = state;
  return { ok: true, state };
}

export function advanceGuidedPlayBeatOnUserReply(cfg, {
  latestUserText = '',
  turnIntent = null,
  source = null,
} = {}) {
  const { state } = normalizeApolloGuidedOnboardingState(cfg);
  const fromStep = state.currentStep;
  const nextStep = fromStep === 'qubic_play_vanilla'
    ? 'q1_vibe'
    : (fromStep === 'qubic_play_themed' ? 'icons_intro' : null);
  if (!nextStep) {
    return { ok: false, advanced: false, reason: 'not-play-beat', step: fromStep, state };
  }

  const visibleUserText = String(latestUserText || '').trim();
  if (!visibleUserText) {
    return { ok: true, advanced: false, reason: 'empty-user-reply', step: fromStep, state };
  }
  if (turnIntent?.kind === 'side_question') {
    return { ok: true, advanced: false, reason: 'side-question', step: fromStep, state };
  }

  const transitionSource = source || (fromStep === 'qubic_play_vanilla'
    ? 'qubic-vanilla-played'
    : 'pieces-intro');
  const result = transitionGuidedOnboardingState(cfg, nextStep, {
    source: transitionSource,
    force: true,
  });
  return {
    ...result,
    advanced: result.ok === true,
    reason: result.ok === true ? 'real-user-reply' : result.reason,
    fromStep,
    step: result.ok === true ? nextStep : fromStep,
  };
}

export function buildProgressPayloadFromGuidedState(state = {}, milestones = {}) {
  const progress = state.progress || {};
  const answers = state.answers || {};
  const answerDone = answerProgress(answers);
  const mile = milestones || {};
  const reached = (stepName) => reachedGuidedStep(state, stepName);
  const isComplete = (step) => {
    if (step.id === 'qubic_create') return reached('qubic_play_vanilla');
    if (step.id === 'qubic_play_vanilla') return reached('q1_vibe');
    if (answerDone[step.id]) return true;
    if (progress[step.id] === true) return true;
    if (GUIDED_ONBOARDING_ANSWER_KEYS.includes(step.id)) return false;
    if (step.id === 'qubicBuildQueued' && state.buildPromptQueued !== true) return false;
    // Honor runtime milestones (qubicBuildQueued, iconsEmbedded, mcpSetupComplete,
    // agentSetupComplete, firstProjectImported, …). These are stored in
    // onboardingMilestones, not guidedState.progress, and were previously ignored.
    if (mile[step.id] === true) return true;
    if (step.id === 'iconsEmbedded' && (progress.icons_embedded === true || mile.icons_embedded === true)) return true;
    if (step.id === 'iconsEmbedded' && reached('app_icon_intro')) return true;
    if (step.id === 'appIconSet' && (progress.appIconSet === true || mile.appIconSet === true)) return true;
    if (step.id === 'worldsUnlocked' && (state.worldsUnlocked === true || progress.worldsUnlocked === true || mile.worldsUnlocked === true)) return true;
    // #4933 — new foundation order agent → mcp → import → orbit_doc → complete: a step
    // is done once we've reached the step that follows it.
    if (step.id === 'mcpSetupComplete' && reached('foundation_import')) return true;
    if (step.id === 'firstProjectImported' && reached('foundation_orbit_doc')) return true;
    if (step.id === 'orbitBasicsRead' && reached('complete')) return true;
    // qubicBuilt ticks only after the build actually completes. Do NOT derive it from
    // qubicVisible — the project is now created (and visible) BEFORE the build runs, so
    // qubicVisible would mark it built prematurely. buildPrompt.built is set at finalize.
    if (step.id === 'qubicBuilt' && state.buildPrompt?.built === true) return true;
    return Array.isArray(step.aliases)
      && step.aliases.some((alias) => progress[alias] === true || mile[alias] === true);
  };
  // The guided state machine owns the active step. Milestones can be fired by
  // global actions before their guided turn (for example, an existing agent or
  // MCP connection), so choosing the first unchecked row here can strand an
  // earlier optional row behind a later narrative turn.
  const stateMappedIndex = ONBOARDING_PROGRESS_STEPS.findIndex((step) =>
    Array.isArray(step.guidedStates) && step.guidedStates.includes(state.currentStep)
  );
  const firstIncompleteIndex = ONBOARDING_PROGRESS_STEPS.findIndex((step) => !isComplete(step));
  const activeIndex = stateMappedIndex >= 0 ? stateMappedIndex : firstIncompleteIndex;
  const isBypassedByGuidedPointer = (step, index) =>
    activeIndex >= 0 && index < activeIndex && !isComplete(step);
  const completed = ONBOARDING_PROGRESS_STEPS.filter((step, index) =>
    isComplete(step) || isBypassedByGuidedPointer(step, index)
  ).length;
  const totalChoices = GUIDED_ONBOARDING_ANSWER_STEPS.length;
  const choices = GUIDED_ONBOARDING_ANSWER_STEPS.filter((step) => cleanAnswer(answers[step.answerKey])).length;
  let subtitle = `${choices} of ${totalChoices} choices collected`;
  const qChoicesBypassed = mile.q1_vibe_chosen === true && mile.q3_theme_chosen === true && choices === 0;
  const foundationSubtitle = {
    foundation_agent: 'Jump right in - connect a coding agent first.',
    foundation_orbit_doc: 'Last step - open the flashing Guide at the bottom right.',
    foundation_import: 'Jump right in - bring in your first real project.',
    foundation_mcp: 'Jump right in - connect Claude, ChatGPT, or Cursor through MCP.',
  }[state.currentStep];
  if (foundationSubtitle) subtitle = foundationSubtitle;
  else if (qChoicesBypassed) subtitle = 'Qubic demo skipped - finishing setup.';
  else if (state.currentStep === 'build_prompt_prepare') subtitle = `${totalChoices} of ${totalChoices} choices collected - preparing your build prompt.`;
  else if (state.currentStep === 'build_prompt_approval') subtitle = `${totalChoices} of ${totalChoices} choices collected - ready for your approval.`;
  else if (state.currentStep === 'build_prompt_queued') subtitle = 'Build prompt queued - open Pipeline when you are ready.';
  return {
    completed,
    total: ONBOARDING_PROGRESS_STEPS.length,
    allDone: state.completedOnboarding === true || completed === ONBOARDING_PROGRESS_STEPS.length,
    currentStep: state.currentStep || 'opening',
    subtitle,
    steps: ONBOARDING_PROGRESS_STEPS.map((step, index) => {
      const milestoneComplete = isComplete(step);
      const bypassed = isBypassedByGuidedPointer(step, index);
      const skipped = bypassed && step.optional === true;
      const complete = milestoneComplete || bypassed;
      return {
        id: step.id,
        label: skipped
          ? `${step.label} (optional — skipped)`
          : (complete ? step.label : (step.pendingLabel || step.label)),
        complete,
        skipped,
        alreadyComplete: bypassed && !skipped,
        current: index === activeIndex,
      };
    }),
  };
}

// #6905 — the config this read path deep-copies is Orbit's LIVE server config,
// and the server hangs `_helpers` on it: a bag of async binding functions
// (getCachedStatuses / getCachedStatus / getCachedCompletionEntries — see
// server.js, where the comment is explicit that Apollo must never synchronously
// rebuild all project state). Functions are not structured-cloneable, so passing
// the live config straight into structuredClone threw DataCloneError and killed
// guided onboarding at step 1 before any model call.
//
// Project the config down to plain data BEFORE it crosses the clone boundary
// rather than catching the failure after it: the position block still gets the
// real onboarding/settings/projects state, and the helpers stay available to
// their real callers. `_helpers` is dropped by name; any other function-valued
// own property is dropped too, because a function on config is never onboarding
// state. Anything else that is genuinely uncloneable still throws — that is a
// real bug and `tests/apollo-onboarding-clone-boundary-6905.test.mjs` is the
// place it should surface.
const ONBOARDING_CONFIG_NON_DATA_KEYS = new Set(['_helpers']);

export function toCloneableOnboardingConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return {};
  const projected = {};
  for (const key of Object.keys(cfg)) {
    if (ONBOARDING_CONFIG_NON_DATA_KEYS.has(key)) continue;
    const value = cfg[key];
    if (typeof value === 'function') continue;
    projected[key] = value;
  }
  return projected;
}

export function buildOnboardingPositionLine(cfg = {}) {
  const safeCfg = structuredClone(toCloneableOnboardingConfig(cfg));
  if (!safeCfg.settings || typeof safeCfg.settings !== 'object') safeCfg.settings = {};
  const { state } = normalizeApolloGuidedOnboardingState(safeCfg, { persistMigration: false });
  const milestones = safeCfg.settings?.onboardingMilestones || {};
  const payload = buildProgressPayloadFromGuidedState(state, milestones);
  const currentIndex = payload.steps.findIndex((step) => step.current);
  const activeIndex = currentIndex >= 0
    ? currentIndex
    : Math.min(payload.completed, Math.max(payload.total - 1, 0));
  const currentStep = payload.steps[activeIndex] || payload.steps[payload.steps.length - 1] || {
    label: 'Onboarding',
    complete: false,
  };
  const done = payload.steps
    .filter((step) => step.complete)
    .map((step) => step.label);
  const notDone = payload.steps
    .filter((step) => !step.complete)
    .map((step) => step.label);
  return [
    `POSITION: Step ${activeIndex + 1} of ${payload.total} — ${currentStep.label}`,
    `DONE: ${done.length ? done.join(', ') : 'nothing yet'}`,
    `NOT DONE: ${notDone.join(', ')}`,
    `THIS TURN: Complete ${currentStep.label}.`,
  ].join('\n');
}

// #4970 — canonical id → user-facing label for coding agents. Mirrors the labels the
// detection registry (detectInstalledCodingAgents) reports so Apollo never renames them.
const AGENT_ID_LABELS = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  grok: 'Grok',
  codewhale: 'CodeWhale',
};

export function agentLabelFromId(id) {
  const key = String(id || '').trim().toLowerCase();
  if (!key) return null;
  return AGENT_ID_LABELS[key] || id;
}

// #4970 — the DETECTED AGENTS machine block for the foundation_agent beat. Same family as
// the POSITION block: a for-awareness-only payload Apollo narrates, never a canned line it
// recites. `detection` is the object detectInstalledCodingAgents() returns (agents,
// foundNames, found). Apollo branches on this — it never guesses at what is installed.
export function buildOnboardingAgentDetectionBlock(detection = {}, { currentDefaultLabel = null } = {}) {
  const names = Array.isArray(detection?.foundNames)
    ? detection.foundNames.filter(Boolean)
    : (Array.isArray(detection?.agents) ? detection.agents.map((a) => a?.label).filter(Boolean) : []);
  const none = names.length === 0;
  return [
    `DETECTED AGENTS: ${none ? 'none detected' : names.join(', ')}`,
    `CURRENT DEFAULT: ${currentDefaultLabel || 'none'}`,
    `NONE FOUND: ${none ? 'yes' : 'no'}`,
  ].join('\n');
}

// #4970 — which agent to auto-default to. Exactly one detected → that one. Several detected
// → Claude Code when present, else the first detected. None → null (nothing to set).
export function chooseAutoDefaultAgent(detection = {}) {
  const agents = Array.isArray(detection?.agents) ? detection.agents.filter(Boolean) : [];
  if (agents.length === 0) return null;
  if (agents.length === 1) return agents[0];
  return agents.find((a) => String(a?.id).toLowerCase() === 'claude') || agents[0];
}

// #4970 — set the project/global default agent BEFORE the beat renders, but ONLY when no
// explicit default already exists (never overwrite an explicit choice). Reuses the same
// settings.defaultAgent field the onboarding auto-check reads. Returns the resolved default
// so the caller can label it in the detection block.
export function applyAutoDefaultAgent(cfg = {}, detection = {}) {
  if (!cfg || typeof cfg !== 'object') return { changed: false, defaultAgentId: null };
  if (!cfg.settings || typeof cfg.settings !== 'object') cfg.settings = {};
  const settings = cfg.settings;
  const existing = [settings.defaultAgent, settings.agentRunner, cfg.agentRunner]
    .find((value) => isConfiguredAgentValue(value));
  if (existing) {
    return { changed: false, defaultAgentId: typeof existing === 'string' ? existing : null };
  }
  const choice = chooseAutoDefaultAgent(detection);
  if (!choice) return { changed: false, defaultAgentId: null };
  settings.defaultAgent = choice.id;
  return { changed: true, defaultAgentId: choice.id };
}
