/* Reach for Orbit — pop-out sequence editor.
 *
 * Opened from the Reach panel through Orbit's plugin:openWindow bridge as
 *   editor.html?seq=<sequenceId>[&step=<n>]   edit a draft (or view a live sequence read-only)
 *   editor.html?mode=new                      start a new draft
 * Same origin as the panel, so it uses the same plugin call-tool route. Drafts
 * autosave through reach_update_draft_sequence (the whole step list). Nothing
 * here sends email to anyone outside the workspace: "Send test" only reaches
 * workspace members (Reach refuses anything else) and Activate goes through
 * Orbit's approval popup.
 */
(function () {
  'use strict';

  const PLUGIN = 'orbit-reach';
  const SAVE_DEBOUNCE_MS = 1200;
  const PREVIEW_DEBOUNCE_MS = 650;
  const SUBJECT_SOFT_MAX = 80;
  const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
  const MAX_SOURCE_IMAGE_BYTES = 5 * 1024 * 1024;
  // Reach steps have no preview-text column; the editor keeps it as a hidden
  // preheader at the top of the body, the standard way inbox previews are set.
  const PREHEADER_RE = /^\s*<div\b[^>]*style="[^"]*display:\s*none[^"]*"[^>]*>([\s\S]*?)<\/div>/i;
  const bus = (() => { try { return new BroadcastChannel('orbit-reach'); } catch { return null; } })();

  // ── tiny DOM helpers (same shape as panel.js) ────────────────────────────
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'style') {
          if (typeof v === 'string') el.style.cssText = v;
          else for (const [sk, sv] of Object.entries(v)) if (sv !== null && sv !== undefined) el.style[sk] = sv;
        } else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'value') el.value = v;
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, String(v));
      }
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false || kid === true) continue;
      el.appendChild(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const frag = (...kids) => { const f = document.createDocumentFragment(); for (const k of kids.flat(Infinity)) if (k !== null && k !== undefined && k !== false) f.appendChild(k instanceof Node ? k : document.createTextNode(String(k))); return f; };
  function ic(name, size, opts) {
    const o = opts || {};
    return h('span', { class: 'msr' + (o.fill ? ' fill' : '') + (o.spin ? ' r-spin' : ''), 'aria-hidden': 'true', style: Object.assign({ fontSize: (size || 16) + 'px', color: o.color || null }, o.style || {}) }, name);
  }
  const $ = (id) => document.getElementById(id);
  const pill = (status) => h('span', { class: 'r-pill ' + status }, status);
  const tagChip = (t) => h('span', { class: 'r-tagchip' }, ic('sell', 12), t);
  function subjectNodes(text) {
    return String(text || '').split(/(\{\{\s*\w+\s*\}\})/g).filter(Boolean)
      .map((p) => (/^\{\{/.test(p) ? h('span', { class: 'r-var' }, p.replace(/\s+/g, '')) : p));
  }
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v.toLocaleString('en-US') : '—');
  const UNIT = { min: 'minute', hour: 'hour', day: 'day', week: 'week' };
  const waitText = (v, u) => (Number(v) || 0) + ' ' + (UNIT[u] || u || 'day') + ((Number(v) || 0) === 1 ? '' : 's');
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // ── state ────────────────────────────────────────────────────────────────
  const q = new URLSearchParams(location.search);
  const E = {
    phase: 'loading', // loading | new | edit | error
    error: null,
    seqId: q.get('seq'),
    seq: null, // { id, name, status, triggerType, triggerTagName }
    steps: [],
    sel: null, // step index | 'trigger'
    insertAt: null,
    status: null, // reach_status
    senders: [], tags: [], members: [], stats: null, signup: null,
    save: { dirty: false, saving: false, savedAt: 0, error: null, invalid: null },
    preview: { html: null, subject: '', fromName: '', fromAddress: '', to: '', loading: false, error: null, device: 'desktop', as: 'sample' },
    testTo: null, test: null,
    menu: null, dialog: null, toast: null,
    draft: { name: 'Welcome series', triggerType: 'tag_added', tag: '', creating: false, error: null },
    lastFocus: 'body',
  };

  // ── Orbit plumbing ───────────────────────────────────────────────────────
  async function callTool(tool, args, opts) {
    const timeoutMs = opts && opts.timeoutMs !== undefined ? opts.timeoutMs : 20_000;
    const ctrl = timeoutMs ? new AbortController() : null;
    const timer = timeoutMs ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetch('/api/plugins/' + PLUGIN + '/call-tool', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool, args: args || {} }), signal: ctrl ? ctrl.signal : undefined,
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(body.error || 'HTTP ' + res.status), { tool });
      const result = body.result;
      if (result && typeof result === 'object' && result.error) throw Object.assign(new Error(result.error), { tool, result });
      return result;
    } catch (err) {
      if (err && err.name === 'AbortError') throw Object.assign(new Error('Reach did not answer in ' + timeoutMs / 1000 + ' s'), { tool, timeout: true });
      throw err;
    } finally { if (timer) clearTimeout(timer); }
  }
  const announce = (msg) => { try { if (bus) bus.postMessage(Object.assign({ from: 'editor' }, msg)); } catch { /* ignore */ } };

  // ── model helpers ────────────────────────────────────────────────────────
  const editable = () => E.phase === 'edit' && E.seq && E.seq.status === 'draft';
  const readOnly = () => E.phase === 'edit' && E.seq && E.seq.status !== 'draft';
  const isEmail = (s) => s && s.kind === 'email';
  function splitBody(html) {
    const m = PREHEADER_RE.exec(String(html || ''));
    if (!m) return { preheader: '', body: String(html || '') };
    const tmp = document.createElement('div'); tmp.innerHTML = m[1];
    return { preheader: tmp.textContent || '', body: String(html).slice(m[0].length) };
  }
  function joinBody(preheader, body) {
    const text = String(preheader || '').trim();
    return (text ? '<div style="display:none;max-height:0;overflow:hidden">' + esc(text) + '</div>' : '') + String(body || '');
  }
  function fromDetail(step) {
    if (step.kind === 'email') {
      const parts = splitBody(step.bodyHtml);
      return { kind: 'email', subject: step.subject || '', body: parts.body, preheader: parts.preheader, bodyText: step.bodyText || null, fromName: step.fromName || null, fromEmail: step.fromEmail || null };
    }
    if (step.kind === 'wait') return { kind: 'wait', waitValue: step.waitValue ?? 1, waitUnit: step.waitUnit || 'day' };
    return { kind: 'branch', branchCondition: step.branchCondition || 'clicked', branchTagName: step.branchTagName || '', waitValue: step.waitValue ?? 0, waitUnit: step.waitUnit || 'day', yesStep: step.yesStep, noStep: step.noStep };
  }
  function serialize(steps) {
    return steps.map((s) => {
      if (s.kind === 'email') {
        const out = { kind: 'email', subject: s.subject.trim(), bodyHtml: joinBody(s.preheader, s.body) };
        if (s.fromName) out.fromName = s.fromName;
        return out;
      }
      if (s.kind === 'wait') return { kind: 'wait', waitValue: Number(s.waitValue) || 0, waitUnit: s.waitUnit };
      const out = { kind: 'branch', branchCondition: s.branchCondition, waitValue: Number(s.waitValue) || 0, waitUnit: s.waitUnit, yesStep: s.yesStep, noStep: s.noStep };
      if (s.branchCondition === 'tag_added') out.branchTagName = (s.branchTagName || '').trim();
      return out;
    });
  }
  const bodyIsEmpty = (html) => { const d = document.createElement('div'); d.innerHTML = html || ''; return !d.textContent.trim() && !d.querySelector('img'); };
  function validate(steps) {
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (s.kind === 'email') {
        if (!s.subject.trim()) return 'Step ' + (i + 1) + ' needs a subject.';
        if (bodyIsEmpty(s.body)) return 'Step ' + (i + 1) + ' needs some text.';
      }
      if (s.kind === 'branch') {
        for (const [k, w] of [['yesStep', 'YES'], ['noStep', 'NO']]) {
          if (!Number.isInteger(s[k]) || s[k] < 0 || s[k] >= steps.length || s[k] === i) return 'Step ' + (i + 1) + ' needs a ' + w + ' step to go to.';
        }
        if (s.branchCondition === 'tag_added' && !(s.branchTagName || '').trim()) return 'Step ' + (i + 1) + ' needs a tag to check.';
      }
    }
    return null;
  }
  function remap(steps, fn) {
    for (const s of steps) if (s.kind === 'branch') { s.yesStep = fn(s.yesStep); s.noStep = fn(s.noStep); }
  }
  function newStep(kind) {
    if (kind === 'wait') return { kind: 'wait', waitValue: 1, waitUnit: 'day' };
    if (kind === 'branch') return { kind: 'branch', branchCondition: 'clicked', branchTagName: '', waitValue: 2, waitUnit: 'day', yesStep: null, noStep: null };
    return { kind: 'email', subject: '', preheader: '', body: '<p>Hi {{first_name}},</p><p><br></p>', bodyText: null, fromName: null };
  }
  function insertStep(at, kind) {
    const steps = E.steps;
    remap(steps, (x) => (Number.isInteger(x) && x >= at ? x + 1 : x));
    const step = newStep(kind);
    steps.splice(at, 0, step);
    if (kind === 'branch') {
      // A branch needs somewhere to send each answer. Point it at the next two
      // steps, adding emails when the list ends.
      while (steps.length < at + 3) { remap(steps, (x) => x); steps.push(newStep('email')); }
      step.yesStep = at + 1; step.noStep = at + 2;
    }
    E.sel = at; E.insertAt = null;
    changed(true);
  }
  function deleteStep(i) {
    const steps = E.steps;
    steps.splice(i, 1);
    remap(steps, (x) => (!Number.isInteger(x) ? x : x > i ? x - 1 : x === i ? Math.min(i, steps.length - 1) : x));
    E.sel = steps.length ? Math.min(i, steps.length - 1) : 'trigger';
    changed(true);
  }
  const prevEmailIndex = (i) => { for (let k = i - 1; k >= 0; k--) if (isEmail(E.steps[k])) return k; return -1; };
  const stepTitle = (s) => (s.kind === 'email' ? (s.subject.trim() || 'Untitled email') : s.kind === 'wait' ? 'Wait ' + waitText(s.waitValue, s.waitUnit) : branchQuestion(s, E.steps.indexOf(s)));
  function branchQuestion(s, i) {
    const pe = prevEmailIndex(i);
    if (s.branchCondition === 'tag_added') return 'Tagged ' + (s.branchTagName || '…') + '?';
    return (s.branchCondition === 'opened' ? 'Opened' : 'Clicked') + (pe >= 0 ? ' email ' + (pe + 1) : ' the last email') + '?';
  }

  // ── saving ───────────────────────────────────────────────────────────────
  let saveTimer = null;
  function changed(structural) {
    if (!editable()) return;
    E.save.dirty = true;
    E.save.invalid = validate(E.steps);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, SAVE_DEBOUNCE_MS);
    if (structural) render(); else { renderTitle(); renderTimeline(); }
    schedulePreview();
  }
  async function save() {
    clearTimeout(saveTimer);
    if (!editable() || !E.save.dirty) return true;
    if (E.save.saving) { saveTimer = setTimeout(save, 400); return false; }
    E.save.invalid = validate(E.steps);
    if (E.save.invalid) { renderTitle(); return false; }
    E.save.saving = true; E.save.error = null; renderTitle();
    const snapshot = JSON.stringify(serialize(E.steps));
    try {
      await callTool('reach_update_draft_sequence', { sequenceId: E.seq.id, steps: JSON.parse(snapshot) }, { timeoutMs: 30_000 });
      E.save.savedAt = Date.now();
      E.save.dirty = JSON.stringify(serialize(E.steps)) !== snapshot;
      announce({ type: 'sequence-saved', id: E.seq.id });
      if (E.save.dirty) saveTimer = setTimeout(save, SAVE_DEBOUNCE_MS);
    } catch (err) {
      E.save.error = err.message;
    } finally {
      E.save.saving = false;
      renderTitle();
    }
    return !E.save.error;
  }
  setInterval(() => { if (E.phase === 'edit') renderTitle(); }, 1000);
  window.addEventListener('beforeunload', (e) => { if (E.save.dirty && editable()) { save(); e.preventDefault(); e.returnValue = ''; } });

  // ── preview ──────────────────────────────────────────────────────────────
  let previewTimer = null; let previewSeq = 0;
  function schedulePreview() { clearTimeout(previewTimer); previewTimer = setTimeout(loadPreview, PREVIEW_DEBOUNCE_MS); }
  function previewVars() {
    const p = E.preview;
    if (p.as === 'sample') return { vars: { first_name: 'Maya', email: 'maya@example.com' }, to: 'maya@example.com', label: 'Maya (sample)' };
    if (p.as === 'blank') return { vars: { email: 'someone@example.com' }, to: 'someone@example.com', label: 'someone with no first name' };
    const m = E.members.find((x) => x.email === p.as);
    if (m) return { vars: { first_name: (m.name || '').split(/\s+/)[0] || undefined, email: m.email }, to: m.email, label: m.name || m.email };
    return { vars: {}, to: '', label: '' };
  }
  async function loadPreview() {
    const step = typeof E.sel === 'number' ? E.steps[E.sel] : null;
    if (!E.seq || !isEmail(step)) return;
    if (!step.subject.trim() || bodyIsEmpty(step.body)) { E.preview.html = null; E.preview.error = 'Write a subject and some text to see the preview.'; renderRight(); return; }
    const mine = ++previewSeq;
    const who = previewVars();
    E.preview.loading = true; renderPreviewStatus();
    try {
      const args = { sequenceId: E.seq.id, subject: step.subject, bodyHtml: joinBody(step.preheader, step.body) };
      if (who.vars && Object.keys(who.vars).length) args.sampleVars = Object.fromEntries(Object.entries(who.vars).filter(([, v]) => v));
      const r = await callTool('reach_preview_email', args);
      if (mine !== previewSeq) return;
      Object.assign(E.preview, { html: r.html || '', subject: r.subject || step.subject, fromName: r.fromName || '', fromAddress: r.fromAddress || '', to: who.to, error: null });
    } catch (err) {
      if (mine !== previewSeq) return;
      E.preview.error = err.message;
    } finally {
      if (mine === previewSeq) { E.preview.loading = false; renderRight(); }
    }
  }

  // ── loading ──────────────────────────────────────────────────────────────
  async function boot() {
    try {
      const [status, senders, tags, members] = await Promise.all([
        callTool('reach_status'),
        callTool('reach_list_senders').catch(() => null),
        callTool('reach_list_tags').catch(() => null),
        callTool('reach_list_members').catch(() => null),
      ]);
      if (!E.seqId) E.signup = await callTool('reach_signup_activity').catch(() => null);
      E.status = status;
      if (!status || !status.connected) throw new Error('Reach isn\'t connected in Orbit yet. Connect it in the Reach panel first.');
      E.senders = (senders && (senders.senders || senders)) || [];
      E.tags = (tags && (tags.tags || tags)) || [];
      E.members = (members && (members.members || members)) || [];
      if (!Array.isArray(E.senders)) E.senders = [];
      if (!Array.isArray(E.tags)) E.tags = [];
      if (!Array.isArray(E.members)) E.members = [];
      E.testTo = E.members.length ? (E.members.find((m) => m.role === 'owner') || E.members[0]).email : null;
      if (E.seqId) await loadSequence(E.seqId);
      else {
        E.phase = 'new';
        E.sel = 'trigger';
        E.draft.tag = q.get('tag') || (E.tags[0] && E.tags[0].name) || 'app-new-user';
        if (q.get('name')) E.draft.name = q.get('name');
      }
    } catch (err) {
      E.phase = 'error'; E.error = err.message;
    }
    render();
  }
  async function loadSequence(id) {
    const r = await callTool('reach_get_sequence', { sequenceId: id });
    const s = r && (r.sequence || r);
    if (!s || !s.id) throw new Error('Reach didn\'t return that sequence.');
    E.seqId = s.id;
    E.seq = { id: s.id, name: s.name, status: s.status, triggerType: s.triggerType, triggerTagName: s.triggerTagName };
    E.steps = (s.steps || []).map(fromDetail);
    E.phase = 'edit';
    const want = Number(q.get('step'));
    E.sel = Number.isInteger(want) && E.steps[want] ? want : (E.steps.findIndex(isEmail) >= 0 ? E.steps.findIndex(isEmail) : (E.steps.length ? 0 : 'trigger'));
    E.save = { dirty: false, saving: false, savedAt: 0, error: null, invalid: null };
    document.title = s.name + ' · Reach';
    if (E.seq.status !== 'draft') {
      callTool('reach_sequence_stats', { sequenceId: s.id, range: 'all' }).then((st) => { E.stats = st; renderTimeline(); renderBanner(); }).catch(() => {});
    }
    schedulePreview();
  }
  function switchTo(id) {
    const url = new URL(location.href); url.search = '?seq=' + encodeURIComponent(id); history.replaceState(null, '', url);
    E.seqId = id; E.phase = 'loading'; render();
    loadSequence(id).catch((err) => { E.phase = 'error'; E.error = err.message; }).finally(render);
  }

  // ── actions ──────────────────────────────────────────────────────────────
  async function createDraft() {
    const d = E.draft;
    if (!d.name.trim()) { d.error = 'Give it a name.'; render(); return; }
    if (d.triggerType === 'tag_added' && !d.tag.trim()) { d.error = 'Pick the tag that starts it.'; render(); return; }
    d.creating = true; d.error = null; render();
    try {
      const args = { name: d.name.trim(), triggerType: d.triggerType, steps: [{ kind: 'email', subject: 'Welcome aboard', bodyHtml: '<p>Hi {{first_name}},</p><p>Thanks for signing up.</p>' }] };
      if (d.triggerType === 'tag_added') args.triggerTag = d.tag.trim();
      const r = await callTool('reach_draft_sequence', args, { timeoutMs: 30_000 });
      const id = r && ((r.sequence && r.sequence.id) || r.id || r.sequenceId);
      if (!id) throw new Error('Reach didn\'t return the new draft\'s ID.');
      announce({ type: 'sequence-saved', id });
      switchTo(id);
    } catch (err) {
      d.creating = false; d.error = err.message; render();
    }
  }
  async function sendTest() {
    const step = typeof E.sel === 'number' && isEmail(E.steps[E.sel]) ? E.steps[E.sel] : E.steps.find(isEmail);
    if (!step || !E.testTo) return;
    const idx = E.steps.indexOf(step);
    E.test = { phase: 'sending' }; E.menu = null; renderTitle();
    try {
      const r = await callTool('reach_send_test', { sequenceId: E.seq.id, subject: step.subject, bodyHtml: joinBody(step.preheader, step.body), toEmail: E.testTo }, { timeoutMs: 30_000 });
      E.test = null;
      toast('check_circle', 'Test of step ' + (idx + 1) + ' sent to ' + E.testTo, (r && typeof r.remainingThisHour === 'number' ? r.remainingThisHour + ' tests left this hour · ' : '') + 'subject starts with [Test] · nobody else got it');
      announce({ type: 'test-sent', id: E.seq.id });
    } catch (err) {
      E.test = null;
      toast('error', 'The test didn\'t send', err.message, true);
    }
    renderTitle();
  }
  async function pauseToEdit() {
    E.dialog = null;
    try {
      await callTool('reach_pause_sequence', { sequenceId: E.seq.id });
      E.seq.status = 'paused';
      announce({ type: 'sequence-saved', id: E.seq.id });
      toast('pause', E.seq.name + ' is paused', 'nobody gets its emails until you resume');
    } catch (err) { toast('error', 'Pause didn\'t go through', err.message, true); }
    render();
  }
  async function duplicate() {
    const steps = serialize(E.steps);
    try {
      const args = { name: E.seq.name + ' (copy)', triggerType: E.seq.triggerType, steps };
      if (E.seq.triggerType === 'tag_added') args.triggerTag = E.seq.triggerTagName;
      const r = await callTool('reach_draft_sequence', args, { timeoutMs: 30_000 });
      const id = r && ((r.sequence && r.sequence.id) || r.id);
      announce({ type: 'sequence-saved', id });
      if (id) switchTo(id);
    } catch (err) { toast('error', 'Couldn\'t duplicate it', err.message, true); }
  }
  async function activate() {
    const d = E.dialog; d.phase = 'waiting'; d.error = null; render();
    try {
      if (!(await save())) throw new Error(E.save.invalid || E.save.error || 'The draft isn\'t saved yet.');
      const committed = await callTool('reach_panel_commit', { action: 'activate', sequenceId: E.seq.id, from: 'editor' }, { timeoutMs: 0 });
      if (committed && committed.status === 'pending_approval') {
        // The popup is still up and nobody decided. Nothing was sent.
        d.phase = 'review';
        d.error = 'Still waiting for approval in Orbit. Nothing was sent. Decide in the approval popup, then try again.';
        render();
        return;
      }
      E.dialog = null;
      E.seq.status = 'active';
      announce({ type: 'sequence-saved', id: E.seq.id });
      toast('check_circle', E.seq.name + ' is active', 'approved in Orbit · ' + (E.seq.triggerType === 'tag_added' ? 'first sends when someone is tagged' : 'first sends when you enroll someone'));
    } catch (err) {
      const r = err.result || {};
      d.phase = 'review';
      d.error = r.rejected ? 'You denied it in Orbit. Nothing was sent.' : err.message;
    }
    render();
  }
  let toastTimer = null;
  function toast(icon, title, meta, bad) {
    E.toast = { icon, title, meta, bad }; renderOverlay();
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { E.toast = null; renderOverlay(); }, 8000);
  }

  // ── video thumbnails ─────────────────────────────────────────────────────
  function readFile(file) { return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(new Error('Couldn\'t read that file.')); r.readAsDataURL(file); }); }
  function loadImage(src) { return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('That file isn\'t an image Orbit can read.')); i.src = src; }); }
  /** Shrink to email width and bake the play button in: email apps can't overlay one. */
  async function buildThumbnail(file) {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error('Use a PNG, JPG or WebP image.');
    if (file.size > MAX_SOURCE_IMAGE_BYTES) throw new Error('That image is over 5 MB.');
    const img = await loadImage(await readFile(file));
    const w = Math.min(1120, img.naturalWidth || 1120);
    const hgt = Math.round(w * (img.naturalHeight / img.naturalWidth || 9 / 16));
    const c = document.createElement('canvas'); c.width = w; c.height = hgt;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0, w, hgt);
    const r = Math.max(22, Math.round(w * 0.041));
    g.fillStyle = 'rgba(42,33,23,.72)'; g.beginPath(); g.arc(w / 2, hgt / 2, r, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#fff'; g.beginPath();
    g.moveTo(w / 2 - r * 0.32, hgt / 2 - r * 0.46); g.lineTo(w / 2 + r * 0.5, hgt / 2); g.lineTo(w / 2 - r * 0.32, hgt / 2 + r * 0.46); g.closePath(); g.fill();
    let quality = 0.86; let dataUrl = c.toDataURL('image/jpeg', quality);
    while (dataUrl.length * 0.75 > MAX_UPLOAD_BYTES && quality > 0.4) { quality -= 0.12; dataUrl = c.toDataURL('image/jpeg', quality); }
    return { dataUrl, width: w, height: hgt, name: (file.name || 'thumbnail').replace(/\.[a-z0-9]+$/i, '') + '-play.jpg' };
  }
  function videoBlockHtml(url, src, title) {
    return '<p><a href="' + esc(url) + '" target="_blank" rel="noopener"><img src="' + esc(src) + '" alt="Play video: ' + esc(title || 'video') + '" width="560" style="display:block;width:100%;max-width:560px;height:auto;border:0;border-radius:8px"></a></p>';
  }
  function videosIn(html) {
    const d = document.createElement('div'); d.innerHTML = html || '';
    return [...d.querySelectorAll('a img[alt^="Play video"]')].map((img) => ({ url: img.closest('a').getAttribute('href'), src: img.getAttribute('src'), title: img.getAttribute('alt').replace(/^Play video:\s*/, '') }));
  }
  function validVideoUrl(u) { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.href : null; } catch { return null; } }
  async function insertVideo() {
    const d = E.dialog;
    const url = validVideoUrl(d.url.trim());
    if (!url) { d.error = 'Paste a full link to the video, starting with https://'; renderOverlay(); return; }
    if (!d.thumb && !d.existingSrc) { d.error = 'Choose a thumbnail image.'; renderOverlay(); return; }
    d.phase = 'uploading'; d.error = null; renderOverlay();
    try {
      let src = d.existingSrc;
      if (d.thumb) {
        const up = await callTool('reach_upload_image', { filename: d.thumb.name, contentType: 'image/jpeg', dataBase64: d.thumb.dataUrl.split(',')[1] }, { timeoutMs: 60_000 });
        src = up && (up.url || (up.asset && up.asset.url));
        if (!src) throw new Error('Reach didn\'t return the image address.');
      }
      const step = E.steps[E.sel];
      const html = videoBlockHtml(url, src, d.title.trim() || new URL(url).hostname.replace(/^www\./, ''));
      const ed = bodyEl();
      if (d.replaceSrc && ed) {
        const old = [...ed.querySelectorAll('a img[alt^="Play video"]')].find((im) => im.getAttribute('src') === d.replaceSrc);
        const holder = old && (old.closest('p') || old.closest('a'));
        if (holder) { const t = document.createElement('div'); t.innerHTML = html; holder.replaceWith(t.firstChild); }
      } else if (ed) {
        ed.focus();
        const sel = window.getSelection();
        if (savedRange && ed.contains(savedRange.commonAncestorContainer)) { sel.removeAllRanges(); sel.addRange(savedRange); }
        else { const r = document.createRange(); r.selectNodeContents(ed); r.collapse(false); sel.removeAllRanges(); sel.addRange(r); }
        document.execCommand('insertHTML', false, html);
      }
      if (ed) step.body = ed.innerHTML;
      E.dialog = null;
      changed(true);
    } catch (err) {
      d.phase = 'edit'; d.error = err.message; renderOverlay();
    }
  }
  function removeVideo(src) {
    const ed = bodyEl(); if (!ed) return;
    const img = [...ed.querySelectorAll('a img[alt^="Play video"]')].find((im) => im.getAttribute('src') === src);
    const holder = img && (img.closest('p') || img.closest('a'));
    if (holder) holder.remove();
    E.steps[E.sel].body = ed.innerHTML;
    changed(true);
  }

  // ── body editor (kept alive across renders so typing never loses the caret)
  let bodyNode = null; let bodyNodeStep = null; let savedRange = null;
  function bodyEl() { return bodyNode && bodyNode.isConnected ? bodyNode : null; }
  function bodyEditor(step, ro) {
    if (bodyNodeStep !== step || !bodyNode) {
      bodyNode = h('div', { class: 'r-card r-ed-body', contenteditable: ro ? 'false' : 'true', role: 'textbox', 'aria-multiline': 'true', 'aria-label': 'Email body', spellcheck: 'true' });
      bodyNode.innerHTML = step.body || '';
      bodyNodeStep = step;
      bodyNode.addEventListener('input', () => { step.body = bodyNode.innerHTML; changed(false); });
      bodyNode.addEventListener('focus', () => { E.lastFocus = 'body'; });
      bodyNode.addEventListener('blur', () => { const s = window.getSelection(); if (s.rangeCount && bodyNode.contains(s.anchorNode)) savedRange = s.getRangeAt(0).cloneRange(); });
      bodyNode.addEventListener('keyup', () => { const s = window.getSelection(); if (s.rangeCount) savedRange = s.getRangeAt(0).cloneRange(); });
      bodyNode.addEventListener('mouseup', () => { const s = window.getSelection(); if (s.rangeCount) savedRange = s.getRangeAt(0).cloneRange(); });
    }
    bodyNode.className = 'r-card r-ed-body' + (ro ? ' ro' : '');
    bodyNode.setAttribute('contenteditable', ro ? 'false' : 'true');
    return bodyNode;
  }
  function format(cmd) {
    const ed = bodyEl(); if (!ed || !editable()) return;
    ed.focus();
    if (savedRange) { const s = window.getSelection(); s.removeAllRanges(); s.addRange(savedRange); }
    if (cmd === 'link') {
      const url = window.prompt('Link address (https://…)');
      const ok = url && validVideoUrl(url.trim());
      if (!ok) return;
      document.execCommand('createLink', false, ok);
    } else document.execCommand(cmd, false, null);
    E.steps[E.sel].body = ed.innerHTML;
    changed(false);
  }
  function insertVar(name) {
    const token = '{{' + name + '}}';
    const step = E.steps[E.sel];
    if (!editable() || !isEmail(step)) return;
    // Reach fills {{first_name}} in the body only (subjects go out as written), so tokens always go to the body.
    const ed = bodyEl(); if (!ed) return;
    ed.focus();
    if (savedRange && ed.contains(savedRange.commonAncestorContainer)) { const s = window.getSelection(); s.removeAllRanges(); s.addRange(savedRange); }
    document.execCommand('insertText', false, token);
    step.body = ed.innerHTML; changed(false);
  }
  function updateCounter() {
    const step = E.steps[E.sel]; const el = document.querySelector('.r-ed-count');
    if (el && step) { el.textContent = step.subject.length + ' / ' + SUBJECT_SOFT_MAX; el.classList.toggle('over', step.subject.length > SUBJECT_SOFT_MAX); }
  }

  // ── render ───────────────────────────────────────────────────────────────
  function render() { renderTitle(); renderBanner(); renderTimeline(); renderCenter(); renderRight(); renderOverlay(); }

  function savedText() {
    const s = E.save;
    if (readOnly()) return 'read-only';
    if (E.phase === 'new') return 'not saved yet · pick who gets it';
    if (s.saving) return 'saving…';
    if (s.invalid && s.dirty) return 'not saved · ' + s.invalid;
    if (s.error) return 'not saved · ' + s.error;
    if (s.dirty) return 'unsaved changes';
    if (!s.savedAt) return 'draft · saved in Reach';
    const secs = Math.max(1, Math.round((Date.now() - s.savedAt) / 1000));
    return 'draft saved ' + (secs < 60 ? secs + ' s' : Math.round(secs / 60) + ' min') + ' ago';
  }
  function renderTitle() {
    const name = E.phase === 'new' ? (E.draft.name || 'New sequence') : E.seq ? E.seq.name : 'Reach';
    const status = E.phase === 'new' ? 'draft' : E.seq ? E.seq.status : null;
    const problem = E.save.error || (E.save.invalid && E.save.dirty);
    let actions = null;
    if (E.phase === 'new') {
      // Same title-bar actions as a draft; they wake up once the draft exists.
      const owner = E.members.find((m) => m.role === 'owner') || E.members[0];
      actions = frag(
        h('button', { class: 'r-btn ghost sm', disabled: true, title: 'Pick who gets it first' }, ic('send', 14), owner ? 'Send test to ' + owner.email : 'Send test'),
        h('button', { class: 'r-btn primary sm', disabled: true, title: 'Write the first email first' }, ic('play_arrow', 15, { fill: true }), 'Activate…'));
    } else if (readOnly()) {
      actions = frag(
        h('button', { class: 'r-btn secondary sm', onclick: () => { announce({ type: 'open-results', id: E.seq.id }); toast('bar_chart', 'Results are in the Reach panel', 'Orbit switched the panel to this sequence\'s results'); } }, ic('bar_chart', 14), 'Results'),
        E.seq.status === 'active' ? h('button', { class: 'r-btn tint sm', onclick: () => { E.dialog = { kind: 'pause' }; renderOverlay(); } }, ic('pause', 14, { fill: true }), 'Pause to edit') : null);
    } else if (E.phase === 'edit') {
      const canTest = !!E.testTo && E.steps.some(isEmail);
      actions = frag(
        h('div', { style: { position: 'relative' }, 'data-menu-root': '' },
          h('div', { class: 'r-row', style: { gap: '0' } },
            h('button', { class: 'r-btn ghost sm', disabled: !canTest || !!E.test, title: E.testTo ? 'Sends the selected email to this address only' : 'Reach didn\'t list any workspace members', onclick: sendTest },
              E.test ? ic('progress_activity', 14, { spin: true }) : ic('send', 14), E.test ? 'Sending test…' : (E.testTo ? 'Send test to ' + E.testTo : 'Send test')),
            E.members.length > 1 ? h('button', { class: 'r-iconbtn sm', title: 'Choose who gets the test', 'aria-label': 'Choose test recipient', onclick: () => { E.menu = E.menu === 'test' ? null : 'test'; renderTitle(); } }, ic('expand_more', 15)) : null),
          E.menu === 'test' ? h('div', { class: 'r-menu sel r-ed-menu' },
            h('div', { class: 'r-row r-meta', style: 'gap:6px;padding:6px 10px' }, ic('group', 12), 'workspace members only'),
            E.members.map((m) => h('button', { class: 'r-menu-i' + (m.email === E.testTo ? ' hi' : ''), onclick: () => { E.testTo = m.email; E.menu = null; renderTitle(); } }, ic('person', 15), h('div', null, h('b', null, m.name || m.email), h('span', { class: 'd' }, m.email + (m.role ? ' · ' + m.role : '')))))) : null),
        h('button', { class: 'r-btn primary sm', disabled: !E.steps.some(isEmail), onclick: () => { E.dialog = { kind: 'activate', phase: 'review' }; renderOverlay(); } }, ic('play_arrow', 15, { fill: true }), 'Activate…'));
    }
    $('ed-title').replaceChildren(h('div', { class: 'r-row r-ed-title' },
      h('img', { class: 'r-logo', src: 'reach-icon.png', alt: 'Reach' }),
      h('span', { class: 'r-wordmark', title: name }, name),
      status ? pill(status) : null,
      E.phase === 'loading' ? null : h('span', { class: 'r-meta', style: { color: problem ? 'var(--yellow-ink)' : 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: '0' } }, savedText()),
      h('span', { class: 'r-sp' }),
      actions,
      h('button', { class: 'r-iconbtn', title: 'Close', 'aria-label': 'Close editor', onclick: async () => { if (E.save.dirty && editable()) await save(); window.close(); } }, ic('close', 16))));
  }

  function renderBanner() {
    let content = null;
    if (readOnly()) {
      const active = E.stats && E.stats.enrollmentCounts ? E.stats.enrollmentCounts.active : null;
      const people = typeof active === 'number' ? n(active) + (active === 1 ? ' person is' : ' people are') + ' partway through.' : '';
      content = h('div', { class: 'r-ed-banner' },
        ic('lock', 16, { color: 'var(--yellow-ink)' }),
        E.seq.status === 'active'
          ? h('span', { style: 'flex:1' }, h('b', { style: 'font-weight:600' }, 'This sequence is live, so it\'s read-only. '), people + ' Pause it to stop sends while you decide; Orbit edits drafts, so make your changes in a duplicate.')
          : h('span', { style: 'flex:1' }, h('b', { style: 'font-weight:600' }, 'This sequence is paused. '), people + ' Orbit edits drafts only. Duplicate it to change the emails, then activate the copy.'),
        h('button', { class: 'r-btn secondary sm', onclick: duplicate }, ic('content_copy', 13), 'Duplicate as draft'));
    } else if (E.phase === 'error') {
      content = h('div', { class: 'r-ed-banner err' }, ic('error', 16, { color: 'var(--red)' }), h('span', { style: 'flex:1' }, E.error), h('button', { class: 'r-btn secondary sm', onclick: () => { E.phase = 'loading'; render(); boot(); } }, ic('refresh', 13), 'Try again'));
    }
    $('ed-banner').replaceChildren(content || frag());
  }

  // timeline
  function stepNode(s, i, opts) {
    const o = opts || {};
    const st = E.stats && Array.isArray(E.stats.steps) ? E.stats.steps.find((x) => x.stepIndex === i) : null;
    const pathTargets = branchTargets();
    let sub = null;
    if (readOnly() && st && s.kind === 'email') sub = n(st.sent) + ' sent · ' + (st.sent ? ((st.opened / st.sent) * 100).toFixed(1) : '0') + '% opened';
    else if (s.kind === 'email' && videosIn(s.body).length) sub = 'has video';
    else if (s.kind === 'branch') sub = Number(s.waitValue) ? 'checked after ' + waitText(s.waitValue, s.waitUnit) : 'checked right after the step before';
    else if (pathTargets[i]) sub = pathTargets[i];
    const iconName = { email: 'mail', wait: 'hourglass_top', branch: 'call_split' }[s.kind];
    const title = s.kind === 'email' ? (s.subject.trim() ? subjectNodes(s.subject) : 'Untitled email') : stepTitle(s);
    return h('button', { class: 'r-row r-ed-node' + (E.sel === i ? ' sel' : '') + (o.small ? ' small' : ''), onclick: () => select(i) },
      h('span', { class: 'r-ed-ico ' + s.kind }, ic(iconName, 13)),
      h('div', { class: 'r-col', style: { gap: '1px', flex: '1' } },
        h('span', { class: 'r-meta k' }, (i + 1) + ' · ' + s.kind.toUpperCase()),
        h('span', { class: 't' + (s.kind === 'wait' ? ' wait' : '') + (s.kind === 'email' && !s.subject.trim() ? ' empty' : '') }, title),
        sub ? h('span', { class: 'r-meta s', style: readOnly() ? null : { color: 'var(--text-dim)' } }, sub) : null));
  }
  function branchTargets() {
    const out = {};
    E.steps.forEach((s, i) => { if (s.kind === 'branch') { if (Number.isInteger(s.yesStep)) out[s.yesStep] = 'YES path from step ' + (i + 1); if (Number.isInteger(s.noStep)) out[s.noStep] = 'NO path from step ' + (i + 1); } });
    return out;
  }
  function insertControl(at) {
    if (!editable()) return h('div', { style: { height: '6px' } });
    const open = E.insertAt === at;
    return h('div', { class: 'r-ed-ins' + (open ? ' open' : ''), 'data-menu-root': '' },
      h('button', { title: 'Add a step here', 'aria-label': 'Add a step here', onclick: () => { E.insertAt = open ? null : at; renderTimeline(); } }, ic('add', 14)),
      open ? h('div', { class: 'r-card r-ed-insmenu' }, [['mail', 'Email', 'write a new email', 'email'], ['hourglass_top', 'Wait', 'minutes, hours, days, weeks', 'wait'], ['call_split', 'Branch', 'opened, clicked, or has tag', 'branch']].map(([i, l, d, k]) =>
        h('button', { class: 'r-row', onclick: () => insertStep(at, k) }, ic(i, 15, { color: 'var(--amber)' }), h('div', { class: 'r-col', style: { gap: '0' } }, h('span', { style: 'font-size:12px;font-weight:600;color:var(--text-hi)' }, l), h('span', { style: 'font-size:10.5px;color:var(--text-muted)' }, d))))) : null);
  }
  function select(i) {
    if (E.sel === i) return;
    E.sel = i; E.insertAt = null; E.menu = null;
    E.preview.html = null; E.preview.error = null;
    renderTimeline(); renderCenter(); renderRight();
    schedulePreview();
  }
  function renderTimeline() {
    const root = $('ed-timeline');
    if (E.phase === 'loading' || E.phase === 'error') { root.replaceChildren(h('div', { class: 'r-ed-tl-head r-row' }, h('span', { class: 'r-label' }, 'steps'))); return; }
    if (E.phase === 'new') {
      root.replaceChildren(
        h('div', { class: 'r-row r-ed-tl-head' }, h('span', { class: 'r-label' }, 'steps · 1')),
        h('div', { class: 'r-ed-tl-list' },
          h('span', { style: 'position:absolute;left:32px;top:24px;height:96px;border-left:1.5px dashed var(--border-hi)' }),
          h('div', { class: 'r-row r-ed-node sel', style: 'border-color:var(--brand);box-shadow:0 0 0 3px var(--brand-dim);cursor:default' },
            h('span', { class: 'r-ed-ico new' }, ic('bolt', 13, { fill: true })),
            h('div', { class: 'r-col', style: { gap: '1px' } }, h('span', { class: 'r-meta k' }, 'START'), h('span', { class: 't' }, 'Who gets this?'), h('span', { class: 'r-meta s', style: { color: 'var(--brand-ink)' } }, 'choosing…'))),
          h('div', { style: { height: '14px' } }),
          h('div', { class: 'r-row r-ed-node', style: 'border:1px dashed var(--border-hi);background:var(--bg);cursor:default' },
            h('span', { class: 'r-ed-ico' }, ic('mail', 13)),
            h('div', { class: 'r-col', style: { gap: '1px' } }, h('span', { class: 'r-meta k' }, '1 · EMAIL'), h('span', { class: 't empty' }, 'First email · not written yet'))),
          h('div', { style: { height: '14px' } }),
          h('div', { class: 'r-ed-ins' }, h('button', { disabled: true, title: 'Pick who gets it first', 'aria-label': 'Add a step (after you pick who gets it)' }, ic('add', 14)))),
        h('div', { class: 'r-ed-tl-foot' }, h('div', { class: 'r-flabel', style: { marginBottom: '7px' } }, 'add step at end'),
          h('div', { class: 'r-row', style: { gap: '6px' } }, [['mail', 'Email'], ['hourglass_top', 'Wait'], ['call_split', 'Branch']].map(([i, l]) => h('button', { class: 'r-btn secondary sm', style: { flex: '1' }, disabled: true, title: 'Pick who gets it first' }, ic(i, 14), l)))));
      return;
    }
    const s = E.seq;
    const items = [];
    E.steps.forEach((step, i) => {
      items.push(insertControl(i));
      items.push(stepNode(step, i));
      if (step.kind === 'branch') {
        items.push(h('div', { class: 'r-ed-paths' }, [['YES', 'active', step.yesStep], ['NO', 'exited', step.noStep]].map(([lab, pc, to]) =>
          h('div', { class: 'r-row p' }, h('span', { class: 'r-pill ' + pc, style: 'height:18px;font-size:9.5px;letter-spacing:.6px' }, lab),
            ic('arrow_forward', 12, { color: 'var(--text-dim)' }),
            Number.isInteger(to) && E.steps[to] ? h('button', { class: 'r-textbtn', style: { fontSize: '11px' }, onclick: () => select(to) }, 'step ' + (to + 1) + ' · ' + stepTitle(E.steps[to]).slice(0, 34)) : h('span', { style: { color: 'var(--red)' } }, 'choose a step')))));
      }
    });
    items.push(insertControl(E.steps.length));
    root.replaceChildren(
      h('div', { class: 'r-row r-ed-tl-head' }, h('span', { class: 'r-label' }, 'steps · ' + E.steps.length), editable() ? h('span', { class: 'r-meta', style: { color: 'var(--text-dim)' } }, '+ inserts a step') : null),
      h('div', { class: 'r-ed-tl-list' },
        h('span', { class: 'r-ed-line' }),
        h('div', { class: 'r-row r-ed-trigger' + (E.sel === 'trigger' ? ' sel' : ''), onclick: () => select('trigger') },
          h('span', { class: 'r-ed-ico trigger' }, ic('bolt', 13, { fill: true })),
          s.triggerType === 'tag_added' ? frag(h('span', null, 'Starts when tagged'), tagChip(s.triggerTagName || '?')) : h('span', null, 'Starts when you enroll someone')),
        items,
        h('div', { class: 'r-row r-ed-end' }, h('span', { class: 'r-ed-ico' }, ic('flag', 13)), 'End of sequence')),
      editable()
        ? h('div', { class: 'r-ed-tl-foot' }, h('div', { class: 'r-flabel', style: { marginBottom: '7px' } }, 'add step at end'),
          h('div', { class: 'r-row', style: { gap: '6px' } }, [['mail', 'Email', 'email'], ['hourglass_top', 'Wait', 'wait'], ['call_split', 'Branch', 'branch']].map(([i, l, k]) => h('button', { class: 'r-btn secondary sm', style: { flex: '1' }, onclick: () => insertStep(E.steps.length, k) }, ic(i, 14), l))))
        : h('div', { class: 'r-row r-help r-ed-tl-ro' }, ic('lock', 14), 'Steps can\'t change while live'));
  }

  // center
  function stepHeader(i, kind, title, meta) {
    const ico = kind === 'branch' ? h('span', { class: 'r-stepno', style: 'background:var(--amber-dim);border-color:var(--amber-line);color:var(--amber)' }, ic('call_split', 14)) : h('span', { class: 'r-stepno' }, String(i + 1));
    return h('div', { class: 'r-row', style: { gap: '10px' } }, ico,
      h('div', { class: 'r-col', style: { gap: '0', flex: '1' } }, h('span', { style: 'font-size:14px;font-weight:600;color:var(--text-hi)' }, title), h('span', { class: 'r-meta' }, meta)),
      editable() ? h('button', { class: 'r-iconbtn', title: 'Delete step', 'aria-label': 'Delete step', onclick: () => deleteStep(i) }, ic('delete', 16)) : null);
  }
  function whenText(i) {
    const before = E.steps.slice(0, i);
    const lastEmail = prevEmailIndex(i);
    const waits = before.slice(lastEmail + 1).filter((s) => s.kind === 'wait');
    const pt = branchTargets()[i];
    const delay = waits.length ? waits.map((w) => waitText(w.waitValue, w.waitUnit)).join(' + ') : null;
    if (pt) return 'sends on the ' + pt.replace(' from', ' of').toLowerCase();
    if (lastEmail < 0) return delay ? 'sends ' + delay + ' after someone starts' : 'sends as soon as someone starts';
    return delay ? 'sends ' + delay + ' after email ' + (lastEmail + 1) + ' · to everyone still in the sequence' : 'sends right after email ' + (lastEmail + 1);
  }
  function emailEditor(i, s) {
    const ro = !editable();
    const sender = E.senders.find((x) => x.isDefault) || E.senders[0];
    const fromText = s.fromEmail ? (s.fromName ? s.fromName + ' <' + s.fromEmail + '>' : s.fromEmail) : sender ? (sender.name ? sender.name + ' <' + sender.address + '>' : sender.address) : 'workspace default sender';
    const videos = videosIn(s.body);
    return frag(
      stepHeader(i, 'email', 'Email · step ' + (i + 1), whenText(i)),
      h('div', { class: 'r-field' }, h('div', { class: 'r-flabel' }, 'From'),
        h('div', { class: 'r-input dis' }, ic('person', 14, { color: 'var(--text-dim)' }), h('span', { class: 'val' }, fromText), h('span', { class: 'r-meta', style: { color: 'var(--text-dim)' } }, 'workspace default'))),
      h('div', { class: 'r-field' }, h('div', { class: 'r-flabel' }, 'Subject'),
        h('label', { class: 'r-input' + (ro ? ' dis' : '') },
          h('input', { class: 'r-in', 'data-key': 'subject', value: s.subject, disabled: ro, maxlength: '200', placeholder: ro ? '' : 'What the email is about', 'aria-label': 'Subject',
            oninput: (e) => { s.subject = e.target.value; updateCounter(); const w = document.querySelector('[data-subject-warn]'); if (w) w.style.display = /{{/.test(s.subject) ? '' : 'none'; changed(false); }, onfocus: () => { E.lastFocus = 'subject'; } }),
          ro ? ic('lock', 13, { color: 'var(--text-dim)' }) : h('span', { class: 'r-ed-count' + (s.subject.length > SUBJECT_SOFT_MAX ? ' over' : '') }, s.subject.length + ' / ' + SUBJECT_SOFT_MAX)),
        h('div', { class: 'r-help', 'data-subject-warn': '', style: { color: 'var(--yellow-ink)', display: /{{/.test(s.subject) ? null : 'none' } }, 'Reach fills in {{first_name}} in the body only. In a subject, people would see the braces as written.')),
      h('div', { class: 'r-field' }, h('div', { class: 'r-flabel' }, 'Preview text ', h('span', { class: 'opt' }, 'shown after the subject in inboxes')),
        h('label', { class: 'r-input' + (ro ? ' dis' : '') },
          h('input', { class: 'r-in', 'data-key': 'preheader', value: s.preheader, disabled: ro, maxlength: '150', placeholder: ro ? '' : 'One short line that makes people open it', 'aria-label': 'Preview text',
            oninput: (e) => { s.preheader = e.target.value; changed(false); } }))),
      h('div', { class: 'r-field' },
        h('div', { class: 'r-row', style: { justifyContent: 'space-between' } }, h('div', { class: 'r-flabel' }, 'Body'),
          ro ? null : h('div', { class: 'r-row r-ed-tools' },
            [['format_bold', 'Bold', 'bold'], ['format_italic', 'Italic', 'italic'], ['link', 'Link', 'link'], ['format_list_bulleted', 'Bulleted list', 'insertUnorderedList']].map(([icon, t, cmd]) =>
              h('button', { class: 'r-iconbtn sm', title: t, 'aria-label': t, onmousedown: (e) => e.preventDefault(), onclick: () => format(cmd) }, ic(icon, 15))),
            h('button', { class: 'r-iconbtn sm', title: 'Video', 'aria-label': 'Add a video', onmousedown: (e) => e.preventDefault(), onclick: () => { E.dialog = { kind: 'video', url: '', title: '', thumb: null, phase: 'edit', error: null }; renderOverlay(); } }, ic('smart_display', 15)))),
        bodyEditor(s, ro),
        videos.map((v) => h('div', { class: 'r-row r-ed-video' },
          ic('smart_display', 14, { color: 'var(--text-muted)' }),
          h('span', { class: 'mono', style: 'font-size:11px;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:300px', title: v.url }, v.url.replace(/^https?:\/\//, '')),
          h('span', { class: 'r-meta', style: { color: 'var(--text-dim)' } }, 'thumbnail hosted by Reach'),
          h('span', { class: 'r-sp' }),
          ro ? null : frag(
            h('button', { class: 'r-textbtn', onclick: () => { E.dialog = { kind: 'video', url: v.url, title: v.title, thumb: null, existingSrc: v.src, replaceSrc: v.src, phase: 'edit', error: null }; renderOverlay(); } }, 'replace'),
            h('button', { class: 'r-textbtn', onclick: () => removeVideo(v.src) }, 'remove'))))),
      h('div', { class: 'r-card r-ed-vars' },
        h('div', { class: 'r-row', style: { gap: '6px', flexWrap: 'wrap' } },
          h('span', { class: 'r-flabel', style: { marginRight: '4px' } }, ro ? 'personalization used' : 'insert'),
          h('button', { class: 'r-var', disabled: ro, title: ro ? null : 'Insert at the cursor', onmousedown: (e) => e.preventDefault(), onclick: () => insertVar('first_name') }, '{{first_name}}')),
        h('div', { class: 'r-help', style: { fontSize: '11px' } }, 'If a contact has no first name, ', h('span', { class: 'mono' }, 'first_name'), ' becomes ', h('b', null, '"friend"'), '. Reach fills in first names only for now.')));
  }
  function waitEditor(i, s) {
    const ro = !editable();
    return frag(
      stepHeader(i, 'wait', 'Wait · step ' + (i + 1), 'people pause here, then go on to step ' + (i + 2 <= E.steps.length ? i + 2 : 'the end')),
      h('div', { class: 'r-field' }, h('div', { class: 'r-flabel' }, 'How long'),
        h('div', { class: 'r-row', style: { gap: '8px' } },
          h('input', { class: 'r-ed-sel r-ed-num', type: 'number', min: '0', max: '365', value: String(s.waitValue), disabled: ro, 'aria-label': 'Wait length', onchange: (e) => { s.waitValue = Math.max(0, Math.min(365, Math.floor(Number(e.target.value) || 0))); changed(true); } }),
          h('select', { class: 'r-ed-sel', disabled: ro, 'aria-label': 'Wait unit', onchange: (e) => { s.waitUnit = e.target.value; changed(true); } },
            ['min', 'hour', 'day', 'week'].map((u) => { const o = h('option', { value: u }, UNIT[u] + 's'); if (u === s.waitUnit) o.selected = true; return o; }))),
        h('div', { class: 'r-help' }, 'Each person waits on their own clock, counted from when they reached this step.')));
  }
  function branchEditor(i, s) {
    const ro = !editable();
    const pe = prevEmailIndex(i);
    const peText = pe >= 0 ? 'email ' + (pe + 1) + ' · ' + stepTitle(E.steps[pe]).slice(0, 40) : 'no email before this step';
    const opts = [['opened', 'drafts', 'Did they open an email?'], ['clicked', 'ads_click', 'Did they click a link in an email?'], ['tag_added', 'sell', 'Do they have a tag?']];
    const targetSelect = (key) => h('select', { class: 'r-ed-sel', style: { flex: '1' }, disabled: ro, 'aria-label': key === 'yesStep' ? 'YES goes to' : 'NO goes to', onchange: (e) => { s[key] = Number(e.target.value); changed(true); } },
      !Number.isInteger(s[key]) ? h('option', { value: '' }, 'choose a step') : null,
      E.steps.map((t, k) => { if (k === i) return null; const o = h('option', { value: String(k) }, 'Step ' + (k + 1) + ' · ' + stepTitle(t).slice(0, 60)); if (k === s[key]) o.selected = true; return o; }));
    return frag(
      stepHeader(i, 'branch', 'Branch · step ' + (i + 1), 'checked ' + (Number(s.waitValue) ? waitText(s.waitValue, s.waitUnit) + ' after people reach it' : (i > 0 && E.steps[i - 1].kind === 'wait' ? 'right after the ' + waitText(E.steps[i - 1].waitValue, E.steps[i - 1].waitUnit) + ' wait ends' : 'as soon as people reach it'))),
      h('div', { class: 'r-field' }, h('div', { class: 'r-flabel' }, 'Ask'),
        h('div', { class: 'r-col', style: { gap: '6px' } }, opts.map(([v, icon, label]) => {
          const on = s.branchCondition === v;
          return h('div', { class: 'r-row r-ed-radio' + (on ? ' on' : ''), role: 'radio', 'aria-checked': on ? 'true' : 'false', tabindex: ro ? null : '0', onclick: () => { if (ro || on) return; s.branchCondition = v; changed(true); } },
            ic(on ? 'radio_button_checked' : 'radio_button_unchecked', 17, { color: on ? 'var(--amber)' : 'var(--text-dim)' }),
            ic(icon, 15, { color: 'var(--text-muted)' }),
            h('span', { style: 'font-size:12.5px;color:var(--text-hi);flex:1;font-weight:' + (on ? 600 : 500) }, label),
            on && v !== 'tag_added' ? h('span', { class: 'r-input dis', style: 'min-height:26px;font-size:11.5px;padding:0 8px', title: 'Reach checks the most recent email before the branch' }, peText) : null,
            on && v === 'tag_added' ? h('label', { class: 'r-input mono', style: 'min-height:26px;padding:0 8px;width:200px', onclick: (e) => e.stopPropagation() },
              ic('sell', 13, { color: 'var(--brand)' }),
              h('input', { class: 'r-in', style: { height: '24px' }, list: 'ed-tags', value: s.branchTagName, disabled: ro, placeholder: 'tag name', 'aria-label': 'Tag to check', oninput: (e) => { s.branchTagName = e.target.value; changed(false); } })) : null);
        })),
        h('datalist', { id: 'ed-tags' }, E.tags.map((t) => h('option', { value: t.name })))),
      h('div', { class: 'r-field' }, h('div', { class: 'r-flabel' }, 'Wait before checking'),
        h('div', { class: 'r-row', style: { gap: '8px' } },
          h('input', { class: 'r-ed-sel r-ed-num', type: 'number', min: '0', max: '365', value: String(s.waitValue), disabled: ro, 'aria-label': 'Wait before checking', onchange: (e) => { s.waitValue = Math.max(0, Math.min(365, Math.floor(Number(e.target.value) || 0))); changed(true); } }),
          h('select', { class: 'r-ed-sel', disabled: ro, 'aria-label': 'Unit', onchange: (e) => { s.waitUnit = e.target.value; changed(true); } },
            ['min', 'hour', 'day', 'week'].map((u) => { const o = h('option', { value: u }, UNIT[u] + 's'); if (u === s.waitUnit) o.selected = true; return o; })),
          h('span', { class: 'r-help' }, 'gives people time to open or click first'))),
      h('div', { class: 'r-field' }, h('div', { class: 'r-flabel' }, 'Then'),
        h('div', { class: 'r-card' }, [['YES', 'active', s.branchCondition === 'tag_added' ? 'tagged' : s.branchCondition, 'yesStep'], ['NO', 'exited', s.branchCondition === 'tag_added' ? 'not tagged' : 'didn\'t ' + (s.branchCondition === 'opened' ? 'open' : 'click'), 'noStep']].map(([y, pc, w, key], k) =>
          h('div', { class: 'r-row', style: { gap: '10px', padding: '11px 14px', borderTop: k ? '1px solid var(--border)' : '0' } },
            h('span', { class: 'r-pill ' + pc, style: 'width:52px;justify-content:center;letter-spacing:.6px' }, y),
            h('span', { style: 'font-size:12px;color:var(--text-muted);width:82px' }, 'if ' + w),
            ic('arrow_forward', 14, { color: 'var(--text-dim)' }),
            targetSelect(key)))),
        h('div', { class: 'r-help' }, 'Reach jumps to the chosen step and carries on down the list from there, so put each path\'s emails in the order you want them sent.')));
  }
  function triggerEditor() {
    const s = E.seq;
    return frag(
      h('div', { class: 'r-row', style: { gap: '10px' } }, h('span', { class: 'r-stepno', style: 'background:var(--amber);border-color:var(--amber);color:#fff' }, ic('bolt', 14, { fill: true })),
        h('div', { class: 'r-col', style: { gap: '0', flex: '1' } }, h('span', { style: 'font-size:14px;font-weight:600;color:var(--text-hi)' }, 'Who gets this'), h('span', { class: 'r-meta' }, s.triggerType === 'tag_added' ? 'starts automatically' : 'starts only when you enroll someone'))),
      h('div', { class: 'r-card pad r-col', style: { gap: '8px' } },
        s.triggerType === 'tag_added'
          ? frag(h('div', { class: 'r-row', style: { gap: '8px' } }, 'Everyone newly tagged ', tagChip(s.triggerTagName || '?')), h('div', { class: 'r-help' }, 'People who already have the tag when you activate are not included.'))
          : h('div', null, 'Only people you enroll by hand. Each enrollment asks for your approval in Orbit.'),
        h('div', { class: 'r-help' }, 'The trigger is set when a draft is created. To start it from a different tag, duplicate the sequence or ask an agent to change the draft.')));
  }
  function newDraftEditor() {
    const d = E.draft;
    const tagRow = E.tags.find((t) => t.name === d.tag.trim());
    const choice = (type, label, meta, extra) => {
      const on = d.triggerType === type;
      return h('div', { class: 'r-ed-radio brand' + (on ? ' on' : ''), style: 'display:flex;flex-direction:column;gap:10px;padding:12px 14px;border-radius:9px', role: 'radio', 'aria-checked': on ? 'true' : 'false', tabindex: '0', onclick: () => { if (!on) { d.triggerType = type; render(); } } },
        h('div', { class: 'r-row', style: { gap: '10px' } }, ic(on ? 'radio_button_checked' : 'radio_button_unchecked', 18, { color: on ? 'var(--brand)' : 'var(--text-dim)' }),
          h('span', { style: 'font-size:13px;color:var(--text-hi);font-weight:' + (on ? 600 : 500) }, label), h('span', { class: 'r-meta', style: { marginLeft: 'auto' } }, meta)),
        on && extra ? extra : null);
    };
    const signups = E.signup && E.signup.countLast24h;
    return frag(
      h('div', { class: 'r-field' }, h('div', { class: 'r-flabel' }, 'Name'),
        h('label', { class: 'r-input', style: 'font-size:14px;font-weight:600' }, h('input', { class: 'r-in', 'data-key': 'name', value: d.name, maxlength: '120', 'aria-label': 'Sequence name', style: 'font-size:14px;font-weight:600', oninput: (e) => { d.name = e.target.value; renderTitle(); } })),
        h('div', { class: 'r-help' }, 'Only you see this. Subscribers never do.')),
      h('div', { class: 'r-field' }, h('div', { class: 'r-flabel' }, 'Who gets this?'),
        h('div', { class: 'r-col', style: { gap: '8px' } },
          choice('tag_added', 'Anyone who gets a tag', 'automatic', h('div', { class: 'r-col', style: { paddingLeft: '28px' }, onclick: (e) => e.stopPropagation() },
            h('label', { class: 'r-input mono' }, ic('sell', 14, { color: 'var(--brand)' }), h('input', { class: 'r-in', 'data-key': 'tag', list: 'ed-tags', value: d.tag, placeholder: 'app-new-user', 'aria-label': 'Tag', oninput: (e) => { d.tag = e.target.value; } }), ic('expand_more', 16, { color: 'var(--text-muted)' })),
            h('datalist', { id: 'ed-tags' }, E.tags.map((t) => h('option', { value: t.name }))),
            E.tags.length ? h('div', { class: 'r-row', style: { gap: '6px', flexWrap: 'wrap' } }, h('span', { class: 'r-meta' }, 'your tags:'), E.tags.slice(0, 8).map((t) => h('button', { class: 'r-tagchip', style: 'border:0;cursor:pointer', onclick: () => { d.tag = t.name; render(); } }, ic('sell', 12), t.name))) : null,
            h('div', { class: 'r-help' }, 'Your app adds ', h('span', { class: 'mono' }, d.tag.trim() || 'the tag'), ' at signup', signups ? ' — about ' + n(signups) + (signups === 1 ? ' person' : ' people') + ' a day' : '', '. People who already have it', tagRow ? ' (' + n(tagRow.contactCount) + ')' : '', ' aren\'t included.'))),
          choice('manual', 'Only people I add by hand', 'manual'))),
      d.error ? h('div', { class: 'r-callout err' }, ic('error', 16), h('div', null, d.error)) : null,
      h('div', { class: 'r-row', style: { gap: '8px', marginTop: 'auto' } }, h('span', { class: 'r-sp' }),
        h('button', { class: 'r-btn brand', disabled: d.creating, onclick: createDraft }, d.creating ? frag(ic('progress_activity', 15, { spin: true }), 'Creating the draft…') : frag('Next: write the first email', ic('arrow_forward', 15)))));
  }
  function renderCenter() {
    const root = $('ed-center');
    if (E.phase === 'loading') { root.replaceChildren(h('div', { class: 'r-row r-help', style: { gap: '8px' } }, h('span', { class: 'msr r-spin', style: 'font-size:16px' }, 'progress_activity'), 'Reading the sequence from Reach…')); return; }
    if (E.phase === 'error') { root.replaceChildren(frag()); return; }
    if (E.phase === 'new') { root.style.padding = '18px 24px 20px'; root.style.gap = '18px'; root.replaceChildren(newDraftEditor()); return; }
    root.style.padding = ''; root.style.gap = '';
    const i = E.sel; const s = typeof i === 'number' ? E.steps[i] : null;
    if (!s) { root.replaceChildren(triggerEditor()); return; }
    root.replaceChildren(s.kind === 'email' ? emailEditor(i, s) : s.kind === 'wait' ? waitEditor(i, s) : branchEditor(i, s));
  }

  // right column
  function renderPreviewStatus() { const el = document.querySelector('[data-preview-status]'); if (el) el.replaceChildren(E.preview.loading ? ic('progress_activity', 13, { spin: true, color: 'var(--text-dim)' }) : frag()); }
  function previewPane() {
    const p = E.preview; const who = previewVars();
    const mobile = p.device === 'mobile';
    const asOptions = [['sample', 'Maya (sample)'], ['blank', 'no first name']].concat(E.members.map((m) => [m.email, m.name || m.email]));
    // Reach emails are 600 px wide (phones get their responsive layout at 375). Lay the frame out at that
    // width and zoom it to the column so the preview shows the whole email, not a clipped slice.
    const frameWidth = mobile ? 375 : 600;
    const fit = (f) => { try { const box = f.parentElement; const scale = Math.min(1, (box.clientWidth || frameWidth) / frameWidth); f.style.zoom = String(scale); const d = f.contentDocument; if (d && d.documentElement) f.style.height = Math.max(420, d.documentElement.scrollHeight + 8) + 'px'; } catch { /* keep the default size */ } };
    const frame = p.html ? h('iframe', { sandbox: 'allow-same-origin', scrolling: 'no', title: 'Email preview', referrerpolicy: 'no-referrer', srcdoc: p.html, style: { width: frameWidth + 'px' }, onload: (e) => fit(e.target) }) : null;
    return frag(
      h('div', { class: 'r-row r-ed-pv-head' }, h('span', { class: 'r-label' }, 'preview'), h('span', { 'data-preview-status': '' }, p.loading ? ic('progress_activity', 13, { spin: true, color: 'var(--text-dim)' }) : null), h('span', { class: 'r-sp' }),
        h('div', { class: 'r-row r-ed-seg' }, [['desktop_windows', 'desktop', 'Desktop width'], ['smartphone', 'mobile', 'Phone width']].map(([icon, dev, t]) => h('button', { class: p.device === dev ? 'on' : '', title: t, 'aria-label': t, onclick: () => { p.device = dev; renderRight(); } }, ic(icon, 14)))),
        h('select', { class: 'r-ed-sel', style: 'height:26px;font-size:11.5px', 'aria-label': 'Preview as', onchange: (e) => { p.as = e.target.value; loadPreview(); } },
          asOptions.map(([v, l]) => { const o = h('option', { value: v }, 'as ' + l); if (v === p.as) o.selected = true; return o; }))),
      h('div', { class: 'r-ed-pv-scroll' },
        p.error && !p.html ? h('div', { class: 'r-callout ' + (/Write a subject/.test(p.error) ? 'info' : 'err') }, ic(/Write a subject/.test(p.error) ? 'edit' : 'error', 16), h('div', null, p.error)) : null,
        !p.html && !p.error ? h('div', { class: 'r-skel', style: { height: '360px' } }) : null,
        p.html ? h('div', { class: 'r-ed-mail', style: { width: mobile ? '375px' : '100%', maxWidth: '100%' } },
          h('div', { class: 'r-ed-mail-head' },
            h('div', { class: 'r-ed-mail-subj' }, p.subject),
            h('div', { class: 'r-ed-mail-from' }, h('b', { style: 'color:#333;font-weight:600' }, p.fromName || p.fromAddress), p.fromName && p.fromAddress ? ' <' + p.fromAddress + '>' : '', who.to ? ' · to ' + who.to : '')),
          frame) : null,
        h('div', { class: 'r-meta', style: { marginTop: '8px', color: 'var(--text-dim)' } }, 'rendered by Reach exactly as sent · video shows as a linked thumbnail · unsubscribe link disabled here')));
  }
  function routingPane(i, s) {
    const pe = prevEmailIndex(i);
    const target = (key) => (Number.isInteger(s[key]) && E.steps[s[key]] ? (s[key] + 1) + ' · ' + stepTitle(E.steps[s[key]]).slice(0, 28) : 'choose a step');
    const st = E.stats && Array.isArray(E.stats.steps) ? E.stats.steps : null;
    const sent = (k) => { const r = st && Number.isInteger(s[k]) ? st.find((x) => x.stepIndex === s[k]) : null; return r ? r.sent : null; };
    const y = sent('yesStep'); const nn = sent('noStep');
    return h('div', { class: 'r-ed-routing' },
      h('span', { class: 'r-label' }, 'routing'),
      h('div', { class: 'r-col', style: { alignItems: 'center', gap: '0', paddingTop: '10px' } },
        h('div', { class: 'r-card box' }, ic('mail', 13, { color: 'var(--text-muted)', style: { verticalAlign: '-2px', marginRight: '6px' } }), pe >= 0 ? (pe + 1) + ' · ' + stepTitle(E.steps[pe]).slice(0, 30) : 'start'),
        h('div', { class: 'r-ed-vline dash' }),
        h('span', { class: 'r-wait-pill', style: { marginLeft: '0' } }, ic('hourglass_top', 12), (() => { const waits = E.steps.slice(pe + 1, i).filter((w) => w.kind === 'wait').map((w) => waitText(w.waitValue, w.waitUnit)); if (Number(s.waitValue)) waits.push(waitText(s.waitValue, s.waitUnit)); return waits.length ? 'wait ' + waits.join(' + ') : 'no wait'; })()),
        h('div', { class: 'r-ed-vline' }),
        h('div', { class: 'r-card box', style: 'font-size:12.5px;font-weight:600;color:var(--amber);border-color:var(--amber)' }, ic('call_split', 14, { style: { verticalAlign: '-3px', marginRight: '6px' } }), branchQuestion(s, i)),
        h('div', { class: 'r-ed-forkdraw' },
          h('span', { style: 'left:50%;top:0;height:14px;border-left-width:1.5px' }),
          h('span', { style: 'left:24%;right:24%;top:14px;border-top-width:1.5px' }),
          h('span', { style: 'left:24%;top:14px;bottom:0;border-left-width:1.5px' }),
          h('span', { style: 'left:76%;top:14px;bottom:0;border-left-width:1.5px' })),
        h('div', { class: 'r-fork', style: { width: '100%', gap: '12px' } }, [['YES', 'active', 'yesStep'], ['NO', 'exited', 'noStep']].map(([lab, pc, key]) =>
          h('div', { class: 'r-col', style: { alignItems: 'center', gap: '6px' } },
            h('span', { class: 'r-pill ' + pc, style: { letterSpacing: '.6px' } }, lab),
            h('div', { class: 'r-card box', style: 'font-size:11.5px;width:100%' }, target(key)),
            h('div', { style: 'height:14px;border-left:1.5px solid var(--border-hi)' }),
            h('span', { class: 'r-meta' }, ic('south', 12, { style: { verticalAlign: '-2px' } }), ' then down the list'))))),
      h('span', { class: 'r-sp' }),
      readOnly() && y !== null && nn !== null && y + nn > 0
        ? h('div', { class: 'r-help' }, 'On the live version: ' + Math.round((y / (y + nn)) * 100) + '% took YES, ' + Math.round((nn / (y + nn)) * 100) + '% took NO.')
        : h('div', { class: 'r-help' }, 'Opens and clicks are counted on the email just before this branch.'));
  }
  function howToPane() {
    return h('div', { class: 'r-ed-howto' },
      h('span', { class: 'r-label' }, 'how a sequence goes live'),
      [['Pick who gets it', 'Choose a tag, or add people yourself.', true], ['Write the emails', 'Add emails, waits between them, and an optional yes/no branch.'], ['Send yourself a test', 'Arrives in your inbox exactly as subscribers see it.'], ['Activate', 'Orbit shows a summary and asks you to approve. Nothing sends before that.']].map(([t, d, now], k) =>
        h('div', { class: 'r-row', style: { gap: '12px', alignItems: 'flex-start' } },
          h('span', { class: 'r-stepno', style: now ? 'background:var(--brand);border-color:var(--brand);color:#fff' : null }, String(k + 1)),
          h('div', { class: 'r-col', style: { gap: '2px', paddingTop: '2px' } }, h('span', { style: 'font-size:13px;font-weight:600;color:' + (now ? 'var(--brand-ink)' : 'var(--text-hi)') }, t), h('span', { class: 'r-sub' }, d)))),
      h('span', { class: 'r-sp' }),
      h('div', { class: 'r-callout info' }, ic('smart_toy', 16), h('div', null, 'Rather not write it? ', h('a', { href: '#', onclick: (e) => { e.preventDefault(); announce({ type: 'ask-agent-draft' }); toast('smart_toy', 'Pick a project in the Reach panel', 'the panel queues the drafting prompt for your approval'); } }, 'Ask an agent to draft the emails'), ' — they land here as a draft for you to check.')));
  }
  function renderRight() {
    const root = $('ed-right');
    if (E.phase === 'new') { root.replaceChildren(howToPane()); return; }
    if (E.phase !== 'edit') { root.replaceChildren(frag()); return; }
    const i = E.sel; const s = typeof i === 'number' ? E.steps[i] : null;
    if (s && s.kind === 'branch') { root.replaceChildren(routingPane(i, s)); return; }
    if (s && s.kind === 'email') { root.replaceChildren(previewPane()); return; }
    root.replaceChildren(h('div', { class: 'r-ed-routing' }, h('span', { class: 'r-label' }, 'preview'), h('div', { class: 'r-help' }, s ? 'Waits don\'t send anything. Pick an email to see how it looks.' : 'Pick an email in the timeline to see how it looks.')));
  }

  // overlay: dialogs + toast
  function renderOverlay() {
    const d = E.dialog; const t = E.toast;
    let dialog = null;
    if (d && d.kind === 'activate') {
      const waiting = d.phase === 'waiting';
      const tagged = E.seq.triggerType === 'tag_added';
      dialog = frag(h('div', { class: 'r-scrim r-ed-scrim', onclick: () => { if (!waiting) { E.dialog = null; renderOverlay(); } } }),
        h('div', { class: 'r-sheet r-ed-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Activate' },
          h('div', { class: 'hd' }, h('div', { class: 'r-row', style: { gap: '8px', marginBottom: '6px' } }, ic('play_circle', 18, { color: 'var(--amber)' }), h('span', { class: 'r-label' }, 'before you activate')),
            h('div', { class: 'r-h', style: { fontSize: '17px' } }, 'Activate "' + E.seq.name + '"?')),
          h('div', { class: 'bd' },
            h('div', { class: 'r-sumrow' }, h('span', { class: 'k' }, 'Emails'), h('span', { class: 'v' }, E.steps.filter(isEmail).length + ' email' + (E.steps.filter(isEmail).length === 1 ? '' : 's'))),
            h('div', { class: 'r-sumrow' }, h('span', { class: 'k' }, 'Who it emails'), h('span', { class: 'v' }, tagged ? frag('Everyone newly tagged ', tagChip(E.seq.triggerTagName || '?'), ' from now on. People who already have it are not included.') : 'Only people you enroll by hand.')),
            d.error ? h('div', { class: 'r-callout warn' }, ic('warning', 16), h('div', null, d.error)) : null),
          h('div', { class: 'r-row ft' },
            waiting ? h('span', { class: 'r-row r-help', style: 'flex:1;gap:8px;font-size:12px;color:var(--text-hi)' }, ic('progress_activity', 16, { spin: true, color: 'var(--amber)' }), 'Approve in Orbit\'s popup…')
              : h('span', { class: 'r-help', style: 'flex:1;font-size:11.5px' }, 'Next, Orbit asks you to approve. Nothing sends until you do.'),
            h('button', { class: 'r-btn ghost', disabled: waiting, onclick: () => { E.dialog = null; renderOverlay(); } }, 'Cancel'),
            h('button', { class: 'r-btn primary', disabled: waiting, onclick: activate }, waiting ? 'Waiting for approval' : frag('Continue to approval', ic('arrow_forward', 15))))));
    } else if (d && d.kind === 'pause') {
      dialog = frag(h('div', { class: 'r-scrim r-ed-scrim', onclick: () => { E.dialog = null; renderOverlay(); } }),
        h('div', { class: 'r-sheet r-ed-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Pause' },
          h('div', { class: 'hd' }, h('div', { class: 'r-h', style: { fontSize: '17px' } }, 'Pause "' + E.seq.name + '"?')),
          h('div', { class: 'bd' }, h('div', { class: 'r-sub' }, 'Pausing sends nothing: people hold where they are until you resume. Orbit edits drafts only, so to change the emails, duplicate it as a draft, edit the copy, and activate that instead.')),
          h('div', { class: 'r-row ft' }, h('span', { class: 'r-sp' }),
            h('button', { class: 'r-btn ghost', onclick: () => { E.dialog = null; renderOverlay(); } }, 'Cancel'),
            h('button', { class: 'r-btn secondary', onclick: () => { E.dialog = null; duplicate(); } }, ic('content_copy', 13), 'Duplicate as draft'),
            h('button', { class: 'r-btn tint', onclick: pauseToEdit }, ic('pause', 14, { fill: true }), 'Pause'))));
    } else if (d && d.kind === 'video') {
      const busy = d.phase === 'uploading';
      dialog = frag(h('div', { class: 'r-scrim r-ed-scrim', onclick: () => { if (!busy) { E.dialog = null; renderOverlay(); } } }),
        h('div', { class: 'r-sheet r-ed-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Add a video' },
          h('div', { class: 'hd' }, h('div', { class: 'r-row', style: { gap: '8px', marginBottom: '6px' } }, ic('smart_display', 18, { color: 'var(--brand)' }), h('span', { class: 'r-label' }, 'video in an email')),
            h('div', { class: 'r-h', style: { fontSize: '17px' } }, d.replaceSrc ? 'Replace the video' : 'Add a video'),
            h('div', { class: 'r-sub', style: { marginTop: '4px' } }, 'Email can\'t play video, so people see a thumbnail with a play button. Clicking it opens your video.')),
          h('div', { class: 'bd' },
            h('div', { class: 'r-field' }, h('div', { class: 'r-flabel' }, 'Video link'),
              h('label', { class: 'r-input' }, ic('link', 14, { color: 'var(--text-dim)' }), h('input', { class: 'r-in', 'data-key': 'video-url', value: d.url, disabled: busy, placeholder: 'https://www.youtube.com/watch?v=…', oninput: (e) => { d.url = e.target.value; } })),
              h('div', { class: 'r-help' }, 'YouTube, Vimeo, Loom or your own site. Reach hosts the thumbnail, not the video.')),
            h('div', { class: 'r-field' }, h('div', { class: 'r-flabel' }, 'Title ', h('span', { class: 'opt' }, 'read aloud by screen readers')),
              h('label', { class: 'r-input' }, h('input', { class: 'r-in', value: d.title, disabled: busy, placeholder: 'Getting started in 2 minutes', oninput: (e) => { d.title = e.target.value; } }))),
            h('div', { class: 'r-field' }, h('div', { class: 'r-flabel' }, 'Thumbnail ', h('span', { class: 'opt' }, 'PNG, JPG or WebP, up to 5 MB')),
              d.thumb ? h('img', { class: 'r-ed-thumb', src: d.thumb.dataUrl, alt: 'Thumbnail with play button' }) : d.existingSrc ? h('img', { class: 'r-ed-thumb', src: d.existingSrc, alt: 'Current thumbnail' }) : null,
              h('label', { class: 'r-btn secondary sm', style: { alignSelf: 'flex-start' } }, ic('image', 14), d.thumb || d.existingSrc ? 'Choose another image' : 'Choose an image',
                h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', style: 'display:none', disabled: busy, onchange: async (e) => {
                  const f = e.target.files && e.target.files[0]; if (!f) return;
                  try { d.thumb = await buildThumbnail(f); d.error = null; } catch (err) { d.error = err.message; }
                  renderOverlay();
                } })),
              h('div', { class: 'r-help' }, 'Orbit shrinks it to email size and adds the play button before uploading it to Reach.')),
            d.error ? h('div', { class: 'r-callout err' }, ic('error', 16), h('div', null, d.error)) : null),
          h('div', { class: 'r-row ft' }, h('span', { class: 'r-sp' }),
            h('button', { class: 'r-btn ghost', disabled: busy, onclick: () => { E.dialog = null; renderOverlay(); } }, 'Cancel'),
            h('button', { class: 'r-btn brand', disabled: busy, onclick: insertVideo }, busy ? frag(ic('progress_activity', 15, { spin: true }), 'Uploading…') : frag(ic('check', 15), d.replaceSrc ? 'Replace video' : 'Add video')))));
    }
    $('ed-overlay').replaceChildren(dialog || frag(), t ? h('div', { class: 'r-ed-toast', role: 'status' }, h('div', { class: 'r-card' },
      ic(t.icon, 18, { fill: true, color: t.bad ? 'var(--red)' : t.icon === 'check_circle' ? 'var(--green)' : 'var(--brand)' }),
      h('div', { style: 'flex:1;font-size:12.5px;color:var(--text-hi)' }, t.title, h('div', { class: 'r-meta' }, t.meta)))) : frag());
  }

  // ── global listeners ─────────────────────────────────────────────────────
  document.addEventListener('click', (e) => {
    if (!E.menu && E.insertAt === null) return;
    if (e.target.closest && e.target.closest('[data-menu-root]')) return;
    const hadInsert = E.insertAt !== null;
    E.menu = null; E.insertAt = null;
    renderTitle(); if (hadInsert) renderTimeline();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (E.dialog && E.dialog.phase !== 'waiting' && E.dialog.phase !== 'uploading') { E.dialog = null; renderOverlay(); return; }
      if (E.menu || E.insertAt !== null) { E.menu = null; E.insertAt = null; renderTitle(); renderTimeline(); }
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
  });
  if (bus) bus.onmessage = (ev) => { const m = ev.data || {}; if (m.from !== 'editor' && m.type === 'sequence-changed' && E.seq && m.id === E.seq.id && !E.save.dirty) switchTo(E.seq.id); };

  render();
  boot();
  window.__reachEditor = { state: E, render, save, loadPreview, select, boot }; // inspection hook for the preview harness
})();
