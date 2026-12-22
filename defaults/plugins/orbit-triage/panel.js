/* Plain DOM, Reach panel conventions. Only local panel tools are called here. */
(function () {
  'use strict';
  const body = document.getElementById('body');
  const badge = document.getElementById('connection');
  let current, busy = false, polling;
  function h(tag, attributes = {}, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes)) {
      if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
      else if (key === 'class') el.className = value;
      else if (key in el) el[key] = value;
      else el.setAttribute(key, value);
    }
    for (const child of children.flat()) if (child != null) el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    return el;
  }
  async function call(tool, args = {}) {
    const response = await fetch('/api/plugins/orbit-triage/call-tool', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tool, args }),
    });
    const data = await response.json();
    if (!response.ok || !data.ok || data.result?.error) throw new Error('Triage could not complete this action. Check your connection or pairing code.');
    return data.result;
  }
  async function action(tool, args) {
    if (busy) return;
    busy = true;
    body.querySelectorAll('button, input').forEach(el => { el.disabled = true; });
    try { current = await call(tool, args); render(current); }
    catch {
      render(current);
      body.prepend(h('p', { class: 'r-callout', role: 'alert' }, 'Triage could not complete this action. Check your address, connection, or pairing code and try again.'));
    } finally { busy = false; }
  }
  const button = (text, tool, args, tone = '') => h('button', { type: 'button', class: 'r-btn ' + tone, onclick: () => action(tool, args) }, text);
  const field = (label, input) => h('label', { class: 'r-field' }, h('span', { class: 'r-flabel' }, label), input);
  function render(state) {
    body.replaceChildren(); body.setAttribute('aria-busy', 'false');
    if (!state) { badge.textContent = 'Unavailable'; return; }
    badge.textContent = state.connection === 'connected' ? state.paused ? 'Paused' : 'Connected' :
      ({ unpaired: 'Not paired', disconnected: 'Disconnected', upgrade: 'Update Orbit' }[state.connection] || 'Unavailable');
    if (state.message) body.append(h('p', { class: 'r-callout', role: 'status' }, state.message));
    if (state.connection !== 'connected') {
      const code = h('input', { class: 'r-input', name: 'code', placeholder: 'TRG-7KQ4-M2XD', required: true, autocomplete: 'off', maxLength: 13 });
      const label = h('input', { class: 'r-input', name: 'installLabel', value: 'Orbit', required: true, maxLength: 120 });
      const base = h('input', { class: 'r-input', type: 'url', name: 'baseUrl', required: true,
        value: state.baseUrl || 'https://triage.studioanchor.app/api/bridge/v1' });
      const submit = h('button', { class: 'r-btn primary', type: 'submit' }, 'Pair with Triage');
      const form = h('form', { class: 'r-card', onsubmit: event => {
        event.preventDefault(); const args = { code: code.value, baseUrl: base.value, installLabel: label.value };
        code.value = ''; void action('triage_pair', args);
      } }, h('h2', {}, 'Connect your support inbox'),
      h('p', { class: 'r-help' }, 'In Triage, open Settings → Dev tool and create a pairing code. Choose which projects can receive fix requests after pairing.'),
      field('Pairing code', code), field('Install label', label), field('Triage bridge address', base), submit);
      body.append(form);
      if (state.connection !== 'unpaired') body.append(button('Unpair', 'triage_unpair', {}, 'danger'));
    } else {
      body.append(h('section', { class: 'r-card' }, h('h2', {}, state.workspace?.name || 'Paired with Triage'),
        h('p', { class: 'r-help' }, state.workspace?.handle ? '@' + state.workspace.handle : 'Connected install'),
        h('div', { class: 'r-row' }, button('Sync now', 'triage_sync_now', {}, 'primary'),
          button(state.paused ? 'Resume' : 'Pause', 'triage_pause', { paused: !state.paused }), button('Unpair', 'triage_unpair', {}, 'danger')),
        h('dl', {}, h('dt', {}, 'Last sync'), h('dd', {}, relative(state.lastSync, false)),
          h('dt', {}, 'Next check-in'), h('dd', {}, relative(state.nextCheckIn, true)),
          h('dt', {}, 'Awaiting approval'), h('dd', {}, `${state.pendingCount} / 5`))));
      if (state.paused) body.append(h('p', { class: 'r-callout' }, 'Paused. Orbit will report linked requests and check in, but will not claim new requests.'));
      if (state.pendingCount >= 5) body.append(h('p', { class: 'r-callout' }, 'Five requests are awaiting review or approval. Review them in Orbit before more requests arrive.'));
      const choices = h('fieldset', {}, h('legend', {}, 'Allowed projects'));
      for (const project of state.projects) {
        const checkbox = h('input', { type: 'checkbox', checked: project.allowed, value: project.slug, onchange: () => {
          const selected = [...choices.querySelectorAll('input:checked')].map(el => el.value);
          void action('triage_set_allowed', { projects: selected });
        } });
        choices.append(h('label', { class: 'r-project' }, checkbox, project.name));
      }
      if (!state.projects.length) choices.append(h('p', { class: 'r-help' }, 'Register a project in Orbit to allow it here.'));
      body.append(h('section', { class: 'r-card' }, choices,
        h('p', { class: 'r-help' }, 'Only selected projects are shared with Triage. New projects start off.')));
      const list = h('ul', {});
      for (const item of state.linked) list.append(h('li', { class: 'r-request' },
        h('b', {}, item.promptNumber ? `#${item.promptNumber}` : item.orbitRowId ? `Row ${item.orbitRowId}` : 'Recovering'),
        h('span', {}, [item.phase, item.status].filter(Boolean).join(' · '))));
      if (!state.linked.length) list.append(h('li', { class: 'r-help' }, 'No linked requests yet. Allow a project to receive your first fix request.'));
      body.append(h('section', { class: 'r-card' }, h('h2', {}, 'Linked requests'), list));
    }
  }
  // Relative labels make last sync and next check-in useful without exposing machine metadata.
  function relative(value, future) {
    if (value == null) return future ? 'Stopped' : 'Never';
    const seconds = Math.max(0, Math.round((future ? value - Date.now() : Date.now() - value) / 1000));
    const text = seconds < 60 ? `${seconds}s` : `${Math.ceil(seconds / 60)} min`;
    return future ? `In ${text}` : `${text} ago`;
  }
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.data?.type !== 'orbit:theme') return;
    const { mode, tokens } = event.data;
    document.documentElement.classList.toggle('dark', mode === 'dark');
    document.documentElement.classList.toggle('light', mode !== 'dark');
    for (const [key, value] of Object.entries(tokens || {})) {
      if (/^--(?:parchment|theme-color)-[a-z-]+$/.test(key) && typeof value === 'string') document.documentElement.style.setProperty(key, value);
    }
  });
  window.parent.postMessage({ type: 'orbit:theme-request' }, '*');
  async function refresh() {
    try { if (!busy) { current = await call('triage_status'); render(current); } }
    catch { if (!current) { badge.textContent = 'Unavailable'; body.textContent = 'Triage is starting. Reopen the panel to try again.'; } }
    polling = setTimeout(refresh, 30000);
  }
  window.addEventListener('pagehide', () => clearTimeout(polling));
  void refresh();
})();
