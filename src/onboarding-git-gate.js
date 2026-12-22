// One authority for both chat continuation and approval-card clicks. The existing
// registration settlement supplies readiness; no timer or background settler.
export function createOnboardingGitGate({ readConfig, capability, setupStatus }) {
  const pending = new Map();
  return function gate(snapshot, continueReady) {
    const started = snapshot.settings?.apolloGuidedOnboarding;
    const key = started?.sessionId;
    const step = started?.currentStep;
    const approvalId = started?.buildPrompt?.approvalId;
    if (!key) return Promise.resolve({ ok: false, reason: 'onboarding-session-missing' });
    if (pending.has(key)) return pending.get(key);
    const operation = (async () => {
      const git = await capability();
      if (!git.ready) return { ok: false, status: 409, step: 'git_prerequisite', capability: git, error: git.message };
      const setup = await setupStatus('qubic');
      if (setup.setupReady !== true) return { ok: false, status: 409, step: 'git_prerequisite', setup, error: setup.message };
      const current = readConfig();
      const state = current.settings?.apolloGuidedOnboarding;
      if (current.settings?.onboardingPath !== 'guided' || state?.sessionId !== key
          || state?.currentStep !== step
          || state?.buildPrompt?.approvalId !== approvalId) {
        return { ok: false, status: 409, reason: 'onboarding-moved', error: 'Onboarding changed while project setup was finishing.' };
      }
      return continueReady(current);
    })().finally(() => { pending.delete(key); });
    pending.set(key, operation);
    return operation;
  };
}
