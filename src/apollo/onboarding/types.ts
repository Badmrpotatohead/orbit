export type ApolloGuidedOnboardingStep =
  | 'opening'
  | 'path_choice'
  | 'qubic_create'
  | 'qubic_play_vanilla'
  | 'q1_vibe'
  | 'q1_vibe_confirm'
  | 'q3_theme'
  | 'build_prompt_prepare'
  | 'build_prompt_approval'
  | 'build_prompt_queued'
  | 'qubic_play_themed'
  | 'icons_intro'
  | 'app_icon_intro'
  | 'icons_embed'
  | 'foundation_agent'
  | 'foundation_orbit_doc'
  | 'foundation_import'
  | 'foundation_mcp'
  | 'complete';

export type ApolloGuidedOnboardingAnswerKey = 'vibe' | 'object' | 'marks' | 'icon' | 'chatSurface';

export type EvidenceId =
  | 'guided_path_selected'
  | 'qubic_project_scaffold_valid'
  | 'vanilla_play_return_recorded'
  | 'vibe_answer_recorded'
  | 'custom_vibe_confirmed'
  | 'vibe_answer_did_not_require_confirmation'
  | 'object_answer_recorded'
  | 'build_prompt_prepared'
  | 'build_prompt_approved_or_queued'
  | 'qubic_build_completed'
  | 'themed_play_return_recorded'
  | 'pieces_embedded'
  | 'pieces_step_declined'
  | 'app_icon_set'
  | 'app_icon_step_declined'
  | 'embed_step_completed'
  | 'worlds_unlock_declined'
  | 'coding_agent_configured'
  | 'mcp_connection_configured'
  | 'first_real_project_imported'
  | 'orbit_guide_completed'
  | 'orbit_guide_declined'
  | 'onboarding_complete';

export type EvidencePredicate =
  | { evidence: EvidenceId }
  | { allOf: EvidencePredicate[] }
  | { anyOf: EvidencePredicate[] }
  | { not: EvidencePredicate }
  | { constant: boolean };

export type OnboardingAttemptOutcome =
  | 'started'
  | 'succeeded'
  | 'failed'
  | 'declined'
  | 'cancelled';

export type OnboardingAttemptAction =
  | 'choose_path'
  | 'create_qubic'
  | 'play_vanilla'
  | 'record_vibe'
  | 'confirm_custom_vibe'
  | 'choose_object'
  | 'prepare_build_prompt'
  | 'approve_build_prompt'
  | 'build_qubic'
  | 'play_themed'
  | 'generate_game_pieces'
  | 'skip_game_pieces'
  | 'generate_app_icon'
  | 'skip_app_icon'
  | 'embed_qubic_pieces'
  | 'unlock_qubic_worlds'
  | 'configure_coding_agent'
  | 'generate_mcp_guide'
  | 'import_first_project'
  | 'review_orbit_guide'
  | 'skip_orbit_guide'
  | 'finish_onboarding';

export type ApolloGuidedOnboardingAnswerMilestone =
  | 'q1_vibe_chosen'
  | 'q3_theme_chosen'
  | 'chatSurface';

export type ApolloOnboardingRuntimeMilestone =
  | 'qubicBuildQueued'
  | 'qubicBuilt'
  | 'qubicPlayed'
  | 'readyForIcons'
  | 'firstApolloAction'
  | 'builderStepCompleted'
  | 'builderSkipped'
  | 'completedOnboarding'
  | 'qubicRevealed'
  | 'agentSetupComplete'
  | 'orbitBasicsRead'
  | 'iconsEmbedded'
  | 'appIconSet'
  | 'worldsUnlocked'
  | 'mcpSetupComplete'
  | 'firstProjectImported'
  | 'qubicArcCompleted';

export type ApolloOnboardingMilestone =
  | ApolloGuidedOnboardingAnswerMilestone
  | ApolloOnboardingRuntimeMilestone;

export interface ApolloGuidedOnboardingAnswers {
  vibe: string | null;
  object: string | null;
  marks: string | null;
  icon: string | null;
}

export type ApolloGuidedOnboardingProgress = Partial<Record<ApolloOnboardingMilestone, boolean>>;

export type ApolloQubicRegistrationStatus =
  | 'unregistered'
  | 'registered_hidden'
  | 'registered_visible'
  | 'build_queued'
  | 'built';

