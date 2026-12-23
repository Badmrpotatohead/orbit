// First-run setup uses the local setup check, configuration writer and MCP scorecard.
(function installFirstRunSetup(global) {
  'use strict';

  const ROOT_ID = 'first-run-setup-panel';
  const STYLE_ID = 'first-run-setup-style';
  const TASKBAR_BUTTON_ID = 'first-run-setup-taskbar-link';
  const STATUS_URL = '/api/first-run-setup/status';
  const STEP_IDS = Object.freeze(['server', 'agents', 'repo', 'prove']);
  const SERVER_CHECK_IDS = Object.freeze(['server', 'mcp-endpoint', 'config']);
  const AGENT_ROWS = Object.freeze([
    Object.freeze({ key: 'claude', label: 'Claude Code' }),
    Object.freeze({ key: 'codex', label: 'Codex' }),
    Object.freeze({ key: 'gemini', label: 'Gemini' }),
  ]);
  const SERVER_WORDS = Object.freeze({
    server: "Orbit's server is not answering.",
    'mcp-endpoint': 'The address your agents use to reach Orbit is not answering.',
    config: "Orbit's settings file is missing or could not be read.",
  });

  const state = {
    open: false,
    source: null,
    loading: false,
    loadError: '',
    status: null,
    selectedAgent: null,
    proofSession: null,
    connecting: false,
    connect: null,
    connectError: '',
    selectedProject: null,
    copied: false,
    startedAt: null,
    saving: false,
    projectWatch: null,
    lastProjectKey: '',
  };
  const historyUrl = (slug) => `/api/projects/${encodeURIComponent(slug)}/git-history-import`;

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function doc() { return global.document; }

  function toast(message, type) {
    try { if (typeof global.showToast === 'function') global.showToast(message, type || 'info'); } catch { /* optional */ }
  }

  // ── data ──────────────────────────────────────────────────────────────
  async function fetchStatus({ decisionOnly = false } = {}) {
    const res = await global.fetch(decisionOnly ? `${STATUS_URL}?decisionOnly=1` : STATUS_URL, { headers: { Accept: 'application/json' } });
    if (!res || !res.ok) throw new Error(`The setup check answered ${res ? res.status : 'nothing'}.`);
    return res.json();
  }

  // ── #8588 anonymous usage sharing (own local state, not config) ───────
  let usageChoiceRequested = false;
  async function showUsageChoice() {
    if (state.open || usageChoiceRequested) return;
    usageChoiceRequested = true;
    ensureStyle();
    try {
      const res = await global.fetch('/api/usage-sharing/prompt', { method: 'POST' });
      if (!res.ok) throw new Error('Unavailable');
      if (!(await res.json()).show) return;
      const prompt = doc().createElement('aside');
      prompt.className = 'frs-usage';
      prompt.dataset.frsUsage = 'ask';
      prompt.setAttribute('aria-label', 'Anonymous tool usage');
      prompt.innerHTML = `<h3>Help improve Orbit: share anonymous tool usage?</h3>
      <p>If you say yes, Orbit sends which Orbit tools your agents call, whether each call worked and roughly how long it took, under a random ID made on this computer. It never sends your account, email, project names, file paths, prompts or anything an agent typed. It is off unless you choose yes, and you can change it any time in Settings.</p>
      <div class="frs-actions"><button type="button" class="frs-btn frs-btn-secondary" data-frs-action="usage-yes">Yes, share</button>
      <button type="button" class="frs-btn frs-btn-secondary" data-frs-action="usage-no">No thanks</button></div>`;
      prompt.addEventListener('click', async (event) => {
        const button = event.target.closest('[data-frs-action]');
        if (!button || button.disabled) return;
        const buttons = prompt.querySelectorAll('button');
        buttons.forEach((item) => { item.disabled = true; });
        try {
          const answer = await global.fetch('/api/usage-sharing', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: button.dataset.frsAction === 'usage-yes' }),
          });
          if (!answer.ok) throw new Error('Save failed');
          prompt.remove();
        } catch {
          buttons.forEach((item) => { item.disabled = false; });
          toast("Orbit couldn't save that choice. Try again or change it in Settings.", 'error');
        }
      });
      doc().body.appendChild(prompt);
    } catch {
      usageChoiceRequested = false;
    }
  }

  async function refreshProof() {
    const session = state.proofSession;
    if (!state.open || !session || session.pending || !stepDone('agents') || !stepDone('repo')) return;
    if (session.call?.result !== 'ok') {
      session.pending = true;
      try {
        const res = await global.fetch(`${STATUS_URL}?proofSince=${encodeURIComponent(session.openedAt)}&proofAgent=${state.selectedAgent}`);
        if (!res.ok) return;
        const { call } = await res.json();
        if (session !== state.proofSession || !state.open) return;
        if (call && call.result !== session.call?.result) {
          session.call = call;
          render();
        }
      } catch { /* the next poll retries */ }
      finally { session.pending = false; }
    }
  }

  async function recheck() {
    const session = state.proofSession;
    state.loading = true;
    state.loadError = '';
    render();
    try {
      const status = await fetchStatus();
      if (session === state.proofSession) state.status = status;
    } catch (err) {
      if (session === state.proofSession) {
        state.status = null;
        state.loadError = String(err?.message || 'The setup check could not be reached.');
      }
    } finally {
      if (session === state.proofSession) { state.loading = false; render(); }
    }
    return state.status;
  }

  function liveProjects() {
    // The dashboard keeps its project list current over SSE; prefer it, so a
    // project added in a wizard shows up here without another full check.
    const live = Array.isArray(global.state?.statuses) ? global.state.statuses : null;
    if (live && live.length) {
      return live.filter((p) => p && p.slug).map((p) => ({ slug: String(p.slug), name: String(p.name || p.slug), path: p.repositoryPath || p.path || null }));
    }
    return Array.isArray(state.status?.projects) ? state.status.projects : [];
  }

  function selectedProject() {
    const projects = liveProjects();
    return projects.find((p) => p.slug === state.selectedProject) || projects[0] || null;
  }

  function exampleQuestion() {
    return 'Using Orbit, list my projects and the folder each one is in.';
  }

  // ── step states ───────────────────────────────────────────────────────
  function serverChecks() {
    const checks = Array.isArray(state.status?.server) ? state.status.server : [];
    return SERVER_CHECK_IDS.map((id) => checks.find((c) => c.id === id)).filter(Boolean);
  }

  function agentRows() {
    const fromStatus = Array.isArray(state.status?.agents) ? state.status.agents : [];
    const fromConnect = Array.isArray(state.connect?.agents) ? state.connect.agents : [];
    return AGENT_ROWS.map((row) => ({
      ...row,
      status: fromStatus.find((a) => a.key === row.key) || null,
      result: fromConnect.find((a) => a.key === row.key) || null,
    }));
  }

  function stepDone(id) {
    if (!state.status) return false;
    if (id === 'server') {
      const checks = serverChecks();
      return checks.length === SERVER_CHECK_IDS.length && checks.every((c) => c.status === 'ok');
    }
    if (id === 'agents') return agentRows().some((row) => row.key === state.selectedAgent && agentConnected(row));
    if (id === 'repo') return liveProjects().length > 0;
    if (id === 'prove') return Boolean(state.proofSession?.call?.projectName) && stepDone('agents') && stepDone('repo');
    return false;
  }

  // ── flag (existing PATCH /api/settings) ───────────────────────────────
  async function saveRecord(status) {
    const now = new Date().toISOString();
    const startedAt = state.startedAt || now;
    state.startedAt = startedAt;
    const record = status === 'started' ? { status, startedAt } : { status, startedAt, endedAt: now };
    state.saving = true;
    try {
      const res = await global.fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firstRunSetup: record }),
      });
      if (!res || !res.ok) throw new Error(`Settings answered ${res ? res.status : 'nothing'}`);
      return true;
    } catch (err) {
      console.warn('[first-run-setup] could not save the setup flag', err);
      if (status !== 'started') toast("Orbit couldn't save that setup is finished. It may open again next time.", 'error');
      return false;
    } finally {
      state.saving = false;
    }
  }

  // ── actions ───────────────────────────────────────────────────────────
  async function connectAgents(agent) {
    const row = agentRows().find((item) => item.key === agent);
    if (!row || !row.status || row.status.installed === false || state.connecting || state.loading) return null;
    state.selectedAgent = agent;
    state.proofSession = { openedAt: new Date().toISOString(), call: null, pending: false };
    state.connect = null;
    state.connectError = '';
    if (row.status.connected) { render(); return null; }
    const bridge = global.orbit?.firstRunSetup?.connectAgents;
    if (typeof bridge !== 'function') {
      state.connectError = 'Connecting from here needs the Orbit desktop app. In a terminal on this computer, run: orbit connect';
      render();
      return null;
    }
    state.connecting = true;
    render();
    try {
      const summary = await bridge(agent);
      state.connect = summary && typeof summary === 'object' ? summary : null;
      if (!state.connect) state.connectError = 'Orbit did not report what it connected.';
    } catch (err) {
      state.connectError = String(err?.message || 'Connecting failed.');
    } finally {
      state.connecting = false;
    }
    await recheck();
    return state.connect;
  }

  function addExistingFolder() {
    if (typeof global.openProjectImportWizard === 'function') { global.openProjectImportWizard(); return true; }
    toast('The Import Project window is not available here.', 'error');
    return false;
  }

  function startNewProject() {
    if (typeof global.openWindow === 'function') { global.openWindow('new-project-wizard', { label: 'New Project' }); return true; }
    toast('The New Project window is not available here.', 'error');
    return false;
  }

  function selectProject(slug) {
    state.selectedProject = String(slug || '') || null;
    state.copied = false;
    render();
  }

  // ── #8560 git history import ──────────────────────────────────────────
  async function requestHistory(slug, start = false) {
    if (!slug || typeof global.fetch !== 'function') return null;
    try {
      const res = await global.fetch(historyUrl(slug), start ? {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: '{}',
      } : { headers: { Accept: 'application/json' } });
      const body = await res.json();
      if (res.ok && body && body.ok !== false) return body;
    } catch { /* report the failed request below */ }
    return start ? { status: 'error', text: 'History import could not start. Try again in a moment.' } : { status: 'unavailable' };
  }

  // Called by the Import Project wizard (dashboard.html) after it adds projects.
  function startHistoryForImportResults(results) {
    const started = [];
    for (const result of Array.isArray(results) ? results : []) {
      if (result?.ok === true && result.slug && result.setup?.role !== 'build-only') {
        started.push(result.slug);
        requestHistory(String(result.slug), true).catch(() => {});
      }
    }
    return started;
  }

  async function copyQuestion() {
    const text = exampleQuestion();
    try {
      await global.navigator.clipboard.writeText(text);
      state.copied = true;
    } catch {
      state.copied = false;
      toast('Copy did not work here. Select the question and copy it by hand.', 'error');
    }
    render();
    return text;
  }

  // ── open / close ──────────────────────────────────────────────────────
  function watchProjects() {
    stopWatchingProjects();
    state.lastProjectKey = liveProjects().map((p) => p.slug).join('|');
    state.projectWatch = global.setInterval(async () => {
      const key = liveProjects().map((p) => p.slug).join('|');
      if (key !== state.lastProjectKey) {
        state.lastProjectKey = key;
        render();
      }
      await refreshProof();
    }, 2000);
  }

  function stopWatchingProjects() {
    if (state.projectWatch) global.clearInterval(state.projectWatch);
    state.projectWatch = null;
  }

  async function open({ source = 'reopen', status = null } = {}) {
    if (state.open) return true;
    state.proofSession = { openedAt: new Date().toISOString(), call: null, pending: false };
    state.selectedAgent = null;
    state.status = null;
    state.connect = null;
    state.connectError = '';
    state.open = true;
    state.source = source;
    state.copied = false;
    ensureStyle();
    render();
    watchProjects();
    if (status) { state.status = status; render(); } else await recheck();
    return true;
  }

  function close() {
    state.open = false;
    state.proofSession = null;
    stopWatchingProjects();
    doc()?.getElementById(ROOT_ID)?.remove();
  }

  async function skip() {
    close();
    await saveRecord('skipped');
  }

  async function finish() {
    if (!state.open || !STEP_IDS.every(stepDone)) return;
    close();
    await saveRecord('finished');
  }

  /**
   * Called by the sign-in overlay (dashboard.html) right after a first-time
   * sign-in. Takes over from the Orbit guide: opens the panel when the server
   * says this person should see it, otherwise calls `fallback`.
   */
  // #8637 — this read lands right after sign-in, while the selected workspace
  // settles; that layer aborts requests in flight across the change
  // ("Workspace changed while the request was in flight"). On a scratch
  // first run one abort arrived ~130 ms after the overlay closed and sent the
  // new user to the old guide instead of this panel. It is a read: ask again.
  const DECISION_ATTEMPTS = 3;
  const DECISION_RETRY_MS = 500;

  async function fetchDecisionAfterSignIn() {
    for (let attempt = 1; ; attempt += 1) {
      try { return await fetchStatus({ decisionOnly: true }); } catch {
        if (attempt >= DECISION_ATTEMPTS) return null;
        await new Promise((resolve) => global.setTimeout(resolve, DECISION_RETRY_MS));
      }
    }
  }

  function openAfterFirstSignIn({ fallback } = {}) {
    const runFallback = () => { if (typeof fallback === 'function') { try { fallback(); } catch { /* best-effort */ } } };
    (async () => {
      const answer = await fetchDecisionAfterSignIn();
      if (!answer?.decision?.show) { runFallback(); return; }
      await saveRecord('started');
      await open({ source: 'first-sign-in' });
    })();
    return true;
  }

  /** Dashboard load: reopen a flow that was started but not finished or skipped. */
  async function maybeAutoOpen() {
    if (state.open) return false;
    const overlay = doc()?.getElementById('first-launch-overlay');
    if (overlay && overlay.dataset.visible === 'true') return false;
    if (global.location?.hash === '#apollo') return false;
    let answer = null;
    try { answer = await fetchStatus({ decisionOnly: true }); } catch { return false; }
    if (!answer?.decision?.show) return false;
    if (answer.decision.status !== 'started') await saveRecord('started');
    await open({ source: 'auto' });
    return true;
  }

  // ── rendering ─────────────────────────────────────────────────────────
  function badge(done, attentionText, doneText) {
    return done
      ? `<span class="frs-badge frs-badge-done">${esc(doneText || 'Done')}</span>`
      : `<span class="frs-badge frs-badge-todo">${esc(attentionText || 'To do')}</span>`;
  }

  function stepShell(id, number, title, done, body, attentionText, doneText) {
    return `<section class="frs-step" data-frs-step="${id}" data-frs-done="${done ? 'true' : 'false'}">
      <div class="frs-step-head"><span class="frs-step-num">${number}</span><h3>${esc(title)}</h3>${badge(done, attentionText, doneText)}</div>
      <div class="frs-step-body">${body}</div>
    </section>`;
  }

  function renderServerStep() {
    if (state.loading || (!state.status && !state.loadError)) return stepShell('server', 1, 'Server check', false, '', 'Checking…');
    if (stepDone('server')) return stepShell('server', 1, 'Server check', true, '');
    const failures = serverChecks().filter((c) => c.status !== 'ok').map((c) =>
      `<li class="frs-bad">${esc(SERVER_WORDS[c.id] || c.label)} ${esc(c.detail || '')}${c.fix ? `<br><span class="frs-fix">How to fix: ${esc(c.fix)}</span>` : ''}</li>`).join('');
    const body = `<ul class="frs-list">${failures || `<li class="frs-bad">${esc(state.loadError || 'Some server checks were unavailable.')}</li>`}</ul>
      <div class="frs-actions"><button type="button" class="frs-btn frs-btn-secondary" data-frs-action="recheck">Check again</button></div>`;
    return stepShell('server', 1, 'Server check', false, body, 'Needs attention');
  }

  function agentConnected(row) {
    return row.status?.installed !== false && row.status?.connected === true;
  }

  function canChooseAgent(row) {
    return agentConnected(row) || (row.status && row.status.installed !== false && typeof global.orbit?.firstRunSetup?.connectAgents === 'function');
  }

  function agentStateText(row) {
    if (!row.status) return state.loadError ? 'Status unavailable' : 'Checking availability…';
    if (row.status?.installed === false) return 'Not installed';
    if (agentConnected(row)) return restartInstruction(row.label);
    return 'Ready to connect';
  }

  function restartInstruction(label) {
    return `Fully quit ${label} and open it again.`;
  }

  function renderAgentsStep() {
    const hasBridge = typeof global.orbit?.firstRunSetup?.connectAgents === 'function';
    const rows = agentRows().map((row) => {
      const label = agentStateText(row);
      const chosen = row.key === state.selectedAgent;
      const path = row.status?.configPath || row.result?.configPath;
      const details = path ? `<details><summary>Details</summary><span class="frs-wrote">${esc(path)}</span></details>` : '';
      const connected = agentConnected(row);
      const action = connected ? (chosen ? 'Selected' : 'Use this agent') : 'Connect';
      const button = canChooseAgent(row) ? `<button type="button" class="frs-btn frs-btn-secondary" data-frs-action="connect" data-frs-agent="${row.key}" aria-label="${action} — ${row.label}"${state.loading || state.connecting || (chosen && connected) ? ' disabled' : ''}>${state.connecting && chosen ? 'Connecting…' : action}</button>` : '';
      return `<li class="frs-agent" data-frs-agent-row="${row.key}">
        <div class="frs-agent-main"><strong>${esc(row.label)}</strong><span class="frs-muted">${esc(label)}</span>${details}</div>${button}</li>`;
    }).join('');
    const note = state.status && agentRows().every((row) => row.status?.installed === false)
      ? 'Install Claude Code, Codex or Gemini, then choose Check again.'
      : hasBridge ? 'Choose the agent you want to use with Orbit.'
      : 'To connect an agent, run <code>orbit connect</code> in a terminal, then choose Check again.';
    const failed = state.connect?.agents?.find((row) => row.key === state.selectedAgent && ['failed', 'left-alone'].includes(row.outcome));
    const error = state.connectError || failed?.text || (state.connect?.ok === false ? state.connect.message : '');
    return stepShell('agents', 2, 'Connect your agent', stepDone('agents'), `<p>${note}</p><ul class="frs-list frs-agents">${rows}</ul>${error ? `<p class="frs-bad">${esc(error)}</p>` : ''}`);
  }

  function renderRepoStep() {
    const projects = liveProjects();
    const current = selectedProject();
    const list = projects.length
      ? `<p>Orbit knows ${projects.length === 1 ? 'this project' : 'these projects'}. Pick the one to try first:</p>
         <ul class="frs-list">${projects.map((p) => `<li><label class="frs-radio"><input type="radio" name="frs-project" value="${esc(p.slug)}" data-frs-action="select-project"${current && current.slug === p.slug ? ' checked' : ''}> <strong>${esc(p.name)}</strong>${p.path ? ` <span class="frs-muted" title="${esc(p.path)}">${esc(shortProjectPath(p.path))}</span>` : ''}</label></li>`).join('')}</ul>`
      : '<p>Add the folder of a project you already work on, or start a new one.</p>';
    const body = `${list}
      <div class="frs-actions">
        <button type="button" class="frs-btn frs-btn-secondary" data-frs-action="add-folder">Add a folder you already have</button>
        <button type="button" class="frs-btn frs-btn-secondary" data-frs-action="new-project">Start a new project</button>
      </div>`;
    return stepShell('repo', 3, 'Point at a repo', stepDone('repo'), body);
  }

  function shortProjectPath(path) {
    const parts = path.split(/[\\/]+/).filter(Boolean);
    const separator = path.includes('\\') ? '\\' : '/';
    return parts.length > 2 ? ['…', ...parts.slice(-2)].join(separator) : path;
  }

  function renderProveStep() {
    const question = exampleQuestion();
    const ready = stepDone('agents') && stepDone('repo');
    const call = state.proofSession?.call;
    const done = stepDone('prove');
    const label = AGENT_ROWS.find((row) => row.key === state.selectedAgent)?.label;
    const instructions = `<ol class="frs-instructions"><li>${esc(restartInstruction(label || 'your agent'))}</li>
      <li>Paste this question.</li><li>Come back here. This page updates by itself.</li></ol>`;
    const body = `${done ? '' : instructions}
      <div class="frs-question"><code data-frs-question>${esc(question)}</code>
        <button type="button" class="frs-btn frs-btn-secondary" data-frs-action="copy-question">${state.copied ? 'Copied' : 'Copy'}</button></div>
      <div role="status">${done ? `<p class="frs-ok" data-frs-proof-success><strong>${esc(label)} just read your projects from Orbit. It's connected.</strong></p><p>Project seen: <strong>${esc(call.projectName)}</strong></p>`
        : ready ? `<p class="frs-muted">${call ? 'The project list could not be read. Try asking again.' : 'Waiting for your agent…'}</p>` : ''}
        ${call ? `<details class="frs-result"><summary>Details</summary>${esc(call.tool)} (${esc(call.result)})</details>` : ''}</div>`;
    return stepShell('prove', 4, 'Prove it works', done, body, ready ? 'Waiting' : 'To do');
  }

  // #8749 — information only: no control, no step, never counted in "of 4 ready".
  // The wording holds both during and after alpha.
  const FREE_NOTE_HTML = `<section class="frs-free-note" aria-labelledby="frs-free-title"><h3 id="frs-free-title">How Orbit stays free</h3>
      <p>Orbit runs your agents on the subscriptions you already have. Add your own AI key if you want independent checks. Pro is optional.</p></section>`;

  function panelHtml() {
    const doneCount = STEP_IDS.filter(stepDone).length;
    const current = STEP_IDS.find((id) => !stepDone(id));
    const [action, label] = ({
      server: [state.loading || (!state.status && !state.loadError) ? null : 'recheck', state.loading || (!state.status && !state.loadError) ? 'Checking…' : 'Check again'],
      agents: agentRows().some(canChooseAgent) ? ['choose-agent', 'Choose an agent'] : ['recheck', 'Check again'],
      repo: ['add-folder', 'Add a folder'],
      prove: ['copy-question', state.copied ? 'Copied' : 'Copy question'],
    })[current] || ['finish', 'Done'];
    return `<div class="frs-header">
        <div><h2 id="frs-title">Connect your agent to Orbit</h2>
        <p class="frs-muted">Choose an agent and give it a project to try.</p></div>
      </div>
      <div class="frs-steps">${FREE_NOTE_HTML}${renderServerStep()}${renderAgentsStep()}${renderRepoStep()}${renderProveStep()}</div>
      <div class="frs-footer"><span class="frs-muted">${doneCount} of 4 ready</span>
        <span class="frs-footer-actions"><button type="button" class="frs-link" data-frs-action="skip">Skip for now</button>
        <button type="button" class="frs-btn frs-btn-primary"${action ? ` data-frs-action="${action}"` : ' disabled'}>${label}</button></span></div>`;
  }

  function onPanelClick(event) {
    const target = event.target?.closest?.('[data-frs-action]');
    if (!target) return;
    const action = target.getAttribute('data-frs-action');
    if (action === 'recheck') recheck();
    else if (action === 'connect') connectAgents(target.dataset.frsAgent);
    else if (action === 'choose-agent') {
      const step = doc().querySelector('[data-frs-step="agents"]');
      step.scrollIntoView?.({ block: 'center' });
      (step.querySelector('button:not(:disabled)') || step.querySelector('summary'))?.focus();
    }
    else if (action === 'add-folder') addExistingFolder();
    else if (action === 'new-project') startNewProject();
    else if (action === 'select-project') selectProject(target.value);
    else if (action === 'copy-question') copyQuestion();
    else if (action === 'skip') skip();
    else if (action === 'finish') finish();
  }

  function render() {
    const d = doc();
    if (!d || !state.open) return;
    let root = d.getElementById(ROOT_ID);
    if (!root) {
      root = d.createElement('aside');
      root.id = ROOT_ID;
      root.className = 'first-run-setup';
      root.setAttribute('role', 'dialog');
      root.setAttribute('aria-labelledby', 'frs-title');
      root.addEventListener('click', onPanelClick);
      // Escape only hides the panel; it does not count as "Skip for now".
      root.addEventListener('keydown', (event) => { if (event.key === 'Escape') close(); });
      (d.body || d.documentElement).appendChild(root);
    }
    const scroll = root.querySelector('.frs-steps')?.scrollTop || 0;
    const details = [...root.querySelectorAll('.frs-agent:has(details[open])')].map((row) => row.dataset.frsAgentRow);
    root.innerHTML = panelHtml();
    root.querySelector('.frs-steps').scrollTop = scroll;
    for (const key of details) {
      const detail = root.querySelector(`[data-frs-agent-row="${key}"] details`);
      if (detail) detail.open = true;
    }
  }

  function ensureStyle() {
    const d = doc();
    if (!d || d.getElementById(STYLE_ID)) return;
    const style = d.createElement('style');
    style.id = STYLE_ID;
    // Existing theme tokens only (src/theme-tokens.css), so light and dark
    // themes both apply; no new colours or fonts.
    style.textContent = `
