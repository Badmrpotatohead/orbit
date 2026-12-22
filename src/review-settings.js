import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getCoreContextDir } from './context.js';

// Shipped editorial default: the bundled Orbit Prompt Review Guide
// (core/orbit-prompt-review-guide.md) plus the Deep Review operating rules.
// User overrides are stored separately so upgrades never overwrite them, and
// restoring the default follows the current release's guide.
const DEEP_REVIEW_OPERATING_RULES = `## Deep Review operating rules

You are reviewing this task, not executing it. Do not edit files, approve the task, or run it. Review against the supplied project evidence and recent completion history. Avoid duplicating completed work or recommending speculative cleanup, and preserve behavior that is already working. Distinguish verified findings from things you could not verify. Give each actionable finding a stable ID, its evidence, and a specific correction, then wait for the user's decision before integrating findings.`;

const FALLBACK_DEEP_REVIEW_PROMPT = `Review this proposed coding task against the supplied project evidence and recent completion history. Identify concrete correctness, security, usability, and verification gaps. Avoid duplicating completed work or recommending speculative cleanup. Preserve behavior that is already working. Distinguish verified findings from things you could not verify. Give each actionable finding a stable ID, evidence, and a specific correction. Do not edit files, approve the task, or execute it. Wait for the user's decision before integrating findings.`;

export function loadShippedReviewGuide() {
  try {
    return readFileSync(join(getCoreContextDir(), 'orbit-prompt-review-guide.md'), 'utf8').trim();
  } catch {
    return '';
  }
}

const shippedGuide = loadShippedReviewGuide();
export const DEFAULT_DEEP_REVIEW_PROMPT = shippedGuide
  ? `${shippedGuide}\n\n---\n\n${DEEP_REVIEW_OPERATING_RULES}`
  : FALLBACK_DEEP_REVIEW_PROMPT;

// Keep the model-prefix rule in one place. The settings surface uses this same
// check before saving, while the retained-review readiness gate uses it before
// launching. The native runners intentionally accept unreleased ids as long as
// they belong to the runner's documented model family.
export function deepReviewModelReadiness({ runnerId, model } = {}) {
  const id = String(runnerId || '').trim().toLowerCase();
  const value = typeof model === 'string' ? model.trim() : '';
  const codex = id === 'codex';
  const anthropicApi = id === 'anthropic-review-api';
  if (!codex && !anthropicApi && id !== 'claude' && id !== 'claude-code') {
    return { supported: true, reason: null };
  }
  const valid = codex ? value.startsWith('gpt-') : value.startsWith('claude-');
  if (valid) return { supported: true, reason: null };
  return {
    supported: false,
    reason: anthropicApi
      ? 'Select an Anthropic Claude model.'
      : codex ? 'Select a Codex model.' : 'Select a Claude model.',
  };
}

export function normalizeReviewPreferences(value = {}, previous = {}) {
  const object = v => v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  const current = { ...object(previous), ...object(value) };
  const text = (v, max) => typeof v === 'string' ? v.slice(0, max) : '';
  const auto = { ...object(previous.auto), ...object(current.auto) };
  return {
    promptOverride: typeof current.promptOverride === 'string' ? text(current.promptOverride, 32000) : null,
    runnerId: text(current.runnerId, 100),
    model: text(current.model, 200),
    effort: ['default', 'low', 'medium', 'high', 'xhigh', 'max'].includes(current.effort) ? current.effort : 'default',
    authSource: ['subscription', 'byok_api'].includes(current.authSource) ? current.authSource : null,
    auto: { high: auto.high === true, ludicrous: auto.ludicrous === true },
  };
}

export function effectiveDeepReviewPrompt(preferences) {
  return normalizeReviewPreferences(preferences).promptOverride ?? DEFAULT_DEEP_REVIEW_PROMPT;
}

// Automatic start is a new-queue event only. Editing, restarting, retries and
// saving settings cannot replay a user-funded invocation.
export function shouldAutoStartDeepReview({ preferences, prompt, event, alreadyStarted = false, readiness }) {
  const settings = normalizeReviewPreferences(preferences);
  return event === 'queued' && !alreadyStarted && prompt?.status === 'pending_approval'
    && settings.auto[prompt.complexity] === true && Boolean(settings.runnerId && settings.model && settings.authSource)
    && readiness?.supported === true;
}
