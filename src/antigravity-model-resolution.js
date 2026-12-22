// ============================================================================
// Orbit — the agy model id a queued Antigravity launch actually runs
// ----------------------------------------------------------------------------
// WHAT WAS WRONG. On 2026-09-17 (#7602 / q12265) Orbit recorded
// `google / gemini-3.8-flash` at effort `High` for a run, and agy's own footer
// read "Gemini 3.7 Flash (Low)" — from the first second of the run to the last.
// The interactive launch was
//   agy.exe --add-dir <sandbox> --dangerously-skip-permissions --prompt-interactive <prompt>
// with no `--model` and no `--effort`, so agy fell back to its own last-used
// model. Every agy run launched that day (#7597, #7599, #7600, #7601, #7602)
// ran 3.7 Flash Low. The row said one thing; the agent did another.
//
// THE ID IS THE PAIR. `agy models` reports ids that already carry the reasoning
// effort — measured 2026-09-17 against agy 1.2.5 on this machine:
//   gemini-3.8-flash-high|medium|low, gemini-3.7-flash-*, gemini-3.6-flash-*,
//   gemini-3.1-pro-high|low, claude-sonnet-4-6, claude-opus-4-6-thinking,
//   gpt-oss-120b-medium
// so "gemini-3.8-flash at effort high" has exactly one launchable spelling:
// `gemini-3.8-flash-high`. `agy --help` (same build) also documents
// `--effort low|medium|high` for the session; it is passed only when the
// resolved id does not already pin the effort, so the two channels can never
// disagree with each other.
//
// WHERE THE LIST COMES FROM. `agy models`, not a table Orbit maintains. The
// CodeWhale incident (#7580) was the same class of defect: a hand-written alias
// table that had drifted from the CLI's real ids, silently resolving one model
// to another. The list is read through `cli-discovery.js`, which runs the probe
// in the scan executor worker — so the read never creates a process on the
// server thread — and caches it. `keyInputs` carries the resolved `agy
// --version` into the cache key, so the mapping is cached PER AGY VERSION: a
// reinstalled or upgraded agy is a different question and re-probes.
//
// WHY REFUSING IS THE RIGHT FAILURE. An operator who picks a model and gets a
// different one has no way to notice from Orbit. Refusing the launch with the
// ids agy actually reports is recoverable in one Settings edit; running the
// wrong model is not recoverable at all, because nothing downstream knows.
// ============================================================================

import { CLI_DISCOVERY_STATE, discoverCli } from './cli-discovery.js';

/** The discovery target that runs `agy models` in the scan executor worker. */
export const AGY_MODEL_CATALOGUE_TARGET = 'agyModels';

/**
 * Orbit effort → the effort token agy publishes in its model ids.
 *
 * `agy --help` (1.2.5) documents `--effort low|medium|high`, so `max` and the
 * alias `xhigh` are the only names without a token of their own. They clamp to
 * `high` — agy's highest — and the clamp is recorded on the row rather than
 * applied quietly.
 */
export const AGY_EFFORT_TOKENS = Object.freeze({
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'high',
  max: 'high',
});

/** Effort names agy itself accepts for `--effort`. */
export const AGY_PASSABLE_EFFORTS = Object.freeze(['low', 'medium', 'high']);

// The effort agy bakes into an id, when the id carries one at all.
const AGY_EFFORT_SUFFIX_RE = /-(low|medium|high)$/;

/**
 * The version string in `agy --version` output, or null.
 *
 * Null is a real answer: a candidate resolved through a PATH lookup reports no
 * stdout, and "unknown version" must not be dressed up as a version.
 */
export function parseAgyVersion(stdout) {
  const match = /(\d+\.\d+(?:\.\d+)?)/.exec(String(stdout || ''));
  return match ? match[1] : null;
}

