// #8512 — read-only MCP doors onto four app views that agents could not see:
//   orbit_settings_get    — Settings screen read model + model tiers (redacted)
//   orbit_needs_you_list  — the Needs You list and its summary
//   orbit_daily_summary   — the Daily Summary numbers (+ an already generated narrative)
//   orbit_usage_quota     — the DevTools quota drawer + recorded API usage
// Every reader is supplied by server.js (`appReadSources`) and wraps the logic
// the matching HTTP route already uses. Nothing here writes, spends, starts a
// build, or calls a provider.
import { getQuotaData, readApiUsageSummary } from '../routes/devtools.js';
import { buildNeedsYouSummary } from '../needs-you-summary-cache.js';
// #8515 — the second batch (Sessions, Coordinator, Run Diary, version status).
import {
  APP_READ_WORKSPACE_TOOL_NAMES,
  BACKSTOP_BUDGET_CHARS,
  FIT_BUDGET_CHARS,
  RESPONSE_BUDGET_CHARS,
  createAppReadWorkspaceTools,
  popUntilFits,
  shrinkToFit,
  sizeOf,
} from './app-read-workspace.js';
// #8518 — the third batch (Sweep runs, timeline, run log tail, queue pause).
import { APP_READ_HISTORY_TOOL_NAMES, createAppReadHistoryTools } from './app-read-history.js';

export const APP_READ_TOOL_NAMES = Object.freeze([
  'orbit_settings_get',
  'orbit_needs_you_list',
  'orbit_daily_summary',
  'orbit_usage_quota',
  ...APP_READ_WORKSPACE_TOOL_NAMES,
  ...APP_READ_HISTORY_TOOL_NAMES,
]);

const OPERATOR_ONLY = new Set(['orbit_settings_get', 'orbit_usage_quota']);

// Key names whose values are credentials. Booleans under such keys are already
// presence flags (e.g. `_hasSivantsJwt`) and are passed through; numbers are
// limits/counts (e.g. `maxTokens`) and are passed through.
const SECRET_KEY_RE = /(secret|token|passw(or)?d|passwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|bearer|jwt|cookie|session[_-]?key|auth[_-]?(header|code)|authorization|client[_-]?id|signing|webhook[_-]?url|dsn)/i;
// Values that look like a credential whatever their key.
const SECRET_VALUE_RES = [
  /^(sk|rk|pk|sk_live|sk_test|pk_live)[-_][A-Za-z0-9_-]{8,}/,
  /^(ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_]{8,}/,
  /^xox[abprs]-/,
  /^AIza[0-9A-Za-z_-]{20,}/,
  /^(tok|key|sess|orbit)_[A-Za-z0-9]{16,}/,
  /^glpat-/,
  /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\bbearer\s+\S{8,}/i,
  /:\/\/[^\s/:@]+:[^\s/@]+@/,
  /[?&](key|token|api_key|apikey|access_token|secret|sig|signature)=/i,
  /^[A-Za-z0-9+/_=-]{40,}$/,
];

function looksSecret(value) {
  return typeof value === 'string' && SECRET_VALUE_RES.some((re) => re.test(value.trim()));
}

function present(value) {
  if (value == null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

// Replaces every credential with { redacted: true, present }. Returns a new
// value; the input is never mutated.
export function redactSecrets(value, keyName = '', depth = 0) {
  if (depth > 40) return { redacted: true, present: present(value) };
  const secretKey = keyName && SECRET_KEY_RE.test(keyName);
  if (secretKey && typeof value !== 'boolean' && typeof value !== 'number' && value != null) {
    return { redacted: true, present: present(value) };
  }
  if (typeof value === 'string') return looksSecret(value) ? { redacted: true, present: true } : value;
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, '', depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = redactSecrets(item, key, depth + 1);
    return out;
  }
  return value;
}

function result(payload, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], ...(isError ? { isError: true } : {}) };
}

function refuse(error, code) {
  return result({ ok: false, error, code }, true);
}

function authorizationOf(context = {}) {
  return context.options?.authorization || null;
}

// A call with no resolved authorization is an in-process caller (the same
// convention the dispatcher uses); otherwise only operator authority counts.
function isOperator(context) {
  const authorization = authorizationOf(context);
  return !authorization || authorization.authority === 'operator';
}

