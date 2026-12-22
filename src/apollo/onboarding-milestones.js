// Qubic onboarding has exactly TWO up-front questions: vibe + moving object.
// The legacy q3_theme/q3_theme_chosen identifiers stay internal for persisted-state
// compatibility, but the step now captures the hero object for the curated runtime.
import {
  ONBOARDING_DEGRADED_MODE_DIRECTIVE,
  onboardingInvariant,
  ONBOARDING_OFF_SCRIPT_HUMOR,
} from './onboarding-invariants.js';
import {
  APOLLO_GUIDED_ONBOARDING_VERSION,
  buildOnboardingPositionLine,
  buildOnboardingAgentDetectionBlock,
} from './onboarding-state.js';
import {
  GUIDED_ANSWER_MISSING_DETAIL,
  guidedQuestionTextForTurn,
  sameGuidedQuestionText,
} from './onboarding-intent.js';

// VOICE SPEC: Plain, warm, brief. Short sentences. No spec-sheet enumeration.
// Celebrate only real completions. Never re-explain what a previous turn covered.
//
// PERSONALITY (#4961): the model performs these blocks near-verbatim, so the
// personality has to be WRITTEN in, not assumed. Codified rules:
//   - Contractions are mandatory. Always "let's", "you've", "we'll", "it's" —
//     never "let us", "you have", "we will", "it is" in anything the user hears.
//   - React before directing. When the user just said something, answer THAT in a
//     genuine beat before moving on (see invariant acknowledge_user_reply_first);
//     a scripted question that ignores "it's great!" reads like a kiosk.
//   - One idea per sentence. Short lines beat one long clause-stacked line.
//   - It's allowed to be pleased when something actually works — a real "nice, that
//     landed" is warmth, not the hollow "Great choice!" ack we ban at q1.
//   - Every go-do-something beat ends on a light return question so the user comes
//     back with something to say (see invariant handoff_ends_with_return_question).

function reachedState(currentStep, stepName) {
  const currentIndex = GUIDED_ONBOARDING_STATE_ORDER.indexOf(currentStep);
  const targetIndex = GUIDED_ONBOARDING_STATE_ORDER.indexOf(stepName);
  return currentIndex >= 0 && targetIndex >= 0 && currentIndex >= targetIndex;
}

export const GUIDED_ONBOARDING_ANSWER_STEPS = [
  {
    question: 1,
    milestone: 'q1_vibe_chosen',
    answerKey: 'vibe',
    label: 'Q1 vibe',
    prompt: 'Now that you\'ve seen the basic game, what kind of world should Qubic become? Golf, under the sea, a space station - or anything you dream up.',
  },
  {
    question: 2,
    milestone: 'q3_theme_chosen',
    answerKey: 'object',
    label: 'Q2 moving object',
    prompt: 'What one object should move through your world? It can be anything - a rocket, dragon, skateboard, coffee cup, or something completely your own.',
  },
];

// Foundation answers use the same canonical persistence chain as the two
// customization answers, but they are deliberately kept out of the early
// Qubic "all answers complete" gate below.
export const GUIDED_ONBOARDING_FOUNDATION_ANSWER_STEPS = [
  {
    question: null,
    milestone: 'chatSurface',
    answerKey: 'chatSurface',
    label: 'AI chat surface',
    prompt: 'Where do you usually chat with your AI — claude.ai, a terminal like Claude Code, or right here with me?',
  },
];

export const GUIDED_ONBOARDING_PERSISTED_ANSWER_STEPS = [
  ...GUIDED_ONBOARDING_ANSWER_STEPS,
  ...GUIDED_ONBOARDING_FOUNDATION_ANSWER_STEPS,
];

export const GUIDED_ONBOARDING_ANSWER_KEYS = GUIDED_ONBOARDING_ANSWER_STEPS.map(step => step.milestone);
export const GUIDED_ONBOARDING_PERSISTED_ANSWER_KEYS = GUIDED_ONBOARDING_PERSISTED_ANSWER_STEPS.map(step => step.milestone);

// #4968 — the acknowledge-first INVARIANT shipped (#4961) but the model walked past it
// live ("looks great!" → straight to the next question). The fix moves the mechanism
// into the copy the model actually parrots: every user-reply-entered block's reference
// copy BEGINS with an explicit reaction slot — a bracketed instruction the model must
// fill before delivering the rest — sitting right on the copy line, not buried in rules.
export const ONBOARDING_REACTION_SLOT =
  '[React to what they just said in a few genuine words — match their energy. Then:]';

export { ONBOARDING_OFF_SCRIPT_HUMOR };

export const ONBOARDING_PROGRESS_STEPS = [
  { id: 'qubic_create', label: 'Qubic created', guidedStates: ['opening', 'path_choice', 'qubic_create'] },
  { id: 'qubic_play_vanilla', label: 'First play', guidedStates: ['qubic_play_vanilla'] },
  { id: 'q1_vibe_chosen', label: 'Q1 vibe', guidedStates: ['q1_vibe', 'q1_vibe_confirm'] },
  { id: 'q3_theme_chosen', label: 'Q2 moving object', guidedStates: ['q3_theme'] },
  { id: 'qubicBuildQueued', label: 'Build prompt queued', pendingLabel: 'Build prompt approval', guidedStates: ['build_prompt_prepare', 'build_prompt_approval', 'build_prompt_queued'] },
  { id: 'qubicBuilt', label: 'Qubic built / play', aliases: ['qubicPlayed'], guidedStates: ['qubic_play_themed'] },
  { id: 'iconsEmbedded', label: 'Game pieces (Sivants Studio)', guidedStates: ['icons_intro'] },
  { id: 'appIconSet', label: 'App icon (Sivants Studio)', guidedStates: ['app_icon_intro'] },
  { id: 'worldsUnlocked', label: 'Extra worlds', guidedStates: ['icons_embed'], optional: true },
  { id: 'agentSetupComplete', label: 'Agent setup', guidedStates: ['foundation_agent'] },
  { id: 'mcpSetupComplete', label: 'MCP setup', guidedStates: ['foundation_mcp'] },
  { id: 'firstProjectImported', label: 'First real project', guidedStates: ['foundation_import'] },
  { id: 'orbitBasicsRead', label: 'Orbit basics', guidedStates: ['foundation_orbit_doc', 'complete'] },
];