.first-run-setup{position:fixed;top:56px;left:var(--canvas-margin-left,0px);right:var(--canvas-margin-right,0px);margin-inline:auto;bottom:48px;width:min(640px,calc(100% - var(--canvas-margin-left,0px) - var(--canvas-margin-right,0px) - 24px));box-sizing:border-box;overflow-wrap:anywhere;z-index:9000;display:flex;flex-direction:column;
  font-family:inherit;font-size:13px;line-height:1.5;color:var(--theme-color-on-surface);background:var(--theme-color-surface-container);
  border:1px solid var(--theme-color-outline-variant);border-radius:12px;overflow:hidden}
.first-run-setup h2{margin:0;font-size:16px;font-weight:700}
.first-run-setup h3{margin:0;font-size:13.5px;font-weight:700;flex:1}
.first-run-setup p{margin:0 0 8px}
.first-run-setup code{font-family:inherit;font-weight:600;overflow-wrap:anywhere}
.frs-header{display:flex;gap:12px;align-items:flex-start;padding:14px 16px;border-bottom:1px solid var(--theme-color-outline-variant)}
.frs-header>div{flex:1;min-width:0}
.frs-steps{flex:1;overflow-y:auto;padding:8px 16px}
.frs-free-note{margin:8px 0 4px;padding:10px 12px;border-radius:10px;background:var(--theme-color-surface);border:1px solid var(--theme-color-outline-variant)}
.first-run-setup .frs-free-note p{margin:2px 0 0;color:var(--theme-color-on-surface-variant)}
.frs-step{padding:10px 0;border-bottom:1px solid var(--theme-color-outline-variant)}
.frs-step:last-child{border-bottom:0}
.frs-step-head{display:flex;gap:8px;align-items:center;margin-bottom:6px}
.frs-step-num{width:20px;height:20px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;
  background:var(--theme-color-surface-container-high);color:var(--theme-color-on-surface-variant)}