// Same rule as the findings tools: a project-scoped session reads only its own
// project, and a supplied project must match it.
function resolveProjectScope(args = {}, context = {}) {
  const supplied = String(args.project ?? args.projectSlug ?? args.project_slug ?? '').trim() || null;
  if (isOperator(context)) return { project: supplied, scoped: false };
  const bound = String(context.sessionProjectSlug || context.effectiveProjectSlug || '').trim() || null;
  if (!bound) return { error: refuse('This tool needs an operator session or a project-scoped session.', 'project_scope_required') };
  if (supplied && supplied !== bound) {
    return { error: refuse(`Caller-supplied project '${supplied}' does not match the session's project (${bound}).`, 'project_scope_mismatch') };
  }
  return { project: bound, scoped: true };
}

function onlyProject(list, project) {
  return (Array.isArray(list) ? list : []).filter((item) => item && String(item.project || '') === project);
}

// List only: action descriptors are reduced to what they are called, so the
// result carries no endpoint or payload for a dismiss/retry/repair.
function listItem(item) {
  if (!item || typeof item !== 'object') return item;
  const { actions, ...rest } = item;
  return {
    ...rest,
    ...(Array.isArray(actions) ? { actionLabels: actions.map((action) => action?.label || action?.type).filter(Boolean) } : {}),
  };
}

export function shapeNeedsYouBody(body = {}, { project = null } = {}) {
  const pick = (list) => (project ? onlyProject(list, project) : (Array.isArray(list) ? list : [])).map(listItem);
  const items = pick(body.items);
  const shaped = {
    ...body,
    count: project ? items.length : body.count,
    items,
    referenceItems: pick(body.referenceItems),
    dismissedItems: pick(body.dismissedItems),
  };
  if (project) {
    shaped.project = project;
    // Metrics and coverage describe the whole fleet; drop what would leak it.
    delete shaped.metrics;
  }
  return shaped;
}

// #8536 — reply-size helpers. Every view is measured the way the transport
// measures it (sizeOf: the pretty-printed text item) and kept under
// RESPONSE_BUDGET_CHARS, so the transport's own "degraded" marker is never what
// the agent sees. Anything left out is named, with the argument that reads it.
function isRedactedMarker(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && value.redacted === true);
}

function describeCut(cut, root, howToGet) {
  const path = [root, cut.path].filter(Boolean).join('.');
  if (cut.kind === 'items') return { path, what: `${cut.droppedItems} item(s) after the first ${cut.keptItems} were left out`, howToGet };
  if (cut.kind === 'text') return { path, what: `text clipped to ${cut.keptChars} of ${cut.originalChars} characters`, howToGet };
  return { path, what: `member left out (${cut.chars} characters)`, howToGet };
}

// Many members of one object can be replaced by size markers; they are
// reported as one entry per parent (names listed, capped) so leftOut stays small.
const LEFTOUT_NAMES_MAX = 40;
function summarizeCuts(cuts, root, howToGet) {
  const out = [];
  const groups = new Map();
  for (const cut of cuts) {
    if (cut.kind !== 'section') {
      out.push(describeCut(cut, root, howToGet(cut, [root, cut.path].filter(Boolean).join('.'))));
      continue;
    }
    const parts = cut.path.split('.');
    const member = parts.pop();
    const parent = [root, ...parts].filter(Boolean).join('.');
    if (!groups.has(parent)) groups.set(parent, []);
    groups.get(parent).push(member);
  }
  for (const [parent, members] of groups) {
    out.push({
      path: parent || '(top)',
      what: `${members.length} member(s) shown only as {leftOut: true, chars}`,
      members: members.slice(0, LEFTOUT_NAMES_MAX),
      ...(members.length > LEFTOUT_NAMES_MAX ? { moreMembers: members.length - LEFTOUT_NAMES_MAX } : {}),
      howToGet: howToGet({ kind: 'section' }, parent ? `${parent}.<member>` : '<member>'),
    });
  }
  return out;
}