export const GUIDED_ONBOARDING_STATE_ORDER = [
  'opening',
  'path_choice',
  'qubic_create',
  'qubic_play_vanilla',
  'q1_vibe',
  'q1_vibe_confirm',
  'q3_theme',
  'build_prompt_prepare',
  'build_prompt_approval',
  'build_prompt_queued',
  'qubic_play_themed',
  'icons_intro',
  'app_icon_intro',
  'icons_embed',
  'foundation_agent',
  'foundation_mcp',
  'foundation_import',
  'foundation_orbit_doc',
  'complete',
];

export const ONBOARDING_ANTI_FORK_FORBIDDEN =
  'Do not offer any future step, alternative ordering, or branch not present in next[].';

function guidedContract(contract) {
  // next[] is the narration leash AND the runtime advancement allow-list (see
  // GUIDED_STATE_NEXT, which derives from these contracts). The runtime permits a
  // decline/finish jump to `complete` from every non-terminal step (see the decline
  // handler in transitionGuidedOnboardingState), so `complete` must be a first-class
  // member of every non-terminal next[]. Normalizing it here — rather than repeating
  // it in each RAW literal and in a parallel GUIDED_STATE_NEXT table — is what killed
  // the two-sources-of-truth drift that shipped #5359's ship-gate test red.
  const rawNext = Array.isArray(contract.next) ? contract.next : [];
  const next = rawNext.length && !rawNext.includes('complete')
    ? [...rawNext, 'complete']
    : [...rawNext];
  return Object.freeze({
    ...contract,
    forbidden: Object.freeze([...contract.forbidden, ONBOARDING_ANTI_FORK_FORBIDDEN]),
    next: Object.freeze(next),
  });
}