.frs-step[data-frs-done="true"] .frs-step-num{background:var(--theme-color-primary);color:var(--theme-color-on-primary)}
.frs-badge{font-size:11px;font-weight:600;padding:1px 8px;border-radius:999px;border:1px solid var(--theme-color-outline-variant)}
.frs-badge-done{color:var(--theme-color-primary)}
.frs-badge-todo{color:var(--theme-color-on-surface-variant)}
.frs-list{list-style:none;margin:0 0 8px;padding:0;display:flex;flex-direction:column;gap:6px}
.frs-instructions{margin:0 0 8px;padding-inline-start:20px;list-style:decimal}
.frs-agent{display:flex;gap:10px;align-items:center;justify-content:space-between}
.frs-agent-main{display:flex;flex-direction:column;min-width:0}
.frs-muted{color:var(--theme-color-on-surface-variant)}
.frs-ok{color:var(--theme-color-on-surface)}
.frs-ok::before{content:"\\2713  ";color:var(--theme-color-primary);font-weight:700}
.frs-bad{color:var(--theme-color-error)}
.frs-fix,.frs-wrote,.frs-result{color:var(--theme-color-on-surface-variant);font-size:12px;overflow-wrap:anywhere}
.frs-actions,.frs-footer-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:4px 0 8px}
.frs-question{display:flex;gap:8px;align-items:center;padding:8px 10px;margin-bottom:8px;border-radius:10px;
  background:var(--theme-color-surface);border:1px solid var(--theme-color-outline-variant)}