/**
 * Parse `agy models` stdout into `[{ id, label }]`.
 *
 * One id per line, tab-separated from its display label. A line that does not
 * yield exactly one id-shaped token is dropped rather than guessed at: agy
 * writes its progress banner ("Fetching available models...") on stderr, but a
 * parser that accepted any first word would turn a banner into a model id and
 * then offer it back to the operator in a refusal message.
 */
export function parseAgyModelCatalogue(stdout) {
  const models = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const [rawId, ...labelParts] = line.split(/\t+/);
    const id = String(rawId || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(id)) continue;
    const label = labelParts.join(' ').trim() || id;
    if (models.some((entry) => entry.id === id)) continue;
    models.push(Object.freeze({ id, label }));
  }
  return Object.freeze(models);
}

function catalogueIdsOf(catalogue) {
  return new Set(
    (Array.isArray(catalogue) ? catalogue : [])
      .map((entry) => String(entry?.id || entry || '').trim().toLowerCase())
      .filter(Boolean),
  );
}

function refusal(reason, extra = {}) {
  return Object.freeze({ ok: false, id: null, reason, ...extra });
}

// A refusal names the ids agy does report, bounded so a pathological catalogue
// cannot turn an operator-facing failure message into a wall of text.
function reportedIds(available, limit = 24) {
  const shown = available.slice(0, limit).join(', ');
  return available.length > limit ? `${shown}, +${available.length - limit} more` : shown;
}

/**
 * Map Orbit's configured model + effort onto one of the ids `agy models`
 * reports. Pure: every input is a parameter, so the decision is testable
 * without a CLI, a network or a running Orbit.
 *
 * @param {object} input
 * @param {string} input.model     the tier's (or tag's) configured model
 * @param {string|null} input.effort  the tier's reasoning effort
 * @param {Array<{id:string}|string>} input.catalogue  ids agy reported
 * @returns {Readonly<object>} `{ ok: true, id, passedEffort, ... }` or
 *   `{ ok: false, reason }` — never a guessed id.
 */
export function mapOrbitModelToAgyModel({ model, effort, catalogue } = {}) {
  const requestedModel = String(model || '').trim();
  const normalized = requestedModel.toLowerCase();
  const ids = catalogueIdsOf(catalogue);
  const available = [...ids].sort();

  if (!normalized) {
    return refusal(
      'no model is configured for this tier, so Orbit has no model id to launch agy with',
      { available },
    );
  }
  if (ids.size === 0) {
    return refusal('agy reported no launchable models, so no model id can be verified', { available });
  }

  const requestedEffort = String(effort || '').trim().toLowerCase() || null;
  const usableEffort = requestedEffort && requestedEffort !== 'default' ? requestedEffort : null;
  const effortToken = usableEffort ? (AGY_EFFORT_TOKENS[usableEffort] || null) : null;
  if (usableEffort && !effortToken) {
    return refusal(
      `agy supports reasoning effort low|medium|high, not '${usableEffort}'`,
      { available },
    );
  }
  const effortClamped = Boolean(effortToken && usableEffort !== effortToken);

  const suffix = AGY_EFFORT_SUFFIX_RE.exec(normalized);
  const idEffortInModel = suffix ? suffix[1] : null;
  const base = idEffortInModel ? normalized.slice(0, suffix.index) : normalized;

  const resolved = (id, idEffort, passedEffort, source) => Object.freeze({
    ok: true,
    id,
    model: requestedModel,
    effort: usableEffort,
    effortClamped,
    effortInId: idEffort,
    passedEffort,
    source,
    reason: null,
    available,
  });

  // (1) The tier already names an exact agy id that carries no effort of its
  // own (claude-sonnet-4-6, claude-opus-4-6-thinking). The requested effort is
  // passed on its own flag, which is the only channel such an id leaves open.
  if (!idEffortInModel && ids.has(normalized)) {
    return resolved(normalized, null, effortToken, 'exact-model-id');
  }

  // (2) `agy models` publishes effort as an id suffix, so model family +
  // requested effort is exactly the pair agy names. `base` also strips an
  // effort token Orbit stamped from an earlier resolution, which keeps a
  // re-dispatched row from drifting one effort level up or down.
  if (effortToken) {
    const composed = `${base}-${effortToken}`;
    if (ids.has(composed)) return resolved(composed, effortToken, effortToken, 'model+effort');
  }

  // (3) The family itself is an id with the effort baked in — `agy` has no
  // per-effort variant for it, so the requested effort rides the flag.
  if (base !== normalized && ids.has(base)) {
    return resolved(base, null, effortToken, 'exact-model-id');
  }

  // (4) The tier names an id whose own effort contradicts the tier's effort.
  // Silently preferring either side would relabel the run, so neither wins.
  if (idEffortInModel && ids.has(normalized)) {
    return refusal(
      `'${requestedModel}' fixes effort ${idEffortInModel}, but the tier requests effort '${usableEffort}'; `
      + `set the tier model to '${base}' or its effort to ${idEffortInModel}`,
      { available },
    );
  }

  // (5) Nothing agy reports matches. Never let agy choose: name the ids it did
  // report so the operator can fix the tier in one edit.
  const effortSuffix = effortToken ? ` at effort '${usableEffort}'` : '';
  return refusal(
    `'${requestedModel}'${effortSuffix} is not one of the models agy reports`
    + ` (agy reports: ${reportedIds(available)})`,
    { available },
  );
}

