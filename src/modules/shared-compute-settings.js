// Orbit #8623 — Settings › Shared computers.
// #8624 adds the owner's Shared compute panel (Pause while I'm using this PC,
// jobs running and waiting here with who sent them and on which GPU, storage
// against its limit, each person's use today from Sivants' job records, recent
// jobs) and the requester side (send a Blender job with the template's
// settings, follow its place in line and progress, cancel it, download its
// results).
// ---------------------------------------------------------------------------
// Owner: turn sharing on (native dialog), stop sharing, invite someone by email
// with a template, a daily limit and an approval choice, see who can use this
// computer, change or remove their access. Someone you share with: accept or
// decline an invite code, see computers shared with you, stop using one, and
// follow your jobs there.
//
// This page never confirms anything itself: turning sharing on, an invite,
// letting someone do more and "without asking" each open the native Orbit
// dialog, and the page only shows the request until it is answered there.
// Copy follows the spec's "UI wording" table verbatim (SHARED_COMPUTE_COPY,
// kept equal to src/compute/sharing-wording.js by tests); no visible text uses
// the words "grant", "node" or "lease".
//
// Layout: anything waiting for you, then "This computer" (sharing, the Node
// worker, pause, jobs here, storage), "People who can use this computer" with
// a folded invite form, "Other computers" (shared with you, invite code, send
// a job, your jobs) and a folded "Activity on this computer".
//
// Classic <script>: shares document scope with settings.js and builds only from
// the Settings v2 primitives (_st2PageHeader, _st2SectionLabel, _st2RowGroup,
// _st2Row, _st2Banner, _st2Disclose) and the Mobile Setup button/input
// primitives (_msButton, _msToggle, .ms-input).
// ---------------------------------------------------------------------------

var SHARED_COMPUTE_COPY = Object.freeze({
  turnOnSharing: 'Let other people run the jobs you share on this computer. Their files run in a locked-down area and can\'t see your files.',
  waitingForApproval: 'Waiting for the computer\'s owner to approve this render.',
  revokedWhileOffline: 'Access removed. Waiting for the computer to confirm the current job has stopped.',
  noSharedComputers: 'No shared computers yet. Ask someone to share a computer with you.',
  stopSharing: 'Stop sharing this computer. Jobs other people are running here will stop now. Your own jobs keep running.',
  pauseWhileUsing: "Pause while I'm using this PC",
  pauseOnDetail: 'Paused. No new job starts on this computer until you turn this off. Jobs already running finish.',
  pauseOffDetail: 'Off. Jobs start here as soon as it is their turn.',
  sendJobButton: 'Send job',
  downloadButton: 'Download results',
});

var SHARED_COMPUTE_TEMPLATE_LABELS = Object.freeze({
  'blender.render_frame@1': 'Render an image',
  'blender.render_animation@1': 'Render animations',
  'blender.bake@1': 'Bake simulations and textures',
  'blender.export_glb@1': 'Export a 3D model',
  'blender.contact_sheet@1': 'Render a contact sheet',
  'blender.scene_check@1': 'Inspect a scene and return a report',
  'blender.export_model@1': 'Export a model as FBX, USD or OBJ',
  'node.project@1': 'Run a Node project',
  'browser.test@1': 'Run a browser test',
  'blender.turntable@1': 'Render a turntable',
});

var SHARED_COMPUTE_ABILITIES = Object.freeze({
  'blender.render_frame@1': 'render images',
  'blender.render_animation@1': 'render animations',
  'blender.bake@1': 'bake simulations and textures',
  'blender.export_glb@1': 'export 3D models',
  'blender.contact_sheet@1': 'render contact sheets',
  'blender.scene_check@1': 'inspect scenes and return reports',
  'blender.export_model@1': 'export FBX, USD or OBJ models',
  'node.project@1': 'run approved project jobs',
  'blender.turntable@1': 'render turntable videos',
});

var _scState = {
  loading: false,
  data: null,
  error: '',
  busy: '',
  notice: '',
  inviteEmail: '',
  invitePreset: 'render',
  inviteHours: 4,
  inviteStanding: false,
  inviteCode: '',
  seq: 0,
  owner: null,
  sendComputer: '',
  sendTemplate: '',
  sendScene: '',
  sendValues: {},
  // Which folded parts the owner opened, so a refresh does not close them.
  inviteOpen: false,
  codeOpen: false,
  activityOpen: false,
};

function _scEsc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function _scAbilities(templates) {
  const list = Object.keys(SHARED_COMPUTE_ABILITIES).filter(key => (templates || []).indexOf(key) !== -1)
    .map(key => SHARED_COMPUTE_ABILITIES[key]);
  return list.length ? list.join(', ') : 'nothing yet';
}

function _scHours(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s % 3600 === 0) return (s / 3600) + (s === 3600 ? ' hour' : ' hours');
  if (s < 3600) return Math.round(s / 60) + ' minutes';
  return (s / 3600).toFixed(1) + ' hours';
}

/** "Share this computer with [email]. They can: …. Up to [4 hours] a day." */
function _scInviteSentence(email, templates, gpuSecondsPerDay) {
  return 'Share this computer with ' + email + '. They can: ' + _scAbilities(templates) + '. Up to ' + _scHours(gpuSecondsPerDay) + ' a day.';
}

/** "Allow future Blender jobs from [name] without asking each time" */
function _scStandingSentence(name) {
  return 'Allow future Blender jobs from ' + name + ' without asking each time';
}

function _scPresetTemplates(preset) {
  if (preset === 'node') return ['node.project@1'];
  if (preset === 'everything') return ['blender.bake@1', 'blender.contact_sheet@1', 'blender.export_glb@1', 'blender.export_model@1', 'blender.render_animation@1', 'blender.render_frame@1', 'blender.scene_check@1', 'blender.turntable@1'];
  if (preset === 'render_and_export') return ['blender.export_glb@1', 'blender.export_model@1', 'blender.render_frame@1'];
  return ['blender.render_frame@1'];
}

function _scJobSentence(job) {
  if (job && job.message) return job.message;
  if (!job) return '';
  const words = {
    submitted: 'Sending the files.', uploading: 'Sending the files.', starting: 'Starting.', running: 'Rendering.',
    packaging: 'Collecting the results.', completed: 'Done. The results are ready for 24 hours.', cancelled: 'Stopped.',
    failed: 'This job did not finish.', denied: 'The computer\'s owner did not allow this job.', expired: 'This job ran out of time.',
    cancel_pending: 'Stopping.',
  };
  return words[job.state] || '';
}