const RAW_GUIDED_ONBOARDING_STEP_CONTRACTS = {
  opening: {
    teaching: 'Welcome the user to Orbit and explain that Apollo can guide setup.',
    entryCondition: { constant: true },
    donePredicate: { constant: true },
    requiredAction: 'Render the existing guided-setup or power-user path choice.',
    forbidden: ['Do not mark setup complete.'],
    next: ['path_choice'],
    skippable: false,
    retryMechanism: 're-narrate current step',
  },
  path_choice: {
    teaching: 'Explain guided setup is a short demo and power-user setup skips the rail.',
    entryCondition: { constant: true },
    donePredicate: { evidence: 'guided_path_selected' },
    requiredAction: 'Render exactly the existing guided-setup and power-user choice buttons.',
    forbidden: ['Do not create projects before a path is chosen.', 'For any reply other than a rendered path-choice button, do not infer a path or advance state; briefly answer sincere questions, then re-offer exactly guided setup and power-user setup.'],
    next: ['qubic_create', 'complete'],
    skippable: false,
    retryMechanism: 're-render the existing path-choice buttons',
  },
  qubic_create: {
    teaching: 'Explain that Orbit will create Qubic as a real demo project before any customization questions.',
    entryCondition: { evidence: 'guided_path_selected' },
    donePredicate: { evidence: 'qubic_project_scaffold_valid' },
    requiredAction: 'On an affirmative answer to "Ready to start?", create Qubic through the existing Arcade-only template path exactly once in that same turn, then announce the result in the same reply and advance to qubic_play_vanilla.',
    forbidden: ['Do not introduce Apollo again.', 'Do not create Qubic before an affirmative reply on this step.', 'Do not claim creation has started before the tool runs.', 'Do not queue Pipeline work.', 'Do not create a duplicate Qubic project.'],
    next: ['qubic_play_vanilla'],
    skippable: false,
    retryMechanism: 'use the existing Qubic creation retry path',
  },
  qubic_play_vanilla: {
    teaching: 'Qubic now exists as a real Orbit project in its plain Arcade form; the user should open it and play before customizing it.',
    entryCondition: { evidence: 'qubic_project_scaffold_valid' },
    donePredicate: { evidence: 'vanilla_play_return_recorded' },
    requiredAction: 'Announce: "Done - I created Qubic for you. You\'ll see it in your Projects list and in Tools. Right now it has just the default mode, Arcade - we\'ll make your version in a second. Go check it out and play a round." Keep the wording explicit about Projects, Tools, and Qubic so the existing message-reference highlights fire, then advance to q1_vibe on the next real user reply.',
    forbidden: ['Do not classify intent here.', 'Do not start the themed build.', 'Do not ask customization questions until the user returns.', 'Offer only the current step; never name or offer any future step as an alternative or branch.'],
    next: ['q1_vibe'],
    skippable: false,
    retryMechanism: 're-narrate current step',
  },
  q1_vibe: {
    teaching: 'The user has played the basic game; the world/vibe now transforms that real demo into their version.',
    entryCondition: { evidence: 'vanilla_play_return_recorded' },
    donePredicate: { evidence: 'vibe_answer_recorded' },
    requiredAction: 'Accept any vibe words; the matcher will choose the nearest curated library world.',
    forbidden: ['Do not ask extra setup questions.', 'Offer only the current step; never name or offer any future step as an alternative or branch.'],
    next: ['q1_vibe_confirm', 'q3_theme'],
    skippable: false,
    retryMechanism: 're-ask the existing vibe question',
  },
  q1_vibe_confirm: {
    teaching: 'A brief confirmation can clarify a custom visual direction.',
    entryCondition: { evidence: 'vibe_answer_recorded' },
    donePredicate: { anyOf: [{ evidence: 'custom_vibe_confirmed' }, { evidence: 'vibe_answer_did_not_require_confirmation' }] },
    requiredAction: 'Confirm the vibe once when the existing classifier requires it, then move to the moving-object question.',
    forbidden: ['Do not loop on confirmations.'],
    next: ['q3_theme'],
    skippable: false,
    retryMechanism: 're-narrate the single confirmation',
  },
  q3_theme: {
    teaching: 'The user has chosen a vibe; one described moving object becomes the hero layered over the matched curated world.',
    entryCondition: { evidence: 'vibe_answer_recorded' },
    donePredicate: { evidence: 'object_answer_recorded' },
    requiredAction: 'Ask for exactly one moving object. Do not ask for direction, scene elements, mode, rerolls, or a full-world description.',
    forbidden: ['Do not ask for a repository or directory.', 'Do not ask about light/dark, marks, app icon, scene elements, or rerolls here.'],
    next: ['build_prompt_prepare'],
    skippable: false,
    retryMechanism: 're-ask the existing moving-object question',
  },
  build_prompt_prepare: {
    teaching: 'Orbit turns work into Pipeline prompts; the builder runs only after approval; Qubic is a safe demo of the real workflow.',
    entryCondition: { evidence: 'object_answer_recorded' },
    donePredicate: { evidence: 'build_prompt_prepared' },
    requiredAction: 'Prepare the app-owned Qubic build prompt and approval card.',
    forbidden: ['Do not queue before approval.', 'Do not ask for a project path.'],
    next: ['build_prompt_approval'],
    skippable: false,
    retryMechanism: 'use the existing build-prompt preparation path',
  },
  build_prompt_approval: {
    teaching: 'The user reviews the build prompt before anything runs.',
    entryCondition: { evidence: 'build_prompt_prepared' },
    donePredicate: { evidence: 'build_prompt_approved_or_queued' },
    requiredAction: 'Render the existing app-owned send/not-yet approval card.',
    forbidden: ['Do not claim the prompt is queued.'],
    next: ['build_prompt_queued'],
    skippable: false,
    retryMechanism: 're-render the existing approval card',
  },
  build_prompt_queued: {
    teaching: 'The highlighted tour will walk the user through Pipeline - the short version: it is where they approve work before it runs.',
    entryCondition: { evidence: 'build_prompt_approved_or_queued' },
    donePredicate: { evidence: 'qubic_build_completed' },
    requiredAction: 'Open or highlight Pipeline when available and wait for the deterministic build callback.',
    forbidden: ['Do not mark later Sivants Studio/Foundation steps done.'],
    next: ['qubic_play_themed'],
    skippable: false,
    retryMechanism: 'use the existing Pipeline retry path',
  },
  qubic_play_themed: {
    teaching: 'The themed Qubic build is complete; the user should play the transformed version before making custom pieces.',
    entryCondition: { evidence: 'qubic_build_completed' },
    donePredicate: { evidence: 'themed_play_return_recorded' },
    requiredAction: 'Ask the user to open Qubic, try the themed game, then come back to continue.',
    forbidden: ['Do not fake that the user played.', 'Do not skip directly to pieces before a real user reply.', 'Offer only the current step; never name or offer any future step as an alternative or branch.'],
    next: ['icons_intro'],
    skippable: false,
    retryMechanism: 're-narrate current step',
  },
  icons_intro: {
    teaching: 'Sivants Studio produces the X/O game pieces that are embedded into the built Qubic asset.',
    entryCondition: { evidence: 'themed_play_return_recorded' },
    donePredicate: { anyOf: [{ evidence: 'pieces_embedded' }, { evidence: 'pieces_step_declined' }] },
    requiredAction: 'Use the existing guided or express Sivants Studio handoff, then queue the selected X/O pieces for approval and deterministic embedding.',
    forbidden: ['Do not fake generated or embedded pieces.'],
    next: ['app_icon_intro'],
    skippable: true,
    retryMechanism: 're-open the existing Sivants Studio pieces flow',
  },
  app_icon_intro: {
    teaching: 'Image Mode produces the standalone Qubic sidebar app icon after the game pieces are live.',
    entryCondition: { anyOf: [{ evidence: 'pieces_embedded' }, { evidence: 'pieces_step_declined' }] },
    donePredicate: { anyOf: [{ evidence: 'app_icon_set' }, { evidence: 'app_icon_step_declined' }] },
    requiredAction: 'Ask for the existing app-icon concept, open Image Mode, and queue the selected icon for approval and deterministic embedding.',
    forbidden: ['Do not fake the app icon.'],
    next: ['icons_embed'],
    skippable: true,
    retryMechanism: 're-open the existing Image Mode app-icon flow',
  },
  icons_embed: {
    teaching: 'The existing worlds-unlock action mutates the built Qubic asset while preserving the embedded pieces.',
    entryCondition: { anyOf: [{ evidence: 'app_icon_set' }, { evidence: 'app_icon_step_declined' }] },
    donePredicate: { anyOf: [{ evidence: 'embed_step_completed' }, { evidence: 'worlds_unlock_declined' }] },
    requiredAction: 'Render the existing yes/no worlds-unlock choice; on approval queue the deterministic asset mutation, and on decline record the resolved choice.',
    forbidden: ['Do not fake the asset mutation.', 'Do not treat an explicit skip command as completion.'],
    next: ['foundation_agent'],
    skippable: false,
    retryMechanism: 're-narrate the existing worlds-unlock choice',
  },
  foundation_agent: {
    teaching: 'Explain that Orbit uses a coding agent on the user\'s machine to edit files and commit work.',
    entryCondition: { anyOf: [{ evidence: 'embed_step_completed' }, { evidence: 'worlds_unlock_declined' }] },
    donePredicate: { evidence: 'coding_agent_configured' },
    requiredAction: 'Use the existing terminal and Settings → Agents setup instructions, then wait for deterministic agent detection.',
    forbidden: ['Do not invent setup criteria.'],
    next: ['foundation_mcp'],
    skippable: false,
    retryMechanism: 're-narrate current step',
  },
  foundation_mcp: {
    teaching: 'Show the external MCP connection URL and provider-specific steps, then wait for an external MCP session before proceeding.',
    entryCondition: { evidence: 'coding_agent_configured' },
    donePredicate: { anyOf: [{ evidence: 'mcp_connection_configured' }, { evidence: 'mcp_step_declined' }] },
    requiredAction: 'Persist chatSurface through the canonical guided-answer store. Show the draggable connector guide with the Orbit MCP URL and wait for an observed external MCP session. An explicit skip may continue onboarding, but it must not mark MCP connected.',
    forbidden: ['Do not treat a selected chat surface, a generated guide, or a guide attempt record as configured MCP evidence.', 'Do not claim an external chat is connected until an external MCP session is observed.'],
    next: ['foundation_import'],
    skippable: true,
    retryMechanism: 're-narrate the current chat-surface branch',
  },
  foundation_import: {
    teaching: 'Bring the user\'s first real project into Orbit after their selected planning surface is ready. This step is ONLY about the first project.',
    entryCondition: { anyOf: [{ evidence: 'mcp_connection_configured' }, { evidence: 'mcp_step_declined' }] },
    donePredicate: { anyOf: [{ evidence: 'first_real_project_imported' }, { evidence: 'first_project_kept_qubic' }] },
    // Apollo's model-facing tool surface is READ-ONLY (see APOLLO_MODEL_FACING_TOOL_NAMES —
    // status/list/get/read/grep only, no project creation), so Apollo must never offer to make
    // the project itself. Only an AI connected over MCP can, via orbit_create_project.
    requiredAction: 'Offer + New Project or Import, both in the top left, and nothing else. Only when the user connected an external AI over MCP may you add that they can ask that chat to create it. Then wait for deterministic project registration.',
    forbidden: [
      'Do not invent project-import criteria.',
      // A live run had Apollo offer "a quick sidebar tour". No such tour exists anywhere in
      // Orbit — the model invented it, and the user would have gone looking for it.
      'Do not offer a sidebar tour, a dashboard tour, or any walkthrough other than the Guide the final step points at.',
      'Do not introduce features or UI that are not named in requiredAction.',
    ],
    next: ['foundation_orbit_doc'],
    skippable: false,
    retryMechanism: 're-narrate current step',
  },
  foundation_orbit_doc: {
    teaching: 'Point the user back to Mission Control and at the flashing Guide button at the bottom right. Opening the Guide finishes onboarding.',
    entryCondition: { anyOf: [{ evidence: 'first_real_project_imported' }, { evidence: 'first_project_kept_qubic' }] },
    donePredicate: { anyOf: [{ evidence: 'orbit_guide_completed' }, { evidence: 'orbit_guide_declined' }] },
    requiredAction: 'Deliver the final narration and wait for the Guide to be opened, or honor an explicit skip. Do not open a modal and do not inject a chat docs card.',
    forbidden: ['Do not inject the removed chat docs card.'],
    next: ['complete'],
    skippable: true,
    retryMechanism: 're-narrate current step',
  },
  complete: {
    teaching: 'Onboarding is complete only when real criteria say it is.',
    entryCondition: { evidence: 'onboarding_complete' },
    donePredicate: { constant: true },
    requiredAction: 'Preserve the existing completed state and walkthrough behavior.',
    forbidden: ['Do not complete from customization answers alone.'],
    next: [],
    skippable: false,
    retryMechanism: 'no retry; onboarding is complete',
  },
};