/**
 * The row metadata that records which model agy was actually launched with.
 *
 * Kept here rather than inline at the launch site so the recorded shape is
 * unit-testable: a row that names the tier's model while `--model` carried
 * something else is the exact defect #7609 exists to prevent, and only the
 * recorded id is evidence of what ran.
 */
export function agyModelRowMetadata(resolution) {
  return {
    requestedModel: resolution?.model ?? null,
    requestedEffort: resolution?.effort ?? null,
    resolvedId: resolution?.id ?? null,
    effortInId: resolution?.effortInId ?? null,
    passedEffort: resolution?.passedEffort ?? null,
    effortClamped: resolution?.effortClamped === true,
    source: resolution?.source ?? null,
    agyVersion: resolution?.version ?? null,
  };
}

/**
 * Resolve the agy model id for a live launch, reading `agy models` off the
 * main thread and caching the answer per agy version.
 *
 * @param {object} input
 * @param {string} input.model
 * @param {string|null} input.effort
 * @param {Array} [input.catalogue]  pre-read ids; skips discovery when given
 * @param {Function} [input.discover] discovery implementation, for tests
 */
export async function resolveAgyModelForLaunch({
  model,
  effort,
  catalogue = null,
  discover = discoverCli,
} = {}) {
  if (Array.isArray(catalogue)) {
    return Object.freeze({ ...mapOrbitModelToAgyModel({ model, effort, catalogue }), version: null });
  }

  const cli = await discover('antigravity');
  if (cli?.state !== CLI_DISCOVERY_STATE.AVAILABLE || !cli.path) {
    return refusal(`the agy CLI is not resolved (${cli?.reason || 'unknown'})`, { available: [] });
  }
  const version = parseAgyVersion(cli.stdout);

  // `keyInputs` makes the agy version part of the question, so the cached model
  // list belongs to the build that produced it and an upgrade re-probes.
  const discovered = await discover(AGY_MODEL_CATALOGUE_TARGET, {
    keyInputs: [version || 'agy-version-unknown'],
  });
  if (discovered?.state !== CLI_DISCOVERY_STATE.AVAILABLE) {
    return refusal(
      `agy did not report its model list (${discovered?.reason || 'unknown'})`,
      { available: [], version },
    );
  }

  const parsed = parseAgyModelCatalogue(discovered.stdout);
  return Object.freeze({
    ...mapOrbitModelToAgyModel({ model, effort, catalogue: parsed }),
    version,
  });
}
