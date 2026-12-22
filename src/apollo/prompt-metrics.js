import { get_encoding } from 'tiktoken';

let encoder;
export function countApolloTokens(value) {
  encoder ||= get_encoding('cl100k_base');
  return encoder.encode(typeof value === 'string' ? value : JSON.stringify(value ?? '')).length;
}
export const apolloSection = (name, text) => text ? `<apollo-section name="${name}">\n${text}\n</apollo-section>` : '';
export const APOLLO_VOLATILE_BOUNDARY = '\n<!-- apollo-volatile-context -->\n';

export function apolloPromptBreakdown(system = '', tools = [], history = []) {
  const sections = Object.fromEntries(['persona', 'referenceBlock', 'piecesReferenceBlock', 'actionMarkerBlock', 'APOLLO_CONVENTIONS', 'toolIndex', 'manifest', 'onboardingBlock', 'toolGuidance'].map(key => [key, 0]));
  for (const match of system.matchAll(/<apollo-section name="([\w-]+)">\n([\s\S]*?)\n<\/apollo-section>/g)) {
    sections[match[1]] = (sections[match[1]] || 0) + countApolloTokens(match[2]);
  }
  return { tokenizer: 'cl100k_base', estimated: true, sections,
    system: countApolloTokens(system), toolDefinitions: countApolloTokens(tools), conversationHistory: countApolloTokens(history),
    total: countApolloTokens(system) + countApolloTokens(tools) + countApolloTokens(history) };
}

// A breakpoint on the stable system block also covers preceding tool definitions.
export function apolloCachedSystem(system = '') {
  const index = system.indexOf(APOLLO_VOLATILE_BOUNDARY);
  const stable = index < 0 ? system : system.slice(0, index);
  const volatile = index < 0 ? '' : system.slice(index);
  return [ ...(stable ? [{ type: 'text', text: stable, cache_control: { type: 'ephemeral' } }] : []),
    ...(volatile ? [{ type: 'text', text: volatile }] : []) ];
}
