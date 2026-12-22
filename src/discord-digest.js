// ============================================================
// Orbit — Apollo Discord Digest Injection (#2094)
// ============================================================
// Bridges the orbit-discord plugin's discord_digest into Apollo's system
// context. When Apollo's system prompt is assembled, buildApolloDiscordDigest()
// pulls unseen flagged messages from the plugin and returns a ready-to-inject
// text block — then marks those messages seen so they never re-inject.
//
// This module calls the plugin's digest functions DIRECTLY (no MCP round-trip)
// via createRequire. Requiring the plugin entry point is side-effect-free: it
// only returns the exported activate function plus its attached _internal map;
// it does not run activate().
//
// Failure posture: every path is wrapped. A missing, disabled, or throwing
// plugin yields null — Apollo's system prompt is built without a digest and
// the session is never disrupted.

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { orbitDir } from './paths.js';
import { log } from './logger.js';

const _require = createRequire(import.meta.url);
const PLUGIN_INDEX = join(orbitDir, 'plugins', 'orbit-discord', 'index.js');

// Priority → digest line prefix.
const PRIORITY_PREFIX = {
  high: '🔴 HIGH',
  normal: '🟡 NORMAL',
  low: '🟢 LOW',
};

/**
 * Build the Apollo Discord digest block from unseen flagged messages, and mark
 * those messages seen. Returns the block string, or null when there is nothing
 * to inject (no plugin, no unseen messages, or any error).
 *
 * The returned block has the exact shape:
 *   [DISCORD DIGEST — last 24h — {summary}]
 *   {one line per flagged message}
 *   [END DISCORD DIGEST]
 *
 * Never throws.
 *
 * @returns {string|null}
 */
export function buildApolloDiscordDigest() {
  try {
    const mod = _require(PLUGIN_INDEX);
    const internal = mod && mod._internal;
    if (!internal || typeof internal.discordDigest !== 'function') return null;

    const result = internal.discordDigest({ since_hours: 24 });
    if (
      !result ||
      result.empty ||
      !Array.isArray(result.flagged) ||
      result.flagged.length === 0
    ) {
      // Empty digest injects nothing — no noise when there is nothing to surface.
      return null;
    }

    const lines = result.flagged.map((m) => {
      const prefix = PRIORITY_PREFIX[m && m.priority] || PRIORITY_PREFIX.normal;
      const channel = (m && (m.channel_name || m.channel_id)) || 'unknown';
      const author = (m && m.author_name) || 'unknown';
      const content = String((m && m.content) || '').slice(0, 120);
      return `${prefix} [${channel}] @${author}: ${content}`;
    });

    const block =
      `[DISCORD DIGEST — last 24h — ${result.summary}]\n` +
      lines.join('\n') +
      '\n[END DISCORD DIGEST]';

    // Mark every included message seen — Apollo has now seen them, so they
    // will not re-inject next session unless new messages arrive. This runs
    // AFTER the digest block is built, never before.
    if (typeof internal.markDigestSeen === 'function') {
      const ids = result.flagged
        .map((m) => m && m.message_id)
        .filter((id) => id != null);
      internal.markDigestSeen(ids);
    }

    return block;
  } catch (err) {
    try {
      log(`[discord-digest] injection skipped: ${err && err.message ? err.message : String(err)}`);
    } catch { /* ignore */ }
    return null;
  }
}