function renderSharedComputeSettings() {
  return `<div id="shared-compute-settings-panel" class="ms-tab" style="display:flex;flex-direction:column;gap:20px">
    ${_st2PageHeader('Shared computers', 'Run project jobs on your other computers or on computers people share with you.', { icon: 'devices' })}
    <div id="shared-compute-settings-body">
      ${_st2RowGroup([
        _st2Row('Loading shared computers', 'Checking this computer and the people you share with.',
          '<span class="material-symbols-rounded spin" style="font-size:18px;color:var(--color-text-muted)" aria-hidden="true">progress_activity</span>'),
      ])}
    </div>
  </div>`;
}

async function sharedComputeSettingsInit() {
  if (!document.getElementById('shared-compute-settings-panel')) return;
  await _scLoad();
}

async function _scLoad() {
  const seq = ++_scState.seq;
  _scState.loading = true;
  try {
    const [res, ownerRes] = await Promise.all([fetch('/api/compute/sharing'), fetch('/api/compute/owner').catch(() => null)]);
    const body = await res.json().catch(() => null);
    const ownerBody = ownerRes ? await ownerRes.json().catch(() => null) : null;
    if (seq !== _scState.seq) return;
    if (!res.ok || !body || body.ok === false) {
      _scState.error = (body && body.error) || 'Shared computers are not available right now.';
      _scState.data = null;
    } else {
      _scState.error = '';
      _scState.data = body;
    }
    _scState.owner = ownerBody && ownerBody.ok !== false ? ownerBody.panel || null : null;
    _scScheduleRefresh();
  } catch {
    if (seq !== _scState.seq) return;
    _scState.error = 'Shared computers are not available right now.';
  } finally {
    if (seq === _scState.seq) _scState.loading = false;
  }
  _scRender();
}

function _scRender() {
  const body = document.getElementById('shared-compute-settings-body');
  if (!body) return;
  body.innerHTML = sharedComputeSettingsBodyHtml(_scState);
}

/** The page body for a given state. Pure: builds HTML only (tests render it). */
function sharedComputeSettingsBodyHtml(state) {
  if (state.error && !state.data) return _st2Banner('Shared computers are not available', state.error, { tone: 'warning' });
  const data = state.data || {};
  const sharing = data.sharing || {};
  const shares = data.shares || { owner: [], invites: [], grantee: [] };
  const computers = data.computers || {};
  // Three groups, in the order an owner reads them: what needs you, this
  // computer (its workers, who can use it), then other computers you use.
  // Activity on this computer is folded away at the end.
  const sections = [];
  if (state.notice) sections.push(_st2Banner(state.notice, '', { tone: 'info' }));
  if (data.sharesError) {
    sections.push(_st2Banner('Sign in to share', 'Sign in to your Sivants account in Orbit to share this computer or use shared ones.', { tone: 'warning' }));
  }
  sections.push(_scPendingHtml(data.pending || []));
  sections.push(_scThisComputerHtml(sharing, state, data));
  sections.push(_scPeopleHtml(shares, sharing, state));
  sections.push(_scOtherComputersHtml(shares.grantee || [], computers, data.jobs || [], state));
  sections.push(_scActivityHtml(state.owner || null, data));
  // Each main section opens with its own heading and a divider, so the page
  // reads as separate blocks rather than one run of rows.
  return `<div class="sc-sections">${sections.filter(Boolean).join('')}</div>`;
}

/** A main section: a divider, an icon + title + one-line description, then its content. */
function _scSectionHtml(icon, title, helper, contentHtml) {
  return `<section class="sc-section">
    <div style="display:flex;align-items:center;gap:12px">
      <div style="width:32px;height:32px;border-radius:8px;background:var(--color-amber-dim);color:var(--color-amber-hi);display:flex;align-items:center;justify-content:center;flex-shrink:0">${_st2Icon(icon, { size: 18 })}</div>
      <div style="min-width:0">
        <h2 style="margin:0;font-size:15px;line-height:1.3;font-weight:700;letter-spacing:-0.1px;color:var(--color-text-hi)">${_scEsc(title)}</h2>
        ${helper ? `<p class="sr-helper" style="margin:2px 0 0">${_scEsc(helper)}</p>` : ''}
      </div>
    </div>
    ${contentHtml}
  </section>`;
}

/** Sharing, the Node worker, pause, jobs here and storage: one card for this computer. */
function _scThisComputerHtml(sharing, state, data) {
  const busy = state.busy === 'sharing';
  const rows = [];
  if (sharing.wanted) {
    rows.push(_st2Row('Sharing is on', SHARED_COMPUTE_COPY.stopSharing,
      _msButton(busy ? 'secondary is-disabled' : 'secondary', 'block', 'Stop sharing', busy ? '' : 'sharedComputeStopSharing()'), { icon: 'share' }));
  } else if (sharing.isolation) {
    rows.push(_st2Row('Turn on sharing', SHARED_COMPUTE_COPY.turnOnSharing,
      _msButton(busy ? 'tinted is-disabled' : 'tinted', 'share', 'Turn on sharing', busy ? '' : 'sharedComputeTurnOn()'), { icon: 'share' }));
  } else {
    rows.push(_st2Row('Sharing with other people is not available yet',
      'It turns on once this computer\'s locked-down Blender worker is set up and passes its test render.', '', { icon: 'lock' }));
  }
  rows.push(..._scJobsHereRows(state.owner || null, sharing));
  const workers = _scNodeWorkerRows(sharing, state, data);
  return _scSectionHtml('computer', 'This computer', 'What it runs, for you and for anyone you share it with.',
    _st2RowGroup(rows) + (workers.length ? `<div>${_st2SectionLabel('Workers')}<div style="height:8px"></div>${_st2RowGroup(workers)}</div>` : '')
      + _scApprovedProjectsHtml(sharing, state, data));
}

/** Projects approved to run here: one collapsed group, so twenty projects never fill the screen. */
function _scApprovedProjectsHtml(sharing, state, data) {
  const items = data.approvedProjects || [];
  if ((!sharing.nodeSetupAvailable && !sharing.nodeJobs) || !items.length) return '';
  const rows = items.map(item => _st2Row(item.label, item.requester + ' · ' + (item.revision === '*' ? 'Includes future updates' : 'Revision ' + item.revision.slice(0, 12)),
    _msButton('ghost', 'block', 'Forget approval', 'sharedComputeForgetProject(' + _scEsc(JSON.stringify(item.id)) + ')'), { icon: 'verified', compact: true }));
  const body = `<div style="max-height:360px;overflow-y:auto">${_st2RowGroup(rows)}</div>`;
  return `<div>${_st2Disclose('shared-compute-approved-projects', 'Approved projects', body, {
    summary: items.length === 1 ? '1 project' : `${items.length} projects`,
    open: Boolean(state.approvedOpen), onToggle: '_scState.approvedOpen = this.open',
  })}</div>`;
}