export type ApolloBuildPromptStatus =
  | 'idle'
  | 'preparing'
  | 'ready_for_approval'
  | 'queued'
  | 'running'
  | 'completed'
  | 'built'
  | 'failed';

export interface ApolloBuildPromptState {
  status: ApolloBuildPromptStatus;
  prepared: boolean;
  queued: boolean;
  promptId?: string | number | null;
  queueProjectSlug?: 'qubic' | string | null;
  preparedAt?: string | null;
  queuedAt?: string | null;
  error?: string | null;
}

export interface ApolloOnboardingEvidenceRecord {
  met: true;
  at: string;
  source: string;
}

export interface ApolloOnboardingStepAttempt {
  step: ApolloGuidedOnboardingStep;
  action: OnboardingAttemptAction;
  outcome: OnboardingAttemptOutcome;
  at: string;
}

export interface ApolloBuildInputFingerprintValues {
  vibe: string | null;
  object: string | null;
  marks: string | null;
  icon: string | null;
  chatSurface: 'connector' | 'terminal' | 'apollo' | null;
}

export interface ApolloBuildInputFingerprint {
  values: ApolloBuildInputFingerprintValues;
  at: string;
}

export interface ApolloGuidedOnboardingState {
  version: number;
  currentStep: ApolloGuidedOnboardingStep;
  allowedNextSteps: ApolloGuidedOnboardingStep[];
  answers: ApolloGuidedOnboardingAnswers;
  progress: ApolloGuidedOnboardingProgress;
  qubicRegisteredInternal: boolean;
  qubicVisible: boolean;
  qubicRegistrationStatus: ApolloQubicRegistrationStatus;
  buildPromptPrepared: boolean;
  buildPromptQueued: boolean;
  buildPrompt: ApolloBuildPromptState;
  stepEvidence?: Partial<Record<EvidenceId, ApolloOnboardingEvidenceRecord>>;
  stepAttempts?: ApolloOnboardingStepAttempt[];
  buildInputFingerprints?: Partial<Record<'prepared' | 'queued' | 'built', ApolloBuildInputFingerprint>>;
  completedOnboarding: boolean;
  migratedFromMarkersAt: string | null;
  updatedAt: string;
  lastAnswerSource?: string | null;
  lastTransitionSource?: string | null;
}

export interface ApolloGuidedOnboardingAnswerStep {
  question: 1 | 2 | null;
  milestone: ApolloGuidedOnboardingAnswerMilestone;
  answerKey: ApolloGuidedOnboardingAnswerKey;
  label: string;
  prompt: string;
}

export interface ApolloGuidedOnboardingStepContract {
  teaching: string;
  entryCondition: EvidencePredicate;
  donePredicate: EvidencePredicate;
  requiredAction: string;
  forbidden: string[];
  next: ApolloGuidedOnboardingStep[];
  skippable: boolean;
  retryMechanism: string;
}

export type ApolloGuidedOnboardingTransitionSource =
  | 'app'
  | 'user'
  | 'apollo'
  | 'migration'
  | 'milestone'
  | 'queue';

export interface ApolloGuidedOnboardingTransition {
  from: ApolloGuidedOnboardingStep;
  to: ApolloGuidedOnboardingStep;
  source: ApolloGuidedOnboardingTransitionSource;
  allowed: boolean;
  reason?: ApolloGuidedOnboardingTransitionFailureReason;
  at: string;
}

export type ApolloGuidedOnboardingTransitionFailureReason =
  | 'unknown-step'
  | 'illegal-transition'
  | 'unknown-answer-key'
  | 'empty-answer'
  | 'entry-condition-unmet'
  | 'done-predicate-unmet'
  | 'contract-violation';

export type ApolloGuidedOnboardingTransitionResult =
  | {
      ok: true;
      state: ApolloGuidedOnboardingState;
      transition?: ApolloGuidedOnboardingTransition;
      step?: ApolloGuidedOnboardingAnswerStep;
    }
  | {
      ok: false;
      reason: ApolloGuidedOnboardingTransitionFailureReason;
      state: ApolloGuidedOnboardingState;
      expected?: ApolloGuidedOnboardingAnswerKey | null;
      received?: ApolloGuidedOnboardingAnswerKey | null;
    };

export type ApolloGuidedOnboardingTransitionTable = Record<
  ApolloGuidedOnboardingStep,
  ApolloGuidedOnboardingStep[]
>;