export const GUIDED_ONBOARDING_STEP_CONTRACTS = Object.freeze(Object.fromEntries(
  Object.entries(RAW_GUIDED_ONBOARDING_STEP_CONTRACTS)
    .map(([step, contract]) => [step, guidedContract(contract)]),
));

// Runtime advancement allow-list, derived from the executable contracts above so the
// topology has exactly one source of truth (see guidedContract). Lives here rather than
// in onboarding-state.js because that module and this one form an import cycle — deriving
// it there hits a temporal-dead-zone on GUIDED_ONBOARDING_STATE_ORDER. onboarding-state.js
// re-exports this so every existing GUIDED_STATE_NEXT import site is unchanged. Fresh
// mutable arrays are handed out so callers assigning state.allowedNextSteps keep prior
// behavior; the contracts' own next[] arrays stay frozen.
export const GUIDED_STATE_NEXT = Object.freeze(Object.fromEntries(
  GUIDED_ONBOARDING_STATE_ORDER.map((step) => [
    step,
    [...(GUIDED_ONBOARDING_STEP_CONTRACTS[step]?.next || [])],
  ]),
));

export function getMachineContract(step) {
  return GUIDED_ONBOARDING_STEP_CONTRACTS[step] || null;
}

export function getModelContractBlock(step) {
  const contract = getMachineContract(step);
  if (!contract) return null;
  const { teaching, requiredAction, forbidden, retryMechanism } = contract;
  return { teaching, requiredAction, forbidden, retryMechanism };
}