function _scNodeWorkerRows(sharing, state, data) {
  const rows = [];
  if (sharing.nodeSetupAvailable || sharing.nodeJobs) {
    const busy = state.busy === 'setup' || state.busy === 'render';
    const setup = label => _msButton(busy ? 'secondary is-disabled' : 'secondary', 'download', busy ? 'Setting up...' : label, busy ? '' : 'sharedComputeSetupNode()');
    if (sharing.nodeJobs) {
      rows.push(_st2Row('Node worker ready', 'Your other computers can send project jobs here.', '', { icon: 'check_circle' }));
      const trusted = sharing.trustOwnProjects === true;
      rows.push(_st2Row('Run project jobs from my computers without asking',
        trusted ? 'On. Jobs from your own computers start right away. Jobs from other people still ask.'
          : 'Off. The first job from each project asks you here before it runs.',
        _msToggle('sharedComputeSetOwnProjects', trusted, 'Run project jobs from my computers without asking'), { icon: trusted ? 'bolt' : 'verified_user', compact: true }));
    } else if (sharing.nodeWorkerInstalled) {
      rows.push(_st2Row('Node worker failed its test job', sharing.nodeJobsCause || 'It is installed but has not passed its test job yet.',
        setup('Set up again'), { icon: 'error', helperStyle: 'overflow-wrap:anywhere' }));
    } else {
      rows.push(_st2Row('Set up the Node worker', 'Lets your other computers send project jobs here. Needs administrator permission.', setup('Set up worker'), { icon: 'terminal' }));
    }
  }
  const worker = sharing.renderWorker;
  if (worker) {
    const busy = state.busy === 'render';
    const label = busy ? 'Checking worker…' : worker.version ? 'Update render worker' : 'Set up render worker';
    const results = [worker.blender && 'Blender ' + worker.blender, worker.unreal && 'Unreal ' + worker.unreal].filter(Boolean);
    const detail = busy ? 'Check this computer for an approval prompt. Test renders can take a few minutes.'
      : results.length ? results.join('. ') + '. Check for updates and run new test renders.'
      : 'Find Blender and Unreal Engine on this computer and test each installation. Setup needs administrator permission.';
    rows.push(_st2Row('Render worker' + (worker.version ? ' v' + worker.version : ''), detail,
      _msButton('secondary', 'download', label, state.busy ? '' : 'sharedComputeSetupRender()'), { icon: 'movie' }));
  }
  if (sharing.browserAvailable || sharing.browserWorker) {
    const enabled = sharing.browserWorker === true;
    rows.push(_st2Row('Browser test worker',
      enabled ? 'On. Your other computers can run headless browser tests and screenshot captures here. Own computers only.'
        : 'Off. Turn on to offload headless browser tests and visual captures from your other computers here.',
      _msToggle('sharedComputeSetBrowserWorker', enabled, 'Browser test worker'), { icon: 'web', compact: false }));
    if (enabled) {
      const trustBrowser = sharing.trustOwnBrowserTests === true;
      rows.push(_st2Row('Run browser tests from my computers without asking',
        trustBrowser ? 'On. Browser tests from your own computers start right away.'
          : 'Off. Each browser test asks you here before it runs.',
        _msToggle('sharedComputeSetOwnBrowserTests', trustBrowser, 'Run browser tests from my computers without asking'), { icon: trustBrowser ? 'bolt' : 'verified_user', compact: true }));
    }
  }
  return rows;
}

function _scPendingHtml(pending) {
  const waiting = pending.filter(item => item.status === 'awaiting_owner' || item.status === 'done' || item.status === 'failed');
  if (!waiting.length) return '';
  const rows = waiting.slice(0, 6).map((item) => {
    if (item.status === 'awaiting_owner') {
      return _st2Row(item.message, 'Confirm this in the Orbit dialog on this computer. Nothing changes until you do.',
        _msButton('secondary', 'open_in_new', 'Show the dialog', `sharedComputeReview(${_scEsc(JSON.stringify(item.id))})`), { icon: 'hourglass_top' });
    }
    if (item.status === 'failed') {
      return _st2Row(item.message, (item.error && item.error.message) || 'That did not go through.', '', { icon: 'error' });
    }
    const code = item.result && item.result.inviteCode;
    return _st2Row(item.message, code ? 'Send this invite code to them. It works once, for 7 days.' : 'Done.',
      code ? `<code class="ms-mono" style="font-size:12px;color:var(--color-text-hi);overflow-wrap:anywhere">${_scEsc(code)}</code>` : '',
      { icon: 'check_circle' });
  });
  return _scSectionHtml('notifications', 'Waiting for you', 'These need your answer.', _st2RowGroup(rows));
}

const _SC_HOURS = [1, 2, 4, 8, 12, 24];

/** Who can use this computer (one row each) and the folded invite form. Hidden until sharing is wanted or someone has access. */
function _scPeopleHtml(shares, sharing, state) {
  const people = (shares.owner || []).filter(share => share.status === 'active');
  const accepted = new Set(people.map(share => String(share.granteeEmail || '').toLowerCase()).filter(Boolean));
  // An invite the person already accepted is not shown twice.
  const invites = (shares.invites || []).filter(invite => !accepted.has(String(invite.email || '').toLowerCase()));
  if (!sharing.wanted && !people.length && !invites.length) return '';
  const rows = people.map((share) => {
    const terms = share.terms || {};
    const name = share.granteeEmail || 'Someone you share with';
    const id = _scEsc(JSON.stringify(share.grantId));
    const standing = terms.approvalMode === 'standing';
    const controls = `<div class="ms-action-row">
      <select class="ms-input" style="width:auto" aria-label="Daily limit for ${_scEsc(name)}" onchange="sharedComputeChangeHours(${id}, this.value)">
        ${_SC_HOURS.map(h => `<option value="${h}"${Math.round((terms.gpuSecondsPerDay || 0) / 3600) === h ? ' selected' : ''}>${h === 1 ? '1 hour' : h + ' hours'} a day</option>`).join('')}
      </select>
      <select class="ms-input" style="width:auto" aria-label="${_scEsc(_scStandingSentence(name))}" onchange="sharedComputeStanding(${id}, this.value === 'standing')">
        <option value="per_job"${standing ? '' : ' selected'}>Ask me each time</option>
        <option value="standing"${standing ? ' selected' : ''}>Start without asking</option>
      </select>
      ${_msButton('ghost', 'person_remove', 'Remove', `sharedComputeRemove(${id})`)}
    </div>`;
    return _st2Row(name, 'They can: ' + _scAbilities(terms.templates) + '.', controls, { icon: 'person' });
  });
  for (const invite of invites) {
    rows.push(_st2Row(invite.email, 'Invited. Waiting for them to accept. They can: ' + _scAbilities((invite.terms || {}).templates) + '.', '', { icon: 'mail', compact: true }));
  }
  if (!rows.length) rows.push(_st2Row('Nobody yet', 'Invite someone below.', '', { icon: 'group', compact: true }));
  return _scSectionHtml('group', 'People who can use this computer', 'Who can send jobs here, and how much they can use each day.',
    _st2RowGroup(rows) + _scInviteHtml(state, sharing, !people.length && !invites.length));
}

