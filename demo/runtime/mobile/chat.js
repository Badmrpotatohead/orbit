// Orbit demo mode (mobile) — Apollo on the phone. Owner: mobile workstream. Synthetic data only.
//
// The PWA talks to /api/apollo/* (the desktop dashboard uses /apollo/* and /chat) with a simpler
// message shape: { role: 'user' | 'assistant', content: string }. The history is the same short story
// the desktop Apollo panel tells (fixtures/apollo.js), converted on first read, and replies are canned
// but follow the live queue (what is running, what is on the Launchpad). The reply body is streamed
// word by word through demo.mobile.stream() so the phone shows Apollo typing.
(() => {
  const demo = window.__demo;
  const S = demo.state;
  const U = S.util;
  const Q = S.Q;
  const fx = demo.fixtures;
  const M = demo.mobile;
  const notFound = (msg = 'Conversation not found') => ({ __status: 404, __body: { error: msg } });
  const msgText = (m) => (m && m.parts && m.parts[0] && m.parts[0].text) || (m && m.content) || '';
  // The phone shows message text as plain text (no markdown renderer), so strip the desktop's markdown.
  const plain = (s) => String(s).replace(/```[a-z]*\n?/g, '').replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').replace(/^#{1,6}\s+/gm, '').replace(/^(\s*)-\s+/gm, '$1• ').replace(/\n{3,}/g, '\n\n').trim();
  const toMobile = (m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: plain(msgText(m)) });

  // ── conversations ────────────────────────────────────────────────────────
  let store = null;
  function seed() {
    const src = (S.apollo && S.apollo.convos) || [];
    const base = src.length ? src : [
      { id: 'demo-convo-1', title: 'What shipped today', created_at: Date.now() - 18 * 60000, updated_at: Date.now() - 6 * 60000, project_slug: null, starred: true,
        messages: [{ role: 'user', parts: [{ text: 'What shipped today across my projects?' }] }, { role: 'model', parts: [{ text: 'Three prompts shipped on Acme Web and Acme API today; Pocket Notes #57 landed as Partial. #143 is running now.' }] }] },
    ];
    return base.map((c) => ({
      id: c.id, title: c.title, project_slug: c.project_slug || 'acme-web', starred: !!c.starred, folder_id: c.folder_id || null,
      created_at: c.created_at, updated_at: c.updated_at, messages: (c.messages || []).map(toMobile),
    }));
  }
  const convs = () => store || (store = seed());
  const stamp = (c) => ({ ...c, created: new Date(c.created_at).toISOString(), timestamp: new Date(c.updated_at).toISOString(), updated: new Date(c.updated_at).toISOString(),
    project: c.project_slug, message_count: c.messages.length, messageCount: c.messages.length, model: 'gpt-6-luna', provider: 'openai' });
  const summary = (c) => { const { messages, ...rest } = stamp(c); return { ...rest, preview: (messages[messages.length - 1] || {}).content || '' }; };
  const find = (id) => convs().find((c) => c.id === decodeURIComponent(id));

  fx['GET /api/apollo/conversations'] = () => convs().slice().sort((a, b) => b.updated_at - a.updated_at).map(summary);
  demo.route('GET', /^\/api\/apollo\/conversations\/([^/]+)$/, (ctx) => { const c = find(ctx.match[1]); return c ? stamp(c) : notFound(); });
  demo.route('POST', /^\/api\/apollo\/conversations$/, (ctx) => {
    const b = ctx.body || {};
    const c = { id: `demo-convo-${Date.now().toString(36)}`, title: 'New conversation', project_slug: b.project || 'acme-web', starred: false, folder_id: null,
      created_at: Date.now(), updated_at: Date.now(), messages: Array.isArray(b.messages) ? b.messages : [] };
    convs().unshift(c);
    return stamp(c);
  });
  demo.route('PATCH', /^\/api\/apollo\/conversations\/([^/]+)$/, (ctx) => {
    const c = find(ctx.match[1]);
    if (!c) return notFound();
    const b = ctx.body || {};
    if (Array.isArray(b.messages)) {
      c.messages = b.messages.map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: msgText(m) }));
      const first = c.messages.find((m) => m.role === 'user');
      if (first && /^(new conversation|conversation)$/i.test(c.title)) c.title = first.content.length > 46 ? `${first.content.slice(0, 44)}...` : first.content;
    }
    if (typeof b.title === 'string' && b.title.trim()) c.title = b.title.trim();
    if (typeof b.starred === 'boolean') c.starred = b.starred;
    if ('folder_id' in b && b.folder_id !== undefined) c.folder_id = b.folder_id;
    c.updated_at = Date.now();
    return stamp(c);
  });
  demo.route('DELETE', /^\/api\/apollo\/conversations\/([^/]+)$/, (ctx) => { store = convs().filter((c) => c.id !== decodeURIComponent(ctx.match[1])); return { ok: true }; });
  demo.route('POST', /^\/api\/apollo\/conversations\/([^/]+)\/handoff$/, (ctx) => {
    const old = find(ctx.match[1]);
    const c = { id: `demo-convo-${Date.now().toString(36)}`, title: old ? `${old.title} (continued)` : 'Continued conversation', project_slug: (old && old.project_slug) || 'acme-web',
      starred: false, folder_id: null, created_at: Date.now(), updated_at: Date.now(),
      messages: [{ role: 'assistant', content: `Picking up from "${old ? old.title : 'the last conversation'}". I have the summary: ${old && old.messages.length ? 'the key points are carried over' : 'nothing to carry over yet'}. What next?` }] };
    convs().unshift(c);
    return stamp(c);
  });

  // ── folders ──────────────────────────────────────────────────────────────
  const folders = (S.mobileFolders = S.mobileFolders || [{ id: 'demo-folder-releases', name: 'Releases', color: '#0EA5E9' }]);
  fx['GET /apollo/folders'] = () => folders.map((f) => ({ ...f }));
  demo.route('POST', /^\/apollo\/folders$/, (ctx) => { const f = { id: `demo-folder-${Date.now().toString(36)}`, name: String((ctx.body && ctx.body.name) || 'Folder'), color: String((ctx.body && ctx.body.color) || '#00897B') }; folders.push(f); return f; });
  demo.route('PATCH', /^\/apollo\/folders\/([^/]+)$/, (ctx) => { const f = folders.find((x) => x.id === decodeURIComponent(ctx.match[1])); if (!f) return notFound('Folder not found'); Object.assign(f, ctx.body || {}); return { ...f }; });
  demo.route('DELETE', /^\/apollo\/folders\/([^/]+)$/, (ctx) => { const i = folders.findIndex((x) => x.id === decodeURIComponent(ctx.match[1])); if (i >= 0) folders.splice(i, 1); return { ok: true }; });

  // ── voice: off in the demo ───────────────────────────────────────────────
  fx['POST /api/apollo/tts/speak'] = { __status: 503, __body: { error: 'Voice playback is switched off in the demo.' } };
  fx['DELETE /api/apollo/tts/stream'] = { ok: true };

  // ── canned replies that follow the live queue ────────────────────────────
  const counts = () => {
    const items = Q.items;
    return { approval: items.filter((r) => r.section === 'approval'), queued: items.filter((r) => r.section === 'launchpad'),
      running: items.filter((r) => r.section === 'running'), shipped: items.filter((r) => r.section === 'history' && r.verdict === 'shipped'),
      failed: items.filter((r) => r.section === 'history' && r.verdict === 'failed') };
  };
  function reply(text) {
    const t = String(text || '').toLowerCase();
    const c = counts();
    const plural = (n, a, b) => (n === 1 ? a : b);
    if (/(fail|wrong|broke|error|stuck)/.test(t)) {
      const f = c.failed[0];
      return f ? `The failure to look at is **${f.projectName} #${f.promptNumber}**: ${f.error} Nothing was committed and the working tree is clean.\n\nA plain retry will hit the same wall, so I would split it: a small guard prompt first, then the migration on top of it. Want me to draft the first one?`
        : 'Nothing has failed today. Everything that finished is either Shipped or Partial.';
    }
    if (/(running|doing|progress|status|right now|working)/.test(t)) {
      const r = c.running[0];
      return r ? `Right now **#${r.promptNumber}** is running on **${r.projectName}**: ${r.description}.\n\n${c.queued.length} ${plural(c.queued.length, 'prompt is', 'prompts are')} queued behind it and ${c.approval.length} ${plural(c.approval.length, 'is', 'are')} waiting for your approval on the Launchpad.`
        : `Nothing is running right now. ${c.approval.length} ${plural(c.approval.length, 'prompt is', 'prompts are')} waiting for your approval.`;
    }
    if (/(ship|done|complet|finish|today|summar)/.test(t)) {
      return `${c.shipped.length} prompts have shipped today across Acme Web, Acme API and Pocket Notes. The newest is **#${(c.shipped[0] || {}).promptNumber || '?'}**: ${(c.shipped[0] || {}).description || ''}.\n\nOne landed as Partial (Pocket Notes #57) and one failed (#56); both are in the Pipeline history.`;
    }
    if (/(approve|launchpad|queue|next)/.test(t)) {
      const a = c.approval[0];
      return a ? `**#${a.promptNumber}** on ${a.projectName} is waiting on the Launchpad: ${a.description}. It is a ${a.complexity} change, so I would approve it. Open the Pipeline tab and tap **Approve**; nothing starts until you do.`
        : 'The Launchpad is empty. New prompts land there and wait for your approval.';
    }
    if (/(hello|hi\b|hey|help|what can)/.test(t)) return 'Hi! I can summarise what shipped, explain why a prompt failed, review a prompt before you approve it, or draft the next one. What would you like?';
    return 'This is a simulated Apollo in the demo, so I can answer a few questions: what shipped today, what is running now, what is waiting for approval, or why a prompt failed. The real Apollo works across all your projects.';
  }
  const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
  M.stream('POST', /^\/api\/apollo\/chat$/, (ctx) => {
    const msgs = (ctx.body && ctx.body.messages) || [];
    const last = [...msgs].reverse().find((m) => m && m.role === 'user');
    const answer = plain(reply(msgText(last)));
    const words = answer.split(/(\s+)/);
    const chunks = [];
    for (let i = 0; i < words.length; i += 3) chunks.push(sse({ type: 'chunk', text: words.slice(i, i + 3).join('') }));
    chunks.push(sse({ type: 'done', conversationId: ctx.body && ctx.body.conversationId }), 'data: [DONE]\n\n');
    return { chunks, delayMs: 55 };
  });
})();