export const ONBOARDING_RUNTIME_MILESTONE_KEYS = [
  'qubicBuildQueued',
  'qubicBuilt',
  'qubicPlayed',
  'readyForIcons',
  'firstApolloAction',
  'builderStepCompleted',
  'builderSkipped',
  'completedOnboarding',
  'qubicRevealed',
  'agentSetupComplete',
  'orbitBasicsRead',
  'iconsEmbedded',
  'appIconSet',
  'mcpSetupComplete',
  'firstProjectImported',
  'qubicArcCompleted',
];

export const VALID_ONBOARDING_MILESTONE_KEYS = new Set([
  ...GUIDED_ONBOARDING_PERSISTED_ANSWER_KEYS,
  ...ONBOARDING_RUNTIME_MILESTONE_KEYS,
]);

export function areGuidedOnboardingAnswersComplete(answers = {}) {
  return GUIDED_ONBOARDING_ANSWER_KEYS.every(key =>
    Object.prototype.hasOwnProperty.call(answers || {}, key)
  );
}

export function countGuidedOnboardingAnswers(answers = {}) {
  return GUIDED_ONBOARDING_ANSWER_KEYS.filter(key =>
    Object.prototype.hasOwnProperty.call(answers || {}, key)
  ).length;
}

export function nextGuidedOnboardingStep(answers = {}) {
  const done = countGuidedOnboardingAnswers(answers);
  return GUIDED_ONBOARDING_ANSWER_STEPS[done] || null;
}

function buildGuidedOnboardingBuildPromptBlockBody({ includeMilestonePrefix = false } = {}) {
  // Staged flow (#4400): after the two answers, Orbit owns the approval/build
  // handoff. The model's job every build-phase turn is just a SHORT warm
  // acknowledgement - never the next instruction, or it will duplicate Orbit.
  const lines = [
    '',
    '# Onboarding Step - Build Qubic (Orbit is driving this step-by-step)',
    onboardingInvariant('build_phase_no_draft_queue_build'),
    'Your entire job this turn: ONE short, warm sentence that acknowledges the choices that were just locked. That is all - keep it to a sentence.',
    onboardingInvariant('build_phase_ack_statement_not_question'),
    onboardingInvariant('build_phase_no_pipeline_or_markers'),
    'If the user asks a side question (e.g. "what is a Pipeline?"), answer it briefly and warmly in plain text - Orbit will re-show the current step next.',
  ];
  return lines.join('\n');
}

export function buildGuidedOnboardingBuildPromptBlock({ includeMilestonePrefix = false, cfg = null, milestones = {} } = {}) {
  return prependOnboardingPositionBlock(buildGuidedOnboardingBuildPromptBlockBody({ includeMilestonePrefix }), {
    cfg,
    currentStep: 'build_prompt_prepare',
    milestones,
    sessionAnswers: { q1_vibe_chosen: 'answered', q3_theme_chosen: 'answered' },
  });
}

function guidedStateFromStepArgs({
  sessionAnswers = {},
  currentStep = null,
  pathChosen = null,
  piecesPath = null,
  milestones = {},
} = {}) {
  const answers = {
    vibe: sessionAnswers.q1_vibe_chosen || null,
    marks: null,
    object: sessionAnswers.q3_theme_chosen || null,
    icon: null,
  };
  let derivedCurrentStep = currentStep;
  if (!derivedCurrentStep) {
    if (pathChosen === 'power') derivedCurrentStep = 'foundation_agent';
    else if (answers.object) derivedCurrentStep = 'build_prompt_prepare';
    else if (answers.vibe) derivedCurrentStep = 'q3_theme';
    else derivedCurrentStep = 'q1_vibe';
  }
  const inferredAnswers = {
    ...answers,
    vibe: answers.vibe || (reachedState(derivedCurrentStep, 'q3_theme') ? 'answered' : null),
    object: answers.object || (reachedState(derivedCurrentStep, 'build_prompt_prepare') ? 'answered' : null),
  };
  const buildQueued = milestones.qubicBuildQueued === true || reachedState(derivedCurrentStep, 'build_prompt_queued');
  const buildBuilt = milestones.qubicBuilt === true || reachedState(derivedCurrentStep, 'qubic_play_themed');
  return {
    version: APOLLO_GUIDED_ONBOARDING_VERSION,
    currentStep: derivedCurrentStep,
    answers: inferredAnswers,
    progress: {
      qubicBuildQueued: buildQueued,
      qubicBuilt: buildBuilt,
      appIconSet: milestones.appIconSet === true || reachedState(derivedCurrentStep, 'icons_embed'),
      worldsUnlocked: milestones.worldsUnlocked === true || reachedState(derivedCurrentStep, 'foundation_agent'),
      // #4933 — foundation order agent → mcp → import → orbit_doc → complete: each step is
      // done once we've reached the following step.
      agentSetupComplete: milestones.agentSetupComplete === true || reachedState(derivedCurrentStep, 'foundation_mcp'),
      mcpSetupComplete: milestones.mcpSetupComplete === true || reachedState(derivedCurrentStep, 'foundation_import'),
      firstProjectImported: milestones.firstProjectImported === true || reachedState(derivedCurrentStep, 'foundation_orbit_doc'),
      orbitBasicsRead: milestones.orbitBasicsRead === true || reachedState(derivedCurrentStep, 'complete'),
    },
    piecesPath,
    buildPromptQueued: buildQueued,
    buildPrompt: {
      status: buildQueued ? 'queued' : 'idle',
      queued: buildQueued,
      built: buildBuilt,
    },
    completedOnboarding: false,
  };
}

