export type GuidedOnboardingStep =
  | 'opening'
  | 'path_choice'
  | 'guided_intro_q1'
  | 'q1_vibe'
  | 'q1_vibe_confirm'
  | 'q2_marks'
  | 'q3_theme'
  | 'q4_icon'
  | 'build_prompt_prepare'
  | 'build_prompt_approval'
  | 'build_prompt_queued'
  | 'qubic_play'
  | 'icons_intro'
  | 'icons_embed'
  | 'foundation_agent'
  | 'foundation_mcp'
  | 'foundation_import'
  | 'complete';

export type GuidedOnboardingState = {
  currentStep?: GuidedOnboardingStep | string;
  allowedNextSteps?: string[];
  answers?: {
    vibe?: string | null;
    marks?: string | null;
    theme?: string | null;
    icon?: string | null;
  };
  buildPromptPrepared?: boolean;
  buildPromptQueued?: boolean;
  qubicVisible?: boolean;
};

export type ApprovalCardViewModel = {
  visible: boolean;
  disabled: boolean;
  statusLabel: string;
  title: string;
  subtitle: string;
  actionLabel: string;
  canTriggerBuild: boolean;
  showQubic: boolean;
  answers: Array<{ label: string; value: string }>;
};

export type ApprovalCardBuildRequest = {
  nextStep: 'build_prompt_queued';
  source: 'approval-card';
  state: GuidedOnboardingState;
};

type ApprovalCardProps = {
  state: GuidedOnboardingState;
  promptPreview?: string;
  busy?: boolean;
  error?: string | null;
  onReviewPrompt?: () => void;
  onEditPrompt?: () => void;
  onCancel?: () => void;
  onBuildSequenceRequested: (request: ApprovalCardBuildRequest) => void | Promise<void>;
};

const ANSWER_LABELS = [
  ['vibe', 'World'],
  ['marks', 'Marks'],
  ['theme', 'Theme'],
  ['icon', 'Icon'],
] as const;

function cleanText(value: unknown) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function isBuildApprovalState(state: GuidedOnboardingState) {
  return state.currentStep === 'build_prompt_approval';
}

export function shouldRenderQubicDuringGuidedFlow(state: GuidedOnboardingState) {
  return state.qubicVisible === true;
}

export function getApprovalCardViewModel(state: GuidedOnboardingState): ApprovalCardViewModel {
  const allowedNextSteps = Array.isArray(state.allowedNextSteps) ? state.allowedNextSteps : [];
  const canTriggerBuild = isBuildApprovalState(state)
    && allowedNextSteps.includes('build_prompt_queued')
    && state.buildPromptPrepared === true
    && state.buildPromptQueued !== true;

  return {
    visible: isBuildApprovalState(state),
    disabled: !canTriggerBuild,
    statusLabel: state.buildPromptQueued === true ? 'Queued' : 'Awaiting approval',
    title: 'Qubic build prompt',
    subtitle: 'Review the generated prompt before Orbit sends it to Pipeline.',
    actionLabel: state.buildPromptQueued === true ? 'Queued' : 'Approve and build',
    canTriggerBuild,
    showQubic: shouldRenderQubicDuringGuidedFlow(state),
    answers: ANSWER_LABELS
      .map(([key, label]) => ({ label, value: cleanText(state.answers?.[key]) }))
      .filter((answer) => answer.value),
  };
}

export function ApprovalCard({
  state,
  promptPreview = '',
  busy = false,
  error = null,
  onReviewPrompt,
  onEditPrompt,
  onCancel,
  onBuildSequenceRequested,
}: ApprovalCardProps) {
  const view = getApprovalCardViewModel(state);
  if (!view.visible) return null;

  const handleApprove = async () => {
    if (!view.canTriggerBuild || busy) return;
    await onBuildSequenceRequested({
      nextStep: 'build_prompt_queued',
      source: 'approval-card',
      state,
    });
  };

  return (
    <section className="onboarding-approval-card" aria-label="Qubic build approval">
      <header className="onboarding-approval-card__header">
        <span className="onboarding-approval-card__dot" aria-hidden="true" />
        <div className="onboarding-approval-card__heading">
          <p className="onboarding-approval-card__status">{view.statusLabel}</p>
          <h3>{view.title}</h3>
          <p>{view.subtitle}</p>
        </div>
      </header>

      {view.answers.length > 0 && (
        <dl className="onboarding-approval-card__answers">
          {view.answers.map((answer) => (
            <div key={answer.label}>
              <dt>{answer.label}</dt>
              <dd>{answer.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {promptPreview && (
        <pre className="onboarding-approval-card__preview">
          <code>{promptPreview}</code>
        </pre>
      )}

      {view.showQubic && (
        <div className="onboarding-approval-card__qubic-slot" data-qubic-guided-visible="true" />
      )}

      {error && <p className="onboarding-approval-card__error">{error}</p>}

      <footer className="onboarding-approval-card__actions">
        <button type="button" className="onboarding-approval-card__secondary" onClick={onReviewPrompt}>
          Review prompt
        </button>
        <button type="button" className="onboarding-approval-card__secondary" onClick={onEditPrompt}>
          Edit
        </button>
        <button type="button" className="onboarding-approval-card__secondary" onClick={onCancel}>
          Stop the tour
        </button>
        <button
          type="button"
          className="onboarding-approval-card__primary"
          disabled={busy || view.disabled}
          onClick={handleApprove}
        >
          {busy ? 'Sending...' : view.actionLabel}
        </button>
      </footer>
    </section>
  );
}

export default ApprovalCard;
