// Orbit demo mode — the Reach plugin (Plugins panel, its pop-out editor, its approval cards). Owner: reach workstream.
//
// Reach is the bundled first-party plugin in defaults/plugins/orbit-reach/: email sequences for the users of the apps you build.
// In the product the dashboard's Plugins panel (src/dashboard.html _pluginTray*) frames the plugin's own page, served by
// src/plugins/plugin-loader.js at /plugins/orbit-reach/panel.html; the page calls its tools through
// POST /api/plugins/orbit-reach/call-tool, which runs the handlers in the plugin's index.js; those call Reach's MCP endpoint, and the
// three that can send email (activate, enroll, resume) first raise Orbit's approval card (api.requestApproval ->
// src/destructive-op-gate.js -> the dashboard's destructive-op overlay, structured by src/modules/approval-presentation.js).
//
// The demo keeps every one of those layers real except the two servers:
//   * the plugin's REAL pages (panel.html, editor.html) are served at the real URLs (serve-demo.mjs publicReachText); their
//     call-tool and vault requests are handed to this page by features/reach-app.js;
//   * the plugin's REAL index.js (and signup-snippets.js) runs in this page: its tool handlers, its approval card builder
//     (approvalPresentation) and its prepare/approve/commit flow (gatedCommit), with `require('./reach-client.js')` answered by a
//     fake Reach below and the plugin host API (getSecret, requestApproval, queuePrompt, ...) answered by this file;
//   * the approval card is the dashboard's own, fed by the same `destructive-op-pending` event the server sends, and answered through
//     POST /api/destructive-op/:id/respond.
// Nothing reaches a network. Reach's address is the fake host reach.pocketnotes.dev; every credential is an obviously fake string.
//
// The fake Reach workspace "Pocket Notes" (ws_pn7Q2xK, 212 contacts) has three phases (__demo.state.reach.phase):
//   fresh    no sequences, no signups yet (the setup scenes)
//   drafted  "Welcome series" is a draft (6 steps, a video, a branch); "Beta invite" is active and manual
//   live     "Welcome series" is active with 30 days of results; "Beta invite" as above
// The wait between the welcome and the tip is 2 days: the agent's "add a 2 day wait" edit in reach-agent made it so.
//
// Scenes (?scene=): reach-start, reach-connect, reach-setup, reach-editor, reach-activate, reach-results, reach-agent. Each records its
// timing marks (seconds since the scene started) in __demo.state.reach.<name>Marks (startMarks, connectMarks, setupMarks, ...).
(() => {
  'use strict';
  const demo = window.__demo;
  if (!demo || demo.frame === 'apollo') return;
  const S = demo.state;
  const fx = demo.fixtures;
  const U = S.util;
  const sleep = U.sleep;
  const params = U.params || new URLSearchParams(location.search);
  const PLUGIN = 'orbit-reach';
  const BASE = `/plugins/${PLUGIN}/`;
  const HOST = 'reach.pocketnotes.dev';
  const WS = { id: 'ws_pn7Q2xK', name: 'Pocket Notes', contactCount: 212 };
  const CREDS = { API_KEY: 'dk_demo_notarealkey_9fQ2', WORKSPACE_ID: WS.id, SIGNING_SECRET: 'demo_fake_signing_secret_7c41' };
  const MIN = 60000; const HOUR = 60 * MIN; const DAY = 24 * HOUR;
  const T0 = Date.now();
  const isoAgo = (ms) => new Date(Date.now() - ms).toISOString();

  // ── state ────────────────────────────────────────────────────────────────
  const R = (S.reach = S.reach || {});
  Object.assign(R, {
    phase: R.phase || 'live',
    vault: R.vault || { ...CREDS },
    approvals: new Map(),
    queued: new Map(),
    seq: 0,
    latency: { default: 220 },
    signupAt: null,
    editor: null,
  });

  // Every visit starts the plugin from the scene's state: the panel keeps its tab and setup progress in localStorage (shared with the
  // dashboard), so those are cleared on each load and seeded by a scene when it needs them.
  try { Object.keys(localStorage).filter((k) => k.startsWith('orbit-reach.')).forEach((k) => localStorage.removeItem(k)); } catch { /* storage blocked */ }
  const seedStore = (key, value) => { try { localStorage.setItem(`orbit-reach.${key}`, JSON.stringify(value)); } catch { /* storage blocked */ } };

  // ── the fake Reach workspace ─────────────────────────────────────────────
  const SENDER = { id: 'snd_pn01', name: 'Pocket Notes', address: 'hello@pocketnotes.dev', isDefault: true, verified: true };
  const MEMBERS = [{ email: 'sam@pocketnotes.dev', name: 'Sam', role: 'owner' }];
  const CONTACTS = [
    ['ct_maya2Lk', 'maya@lumen.dev', 'Maya', 'Chen'], ['ct_theo7Pn', 'theo@fernmail.dev', 'Theo', 'Park'],
    ['ct_ana4Qx', 'ana@quillbox.dev', 'Ana', 'Ruiz'], ['ct_sam9Wd', 'sam@lumen.dev', 'Sam', 'Ito'],
    ['ct_priya3Hc', 'priya@fernmail.dev', 'Priya', 'Shah'], ['ct_jonah6Tb', 'jonah@quillbox.dev', 'Jonah', 'Reyes'],
    ['ct_elif8Mz', 'elif@lumen.dev', 'Elif', 'Kaya'], ['ct_marco1Vr', 'marco@fernmail.dev', 'Marco', 'Bell'],
    ['ct_hana5Ys', 'hana@quillbox.dev', 'Hana', 'Mori'], ['ct_tom2Gk', 'tom@lumen.dev', 'Tom', 'Akers'],
  ].map(([id, email, firstName, lastName]) => ({ id, email, firstName, lastName }));
  const contactBy = (id) => CONTACTS.find((c) => c.id === id) || null;

  const THUMB = '/demo-runtime/media/reach/tour-thumb.svg';
  const btn = (href, text) => `<p><a href="${href}" style="display:inline-block;background:#10b981;color:#ffffff;text-decoration:none;font-weight:600;padding:10px 18px;border-radius:8px">${text}</a></p>`;
  const pre = (text) => `<div style="display:none;max-height:0;overflow:hidden">${text}</div>`;
  const WELCOME_STEPS = () => [
    { kind: 'email', subject: 'Welcome to Pocket Notes', fromName: 'Pocket Notes',
      bodyHtml: `${pre('Your notes, on every device, even offline.')}<p>Hi {{first_name}},</p><p>Thanks for signing up. The quickest way to feel at home in Pocket Notes is to write one note you need today: a shopping list, a meeting note, an idea for later.</p>${btn('https://pocketnotes.dev/new', 'Write your first note')}<p>Everything you write is saved on your phone first, so it works on a train or a plane too.</p><p>The Pocket Notes team</p>` },
    { kind: 'wait', waitValue: 2, waitUnit: 'day' },
    { kind: 'email', subject: 'One tip: swipe to archive', fromName: 'Pocket Notes',
      bodyHtml: `${pre('Keep your list short without deleting anything.')}<p>Hi {{first_name}},</p><p>One small habit keeps your list tidy: swipe a note to the left to archive it. It leaves your list, it is never deleted, and search still finds it.</p><p><a href="https://www.youtube.com/watch?v=demo"><img src="${THUMB}" alt="Play video: Getting started in 2 minutes" width="560" style="display:block;width:100%;max-width:560px;border-radius:8px"></a></p><p>The video shows it in two minutes, with a few other shortcuts.</p><p>The Pocket Notes team</p>` },
    { kind: 'branch', branchCondition: 'clicked', waitValue: 3, waitUnit: 'day', yesStep: 4, noStep: 5 },
    { kind: 'email', subject: "Nice, you're all set", fromName: 'Pocket Notes',
      bodyHtml: `${pre('You found the shortcuts. Here is one more.')}<p>Hi {{first_name}},</p><p>You watched the tour, so you know the basics. One more: long-press a note to pin it to the top.</p><p>Thanks for trying Pocket Notes. Reply to this email any time; a person reads it.</p><p>The Pocket Notes team</p>` },
    { kind: 'email', subject: "Stuck? Here's a 2-minute tour", fromName: 'Pocket Notes',
      bodyHtml: `${pre('The fastest way to get going.')}<p>Hi {{first_name}},</p><p>Getting started with a new app takes a minute. This tour shows the three things most people use every day: quick capture, search, and swipe to archive.</p>${btn('https://www.youtube.com/watch?v=demo', 'Watch the 2-minute tour')}<p>The Pocket Notes team</p>` },
  ];
  const BETA_STEPS = () => [
    { kind: 'email', subject: "You're in the Pocket Notes beta", fromName: 'Pocket Notes',
      bodyHtml: `${pre('Early builds, and a direct line to us.')}<p>Hi {{first_name}},</p><p>You're in. Beta builds of Pocket Notes arrive a week before everyone else's, and your feedback goes straight to the people who build it.</p>${btn('https://pocketnotes.dev/beta', 'Get the beta build')}<p>The Pocket Notes team</p>` },
  ];
  function makeSeq(id, name, status, triggerType, tag, steps, ageMs) {
    return { id, name, status, triggerType, triggerTagName: tag, steps, createdAt: isoAgo(ageMs), updatedAt: isoAgo(Math.min(ageMs, 3 * HOUR)) };
  }
  const WELCOME_ID = 'seq_wel8Hk2';
  const BETA_ID = 'seq_bet3Rq9';
  // The workspace for a phase. Rebuilt when a scene sets the phase; writes (draft, update, activate) change it in place.
  function buildWorkspace(phase) {
    const seqs = [];
    if (phase !== 'fresh') {
      seqs.push(Object.assign(makeSeq(WELCOME_ID, 'Welcome series', phase === 'live' ? 'active' : 'draft', 'tag_added', 'app-new-user', WELCOME_STEPS(), phase === 'live' ? 29 * DAY : 50 * MIN), { history: phase === 'live' }));
      seqs.push(Object.assign(makeSeq(BETA_ID, 'Beta invite', 'active', 'manual', null, BETA_STEPS(), 19 * DAY), { history: true }));
    }
    return {
      seqs,
      taggedBefore: phase === 'fresh' ? 0 : phase === 'drafted' ? 3 : 167,
      signup: phase === 'fresh' ? null : { email: 'maya@lumen.dev', at: Date.now() - (phase === 'drafted' ? 2 * HOUR : 38 * MIN), last24: phase === 'drafted' ? 3 : 7, total: phase === 'drafted' ? 3 : 171 },
    };
  }
  R.ws = buildWorkspace(R.phase);
  function setPhase(phase, { connected = true } = {}) {
    R.phase = phase;
    R.ws = buildWorkspace(phase);
    R.vault = connected ? { ...CREDS } : {};
    R.signupAt = null;
  }

  const seqById = (id) => R.ws.seqs.find((s) => s.id === id) || null;
  const counts = (steps) => ({ stepCount: steps.length, emailStepCount: steps.filter((s) => s.kind === 'email').length,
    waitStepCount: steps.filter((s) => s.kind === 'wait').length, branchStepCount: steps.filter((s) => s.kind === 'branch').length });
  // Results of the live Welcome series. It went live 29 days ago, so "30 days" and "all time" are the same; 7 days is a slice.
  const WELCOME_METRICS = {
    steps: [[0, 164, 131, 72, 2], [2, 159, 117, 58, 1], [4, 58, 49, 21, 0], [5, 60, 38, 17, 1]],
    enrollment: { active: 41, completed: 118, exited: 4, failed: 1 },
  };
  function statsFor(seq, range) {
    // A sequence with no sends yet (a draft, or one activated a moment ago) has nothing to count.
    if (!seq || seq.status === 'draft' || !seq.history) return { sequenceId: seq && seq.id, range: range || 'all', steps: [], enrollmentCounts: { active: 0, completed: 0, exited: 0, failed: 0 } };
    const scale = range === '7d' ? 0.22 : 1;
    const k = (v) => Math.round(v * scale);
    let rows; let enr;
    if (seq.id === WELCOME_ID) {
      rows = WELCOME_METRICS.steps; enr = WELCOME_METRICS.enrollment;
      if (range === '7d') enr = { active: 30, completed: 8, exited: 1, failed: 0 };
    } else {
      rows = [[0, 12, 10, 6, 0]]; enr = { active: 0, completed: 12, exited: 0, failed: 0 };
    }
    const sk = range === '7d' ? k : (v) => v;
    return {
      sequenceId: seq.id, range: range || 'all',
      steps: rows.map(([stepIndex, sent, opened, clicked, unsubscribed]) => {
        const s = sk(sent); const o = sk(opened); const c = sk(clicked);
        return { stepIndex, sent: s, opened: o, clicked: c, unsubscribed: sk(unsubscribed), openRate: s ? o / s : 0, clickRate: s ? c / s : 0 };
      }),
      enrollmentCounts: { ...enr },
    };
  }
  function enrollmentsFor(seq) {
    if (!seq || seq.status === 'draft' || !seq.history) return [];
    if (seq.id === BETA_ID) return CONTACTS.slice(4, 10).map((c, i) => ({ contactId: c.id, email: c.email, firstName: c.firstName, lastName: c.lastName, status: 'completed', currentStepIndex: 0, enrolledAt: isoAgo((3 + i) * DAY), lastErrorMessage: null }));
    const row = (c, status, idx, ago, err) => ({ contactId: c.id, email: c.email, firstName: c.firstName, lastName: c.lastName, status, currentStepIndex: idx, enrolledAt: isoAgo(ago), lastErrorMessage: err || null });
    const [maya, theo, ana, sam, priya, jonah, elif, marco, hana, tom] = CONTACTS;
    return [
      row(maya, 'active', 2, 2.4 * DAY), row(theo, 'active', 3, 4.2 * DAY), row(ana, 'completed', 4, 9 * DAY), row(sam, 'failed', 0, 6 * DAY, 'Mailbox full'),
      row(priya, 'active', 0, 5 * HOUR), row(jonah, 'completed', 5, 12 * DAY), row(elif, 'active', 1, 1.1 * DAY), row(marco, 'completed', 4, 15 * DAY),
      row(hana, 'exited', 2, 11 * DAY), row(tom, 'completed', 5, 21 * DAY),
    ];
  }
  const listItem = (s) => {
    const st = statsFor(s, 'all').enrollmentCounts;
    return { id: s.id, name: s.name, status: s.status, triggerType: s.triggerType, triggerTagName: s.triggerTagName, ...counts(s.steps),
      activeEnrollmentCount: st.active, completedEnrollmentCount: st.completed, createdAt: s.createdAt, updatedAt: s.updatedAt };
  };
  const detail = (s) => ({ ...listItem(s), steps: s.steps.map((st, index) => ({ index, ...st, ...(st.kind === 'email' ? { fromEmail: SENDER.address } : {}) })),
    enrollmentCounts: statsFor(s, 'all').enrollmentCounts });
  const fail = (msg) => { const e = new Error(msg); e.reach = true; throw e; };
  const token = (kind, id, extra = '') => `rct_${U.hex(`${kind}${id}${extra}${++R.seq}`, 24)}`;
  const tokens = new Map();

  // The email as Reach would render it: the workspace's branding wrapper, personalization, an inert unsubscribe footer.
  function renderEmail(subject, bodyHtml, vars) {
    const fill = (t) => String(t || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (vars && vars[k]) || (k === 'first_name' ? 'friend' : ''));
    const body = fill(bodyHtml);
    return {
      subject: fill(subject),
      html: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>body{margin:0;background:#f4f5f7;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;color:#1f2933}a{color:#0f766e}p{margin:0 0 14px;line-height:1.55;font-size:15px}</style></head>`
        + '<body><div style="max-width:600px;margin:0 auto;padding:24px 16px">'
        + '<div style="display:flex;align-items:center;gap:8px;padding:4px 4px 16px"><span style="display:inline-grid;place-items:center;width:28px;height:28px;border-radius:7px;background:#10b981;color:#fff;font-weight:700;font-size:15px">P</span><span style="font-weight:700;font-size:15px;color:#0b3b36">Pocket Notes</span></div>'
        + `<div style="background:#ffffff;border-radius:12px;padding:26px 26px 12px;border:1px solid #e5e7eb">${body}</div>`
        + '<p style="font-size:12px;color:#8a94a3;text-align:center;margin:18px 0 0">You are getting this because you signed up for Pocket Notes.<br><a href="#" style="color:#8a94a3">Unsubscribe</a> · Pocket Notes, 1 Example Street</p>'
        + '</div></body></html>',
      fromName: SENDER.name, fromAddress: SENDER.address,
    };
  }

  // Reach's own MCP tools, as the plugin calls them (reach-client.js callReachTool). Shapes follow what index.js and the two pages read.
  const REACH = {
    get_org_summary: () => ({ id: WS.id, name: WS.name, contactCount: WS.contactCount, plan: 'pro',
      recentCampaigns: [
        { id: 'cmp_oct', name: 'October update: offline search', status: 'sent', sentAt: isoAgo(9 * DAY), recipientCount: 188, uniqueOpenCount: 97 },
        { id: 'cmp_sep', name: 'Pocket Notes 2.0 is here', status: 'sent', sentAt: isoAgo(37 * DAY), recipientCount: 154, uniqueOpenCount: 88 },
      ] }),
    list_sequences: () => ({ sequences: R.ws.seqs.map(listItem) }),
    get_sequence: ({ sequenceId }) => { const s = seqById(sequenceId); if (!s) fail('Sequence not found.'); return { sequence: detail(s) }; },
    get_sequence_stats: ({ sequenceId, range }) => { const s = seqById(sequenceId); if (!s) fail('Sequence not found.'); return statsFor(s, range || 'all'); },
    get_signup_activity: ({ source } = {}) => {
      const su = R.ws.signup || (R.signupAt && Date.now() >= R.signupAt ? { email: 'maya@lumen.dev', at: R.signupAt, last24: 1, total: 1 } : null);
      return { source: source || 'app-signup', lastContactAt: su ? new Date(su.at).toISOString() : null, lastContactEmail: su ? su.email : null,
        countLast24h: su ? su.last24 : 0, total: su ? su.total : 0 };
    },
    list_sequence_enrollments: ({ sequenceId, status, limit = 10, offset = 0 }) => {
      const s = seqById(sequenceId); if (!s) fail('Sequence not found.');
      const c = statsFor(s, 'all').enrollmentCounts;
      const all = enrollmentsFor(s).filter((r) => !status || r.status === status);
      const total = status ? (c[status] || 0) : c.active + c.completed + c.exited + c.failed;
      return { enrollments: all.slice(offset, offset + limit), total: Math.max(total, all.length) };
    },
    list_tags: () => ({ tags: [{ name: 'app-new-user', contactCount: R.ws.taggedBefore }, { name: 'beta-waitlist', contactCount: 26 }] }),
    list_senders: () => ({ senders: [{ ...SENDER }] }),
    list_workspace_members: () => ({ members: MEMBERS.map((m) => ({ ...m })) }),
    search_contacts: ({ query }) => {
      const q = String(query || '').toLowerCase();
      return { contacts: CONTACTS.filter((c) => [c.email, c.firstName, c.lastName].join(' ').toLowerCase().includes(q)).map((c) => ({ ...c, tags: ['app-new-user'] })) };
    },
    create_draft_sequence: ({ name, triggerType, triggerTag, steps }) => {
      const id = `seq_${U.hex(`draft${name}${++R.seq}`, 7)}`;
      const s = makeSeq(id, name, 'draft', triggerType, triggerType === 'tag_added' ? triggerTag : null, (steps || []).map((x) => ({ ...x })), 0);
      R.ws.seqs.push(s);
      return { sequence: listItem(s) };
    },
    update_draft_sequence: ({ sequenceId, name, triggerType, triggerTag, steps }) => {
      const s = seqById(sequenceId); if (!s) fail('Sequence not found.');
      if (s.status !== 'draft') fail('Only draft sequences can be edited. Pause it and duplicate it as a draft to change the emails.');
      if (name) s.name = name;
      if (triggerType) s.triggerType = triggerType;
      if (triggerTag !== undefined) s.triggerTagName = triggerTag;
      if (Array.isArray(steps)) s.steps = steps.map((x) => ({ ...x }));
      s.updatedAt = new Date().toISOString();
      return { sequence: listItem(s) };
    },
    prepare_activate_sequence: ({ sequenceId }) => {
      const s = seqById(sequenceId); if (!s) fail('Sequence not found.');
      if (s.status !== 'draft') fail('Only a draft can be activated.');
      const t = token('act', s.id); tokens.set(t, { kind: 'activate', id: s.id });
      return { confirmationToken: t, sequence: listItem(s), warning: null };
    },
    commit_activate_sequence: ({ confirmationToken }) => {
      const t = tokens.get(confirmationToken); tokens.delete(confirmationToken);
      const s = t && seqById(t.id); if (!s) fail('That confirmation has expired. Start again.');
      s.status = 'active'; s.updatedAt = new Date().toISOString();
      return { activated: true, sequence: listItem(s) };
    },
    prepare_enroll_contact: ({ sequenceId, contactId }) => {
      const s = seqById(sequenceId); const c = contactBy(contactId);
      if (!s) fail('Sequence not found.'); if (!c) fail('Contact not found.');
      if (s.status !== 'active' || s.triggerType !== 'manual') fail('Only an active, manual sequence takes hand enrollment.');
      const t = token('enr', s.id, c.id); tokens.set(t, { kind: 'enroll', id: s.id, contactId: c.id });
      return { confirmationToken: t, sequence: listItem(s), contact: { ...c } };
    },
    commit_enroll_contact: ({ confirmationToken }) => {
      const t = tokens.get(confirmationToken); tokens.delete(confirmationToken);
      const s = t && seqById(t.id); if (!s) fail('That confirmation has expired. Start again.');
      const c = contactBy(t.contactId);
      return { enrolled: true, enrollment: { sequenceId: s.id, contactId: c.id, email: c.email, status: 'active', currentStepIndex: 0, enrolledAt: new Date().toISOString() } };
    },
    pause_sequence: ({ sequenceId }) => { const s = seqById(sequenceId); if (!s) fail('Sequence not found.'); s.status = 'paused'; return { paused: true, sequence: listItem(s) }; },
    prepare_resume_sequence: ({ sequenceId }) => {
      const s = seqById(sequenceId); if (!s) fail('Sequence not found.');
      const t = token('res', s.id); tokens.set(t, { kind: 'resume', id: s.id });
      return { confirmationToken: t, sequence: listItem(s) };
    },
    commit_resume_sequence: ({ confirmationToken }) => {
      const t = tokens.get(confirmationToken); tokens.delete(confirmationToken);
      const s = t && seqById(t.id); if (!s) fail('That confirmation has expired. Start again.');
      s.status = 'active'; return { resumed: true, sequence: listItem(s) };
    },
    preview_sequence_email: ({ sequenceId, stepIndex, subject, bodyHtml, sampleVars }) => {
      const s = seqById(sequenceId); if (!s) fail('Sequence not found.');
      const step = Number.isInteger(stepIndex) ? s.steps[stepIndex] : null;
      if (Number.isInteger(stepIndex) && (!step || step.kind !== 'email')) fail('That step is not an email.');
      return renderEmail(subject || (step && step.subject), bodyHtml || (step && step.bodyHtml), sampleVars || { first_name: 'Maya' });
    },
    send_test_sequence_email: ({ toEmail }) => {
      if (!MEMBERS.some((m) => m.email === toEmail)) fail('Test emails can only go to members of this workspace.');
      R.testsLeft = (R.testsLeft === undefined ? 10 : R.testsLeft) - 1;
      return { sent: true, to: toEmail, remainingThisHour: R.testsLeft };
    },
    upload_image_asset: ({ filename }) => ({ url: `${location.origin}${THUMB}`, filename }),
  };

  // reach-client.js, answered here: same export names, same error messages, a fake Reach behind it.
  class ReachError extends Error { constructor(message, { status = null, code = null } = {}) { super(message); this.name = 'ReachError'; this.status = status; this.code = code; } }
  const LATENCY = { get_org_summary: 260, list_sequences: 240, get_sequence: 200, get_sequence_stats: 260, send_test_sequence_email: 1300, preview_sequence_email: 320,
    prepare_activate_sequence: 380, commit_activate_sequence: 520, prepare_enroll_contact: 360, commit_enroll_contact: 480, create_draft_sequence: 700, update_draft_sequence: 520 };
  const fakeClient = {
    DEFAULT_BASE_URL: `https://${HOST}`,
    ReachError,
    async callReachTool({ apiKey }, name, args = {}) {
      if (!apiKey) throw new ReachError('Reach is not connected. Add a Reach API key in the Reach panel.');
      const fn = REACH[name];
      const ms = (R.latency && R.latency[name]) ?? LATENCY[name] ?? R.latency.default;
      await sleep(ms);
      if (!fn) throw new ReachError(`Unknown tool: ${name}`);
      try { return JSON.parse(JSON.stringify(fn(args || {}))); } catch (e) { throw new ReachError(e.message); }
    },
    normalizeBaseUrl: (v) => String(v || `https://${HOST}`),
  };

  // ── the plugin host (src/plugins/plugin-loader.js createPluginApi), answered in the page ───────────────────────────────────
  const OPS = {
    reach_activate_sequence: { label: 'Activate Reach email sequence', actionVerb: 'Activate' },
    reach_enroll_contact: { label: 'Enroll contact in Reach sequence', actionVerb: 'Enroll' },
    reach_resume_sequence: { label: 'Resume Reach email sequence', actionVerb: 'Resume' },
  };
  function requestApproval({ operation, description, details }) {
    const meta = OPS[operation];
    if (!meta) return Promise.resolve({ approved: false, reason: 'undeclared_operation' });
    const requestId = U.hex(`approval${operation}${++R.seq}${Date.now()}`, 32);
    const req = { requestId, operation, description: String(description || operation), details: details || {},
      source: { project: PLUGIN, callerName: `plugin:${PLUGIN}` }, requestedAt: new Date().toISOString(),
      label: meta.label, actionVerb: meta.actionVerb, destructive: true, severity: 'high', retryCount: 0 };
    return new Promise((resolve) => {
      R.approvals.set(requestId, { req, resolve });
      demo.sse.emit({ type: 'destructive-op-pending', ...req });
      if (R.onApproval) { try { R.onApproval(req); } catch { /* a scene hook */ } }
    });
  }
  const cast = S.cast || { projects: [] };
  const host = {
    getProjects: () => cast.projects.map((p) => ({ slug: p.slug, name: p.project, path: `C:\\Projects\\${p.slug}` })),
    showToast: () => {},
    onEvent: () => {},
    getSecret: (key) => (R.vault[key] === undefined ? null : R.vault[key]),
    setSecret: (key, value) => { R.vault[key] = String(value); },
    log: () => {},
    requestApproval,
    async queuePrompt({ project, title, body }) {
      const api = S.scn && S.scn.api;
      if (!api) return { error: 'Orbit cannot queue prompts from plugins in this build.' };
      const p = cast.bySlug && cast.bySlug[project];
      if (!p) return { error: `Project '${project}' is not registered in Orbit.` };
      const row = api.land({ project, description: String(title).replace(/[\r\n]+/g, ' ').trim().slice(0, 160), complexity: 'medium' });
      // src/plugins/plugin-queue.js buildPluginPromptContent: a fixed header (routing tags, the plugin's note), then the body.
      row.content = [`[${p.project}] Prompt #${row.promptNumber} — ${row.description}`, 'complexity: medium', 'audit: false', '', '## Context',
        'Queued from the Reach panel in Orbit by the person using it.', 'Orbit holds this prompt for their approval; nothing runs until they approve it.',
        'Follow this project\'s rules files. Never send email, and never activate, resume or enroll', 'anything that sends email: those always go through Orbit\'s approval popup.',
        '', '', '## Task', String(body || '').trim(), ''].join('\n');
      R.queued.set(row.queueRowId, row);
      if (R.onQueued) { try { R.onQueued(row); } catch { /* a scene hook */ } }
      return { queued: true, id: row.queueRowId, promptNumber: row.promptNumber, status: 'pending_approval', project };
    },
    getQueuedPrompt(id) {
      const row = R.queued.get(Number(id)) && S.Q && S.Q.find(id);
      return row ? { id: row.queueRowId, project: row.project, promptNumber: row.promptNumber, status: row.status } : null;
    },
    readProjectContextFile: (project, name) => ({ exists: false, path: `context/${name}`, content: null }),
    writeProjectContextFile: (project, name) => ({ written: true, overwritten: false, path: `context/${name}`, project, demo: true }),
  };

  // The plugin's real index.js and signup-snippets.js, run as the CommonJS modules they are.
  const FakeBuffer = { from(text) { const bin = atob(String(text)); return Uint8Array.from(bin, (c) => c.charCodeAt(0)); } };
  const fakeCrypto = { createHash: () => { let data = ''; const h = { update(x) { data += String(x); return h; }, digest: () => U.hex(`sha256${data}`, 64) }; return h; } };
  function cjs(src, req) {
    const module = { exports: {} };
    // eslint-disable-next-line no-new-func
    new Function('require', 'module', 'exports', 'Buffer', src)(req, module, module.exports, FakeBuffer);
    return module.exports;
  }
  function loadPlugin() {
    if (R.plugin) return R.plugin;
    R.plugin = (async () => {
      const [index, snippets] = await Promise.all(['index.js', 'signup-snippets.js'].map((f) => fetch(BASE + f).then((r) => { if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`); return r.text(); })));
      const mods = { 'node:crypto': fakeCrypto, './reach-client.js': fakeClient };
      mods['./signup-snippets.js'] = cjs(snippets, (n) => { throw new Error(`demo: ${n} is not available to signup-snippets.js`); });
      const plugin = cjs(index, (n) => { if (n in mods) return mods[n]; throw new Error(`demo: ${n} is not available to the Reach plugin`); });
      plugin.activate(host);
      return plugin.pluginTools;
    })();
    R.plugin.catch((e) => { demo.log.errors.push({ kind: 'reach-plugin', msg: String(e && e.message) }); R.plugin = null; });
    return R.plugin;
  }
  // One tool call, exactly as POST /api/plugins/:id/call-tool runs it (and as an agent's MCP call reaches the same handler).
  async function callTool(tool, args) {
    const tools = await loadPlugin();
    const def = tool && tools[tool];
    if (!def || typeof def.handler !== 'function') { const e = new Error(`Tool '${tool}' not found for plugin '${PLUGIN}'`); e.status = 404; throw e; }
    return def.handler(args || {});
  }
  R.callTool = callTool;

  // ── routes ───────────────────────────────────────────────────────────────
  demo.route('POST', /^\/api\/plugins\/([^/]+)\/call-tool$/, async (ctx) => {
    if (ctx.match[1] !== PLUGIN) return { __status: 404, __body: { error: `Plugin '${ctx.match[1]}' not loaded` } };
    const { tool, args } = ctx.body || {};
    try { return { ok: true, result: await callTool(tool, args) }; } catch (e) { return { __status: e.status || 500, __body: { error: e.message } }; }
  });
  // The plugin's credentials in Orbit's Vault (service `orbit-reach.<KEY>`). Values never leave this page.
  demo.route('GET', /^\/vault\/orbit-reach\.([A-Z_]+)$/, (ctx) => (R.vault[ctx.match[1]] === undefined ? { __status: 404, __body: { error: 'Not found' } } : { service: `${PLUGIN}.${ctx.match[1]}`, key: R.vault[ctx.match[1]] }));
  demo.route('POST', /^\/vault\/orbit-reach\.([A-Z_]+)$/, async (ctx) => {
    const key = ctx.match[1];
    await sleep((R.vaultLatency && R.vaultLatency[key]) || 120);
    R.vault[key] = String((ctx.body && ctx.body.key) || '');
    return { ok: true, service: `${PLUGIN}.${key}` };
  });
  demo.route('DELETE', /^\/vault\/orbit-reach\.([A-Z_]+)$/, (ctx) => { delete R.vault[ctx.match[1]]; return { ok: true }; });
  // The Plugins panel width preference (dashboard.html _pluginApplySavedPanelWidth): 760 px, so the plugin page reads at 1080p.
  demo.route('GET', /^\/vault\/orbit-plugins\.panel-width$/, () => ({ service: 'orbit-plugins.panel-width', key: String(R.panelWidth || 760) }));

  // Orbit's approval gate (src/destructive-op-gate.js): pending list, and the card's answer.
  fx['GET /api/destructive-op/pending'] = () => ({ pending: [...R.approvals.values()].map((a) => a.req) });
  demo.route('POST', /^\/api\/destructive-op\/([0-9a-f]+)\/respond$/, (ctx) => {
    const id = ctx.match[1];
    const rec = R.approvals.get(id);
    if (!rec) return { __status: 404, __body: { error: 'No pending request with that id' } };
    R.approvals.delete(id);
    const approved = !!(ctx.body && ctx.body.approved);
    const reason = approved ? 'approved' : 'rejected';
    setTimeout(() => {
      demo.sse.emit({ type: 'destructive-op-settled', requestId: id, approved, reason });
      rec.resolve({ approved, reason });
    }, 0);
    return { ok: true, requestId: id, approved };
  });

  // The two plugins Orbit ships (plugin-loader.js /api/plugins/panels, in folder order), and the tray's own preferences:
  // Reach is the remembered selection, and Discord's one-time auto-open (_pluginTrayAutoOpenDiscord) has already happened.
  fx['GET /api/plugins'] = [
    { id: 'orbit-discord', name: 'Discord', version: '1.1.2', status: 'loaded' },
    { id: 'orbit-reach', name: 'Reach', version: '1.2.0', status: 'loaded' },
  ];
  fx['GET /api/plugins/panels'] = [
    { id: 'orbit-discord', icon: 'forum', tooltip: 'Discord', position: 'bottom', url: '/plugins/orbit-discord/panel.html' },
    { id: 'orbit-reach', icon: 'send', tooltip: 'Reach email sequences', position: 'bottom', url: `${BASE}panel.html` },
  ];
  {
    const settings = fx['GET /api/settings'];
    if (settings && typeof settings === 'object') {
      settings['orbit-plugins.last-selected'] = PLUGIN;
      settings['orbit-plugins.orbit-discord.tray-introduced'] = 'true';
    }
  }

  // ── the pop-out editor window ──────────────────────────────────────────────
  // The panel asks Orbit for a window (plugin:openWindow, src/modules/plugin-bridge.js), and Orbit calls window.open with the
  // plugin's page. A browser tab cannot show a second OS window in a capture, so the demo draws that window over the dashboard:
  // the same page, at the same 1280 x 800 size, in a frame whose title bar follows the page's own <title>.
  const nativeOpen = window.open;
  window.open = function demoOpen(url, name, features) {
    if (typeof url === 'string' && url.startsWith(`${BASE}editor.html`)) return openEditorWindow(url);
    return nativeOpen.apply(this, arguments);
  };
  function openEditorWindow(url) {
    closeEditor();
    const wrap = document.createElement('div');
    wrap.id = 'orbit-demo-reach-window';
    wrap.style.cssText = 'position:fixed;inset:0;z-index:10040;background:rgba(28,22,14,.42);display:flex;align-items:center;justify-content:center';
    const scale = Math.min(1, (window.innerWidth - 40) / 1280, (window.innerHeight - 40) / 834);
    const win = document.createElement('div');
    win.style.cssText = `width:1280px;height:834px;flex:none;transform:scale(${scale});transform-origin:center;border-radius:10px;overflow:hidden;background:#F5F0E8;box-shadow:0 30px 90px rgba(30,20,8,.45),0 0 0 1px rgba(60,40,15,.25);display:flex;flex-direction:column`;
    const bar = document.createElement('div');
    bar.style.cssText = 'height:34px;flex:none;display:flex;align-items:center;gap:10px;padding:0 6px 0 12px;background:#E6DDCB;border-bottom:1px solid #D4C8AE;font:500 12.5px/1 "Segoe UI",system-ui,sans-serif;color:#4A3F30;user-select:none';
    const icon = document.createElement('img');
    icon.src = `${BASE}reach-icon.png`; icon.alt = ''; icon.style.cssText = 'width:16px;height:16px;border-radius:4px';
    const title = document.createElement('span');
    title.textContent = 'Reach sequence editor';
    title.style.cssText = 'flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
    const ctl = document.createElement('span');
    ctl.style.cssText = 'display:flex;gap:2px;color:#6f6353;font:15px/1 "Segoe UI",system-ui,sans-serif';
    ctl.innerHTML = '<span style="width:40px;text-align:center">&#8211;</span><span style="width:40px;text-align:center">&#9633;</span>';
    const close = document.createElement('button');
    close.type = 'button'; close.textContent = '\u2715'; close.title = 'Close';
    close.style.cssText = 'width:40px;height:30px;border:0;background:transparent;color:#6f6353;font:14px/1 "Segoe UI",system-ui,sans-serif;cursor:pointer';
    close.onclick = () => closeEditor();
    ctl.appendChild(close);
    bar.append(icon, title, ctl);
    const frame = document.createElement('iframe');
    frame.src = url; frame.title = 'Reach sequence editor';
    frame.style.cssText = 'width:1280px;height:800px;border:0;display:block;background:#F5F0E8';
    win.append(bar, frame);
    wrap.appendChild(win);
    wrap.addEventListener('click', (e) => { if (e.target === wrap) closeEditor(); });
    document.body.appendChild(wrap);
    const timer = setInterval(() => { try { const t = frame.contentDocument && frame.contentDocument.title; if (t) title.textContent = t; } catch { /* navigating */ } }, 300);
    R.editor = { wrap, frame, timer };
    return frame.contentWindow;
  }
  function closeEditor() {
    if (!R.editor) return;
    clearInterval(R.editor.timer);
    R.editor.wrap.remove();
    R.editor = null;
  }

  // ── scene helpers ────────────────────────────────────────────────────────
  const waitFor = async (fn, timeout = 9000, step = 80) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { try { const v = fn(); if (v) return v; } catch { /* keep waiting */ } await sleep(step); }
    return null;
  };
  const textOf = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');
  // A control's label without the Material Symbols ligature text of its icons (the plugin draws icons as <span class="msr">name</span>).
  const labelOf = (el) => { const c = el.cloneNode(true); c.querySelectorAll('.msr').forEach((x) => x.remove()); return textOf(c); };
  const byText = (root, sel, re) => [...root.querySelectorAll(sel)].find((el) => re.test(labelOf(el)) && !el.disabled);
  const footText = (doc) => textOf(doc.querySelector('#foot .r-foot-t'));
  const panelFrame = () => document.querySelector('#plugin-tray-main iframe');
  const panelDoc = () => { const f = panelFrame(); try { return f && f.contentDocument; } catch { return null; } };
  const editorDoc = () => { try { return R.editor && R.editor.frame.contentDocument; } catch { return null; } };
  function marks(name) {
    const t0 = Date.now();
    const m = (R[`${name}Marks`] = { startedAt: new Date(t0).toISOString() });
    return { mark: (k) => { m[k] = Math.round((Date.now() - t0) / 100) / 10; return m[k]; }, at: async (s) => { const ms = s * 1000 - (Date.now() - t0); if (ms > 0) await sleep(ms); }, t0 };
  }
  async function typeInto(doc, selector, text, perChar = 70) {
    for (const ch of text) {
      const el = doc.querySelector(selector);
      if (!el) return false;
      el.focus();
      el.value += ch;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(perChar);
    }
    return true;
  }
  const ui = () => demo.ui || {};
  // Open the Plugins panel from the right rail (the remembered selection is Reach) and wait for the plugin page to draw.
  async function openPanel({ ready = (d) => d.querySelector('#head .r-tabs') && d.querySelector('#foot .r-foot-t') && !/loading/.test(textOf(d.querySelector('#foot'))) } = {}) {
    if (demo.scenario) demo.scenario.manual = true;
    if (ui().reset) await ui().reset();
    if (ui().closePipeline) ui().closePipeline();
    await waitFor(() => typeof toggleRightPanel === 'function', 12000);
    // The rail's Plugins button opens the tray (on Discord, the tray's default), then the strip's "Reach email sequences".
    const open = () => document.getElementById('plugin-tray-main');
    if (!open()) { const b = document.getElementById('rp-btn-discord'); if (b) b.click(); else try { openPluginTray(PLUGIN); } catch { /* not booted */ } }
    const item = await waitFor(() => document.querySelector('#plugin-tray-strip button.plugin-strip-icon[title="Reach email sequences"]'), 8000);
    if (item && !item.classList.contains('active')) item.click();
    await waitFor(() => panelFrame() && panelDoc() && panelDoc().readyState === 'complete' && ready(panelDoc()), 15000);
    return panelDoc();
  }
  async function openEditorFromPanel(doc) {
    const edit = await waitFor(() => doc.querySelector('button[title="Edit in the editor"]'), 8000);
    if (edit) edit.click(); else openEditorWindow(`${BASE}editor.html?seq=${WELCOME_ID}`);
    return waitFor(() => { const d = editorDoc(); return d && d.querySelectorAll('.r-ed-node').length >= 6 && d.querySelector('.r-ed-mail iframe') ? d : null; }, 12000);
  }
  const editorNode = (d, i) => [...d.querySelectorAll('#ed-timeline .r-ed-node')].find((n) => (textOf(n.querySelector('.k')) || '').startsWith(`${i + 1} ·`));
  const approvalCard = () => document.querySelector('#destructive-op-stack .oap-card');
  // Keep the "I don't have one yet" card out of the reach-start frame (the explainer PLAN: its Pro-plan line is pending a product
  // change). Only that card's visibility changes; the layout and every other line are the plugin's own.
  function hideNoAccountCard(doc) {
    const apply = () => {
      const card = [...doc.querySelectorAll('.r-fork > .r-card')].find((c) => /I don.t have one yet/.test(textOf(c)));
      if (card && card.style.visibility !== 'hidden') card.style.visibility = 'hidden';
    };
    apply();
    try { new MutationObserver(apply).observe(doc.getElementById('body'), { childList: true, subtree: true }); } catch { /* cosmetic */ }
  }

  demo.reach = {
    state: R, callTool, setPhase, openEditorWindow, closeEditor, panelDoc, editorDoc,
    // Switch the panel's tab as a person would (reach-results: demo.reach.tab('people')).
    tab(name) {
      const d = panelDoc(); if (!d) return false;
      const label = { start: /^Get started/, sequences: /^Sequences/, results: /^Results/, people: /^People/, connect: /^Connect/ }[name];
      const b = label && byText(d, '#head .r-tab', label);
      if (b) b.click();
      return !!b;
    },
  };

  // ── scenes ───────────────────────────────────────────────────────────────
  const scenes = demo.scenes;
  const background = (fn, name) => { (async () => { try { await fn(); } catch (e) { console.warn(`[demo] ${name}`, e); } })(); };

  scenes['reach-start'] = { title: 'Reach - the Plugins panel on Reach, not connected yet: Get started (0/4) and how it works', async run() {
    setPhase('fresh', { connected: false });
    const { mark } = marks('start');
    const doc = await openPanel();
    if (doc) { if (params.get('showall') !== '1') hideNoAccountCard(doc); mark('panel'); }
  } };

  scenes['reach-connect'] = { title: 'Reach - connect: three values typed, the key checked, connected to Pocket Notes', async run() {
    setPhase('fresh', { connected: false });
    seedStore('tab', 'connect');
    const doc = await openPanel();
    const { mark, at } = marks('connect');
    if (!doc) return;
    mark('connectTab');
    background(async () => {
      // Each stage of the real connect() takes about a second against Reach.
      R.latency.get_org_summary = 1000; R.vaultLatency = { WORKSPACE_ID: 950 }; R.latency.list_sequences = 1000;
      await at(1); mark('typeKey');
      await typeInto(doc, '#f-apiKey', CREDS.API_KEY, 40);
      await at(2.3); mark('typeWorkspace');
      await typeInto(doc, '#f-workspaceId', CREDS.WORKSPACE_ID, 75);
      await at(3.2); mark('typeSecret');
      await typeInto(doc, '#f-signingSecret', CREDS.SIGNING_SECRET, 26);
      await at(4.5);
      const go = byText(doc, 'button.r-btn', /^Connect$/);
      if (go) { go.click(); mark('connectClicked'); }
      await waitFor(() => /API key accepted/.test(textOf(doc.getElementById('body'))), 6000) && mark('keyAccepted');
      await waitFor(() => /check_circle\s*Checking workspace/.test(textOf(doc.getElementById('body'))), 6000) && mark('workspaceChecked');
      await waitFor(() => /^connected · /.test(footText(doc)), 9000) && mark('connected');
      R.latency.get_org_summary = undefined; R.latency.list_sequences = undefined; R.vaultLatency = null;
      await waitFor(() => /1\/4/.test(textOf(doc.getElementById('head'))) && /Send your app/.test(textOf(doc.getElementById('body'))), 6000) && mark('getStarted');
    }, 'reach-connect');
  } };

  scenes['reach-setup'] = { title: 'Reach - step 2: send the signup prompt to an agent, approve it, a test signup arrives; step 3 starters', async run() {
    setPhase('fresh', { connected: true });
    seedStore('tab', 'start');
    seedStore(`setup.${WS.id}`, { step: 1, starter: 'welcome', testSent: false });
    const doc = await openPanel({ ready: (d) => /Send your app/.test(textOf(d.getElementById('body'))) && /^connected · /.test(footText(d)) });
    const { mark, at } = marks('setup');
    if (!doc) return;
    mark('step2');
    const api = S.scn && S.scn.api;
    background(async () => {
      let row = null;
      R.onQueued = (r) => { row = r; mark('queued'); };
      await at(2);
      const send = byText(doc, 'button.r-btn', /Send to an agent/);
      if (send) { send.click(); mark('sendToAgent'); }
      const sel = await waitFor(() => doc.querySelector('select.r-pick-sel'), 6000);
      await at(3);
      if (sel) { sel.value = 'pocket-notes'; sel.dispatchEvent(new Event('change', { bubbles: true })); mark('projectPicked'); }
      await at(4);
      const add = await waitFor(() => byText(doc, 'button.r-btn', /Add to Orbit.s queue/), 3000);
      if (add) add.click();
      await waitFor(() => row, 5000);
      if (!row) return;
      await waitFor(() => /Waiting for your approval/.test(textOf(doc.getElementById('body'))), 6000) && mark('waitingCard');
      // The approval, in Orbit's Needs You: the queued prompt is there as "[Pocket Notes] Prompt #59 — Wire app signups to Reach",
      // pending approval. (Opening the Pipeline beside the Plugins panel would re-mount the plugin page and squeeze it to 300 px.)
      await at(5.6);
      try { if (typeof openNeedsYou === 'function') { openNeedsYou(); mark('needsYou'); } } catch { /* the approval still happens below */ }
      const nyCard = await waitFor(() => [...document.querySelectorAll('#needs-you-list article')].find((a) => new RegExp(`#${row.promptNumber}\\b`).test(a.textContent || '') && /Wire app signups/.test(a.textContent || '')), 3500);
      await at(7.6);
      const nyApprove = nyCard && [...nyCard.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Approve');
      if (nyApprove) nyApprove.click();
      await sleep(250);
      if (S.Q.find(row.queueRowId) && S.Q.find(row.queueRowId).section === 'approval') api.approve(S.Q.find(row.queueRowId));
      mark('approved');
      await at(8.3);
      const closeNy = document.querySelector('#needs-you-overlay button[aria-label="Close Needs You"]');
      if (closeNy) closeNy.click(); else if (ui().closeModals) ui().closeModals();
      await sleep(150);
      api.start(S.Q.find(row.queueRowId), { startedMinsAgo: 0.01 });
      mark('running');
      waitFor(() => /An agent is writing/.test(textOf(doc.getElementById('body'))), 9000).then((ok) => ok && mark('writingCard'));
      await at(13.6);
      api.finish(S.Q.find(row.queueRowId), 'shipped', { reportSummary: 'Signups now reach Reach: src/lib/reach.js sends each new account, signed, without blocking signup. REACH_ORG_ID, REACH_WEBHOOK_SECRET and REACH_INGEST_URL go in the deploy environment.' });
      mark('done');
      // The person signs up once in their app; Reach gets maya@lumen.dev a few seconds later.
      R.signupAt = Date.now() + 3500;
      // The panel checks for it every 5 s; at 18 s the person presses the panel's Refresh rather than wait for the next check.
      await at(18);
      if (!/It works/.test(textOf(doc.getElementById('body')))) { const rf = doc.querySelector('#head button[title="Refresh"]'); if (rf && !rf.disabled) { rf.click(); mark('refresh'); } }
      await waitFor(() => /It works\. Reach got maya@lumen\.dev/.test(textOf(doc.getElementById('body'))), 14000) && mark('itWorks');
      await sleep(2600);
      const next = byText(doc, 'button.r-btn', /^Next/);
      if (next) { next.click(); mark('next'); }
      await waitFor(() => /Welcome series/.test(textOf(doc.getElementById('body'))) && doc.querySelector('.r-starter.on'), 4000) && mark('starters');
    }, 'reach-setup');
  } };

  async function editorScene(name) {
    setPhase('drafted', { connected: true });
    seedStore('tab', 'sequences');
    const doc = await openPanel({ ready: (d) => /Welcome series/.test(textOf(d.getElementById('body'))) });
    if (!doc) return null;
    const ed = await openEditorFromPanel(doc);
    return ed ? { ed, ...marks(name) } : null;
  }

  scenes['reach-editor'] = { title: 'Reach - the pop-out sequence editor: the email, the video step, the branch, a test to yourself', async run() {
    const o = await editorScene('editor');
    if (!o) return;
    const { ed, mark, at } = o;
    mark('step1');
    background(async () => {
      await at(4); const n3 = editorNode(ed, 2); if (n3) { n3.click(); mark('step3'); }
      await waitFor(() => { const f = ed.querySelector('.r-ed-mail iframe'); return f && /Play video/.test(f.srcdoc || ''); }, 5000) && mark('videoPreview');
      await at(8); const n4 = editorNode(ed, 3); if (n4) { n4.click(); mark('step4'); }
      await at(12); const n1 = editorNode(ed, 0); if (n1) { n1.click(); mark('backToStep1'); }
      await waitFor(() => { const f = ed.querySelector('.r-ed-mail iframe'); return f && /Welcome to Pocket Notes/.test(textOf(ed.querySelector('.r-ed-mail-subj'))); }, 5000);
      await at(13.2);
      const test = byText(ed, '#ed-title button', /Send test to sam@pocketnotes\.dev/);
      if (test) { test.click(); mark('sendTest'); }
      await waitFor(() => /Test of step 1 sent/.test(textOf(ed.getElementById('ed-overlay'))), 6000) && mark('testToast');
    }, 'reach-editor');
  } };

  scenes['reach-activate'] = { title: 'Reach - Activate: who it emails, then Orbit\u2019s approval card, approved; the sequence is live', async run() {
    const o = await editorScene('activate');
    if (!o) return;
    const { ed, mark, at } = o;
    mark('editor');
    background(async () => {
      await at(1);
      const act = byText(ed, '#ed-title button', /^Activate/);
      if (act) { act.click(); mark('activateClicked'); }
      await waitFor(() => /before you activate/.test(textOf(ed.getElementById('ed-overlay'))), 4000) && mark('sheet');
      await at(4);
      const cont = byText(ed, '#ed-overlay button', /Continue to approval/);
      if (cont) { cont.click(); mark('continue'); }
      const card = await waitFor(approvalCard, 8000);
      if (!card) return;
      mark('approvalCard');
      await at(10);
      const ok = card.querySelector('.oap-btn.approve');
      if (ok) { ok.click(); mark('approved'); }
      await waitFor(() => /is active/.test(textOf(ed.getElementById('ed-overlay'))), 6000) && mark('activeToast');
    }, 'reach-activate');
  } };

  scenes['reach-results'] = { title: 'Reach - Results of the live Welcome series (counters and step funnel); People with ?tab=people', async run() {
    setPhase('live', { connected: true });
    const want = params.get('tab') === 'people' ? 'people' : 'results';
    seedStore('tab', want);
    const { mark } = marks('results');
    const doc = await openPanel({ ready: (d) => (want === 'people' ? /Maya Chen/ : /End of sequence/).test(textOf(d.getElementById('body'))) });
    if (doc) mark(want);
  } };

  // ── reach-agent: an agent session on Pocket Notes that wires, drafts and manages, with the reach_* tools ──────────────────────
  // The Sessions workspace (features/sessions.js) is the conversation: the real UI, fed the frames a Claude Code session sends. The
  // agent reaches Reach through Orbit's MCP server, where the plugin's tools are listed once a key is saved, so its tool rows carry the
  // MCP names Claude Code shows (mcp__orbit__reach_*). Every reach_* result below is what the plugin's REAL handler returned against
  // the fake Reach a moment before; reach_enroll_contact runs live, so it raises Orbit's real approval card ("requested by an agent ·
  // reach_enroll_contact") and returns only after the person answers it. Three acts; ?act=b or ?act=c starts at that act with the
  // earlier ones already in the conversation. Marks in __demo.state.reach.agentMarks.
  const SESSION_ID = 's-reach59';
  const mcp = (name) => `mcp__orbit__${name}`;
  const json = (v) => JSON.stringify(v, null, 2);
  const draftSteps = (waitDays) => WELCOME_STEPS().map((st, i) => (i === 1 ? { kind: 'wait', waitValue: waitDays, waitUnit: 'day' } : st))
    .map((st) => (st.kind === 'email' ? { kind: 'email', subject: st.subject, bodyHtml: st.bodyHtml } : st));
  scenes['reach-agent'] = { title: 'Reach - an agent session: wires the signup, drafts the series and edits it, then reports and enrolls (approval card)', async run() {
    const sa = S.agentSessions && S.agentSessions.api;
    if (!sa || !sa.define || !sa.enter) { console.warn('[demo] reach-agent: the Sessions engine is not available'); return; }
    if (demo.scenario) demo.scenario.manual = true;
    setPhase('live', { connected: true });
    const act = ['a', 'b', 'c'].includes(params.get('act')) ? params.get('act') : 'a';
    const { user, say, tool, done, readOut, hunk } = sa.dsl;
    // What the plugin's handlers return, asked up front (all read-only; the agent shows them as its tool results).
    R.ws.signup.at = Date.now() - 2500;
    const [wire, activity, senders, stats, found] = await Promise.all([
      callTool('reach_wire_signup', { tag: 'app-new-user', source: 'app-signup', language: 'node' }),
      callTool('reach_signup_activity', {}),
      callTool('reach_list_senders', {}),
      callTool('reach_sequence_stats', { sequenceId: WELCOME_ID, range: '30d' }),
      callTool('reach_find_contacts', { query: 'ana@quillbox.dev' }),
    ]);
    const prompt = `Wire this app's signup flow to Reach. Call the reach_wire_signup tool with tag "app-new-user" and source "app-signup", then follow its rules: after a new account is saved, send the person's email and first name to Reach workspace ${WS.id}, signed with REACH_WEBHOOK_SECRET from the deploy environment (never in source). Read REACH_ORG_ID and REACH_INGEST_URL from the environment too. Never make signup wait on Reach, and do not send any email from the app.`;
    const signupRaw = [
      hunk(1, 1, '', [" import { hashPassword } from './password';", " import { db } from '../db';", "+import { notifyReachNewUser } from '../lib/reach';"]),
      hunk(31, 32, 'export async function signUp(input: SignupInput) {', [
        '   const user = await db.users.insert({ email: input.email, firstName: input.firstName, passwordHash });',
        '+  // Reach: a new account gets the app-new-user tag, which starts the welcome series.',
        '+  notifyReachNewUser(user).catch(() => {}); // never blocks signup',
        '   return { user, session: await createSession(user.id) };',
      ]),
    ];
    const actA = [
      say('Getting the signup details from Reach.', 900),
      tool(mcp('reach_wire_signup'), { tag: 'app-new-user', source: 'app-signup', language: 'node' }, json(wire), { ms: 600, gap: 1100 }),
      tool('Read', { file_path: 'src/auth/signup.ts' }, readOut(58, "     1\timport { hashPassword } from './password';\n     2\timport { db } from '../db';"), { ms: 180, gap: 700 }),
      tool('Write', { file_path: 'src/lib/reach.js', content: wire.code.source }, 'File created successfully at: src/lib/reach.js', { ms: 300, gap: 700, change: { path: 'src/lib/reach.js', status: 'A', content: wire.code.source } }),
      tool('Edit', { file_path: 'src/auth/signup.ts', old_string: '  return { user, session: await createSession(user.id) };', new_string: '  // Reach: a new account gets the app-new-user tag, which starts the welcome series.\n  notifyReachNewUser(user).catch(() => {}); // never blocks signup\n  return { user, session: await createSession(user.id) };' },
        'The file src/auth/signup.ts has been updated.', { ms: 260, gap: 900, change: { path: 'src/auth/signup.ts', status: 'M', raw: signupRaw } }),
      say("Set REACH_ORG_ID, REACH_WEBHOOK_SECRET and REACH_INGEST_URL in your deploy environment. I didn't put the secret in code.", 1300),
      tool(mcp('reach_signup_activity'), {}, json(activity), { ms: 500, gap: 900 }),
      say('Newest contact: maya@lumen.dev, just now, from source app-signup. Signups are reaching Reach.', 500),
      done(),
    ];
    const drafted = { sequence: { id: WELCOME_ID, name: 'Welcome series', status: 'draft', triggerType: 'tag_added', triggerTagName: 'app-new-user', stepCount: 6, emailStepCount: 4, waitStepCount: 1, branchStepCount: 1 } };
    const actB1 = [
      say('Reading README.md and the onboarding screens first.', 900),
      tool('Read', { file_path: 'README.md' }, readOut(64, '     1\t# Pocket Notes\n     2\t\n     3\tOffline-first notes for your phone. Swipe to archive, search everything.'), { ms: 160, gap: 500 }),
      tool('Read', { file_path: 'src/screens/Onboarding.tsx' }, readOut(91, "     1\timport { View, Text } from 'react-native';"), { ms: 150, gap: 600 }),
      tool(mcp('reach_list_senders'), {}, json(senders), { ms: 400, gap: 700 }),
      tool(mcp('reach_draft_sequence'), { name: 'Welcome series', triggerType: 'tag_added', triggerTag: 'app-new-user', steps: draftSteps(1) }, json(drafted), { ms: 900, gap: 900 }),
      say('Saved "Welcome series" as a draft (4 emails, 1 branch). Nothing is sent until you activate it.', 400),
      done(),
    ];
    const actB2 = [
      say('Adding a 2 day wait before the tip.', 500),
      tool(mcp('reach_update_draft_sequence'), { sequenceId: WELCOME_ID, steps: draftSteps(2) }, json(drafted), { ms: 700, gap: 800 }),
      say('Updated the draft: wait 2 days before email 2.', 400),
      done(),
    ];
    const actC1 = [
      say('Checking the last 30 days first.', 500),
      tool(mcp('reach_sequence_stats'), { sequenceId: WELCOME_ID, range: '30d' }, json(stats), { ms: 500, gap: 800 }),
      say('164 people started it. Email 1: 80% opened, 44% clicked. 118 finished, 1 delivery failed.', 1200),
      tool(mcp('reach_find_contacts'), { query: 'ana@quillbox.dev' }, json(found), { ms: 400, gap: 800 }),
      say('Beta invite is a manual sequence, so I can enroll Ana. It will email her. OK? Orbit will also ask you.', 400),
      done(),
    ];
    const ana = (found.contacts || [])[0] || CONTACTS[2];
    const actC2 = [
      say('Enrolling Ana in Beta invite.', 500),
      tool(mcp('reach_enroll_contact'), { sequenceId: BETA_ID, contactId: ana.id, confirmed: true }, '', { gap: 600,
        run: async () => { mark('enrollCalled'); const r = await callTool('reach_enroll_contact', { sequenceId: BETA_ID, contactId: ana.id, confirmed: true }); mark('enrollReturned'); return json(r); } }),
      say('Enrolled Ana in Beta invite.', 400),
      done(),
    ];
    const B1 = 'write a welcome series for my notes app';
    const B2 = 'add a 2 day wait before the tip';
    const C1 = "how's the welcome series doing? and enroll ana@quillbox.dev in Beta invite";
    const C2 = 'yes';
    const hist = [user(prompt)];
    if (act !== 'a') hist.push(...actA);
    if (act === 'c') hist.push(user(B1), ...actB1, user(B2), ...actB2);
    const replies = act === 'a' ? [actB1, actB2, actC1, actC2] : act === 'b' ? [actB1, actB2, actC1, actC2] : [actC1, actC2];
    const s = sa.define({ id: SESSION_ID, title: '#59 · Wire app signups to Reach', agentId: 'claude-code', slug: 'pocket-notes', startedAgo: 2 * MIN, activityAgo: 0.2 * MIN,
      script: { hist, live: act === 'a' ? actA : [] }, replies, working: act === 'a', model: 'claude-sonnet-5-5', ctx: 9400, ctxLimit: 200000, base: '81c2f4e', branch: 'main' });
    const { mark, at } = marks('agent');
    const idle = () => !s.playing && !s.queue.length && s.turnState === 'idle';
    // Type a line into the session's composer and send it, as a person would.
    async function send(text) {
      const box = await waitFor(() => document.getElementById('apollo-as-composer-input'), 6000);
      if (!box) return false;
      box.focus();
      for (const ch of text) { box.value += ch; box.dispatchEvent(new Event('input', { bubbles: true })); await sleep(42); }
      await sleep(350);
      const go = document.getElementById('apollo-as-send');
      if (go && !go.disabled) go.click(); else box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return true;
    }
    await sa.enter(SESSION_ID, act === 'a' ? 1 : 0);
    mark(`act${act.toUpperCase()}`);
    background(async () => {
      if (act === 'a') {
        // The Changes pane opens on the signup edit (3 added lines) once the agent has made it.
        if (await waitFor(() => s.files.some((f) => f.path === 'src/auth/signup.ts'), 20000, 120)) {
          await sleep(700);
          try { if (typeof _sessionsWsLoadDiff === 'function') { await _sessionsWsLoadDiff(SESSION_ID, 'src/auth/signup.ts'); mark('signupDiff'); } } catch { /* cosmetic */ }
        }
        await waitFor(idle, 30000, 120); mark('wired'); await sleep(1500);
      }
      if (act !== 'c') {
        mark('actB'); await send(B1); mark('askedDraft');
        await waitFor(() => s.turnState !== 'idle', 3000);
        await waitFor(idle, 30000, 120); mark('drafted'); await sleep(1300);
        await send(B2); mark('askedWait');
        await waitFor(() => s.turnState !== 'idle', 3000);
        await waitFor(idle, 20000, 120); mark('updated'); await sleep(1600);
      }
      mark('actC'); await send(C1); mark('askedStats');
      await waitFor(() => s.turnState !== 'idle', 3000);
      await waitFor(idle, 30000, 120); mark('askedOk'); await sleep(1200);
      await send(C2); mark('saidYes');
      const card = await waitFor(approvalCard, 15000);
      if (!card) return;
      mark('approvalCard');
      await sleep(3000);
      const ok = card.querySelector('.oap-btn.approve');
      if (ok) { ok.click(); mark('approved'); }
      await waitFor(idle, 15000, 120); mark('enrolled');
    }, 'reach-agent');
  } };
})();