function cfgFromStepArgs(args = {}) {
  if (args.cfg && typeof args.cfg === 'object') return args.cfg;
  return {
    settings: {
      onboardingPath: args.pathChosen || null,
      onboardingMilestones: args.milestones || {},
      apolloGuidedOnboarding: guidedStateFromStepArgs(args),
    },
  };
}

function prependOnboardingPositionBlock(block, args = {}) {
  const contractStep = args.currentStep
    || args.cfg?.settings?.apolloGuidedOnboarding?.currentStep
    || guidedStateFromStepArgs(args).currentStep;
  const modelContract = getModelContractBlock(contractStep);
  const modelContractBlock = modelContract
    ? [
      '# Current-step model contract',
      `Teaching: ${modelContract.teaching}`,
      `Required action: ${modelContract.requiredAction}`,
      `Forbidden: ${modelContract.forbidden.join(' | ')}`,
      `Retry: ${modelContract.retryMechanism}`,
    ].join('\n')
    : null;
  const reconciliation = args.reconciliation?.changed === true && args.reconciliation?.briefing
    ? [
      '# Reconciliation - this turn only',
      'Use this as context for one natural sentence if it helps. Never recite these labels or fields.',
      `Finding: ${args.reconciliation.briefing.finding}`,
      `Action: ${args.reconciliation.briefing.action}`,
      `Framing: ${args.reconciliation.briefing.framing}`,
    ].join('\n')
    : null;
  const pendingUserQuestion = String(
    args.pendingUserQuestion
    || args.cfg?.settings?.apolloGuidedOnboarding?.pendingUserQuestion
    || '',
  ).trim();
  const pendingQuestion = pendingUserQuestion
    ? [
      '# User question from the answer just recorded',
      'Answer this question briefly in plain text, then continue the onboarding beat.',
      'Do not repeat a question you already asked.',
      `Question: ${pendingUserQuestion}`,
    ].join('\n')
    : null;
  const handledRevision = args.revision?.revision;
  const revision = handledRevision
    ? [
      '# REVISION - this turn only',
      'This is ephemeral turn context. Never expose these labels or internal state names.',
      `Changed choice: ${handledRevision.answerKey === 'vibe' ? 'world' : 'light/dark mode'}`,
      `Old value: ${handledRevision.from}`,
      `New value: ${handledRevision.to}`,
      `Existing build mismatched: ${args.revision.buildInputMismatch === true ? 'yes' : 'no'}`,
      args.revision.buildInputMismatch === true
        ? `Explain plainly: "I changed your saved ${handledRevision.answerKey === 'vibe' ? 'world' : 'mode'} choice to ${handledRevision.to}. The build already in Pipeline still uses ${handledRevision.from}, so I'm not starting another build automatically. We can decide what to do with that next."`
        : `Explain plainly: "Got it — I changed the ${handledRevision.answerKey === 'vibe' ? 'world' : 'mode'} from ${handledRevision.from} to ${handledRevision.to}. We'll stay right here and use ${handledRevision.to} going forward."`,
      'Stay on the current step. Do not capture another answer, prepare a prompt, queue work, create a project, or trigger a build this turn.',
    ].join('\n')
    : null;
  return [
    '',
    buildOnboardingPositionLine(cfgFromStepArgs(args)),
    onboardingInvariant('position_block_sovereign'),
    onboardingInvariant('position_block_awareness_only'),
    onboardingInvariant('acknowledge_user_reply_first'),
    onboardingInvariant('ui_reference_includes_location'),
    ONBOARDING_DEGRADED_MODE_DIRECTIVE,
    modelContractBlock,
    reconciliation,
    pendingQuestion,
    revision,
    block.replace(/^\n/, ''),
  ].filter((line) => line !== null).join('\n');
}

