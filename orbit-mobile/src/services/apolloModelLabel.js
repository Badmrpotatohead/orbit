// #8053 - The PWA cannot read the Apollo model catalogue (GET /api/apollo/models is
// localhost-only), and the server ignores any model the client sends: Apollo turns
// always run the server-resolved model (src/chat.js, resolveApolloChatModel). The
// header therefore names only the model the server REPORTED on a finished turn
// (the `model` field of the chat stream's `done` event), and stays neutral until
// it has one. A hard-coded name here goes stale every time the default moves.

const KNOWN_LABELS = {
  'claude-haiku-5-5': 'Claude Haiku 5.5',
  'gpt-6-luna': 'GPT-6 Luna',
  'gpt-5.6-luna': 'GPT-5.6 Luna',
};

/** Human label for a server-reported Apollo model id, or null when unknown. */
export function apolloModelLabel(modelId) {
  const id = typeof modelId === 'string' ? modelId.trim() : '';
  if (!id) return null;
  const known = KNOWN_LABELS[id.toLowerCase()];
  if (known) return known;
  const gpt = /^gpt-(\d+(?:\.\d+)?)-([a-z][a-z0-9]*)$/i.exec(id);
  if (gpt) return `GPT-${gpt[1]} ${gpt[2].charAt(0).toUpperCase()}${gpt[2].slice(1).toLowerCase()}`;
  return id;
}

/** The Apollo header subtitle: names the model only when the server reported one. */
export function apolloHeaderSubtitle(modelId, metadata = {}) {
  const label = apolloModelLabel(modelId);
  const answer = metadata.fallbackFrom === 'claude-haiku-5-5'
    ? 'Answered by Luna - Haiku was unavailable for this reply.'
    : label ? `Apollo · ${label}` : 'Apollo';
  return answer + (metadata.covered === true ? ' · Included with your Orbit plan' : '');
}