function _scInviteHtml(state, sharing, openByDefault) {
  if (!sharing.wanted) return '';
  const presets = (state.data && state.data.presets) || [{ id: 'render', label: 'Render images' }];
  const templates = _scPresetTemplates(state.invitePreset);
  const email = state.inviteEmail.trim();
  const preview = email ? _scInviteSentence(email, templates, state.inviteHours * 3600) : 'Type their email to see what you are sharing.';
  const busy = state.busy === 'invite';
  const standingName = email || 'them';
  const body = `<div style="display:flex;flex-direction:column;gap:10px">
    <input class="ms-input" type="email" placeholder="their@email.com" aria-label="Their email" value="${_scEsc(state.inviteEmail)}"
      oninput="sharedComputeSetInvite('email', this.value)">
    <div class="ms-action-row">
      <select class="ms-input" style="width:auto" aria-label="What they can do" onchange="sharedComputeSetInvite('preset', this.value)">
        ${presets.map(p => `<option value="${_scEsc(p.id)}"${p.id === state.invitePreset ? ' selected' : ''}>${_scEsc(p.label)}</option>`).join('')}
      </select>
      <select class="ms-input" style="width:auto" aria-label="Daily limit" onchange="sharedComputeSetInvite('hours', this.value)">
        ${_SC_HOURS.map(h => `<option value="${h}"${h === state.inviteHours ? ' selected' : ''}>Up to ${h === 1 ? '1 hour' : h + ' hours'} a day</option>`).join('')}
      </select>
    </div>
    ${_st2RowGroup([
      _st2Row(_scStandingSentence(standingName), 'Off by default. Turning it on asks you again.',
        _msToggle('sharedComputeSetInviteStanding', state.inviteStanding, _scStandingSentence(standingName)), { compact: true }),
      _st2Row(preview, 'You confirm it in the Orbit dialog, then send them the invite code.',
        _msButton(busy || !email ? 'tinted is-disabled' : 'tinted', 'send', 'Share', busy || !email ? '' : 'sharedComputeInvite()'), { compact: true }),
    ])}
  </div>`;
  return `<div>${_st2Disclose('shared-compute-invite', 'Invite someone', body, {
    open: Boolean(state.inviteOpen || openByDefault || email), onToggle: '_scState.inviteOpen = this.open',
  })}</div>`;
}

/** The requester side: computers shared with you, an invite code, sending a job and following it. */
function _scOtherComputersHtml(grants, computers, jobs, state) {
  const nodes = (computers.nodes || []).filter(entry => entry.relation === 'granted');
  const active = grants.filter(share => share.status === 'active');
  const rows = [];
  if (!active.length) {
    rows.push(_st2Row(SHARED_COMPUTE_COPY.noSharedComputers, '', '', { icon: 'devices', compact: true }));
  }
  for (const share of active) {
    const online = nodes.find(entry => entry.nodeId === share.nodeId);
    const label = share.nodeLabel || 'Shared computer';
    rows.push(_st2Row(label + (share.ownerEmail ? ' · ' + share.ownerEmail : ''),
      'You can: ' + _scAbilities((share.terms || {}).templates) + '. Up to ' + _scHours((share.terms || {}).gpuSecondsPerDay) + ' a day.',
      _msButton('ghost', 'logout', 'Stop using', `sharedComputeLeave(${_scEsc(JSON.stringify(share.grantId))})`),
      { icon: 'computer', meta: online ? (online.online ? (online.busy ? 'Online · busy' : 'Online') : 'Offline') : 'Not sharing right now' }));
  }
  const busy = state.busy === 'accept';
  const code = `<div class="ms-token-row">
      <input class="ms-input ms-mono" type="text" placeholder="Invite code" aria-label="Invite code" value="${_scEsc(state.inviteCode)}"
        oninput="sharedComputeSetInvite('code', this.value)">
      ${_msButton(busy || !state.inviteCode ? 'tinted is-disabled' : 'tinted', 'check', 'Accept', busy || !state.inviteCode ? '' : 'sharedComputeAccept()')}
      ${_msButton(busy || !state.inviteCode ? 'ghost is-disabled' : 'ghost', 'close', 'Decline', busy || !state.inviteCode ? '' : 'sharedComputeDecline()')}
    </div>`;
  return _scSectionHtml('devices', 'Other computers', 'Computers you can send jobs to, and the jobs you sent.',
    _st2RowGroup(rows)
    + _st2Disclose('shared-compute-code', 'Have an invite code?', code, {
      open: Boolean(state.codeOpen || state.inviteCode), onToggle: '_scState.codeOpen = this.open',
    })
    + _scSendJobHtml(computers, state)
    + _scJobsHtml(jobs, computers, state));}

// ── #8624: the owner's Shared compute panel ─────────────────────────────────

function _scTemplateLabel(template) {
  return SHARED_COMPUTE_TEMPLATE_LABELS[template] || 'Blender job';
}

function _scBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
  if (n < 1024 * 1024 * 1024) return Math.round(n / (1024 * 1024)) + ' MB';
  return (n / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
}

/** A plain bar, built the way _st2CoverageMeter draws its meter. */
function _scBar(used, max, label) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (used / max) * 100)) : 0;
  const color = pct >= 100 ? 'var(--color-red)' : 'var(--color-amber)';
  return `<div role="meter" aria-label="${_scEsc(label)}" aria-valuemin="0" aria-valuemax="${_scEsc(max)}" aria-valuenow="${_scEsc(used)}"
    style="width:160px;height:8px;border-radius:999px;background:var(--color-surface-muted);overflow:hidden">
    <div style="height:100%;width:${pct.toFixed(2)}%;border-radius:inherit;background:${color}"></div></div>`;
}

const SHARED_COMPUTE_STATE_WORDS = Object.freeze({
  submitted: 'Receiving the files', uploading: 'Receiving the files', awaiting_approval: 'Waiting for you to allow it',
  queued: 'Waiting for its turn', starting: 'Starting', running: 'Running', packaging: 'Collecting the results',
  cancel_pending: 'Stopping', completed: 'Done', cancelled: 'Stopped', failed: 'Did not finish', denied: 'Not allowed', expired: 'Ran out of time',
});

/**
 * Pause, jobs running or waiting here, and storage. Shown once this computer
 * takes jobs (sharing wanted or the Node worker ready) or has jobs or a pause.
 */
