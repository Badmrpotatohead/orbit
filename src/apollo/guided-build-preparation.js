/**
 * Finish the server-owned build-prompt preparation after the final guided
 * answer. The callbacks keep persistence and narration in server.js while this
 * coordinator makes the eligibility and idempotency rules directly testable.
 */
export async function driveBuildPreparationAfterFinalAnswer({
  recordedAnswer,
  getState,
  explainVibeCoding,
  draftBuildPrompt,
}) {
  let state = getState();
  const finalObjectRecorded = recordedAnswer?.ok === true
    && recordedAnswer.step?.answerKey === 'object';

  if (!finalObjectRecorded || state?.currentStep !== 'build_prompt_prepare') {
    return { drove: false, reason: 'not-final-object-answer', state };
  }
  if (state.qubicProjectShown !== true) {
    return { drove: false, reason: 'project-not-shown', state };
  }

  const beats = [];
  if (state.vibeCodingExplained !== true) {
    await explainVibeCoding();
    beats.push('vibe_coding_intro');
    state = getState();
  }

  if (state.buildPrompt?.prepared !== true) {
    await draftBuildPrompt();
    beats.push('build_prompt_draft');
    state = getState();
  }

  return { drove: beats.length > 0, beats, state };
}
