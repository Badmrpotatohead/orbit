/* Plain DOM, Reach/Triage panel conventions. Only this plugin's panel tools are called. */
(function () {
  'use strict';
  const body = document.getElementById('body');
  const badge = document.getElementById('connection');
  const LABELS = { awaiting_approval: 'Awaiting approval', running: 'Running', completed: 'Completed', partial: 'Partial',
    failed: 'Failed', cancelled: 'Cancelled', sent_back: 'Sent back (re-queue)' };
  let current, busy = false, polling, notice = null;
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
    const response = await fetch('/api/plugins/orbit-itsaplan/call-tool', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tool, args }),
    });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error('itsaplan could not complete this action.');
    if (data.result?.error) throw new Error(String(data.result.error));
    return data.result;
  }
  async function action(tool, args) {
    if (busy) return;
    busy = true; notice = null;
    body.querySelectorAll('button, input, select').forEach(el => { el.disabled = true; });
    try { current = await call(tool, args); }
    catch (error) { notice = error.message || 'itsaplan could not complete this action.'; }
    finally { busy = false; render(current); }
  }
  const button = (text, tool, args, tone = '') => h('button', { type: 'button', class: 'r-btn ' + tone, onclick: () => action(tool, args) }, text);
  const field = (label, input) => h('label', { class: 'r-field' }, h('span', { class: 'r-flabel' }, label), input);
  function when(value, future) {
    if (value == null) return future ? 'Stopped' : 'Never';
    const seconds = Math.max(0, Math.round((future ? value - Date.now() : Date.now() - value) / 1000));
    const text = seconds < 60 ? `${seconds}s` : `${Math.ceil(seconds / 60)} min`;
    return future ? `In ${text}` : `${text} ago`;
  }
  function pairForm(state, first) {
    const base = h('input', { class: 'r-input', type: 'url', name: 'baseUrl', required: true, value: state.instance || state.defaultBaseUrl || 'http://localhost:3000', readOnly: !first });
    const key = h('input', { class: 'r-input', type: 'password', name: 'apiKey', required: true, autocomplete: 'off', spellcheck: false, maxLength: 512 });
    const label = h('input', { class: 'r-input', name: 'label', value: 'itsaplan agent', required: true, maxLength: 80 });
    return h('form', { class: 'r-card', onsubmit: event => {
      event.preventDefault();
      const args = { baseUrl: base.value, apiKey: key.value, label: label.value };
      key.value = ''; // The key never stays in the page.
      void action('itsaplan_pair', args);
    } }, h('h2', {}, first ? 'Connect itsaplan' : 'Pair another agent'),
    h('p', { class: 'r-help' }, 'In itsaplan, create an external agent and copy its API key. Leave its endpoint URL empty: Orbit fetches the agent\'s work itself.'),
    field('itsaplan address', base), field('Agent API key', key), field('Label', label),
    h('button', { class: 'r-btn primary', type: 'submit' }, 'Pair agent'));
  }
  function mappingCard(state, project) {
    const mapping = project.mapping || { orbitProject: null, states: {} };
    const orbit = h('select', { class: 'r-select', name: 'orbitProject' }, h('option', { value: '' }, 'Not connected'),
      state.orbitProjects.map(p => h('option', { value: p.slug, selected: p.slug === mapping.orbitProject }, p.name)));
    const selects = {};
    const rows = state.lifecycles.map(key => {
      const select = h('select', { class: 'r-select', name: key },
        h('option', { value: '' }, key === 'sent_back' ? 'Off' : 'Comment only'),
        project.columns.map(c => h('option', { value: String(c.id), selected: mapping.states?.[key] === c.id }, c.name)));
      selects[key] = select;
      return [h('span', { class: 'r-flabel' }, LABELS[key] || key), select];
    });
    const save = h('button', { type: 'button', class: 'r-btn primary', onclick: () => {
      const states = {};
      for (const [key, select] of Object.entries(selects)) states[key] = select.value === '' ? null : Number(select.value);
      void action('itsaplan_set_mapping', { itsaplanProjectId: project.id, orbitProject: orbit.value || null, states });
    } }, 'Save mapping');
    return h('section', { class: 'r-card' }, h('h2', {}, project.name),
      h('p', { class: 'r-help' }, project.ref),
      field('Orbit project', orbit),
      h('p', { class: 'r-help' }, project.columns.length ? 'When an Orbit prompt for a card reaches a lifecycle, Orbit comments on the card and moves it to the state you choose.'
        : 'No states loaded. Refresh projects.'),
      h('div', { class: 'r-map' }, rows.flat()), save);
  }
  function render(state) {
    body.replaceChildren(); body.setAttribute('aria-busy', 'false');
    if (notice) body.append(h('p', { class: 'r-callout r-error', role: 'alert' }, notice));
    if (!state) { badge.textContent = 'Unavailable'; return; }
    badge.textContent = { unpaired: 'Not paired', connected: 'Connected', attention: 'Needs attention' }[state.connection] || 'Unavailable';
    if (!state.agents.length) { body.append(pairForm(state, true)); return; }
    body.append(h('section', { class: 'r-card' }, h('h2', {}, 'Agents'), h('p', { class: 'r-help' }, state.instance || ''),
      h('ul', {}, state.agents.map(agent => h('li', { class: 'r-request' },
        h('span', {}, h('b', {}, agent.label), ` · ${agent.connection.replace('_', ' ')} · polled ${when(agent.lastPoll, false)}`,
          agent.lastError ? ` · ${agent.lastError}` : '', agent.message ? h('div', { class: 'r-help' }, agent.message) : null),
        button('Unpair', 'itsaplan_unpair', { slot: agent.slot }, 'danger')))),
      h('div', { class: 'r-row' }, button('Sync now', 'itsaplan_sync_now', {}, 'primary'), button('Refresh projects', 'itsaplan_refresh', {}))));
    const wb = state.writeBack;
    body.append(h('section', { class: 'r-card' }, h('h2', {}, 'Write-back'),
      h('dl', {}, h('dt', {}, 'Pending'), h('dd', {}, String(wb.pending)),
        h('dt', {}, 'Last'), h('dd', {}, wb.last ? `${wb.last.ok ? 'Delivered' : 'Failed'} · ${wb.last.identifier || ''} ${LABELS[wb.last.lifecycle] || ''} · ${when(wb.last.at, false)}` : 'Nothing yet'),
        h('dt', {}, 'Awaiting a run result'), h('dd', {}, String(state.runs.awaitingResult))),
      wb.failing.length ? h('ul', {}, wb.failing.map(item => h('li', { class: 'r-request' },
        h('b', {}, `${item.identifier || ''} #${item.promptNumber ?? '?'}`), h('span', {}, `${LABELS[item.lifecycle] || item.lifecycle} · ${item.attempts} tries · ${item.lastError || ''}`)))) : null));
    if (!state.itsaplanProjects.length) body.append(h('p', { class: 'r-callout' }, 'No itsaplan projects yet. Add the agent to a project in itsaplan, then Refresh projects.'));
    for (const project of state.itsaplanProjects) body.append(mappingCard(state, project));
    const list = h('ul', {});
    for (const item of state.linked) list.append(h('li', { class: 'r-request' }, h('b', {}, item.promptNumber ? `#${item.promptNumber}` : 'Queued'),
      h('span', {}, [item.identifier, item.kind === 'requeue' ? 'send-back' : null, LABELS[item.lifecycle] || 'Waiting'].filter(Boolean).join(' · '))));
    if (!state.linked.length) list.append(h('li', { class: 'r-help' }, 'No linked cards yet. Assign a card to the agent in itsaplan.'));
    body.append(h('section', { class: 'r-card' }, h('h2', {}, 'Linked cards'), list));
    body.append(h('p', { class: 'r-help' }, 'Auto-fire is not available: ' + (state.autoFire?.reason || 'every prompt waits for your approval.')));
    body.append(pairForm(state, false));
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
    try { if (!busy && !body.contains(document.activeElement)) { current = await call('itsaplan_status'); render(current); } }
    catch { if (!current) { badge.textContent = 'Unavailable'; body.textContent = 'itsaplan is starting. Reopen the panel to try again.'; } }
    polling = setTimeout(refresh, 30000);
  }
  window.addEventListener('pagehide', () => clearTimeout(polling));
  void refresh();
})();