.frs-question code{flex:1}
.frs-radio{display:flex;gap:6px;align-items:baseline;flex-wrap:wrap;cursor:pointer}
.frs-btn{padding:6px 14px;border-radius:10px;font:inherit;font-size:12.5px;font-weight:600;cursor:pointer;white-space:normal}
.frs-btn-primary{border:none;background:var(--theme-color-primary);color:var(--theme-color-on-primary)}
.frs-btn-secondary{border:1px solid var(--theme-color-outline-variant);background:var(--theme-color-surface);color:var(--theme-color-on-surface)}
.frs-btn:hover{filter:brightness(.95)}
.frs-btn:disabled{opacity:.45;cursor:not-allowed}
.frs-link{border:none;background:none;padding:2px 4px;font:inherit;font-size:12.5px;color:var(--theme-color-primary);cursor:pointer;white-space:normal}
.first-run-setup :is(button,input):focus-visible{outline:2px solid var(--theme-color-primary);outline-offset:2px}
.frs-usage{position:fixed;inset:auto 12px 54px;z-index:9001;box-sizing:border-box;width:auto;max-width:340px;margin-inline-start:auto;max-height:70vh;overflow:auto;overflow-wrap:anywhere;padding:14px;
  font:inherit;font-size:12.5px;color:var(--theme-color-on-surface);background:var(--theme-color-surface-container-high);border:1px solid var(--theme-color-outline-variant);border-radius:12px}