function _scJobsHereRows(owner, sharing) {
  const paused = Boolean(owner && owner.paused && owner.paused.on);
  const here = owner && Array.isArray(owner.jobsHere) ? owner.jobsHere : [];
  const storage = (owner && owner.storage) || {};
  const takesJobs = Boolean(sharing.wanted || sharing.nodeJobs);
  const rows = [];
  if (takesJobs || paused || here.length) {
    rows.push(_st2Row(SHARED_COMPUTE_COPY.pauseWhileUsing, paused ? SHARED_COMPUTE_COPY.pauseOnDetail : SHARED_COMPUTE_COPY.pauseOffDetail,
      _msToggle('sharedComputeSetPause', paused, SHARED_COMPUTE_COPY.pauseWhileUsing), { icon: paused ? 'pause_circle' : 'play_circle' }));
  }
  for (const job of here.slice(0, 12)) {
    const gpu = job.gpuIndex === null || job.gpuIndex === undefined ? '' : ' · GPU ' + job.gpuIndex;
    const place = job.state === 'queued' && Number.isInteger(job.ahead) ? ' · ' + job.ahead + ' ahead' : '';
    rows.push(_st2Row(_scTemplateLabel(job.template) + ' · ' + (job.requester || 'Someone you share with'),
      (SHARED_COMPUTE_STATE_WORDS[job.state] || job.state) + gpu + place, '', { icon: job.mine ? 'person' : 'group', compact: true }));
  }
  if (owner && (takesJobs || Number(storage.usedBytes) > 0)) {
    rows.push(_st2Row('Storage for shared jobs', _scBytes(storage.usedBytes) + ' of ' + _scBytes(storage.maxBytes) + ' used',
      _scBar(Number(storage.usedBytes) || 0, Number(storage.maxBytes) || 0, 'Storage for shared jobs'), { icon: 'hard_drive', compact: true }));
  }
  return rows;
}

/** Use today and recent jobs here, folded away at the end of the page. */
function _scActivityHtml(owner, data) {
  if (!owner) return '';
  const parts = [];
  if (owner.usageError && !data.sharesError) {
    parts.push(_st2RowGroup([_st2Row('Use today is not available', 'Sign in to your Sivants account in Orbit to see how much each person used.', '', { icon: 'warning', compact: true })]));
  }
  const usage = Array.isArray(owner.usage) ? owner.usage : [];
  if (usage.length) {
    parts.push(_st2SectionLabel('Use today') + _st2RowGroup(usage.map(item => (
      _st2Row(item.name, item.activeJobs + ' of ' + item.maxActiveJobs + ' jobs at once · ' + _scHours(item.gpuSecondsToday) + ' of ' + _scHours(item.gpuSecondsPerDay) + ' today',
        _scBar(Number(item.gpuSecondsToday) || 0, Number(item.gpuSecondsPerDay) || 0, 'Use today for ' + item.name), { icon: 'person', compact: true })
    ))));
  }
  const history = Array.isArray(owner.history) ? owner.history : [];
  if (history.length) {
    parts.push(_st2SectionLabel('Recent jobs here') + _st2RowGroup(history.slice(0, 10).map(job => (
      _st2Row(_scTemplateLabel(job.template) + ' · ' + (job.requester || (job.shared ? 'Someone you share with' : 'You')),
        (SHARED_COMPUTE_STATE_WORDS[job.state] || job.state) + (job.gpuSeconds ? ' · ' + _scHours(job.gpuSeconds) + ' of GPU time' : '')
          + (job.submittedAt ? ' · ' + new Date(job.submittedAt).toLocaleString() : ''), '', { icon: 'history', compact: true })
    ))));
  }
  if (!parts.length) return '';
  const summary = history.length ? `<span class="sr-chip">${history.length}${history.length === 1 ? ' recent job' : ' recent jobs'}</span>` : '';
  return `<section class="sc-section">${_st2Disclose('shared-compute-activity', 'Activity on this computer',
    `<div style="display:flex;flex-direction:column;gap:10px">${parts.join('')}</div>`,
    { summary, open: Boolean(_scState.activityOpen), onToggle: '_scState.activityOpen = this.open' })}</section>`;
}

// ── #8624: send a job to a computer you can use ──────────────────────────────

const SHARED_COMPUTE_FORMS = Object.freeze({
  'node.project@1': [{key: 'input', label: 'Job input (JSON)', type: 'text', value: '{}'}],
  'blender.render_frame@1': [
    { key: 'frame', label: 'Frame', type: 'number', min: -1048574, max: 1048574, value: 1 },
    { key: 'width', label: 'Width', type: 'number', min: 1, max: 7680, value: 1920 },
    { key: 'height', label: 'Height', type: 'number', min: 1, max: 4320, value: 1080 },
    { key: 'samples', label: 'Samples', type: 'number', min: 1, max: 4096, value: 128 },
    { key: 'engine', label: 'Engine', type: 'select', options: ['CYCLES', 'EEVEE'], value: 'CYCLES' },
    { key: 'format', label: 'Image format', type: 'select', options: ['PNG', 'EXR', 'JPEG'], value: 'PNG' },
    { key: 'camera', label: 'Camera (optional)', type: 'text', value: '' },
  ],
  'blender.render_animation@1': [
    { key: 'frame_start', label: 'First frame', type: 'number', min: 1, max: 1048574, value: 1 },
    { key: 'frame_end', label: 'Last frame', type: 'number', min: 1, max: 1048574, value: 24 },
    { key: 'frame_step', label: 'Frame step', type: 'number', min: 1, max: 1048574, value: 1 },
    { key: 'width', label: 'Width', type: 'number', min: 1, max: 7680, value: 1280 },
    { key: 'height', label: 'Height', type: 'number', min: 1, max: 4320, value: 720 },
    { key: 'samples', label: 'Samples', type: 'number', min: 1, max: 4096, value: 64 },
  ],
  'blender.bake@1': [
    { key: 'kind', label: 'Bake', type: 'select', options: ['cache', 'texture'], value: 'cache' },
    { key: 'frame_start', label: 'Simulation first frame', type: 'number', min: 1, max: 1048574, value: 1 },
    { key: 'frame_end', label: 'Simulation last frame', type: 'number', min: 1, max: 1048574, value: 120 },
    { key: 'objects', label: 'Texture meshes (comma separated)', type: 'text', value: '' },
    { key: 'bake_type', label: 'Texture pass', type: 'select', options: ['NORMAL', 'AO', 'DIFFUSE', 'COMBINED', 'EMIT', 'SHADOW'], value: 'NORMAL' },
    { key: 'resolution', label: 'Texture size (pixels)', type: 'number', min: 1, max: 4096, value: 1024 },
    { key: 'margin', label: 'Texture margin (pixels)', type: 'number', min: 0, max: 64, value: 16 },
    { key: 'selected_to_active', label: 'Bake onto last mesh only', type: 'select', options: ['no', 'yes'], value: 'no' },
  ],
  'blender.export_glb@1': [
    { key: 'objects', label: 'Objects (optional, comma separated)', type: 'text', value: '' },
    { key: 'apply_modifiers', label: 'Apply modifiers', type: 'select', options: ['yes', 'no'], value: 'yes' },
    { key: 'draco', label: 'Compress meshes (Draco)', type: 'select', options: ['no', 'yes'], value: 'no' },
    { key: 'texture_max', label: 'Largest texture', type: 'select', options: ['4096', '2048', '1024', '512'], value: '4096' },
  ],
  'blender.contact_sheet@1': [
    { key: 'source', label: 'Preview source', type: 'select', options: ['frames', 'cameras'], value: 'frames' },
    { key: 'tiles', label: 'Frames or camera names (comma separated)', type: 'text', value: '1' },
    { key: 'width', label: 'Tile width', type: 'number', min: 4, max: 1024, value: 256 },
    { key: 'height', label: 'Tile height', type: 'number', min: 4, max: 1024, value: 256 },
    { key: 'samples', label: 'Samples', type: 'number', min: 1, max: 64, value: 8 },
  ],
  'blender.scene_check@1': [
    { key: 'detail', label: 'Report detail', type: 'select', options: ['summary', 'full'], value: 'summary' },
  ],
  'blender.export_model@1': [
    { key: 'format', label: 'Model format', type: 'select', options: ['fbx', 'usd', 'obj'], value: 'fbx' },
    { key: 'objects', label: 'Objects (optional, comma separated)', type: 'text', value: '' },
    { key: 'apply_modifiers', label: 'Apply modifiers', type: 'select', options: ['yes', 'no'], value: 'yes' },
    { key: 'texture_max', label: 'Largest texture', type: 'select', options: ['4096', '2048', '1024', '512'], value: '4096' },
  ],
  'blender.turntable@1': [
    { key: 'object', label: 'Object to turn', type: 'text', value: '' },
    { key: 'frames', label: 'Frames', type: 'number', min: 2, max: 360, value: 72 },
    { key: 'width', label: 'Width', type: 'number', min: 16, max: 1920, value: 1280 },
    { key: 'height', label: 'Height', type: 'number', min: 16, max: 1080, value: 720 },
    { key: 'samples', label: 'Samples', type: 'number', min: 1, max: 512, value: 64 },
    { key: 'engine', label: 'Engine', type: 'select', options: ['CYCLES', 'EEVEE'], value: 'EEVEE' },
    { key: 'format', label: 'Output', type: 'select', options: ['MP4', 'PNG_ZIP'], value: 'MP4' },
  ],
});