// Keeps scalars (long strings clipped), small objects and, when asked, the
// first few items of arrays (compacted); names everything else.
function compactObject(value, { objectMax = 320, arrayItems = 0, stringMax = 240 } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { value, omitted: [] };
  const out = {};
  const omitted = [];
  for (const [key, item] of Object.entries(value)) {
    if (item == null || typeof item !== 'object' || isRedactedMarker(item)) {
      out[key] = typeof item === 'string' && item.length > stringMax ? `${item.slice(0, stringMax - 1)}…` : item;
    } else if (Array.isArray(item)) {
      if (item.length === 0) {
        out[key] = [];
      } else if (arrayItems > 0) {
        const kept = item.slice(0, arrayItems).map((entry) => compactObject(entry, { objectMax: 0, stringMax: 80 }).value);
        out[key] = kept;
        if (item.length > kept.length || sizeOf(item) > sizeOf(kept)) omitted.push(`${key} (${item.length} items; first ${kept.length} shown, compacted)`);
      } else {
        omitted.push(`${key} (${item.length} items)`);
      }
    } else if (sizeOf(item) <= objectMax) {
      out[key] = item;
    } else {
      omitted.push(`${key} (${sizeOf(item)} characters)`);
    }
  }
  return { value: out, omitted };
}

function settingsSection(root, section, common) {
  const parts = section.split('.').map((part) => part.trim()).filter(Boolean);
  let node = parts[0] === 'modelTiers' ? root.modelTiers : root.settings;
  const rest = parts[0] === 'modelTiers' ? parts.slice(1) : parts;
  for (const part of rest) {
    if (node && typeof node === 'object' && Object.prototype.hasOwnProperty.call(node, part)) node = node[part];
    else return refuse(`No settings section '${section}'. Call orbit_settings_get with no section for the list of sections.`, 'section_not_found');
  }
  const payload = { ok: true, view: 'section', section, value: node, ...common };
  const cuts = shrinkToFit(payload, payload, 'value');
  if (cuts.length) {
    payload.leftOut = summarizeCuts(cuts, section, (cut, path) => {
      if (cut.kind === 'items') return `orbit_settings_get with section: "${path}.<index>" reads one item (indexes ${cut.keptItems} and up were left out)`;
      if (cut.kind === 'section') return `orbit_settings_get with section: "${path}"`;
      return 'This single value is longer than the reply budget; only its start can be shown.';
    });
  }
  return result(payload);
}

const SETTINGS_SMALL_STRING = 120;
const SETTINGS_VALUES_BUDGET = 2_500;

function describeSettingsSection(name, value) {
  return {
    name,
    type: Array.isArray(value) ? 'array' : typeof value,
    ...(Array.isArray(value) ? { items: value.length } : (value && typeof value === 'object' ? { keys: Object.keys(value).length } : {})),
    chars: sizeOf(value),
  };
}

function settingsOverview(settings, modelTiers, fullChars, common) {
  const values = {};
  const moreValues = [];
  const sections = [];
  let valuesChars = 0;
  for (const [key, value] of Object.entries(settings || {})) {
    const small = value == null || isRedactedMarker(value)
      || (typeof value !== 'object' && (typeof value !== 'string' || value.length <= SETTINGS_SMALL_STRING));
    if (small) {
      const chars = sizeOf(value) + key.length + 8;
      if (valuesChars + chars <= SETTINGS_VALUES_BUDGET) {
        values[key] = value;
        valuesChars += chars;
      } else {
        moreValues.push(key);
      }
    } else {
      sections.push(describeSettingsSection(key, value));
    }
  }
  const tiersFit = modelTiers == null || sizeOf(modelTiers) <= 1_500;
  if (!tiersFit) sections.push(describeSettingsSection('modelTiers', modelTiers));
  const payload = {
    ok: true,
    view: 'overview',
    why: `The full settings reply is ${fullChars} characters, over this tool's ${RESPONSE_BUDGET_CHARS}-character reply budget, so this is an overview.`,
    howToGetTheRest: 'Call orbit_settings_get with section: "<name>" to read one section (or one value) in full, still redacted. A dotted path reads deeper, e.g. "projects.orbit"; "modelTiers" reads the model tiers.',
    values,
    ...(moreValues.length ? { moreValues: { note: 'Small values not shown above; read each with section: "<name>".', names: moreValues } } : {}),
    sections,
    modelTiers: tiersFit ? modelTiers : { leftOut: true, howToGet: 'section: "modelTiers"' },
    ...common,
  };
  const cuts = [...shrinkToFit(payload, payload, 'sections'), ...(payload.moreValues ? shrinkToFit(payload, payload.moreValues, 'names') : [])];
  if (cuts.length) payload.leftOut = summarizeCuts(cuts, 'overview', () => 'The list itself was cut; read a known section or value by name with section: "<name>".');
  return payload;
}

