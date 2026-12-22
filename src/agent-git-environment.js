export const AGENT_GIT_EDITOR_ENV = Object.freeze({
  GIT_EDITOR: 'true',
  GIT_SEQUENCE_EDITOR: 'true',
});

export function composeAgentGitEditorEnv(env = {}) {
  return { ...env, ...AGENT_GIT_EDITOR_ENV };
}