// #4422 - PIECES PHASE step block. The game is built; the user is turning the plain
// X/O into real art in Image Studio. Orbit drives the fork question, the generation,
// and the embed server-side; this only shapes the model's short replies in between.
export function buildGuidedOnboardingPiecesStepBlock({ currentStep = 'icons_intro', piecesPath = null, cfg = null, milestones = {}, reconciliation = null, revision = null } = {}) {
  const lines = [
    '',
    '# Onboarding Step - Custom Pieces in Sivants Studio (Orbit is driving this step-by-step)',
    onboardingInvariant('pieces_phase_no_draft_generate_embed'),
    'The game is built. This is the Sivants Studio phase for pieces and the app icon, so keep replies short and operational.',
  ];
  if (currentStep === 'app_icon_intro') {
    lines.push(onboardingInvariant('image_mode_prompts_style_only'));
  }
  // #4508 - single path: Orbit composes a pieces prompt, offers it with an Approve button,
  // then loads it into Icon Gen's vibe box on confirm. No step-by-step UI walkthrough, no
  // auto-generation. piecesPath is null until the user confirms, then 'guided'.
  if (!piecesPath) {
    lines.push(onboardingInvariant('pieces_prompt_no_relist_generate_ui_walkthrough'));
  } else {
    lines.push(onboardingInvariant('pieces_loaded_no_reexplain_ui_invent_generated_or_markers'));
  }
  // Hard guard against off-happy-path hallucination: the guided rail is TOOL-FREE, so the model
  // has zero ability to act. When a user goes off-script (e.g. "can you compress these with Sharp?"
  // after an embed error) it must NOT invent capabilities - this is exactly where it wandered into
  // fake sandbox tasks, drafted a Pipeline prompt with a model name, and claimed "I'll queue that".
  // Facts so Apollo can actually HELP with sincere questions (not deflect them): what to make,
  // and where things are in Icon Gen.
  lines.push(onboardingInvariant('pieces_dislike_no_regenerate_or_queue'));
  lines.push('If they ask WHAT to make, suggest a couple of concrete pieces that fit their world (e.g. a Matrix world → a glowing green cursor and a red pill; a space world → a rocket and a planet) - two distinct, simple marks. If they ask WHERE things are or what to do next in Icon Gen: it has three tabs across the top - Generate, Icon List, and Pick Winners. Their generated options appear under the Pick Winners tab; there they click their favourite for each of the two pieces, then hit the Send to Apollo button in that Pick Winners area. If they ask WHY Icon Gen instead of Image Mode, say Image Mode is for one-off images and exploration, while Icon Gen is for batches that need to look like a unified icon/image family. Answer these plainly and helpfully.');
  lines.push(onboardingInvariant('handoff_ends_with_return_question'));
  lines.push(ONBOARDING_OFF_SCRIPT_HUMOR);
  lines.push(onboardingInvariant('never_show_milestone_or_marker_syntax'));
  return prependOnboardingPositionBlock(lines.join('\n'), { cfg, currentStep, piecesPath, milestones, reconciliation, revision });
}