.frs-usage h3{margin:0 0 4px;font-size:13px}
.frs-usage p{margin:0 0 8px}
body:has(.first-run-setup) .frs-usage{display:none}
.frs-footer{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 16px;border-top:1px solid var(--theme-color-outline-variant)}
.frs-footer .frs-footer-actions{margin:0}
#${TASKBAR_BUTTON_ID}{width:auto;min-width:42px;padding:0 8px;font-size:10px;font-weight:800;letter-spacing:.02em;color:var(--theme-longtail-7bc8d219c1)}
`;
    (d.head || d.documentElement).appendChild(style);
  }

  // Reopen later: a "Setup" button beside the taskbar "Guide" button.
  function installTaskbarButton() {
    const d = doc();
    if (!d || d.getElementById(TASKBAR_BUTTON_ID)) return false;
    const guide = d.querySelector('#taskbar-social-links .taskbar-guide-link');
    if (!guide) return false;
    ensureStyle();
    const button = d.createElement('button');
    button.type = 'button';
    button.id = TASKBAR_BUTTON_ID;
    button.className = 'taskbar-social-link';
    button.title = 'Connect your agent to Orbit';
    button.setAttribute('aria-label', 'Connect your agent to Orbit');
    button.textContent = 'Setup';
    button.addEventListener('click', (event) => { event.preventDefault(); open({ source: 'reopen' }); });
    guide.insertAdjacentElement('afterend', button);
    return true;
  }

  function init() {
    installTaskbarButton();
    // Give the first-launch overlay and server status a moment to settle.
    global.setTimeout(() => { maybeAutoOpen().catch(() => {}); }, 1500);
  }

  global.orbitFirstRunSetup = Object.freeze({
    openAfterFirstSignIn,
    maybeAutoOpen,
    open,
    close,
    skip,
    finish,
    recheck,
    connectAgents,
    addExistingFolder,
    startNewProject,
    selectProject,
    copyQuestion,
    showUsageChoice,
    installTaskbarButton,
    exampleQuestion,
    _state: state,
    _stepDone: stepDone,
  });

  // #8560 — the Import Project wizard starts the history import through this.
  global.orbitGitHistoryImport = Object.freeze({
    start: (slug) => requestHistory(slug, true),
    status: requestHistory,
    startForResults: startHistoryForImportResults,
  });

  if (global.document && global.__ORBIT_FIRST_RUN_SETUP_NO_AUTO_INIT__ !== true) {
    if (global.document.readyState === 'loading') global.document.addEventListener('DOMContentLoaded', init, { once: true });
    else init();
  }
})(typeof window !== 'undefined' ? window : globalThis);
