// Machine health view (#8546) — the one model, renderer and poller shared by
// Diagnostics → Machine and Settings → Developer → System monitoring.
//
// Both surfaces render GET /api/machine-health: PerfWidget's v1 feed (written
// by Orbit's managed sampler or the desktop widget) plus the sampler status.
// Feed text is untrusted and only ever reaches the DOM through textContent.
// Styling lives with each host (`.mh-*` rules scoped by the host's class) and
// uses existing theme tokens only.
(function (root) {
  'use strict';

  const MUTED_DEFAULT = 'Start PerfWidget to see what’s using your machine’s resources';
  const SAMPLER_MUTED = Object.freeze({
    disabled: 'The machine health sampler is off. Turn it on in Settings → Developer → System monitoring.',
    unsupported: 'Machine health is not available on this platform.',
    installing: 'Installing PerfWidget’s sampler…',
    starting: 'Sampler starting — the first sample arrives in a few seconds.',
    running: 'Sampler starting — the first sample arrives in a few seconds.',
    'idle-widget-open': 'Waiting for the PerfWidget desktop widget’s next sample.',
    unavailable: 'The machine health sampler is unavailable.',
    failed: 'The machine health sampler stopped.',
  });
  const SAMPLER_LABEL = Object.freeze({
    disabled: 'Sampler off',
    unsupported: 'Unsupported platform',
    installing: 'Installing sampler',
    starting: 'Sampler starting',
    running: 'Sampler starting',
    'idle-widget-open': 'Desktop widget open',
    unavailable: 'Sampler unavailable',
    failed: 'Sampler failed',
  });
  // Where the running sampler came from (#8548): the installer, or gh in a source checkout.
  const SOURCE_LABEL = Object.freeze({ bundled: 'bundled with Orbit', downloaded: 'downloaded from GitHub' });
  const RESOURCE_LABEL = Object.freeze({
    cpuPct: 'CPU', ramBytes: 'RAM', commitBytes: 'commit', gpuPct: 'GPU', vramBytes: 'VRAM', ioBps: 'disk IO',
  });

  const text = value => String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  const number = value => Number.isFinite(value) ? value : 0;
  const percent = value => Number.isFinite(value) ? `${value.toFixed(0)}%` : '—';
  const bytes = value => Number.isFinite(value) ? `${(value / 1073741824).toFixed(1)} GiB` : '—';
  const severityOf = value => Math.max(0, Math.min(3, number(value)));

  function samplerOf(result) {
    const sampler = result && typeof result.sampler === 'object' ? result.sampler : null;
    return sampler && typeof sampler.status === 'string' ? sampler : null;
  }

  function statusLine(result, sampler) {
    const status = sampler?.status || '';
    const reason = text(sampler?.reason);
    const retry = status === 'unavailable' || status === 'failed';
    const origin = SOURCE_LABEL[sampler?.source] || '';
    const age = Number.isFinite(result?.ageSec) ? `${Math.round(result.ageSec)} s ago` : '';
    if (result?.status === 'live') {
      const source = status === 'idle-widget-open' ? ' · from the PerfWidget desktop widget'
        : status === 'running' ? ` · Orbit sampler ${text(sampler.version)}${origin ? `, ${origin}` : ''}` : '';
      return { tone: 'ok', text: `Live${age ? ` · updated ${age}` : ''}${source}`, retry: false };
    }
    if (result?.status === 'stale') {
      const why = sampler ? `${SAMPLER_LABEL[status] || status}${reason ? `: ${reason}` : ''}` : '';
      return { tone: 'warn', text: `Stale${age ? ` · last sample ${age}` : ''}${why ? ` · ${why}` : ''}`, retry };
    }
    if (!sampler) {
      return { tone: 'muted', text: result?.status === 'unsupported' ? 'Unsupported feed or platform' : 'No PerfWidget feed', retry: false };
    }
    const shown = SAMPLER_LABEL[status] || status;
    const label = origin && status !== 'disabled' && status !== 'unsupported' ? `${shown} (${origin})` : shown;
    return {
      tone: retry ? 'error' : status === 'disabled' || status === 'unsupported' ? 'muted' : 'warn',
      text: reason ? `${label}: ${reason}` : label,
      retry,
    };
  }

  function mutedMessage(result, sampler) {
    if (sampler && SAMPLER_MUTED[sampler.status]) return SAMPLER_MUTED[sampler.status];
    return result?.status === 'unsupported' ? 'Machine health not available on this platform or feed version' : MUTED_DEFAULT;
  }

  function model(result) {
    const sampler = samplerOf(result);
    const status = statusLine(result, sampler);
    const s = result?.snapshot;
    if (!['live', 'stale'].includes(result?.status) || !s || typeof s !== 'object') {
      return { muted: mutedMessage(result, sampler), status };
    }
    const apps = Array.isArray(s.apps) ? s.apps.filter(app => app && typeof app === 'object') : [];
    const ratio = (used, total) => total > 0 ? used / total * 100 : null;
    const ranked = key => [...apps].sort((a, b) => number(b[key]) - number(a[key]));
    const disks = Array.isArray(s.disks) ? s.disks.filter(disk => disk && typeof disk === 'object') : [];
    const disk = [...disks].sort((a, b) => number(b.busyPct) - number(a.busyPct))[0];
    const m = s.memory && typeof s.memory === 'object' ? s.memory : {};
    const mac = s.platform === 'macos';
    const hasCommitLimit = m.commitLimitBytes > 0;
    const pressure = m.pressure === 2 ? 'critical' : m.pressure === 1 ? 'high' : m.pressure === 0 ? 'normal' : null;
    const thermal = s.cpu?.thermalLevel === 3 ? 'critical' : s.cpu?.thermalLevel === 2 ? 'throttling' : null;
    const resource = String(s.verdict?.bottleneck || '').toLowerCase();
    const key = /cpu|core/.test(resource) ? 'cpuPct' : !mac && /vram/.test(resource) ? 'vramBytes' : !mac && /gpu/.test(resource) ? 'gpuPct' : /disk|io/.test(resource) ? 'ioBps' : hasCommitLimit && /commit|swap/.test(resource) ? 'commitBytes' : 'ramBytes';
    return {
      stale: result.status === 'stale',
      title: text(s.verdict?.title) || 'Machine health',
      detail: text(s.verdict?.detail),
      severity: severityOf(s.verdict?.severity),
      issues: (Array.isArray(s.issues) ? s.issues : []).filter(issue => issue && typeof issue === 'object')
        .filter(issue => issue.title !== s.verdict?.title).slice(0, 2)
        .map(issue => ({ text: text(issue.title || issue.detail), severity: severityOf(issue.severity) })),
      bars: [
        [thermal ? `CPU (${thermal})` : 'CPU', s.cpu?.pct, ranked('cpuPct')[0]?.name],
        [pressure ? `RAM (pressure ${pressure})` : 'RAM', m.pct, ranked('ramBytes')[0]?.name],
        [hasCommitLimit ? 'SWAP (commit)' : 'SWAP', hasCommitLimit ? ratio(m.commitBytes, m.commitLimitBytes) : ratio(m.pagefileUsedBytes, m.pagefileTotalBytes), hasCommitLimit ? ranked('commitBytes')[0]?.name : apps.length ? `${text(ranked('ramBytes')[0].name)} (RAM)` : null],
        ['GPU', s.gpu?.pct, mac ? null : ranked('gpuPct')[0]?.name],
        ['DISK', disk?.busyPct, ranked('ioBps')[0]?.name],
      ].map(([label, value, user]) => ({ label, percent: percent(value), width: Math.max(0, Math.min(100, number(value))), user: text(user) || '—' })),
      appsLabel: `Top apps by ${RESOURCE_LABEL[key]}`,
      apps: ranked(key).slice(0, 5).map(app => ({
        name: text(app.name) || 'Unknown app',
        value: key.endsWith('Pct') ? percent(app[key]) : key === 'ioBps' ? `${(number(app[key]) / 1048576).toFixed(1)} MiB/s` : bytes(app[key]),
      })),
      drives: (Array.isArray(s.drives) ? s.drives : []).filter(drive => drive && typeof drive === 'object').slice(0, 8).map(drive => {
        const freePct = drive.totalBytes > 0 && Number.isFinite(drive.freeBytes) ? drive.freeBytes / drive.totalBytes * 100 : null;
        return {
          name: text(drive.name) || '?',
          free: `${bytes(drive.freeBytes)} free of ${bytes(drive.totalBytes)}`,
          low: freePct != null && freePct < 10,
        };
      }),
      status,
    };
  }

  function render(host, view, { onRetry = null, retryClassName = '' } = {}) {
    const doc = host.ownerDocument || root.document;
    const el = (className, content) => {
      const node = doc.createElement('div');
      node.className = className;
      if (content != null) node.textContent = content;
      return node;
    };
    const fragment = doc.createDocumentFragment();
    if (view.muted) fragment.appendChild(el('mh-message', view.muted));
    else {
      const verdict = el(`mh-verdict mh-severity-${view.severity}${view.stale ? ' mh-stale' : ''}`, view.title);
      verdict.title = view.detail;
      fragment.appendChild(verdict);
      if (view.detail) fragment.appendChild(el('mh-detail', view.detail));
      for (const issue of view.issues) fragment.appendChild(el(`mh-issue mh-severity-${issue.severity}`, issue.text));
      for (const bar of view.bars) {
        const row = el('mh-bar');
        row.appendChild(el('mh-label', bar.label));
        const track = el('mh-track');
        const fill = el(`mh-fill${bar.width >= 90 ? ' mh-fill-hot' : ''}`);
        fill.style.width = `${bar.width}%`;
        track.appendChild(fill);
        row.appendChild(track);
        row.appendChild(el('mh-percent', bar.percent));
        const user = el('mh-user', bar.user);
        user.title = bar.user;
        row.appendChild(user);
        fragment.appendChild(row);
      }
      if (view.apps.length) fragment.appendChild(el('mh-heading', view.appsLabel));
      for (const app of view.apps) {
        const row = el('mh-app');
        row.appendChild(el('mh-name', app.name));
        row.appendChild(el('mh-value', app.value));
        fragment.appendChild(row);
      }
      if (view.drives.length) fragment.appendChild(el('mh-heading', 'Free space'));
      for (const drive of view.drives) {
        const row = el(`mh-drive${drive.low ? ' mh-low' : ''}`);
        row.appendChild(el('mh-name', drive.name));
        row.appendChild(el('mh-value', drive.free));
        fragment.appendChild(row);
      }
    }
    const status = el(`mh-status mh-status-${view.status.tone}`);
    status.appendChild(el('mh-status-text', view.status.text));
    if (view.status.retry && typeof onRetry === 'function') {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = retryClassName ? `mh-retry ${retryClassName}` : 'mh-retry';
      button.textContent = 'Retry';
      button.addEventListener('click', onRetry);
      status.appendChild(button);
    }
    fragment.appendChild(status);
    host.replaceChildren(fragment);
  }


  // Sidebar PC gauge: a ten-segment glance at the same feed. It reuses model()
  // (no second parser); only the fill, tone, tooltip and uptime are derived here.
  const GAUGE_TONE = Object.freeze(['green', 'green', 'amber', 'red']);

  function formatUptime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '';
    const minutes = Math.floor(seconds / 60);
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    if (days >= 1) return `up ${days}d ${hours}h`;
    if (minutes >= 60) return `up ${Math.floor(minutes / 60)}h ${minutes % 60}m`;
    return `up ${minutes}m`;
  }

  // `enabled` is settings.machineHealthSampler; the gauge hides when it is off
  // or when the feed is absent or unsupported. Stale keeps the last values, dimmed.
  function gaugeModel(result, enabled = true) {
    if (enabled === false) return { hidden: true };
    const view = model(result);
    if (view.muted) return { hidden: true };
    const cpu = view.bars[0].width;
    const ram = view.bars[1].width;
    const worst = Math.max(cpu, ram);
    const uptime = formatUptime(result.snapshot?.machine?.uptimeSeconds);
    const topApp = view.apps[0]?.name || '';
    const title = [
      view.stale ? 'PC (stale — last known values)' : 'PC',
      view.title + (view.detail ? ` — ${view.detail}` : ''),
      `CPU ${percent(cpu)} · RAM ${percent(ram)}`,
      topApp ? `Top app: ${topApp}` : '',
      uptime,
      'Click for Machine health.',
    ].filter(Boolean).join('\n');
    return {
      hidden: false,
      stale: view.stale,
      tone: GAUGE_TONE[view.severity],
      filled: Math.max(0, Math.min(10, Math.round(worst / 10))),
      title,
    };
  }

  function renderGauge(host, view) {
    host.style.display = view.hidden ? 'none' : '';
    if (view.hidden) return;
    for (const tone of ['green', 'amber', 'red']) host.classList.toggle(`level-${tone}`, view.tone === tone);
    host.classList.toggle('is-stale', view.stale === true);
    for (const segment of host.querySelectorAll('.pc-pressure-segment')) {
      segment.classList.toggle('is-filled', Number(segment.dataset.step) <= view.filled);
    }
    host.title = view.title;
    host.setAttribute('aria-label', view.title.replace(/\n/g, '. '));
  }

  const registry = () => (typeof root.OrbitRendererLifecycleRegistry !== 'undefined' ? root.OrbitRendererLifecycleRegistry : null);
  const pollers = new Set();
  let visibilityBound = false;

  // One poller per surface. `owner` is its lifecycle-registry owner. Fetches at
  // most every `intervalMs` and only while its host is visible; hiding the
  // document or the host aborts the in-flight request.
  function createPoller({ owner, hostId, isOpen = () => true, intervalMs = 3000, timeoutMs = 2500, autoRefresh = false, retryClassName = '', modelOf = model, renderOf = render, requireHostRendered = true }) {
    const state = { controller: null, lastFetchAt: 0, fingerprint: '', host: null, timerToken: null, timer: null, lastResult: null };
    const doc = () => root.document;
    const host = () => doc()?.getElementById(hostId) || null;
    const visible = () => {
      const node = host();
      return isOpen() && !doc()?.hidden && !!node && (!requireHostRendered || node.getClientRects().length > 0);
    };

    function show(result) {
      state.lastResult = result;
      if (!visible()) return;
      const node = host();
      const view = modelOf(result);
      const fingerprint = JSON.stringify(view);
      if (state.host === node && state.fingerprint === fingerprint) return;
      state.host = node;
      state.fingerprint = fingerprint;
      renderOf(node, view, { onRetry: () => { void retry(); }, retryClassName });
    }

    function clearTimer() {
      if (state.timer) root.clearTimeout(state.timer);
      if (state.timerToken) registry()?.release(state.timerToken);
      state.timer = null;
      state.timerToken = null;
    }

    function stop() {
      clearTimer();
      state.controller?.abort();
      state.controller = null;
      state.lastFetchAt = 0;
      registry()?.dispose(owner);
    }

    async function maybeFetch() {
      if (!visible() || state.controller) return;
      const now = Date.now();
      if (state.lastFetchAt && now - state.lastFetchAt < intervalMs) return;
      state.lastFetchAt = now;
      const controller = new AbortController();
      state.controller = controller;
      const timeout = root.setTimeout(() => controller.abort(), timeoutMs);
      registry()?.register(owner, 'timeout', null, { handle: timeout, label: 'machine-health-fetch', singletonKey: 'fetch' });
      try {
        const response = await root.fetch('/api/machine-health', { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error('Machine feed unavailable');
        const result = await response.json();
        if (!controller.signal.aborted && state.controller === controller) show(result);
      } catch {
        if (state.controller === controller) show({ status: 'absent' });
      } finally {
        root.clearTimeout(timeout);
        if (state.controller === controller) {
          state.controller = null;
          registry()?.dispose(owner);
        }
      }
    }

    // Self-scheduling refresh for surfaces without a tick of their own. One
    // timeout at a time; it stops as soon as the host is gone or hidden.
    function tick() {
      clearTimer();
      if (!visible()) { stop(); return; }
      void maybeFetch();
      state.timer = root.setTimeout(tick, intervalMs);
      state.timerToken = registry()?.register(`${owner}:refresh`, 'timeout', null, { handle: state.timer, label: 'machine-health-refresh' }) || null;
    }

    async function retry() {
      try {
        const response = await root.fetch('/api/machine-health/sampler/retry', { method: 'POST', cache: 'no-store' });
        if (response.ok) show(await response.json());
      } catch { /* the next refresh reports the sampler state */ }
      state.lastFetchAt = 0;
    }

    const poller = {
      owner, state, visible, show, stop, maybeFetch, retry,
      start() {
        // A re-rendered host shows the last answer at once instead of a placeholder.
        if (state.lastResult && state.host !== host()) show(state.lastResult);
        if (autoRefresh) tick(); else void maybeFetch();
      },
      onVisibility() {
        if (doc()?.hidden) stop();
        else if (isOpen()) this.start();
      },
    };
    pollers.add(poller);
    if (!visibilityBound && doc()?.addEventListener) {
      visibilityBound = true;
      doc().addEventListener('visibilitychange', () => { for (const item of pollers) item.onVisibility(); });
    }
    return poller;
  }

  root.OrbitMachineHealthView = Object.freeze({ model, render, createPoller, gaugeModel, renderGauge, formatUptime, MUTED_DEFAULT });
})(typeof window !== 'undefined' ? window : globalThis);