function _scUsableComputers(computers) {
  return (computers.nodes || []).filter(entry => entry && entry.online !== false && Array.isArray(entry.templates) && entry.templates.length);
}

function _scFormValue(state, field) {
  const values = state.sendValues || {};
  return Object.prototype.hasOwnProperty.call(values, field.key) ? values[field.key] : field.value;
}

/** The params the chosen template accepts, from the form fields (the template validates them again). */
function sharedComputeParamsFrom(template, values, device) {
  const v = key => values[key];
  const n = key => Number(v(key));
  if (template === 'blender.contact_sheet@1') {
    const source = v('source');
    const tiles = String(v('tiles') || '').split(',').map(item => item.trim());
    return { source, [source]: source === 'frames' ? tiles.map(item => item ? Number(item) : NaN) : tiles,
      resolution: [n('width'), n('height')], samples: n('samples'), device: device || 'CPU' };
  }
  if (template === 'blender.scene_check@1') return { detail: v('detail') || 'summary' };
  if (template === 'node.project@1') return JSON.parse(v('input') || '{}');
  if (template === 'blender.render_animation@1') {
    return { frame_start: n('frame_start'), frame_end: n('frame_end'), frame_step: n('frame_step'),
      resolution: [n('width'), n('height')], samples: n('samples'), device: device || 'CPU', format: 'PNG' };
  }
  if (template === 'blender.bake@1') {
    if (v('kind') === 'cache') return { kind: 'cache', frame_start: n('frame_start'), frame_end: n('frame_end') };
    return { kind: 'texture', objects: String(v('objects') || '').split(',').map(name => name.trim()),
      bake_type: v('bake_type'), resolution: n('resolution'), margin: n('margin'), selected_to_active: v('selected_to_active') === 'yes' };
  }
  if (template === 'blender.export_glb@1' || template === 'blender.export_model@1') {
    const objects = String(v('objects') || '').split(',').map(name => name.trim()).filter(Boolean);
    return { ...(objects.length ? { objects } : {}), apply_modifiers: v('apply_modifiers') !== 'no',
      ...(template === 'blender.export_model@1' ? { format: v('format') } : { draco: v('draco') === 'yes' }), texture_max: n('texture_max') || 4096 };
  }
  if (template === 'blender.turntable@1') {
    return { object: String(v('object') || '').trim(), frames: n('frames'), resolution: [n('width'), n('height')], samples: n('samples'),
      engine: v('engine'), format: v('format'), device: device || 'CPU' };
  }
  const camera = String(v('camera') || '').trim();
  return { frame: n('frame'), resolution: [n('width'), n('height')], samples: n('samples'), engine: v('engine'), format: v('format'),
    device: device || 'CPU', ...(camera ? { camera } : {}) };
}

