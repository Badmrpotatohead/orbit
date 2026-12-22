// Honest primary-server death state for the desktop renderer.
// Classic script: loaded after sse-router.js and exposed as one global object.
(function initServerDownState(global) {
  const PROBE_FAILURES_BEFORE_DOWN = 2;
  const PROBE_INTERVAL_MS = 5_000;
  const model = {
    consecutiveFailures: 0,
    sseClosed: true,
    down: false,
    busy: false,
    details: null,
    relaunchFailure: null,
  };
  let ageTimer = null;
  let livenessCheckId = 0;

  function setText(id, value) {
    const element = document.getElementById(id);
    if (element) element.textContent = value || '';
  }

  function cachedAgeText() {
    if (typeof global._getCachedDataAgeLabel === 'function') {
      return global._getCachedDataAgeLabel();
    }
    return 'age unknown';
  }

  function failureOutput(details) {
    const values = [
      details?.supervisorFailure,
      details?.startupError,
      details?.reason,
      details?.output,
      model.relaunchFailure?.error,
      model.relaunchFailure?.output,
    ].filter(Boolean);
    return Array.from(new Set(values.map(value => String(value).trim()).filter(Boolean))).join('\n\n');
  }

  function renderTakeover() {
    let takeover = document.getElementById('orbit-server-down-takeover');
    if (!takeover) {
      takeover = document.createElement('section');
      takeover.id = 'orbit-server-down-takeover';
      takeover.className = 'orbit-server-down-takeover';
      takeover.setAttribute('role', 'alertdialog');
      takeover.setAttribute('aria-modal', 'true');
      takeover.setAttribute('aria-labelledby', 'orbit-server-down-title');
      takeover.innerHTML = `
        <div class="orbit-server-down-card">
          <div class="orbit-server-down-mark" aria-hidden="true"><span class="material-symbols-rounded">power_off</span></div>
          <p class="orbit-server-down-eyebrow">ORBIT SERVER DOWN</p>
          <h1 id="orbit-server-down-title">Orbit's server is not running</h1>
          <p class="orbit-server-down-summary">The desktop windows are still open, but they cannot reach a listener on the Orbit server port.</p>
          <dl class="orbit-server-down-facts">
            <div><dt>Known cause</dt><dd id="orbit-server-down-cause">Reading the last exit record…</dd></div>
            <div><dt>Stopped</dt><dd id="orbit-server-down-time">Checking…</dd></div>
            <div><dt>Cached data</dt><dd id="orbit-server-down-cache-age"></dd></div>
          </dl>
          <pre id="orbit-server-down-output" class="orbit-server-down-output" hidden></pre>
          <button id="orbit-server-down-relaunch" class="orbit-server-down-relaunch" type="button">
            <span class="material-symbols-rounded" aria-hidden="true">restart_alt</span>
            <span>Relaunch Orbit</span>
          </button>
        </div>`;
      document.body.appendChild(takeover);
      document.getElementById('orbit-server-down-relaunch')?.addEventListener('click', relaunchOrbit);
    }

    takeover.hidden = false;
    const details = model.details;
    setText('orbit-server-down-cause', details?.cause || 'The server is unreachable; no readable exit cause was found.');
    let diedText = 'Time unavailable';
    if (details?.diedAt) {
      const diedAt = new Date(details.diedAt);
      if (!Number.isNaN(diedAt.getTime())) diedText = diedAt.toLocaleString();
    }
    setText('orbit-server-down-time', diedText);
    setText('orbit-server-down-cache-age', `Last refreshed ${cachedAgeText()}.`);

    const output = document.getElementById('orbit-server-down-output');
    const diagnostic = failureOutput(details);
    if (output) {
      output.textContent = diagnostic;
      output.hidden = !diagnostic;
    }
  }

  function renderBusyNotice(state = 'busy') {
    let notice = document.getElementById('orbit-server-busy-notice');
    if (!notice) {
      notice = document.createElement('section');
      notice.id = 'orbit-server-busy-notice';
      notice.className = 'orbit-server-busy-notice';
      notice.setAttribute('role', 'status');
      notice.setAttribute('aria-live', 'polite');
      document.body.appendChild(notice);
    }
    notice.textContent = state === 'recovering'
      ? 'Orbit server is slow while recovering; waiting for a confirmed exit or a healthy response.'
      : 'Orbit server is slow or recovering. The process is still alive; retrying health checks.';
    notice.hidden = false;
  }

  function hideBusyNotice() {
    const notice = document.getElementById('orbit-server-busy-notice');
    if (notice) notice.hidden = true;
  }

  function setBackgroundInert(inert) {
    document.querySelectorAll('body > *:not(#orbit-server-down-takeover)').forEach(element => {
      if (!(element instanceof HTMLElement)) return;
      if (inert) {
        element.dataset.orbitDownWasInert = element.inert ? 'true' : 'false';
        element.inert = true;
        return;
      }
      element.inert = element.dataset.orbitDownWasInert === 'true';
      delete element.dataset.orbitDownWasInert;
    });
  }

  async function loadFailureDetails() {
    try {
      model.details = await global.orbit?.server?.getFailureDetails?.() || null;
    } catch (error) {
      model.details = { reason: String(error?.message || error) };
    }
    if (model.down) renderTakeover();
  }

  function classifyFailureState(details) {
    const liveness = details?.liveness || {};
    if (liveness.processAlive || liveness.listenerReachable) return 'busy';
    if (liveness.processExited || details?.currentExitRecord) return 'down';
    return 'recovering';
  }

  function forceTruthfulOfflineWidgets() {
    try {
      if (global.state) global.state.serverState = 'offline';
      if (typeof global._localHealthState !== 'undefined') global._localHealthState = false;
      global.renderServerStateIndicators?.();
      global.renderServerStatusBar?.();
      global._updateConnectivityDots?.();
    } catch (error) {
      console.error('[server-down] failed to update status widgets', error);
    }
  }

  function enterDown(details = model.details) {
    if (model.down) return;
    model.busy = false;
    model.details = details;
    hideBusyNotice();
    model.down = true;
    forceTruthfulOfflineWidgets();
    renderTakeover();
    setBackgroundInert(true);
    document.getElementById('orbit-server-down-relaunch')?.focus();
    if (ageTimer) clearInterval(ageTimer);
    ageTimer = setInterval(() => {
      if (!model.down) return;
      renderTakeover();
      void loadFailureDetails();
    }, 3_000);
  }

  function recover() {
    livenessCheckId++;
    model.consecutiveFailures = 0;
    model.down = false;
    model.busy = false;
    model.details = null;
    model.relaunchFailure = null;
    if (ageTimer) { clearInterval(ageTimer); ageTimer = null; }
    const takeover = document.getElementById('orbit-server-down-takeover');
    if (takeover) takeover.hidden = true;
    setBackgroundInert(false);
    hideBusyNotice();
  }

  function evaluate() {
    if (model.consecutiveFailures >= PROBE_FAILURES_BEFORE_DOWN && model.sseClosed) void evaluateLiveness();
  }

  async function evaluateLiveness() {
    const checkId = ++livenessCheckId;
    let details;
    try {
      details = await global.orbit?.server?.getFailureDetails?.() || null;
    } catch (error) {
      details = { reason: String(error?.message || error), liveness: {} };
    }
    if (checkId !== livenessCheckId || model.consecutiveFailures < PROBE_FAILURES_BEFORE_DOWN || !model.sseClosed) return;
    model.details = details;
    const state = classifyFailureState(details);
    if (state === 'down') {
      enterDown(details);
      return;
    }
    if (model.down) recover();
    model.busy = true;
    renderBusyNotice(state);
  }

  function recordProbe(result) {
    const ok = result === true || result?.ok === true;
    if (ok) {
      recover();
      return;
    }
    model.consecutiveFailures += 1;
    evaluate();
  }

  function recordSseState(connected) {
    model.sseClosed = connected !== true;
    evaluate();
  }

  async function relaunchOrbit() {
    const button = document.getElementById('orbit-server-down-relaunch');
    if (!button || button.disabled) return;
    button.disabled = true;
    const label = button.querySelector('span:last-child');
    if (label) label.textContent = 'Relaunching…';
    model.relaunchFailure = null;
    renderTakeover();
    try {
      const result = await global.orbit?.server?.relaunchOrbit?.();
      if (!result?.ok) {
        model.relaunchFailure = {
          error: result?.error || 'Orbit could not start a fresh process.',
          output: result?.output || null,
        };
      }
    } catch (error) {
      model.relaunchFailure = { error: String(error?.message || error), output: null };
    }
    if (model.relaunchFailure) {
      button.disabled = false;
      if (label) label.textContent = 'Relaunch Orbit';
      renderTakeover();
    }
  }

  global.OrbitServerDownState = Object.freeze({
    PROBE_FAILURES_BEFORE_DOWN,
    PROBE_INTERVAL_MS,
    classifyFailureState,
    recordProbe,
    recordSseState,
    isDown: () => model.down,
    snapshot: () => ({ ...model }),
  });
})(globalThis);
