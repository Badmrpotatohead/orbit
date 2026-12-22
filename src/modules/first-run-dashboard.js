// #8655, #8657 — Keep the dashboard calm while one-time setup is active, then
// guide that same new profile through one real queue -> approval -> completion
// cycle. The guide observes Orbit's real queue and completion projections; it
// never creates, approves, or completes a row itself.
(function installFirstRunDashboard(global) {
  'use strict';

  if (global.location?.hash === '#apollo') return;

  const ACTIVE_CLASS = 'orbit-first-run-setup-active';
  const STYLE_ID = 'first-run-dashboard-style';
  const STARTING_ID = 'first-run-dashboard-starting';
  const NEXT_STEP_ID = 'first-run-mission-next-step';
  const DECISION_URL = '/api/first-run-setup/status?decisionOnly=1';
  const ACTIVE_SESSION_KEY = 'orbit.firstRunDashboard.active';
  const GUIDED_TASK_KEY = 'orbit.guidedFirstTask.v2';
  const API_KEY = Symbol.for('orbit.first-run-dashboard');
  const POLL_MS = 750;
  const THEMES = ['Space', 'Underwater', 'Candy', 'Retro arcade', 'Haunted', 'Desert'];
  function taskCopy(theme) {
    return `Using Orbit, queue a task in the Qubic project to restyle Qubic as ${theme}: colours, board, pieces and title. Keep the game rules unchanged.\n\nUse orbit_queue_prompt with guided_first_task=true, project=qubic and your own model. Change only styling and text in index.html.`;
  }


  let active = false;
  let sawActiveDecision = false;
  let decisionRequestReady = false;
  let pollTimer = null;
  let guidedPollTimer = null;
  let panelObserver = null;
  let openingPanel = false;
  let guidedTask = null;
  let gitPrerequisite = null;
  let guidedSyncInFlight = false;
  let guidedSyncQueued = false;
  let guidedProjectWindowOpened = false;

  function doc() { return global.document; }

  function sessionRead(key) {
    try { return global.sessionStorage?.getItem(key) || ''; } catch { return ''; }
  }

  function sessionWrite(key, value) {
    try {
      if (value === null) global.sessionStorage?.removeItem(key);
      else global.sessionStorage?.setItem(key, value);
    } catch { /* session continuity is optional */ }
  }

  function persistentRead() {
    try {
      const value = JSON.parse(global.localStorage?.getItem(GUIDED_TASK_KEY) || 'null');
      return value && typeof value === 'object' ? value : null;
    } catch { return null; }
  }

  function persistentWrite(value) {
    if (guidedTask?.stage === 'approval' && value.stage !== 'approval') global.closeRightPanel?.('pipeline');
    guidedTask = value;
    updateGuidedPolling();
    try { global.localStorage?.setItem(GUIDED_TASK_KEY, JSON.stringify(value)); } catch { /* persistence is best effort */ }
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  function ensureStyle() {
    const d = doc();
    if (!d || d.getElementById(STYLE_ID)) return;
    const style = d.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
body.${ACTIVE_CLASS} #coord-mode-switcher > :not(#coord-mode-btn-mc):not(#coord-mode-btn-ledger),
body.${ACTIVE_CLASS} #apollo-pill-btn,
body.${ACTIVE_CLASS} #needs-you-nav,
body.${ACTIVE_CLASS} #notification-unread-badge,
body.${ACTIVE_CLASS} #orbit-stale-data-indicator,
body.${ACTIVE_CLASS} #server-reconnecting-overlay{display:none!important}
#${STARTING_ID}{position:fixed;inset:0;z-index:8999;display:flex;align-items:center;justify-content:center;
  background:var(--theme-color-surface);color:var(--theme-color-on-surface);font-family:inherit}
.first-run-dashboard-starting-inner{display:flex;flex-direction:column;align-items:center;gap:8px;text-align:center}
.first-run-dashboard-starting-inner .material-symbols-outlined{font-size:24px;color:var(--theme-color-primary)}
.first-run-dashboard-starting-title{font-size:15px;font-weight:700;letter-spacing:-.2px}
.first-run-dashboard-starting-copy{font-size:12px;color:var(--theme-color-on-surface-variant)}
#${NEXT_STEP_ID}{position:absolute;left:50%;top:50%;translate:-50% -50%;z-index:2;width:min(440px,calc(100% - 48px));
  padding:24px;border:1px solid var(--theme-color-outline-variant);border-radius:12px;background:var(--theme-color-surface-container);
  color:var(--theme-color-on-surface);box-shadow:0 8px 24px var(--theme-longtail-348c93722b);text-align:left}
#${NEXT_STEP_ID} .first-run-next-label{font-size:10.5px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:var(--theme-color-on-surface-variant)}
#${NEXT_STEP_ID} h2{margin:8px 0 6px;font-size:18px;font-weight:700;letter-spacing:-.2px}
#${NEXT_STEP_ID} p{margin:0;color:var(--theme-color-on-surface-variant);font-size:13px;line-height:1.5}
#${NEXT_STEP_ID} .first-run-next-action{display:flex;align-items:center;gap:10px;margin-top:18px;padding:12px 14px;border-radius:10px;
  background:var(--theme-color-surface);border:1px solid var(--theme-color-outline-variant);font-size:13px;font-weight:600}
#${NEXT_STEP_ID} .first-run-next-action>span:nth-child(2){flex:1;min-width:0}
#${NEXT_STEP_ID}:has(.first-run-game){width:min(960px,calc(100% - 48px))}
.first-run-game{display:block;width:100%;height:min(57vh,600px);border:0;margin:10px 0}
.first-run-themes{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}
#${NEXT_STEP_ID} input{font:inherit;background:var(--theme-color-surface);color:inherit;border:1px solid var(--theme-color-outline-variant);border-radius:6px;padding:6px}
#${NEXT_STEP_ID} .first-run-next-followup{margin-top:8px}
#${NEXT_STEP_ID}.first-run-next-docked{position:fixed;left:50%;top:calc(var(--titlebar-height, 0px) + 8px);max-height:calc(100vh - var(--titlebar-height, 0px) - var(--taskbar-height, 0px) - 16px);overflow:auto;box-sizing:border-box;translate:-50% 0;z-index:10020;width:min(520px,calc(100% - 48px));padding:16px 18px}
#${NEXT_STEP_ID}.first-run-next-in-mission{position:relative;inset:auto;translate:none;box-sizing:border-box;width:100%;padding:16px 18px}
#${NEXT_STEP_ID} .first-run-next-top{display:flex;align-items:center;gap:12px}
#${NEXT_STEP_ID} .first-run-next-copy{min-width:0;flex:1}
#${NEXT_STEP_ID} .first-run-next-dismiss{border:0;background:transparent;color:var(--theme-color-on-surface-variant);font:inherit;font-size:12px;font-weight:700;cursor:pointer;padding:6px 8px;border-radius:8px}
#${NEXT_STEP_ID} .first-run-next-dismiss:hover{background:var(--theme-color-surface)}
.first-run-guided-highlight{outline:3px solid var(--theme-color-primary)!important;outline-offset:3px!important;position:relative;z-index:10010!important}
body.orbit-first-run-guided-task .canvas-watermark{display:none!important}
body.orbit-first-run-next-step .canvas-watermark{display:none!important}
`;
    (d.head || d.documentElement).appendChild(style);
  }

  function showStarting() {
    const d = doc();
    if (!d || d.getElementById(STARTING_ID)) return;
    const root = d.createElement('div');
    root.id = STARTING_ID;
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');
    root.innerHTML = `<div class="first-run-dashboard-starting-inner">
      <span class="material-symbols-outlined" aria-hidden="true">rocket_launch</span>
      <div class="first-run-dashboard-starting-title">Starting Orbit…</div>
      <div class="first-run-dashboard-starting-copy">Getting your local server ready.</div>
    </div>`;
    (d.body || d.documentElement).appendChild(root);
  }

  function hideStarting() { doc()?.getElementById(STARTING_ID)?.remove(); }

  function serverReady() {
    const value = String(global.state?.serverState || '').toLowerCase();
    return decisionRequestReady || value === 'online' || value === 'degraded';
  }

  async function openSetupDirectly() {
    if (!active || !serverReady() || openingPanel) return false;
    hideStarting();
    if (doc()?.getElementById('first-run-setup-panel')) return true;
    const setup = global.orbitFirstRunSetup;
    if (typeof setup?.maybeAutoOpen !== 'function') return false;
    openingPanel = true;
    try { return await setup.maybeAutoOpen(); }
    finally { openingPanel = false; }
  }

  function clearGuidedHighlights() {
    doc()?.querySelectorAll('.first-run-guided-highlight').forEach((el) => el.classList.remove('first-run-guided-highlight'));
  }

  function clearGuideCard() {
    clearGuidedHighlights();
    doc()?.getElementById(NEXT_STEP_ID)?.remove();
    doc()?.body?.classList.remove('orbit-first-run-next-step', 'orbit-first-run-guided-task');
    if (!active) global._orbitOnboardingActive = false;
  }

  function guidedDismiss() {
    if (!guidedTask || guidedTask.stage === 'dismissed') return;
    if (guidedTask.stage !== 'done') persistentWrite({ ...guidedTask, stage: 'dismissed' });
    clearGuideCard();
    offerUsageChoice();
  }

  function offerUsageChoice() {
    if (!active && ['done', 'dismissed'].includes(guidedTask?.stage)) {
      global.orbitFirstRunSetup?.showUsageChoice?.();
    }
  }

  function renderGuideCard({ label, title, copy, action = '', controls = '', followup = '', docked = false, inMission = false, dismissible = true }) {
    const d = doc();
    if (!d) return null;
    const mission = inMission && d.getElementById('first-run-mission-stack');
    const parent = mission || (docked ? d.body : d.querySelector('.canvas-zone') || d.body);
    if (!parent) return null;
    let card = d.getElementById(NEXT_STEP_ID);
    if (!card) {
      card = d.createElement('section');
      card.id = NEXT_STEP_ID;
    }
    if (card.parentElement !== parent) parent.appendChild(card);
    card.classList.toggle('first-run-next-docked', docked && !mission);
    card.classList.toggle('first-run-next-in-mission', !!mission);
    card.setAttribute('aria-labelledby', 'first-run-next-step-title');
    card.innerHTML = `<div class="first-run-next-top"><div class="first-run-next-copy">
      <div class="first-run-next-label">${escapeHtml(label)}</div>
      <h2 id="first-run-next-step-title">${escapeHtml(title)}</h2>
      <p>${escapeHtml(copy)}</p></div>
      ${dismissible ? '<button type="button" class="first-run-next-dismiss" data-first-run-dismiss>Dismiss</button><button type="button" class="first-run-next-dismiss" data-first-run-skip>Skip</button>' : ''}</div>
      ${controls}
      ${action ? `<div class="first-run-next-action"><span class="material-symbols-outlined" aria-hidden="true">arrow_forward</span><span>${escapeHtml(action)}</span>
        <button type="button" class="frs-btn frs-btn-secondary" data-first-run-copy>Copy</button></div>` : ''}
      ${followup ? `<p class="first-run-next-followup">${escapeHtml(followup)}</p>` : ''}`;
    card.querySelector('[data-first-run-skip]')?.addEventListener('click', guidedDismiss);
    card.querySelector('[data-first-run-dismiss]')?.addEventListener('click', guidedDismiss);
    card.querySelector('[data-first-run-copy]')?.addEventListener('click', async (event) => {
      const button = event.currentTarget;
      try {
        await global.navigator.clipboard.writeText(action);
        button.textContent = 'Copied';
      } catch {
        global.showToast?.('Select the question and copy it by hand.', 'error');
      }
    });
    d.body?.classList.add('orbit-first-run-next-step', 'orbit-first-run-guided-task');
    return card;
  }

  function changeStage(stage, extra = {}) {
    persistentWrite({ ...guidedTask, ...extra, stage });
    renderNextStep();
  }

  function renderNextStep() {
    const stage = guidedTask?.stage;
    const label = 'Your first Orbit task';
    const button = (id, text) => `<button type="button" class="frs-btn frs-btn-secondary" data-guide="${id}">${text}</button>`;
    if (stage === 'install') {
      renderGuideCard({ label, title: 'Getting Qubic ready', copy: 'Orbit is opening your practice game.' });
    } else if (stage === 'identity') {
      const card = renderGuideCard({ label, title: 'Set your Git identity', copy: 'Qubic needs a name and email for its first commit.',
        controls: global._onboardingGitPrerequisiteHtml(gitPrerequisite || { capability: { cause: 'identity_missing' } }, 'qubic') });
      card.querySelector('[data-onboarding-git-prerequisite]').addEventListener('first-run-git-ready', () => {
        if (guidedTask?.stage === 'identity') startGuidedTask();
      }, { once: true });
    } else if (stage === 'play' || stage === 'themed') {
      const original = stage === 'play';
      const card = renderGuideCard({ label, title: original ? 'Play a round of Qubic' : 'Your Qubic',
        docked: !original, copy: original ? 'Get four in a row, then pick a new look for the game.' : '',
        controls: `<iframe class="first-run-game" sandbox="allow-scripts" title="Play Qubic" src="${escapeHtml(global.getApiBase?.() || '')}/qubic-preview"></iframe>
          ${button('next', original ? 'Pick a theme' : 'Now try it on your own project →')}` });
      card.querySelector('[data-guide="next"]').onclick = () => {
        if (original) changeStage('theme');
        else {
          persistentWrite({ ...guidedTask, stage: 'done' });
          guidedDismiss();
          global.orbitFirstRunSetup?.addExistingFolder();
        }
      };
    } else if (stage === 'theme') {
      const card = renderGuideCard({ label, title: 'Pick a theme for Qubic', copy: 'Choose a look or write your own.',
        controls: `<div class="first-run-themes">${THEMES.map(theme => button('theme', theme)).join('')}</div>
          <form><label>Your own theme <input maxlength="80" required name="theme"></label>
          ${button('custom', 'Use theme')}</form>` });
      const choose = theme => {
        if (theme.trim()) changeStage('ask', { theme: theme.trim() });
      };
      card.querySelectorAll('[data-guide="theme"]').forEach(chip => { chip.onclick = () => choose(chip.textContent); });
      card.querySelector('[data-guide="custom"]').type = 'submit';
      card.querySelector('form').onsubmit = event => { event.preventDefault(); choose(event.target.elements.theme.value); };
    } else if (stage === 'ask') {
      renderGuideCard({ label, title: 'Ask your agent to restyle Qubic', copy: 'Open the agent you connected in setup and paste this request.',
        action: taskCopy(guidedTask.theme), followup: 'Come back here. This page updates by itself. Orbit will hold it for your approval.' });
    } else if (stage === 'failed') {
      const card = renderGuideCard({ label, title: guidedTask.failure, copy: 'Try again or skip this task.', controls: button('retry', 'Retry') });
      card.querySelector('[data-guide="retry"]').onclick = () => {
        if (!guidedTask.theme) startGuidedTask();
        else changeStage('ask', { baselineIds: [...guidedTask.baselineIds, String(guidedTask.queueRowId)], queueRowId: null, promptNumber: null, approvalObserved: false });
      };
    } else if (stage === 'approval') showApprovalStage();
    else if (stage === 'running') showRunningStage();
    else if (stage === 'ready') openCompletionRecord();
  }

  function queueItems(payload) {
    return Array.isArray(payload) ? payload : (payload?.items || payload?.entries || payload?.data || []);
  }

  function completionItems(payload) {
    return Array.isArray(payload) ? payload : (payload?.entries || payload?.data || payload?.completions || []);
  }

  async function readJson(url) {
    const response = await global.fetch(url, { headers: { Accept: 'application/json' } });
    if (!response?.ok) return null;
    return response.json();
  }

  function isQubicTask(item) {
    if (!item || String(item.project || item.slug || '') !== String(guidedTask?.projectSlug || '')) return false;
    const id = String(item.queueRowId ?? item.id ?? '');
    if (!id || guidedTask?.baselineIds?.includes(id)) return false;
    return item.metadata?.guidedFirstTask === true;
  }

  function findQueueCard(rowId) {
    return [...(doc()?.querySelectorAll('[data-queue-row-id]') || [])]
      .find((el) => String(el.getAttribute('data-queue-row-id')) === String(rowId) && el.classList.contains('rp-pipeline-card')) || null;
  }

  function findApproveButton(rowId) {
    return findQueueCard(rowId)?.querySelector('button[id^="approve-btn-"]:not(:disabled)') || null;
  }

  function showApprovalStage() {
    global._orbitOnboardingActive = true;
    global.openPipelinePanel?.();
    clearGuidedHighlights();
    const button = findApproveButton(guidedTask.queueRowId);
    const card = findQueueCard(guidedTask.queueRowId);
    (button || card)?.classList.add('first-run-guided-highlight');
    (button || card)?.scrollIntoView?.({ block: 'center', behavior: 'auto' });
    renderGuideCard({
      label: 'Task queued',
      title: `#${guidedTask.promptNumber || guidedTask.queueRowId} arrived in Orbit`,
      copy: 'Review the real queue entry, then choose Approve to let it run.',
      docked: true,
      inMission: true,
    });
  }

  function showRunningStage() {
    clearGuidedHighlights();
    renderGuideCard({
      label: 'Approved',
      title: 'Orbit is running your task',
      copy: 'The task only started after your approval. Its finished result will appear in Completions.',
      docked: true,
    });
  }

  function completionCardId() {
    const project = String(guidedTask?.projectSlug || 'project').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
    return `comp-${project}-q${guidedTask.queueRowId}`;
  }

  function openCompletionRecord() {
    const d = doc();
    if (!guidedProjectWindowOpened) {
      guidedProjectWindowOpened = true;
      global.openWindow?.('project-detail', { project: guidedTask.projectSlug, label: guidedTask.projectName || guidedTask.projectSlug });
    }
    const win = global.state?.windows?.find((candidate) => candidate.tabs?.some((tab) => tab.type === 'project-detail' && tab.project === guidedTask.projectSlug));
    const tabIndex = win?.tabs?.findIndex((tab) => tab.type === 'project-detail' && tab.project === guidedTask.projectSlug) ?? -1;
    if (win && tabIndex >= 0) {
      win.activeTab = tabIndex;
      global.ensurePdTabs?.(win.tabs[tabIndex]);
      global.switchPdInnerTab?.(win.id, 'completions_1');
    }
    clearGuidedHighlights();
    const record = d?.querySelector(`[data-comp-id="${completionCardId()}"]`);
    record?.classList.add('first-run-guided-highlight');
    record?.scrollIntoView?.({ block: 'center', behavior: 'auto' });
    const guide = renderGuideCard({
      controls: '<button type="button" class="frs-btn frs-btn-secondary" data-guide="replay">Play your Qubic</button>',
      label: 'Task complete',
      title: `#${guidedTask.promptNumber || guidedTask.queueRowId} is in Completions`,
      copy: 'This is your permanent record.',
      docked: true,
      dismissible: true,
    });
    guide.querySelector('[data-guide="replay"]').onclick = () => {
      clearGuidedHighlights();
      changeStage('themed');
    };
  }

  function completionMatches(item) {
    const rowId = item?.queueRowId ?? item?.queue_row_id;
    const number = item?.number ?? item?.promptNumber ?? item?.prompt_number;
    if (rowId != null) return String(rowId) === String(guidedTask.queueRowId);
    return number != null && String(number) === String(guidedTask.promptNumber);
  }

  async function startGuidedTask() {
    persistentWrite({ stage: 'install', projectSlug: 'qubic', projectName: 'Qubic', baselineIds: [] });
    const installing = guidedTask;
    global._orbitOnboardingActive = true;
    renderNextStep();
    let operation = 'install Qubic';
    try {
      const res = await global.fetch('/api/onboarding/install-qubic', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hiddenUntilBuilt: false, firstTask: true }) });
      const result = await res.json();
      if (guidedTask !== installing) return;
      if (result.capability?.cause === 'identity_missing') {
        gitPrerequisite = result;
        changeStage('identity');
        return;
      }
      if (!res.ok || !result.success) {
        const installReasons = {
          'qubic-folder-already-in-use': 'The Qubic folder is already in use.',
          'gated-until-qubic-create-affirmative': 'Complete the Qubic creation step in onboarding first.',
        };
        const reason = installReasons[result.reason] || result.capability?.message || result.setup?.message || result.error || result.reason?.replace(/-/g, ' ');
        throw new Error(reason || ('Installer returned ' + res.status));
      }
      operation = 'read the queue after installing Qubic';
      const workspace = global.OrbitSelectedWorkspace?.capture();
      let rows;
      try { rows = await readJson('/queue/all'); }
      catch (error) {
        if (error.name !== 'AbortError' || guidedTask !== installing) throw error;
        if (workspace && !global.OrbitSelectedWorkspace.isCurrent(workspace)) throw error;
        rows = await readJson('/queue/all');
      }
      if (!rows) throw new Error('Queue unavailable');
      if (guidedTask === installing) changeStage('play', { baselineIds: queueItems(rows).filter(row => row.project === 'qubic').map(row => String(row.queueRowId ?? row.id)) });
    } catch (error) {
      if (guidedTask === installing) changeStage('failed', { failure: 'Could not ' + operation + '. ' + error.message });
    }
  }

  async function syncGuidedTask() {
    if (!['ask', 'approval', 'running', 'ready'].includes(guidedTask?.stage)) return;
    if (guidedTask.stage === 'ready') {
      doc()?.querySelector(`[data-comp-id="${completionCardId()}"]`)?.classList.add('first-run-guided-highlight');
      return;
    }
    const previous = guidedTask;
    const queue = queueItems(await readJson('/queue/all'));
    if (previous !== guidedTask) return;
    const item = guidedTask.queueRowId
      ? queue.find((row) => row.project === 'qubic' && String(row.queueRowId ?? row.id) === String(guidedTask.queueRowId))
      : queue.find(isQubicTask);
    if (guidedTask.stage === 'ask' && item) {
      persistentWrite({ ...guidedTask, stage: 'approval', queueRowId: item.queueRowId ?? item.id, promptNumber: item.promptNumber ?? item.prompt_number ?? null });
    }
    if (item && ['failed', 'failed_setup', 'launch_failed', 'partial', 'evidence_incomplete', 'evidence_conflict', 'guard_dead', 'cancelled', 'canceled', 'rejected', 'superseded', 'timeout'].includes(item.status)) {
      clearGuidedHighlights();
      changeStage('failed', { failure: 'Your Qubic task did not finish.' });
      return;
    }
    if (guidedTask.stage === 'approval') {
      if ((guidedTask.approvalObserved || item?.preApproved === true) && item && !['pending_approval', 'pending_review'].includes(String(item.status || '').toLowerCase())) {
        persistentWrite({ ...guidedTask, stage: 'running' });
      } else showApprovalStage();
    }
    if (guidedTask.stage === 'running') {
      showRunningStage();
      const running = guidedTask;
      const completions = completionItems(await readJson(`/completions/${encodeURIComponent(guidedTask.projectSlug)}?count=20&firstPaint=1`));
      if (running !== guidedTask) return;
      const completion = completions.find(completionMatches);
      if (completion && /^(?:✅\s*)?shipped\b/i.test(completion.status)) changeStage('ready');
      else if (completion && /failed|partial|cancelled|skipped/i.test(completion.status)) {
        clearGuidedHighlights();
        changeStage('failed', { failure: 'Your Qubic changes did not ship.' });
      }
    }
  }

  // A completion projection can arrive after the final queue event. Only poll
  // while the guide is waiting on the agent, the approval or the ledger.
  function updateGuidedPolling() {
    const waiting = ['ask', 'approval', 'running'].includes(guidedTask?.stage);
    if (waiting && !guidedPollTimer) guidedPollTimer = global.setInterval(scheduleGuidedSync, 5000);
    else if (!waiting && guidedPollTimer) {
      global.clearInterval(guidedPollTimer);
      guidedPollTimer = null;
    }
  }

  function scheduleGuidedSync() {
    if (!['ask', 'approval', 'running', 'ready'].includes(guidedTask?.stage)) return;
    if (guidedSyncInFlight) { guidedSyncQueued = true; return; }
    guidedSyncInFlight = true;
    Promise.resolve(syncGuidedTask()).catch(() => {}).finally(() => {
      guidedSyncInFlight = false;
      if (guidedSyncQueued) { guidedSyncQueued = false; scheduleGuidedSync(); }
    });
  }

  function activate() {
    sawActiveDecision = true;
    active = true;
    sessionWrite(ACTIVE_SESSION_KEY, '1');
    ensureStyle();
    doc()?.body?.classList.add(ACTIVE_CLASS);
    schedulePoll();
    if (serverReady()) openSetupDirectly().catch(() => {});
    else showStarting();
  }

  function restoreGuidedTask(saved) {
    // Preserve the object identity used by in-flight install and queue reads.
    if (JSON.stringify(saved) === JSON.stringify(guidedTask)) return;
    if (guidedTask?.stage === 'approval' && saved?.stage !== 'approval') global.closeRightPanel?.('pipeline');
    guidedTask = saved;
    updateGuidedPolling();
    if (!saved || ['dismissed', 'done'].includes(saved.stage)) {
      clearGuideCard();
    } else {
      global._orbitOnboardingActive = true;
      clearGuidedHighlights();
      renderNextStep();
      scheduleGuidedSync();
    }
  }

  function onGuideStorage(event) {
    if (event.storageArea === global.localStorage && (event.key === GUIDED_TASK_KEY || event.key === null)) {
      restoreGuidedTask(persistentRead());
      offerUsageChoice();
    }
  }

  function deactivate(status) {
    const justFinished = status === 'finished' && (sawActiveDecision || sessionRead(ACTIVE_SESSION_KEY) === '1');
    active = false;
    sawActiveDecision = false;
    if (pollTimer) global.clearInterval(pollTimer);
    pollTimer = null;
    sessionWrite(ACTIVE_SESSION_KEY, null);
    hideStarting();
    doc()?.body?.classList.remove(ACTIVE_CLASS);
    const saved = persistentRead();
    if (saved) {
      restoreGuidedTask(saved);
      offerUsageChoice();
    }
    else if (justFinished && !guidedTask) startGuidedTask().catch(() => {});
  }

  async function readDecision() {
    try {
      const response = await global.fetch(DECISION_URL, { headers: { Accept: 'application/json' } });
      if (!response?.ok) throw new Error('setup decision unavailable');
      const body = await response.json();
      decisionRequestReady = true;
      const decision = body?.decision || {};
      if (decision.show === true) activate();
      else if (active || sawActiveDecision || sessionRead(ACTIVE_SESSION_KEY) === '1') deactivate(decision.status || null);
      return decision;
    } catch {
      decisionRequestReady = false;
      if (active || sessionRead(ACTIVE_SESSION_KEY) === '1') {
        active = true;
        ensureStyle();
        doc()?.body?.classList.add(ACTIVE_CLASS);
        showStarting();
      }
      return null;
    }
  }

  function schedulePoll() {
    if (pollTimer) return;
    pollTimer = global.setInterval(() => {
      readDecision().then(() => {
        if (active && serverReady()) openSetupDirectly().catch(() => {});
      });
    }, POLL_MS);
  }

  function watchForSetupPanel() {
    const d = doc();
    if (!d?.body || panelObserver || typeof global.MutationObserver !== 'function') return;
    panelObserver = new global.MutationObserver((records) => {
      const panelAdded = records.some((record) => [...record.addedNodes].some((node) =>
        node?.id === 'first-run-setup-panel' || node?.querySelector?.('#first-run-setup-panel')));
      // The panel also has a manual reopen path for finished users. Re-read the
      // server-owned decision before changing any chrome so that path is untouched.
      if (panelAdded) readDecision().catch(() => {});
      const guidedSurfaceChanged = records.some((record) => {
        if (record.target?.closest?.(`#${NEXT_STEP_ID}`)) return false;
        return [...record.addedNodes, ...record.removedNodes].some((node) =>
          node?.matches?.('[data-queue-row-id],[data-comp-id]')
          || node?.querySelector?.('[data-queue-row-id],[data-comp-id]'));
      });
      if (guidedTask && guidedSurfaceChanged) scheduleGuidedSync();
    });
    panelObserver.observe(d.body, { childList: true, subtree: true });
  }

  async function init() {
    ensureStyle();
    global.addEventListener?.('storage', onGuideStorage);
    const saved = persistentRead();
    if (saved?.stage === 'install') startGuidedTask();
    else restoreGuidedTask(saved);
    watchForSetupPanel();
    doc()?.addEventListener('click', (event) => {
      if (guidedTask?.stage !== 'approval') return;
      const button = findApproveButton(guidedTask.queueRowId);
      if (!button?.contains(event.target)) return;
      persistentWrite({ ...guidedTask, approvalObserved: true });
      scheduleGuidedSync();
    }, true);
    global.addEventListener?.('focus', scheduleGuidedSync);
    await readDecision();
    offerUsageChoice();
  }

  global[API_KEY] = Object.freeze({
    init,
    readDecision,
    isActive: () => active,
    renderNextStep,
    syncGuidedTask,
    scheduleGuidedSync,
    queueFailed(project) {
      if (guidedTask?.stage !== 'ask' || guidedTask.projectSlug !== project) return;
      changeStage('failed', { failure: 'Your task did not reach the queue.' });
    },
    dismissGuidedTask: guidedDismiss,
    taskCopy,
    _stop() {
      global.removeEventListener?.('storage', onGuideStorage);
      global.removeEventListener?.('focus', scheduleGuidedSync);
      if (guidedPollTimer) global.clearInterval(guidedPollTimer);
      guidedPollTimer = null;
      if (pollTimer) global.clearInterval(pollTimer);
      pollTimer = null;
      panelObserver?.disconnect();
      panelObserver = null;
    },
  });

  if (global.document && global.__ORBIT_FIRST_RUN_DASHBOARD_NO_AUTO_INIT__ !== true) {
    if (global.document.readyState === 'loading') global.document.addEventListener('DOMContentLoaded', init, { once: true });
    else init();
  }
})(typeof window !== 'undefined' ? window : globalThis);