export function buildGuidedOnboardingStepBlock({ sessionAnswers = {}, pathChosen = null, currentStep = null, piecesPath = null, isCustomVibe = false, customElements = null, vibe = null, cfg = null, milestones = {}, agentDetection = null, agentDefaultLabel = null, reconciliation = null, revision = null, lastEmittedQuestionText = null, pendingUserQuestion = null } = {}) {
  const positionArgs = { cfg, sessionAnswers, pathChosen, currentStep, piecesPath, milestones, reconciliation, revision, lastEmittedQuestionText, pendingUserQuestion };
  if (currentStep === 'qubic_create') {
    return prependOnboardingPositionBlock([
      '',
      '# Onboarding Step - Create Qubic',
      onboardingInvariant('qubic_create_no_self_reintroduction'),
      onboardingInvariant('qubic_create_affirmative_tool_same_turn'),
      onboardingInvariant('qubic_create_no_stall_or_initiated_claim'),
      onboardingInvariant('qubic_create_no_success_before_verified_result'),
      onboardingInvariant('qubic_create_result_names_surfaces'),
      'Say this in plain text, with no extra preface:',
      '"First, we\'ll make a tiny demo game called Qubic so you can see Orbit work end to end before touching real code. Qubic is 3D tic-tac-toe: four stacked 4x4 boards, 76 ways to win, Parker Brothers, 1964. Orbit will create it the same way it creates your real projects: with context files, ORBIT.md, and a completion log already set up. Ready to start?"',
    ].join('\n'), positionArgs);
  }

  if (currentStep === 'qubic_play_vanilla') {
    const qubicCreatedDuringOnboarding = milestones.qubicCreatedDuringOnboarding === true;
    return prependOnboardingPositionBlock([
      '',
      '# Onboarding Step - Play Qubic in Arcade',
      onboardingInvariant('current_step_only_no_future_forks'),
      qubicCreatedDuringOnboarding
        ? 'Tell the user exactly: "Done - I created Qubic for you. You\'ll see it in your Projects list and in Tools. Right now it has just the default mode, Arcade - we\'ll make your version in a second. Go check it out and play a round, then come back and tell me what you think."\nName Projects, Tools, and Qubic explicitly so the existing message-reference highlights fire. No new highlight mechanism is needed or implied. End on the return question so they come back with a reaction, not a bare "done".'
        : 'Say this in plain text, with no extra preface: "Qubic is already set up as a tiny demo project built with Orbit\'s conventions. Open it in Arcade, play a round, then come back and tell me what you think."',
      onboardingInvariant('handoff_ends_with_return_question'),
    ].join('\n'), positionArgs);
  }

  if (currentStep === 'qubic_play_themed') {
    return prependOnboardingPositionBlock([
      '',
      '# Onboarding Step - Play themed Qubic',
      onboardingInvariant('current_step_only_no_future_forks'),
      'The themed Qubic build is ready. Ask the user to open Qubic, play the transformed version, then come back and tell you what they think.',
      'If the user asks a sincere side question, answer it briefly, then re-offer only this play step.',
      onboardingInvariant('handoff_ends_with_return_question'),
    ].join('\n'), positionArgs);
  }

  // #4422 - PIECES PHASE (post-build). Once the game is built and we're on the icon
  // steps, do NOT fall through to the build-prompt block. Orbit drives the substantive
  // narration (the fork question, generation, embed) server-side; the model's only job
  // here is a short, warm reply that doesn't re-explain the build or invent actions.
  if (currentStep === 'icons_intro' || currentStep === 'app_icon_intro' || currentStep === 'icons_embed') {
    return buildGuidedOnboardingPiecesStepBlock({ currentStep, piecesPath, cfg, milestones, reconciliation, revision });
  }

  // #4970 — foundation_agent is now its OWN beat: a real transition off the Qubic arc into
  // coding-agent setup, branched on the DETECTED AGENTS payload (same family as the POSITION
  // block — Apollo narrates it, never recites it). The auto-default is written server-side
  // BEFORE this renders, so a found agent is announced as a done thing, not a plan.
  if (currentStep === 'foundation_agent') {
    return prependOnboardingPositionBlock([
      '',
      buildOnboardingAgentDetectionBlock(agentDetection || {}, { currentDefaultLabel: agentDefaultLabel }),
      '# Onboarding Step - Coding agent (the transition beat)',
      onboardingInvariant('agent_detection_block_awareness_only'),
      onboardingInvariant('agent_beat_transition_from_qubic'),
      onboardingInvariant('agent_beat_found_branch'),
      onboardingInvariant('agent_beat_none_branch'),
      onboardingInvariant('agent_beat_no_tier_teaching'),
      onboardingInvariant('agent_beat_handoff_to_mcp'),
      ONBOARDING_OFF_SCRIPT_HUMOR,
      onboardingInvariant('foundation_never_declare_complete'),
    ].join('\n'), positionArgs);
  }

  // Phase 3 - foundation setup (MCP → first real project → send-off). Orbit server-drives each
  // step's narration; the model only answers side questions warmly and does NOT advance itself.
  if (currentStep === 'foundation_orbit_doc' || currentStep === 'foundation_import' || currentStep === 'foundation_mcp') {
    return prependOnboardingPositionBlock([
      '',
      '# Onboarding Step - Foundation setup (Orbit is driving this step-by-step)',
      onboardingInvariant('foundation_no_reexplain_invent_or_advance'),
      onboardingInvariant('foundation_final_no_loop_reteach'),
      ONBOARDING_OFF_SCRIPT_HUMOR,
      onboardingInvariant('foundation_never_declare_complete'),
    ].join('\n'), positionArgs);
  }

  if (pathChosen === 'power') {
    return prependOnboardingPositionBlock([
      '',
      '# Onboarding Step - Path A',
      'The user chose Jump right in. Keep them out of the Qubic demo. If Orbit has not already server-narrated the foundation setup step, give a brief setup-oriented reply and direct them to connect a coding agent first.',
    ].join('\n'), positionArgs);
  }

  if (areGuidedOnboardingAnswersComplete(sessionAnswers)) {
    return prependOnboardingPositionBlock(buildGuidedOnboardingBuildPromptBlockBody(), positionArgs);
  }

  const step = nextGuidedOnboardingStep(sessionAnswers);
  const done = countGuidedOnboardingAnswers(sessionAnswers);
  const priorLabels = GUIDED_ONBOARDING_ANSWER_STEPS
    .slice(0, done)
    .map(item => item.label)
    .join(', ');
  const nextStep = GUIDED_ONBOARDING_ANSWER_STEPS[done + 1] || null;

  const lines = [
    '',
    `# Onboarding Step - Guided rail Q${step.question} of ${GUIDED_ONBOARDING_ANSWER_STEPS.length}`,
    onboardingInvariant('guided_no_tools_or_function_calls'),
  ];

  if (priorLabels) lines.push(`Already locked: ${priorLabels}.`);
  if (step.question === 1) {
    lines.push(onboardingInvariant('current_step_only_no_future_forks'));
    lines.push(onboardingInvariant('q1_no_congratulatory_ack'));
    lines.push(onboardingInvariant('q1_transform_after_play'));
    lines.push(onboardingInvariant('q1_exactly_three_example_worlds'));
  }
  if (step.question === 2) {
    lines.push(onboardingInvariant('q2_seen_game_frame'));
  }
  // #4968 — reference copy the model parrots BEGINS with the reaction slot, so the
  // acknowledge-first beat is delivered inline instead of relying on a rule it skipped.
  // A second ask on the same step must not quote the canonical question again. It names
  // the missing piece, and the next ask after that is a different follow-up.
  const guidedSettings = cfg?.settings?.apolloGuidedOnboarding || {};
  const lastEmitted = lastEmittedQuestionText != null
    ? lastEmittedQuestionText
    : (guidedSettings.lastEmittedQuestionText || '');
  const missingDetail = GUIDED_ANSWER_MISSING_DETAIL[step.answerKey] || GUIDED_ANSWER_MISSING_DETAIL.vibe;
  const questionText = guidedQuestionTextForTurn({
    canonicalQuestion: step.prompt,
    lastEmittedQuestionText: lastEmitted,
    missingDetail,
    expectedInputKind: step.answerKey,
  });
  const repeatingQuestion = !sameGuidedQuestionText(questionText, step.prompt);
  if (repeatingQuestion) {
    lines.push('Ignore any earlier example of the question in this block. Do not quote it.');
    lines.push(`The user has not answered yet. Say only what is still missing, in your own warm words: "${questionText}"`);
  } else {
    lines.push(`Ask this question now, in your own warm conversational words: "${ONBOARDING_REACTION_SLOT} ${step.prompt}"`);
  }
  lines.push(onboardingInvariant('guided_no_tool_result_saved_ack'));
  lines.push(onboardingInvariant('guided_never_show_markers_or_change_question'));
  lines.push('If the user asks a side question, answer it briefly in plain text. If you still need the answer, say what is missing. Never send the same question text twice in a row.');
  lines.push(ONBOARDING_OFF_SCRIPT_HUMOR);
  lines.push(onboardingInvariant('question_must_end_message'));
  return prependOnboardingPositionBlock(lines.join('\n'), positionArgs);
}