function _scSendJobHtml(computers, state) {
  const usable = _scUsableComputers(computers);
  if (!usable.length) return '';
  const chosen = usable.find(entry => entry.nodeId === state.sendComputer) || usable[0];
  const templates = chosen.templates.filter(template => SHARED_COMPUTE_FORMS[template]);
  const template = templates.indexOf(state.sendTemplate) !== -1 ? state.sendTemplate : templates[0];
  const fields = (SHARED_COMPUTE_FORMS[template] || []).filter(f => {
    if (template !== 'blender.bake@1' || f.key === 'kind') return true;
    const cache = (state.sendValues?.kind || 'cache') === 'cache';
    return cache === ['frame_start', 'frame_end'].includes(f.key);
  });
  const busy = state.busy === 'send';
  const ready = Boolean(String(state.sendScene || '').trim()) && !busy;
  const field = (f) => {
    const value = _scFormValue(state, f);
    const aria = _scEsc(f.label);
    const input = f.type === 'select'
      ? `<select class="ms-input" aria-label="${aria}" onchange="sharedComputeSetSend('value', ${_scEsc(JSON.stringify(f.key))}, this.value)">
          ${f.options.map(option => `<option value="${_scEsc(option)}"${String(option) === String(value) ? ' selected' : ''}>${_scEsc(option === 'PNG_ZIP' ? 'PNG frames (zip)' : option)}</option>`).join('')}
        </select>`
      : `<input class="ms-input" type="${f.type === 'number' ? 'number' : 'text'}" aria-label="${aria}" value="${_scEsc(value)}"
          ${f.type === 'number' ? `min="${f.min}" max="${f.max}"` : ''} oninput="sharedComputeSetSend('value', ${_scEsc(JSON.stringify(f.key))}, this.value)">`;
    return `<label style="display:flex;flex-direction:column;gap:4px;min-width:120px;flex:1">${_msFieldLabel(f.label, '')}${input}</label>`;
  };
  const controls = `<div style="display:flex;flex-direction:column;gap:10px;width:100%">
    <div class="ms-action-row">
      <select class="ms-input" style="width:auto" aria-label="Computer" onchange="sharedComputeSetSend('computer', null, this.value)">
        ${usable.map(entry => `<option value="${_scEsc(entry.nodeId)}"${entry.nodeId === chosen.nodeId ? ' selected' : ''}>${_scEsc(entry.label || 'Shared computer')}${entry.relation === 'granted' ? ' (shared with you)' : ''}${entry.busy ? ' · busy' : ''}</option>`).join('')}
      </select>
      <select class="ms-input" style="width:auto" aria-label="What to do" onchange="sharedComputeSetSend('template', null, this.value)">
        ${templates.map(key => `<option value="${_scEsc(key)}"${key === template ? ' selected' : ''}>${_scEsc(_scTemplateLabel(key))}</option>`).join('')}
      </select>
    </div>
    <input class="ms-input ms-mono" type="text" placeholder="${template === 'node.project@1' ? 'Full path of the project folder on this computer' : 'Full path of the .blend file on this computer'}" aria-label="${template === 'node.project@1' ? 'Project folder' : 'Scene file'}"
      value="${_scEsc(state.sendScene || '')}" oninput="sharedComputeSetSend('scene', null, this.value)">
    <div style="display:flex;flex-wrap:wrap;gap:10px">${fields.map(field).join('')}</div>
  </div>`;
  return `<div style="margin-top:6px">${_st2SectionLabel(template === 'node.project@1' ? 'Send a Node job' : 'Send a Blender job')}<div style="height:8px"></div>${_st2RowGroup([
    _st2Row('Run it on ' + (chosen.label || 'a shared computer'), template === 'node.project@1' ? 'Sends the project worker and its input to this computer.' : chosen.relation === 'granted'
      ? 'The computer\'s owner may need to allow it before it starts. The scene is sent as is and never opened here.'
      : 'Runs in the locked-down area on that computer. The scene is sent as is and never opened here.', '', { icon: 'send' }),
    `<div style="padding:12px 16px;border-bottom:1px solid var(--color-border)">${controls}</div>`,
    _st2Row('Send it', 'Shows below while it uploads, waits and runs.',
      _msButton(ready ? 'tinted' : 'tinted is-disabled', 'send', SHARED_COMPUTE_COPY.sendJobButton, ready ? 'sharedComputeSendJob()' : ''), { compact: true }),
  ])}</div>`;
}

function _scJobsHtml(jobs, computers, state) {
  const shown = jobs.filter(job => job && job.state).slice(0, 12);
  if (!shown.length) return '';
  const nameOf = id => {
    const match = ((computers && computers.nodes) || []).find(entry => entry.nodeId === id);
    return match ? (match.label || 'Shared computer') : 'another computer';
  };
  const active = ['submitted', 'uploading', 'awaiting_approval', 'queued', 'starting', 'running', 'packaging'];
  return `<div style="margin-top:6px">${_st2SectionLabel('Your jobs on other computers')}<div style="height:8px"></div>${_st2RowGroup(shown.map((job) => {
    const id = _scEsc(JSON.stringify(job.jobId));
    const controls = [];
    if (active.indexOf(job.state) !== -1) controls.push(_msButton(state && state.busy === 'cancel' ? 'ghost is-disabled' : 'ghost', 'close', 'Cancel', `sharedComputeCancelJob(${id})`));
    if (job.state === 'completed') {
      const fetched = Array.isArray(job.fetched) ? job.fetched : [];
      if (fetched.length) {
        for (const file of fetched) {
          controls.push(`<a class="ms-btn ms-btn-secondary" href="/api/compute/jobs/${encodeURIComponent(job.jobId)}/files/${encodeURIComponent(file.index)}" download="${_scEsc(file.name)}">
            <span class="material-symbols-rounded" aria-hidden="true">download</span>${_scEsc(file.name)}</a>`);
        }
      } else {
        controls.push(_msButton(state && state.busy === 'fetch' ? 'tinted is-disabled' : 'tinted', 'download', SHARED_COMPUTE_COPY.downloadButton, `sharedComputeFetchJob(${id})`));
      }
    }
    const upload = job.upload && job.upload.total ? ' · ' + Math.min(100, Math.round(((job.upload.confirmedBytes || 0) / job.upload.total) * 100)) + '% received' : '';
    return _st2Row(_scTemplateLabel(job.template) + ' on ' + nameOf(job.node), _scJobSentence(job) + (job.state === 'uploading' ? upload : ''),
      controls.length ? `<div class="ms-action-row">${controls.join('')}</div>` : '', { icon: 'movie', compact: true });
  }))}</div>`;
}

// Follow jobs while something is still moving.
let _scRefreshTimer = null;
function _scScheduleRefresh() {
  if (_scRefreshTimer) clearTimeout(_scRefreshTimer);
  _scRefreshTimer = null;
  const moving = ['submitted', 'uploading', 'awaiting_approval', 'queued', 'starting', 'running', 'packaging', 'cancel_pending'];
  const mine = ((_scState.data && _scState.data.jobs) || []).some(job => moving.indexOf(job.state) !== -1);
  const here = ((_scState.owner && _scState.owner.jobsHere) || []).length > 0;
  if (!mine && !here) return;
  _scRefreshTimer = setTimeout(() => {
    _scRefreshTimer = null;
    if (document.getElementById('shared-compute-settings-panel') && !_scState.busy) void _scLoad();
  }, 4000);
}

// ── actions ────────────────────────────────────────────────────────────────

async function _scPost(path, payload, busyKey) {
  _scState.busy = busyKey || 'action';
  _scState.notice = '';
  _scRender();
  try {
    const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload || {}) });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || body.ok === false) _scState.notice = (body && body.error) || 'That did not go through.';
    return body;
  } catch {
    _scState.notice = 'That did not go through.';
    return null;
  } finally {
    _scState.busy = '';
    await _scLoad();
  }
}

function sharedComputeSetupRender() { return _scPost('/api/compute/render-worker/setup', {}, 'render'); }

