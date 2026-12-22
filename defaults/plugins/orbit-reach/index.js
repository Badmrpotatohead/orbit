'use strict';

// Reach for Orbit — email sequences for the users of the apps you build.
//
// Agents get reach_* tools (listed only once a Reach API key is saved) to
// draft, inspect, measure, and run Reach email sequences, plus
// reach_wire_signup, which hands an agent everything it needs to connect a
// project's signup flow to Reach. Every action that can start email to real
// people goes through Reach's own prepare/commit token AND Orbit's approval
// popup; nothing sends on an agent's say-so alone.

const { createHash } = require('node:crypto');
const { callReachTool, DEFAULT_BASE_URL, ReachError } = require('./reach-client.js');
const { buildSignupSnippets } = require('./signup-snippets.js');

const INGEST_PATH = '/api/contacts/ingest';
const KEY_PRESENCE_TTL_MS = 5_000;

let api = null;
let keyPresence = { value: false, at: 0 };

function secret(key) {
  if (!api) return null;
  const value = api.getSecret(key);
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function connection() {
  return { apiKey: secret('API_KEY'), baseUrl: secret('BASE_URL') || DEFAULT_BASE_URL };
}

// tools/list calls this on every listing, so memoize the vault read briefly.
function isConnected() {
  const now = Date.now();
  if (now - keyPresence.at > KEY_PRESENCE_TTL_MS) {
    keyPresence = { value: !!secret('API_KEY'), at: now };
  }
  return keyPresence.value;
}

async function reach(name, args) {
  return callReachTool(connection(), name, args);
}

/** "dk_…9fQ2" — enough to recognize a saved credential, never enough to use it. */
function hint(value) {
  if (!value) return null;
  const underscore = value.indexOf('_');
  const prefix = underscore > 0 && underscore <= 4 ? value.slice(0, underscore + 1) : '';
  return `${prefix}…${value.slice(-4)}`;
}

// Reach answers PLAN_GATE_SEQUENCES when the workspace's plan has no
// sequences: its 14-day trial ended without a subscription. Building,
// starting, resuming and enrolling stop there; reading and pausing still work.
const REACH_BILLING_URL = 'https://www.studioanchor.app/reach/billing';
const NO_RETRY_CODES = new Set(['PLAN_GATE_SEQUENCES', 'ORBIT_TOOL_NOT_ALLOWED']);

function failure(err) {
  const message = err instanceof ReachError || (err && err.message) ? err.message : String(err);
  const code = err && err.code ? err.code : null;
  if (code === 'PLAN_GATE_SEQUENCES') {
    return { error: `${message} Upgrade at ${REACH_BILLING_URL}.`, code, upgradeUrl: REACH_BILLING_URL };
  }
  return code ? { error: message, code } : { error: message };
}

function required(args, ...names) {
  for (const name of names) {
    if (args[name] === undefined || args[name] === null || args[name] === '') {
      throw new ReachError(`"${name}" is required.`);
    }
  }
}

const UNIT_DAYS = { min: 1 / 1440, hour: 1 / 24, day: 1, week: 7 };
const UNIT_WORD = { min: 'minute', hour: 'hour', day: 'day', week: 'week' };
const waitDays = (value, unit) => (Number(value) || 0) * (UNIT_DAYS[unit] || 1);
function waitText(value, unit) {
  const v = Number(value) || 0;
  return `${v} ${UNIT_WORD[unit] || unit || 'day'}${v === 1 ? '' : 's'}`;
}
const plural = (count, word) => `${Number(count).toLocaleString('en-US')} ${word}${count === 1 ? '' : 's'}`;

/**
 * The structured card Orbit's approval popup shows (details.presentation).
 * Built here from Reach's own data, never from what a caller says, so the
 * person approves exactly what Reach is about to do.
 */
async function approvalPresentation(kind, prepared, { requestedBy, contact } = {}) {
  const seqRef = prepared.sequence || {};
  const lines = [];
  let warning = null;
  let detail = null;
  const [detailRes, sendersRes, tagsRes, listRes] = await Promise.allSettled([
    reach('get_sequence', { sequenceId: seqRef.id }),
    reach('list_senders', {}),
    kind === 'activate' ? reach('list_tags', {}) : Promise.resolve(null),
    kind === 'activate' ? reach('list_sequences', {}) : Promise.resolve(null),
  ]);
  if (detailRes.status === 'fulfilled') detail = detailRes.value && (detailRes.value.sequence || detailRes.value);
  const seq = { ...seqRef, ...(detail || {}) };
  const steps = Array.isArray(seq.steps) ? seq.steps : [];
  const emails = steps.filter((s) => s.kind === 'email');
  const days = steps.reduce((a, s) => a + (s.kind === 'wait' || (s.kind === 'branch' && s.waitValue) ? waitDays(s.waitValue, s.waitUnit) : 0), 0);
  const span = days >= 1 ? `over about ${plural(Math.ceil(days), 'day')}` : days > 0 ? 'within a day' : 'all at once';
  const branch = steps.find((s) => s.kind === 'branch');
  const firstEmail = emails[0];
  const firstWaits = firstEmail ? steps.slice(0, steps.indexOf(firstEmail)).filter((s) => s.kind === 'wait') : [];
  const senders = sendersRes.status === 'fulfilled' ? (sendersRes.value && (sendersRes.value.senders || sendersRes.value)) : null;
  const sender = Array.isArray(senders) ? (senders.find((s) => s.isDefault) || senders[0]) : null;
  const sentAs = firstEmail && firstEmail.fromEmail
    ? (firstEmail.fromName ? `${firstEmail.fromName} <${firstEmail.fromEmail}>` : firstEmail.fromEmail)
    : sender ? (sender.name ? `${sender.name} <${sender.address}>` : sender.address) : 'the workspace default sender';
  const emailLine = emails.length
    ? `${plural(emails.length, 'email')} ${span}.${branch ? ` People take one of two paths at step ${steps.indexOf(branch) + 1}, so not everyone gets every email.` : ''}`
    : `${plural(seq.emailStepCount || 0, 'email')}.`;

  if (kind === 'activate') {
    lines.push(['Emails', emailLine]);
    if (seq.triggerType === 'tag_added') {
      const tags = tagsRes.status === 'fulfilled' && tagsRes.value ? (tagsRes.value.tags || tagsRes.value) : null;
      const tag = Array.isArray(tags) ? tags.find((t) => t.name === seq.triggerTagName) : null;
      lines.push(['Recipients', `Everyone newly tagged ${seq.triggerTagName} from now on. ${tag && Number.isFinite(tag.contactCount) ? `Existing ${plural(tag.contactCount, 'tagged person').replace('persons', 'people')} are not included.` : 'People who already have the tag are not included.'}`]);
      const list = listRes.status === 'fulfilled' && listRes.value ? (listRes.value.sequences || listRes.value) : null;
      const overlap = Array.isArray(list) ? list.filter((s) => s.id !== seq.id && s.status === 'active' && s.triggerTagName === seq.triggerTagName) : [];
      if (overlap.length) warning = `Also active on this tag: ${overlap.map((s) => s.name).join(', ')}`;
    } else {
      lines.push(['Recipients', 'Only people enrolled by hand. Each enrollment asks for approval too.']);
    }
  } else if (kind === 'resume') {
    const held = Number(seq.activeEnrollmentCount ?? (seq.enrollmentCounts && seq.enrollmentCounts.active));
    lines.push(['Held people', Number.isFinite(held) ? `${plural(held, 'person').replace('persons', 'people')} continue from where they paused` : 'Everyone enrolled continues from where they paused']);
    lines.push(['Due right away', 'Emails that came due during the pause go out within a few minutes']);
    if (seq.triggerType === 'tag_added') lines.push(['Then', `Everyone newly tagged ${seq.triggerTagName} enters as before`]);
  } else if (kind === 'enroll') {
    const c = contact || prepared.contact || {};
    const name = [c.firstName, c.lastName].filter(Boolean).join(' ');
    lines.push(['Person', name ? `${name} · ${c.email || ''}` : (c.email || c.id || 'contact')]);
    if (firstEmail) lines.push(['Starts at', `Step 1 · ${firstEmail.subject || 'first email'} — ${firstWaits.length ? `after ${firstWaits.map((w) => waitText(w.waitValue, w.waitUnit)).join(' + ')}` : 'sends within a few minutes'}`]);
  }
  if (kind !== 'resume') lines.push(['Sent as', sentAs]);

  const verb = { activate: 'Activate', resume: 'Resume', enroll: 'Enroll' }[kind];
  const c = contact || prepared.contact || {};
  const title = kind === 'enroll'
    ? `Enroll ${c.email || 'a contact'} in "${seq.name || seqRef.id}"`
    : `${verb} sequence "${seq.name || seqRef.id}"`;
  const commitTool = { activate: 'commit_activate_sequence', resume: 'commit_resume_sequence', enroll: 'commit_enroll_contact' }[kind];
  const workspaceId = secret('WORKSPACE_ID');
  return {
    title,
    sendsEmail: true,
    summaryLines: lines,
    warning,
    requestLine: `Reach ${commitTool} · ${seqRef.id}${kind === 'enroll' && c.id ? ` · ${c.id}` : ''}`,
    requestSubline: `${workspaceId ? `workspace ${workspaceId} · ` : ''}${connection().baseUrl.replace(/^https?:\/\//, '')}`,
    approveLabel: `Approve & ${verb.toLowerCase()}`,
    requestedBy: requestedBy || 'an agent',
    sourceLabel: 'Reach plugin',
    sourceIcon: 'reach-icon.png',
  };
}

/**
 * Run a Reach prepare/commit pair behind Orbit's approval popup.
 * Layer 1: the agent must pass confirmed:true after showing the user what
 * will happen. Layer 2: Reach's prepare step validates and issues a token.
 * Layer 3: the person approves in Orbit's popup. Only then is commit called.
 */
async function gatedCommit({ args, toolName, prepare, commit, operation, describe, kind, requestedBy }) {
  if (args.confirmed !== true) {
    return {
      error:
        `${toolName} can start automated email to real people. Show the user what will happen ` +
        '(use reach_get_sequence), get their explicit go-ahead, then call again with confirmed:true. ' +
        'Orbit will also ask them to approve in a popup.',
      needsConfirmation: true,
    };
  }
  const prepared = await reach(prepare.name, prepare.args);
  const description = describe(prepared);
  let presentation = null;
  try {
    presentation = await approvalPresentation(kind, prepared, { requestedBy, contact: prepared.contact });
  } catch {
    presentation = null; // the classic card still shows the description
  }
  const approval = await api.requestApproval({
    operation,
    description,
    details: {
      integration: 'Reach',
      // What is being approved. The attempt id is the single-use Reach token's
      // digest, so a "no" today never silently blocks a deliberate retry
      // tomorrow; Reach's own token already stops replays.
      target: [prepare.args.sequenceId, prepare.args.contactId].filter(Boolean).join(' · '),
      attempt: createHash('sha256').update(String(prepared.confirmationToken || '')).digest('hex').slice(0, 12),
      warning: prepared.warning || null,
      ...(presentation ? { presentation } : {}),
    },
  });
  // #8474 — the popup is still up and nobody has decided. That is not a
  // rejection and nothing was sent. Each attempt carries a fresh Reach token
  // (so a "no" never blocks a deliberate retry), which means an approval given
  // after this call returns cannot be matched to a later call.
  if (approval && approval.pending) {
    return {
      status: 'pending_approval',
      requestId: approval.requestId,
      operation: approval.operation,
      requestedAt: approval.requestedAt,
      message: 'Waiting for approval in the Orbit popup. Nothing has been sent. Once the person has decided there, run the action again.',
    };
  }
  if (!approval || !approval.approved) {
    const reasons = {
      rejected: 'The user rejected this in Orbit.',
      no_approval_ui_available: 'This needs approval, but no Orbit window is open. Open Orbit and try again.',
    };
    return { error: reasons[approval && approval.reason] || `Not approved (${approval && approval.reason}).`, rejected: true };
  }
  return reach(commit, { confirmationToken: prepared.confirmationToken, confirm: true });
}

const STEP_FORMAT =
  'Steps run in order. Each is {kind:"email", subject, bodyHtml, bodyText?, fromName?} | ' +
  '{kind:"wait", waitValue, waitUnit:"min"|"hour"|"day"|"week"} | ' +
  '{kind:"branch", branchCondition:"opened"|"clicked"|"tag_added", branchTagName?, waitValue?, waitUnit?, yesStep, noStep} ' +
  'where yesStep/noStep are zero-based indexes into the same list. A clicked branch after an email is the usual ' +
  '"did they watch the video" check. Use {{first_name}} in bodies. Email cannot play video: link a thumbnail image to the hosted video.';

const sequenceIdSchema = {
  type: 'object',
  properties: { sequenceId: { type: 'string', description: 'Reach sequence ID from reach_list_sequences.' } },
  required: ['sequenceId'],
};

function tool(name, description, inputSchema, handler) {
  return {
    name,
    description,
    inputSchema,
    isListed: isConnected,
    async handler(args) {
      try {
        return await handler(args && typeof args === 'object' ? args : {});
      } catch (err) {
        return failure(err);
      }
    },
  };
}

/**
 * Tools only the plugin's own panel and editor window call (through Orbit's
 * localhost call-tool route). Orbit never lists them to agents over MCP.
 */
function panelTool(name, description, inputSchema, handler) {
  return { ...tool(name, description, inputSchema, handler), panelOnly: true };
}

function pick(args, keys) {
  const out = {};
  for (const k of keys) if (args[k] !== undefined && args[k] !== null && args[k] !== '') out[k] = args[k];
  return out;
}

const COMMIT_FLOWS = {
  activate: {
    operation: 'reach_activate_sequence',
    prepare: (a) => ({ name: 'prepare_activate_sequence', args: { sequenceId: a.sequenceId } }),
    commit: 'commit_activate_sequence',
    describe: (p) => {
      const s = p.sequence || {};
      const trigger = s.triggerType === 'tag_added' ? `contacts newly tagged "${s.triggerTagName}"` : 'manually enrolled contacts';
      return `Activate Reach sequence "${s.name}" (${s.emailStepCount ?? '?'} emails) — it will email ${trigger}`;
    },
  },
  enroll: {
    operation: 'reach_enroll_contact',
    needs: ['contactId'],
    prepare: (a) => ({ name: 'prepare_enroll_contact', args: { sequenceId: a.sequenceId, contactId: a.contactId } }),
    commit: 'commit_enroll_contact',
    describe: (p, a) => `Enroll ${(p.contact || {}).email || a.contactId} in Reach sequence "${(p.sequence || {}).name || a.sequenceId}"`,
  },
  resume: {
    operation: 'reach_resume_sequence',
    prepare: (a) => ({ name: 'prepare_resume_sequence', args: { sequenceId: a.sequenceId } }),
    commit: 'commit_resume_sequence',
    describe: (p, a) => `Resume Reach sequence "${(p.sequence || {}).name || a.sequenceId}" — enrolled people continue receiving its emails`,
  },
};

function commitFlow(kind, args, requestedBy) {
  const flow = COMMIT_FLOWS[kind];
  if (!flow) throw new ReachError(`Unknown action "${kind}".`);
  required(args, 'sequenceId', ...(flow.needs || []));
  return gatedCommit({
    args,
    kind,
    requestedBy,
    toolName: flow.operation,
    operation: flow.operation,
    prepare: flow.prepare(args),
    commit: flow.commit,
    describe: (p) => flow.describe(p, args),
  });
}

const IMAGE_TYPES = { 'image/png': [0x89, 0x50, 0x4e, 0x47], 'image/jpeg': [0xff, 0xd8, 0xff], 'image/webp': [0x52, 0x49, 0x46, 0x46] };
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const BRIEF_FILE = 'reach.md';

const pluginTools = {
  reach_status: tool(
    'reach_status',
    'Check the Reach connection: which Reach workspace Orbit is connected to, its contact count, recent campaigns, and whether signup wiring details (workspace ID and signing secret) are saved. Read-only; sends no email.',
    { type: 'object', properties: {}, required: [] },
    async () => {
      const saved = {
        baseUrl: connection().baseUrl,
        workspaceId: secret('WORKSPACE_ID'),
        workspaceIdSaved: !!secret('WORKSPACE_ID'),
        signingSecretSaved: !!secret('SIGNING_SECRET'),
        signupSource: secret('SIGNUP_SOURCE'),
        apiKeyHint: hint(secret('API_KEY')),
        signingSecretHint: hint(secret('SIGNING_SECRET')),
      };
      if (!secret('API_KEY')) return { connected: false, ...saved };
      const summary = await reach('get_org_summary', {});
      return { connected: true, ...saved, summary };
    },
  ),

  // #8118 — the panel's connect flow saves a pasted key as PENDING_API_KEY,
  // asks this tool which workspace it belongs to, and only moves it to API_KEY
  // after the person confirms that workspace. The connected credentials (and
  // the agent tool list, which keys off API_KEY) stay untouched until then.
  reach_check_key: panelTool(
    'reach_check_key',
    'Panel: report which Reach workspace the not-yet-confirmed key in PENDING_API_KEY belongs to (name, ID, contact count, senders). Read-only; saves nothing.',
    { type: 'object', properties: {}, required: [] },
    async () => {
      const apiKey = secret('PENDING_API_KEY');
      if (!apiKey) throw new ReachError('No key to check. Paste the Orbit key again.');
      const conn = { apiKey, baseUrl: connection().baseUrl };
      const summary = await callReachTool(conn, 'get_org_summary', {});
      const senders = await callReachTool(conn, 'list_senders', {}).catch(() => null);
      return {
        baseUrl: conn.baseUrl,
        apiKeyHint: hint(apiKey),
        summary,
        senders: senders && Array.isArray(senders.senders) ? senders.senders : [],
      };
    },
  ),

  reach_list_sequences: tool(
    'reach_list_sequences',
    'List the email sequences (drip campaigns) in the connected Reach workspace with ID, name, status (draft/active/paused), trigger, step count and active enrollments. Read-only.',
    { type: 'object', properties: {}, required: [] },
    () => reach('list_sequences', {}),
  ),

  reach_get_sequence: tool(
    'reach_get_sequence',
    'Get one Reach email sequence in full: trigger, every step (email subject and body, waits, branches with yes/no step indexes) and enrollment counts. Read-only. Use this to show the user a sequence before activating it.',
    sequenceIdSchema,
    (args) => { required(args, 'sequenceId'); return reach('get_sequence', { sequenceId: args.sequenceId }); },
  ),

  reach_sequence_stats: tool(
    'reach_sequence_stats',
    'Report how a Reach email sequence is performing: per-step sent, unique opens, unique clicks, unsubscribes, open/click rates, and enrollment counts (active, completed, exited, failed). Optional range "7d" or "30d" limits the counts to that window; the default "all" counts everything. Read-only.',
    {
      type: 'object',
      properties: {
        sequenceId: { type: 'string', description: 'Reach sequence ID from reach_list_sequences.' },
        range: { type: 'string', enum: ['7d', '30d', 'all'], description: 'Time window. Defaults to all.' },
      },
      required: ['sequenceId'],
    },
    (args) => {
      required(args, 'sequenceId');
      const forwarded = { sequenceId: args.sequenceId };
      if (args.range !== undefined) forwarded.range = args.range;
      return reach('get_sequence_stats', forwarded);
    },
  ),

  reach_signup_activity: tool(
    'reach_signup_activity',
    "Check whether the app's signup flow is reaching Reach: for one contact source label, when the newest contact arrived, its email, how many arrived in the last 24 hours, and the total. Defaults to the source saved in the Reach panel, else the newest source that did not come from Reach's own dashboard. Use after wiring signups to confirm a test signup arrived. Read-only; sends no email.",
    {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Contact source label the app sends, e.g. "myapp-signup". Optional.' },
      },
      required: [],
    },
    (args) => {
      const source = typeof args.source === 'string' && args.source.trim() ? args.source.trim() : secret('SIGNUP_SOURCE');
      return reach('get_signup_activity', source ? { source } : {});
    },
  ),

  reach_list_enrollments: tool(
    'reach_list_enrollments',
    'List people enrolled in a Reach email sequence (newest first) with status, current step and last delivery error. Read-only. Optional status filter: active, completed, exited, failed.',
    {
      type: 'object',
      properties: {
        sequenceId: { type: 'string', description: 'Reach sequence ID.' },
        status: { type: 'string', enum: ['active', 'completed', 'exited', 'failed'] },
        limit: { type: 'number', minimum: 1, maximum: 100 },
        offset: { type: 'number', minimum: 0 },
      },
      required: ['sequenceId'],
    },
    (args) => {
      required(args, 'sequenceId');
      const forwarded = { sequenceId: args.sequenceId };
      for (const k of ['status', 'limit', 'offset']) if (args[k] !== undefined) forwarded[k] = args[k];
      return reach('list_sequence_enrollments', forwarded);
    },
  ),

  reach_list_tags: tool(
    'reach_list_tags',
    'List contact tags in the connected Reach workspace with contact counts. Tags are what start tag-triggered sequences. Read-only.',
    { type: 'object', properties: {}, required: [] },
    () => reach('list_tags', {}),
  ),

  reach_list_senders: tool(
    'reach_list_senders',
    'List the verified sender addresses in the connected Reach workspace (the "from" addresses sequence emails can use). Read-only.',
    { type: 'object', properties: {}, required: [] },
    () => reach('list_senders', {}),
  ),

  reach_find_contacts: tool(
    'reach_find_contacts',
    'Search contacts in the connected Reach workspace by name or email. Read-only.',
    {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Name or email to search for.' },
        limit: { type: 'number', minimum: 1, maximum: 100 },
      },
      required: ['query'],
    },
    (args) => {
      required(args, 'query');
      return reach('search_contacts', { query: args.query, ...(args.limit ? { limit: args.limit } : {}) });
    },
  ),

  reach_draft_sequence: tool(
    'reach_draft_sequence',
    `Create a new Reach email sequence as a DRAFT (sends nothing; nobody is enrolled until reach_activate_sequence). ${STEP_FORMAT} ` +
      'triggerType "tag_added" with triggerTag starts the sequence for contacts newly given that tag (e.g. "app-new-user" sent by the app\'s signup hook); "manual" enrolls one at a time.',
    {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Sequence name.' },
        triggerType: { type: 'string', enum: ['tag_added', 'manual'] },
        triggerTag: { type: 'string', description: 'Tag that starts the sequence when triggerType is tag_added.' },
        fromSenderAddress: { type: 'string', description: 'Optional verified sender from reach_list_senders.' },
        steps: { type: 'array', items: { type: 'object' }, description: 'Ordered steps.' },
      },
      required: ['name', 'triggerType', 'steps'],
    },
    (args) => {
      required(args, 'name', 'triggerType', 'steps');
      const forwarded = { name: args.name, triggerType: args.triggerType, steps: args.steps };
      if (args.triggerTag !== undefined) forwarded.triggerTag = args.triggerTag;
      if (args.fromSenderAddress !== undefined) forwarded.fromSenderAddress = args.fromSenderAddress;
      return reach('create_draft_sequence', forwarded);
    },
  ),

  reach_update_draft_sequence: tool(
    'reach_update_draft_sequence',
    `Change a DRAFT Reach sequence: rename, change trigger, and/or replace the whole step list. Live sequences are refused. ${STEP_FORMAT}`,
    {
      type: 'object',
      properties: {
        sequenceId: { type: 'string' },
        name: { type: 'string' },
        triggerType: { type: 'string', enum: ['tag_added', 'manual'] },
        triggerTag: { type: 'string' },
        fromSenderAddress: { type: 'string' },
        steps: { type: 'array', items: { type: 'object' } },
      },
      required: ['sequenceId'],
    },
    (args) => {
      required(args, 'sequenceId');
      const forwarded = { sequenceId: args.sequenceId };
      for (const k of ['name', 'triggerType', 'triggerTag', 'fromSenderAddress', 'steps']) {
        if (args[k] !== undefined) forwarded[k] = args[k];
      }
      return reach('update_draft_sequence', forwarded);
    },
  ),

  reach_activate_sequence: tool(
    'reach_activate_sequence',
    'Activate a draft Reach email sequence so it starts emailing people. Requires confirmed:true after the user has seen the sequence and agreed; Orbit then shows the user an approval popup and only activates if they approve. A tag-triggered sequence emails contacts newly given its tag from now on.',
    {
      type: 'object',
      properties: {
        sequenceId: { type: 'string' },
        confirmed: { type: 'boolean', description: 'Must be true, after the user explicitly agreed.' },
      },
      required: ['sequenceId', 'confirmed'],
    },
    (args) => commitFlow('activate', args, 'an agent · reach_activate_sequence'),
  ),

  reach_enroll_contact: tool(
    'reach_enroll_contact',
    'Enroll one contact in an active, manual-trigger Reach sequence, which starts emailing them. Requires confirmed:true after the user agreed; Orbit then asks the user to approve in a popup.',
    {
      type: 'object',
      properties: {
        sequenceId: { type: 'string' },
        contactId: { type: 'string', description: 'Reach contact ID from reach_find_contacts.' },
        confirmed: { type: 'boolean' },
      },
      required: ['sequenceId', 'contactId', 'confirmed'],
    },
    (args) => commitFlow('enroll', args, 'an agent · reach_enroll_contact'),
  ),

  reach_pause_sequence: tool(
    'reach_pause_sequence',
    'Pause an active Reach email sequence. Enrolled people stop advancing until it is resumed; sends no email.',
    sequenceIdSchema,
    (args) => { required(args, 'sequenceId'); return reach('pause_sequence', { sequenceId: args.sequenceId }); },
  ),

  reach_resume_sequence: tool(
    'reach_resume_sequence',
    'Resume a paused Reach email sequence, which continues emailing everyone enrolled. Requires confirmed:true after the user agreed; Orbit then asks the user to approve in a popup.',
    {
      type: 'object',
      properties: { sequenceId: { type: 'string' }, confirmed: { type: 'boolean' } },
      required: ['sequenceId', 'confirmed'],
    },
    (args) => commitFlow('resume', args, 'an agent · reach_resume_sequence'),
  ),

  reach_preview_email: tool(
    'reach_preview_email',
    'Render one email of a Reach sequence exactly as recipients would get it (the workspace branding wrapper, personalization and footer; the unsubscribe link is an inert placeholder). Pass stepIndex for a saved email step, or subject + bodyHtml to preview unsaved text. Optional contactId or sampleVars (e.g. {"first_name":"Maya"}) choose whose name fills {{first_name}}. Read-only; sends nothing.',
    {
      type: 'object',
      properties: {
        sequenceId: { type: 'string' },
        stepIndex: { type: 'number', minimum: 0, description: 'Zero-based index of an email step.' },
        subject: { type: 'string' },
        bodyHtml: { type: 'string' },
        contactId: { type: 'string' },
        sampleVars: { type: 'object' },
      },
      required: ['sequenceId'],
    },
    (args) => {
      required(args, 'sequenceId');
      return reach('preview_sequence_email', pick(args, ['sequenceId', 'stepIndex', 'subject', 'bodyHtml', 'contactId', 'sampleVars']));
    },
  ),

  reach_wire_signup: tool(
    'reach_wire_signup',
    'Get everything needed to connect a project\'s user signup to Reach so new users start an email sequence: the endpoint, workspace ID, tag, the signing rules, and a reference implementation (node or python) to adapt into the project\'s signup code. Does not edit code and never returns the signing secret itself — the app reads it from the REACH_WEBHOOK_SECRET environment variable.',
    {
      type: 'object',
      properties: {
        language: { type: 'string', enum: ['node', 'python'], description: 'Language of the project backend. Defaults to node.' },
        tag: { type: 'string', description: 'Tag that starts the onboarding sequence, e.g. "app-new-user".' },
        source: { type: 'string', description: 'Label recorded on each contact, e.g. "myapp-signup".' },
      },
      required: ['tag'],
    },
    (args) => {
      required(args, 'tag');
      const workspaceId = secret('WORKSPACE_ID');
      const ingestUrl = `${connection().baseUrl}${INGEST_PATH}`;
      return {
        ingestUrl,
        workspaceId: workspaceId || null,
        signingSecretSavedInOrbit: !!secret('SIGNING_SECRET'),
        tag: args.tag,
        environment: {
          REACH_INGEST_URL: ingestUrl,
          REACH_ORG_ID: workspaceId || '<Workspace ID from Reach → Settings → API → Connect your app\'s signups>',
          REACH_WEBHOOK_SECRET: '<Signing secret from the same card — set it in the deploy environment, never in source>',
        },
        rules: [
          'Call it only after the new account is committed to the database, and only for genuinely new accounts.',
          'Never make signup wait on Reach: fire and forget, catch every error.',
          'Sign the exact JSON string you send: hex HMAC-SHA256 with REACH_WEBHOOK_SECRET, header X-DanceOS-Signature.',
          'Retry only network errors, 429 and 5xx (a few attempts with backoff). Do not retry 400/401/403; 403 means the Reach plan contact limit.',
          'Skip test/QA accounts. Do nothing when REACH_ORG_ID or REACH_WEBHOOK_SECRET is unset.',
          'Sending the same person twice is safe: Reach never enrolls anyone in the same sequence twice.',
        ],
        code: buildSignupSnippets({ language: args.language || 'node', tag: args.tag, source: args.source || 'app-signup' }),
        nextSteps: workspaceId
          ? 'Add the signed call to the signup path, set the three environment variables in the deploy environment, then draft the sequence with reach_draft_sequence (trigger tag_added on this tag).'
          : 'The Reach workspace ID is not saved in Orbit yet; ask the user to add it in the Reach panel, or to copy it from Reach → Settings → API.',
      };
    },
  ),

  // ── panel-only (never offered to agents) ─────────────────────────────────

  reach_panel_commit: panelTool(
    'reach_panel_commit',
    'Panel: activate, resume or enroll after the person confirmed in the Reach panel. Still goes through Orbit\'s approval popup.',
    {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['activate', 'resume', 'enroll'] },
        sequenceId: { type: 'string' },
        contactId: { type: 'string' },
        from: { type: 'string', enum: ['panel', 'editor'] },
      },
      required: ['action', 'sequenceId'],
    },
    (args) => commitFlow(args.action, { ...pick(args, ['sequenceId', 'contactId']), confirmed: true }, args.from === 'editor' ? 'you · Reach editor' : 'you · Reach panel'),
  ),

  reach_send_test: panelTool(
    'reach_send_test',
    'Panel: send one email step as a "[Test]" email to a member of this Reach workspace. Reach refuses any other address; nobody is enrolled and nothing counts in stats.',
    {
      type: 'object',
      properties: {
        sequenceId: { type: 'string' },
        stepIndex: { type: 'number', minimum: 0 },
        subject: { type: 'string' },
        bodyHtml: { type: 'string' },
        toEmail: { type: 'string' },
      },
      required: ['sequenceId', 'toEmail'],
    },
    (args) => {
      required(args, 'sequenceId', 'toEmail');
      return reach('send_test_sequence_email', pick(args, ['sequenceId', 'stepIndex', 'subject', 'bodyHtml', 'toEmail']));
    },
  ),

  reach_list_members: panelTool(
    'reach_list_members',
    'Panel: members of the connected Reach workspace (the only addresses a test email can go to).',
    { type: 'object', properties: {}, required: [] },
    () => reach('list_workspace_members', {}),
  ),

  reach_upload_image: panelTool(
    'reach_upload_image',
    'Panel: upload a PNG, JPEG or WebP image (3 MB at most after the editor shrinks it) to Reach\'s hosted assets, e.g. a video thumbnail. Returns its public URL.',
    {
      type: 'object',
      properties: {
        filename: { type: 'string' },
        contentType: { type: 'string', enum: Object.keys(IMAGE_TYPES) },
        dataBase64: { type: 'string' },
      },
      required: ['filename', 'contentType', 'dataBase64'],
    },
    (args) => {
      required(args, 'filename', 'contentType', 'dataBase64');
      const magic = IMAGE_TYPES[args.contentType];
      if (!magic) throw new ReachError('Only PNG, JPEG or WebP images can be uploaded.');
      const bytes = Buffer.from(String(args.dataBase64), 'base64');
      if (!bytes.length) throw new ReachError('The image is empty.');
      if (bytes.length > MAX_IMAGE_BYTES) throw new ReachError('The image is larger than 3 MB.');
      if (!magic.every((b, i) => bytes[i] === b)) throw new ReachError(`That file is not a ${args.contentType.split('/')[1].toUpperCase()} image.`);
      return reach('upload_image_asset', { filename: String(args.filename).slice(0, 120), contentType: args.contentType, dataBase64: args.dataBase64 });
    },
  ),

  reach_projects: panelTool(
    'reach_projects',
    'Panel: Orbit projects an agent prompt or the Reach brief can go to.',
    { type: 'object', properties: {}, required: [] },
    () => {
      const projects = (api.getProjects() || []).filter((p) => p && p.slug && p.path);
      return {
        projects: projects.map((p) => {
          const brief = typeof api.readProjectContextFile === 'function' ? api.readProjectContextFile(p.slug, BRIEF_FILE) : null;
          return { slug: p.slug, name: p.name || p.slug, hasBrief: !!(brief && brief.exists) };
        }),
      };
    },
  ),

  reach_queue_agent_prompt: panelTool(
    'reach_queue_agent_prompt',
    'Panel: put a prompt in Orbit\'s queue for a project. It waits for the person to approve it in the Queue; it never starts on its own.',
    {
      type: 'object',
      properties: { project: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' } },
      required: ['project', 'title', 'body'],
    },
    async (args) => {
      required(args, 'project', 'title', 'body');
      if (typeof api.queuePrompt !== 'function') throw new ReachError('This version of Orbit cannot queue prompts from plugins.');
      return api.queuePrompt({ project: args.project, title: args.title, body: args.body });
    },
  ),

  reach_queued_prompt_status: panelTool(
    'reach_queued_prompt_status',
    'Panel: status of a prompt this plugin queued (id, number, status only).',
    { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] },
    (args) => {
      required(args, 'id');
      const row = typeof api.getQueuedPrompt === 'function' ? api.getQueuedPrompt(args.id) : null;
      return row ? { found: true, ...row } : { found: false, id: args.id };
    },
  ),

  reach_read_brief: panelTool(
    'reach_read_brief',
    'Panel: read <project>/context/reach.md if it exists.',
    { type: 'object', properties: { project: { type: 'string' } }, required: ['project'] },
    (args) => {
      required(args, 'project');
      return api.readProjectContextFile(args.project, BRIEF_FILE);
    },
  ),

  reach_save_brief: panelTool(
    'reach_save_brief',
    'Panel: save the agent brief as <project>/context/reach.md. Overwriting an existing file needs overwrite:true. Refuses any text that contains a saved secret value.',
    {
      type: 'object',
      properties: { project: { type: 'string' }, content: { type: 'string' }, overwrite: { type: 'boolean' } },
      required: ['project', 'content'],
    },
    (args) => {
      required(args, 'project', 'content');
      const content = String(args.content);
      for (const key of ['API_KEY', 'SIGNING_SECRET']) {
        const value = secret(key);
        if (value && value.length >= 8 && content.includes(value)) {
          throw new ReachError('The brief contains a secret value. Orbit never writes secrets into project files.');
        }
      }
      return api.writeProjectContextFile(args.project, BRIEF_FILE, content, { overwrite: args.overwrite === true });
    },
  ),
};

function activate(orbitPlugin) {
  api = orbitPlugin;
  keyPresence = { value: false, at: 0 };
  api.log(`activated — ${isConnected() ? 'connected' : 'not connected (tools hidden until an API key is saved)'}`);
}

module.exports = { activate, pluginTools };
