// Orbit demo mode — the Apollo panel: a short believable chat history and canned replies.
// Owner: fixtures/scenario workstream. Synthetic data only.
(() => {
  const demo = window.__demo;
  const S = demo.state;
  const U = S.util;
  const Q = S.Q;
  const fx = demo.fixtures;
  const ms = (minsAgo) => Date.now() - minsAgo * 60000;

  fx['GET /api/apollo/auth-status'] = { authorized: true, mode: 'sivants', plan: 'pro', expired: false, error: null };
  fx['GET /api/apollo/models'] = {
    selectedModel: { id: 'gpt-6-luna', displayName: 'Apollo', provider: 'openai', isPlaceholder: false },
    models: [{ id: 'gpt-6-luna', displayName: 'Apollo', provider: 'openai', isPlaceholder: false }],
  };
  fx['GET /api/apollo/chat-usage-state'] = { enabled: false, usedFraction: 0.12, blocked: false };
  fx['GET /api/apollo/voice/usage'] = { enabled: false };
  fx['GET /apollo/folders'] = [];
  fx['GET /onboarding/apollo'] = {};

  // ── conversations ──────────────────────────────────────────────────────
  const say = (role, text) => ({ role, parts: [{ text }] });
  const c1 = [
    say('user', 'What shipped today across my projects?'),
    say('model', 'Here is today so far:\n\n- **Acme Web** #142 shipped: a shared `Avatar` component with an initials fallback. #141 shipped: inline address validation in checkout.\n- **Acme API** #88 shipped: the public search endpoint is now rate-limited at 60 requests a minute per key. #87 shipped: OpenAPI examples for `/v1/customers`.\n- **Pocket Notes** #57 landed as **Partial**: the conflict banner is in, but the merge UI was deferred because it needs a design decision.\n\nOne prompt needs you: Pocket Notes #56 (the SQLite WAL migration) failed. #143 is running now on Acme Web.'),
    say('user', 'Why did #56 fail? Should I just retry it?'),
    say('model', 'I would not retry it as-is. The agent stopped because the migration tests failed on Android API 28 with `database is locked` during the WAL switch, and it correctly refused to commit.\n\nA plain retry will hit the same wall. What I would do instead:\n\n1. Split it: first a small prompt that **guards the WAL switch** on API 28 and falls back to the rollback journal.\n2. Then re-run the original migration on top of it.\n\nWant me to draft the first prompt for the Launchpad?'),
    say('user', 'Yes, draft it.'),
    say('model', 'Drafted. Here is what I would queue:\n\n```\n[Orbit] Prompt #59 — Guard the WAL migration on Android API 28\ncomplexity: medium\n\n## Task\nDetect API 28 at startup and keep journal_mode=DELETE there;\nenable WAL only on API 29+. Add a test for both paths.\n```\n\nSay the word and I will queue it. Nothing starts until you approve it on the Launchpad.'),
  ];
  const c2 = [
    say('user', 'Summarise the review risk on Acme API #89.'),
    say('model', 'Cursor pagination on `/v1/orders` is a **medium** change: it touches the route, the SQL query and the OpenAPI spec. The main risk is ordering stability. The plan uses `(created_at, id)` as the cursor, which is unique, so pages will not skip or repeat rows. I would approve it.'),
  ];
  const c3 = [
    say('user', 'Draft a release note for Acme Web 2.4.0.'),
    say('model', '**Acme Web 2.4.0**\n\n- New avatar component across user lists\n- Faster product pages: gallery images now lazy-load\n- Checkout shows inline address errors\n- Fixed the cart badge count after quantity edits'),
  ];
  const convos = [
    { id: 'demo-convo-1', title: 'What shipped today', created_at: ms(18), updated_at: ms(6), project_slug: null, folder_id: null, starred: true, sidebar_group: null, sidebar_order: 0, sidebar_archived: 0, onboarding_session_id: null, messages: c1, context_tokens: 4200, artifacts: [] },
    { id: 'demo-convo-2', title: 'Review risk: cursor pagination', created_at: ms(60 * 26), updated_at: ms(60 * 26), project_slug: 'acme-api', folder_id: null, starred: false, sidebar_group: null, sidebar_order: 1, sidebar_archived: 0, onboarding_session_id: null, messages: c2, context_tokens: 1800, artifacts: [] },
    { id: 'demo-convo-3', title: 'Acme Web 2.4.0 release notes', created_at: ms(60 * 24 * 3), updated_at: ms(60 * 24 * 3), project_slug: 'acme-web', folder_id: null, starred: false, sidebar_group: null, sidebar_order: 2, sidebar_archived: 0, onboarding_session_id: null, messages: c3, context_tokens: 1200, artifacts: [] },
    { id: 'demo-convo-4', title: 'Weekly summary', created_at: ms(60 * 24 * 6), updated_at: ms(60 * 24 * 6), project_slug: null, folder_id: null, starred: false, sidebar_group: null, sidebar_order: 3, sidebar_archived: 0, onboarding_session_id: null, messages: [say('user', 'Give me a weekly summary.'), say('model', '31 prompts shipped this week across three projects, 2 partial, 1 failed. Acme API led with 12.')], context_tokens: 900, artifacts: [] },
  ];
  S.apollo = S.apollo || { convos };
  const summary = (c) => { const { messages, artifacts, ...rest } = c; return { ...rest, message_count: messages.length }; };
  fx['GET /apollo/conversations'] = () => S.apollo.convos.map(summary);
  demo.route('GET', /^\/apollo\/conversations\/([^/]+)$/, (ctx) => { const c = S.apollo.convos.find((x) => x.id === ctx.match[1]); return c ? c : { __status: 404, __body: { error: 'Conversation not found' } }; });
  demo.route('POST', /^\/apollo\/conversations$/, (ctx) => {
    const body = ctx.body || {};
    const c = { id: `demo-convo-${Date.now()}`, title: body.title || 'New conversation', created_at: Date.now(), updated_at: Date.now(), project_slug: body.project_slug || null, folder_id: null, starred: false,
      sidebar_group: null, sidebar_order: 0, sidebar_archived: 0, onboarding_session_id: null, messages: body.messages || [], context_tokens: body.context_tokens || 0, artifacts: [] };
    S.apollo.convos.unshift(c);
    return c;
  });
  demo.route('PATCH', /^\/apollo\/conversations\/([^/]+)$/, (ctx) => {
    const c = S.apollo.convos.find((x) => x.id === ctx.match[1]);
    if (!c) return { __status: 404, __body: { error: 'Conversation not found' } };
    const b = ctx.body || {};
    if (Array.isArray(b.messages)) c.messages = b.messages;
    if (b.title) c.title = b.title;
    c.updated_at = Date.now();
    return c;
  });
  demo.route('POST', /^\/apollo\/conversations\/([^/]+)\/title$/, (ctx) => {
    const c = S.apollo.convos.find((x) => x.id === ctx.match[1]);
    if (!c) return { __status: 404, __body: { error: 'Conversation not found' } };
    const first = String((ctx.body && ctx.body.first_message) || '').trim();
    if (first) c.title = first.length > 48 ? `${first.slice(0, 46)}...` : first;
    c.updated_at = Date.now();
    return c;
  });
  demo.route('DELETE', /^\/apollo\/conversations\/([^/]+)$/, (ctx) => { S.apollo.convos = S.apollo.convos.filter((x) => x.id !== ctx.match[1]); return { ok: true }; });

  // ── canned replies for POST /chat (an SSE-formatted body, read whole by the shim) ──
  const counts = () => {
    const items = Q.items;
    return { launch: items.filter((r) => r.section === 'approval').length, queued: items.filter((r) => r.section === 'launchpad').length,
      running: items.filter((r) => r.section === 'running'), today: items.filter((r) => r.section === 'history' && r.verdict === 'shipped').length };
  };
  function reply(text) {
    const t = String(text || '').toLowerCase();
    const c = counts();
    if (/(fail|wrong|broke|error)/.test(t)) return 'The one failure today is Pocket Notes #56. The agent stopped before committing because the WAL migration tests fail on Android API 28 (`database is locked`). Nothing was changed in the repo. I would split it into a guard prompt first, then the migration.';
    if (/(running|now|doing|progress|status)/.test(t)) {
      const r = c.running[0];
      return r ? `Right now **#${r.promptNumber}** is running on **${r.projectName}**: ${r.description}. ${c.queued} more ${c.queued === 1 ? 'prompt is' : 'prompts are'} queued and ${c.launch} ${c.launch === 1 ? 'is' : 'are'} waiting for your approval on the Launchpad.` : `Nothing is running right now. ${c.launch} ${c.launch === 1 ? 'prompt is' : 'prompts are'} waiting for your approval on the Launchpad.`;
    }
    if (/(ship|done|complet|finish|today)/.test(t)) return `${c.today} prompts have shipped today across Acme Web, Acme API and Pocket Notes. The newest one is at the top of History in the Pipeline panel. One was Partial and one failed; both are listed under Needs You.`;
    if (/(approve|launchpad|queue)/.test(t)) return `There ${c.launch === 1 ? 'is' : 'are'} ${c.launch} ${c.launch === 1 ? 'prompt' : 'prompts'} on the Launchpad. Open the Pipeline panel and press **Approve** on the card (or **Approve all**) to queue ${c.launch === 1 ? 'it' : 'them'}. Nothing starts until you do.`;
    if (/(hello|hi|hey|help)/.test(t)) return 'Hi! I can summarise what shipped, explain why a prompt failed, review a prompt before you approve it, or draft the next one. What would you like?';
    return 'This is a simulated Apollo in the demo, so I can only answer a few questions, such as what shipped today, what is running now, or why a prompt failed. In the real app I work across all your projects.';
  }
  // ── "Queue it": the drafted prompt goes through Apollo's action gate ──
  // orbit_queue_prompt is a gated write (src/config/tools.js; src/apollo/action-gate.js classes any queue tool as
  // destructive, never auto-approved), so the turn ends on the one confirmation card every gated call gets:
  // tool_use -> tool_result { confirmation_required, approvalId, confirmationCard }. Approve is POST /apollo/confirm/:id,
  // which runs the queue tool: the prompt lands on the Launchpad (pending approval) and the card resolves to "Done"
  // (the native tool path returns summary: null). Deny is DELETE /apollo/confirm/:id.
  const DRAFT = { project: 'pocket-notes', description: 'Guard the WAL migration on Android API 28', complexity: 'medium',
    content: '[Orbit] Prompt #59 — Guard the WAL migration on Android API 28\ncomplexity: medium\n\n## Task\nDetect API 28 at startup and keep journal_mode=DELETE there;\nenable WAL only on API 29+. Add a test for both paths.' };
  S.apolloGate = S.apolloGate || { pending: new Map(), seq: 0 };
  const MAX_ARG = 400;   // action-gate.js MAX_ARG_STRING
  function gateCard(args) {
    const redacted = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === 'string' && v.length > MAX_ARG ? `${v.slice(0, MAX_ARG)}[truncated]` : v]));
    return {
      title: 'Run orbit_queue_prompt',
      description: 'Apollo wants to run orbit_queue_prompt with these arguments. Nothing runs until you approve.',
      project: args.project || null, tool: 'orbit_queue_prompt', tier: 'destructive', category: 'queue',
      params: { tool: 'orbit_queue_prompt', ...redacted }, arguments: redacted, action: 'Approve', cancel: 'Deny',
      impact: 'Changes Orbit’s work queue.', warning: 'This can affect real systems and may not be undoable.', affectsProduction: true,
    };
  }
  const DENIAL = { ok: false, error: true, declined: true, status: 'failed_terminal', reason: 'user_denied', code: 'APOLLO_ACTION_DENIED', tool: 'orbit_queue_prompt',
    summary: 'The operator denied orbit_queue_prompt. It did not run. Do not retry it in the same form — ask what they would prefer instead.' };
  const wantsQueue = (t) => /^\s*(yes[,.!]?\s*)?(please\s+)?(queue (it|that|the prompt)|go ahead|do it)\b/i.test(t);
  const sse = (events) => `${events.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n')}\n\n`;
  const chunks = (text) => { const out = []; const words = text.split(/(\s+)/); for (let i = 0; i < words.length; i += 6) out.push({ type: 'chunk', text: words.slice(i, i + 6).join('') }); return out; };
  demo.route('POST', /^\/apollo\/confirm\/([^/]+)$/, (ctx) => {
    const id = decodeURIComponent(ctx.match[1]);
    const staged = S.apolloGate.pending.get(id);
    if (!staged) return { __status: 404, __body: { error: 'Confirmation not found, already used, or expired (5 minute window)' } };
    S.apolloGate.pending.delete(id);
    const api = S.scn && S.scn.api;
    if (!api) return { __status: 409, __body: { error: 'The queue is not available in this demo view.', recoverable: true, summary: 'The queue is not available.' } };
    const row = api.land({ project: staged.project, description: staged.description, complexity: staged.complexity });
    row.content = staged.content.replace(/Prompt #\d+/, `Prompt #${row.promptNumber}`);
    return { ok: true, summary: null, data: { success: true, id: row.queueRowId, queueRowId: row.queueRowId, promptNumber: row.promptNumber, project: row.project, status: 'pending_approval',
      message: `Queued prompt #${row.promptNumber} for ${row.project}: awaiting your approval in the Queue tab.` } };
  });
  demo.route('DELETE', /^\/apollo\/confirm\/([^/]+)$/, (ctx) => {
    const existed = S.apolloGate.pending.delete(decodeURIComponent(ctx.match[1]));
    return { ok: true, cancelled: true, existed, toolResult: existed ? DENIAL : null };
  });

  // Other features script their own turns (features/first-run.js): a handler gets (msgs, text, ctx) and returns an SSE body
  // or nothing. The kit is what they need to answer the way this file does (and to stage a gated queue call).
  S.apolloKit = S.apolloKit || {
    sse: (events) => sse(events), chunks: (text) => chunks(text), gateCard: (args) => gateCard(args),
    stage(draft) {
      const approvalId = `apollo:${(++S.apolloGate.seq).toString(36)}${Date.now().toString(36)}`;
      S.apolloGate.pending.set(approvalId, { ...draft });
      return approvalId;
    },
  };
  S.chatHandlers = S.chatHandlers || [];
  demo.route('POST', /^\/chat$/, (ctx) => {
    const msgs = (ctx.body && ctx.body.messages) || [];
    const last = [...msgs].reverse().find((m) => m.role === 'user' && !m._hidden && !(m._toolSystem || m._actionSystem)) || msgs[msgs.length - 1];
    const text = (last && ((last.parts && last.parts[0] && last.parts[0].text) || last.content)) || '';
    for (const handler of S.chatHandlers) {
      let out = null;
      try { out = handler(msgs, text, ctx); } catch (e) { demo.log.errors.push({ kind: 'chat-handler', msg: String(e && e.message) }); }
      if (out) return out;
    }
    const drafted = msgs.some((m) => m.role === 'model' && /Guard the WAL migration on Android API 28/.test((m.parts && m.parts[0] && m.parts[0].text) || ''));
    const queuedRow = Q.items.find((r) => r.project === DRAFT.project && r.description === DRAFT.description);
    if (wantsQueue(text) && drafted && !queuedRow) {
      const args = { project: DRAFT.project, content: DRAFT.content, complexity: DRAFT.complexity };
      const approvalId = `apollo:${(++S.apolloGate.seq).toString(36)}${Date.now().toString(36)}`;
      S.apolloGate.pending.set(approvalId, { ...DRAFT });
      const toolId = `call_${approvalId.slice(7)}`;
      const card = gateCard(args);
      const lead = 'Queuing it on Pocket Notes. Approve the card below and it goes to the Launchpad, where it still waits for your approval before it runs.';
      return sse([
        ...chunks(lead),
        { type: 'tool_use', id: toolId, name: 'orbit_queue_prompt', input: args },
        { type: 'tool_result', id: toolId, name: 'orbit_queue_prompt', input: args, ok: true,
          output: { result: { confirmation_required: true, approvalId, confirmationCard: card, summary: card.description } } },
        ...chunks('\n\nIt is staged and waiting on that card. Nothing has been queued yet.'),
        { type: 'done', usage: { input: 2100, output: 110 }, byok: false },
      ]);
    }
    const answer = queuedRow && wantsQueue(text)
      ? `It is already queued: #${queuedRow.promptNumber} is on Pocket Notes${queuedRow.section === 'approval' ? ', waiting for your approval on the Launchpad' : ''}.`
      : reply(text);
    return sse([...chunks(answer), { type: 'done', usage: { input: 1800, output: Math.round(answer.length / 4) }, byok: false }]);
  });
  demo.route('POST', /^\/chat\/action$/, () => ({ ok: true }));
})();