async function sharedComputeSetupNode() {
  const body = await _scPost('/api/compute/node-worker/setup', {}, 'setup');
  // A failed test job is already shown, with its cause, on the Node worker row.
  const sharing = (_scState.data && _scState.data.sharing) || {};
  if (_scState.notice && sharing.nodeWorkerInstalled && !sharing.nodeJobs) { _scState.notice = ''; _scRender(); }
  return body;
}
function sharedComputeForgetProject(id) { return _scPost('/api/compute/projects/' + encodeURIComponent(id) + '/forget', {}, 'forget'); }
function sharedComputeTurnOn() { return _scPost('/api/compute/sharing/on', {}, 'sharing'); }
function sharedComputeStopSharing() { return _scPost('/api/compute/sharing/stop', {}, 'sharing'); }
function sharedComputeReview(id) { return _scPost('/api/compute/pending/' + encodeURIComponent(id) + '/review', {}, 'review'); }
function sharedComputeRemove(id) { return _scPost('/api/compute/shares/' + encodeURIComponent(id) + '/revoke', {}, 'remove'); }
function sharedComputeLeave(id) { return _scPost('/api/compute/shares/' + encodeURIComponent(id) + '/leave', {}, 'leave'); }
function sharedComputeChangeHours(id, hours) {
  return _scPost('/api/compute/shares/' + encodeURIComponent(id) + '/change', { terms: { gpuSecondsPerDay: Math.round(Number(hours) * 3600) } }, 'change');
}
function sharedComputeStanding(id, on) {
  return _scPost('/api/compute/shares/' + encodeURIComponent(id) + '/change', { terms: { approvalMode: on ? 'standing' : 'per_job' } }, 'change');
}

function sharedComputeSetInvite(field, value) {
  if (field === 'email') _scState.inviteEmail = String(value || '');
  else if (field === 'preset') _scState.invitePreset = String(value || 'render');
  else if (field === 'hours') _scState.inviteHours = Math.max(1, Math.min(24, Number(value) || 4));
  else if (field === 'code') _scState.inviteCode = String(value || '').trim();
  if (field !== 'email' && field !== 'code') { _scRender(); return; }
  // Keep focus in the text box: update only what depends on it.
  const panel = document.getElementById('shared-compute-settings-body');
  if (!panel) return;
  const active = document.activeElement;
  const caret = active && typeof active.selectionStart === 'number' ? active.selectionStart : null;
  const label = active && active.getAttribute ? active.getAttribute('aria-label') : null;
  _scRender();
  if (label) {
    const again = panel.querySelector('[aria-label="' + label + '"]');
    if (again) { again.focus(); if (caret !== null) { try { again.setSelectionRange(caret, caret); } catch { /* email inputs */ } } }
  }
}

function sharedComputeSetInviteStanding(on) {
  _scState.inviteStanding = on === true;
  _scRender();
}

async function sharedComputeInvite() {
  const email = _scState.inviteEmail.trim();
  if (!email) return null;
  const body = await _scPost('/api/compute/shares/invite', {
    email,
    preset: _scState.invitePreset,
    terms: { gpuSecondsPerDay: _scState.inviteHours * 3600, approvalMode: _scState.inviteStanding ? 'standing' : 'per_job' },
  }, 'invite');
  if (body && body.ok) { _scState.inviteEmail = ''; _scState.inviteStanding = false; _scRender(); }
  return body;
}

async function sharedComputeAccept() {
  const body = await _scPost('/api/compute/invites/accept', { code: _scState.inviteCode }, 'accept');
  if (body && body.ok) { _scState.inviteCode = ''; _scState.notice = 'You can now use that computer.'; _scRender(); }
  return body;
}

async function sharedComputeDecline() {
  const body = await _scPost('/api/compute/invites/decline', { code: _scState.inviteCode }, 'accept');
  if (body && body.ok) { _scState.inviteCode = ''; _scState.notice = 'Invite declined.'; _scRender(); }
  return body;
}

// ── #8624 actions ──────────────────────────────────────────────────────────

function sharedComputeSetOwnProjects(on) { return _scPost('/api/compute/own-projects', { on: on === true }, 'own-projects'); }

function sharedComputeSetBrowserWorker(on) { return _scPost('/api/compute/browser-worker', { on: on === true }, 'browser-worker'); }

function sharedComputeSetOwnBrowserTests(on) { return _scPost('/api/compute/own-browser-tests', { on: on === true }, 'own-browser-tests'); }

function sharedComputeSetPause(on) { return _scPost('/api/compute/pause', { on: on === true }, 'pause'); }

function sharedComputeSetSend(field, key, value) {
  if (field === 'computer') { _scState.sendComputer = String(value || ''); _scState.sendTemplate = ''; _scState.sendValues = {}; _scRender(); return; }
  if (field === 'template') { _scState.sendTemplate = String(value || ''); _scState.sendValues = {}; _scRender(); return; }
  if (field === 'scene') _scState.sendScene = String(value || '');
  else if (field === 'value' && key) _scState.sendValues = { ..._scState.sendValues, [key]: String(value) };
  // Typing re-renders only what depends on it; keep the caret where it was.
  const panel = document.getElementById('shared-compute-settings-body');
  if (!panel) return;
  const active = document.activeElement;
  const caret = active && typeof active.selectionStart === 'number' ? active.selectionStart : null;
  const label = active && active.getAttribute ? active.getAttribute('aria-label') : null;
  _scRender();
  if (label) {
    const again = panel.querySelector('[aria-label="' + label + '"]');
    if (again) { again.focus(); if (caret !== null) { try { again.setSelectionRange(caret, caret); } catch { /* number inputs */ } } }
  }
}

async function sharedComputeSendJob() {
  const computers = (_scState.data && _scState.data.computers) || {};
  const usable = _scUsableComputers(computers);
  const chosen = usable.find(entry => entry.nodeId === _scState.sendComputer) || usable[0];
  if (!chosen) return null;
  const templates = chosen.templates.filter(template => SHARED_COMPUTE_FORMS[template]);
  const template = templates.indexOf(_scState.sendTemplate) !== -1 ? _scState.sendTemplate : templates[0];
  const values = {};
  for (const f of SHARED_COMPUTE_FORMS[template] || []) values[f.key] = _scFormValue(_scState, f);
  const gpuTypes = ['blender.render_frame@1', 'blender.render_animation@1'].includes(template) ? ['OPTIX', 'CUDA', 'HIP', 'ONEAPI'] : ['OPTIX', 'CUDA', 'HIP', 'ONEAPI', 'METAL'];
  const gpu = (chosen.devices || []).find(device => gpuTypes.indexOf(device.deviceType) !== -1);
  let params;
  try { params = sharedComputeParamsFrom(template, values, gpu ? gpu.deviceType : 'CPU'); }
  catch { _scState.notice = 'Enter valid JSON for the job input.'; _scRender(); return null; }
  const body = await _scPost('/api/compute/jobs', {
    computer: chosen.nodeId, template, [template === 'node.project@1' ? 'project' : 'scene']: String(_scState.sendScene || '').trim(), params,
  }, 'send');
  if (body && body.ok) { _scState.notice = 'Sent. Follow it under Your jobs on other computers.'; _scRender(); }
  return body;
}

function sharedComputeCancelJob(id) { return _scPost('/api/compute/jobs/' + encodeURIComponent(id) + '/cancel', {}, 'cancel'); }
function sharedComputeFetchJob(id) { return _scPost('/api/compute/jobs/' + encodeURIComponent(id) + '/fetch', {}, 'fetch'); }
