// Settings v2 RowGroup/Row primitives own spacing, typography and both themes.
(function (global) {
  'use strict';
  const state = { swarms: [], error: '', pending: new Set(), limits: new Map() };
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const number = n => n == null ? 'unmetered' : Number(n).toLocaleString();
  function render() {
    const host = global.document?.getElementById('swarm-plans');
    if (host) host.innerHTML = html();
  }
  async function load() {
    try {
      const response = await global.fetch('/api/swarms', { cache: 'no-store' });
      const body = await response.json(); if (!response.ok) throw new Error(body.error || 'Could not read swarms');
      state.swarms = body.swarms; state.error = '';
    } catch (e) { state.error = e.message; }
    render();
  }
  function button(s, actionName, label) {
    return `<button class="sr-btn" type="button" onclick="OrbitSwarmPanel.action('${esc(s.id)}','${actionName}')"${state.pending.has(s.id) && actionName !== 'stop' ? ' disabled' : ''}>${label}</button>`;
  }
  function limitField(s, key, label, suffix) {
    const values = state.limits.get(s.id) || s.plan.guardrails;
    return global._st2Row(label, '', global._st2NumField(key, values[key] ?? '', {
      label, min: 0, suffix, onchange: `OrbitSwarmPanel.limit('${s.id}','${key}',this.value)`,
    }), { compact: true });
  }
  function card(s) {
    const g = s.plan.guardrails;
    const totals = s.runtime.members.reduce((a, m) => ({ tokens: a.tokens + (m.tokens || 0), spend: a.spend + (m.spendUsd || 0) }), { tokens: 0, spend: s.runtime.unattributedSpendUsd || 0 });
    const actions = s.state === 'proposed' ? button(s, 'start', 'Approve and start swarm') + (state.pending.has(s.id) ? button(s, 'stop', 'Stop swarm') : '')
      : ['starting', 'running', 'stopping'].includes(s.state) ? button(s, 'stop', s.state === 'stopping' ? 'Retry stop' : 'Stop swarm') : '';
    const rows = [global._st2Row(s.plan.goal, `${s.state} · Bridge ${s.threadCode}`, actions, { icon: 'groups' })];
    for (const m of s.runtime.members) {
      const disclosure = s.disclosures.find(d => d.memberId === m.id);
      rows.push(global._st2Row(`${m.id} · ${m.agentId} / ${m.modelId}`, `${m.role} · ${m.nodeId} · ${m.project} · ${m.workspaceRoot}\n${m.error || ''}\n${disclosure?.text || ''}`,
        `<span class="sr-chip">${esc(m.state)}</span><span class="sr-helper">${esc(number(m.tokens))} tokens · $${Number(m.spendUsd || 0).toFixed(4)}</span>`, { compact: true }));
    }
    rows.push(global._st2Row('Owner guardrails', `${g.wallClockMs / 60000} minutes · ${number(totals.tokens)} / ${number(g.totalTokens)} measured tokens · $${totals.spend.toFixed(4)} / $${g.spendUsd} paid spend · ${g.perMemberTokens ? number(g.perMemberTokens) + ' tokens per member' : 'no individual token cap'}${g.endAt ? ' · explicit end time set' : ''}`, '', { compact: true }));
    rows.push(global._st2Row('Queue access', s.plan.queueMembers.join(', ') || 'Nobody', '', { compact: true }));
    rows.push(global._st2Row('Spend coverage', s.spendDisclosure, '', { compact: true }));
    if (s.noProgressAlert) rows.push(global._st2Row('No progress alert', 'Members repeated evidence. The swarm remains active within its limits.', '<span class="sr-chip">Attention</span>', { compact: true }));
    for (const note of s.lastNotes || []) rows.push(global._st2Row('Bridge note', note.body, '', { compact: true }));
    if (s.runtime.summary) rows.push(global._st2Row('Swarm summary', JSON.stringify(s.runtime.summary, null, 2), '', { compact: true }));
    if (s.runtime.summaryDeliveryError) rows.push(global._st2Row('Summary delivery failed', s.runtime.summaryDeliveryError, '', { compact: true }));
    let extension = '';
    if (s.state === 'running') extension = `<details><summary class="sr-helper">Extend limits</summary>${global._st2RowGroup([
      limitField(s, 'wallClockMs', 'Total wall-clock limit', 'ms'), limitField(s, 'totalTokens', 'Total token cap', 'tokens'),
      limitField(s, 'spendUsd', 'Paid-spend cap', 'USD'), limitField(s, 'perMemberTokens', 'Per-member token cap (optional)', 'tokens'),
      limitField(s, 'endAt', 'End time (optional, epoch milliseconds)', 'ms'),
      global._st2Row('Confirm extension', 'The owner confirms the new limits in a native dialog.', button(s, 'extend', 'Extend limits')),
    ])}</details>`;
    return `${global._st2RowGroup(rows)}${extension}`;
  }
  function html() {
    if (typeof global._st2Row !== 'function') return '';
    return `${global._st2SectionLabel('Swarm plans and live members', true)}
      <p class="sr-helper">Propose a plan with orbit_swarm_propose. Approve its full roster and limits here once.</p>
      <button class="sr-btn" type="button" onclick="OrbitSwarmPanel.load()">Refresh swarms</button>
      ${state.error ? `<p class="sr-helper" role="alert">${esc(state.error)}</p>` : ''}
      ${state.swarms.length ? state.swarms.map(card).join('') : '<p class="sr-helper">No swarm plans on this machine.</p>'}`;
  }
  function limit(id, key, value) {
    const s = state.swarms.find(x => x.id === id); if (!s) return;
    const limits = { ...(state.limits.get(id) || s.plan.guardrails) };
    limits[key] = value === '' && ['endAt', 'perMemberTokens'].includes(key) ? null : Number(value);
    state.limits.set(id, limits);
  }
  async function action(id, actionName) {
    if (state.pending.has(id) && actionName !== 'stop') return;
    let actionError = '';
    try {
      if (!global.orbit?.swarm?.request) throw new Error('Open Orbit desktop to control a swarm.');
      const s = state.swarms.find(x => x.id === id);
      // Invoke before the first await so preload sees the actual owner activation.
      const result = global.orbit.swarm.request({ id, action: actionName, ...(actionName === 'extend' ? { guardrails: state.limits.get(id) || s.plan.guardrails } : {}) });
      state.pending.add(id); render(); await result;
    } catch (e) { actionError = e.message; }
    finally { state.pending.delete(id); render(); }
    await load();
    if (actionError) { state.error = actionError; render(); }
  }
  global.OrbitSwarmPanel = { state, html, load, action, limit };
  // Same refresh cadence as Bridge's wake retry, only while this panel is visible.
  global.setInterval?.(() => {
    const host = global.document?.getElementById('swarm-plans');
    if (host?.getClientRects().length && !global.document.hidden && !state.pending.size) void load();
  }, 15000);
})(typeof window === 'undefined' ? globalThis : window);
