// Canonical policy for completion events exposed to installed plugins.
// Plugins must never infer a ship from a raw queue status.
import { resolveVerdict } from '../queue.js';

export function shouldPublishPromptCompletionToPlugins(row) {
  return resolveVerdict(row) === 'shipped';
}