// #8536 — daily-summary rows match on the slug (fleet rows are named by
// display name, e.g. "Orbit"); a row without a slug matches its name,
// case-insensitively.
function projectRowMatches(row, project) {
  if (!row || !project) return false;
  const wanted = String(project).trim().toLowerCase();
  return String(row.slug || '').trim().toLowerCase() === wanted
    || String(row.name || '').trim().toLowerCase() === wanted;
}

const DAILY_ROWS_DEFAULT = 20;
const DAILY_ROWS_MAX = 100;
const DAILY_MILESTONES_DEFAULT = 10;
const DAILY_MILESTONES_MAX = 50;

function pageLimit(value, fallback, max) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : fallback;
}

function pageOffset(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

// Compact rows by default (no colour or chart arrays), paged with
// limit/offset; milestone candidates paged separately. Every cut is stated in
// leftOut with the argument that reads it.
function fitDailySummary(payload, args = {}) {
  const summary = payload.summary;
  const includeCharts = args.include_charts === true;
  const leftOut = [];
  const rows = Array.isArray(summary.projects) ? summary.projects : [];
  const limit = pageLimit(args.limit, DAILY_ROWS_DEFAULT, DAILY_ROWS_MAX);
  const offset = pageOffset(args.offset);
  summary.projects = rows.slice(offset, offset + limit).map((row) => {
    const { color: _color, sparkline, hourly, cost: _cost, ...rest } = row || {};
    return includeCharts ? { ...rest, ...(sparkline ? { sparkline } : {}), ...(hourly ? { hourly } : {}) } : rest;
  });
  const allMilestones = Array.isArray(summary.milestoneCandidates) ? summary.milestoneCandidates : null;
  const mOffset = pageOffset(args.milestone_offset);
  if (allMilestones) {
    const mLimit = pageLimit(args.milestone_limit, DAILY_MILESTONES_DEFAULT, DAILY_MILESTONES_MAX);
    summary.milestoneCandidates = allMilestones.slice(mOffset, mOffset + mLimit);
  }
  // Over budget: milestone candidates give way first (down to 3), then rows
  // (down to 1), so each page always moves forward.
  while (sizeOf(payload) > FIT_BUDGET_CHARS) {
    if (allMilestones && summary.milestoneCandidates.length > 3) summary.milestoneCandidates.pop();
    else if (summary.projects.length > 1) summary.projects.pop();
    else break;
  }
  summary.projectRows = { total: rows.length, offset, returned: summary.projects.length };
  if (offset + summary.projects.length < rows.length) {
    const next = offset + summary.projects.length;
    leftOut.push({ path: 'summary.projects', what: `rows ${next + 1}-${rows.length} of ${rows.length}`, howToGet: `orbit_daily_summary with offset: ${next} (limit up to ${DAILY_ROWS_MAX})` });
  }
  if (!includeCharts && rows.some((row) => row && (row.sparkline || row.hourly || row.color))) {
    leftOut.push({ path: 'summary.projects[].sparkline/hourly/color', what: 'per-project chart arrays and colours', howToGet: 'orbit_daily_summary with include_charts: true (colours are never sent)' });
  }
  if (allMilestones) {
    summary.milestoneRows = { total: allMilestones.length, offset: mOffset, returned: summary.milestoneCandidates.length };
    if (mOffset + summary.milestoneCandidates.length < allMilestones.length) {
      const next = mOffset + summary.milestoneCandidates.length;
      leftOut.push({ path: 'summary.milestoneCandidates', what: `candidates ${next + 1}-${allMilestones.length} of ${allMilestones.length}`, howToGet: `orbit_daily_summary with milestone_offset: ${next} (milestone_limit up to ${DAILY_MILESTONES_MAX})` });
    }
  }
  if (leftOut.length) payload.leftOut = leftOut;
  const cuts = shrinkToFit(payload, payload, 'summary', BACKSTOP_BUDGET_CHARS);
  if (cuts.length) {
    payload.leftOut = [...(payload.leftOut || []), ...summarizeCuts(cuts, 'summary', () => 'Use a smaller limit / milestone_limit and page with offset / milestone_offset.')];
  }
  return payload;
}

// Needs You: secondary lists go first, then items from the end; the reply
// says which items were left out and the offset that reads them.
function fitNeedsYou(payload, offset = 0) {
  const leftOut = [];
  const allItems = Array.isArray(payload.items) ? payload.items : [];
  if (offset) payload.items = allItems.slice(offset);
  for (const key of ['dismissedItems', 'referenceItems']) {
    if (sizeOf(payload) <= FIT_BUDGET_CHARS) break;
    if (Array.isArray(payload[key]) && payload[key].length) {
      leftOut.push({ path: key, what: `${payload[key].length} ${key} not listed`, howToGet: 'Narrow with project, or read the Needs You view in the app; summary_only: true returns the counts.' });
      payload[key] = [];
    }
  }
  const items = payload.items || [];
  const before = items.length;
  // Keep at least one item so paging always moves forward.
  popUntilFits(payload, items, FIT_BUDGET_CHARS, 1);
  if (items.length < before) {
    const next = offset + items.length;
    leftOut.push({ path: 'items', what: `items ${next + 1}-${offset + before} of ${allItems.length}`, howToGet: `orbit_needs_you_list with offset: ${next}` });
  }
  for (const cut of shrinkToFit(payload, payload, 'items', BACKSTOP_BUDGET_CHARS)) {
    leftOut.push(describeCut(cut, 'items', 'This item is larger than one reply; open it in the Needs You view in the app.'));
  }
  if (offset || leftOut.length) payload.itemRows = { total: allItems.length, offset, returned: items.length };
  if (leftOut.length) payload.leftOut = leftOut;
  return payload;
}

export function createAppReadToolCategory({
  sources = {},
  readQuota = getQuotaData,
  readApiUsage = readApiUsageSummary,
} = {}) {
  async function settingsGet(args = {}) {
    if (typeof sources.readSettings !== 'function') return refuse('Settings are not available in this Orbit process.', 'unavailable');
    const read = await sources.readSettings();
    if (!read) return refuse('Settings are not available in this Orbit process.', 'unavailable');
    // Redact the whole tree first; every view below is cut from the redacted copy.
    const settings = redactSecrets(read.settings || {});
    const modelTiers = redactSecrets(read.modelTiers || null);
    const common = {
      notIncluded: {
        harnessSignInStatus: 'Left out: reading it probes the agent CLIs (spawns processes). See Settings > Agent harnesses in the app.',
        geminiCliBinaryStatus: 'Left out: it resolves the Gemini CLI binary on disk.',
      },
      redaction: 'Secret-looking keys and values are shown as {redacted: true, present: true|false}.',
    };
    const section = String(args.section ?? '').trim();
    if (section) return settingsSection({ settings, modelTiers }, section, common);
    // #8536: small settings come back whole; a real-size config gets the overview.
    const full = { ok: true, view: 'full', settings, modelTiers, ...common };
    if (sizeOf(full) <= RESPONSE_BUDGET_CHARS) return result(full);
    return result(settingsOverview(settings, modelTiers, sizeOf(full), common));
  }

  async function needsYouList(args, context) {
    const scope = resolveProjectScope(args, context);
    if (scope.error) return scope.error;
    if (typeof sources.readNeedsYou !== 'function') return refuse('Needs You is not available in this Orbit process.', 'unavailable');
    const summaryOnly = args.summary_only === true;
    const read = await sources.readNeedsYou({ summaryOnly: summaryOnly && !scope.project });
    const body = read?.body || { ok: false, count: null };
    const shaped = shapeNeedsYouBody(body, { project: scope.project });
    const summary = scope.project
      ? { ...buildNeedsYouSummary(shaped), project: scope.project }
      : buildNeedsYouSummary(body);
    const notes = ['Listing only: no dismiss, retry or repair is offered or performed.'];
    if (summaryOnly) return result({ ok: body.ok !== false, summary, notes }, body.ok === false);
    return result(fitNeedsYou({ ok: body.ok !== false, summary, ...shaped, notes }, pageOffset(args.offset)), body.ok === false);
  }

  async function dailySummary(args, context) {
    const scope = resolveProjectScope(args, context);
    if (scope.error) return scope.error;
    const wantLocal = String(args.scope || '').trim().toLowerCase() === 'local';
    const window = args.window || 'day';
    if (args.date) {
      return refuse('Past calendar dates are not stored. Use window "day", "24h" or "7d".', 'date_not_supported');
    }
    if (wantLocal) {
      if (typeof sources.readLocalDailySummary !== 'function') return refuse('The local daily summary is not available in this Orbit process.', 'unavailable');
      const local = await sources.readLocalDailySummary(window);
      if (!local) return refuse('The queue database is not available.', 'queue_unavailable');
      const summary = scope.project ? { ...local, projects: (local.projects || []).filter((p) => projectRowMatches(p, scope.project)), totals: undefined, project: scope.project } : { ...local };
      return result(fitDailySummary({ ok: true, summary, narrative: { status: 'not_generated', value: null, note: 'Narratives are only written for the fleet summary.' }, spend: 'Not included: spend comes from the ledger (orbit_ledger_summary).' }, args));
    }
    if (typeof sources.readDailySummary !== 'function') return refuse('The daily summary is not available in this Orbit process.', 'unavailable');
    const read = await sources.readDailySummary({ window, scope: 'fleet' });
    if (!read?.ok) return result({ ok: false, ...read }, true);
    let summary = { ...read.summary };
    let narrative = read.narrative;
    if (scope.project) {
      // A project view: its own row and milestone candidates; fleet totals,
      // machines, highs, quota and the fleet narrative are left out.
      // #8536: fleet rows are named by display name ("Orbit") while the
      // argument is a slug ("orbit"), so rows match on slug (or name,
      // case-insensitively), and milestones on that name or their slug-prefixed id.
      const rows = (summary.projects || []).filter((p) => projectRowMatches(p, scope.project));
      const names = new Set(rows.map((p) => String(p?.name || '')));
      summary = {
        generatedAt: summary.generatedAt,
        window: summary.window,
        scope: 'fleet',
        project: scope.project,
        projects: rows,
        milestoneCandidates: (summary.milestoneCandidates || []).filter((m) => !m?.project
          || names.has(String(m.project))
          || projectRowMatches({ name: m.project }, scope.project)
          || String(m?.id || '').startsWith(`${scope.project}:`)),
        cached: summary.cached,
      };
      narrative = { status: 'omitted', value: null, note: 'The narrative covers every project, so it is left out of a project view.' };
    }
    // The full quota snapshot rides along in the route payload; it has its own tool.
    if (summary.quota !== undefined) summary.quota = 'Left out: call orbit_usage_quota for plan usage and quota.';
    return result(fitDailySummary({
      ok: true,
      summary: redactSecrets(summary),
      narrative,
      spend: 'Not included: spend comes from the ledger (orbit_ledger_summary).',
    }, args));
  }

  async function usageQuota(args) {
    const detail = ['quota', 'api_usage'].includes(String(args.detail || '').trim()) ? String(args.detail).trim() : 'summary';
    const quota = redactSecrets(readQuota());
    let apiUsage;
    const devMode = typeof sources.readDevMode === 'function' ? sources.readDevMode() === true : false;
    if (!devMode) {
      apiUsage = { available: false, reason: 'DevTools mode is off, so the app does not show API usage either.' };
    } else {
      try {
        const pricing = typeof sources.readApiPricing === 'function' ? sources.readApiPricing() : {};
        apiUsage = await readApiUsage({
          range: args.range,
          days: args.days,
          provider: args.provider,
          source: args.source,
          pricing,
        });
      } catch (error) {
        apiUsage = { available: false, reason: String(error?.message || 'API usage could not be read.') };
      }
    }
    apiUsage = redactSecrets(apiUsage);
    const notes = ['Quota values are what Orbit already holds in memory; this read does not re-probe any provider, so check each lastUpdated field.',
      'API usage is summarized from Orbit\'s own recorded usage rows; no provider is called.'];
    if (detail === 'quota') {
      const provider = String(args.quota_provider || '').trim();
      if (provider && !(quota && Object.prototype.hasOwnProperty.call(quota, provider))) {
        return refuse(`No quota entry '${provider}'. Known: ${Object.keys(quota || {}).join(', ')}.`, 'quota_provider_not_found');
      }
      const payload = { ok: true, view: 'quota', ...(provider ? { quotaProvider: provider } : {}), quota: provider ? { [provider]: quota[provider] } : quota, notes };
      const cuts = shrinkToFit(payload, payload, 'quota');
      if (cuts.length) payload.leftOut = summarizeCuts(cuts, 'quota', () => 'orbit_usage_quota with detail: "quota" and quota_provider: "<first part of the path>"');
      return result(payload);
    }
    if (detail === 'api_usage') {
      // byType is the same list as by_call_type (kept for the dashboard); sent once.
      const { byType: _duplicate, ...usage } = apiUsage && typeof apiUsage === 'object' ? apiUsage : {};
      const payload = { ok: true, view: 'api_usage', apiUsage: Array.isArray(apiUsage?.byType) ? { ...usage, byType: 'Same rows as by_call_type.' } : apiUsage, notes };
      const cuts = shrinkToFit(payload, payload, 'apiUsage');
      if (cuts.length) payload.leftOut = summarizeCuts(cuts, 'apiUsage', () => 'a narrower window (days: 1 or range: "1h") or the provider / source filters');
      return result(payload);
    }
    // #8536 default: a compact per-provider summary. Heavy members are named, not sent.
    const leftOut = [];
    const compactQuota = {};
    for (const [name, entry] of Object.entries(quota || {})) {
      const { value, omitted } = compactObject(entry, { objectMax: 320 });
      compactQuota[name] = value;
      if (omitted.length) leftOut.push({ path: `quota.${name}`, what: omitted, howToGet: `orbit_usage_quota with detail: "quota", quota_provider: "${name}"` });
    }
    const { value: compactUsage, omitted: usageOmitted } = compactObject(apiUsage, { objectMax: 1_200, arrayItems: 5 });
    if (usageOmitted.length) leftOut.push({ path: 'apiUsage', what: usageOmitted, howToGet: 'orbit_usage_quota with detail: "api_usage" (same days / range / provider / source arguments)' });
    const payload = { ok: true, view: 'summary', quota: compactQuota, apiUsage: compactUsage, notes };
    if (leftOut.length) payload.leftOut = leftOut;
    const cuts = [...shrinkToFit(payload, payload, 'apiUsage', BACKSTOP_BUDGET_CHARS), ...shrinkToFit(payload, payload, 'quota', BACKSTOP_BUDGET_CHARS)];
    if (cuts.length) {
      payload.leftOut = [...(payload.leftOut || []), ...summarizeCuts(cuts, '', () => 'orbit_usage_quota with detail: "quota" (plus quota_provider) or detail: "api_usage"')];
    }
    return result(payload);
  }

  const workspace = createAppReadWorkspaceTools({ sources, redact: redactSecrets, result, refuse, resolveProjectScope });
  const history = createAppReadHistoryTools({ sources, redact: redactSecrets, result, refuse, resolveProjectScope });

  return {
    category: 'app-read',
    toolNames: APP_READ_TOOL_NAMES,
    async execute(name, args = {}, context = {}) {
      if (!APP_READ_TOOL_NAMES.includes(name)) return undefined;
      if (OPERATOR_ONLY.has(name) && !isOperator(context)) {
        return refuse(`${name} reads Orbit-wide state and is available to operator sessions only.`, 'operator_required');
      }
      try {
        const historyHandler = history.handlers[name];
        if (historyHandler) return await historyHandler(args || {}, context);
        const workspaceHandler = workspace.handlers[name];
        if (workspaceHandler) return await workspaceHandler(args || {}, context);
        if (name === 'orbit_settings_get') return await settingsGet(args || {});
        if (name === 'orbit_needs_you_list') return await needsYouList(args || {}, context);
        if (name === 'orbit_daily_summary') return await dailySummary(args || {}, context);
        return await usageQuota(args || {});
      } catch (error) {
        return result({ ok: false, error: String(error?.message || 'The read failed.') }, true);
      }
    },
  };
}
