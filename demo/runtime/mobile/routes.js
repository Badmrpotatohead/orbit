// Orbit demo mode (mobile) — the routes only the PWA uses. Owner: mobile workstream.
// Synthetic data only. Everything the shared fixtures already answer (queue, completions, git, pause,
// version, the scenario's approve / cancel / retry writes) is reused as is; this file adds what
// orbit-mobile/src/services/api.ts asks for that the desktop dashboard never does, and adapts the
// few desktop answers whose shape differs (see decorate()).
//
//   POST /api/auth/validate-token      boot auth (hooks/useAuth.ts -> services/api.ts validateSavedToken)
//   GET  /projects                     Projects tab, Pipeline labels, Apollo project picker
//   GET  /api/node/info                Pipeline "ran on" labels
//   GET  /api/queue/shipping-health    Pipeline footer line
//   GET  /api/completions/:p/:n/log    completion "View log"
//   POST/DELETE /agent/sessions/:p/:s/mobile-watch   live output lease for the running-card detail
//   GET  /context/:p/index, /context/:p/:name        project docs
//   GET  /deploy/health/:p, /release/builds/:p/history, /release/mobile-*   project detail git / builds
//   PATCH /queue/:p/:id, /api/prompts/:id/...        prompt edits
//   /api/mobile/push/*, /config/settings             Settings
//   /api/mobile/agent-sessions/*  (+ WS /attach)     Agent Sessions (Apollo tab drawer)
(() => {
  const demo = window.__demo;
  const S = demo.state;
  const U = S.util;
  const Q = S.Q;
  const cast = S.cast;
  const fx = demo.fixtures;
  const M = demo.mobile;
  const { iso } = U;
  const parseT = (s) => Date.parse(String(s).replace(' ', 'T') + (/Z$/.test(String(s)) ? '' : 'Z'));
  const notFound = (msg = 'Not found') => ({ __status: 404, __body: { error: msg } });
  const ok = (extra = {}) => ({ ok: true, success: true, ...extra });
  const slugs = cast.projects.map((p) => p.slug);

  // A route registered here must win over an older one for the same path.
  const routeFirst = (method, pattern, handler) => demo._routes.unshift({ method: method.toUpperCase(), pattern, handler });
  // Wrap an existing answer (exact fixture or route) without re-implementing it.
  function decorate(method, path, fn) {
    const key = `${method} ${path}`;
    if (typeof fx[key] !== 'undefined') {
      const inner = fx[key];
      fx[key] = (ctx) => fn(typeof inner === 'function' ? inner(ctx) : inner, ctx);
      return true;
    }
    const entry = demo._routes.find((r) => (r.method === method || r.method === '*') && r.pattern.test(path) && r.pattern.source !== '.*');
    if (!entry) return false;
    const inner = entry.handler;
    entry.handler = (ctx) => fn(inner(ctx), ctx);
    return true;
  }

  // The phone orders each Pipeline section by queueRowId, newest = highest (as on a real queue, where
  // ids rise with time). The shared seed hands ids out in display order, newest first, so History would
  // read oldest-first on the phone. Re-deal the seeded History rows' own ids oldest -> newest, once,
  // before anything has asked for them. (The live and Launchpad rows, 9001-9003, keep their ids.)
  const reId = (r, id) => {
    const was = r.queueRowId;
    r.id = id; r.queueRowId = id; r.rootQueueRowId = id; r.dismissKey = `demo-${id}`; r.renderKey = `queue:${id}`;
    if (r.log_path) r.log_path = r.log_path.replace(`q${was}.log`, `q${id}.log`);
    if (r.terminalReasonNormalized && 'authoritativeQueueRowId' in r.terminalReasonNormalized) r.terminalReasonNormalized.authoritativeQueueRowId = id;
  };
  (function chronologicalIds() {
    const hist = Q.items.filter((r) => r.section === 'history' && r.completedAt);
    const ids = hist.map((r) => r.queueRowId).sort((a, b) => a - b);
    hist.slice().sort((a, b) => parseT(a.completedAt) - parseT(b.completedAt)).forEach((r, i) => reId(r, ids[i]));
  })();
  // The scripted live run keeps its reserved id (9001) while it runs; the moment it finishes it becomes the
  // newest History row, so it takes the next id, before the completion event reaches the phone.
  const realEmit = demo.sse.emit.bind(demo.sse);
  demo.sse.emit = (payload, opts) => {
    if (payload && typeof payload === 'object' && (payload.type === 'prompt-completed' || payload.type === 'completion:appended')) {
      const row = Q.find(payload.queueRowId);
      if (row && row.section === 'history' && row.queueRowId < 9100) { reId(row, Q.nextId()); payload = { ...payload, queueRowId: row.queueRowId }; Q.touch(); }
    }
    return realEmit(payload, opts);
  };

  // ── boot / auth ──────────────────────────────────────────────────────────
  demo.route('POST', /^\/api\/auth\/validate-token$/, () => ({ ok: true }));
  fx['GET /api/node/info'] = { nodeName: cast.nodeName, platform: 'win32', connectedNodes: 0, relayConnected: false };

  // ── projects ─────────────────────────────────────────────────────────────
  const GROUP = { 'acme-web': 'Acme', 'acme-api': 'Acme', 'pocket-notes': 'Personal' };
  const buildCapability = (slug) => slug === 'pocket-notes'
    ? { android: { available: true, framework: 'react-native', supported: true, unsupportedReason: null, shipTarget: 'android-release-aab' },
      ios: { available: true, framework: 'react-native', supported: true, unsupportedReason: null, requiresMac: true, shipTarget: 'ios-release' },
      fastlane: { detected: true, lanes: ['beta', 'release'] } }
    : { android: { available: false, supported: false, unsupportedReason: 'Not a mobile project' }, ios: { available: false, supported: false, unsupportedReason: 'Not a mobile project' }, fastlane: { detected: false, lanes: [] } };
  fx['GET /projects'] = () => cast.projects.map((p, i) => {
    const running = Q.items.some((r) => r.project === p.slug && r.section === 'running');
    return {
      slug: p.slug, name: p.slug, display_name: p.project, color: p.color, status: 'active', group: GROUP[p.slug] || null,
      path: `C:\\Projects\\${p.slug}`, progress: p.progress, last_activity_minutes: running ? 0 : 6 + i * 17,
      mobileBuilds: buildCapability(p.slug), _projectSettings: { worktree: { isolation: 'required', dependencyMode: 'pool' } },
    };
  });

  // ── pipeline footer ──────────────────────────────────────────────────────
  fx['GET /api/queue/shipping-health'] = () => {
    const done = Q.items.filter((r) => r.section === 'history').length + 62;
    return { health: { terminalRows: done, notCleanRows: 3, notCleanRate: 3 / done, recantRate: 0, divergingRows: 0,
      slotAccounting: { active: false, liveCount: 1, statusCount: 1, consecutivePolls: 0 } }, divergences: [] };
  };

  // ── prompt edits ─────────────────────────────────────────────────────────
  const EDITED = (S.mobileEdits = S.mobileEdits || new Map());
  routeFirst('GET', /^\/queue\/([a-z0-9-]+)\/(\d+)\/content$/, (ctx) => {
    const row = Q.find(ctx.match[2]);
    if (!row) return notFound();
    return { id: row.queueRowId, content: EDITED.get(String(row.queueRowId)) || Q.promptContent(row) };
  });
  demo.route('PATCH', /^\/queue\/([a-z0-9-]+)\/(\d+)$/, (ctx) => {
    const row = Q.find(ctx.match[2]);
    if (!row) return notFound('Prompt not found in this demo');
    const content = String((ctx.body && ctx.body.content) || '').trim();
    if (content) {
      EDITED.set(String(row.queueRowId), content);
      const header = content.match(/Prompt\s+#?\d+[a-z]?\s*[—–-]\s*(.+)/i);
      if (header) row.description = header[1].replace(/^\[Orbit\]\s*/i, '').trim().slice(0, 110);
      const cx = (content.match(/complexity:\s*(low|medium|high|ludicrous)/i) || [])[1];
      if (cx) row.complexity = cx.toLowerCase();
      Q.touch();
      demo.sse.emit({ type: 'queue-updated', project: row.project, slug: row.project, queueRowId: row.queueRowId });
    }
    return ok();
  });
  demo.route('PATCH', /^\/api\/prompts\/(\d+)\/metadata$/, (ctx) => {
    const row = Q.find(ctx.match[1]);
    const cx = ctx.body && ctx.body.metadata && ctx.body.metadata.complexity;
    if (row && cx) { row.complexity = cx; Q.touch(); demo.sse.emit({ type: 'queue-updated', project: row.project, slug: row.project, queueRowId: row.queueRowId }); }
    return ok({ metadata: { complexity: cx } });
  });
  demo.route('POST', /^\/api\/prompts\/(\d+)\/apollo-review-decisions$/, (ctx) => {
    const row = Q.find(ctx.match[1]);
    return ok({ applied: false, entry: row ? Q.publicRow(row) : {} });
  });
  fx['GET /api/models/retry-picker'] = { providers: [{ provider: 'anthropic', models: ['claude-haiku-4-5', 'claude-sonnet-5-5', 'claude-opus-5-5'] }] };

  // ── agent output: plain-text log of a scripted run ───────────────────────
  // Same scripts the CLI replay plays (demo.cliTranscripts), flattened to ANSI-free text.
  const scriptFor = (slug) => { const t = demo.cliTranscripts || {}; return t[slug] || t['acme-web'] || t.default || { steps: [] }; };
  function plainLines(slug, description) {
    const tr = scriptFor(slug);
    const out = [];
    const wrap = (text, pad = '') => String(text).split('\n').forEach((l) => out.push(pad + l));
    for (const st of tr.steps) {
      switch (st.t) {
        case 'user': out.push(`> ${description}`, ''); break;
        case 'say': wrap(`● ${st.text}`); out.push(''); break;
        case 'tool': out.push(`● ${st.name}(${st.arg})`, `  ⎿  ${st.result}`, ''); break;
        case 'edit':
          out.push(`● ${st.create ? 'Write' : 'Update'}(${st.file})`);
          for (const [n, sign, text] of st.diff) out.push(`  ${String(n).padStart(3)} ${sign === ' ' ? ' ' : sign} ${text}`);
          out.push(''); break;
        case 'todo': st.items.forEach(([state, text]) => out.push(`  ${state === 'done' ? '☒' : '☐'} ${text}${state === 'active' ? '  (in progress)' : ''}`)); out.push(''); break;
        case 'bash':
          out.push(`● Bash(${st.cmd})`);
          (st.out || []).forEach(([text]) => out.push(`  ⎿  ${text}`));
          if (!(st.out || []).length) out.push('  ⎿  (no output)');
          out.push(''); break;
        case 'done': wrap(`● ${st.text}`); out.push(''); break;
        default: break;
      }
    }
    return out;
  }
  // A finished run other than the scripted live one: a short log built from the row itself, so the log
  // always matches the card it was opened from.
  const TOUCH = { 'acme-web': ['src/components/Avatar.tsx', 'src/components/UserList.tsx', 'tests/avatar.spec.ts'], 'acme-api': ['src/routes/search.ts', 'src/middleware/rateLimit.ts', 'test/search.test.ts'], 'pocket-notes': ['src/components/SyncBanner.tsx', 'src/sync/conflicts.ts', '__tests__/sync.test.ts'] };
  const TESTCMD = { 'acme-web': ['npm test', 'vitest run', '✓'], 'acme-api': ['npm test', 'jest', 'PASS'], 'pocket-notes': ['npx jest', 'jest', 'PASS'] };
  function templateLines(row) {
    const files = (row.changedFiles && row.changedFiles.length ? row.changedFiles : TOUCH[row.project]) || ['src/index.ts'];
    const rnd = U.rng(Number(row.promptNumber) * 31 + 7);
    const n = (lo, hi) => lo + Math.floor(rnd() * (hi - lo));
    const [cmd, runner, mark] = TESTCMD[row.project] || ['npm test', 'vitest run', '✓'];
    const tests = n(9, 31);
    const out = [`> ${row.description}`, '',
      '● I will read the files this change touches first, then make it in the existing style.', ''];
    out.push(`● Read(${files[0]})`, `  ⎿  Read ${n(60, 220)} lines`, '');
    if (files[1]) out.push(`● Read(${files[1]})`, `  ⎿  Read ${n(40, 180)} lines`, '');
    files.slice(0, 2).forEach((f) => out.push(`● Update(${f})`, `  ⎿  Updated ${f} with ${n(4, 28)} additions and ${n(0, 9)} removals`, ''));
    if (files[2]) out.push(`● Write(${files[2]})`, `  ⎿  Wrote ${n(18, 64)} lines to ${files[2]}`, '');
    out.push(`● Bash(${cmd})`, `  ⎿  > ${runner}`, `  ⎿  ${mark} ${tests} tests passed`, '');
    if (row.verdict === 'partial') out.push(`● ${row.reportSummary || 'Part of this is done; the rest needs a decision.'}`, '');
    else out.push(`● Done. ${row.reportSummary || `${row.description}.`}`, '');
    return out;
  }
  const rowFor = (slug, n, queueRowId) => Q.find(queueRowId)
    || Q.items.find((r) => r.project === slug && String(r.promptNumber) === String(n))
    || ((Q.olderRows && Q.olderRows[slug]) || []).find((r) => String(r.promptNumber) === String(n)) || null;
  const logFor = (slug, n, queueRowId) => {
    const row = rowFor(slug, n, queueRowId);
    const p = cast.bySlug[slug];
    const verdict = row && row.verdict ? row.verdict : 'shipped';
    const desc = (row && row.description) || `Prompt #${n}`;
    const head = [`Orbit run log - ${p ? p.project : slug} #${n}`, `runner: claude  model: ${(row && row.model) || 'claude-sonnet-5-5'}  worktree: orbit/run-q${(row && row.queueRowId) || n}`, '-'.repeat(44), ''];
    const live = row && String(row.queueRowId) === String(cast.running.queueRowId);
    const lines = verdict === 'failed'
      ? [`> ${desc}`, '', '● I will start by reading the migration code and the failing test setup.', '', '● Bash(npx jest migrations)', '  ⎿  FAIL  __tests__/migrations.test.ts', '  ⎿  database is locked (Android API 28)', '', `● ${(row && row.error) || 'The agent stopped before committing.'}`, '']
      : (live || !row ? plainLines(slug, desc) : templateLines(row));
    const tail = verdict === 'failed' ? '[orbit] Prompt reported Failed' : `[orbit] Prompt #${n} reported ${verdict === 'partial' ? 'Partial' : 'Shipped'}${row && row.commit ? ` - commit ${String(row.commit).slice(0, 7)}` : ''}`;
    return `${head.join('\n')}\n${lines.join('\n')}\n${tail}\n`;
  };
  demo.route('GET', /^\/api\/completions\/([a-z0-9-]+)\/([^/]+)\/(log|raw-log)$/, (ctx) => {
    const qr = ctx.url && ctx.url.searchParams.get('queueRowId');
    return { found: true, content: logFor(ctx.match[1], decodeURIComponent(ctx.match[2]), qr), truncated: false, omittedBytes: 0, queueRowId: qr ? Number(qr) : null };
  });

  // Running-card detail: the phone holds a watch lease; output arrives as `output` SSE chunks.
  // The lines revealed so far follow the CLI replay's own clock, so both screens tell the same story.
  const clocks = (M.clocks = M.clocks || new Map());
  const startedAt = (sessionId) => { if (!clocks.has(sessionId)) clocks.set(sessionId, Date.now() - 2500); return clocks.get(sessionId); };
  const sessionRow = (sessionId) => Q.items.find((r) => r.sessionId === sessionId && r.section === 'running') || Q.items.find((r) => r.sessionId === sessionId) || null;
  function revealed(sessionId) {
    const row = sessionRow(sessionId);
    if (!row) return [];
    const lines = plainLines(row.project, row.description);
    const planned = (demo.cli && demo.cli.plannedMs && demo.cli.plannedMs(sessionId)) || 40000;
    const frac = row.section === 'running' ? Math.min(1, (Date.now() - startedAt(sessionId)) / planned) : 1;
    return lines.slice(0, Math.max(3, Math.ceil(lines.length * frac)));
  }
  const sent = (M.sent = M.sent || new Map());
  const watchers = (M.watchers = M.watchers || new Set());
  demo.route('POST', /^\/agent\/sessions\/([^/]+)\/([^/]+)\/mobile-watch$/, (ctx) => {
    const sid = decodeURIComponent(ctx.match[2]);
    watchers.add(sid);
    const catchUp = ctx.url && ctx.url.searchParams.get('tail');
    const lines = revealed(sid);
    if (catchUp) sent.set(sid, lines.length);
    return { ok: true, expiresAt: Date.now() + 45000, ...(catchUp ? { tail: lines.join('\n') } : {}) };
  });
  demo.route('DELETE', /^\/agent\/sessions\/([^/]+)\/([^/]+)\/mobile-watch$/, (ctx) => { watchers.delete(decodeURIComponent(ctx.match[2])); return { ok: true }; });
  setInterval(() => {
    for (const sid of watchers) {
      const row = sessionRow(sid);
      if (!row || row.section !== 'running') continue;
      const lines = revealed(sid);
      const from = sent.get(sid) || 0;
      if (lines.length <= from) continue;
      sent.set(sid, lines.length);
      demo.sse.emit({ type: 'output', project: row.project, slug: row.project, queueRowId: row.queueRowId, sessionId: sid, promptNumber: row.promptNumber, chunk: `\n${lines.slice(from).join('\n')}` });
    }
  }, 1800);

  // ── project detail ───────────────────────────────────────────────────────
  // Docs: the mobile routes map onto the desktop /api/context/:slug fixtures.
  const ago = (d) => iso(60 * 24 * d);
  demo.route('GET', /^\/context\/([a-z0-9-]+)\/index$/, async (ctx) => {
    const slug = ctx.match[1];
    const r = await (await fetch(`/api/context/${slug}`)).json();
    const files = [...(r.project || []).map((d) => ({ ...d, source: 'project' })), ...(r.global || []).map((d) => ({ ...d, source: 'global' }))];
    return { files: files.map((d) => ({ name: d.name, filename: d.name, title: d.name.replace(/\.md$/, '').replace(/[-_]/g, ' ').replace(/^./, (c) => c.toUpperCase()),
      sizeBytes: d.size, lastModified: d.lastModified || ago(3), source: d.source })) };
  });
  demo.route('GET', /^\/context\/([a-z0-9-]+)\/([^/]+)$/, async (ctx) => {
    const slug = ctx.match[1];
    const name = decodeURIComponent(ctx.match[2]);
    for (const scope of [slug, 'global']) {
      const r = await fetch(`/api/context/${scope}/file?path=${encodeURIComponent(name)}`);
      if (r.ok) { const b = await r.json(); if (b && typeof b.content === 'string') return b.content; }
    }
    return notFound('Document not found');
  });
  decorate('GET', '/git/acme-web/status', (out) => {
    // The dashboard lists changed files as { file, status }; the phone lists plain paths.
    if (!out || typeof out !== 'object') return out;
    const names = (list) => (Array.isArray(list) ? list.map((f) => (f && typeof f === 'object' ? f.file || f.path || '' : String(f))).filter(Boolean) : []);
    return { ...out, staged: names(out.staged), modified: names(out.modified), untracked: names(out.untracked) };
  });
  const DEPLOY = {
    'acme-web': { provider: 'vercel', status: 'ready', service: 'acme-web', url: 'https://acme-web.example.test', message: 'Production deployment is live.' },
    'acme-api': { provider: 'railway', status: 'ready', service: 'acme-api', url: 'https://api.acme.example.test', message: 'Service healthy, 2 replicas.' },
    'pocket-notes': { provider: 'testflight', status: 'ready', service: 'pocket-notes', url: '', message: 'Build 2.4.0 (118) is available to testers.' },
  };
  demo.route('GET', /^\/deploy\/health\/([a-z0-9-]+)$/, (ctx) => ({ ...(DEPLOY[ctx.match[1]] || { provider: null, status: 'unknown' }), checkedAt: iso(2), code: 'ok' }));

  // Mobile builds (Pocket Notes only): a history, plus a simulated build that finishes in ~14 s.
  const BUILDS = (S.mobileBuilds = S.mobileBuilds || []);
  const mkBuild = (id, mins, status, target, extra = {}) => ({
    _pbKey: `local:${id}`, id, engine: 'dispatch', project: 'pocket-notes', target, platform: target.startsWith('ios') ? 'ios' : 'android', status,
    source: 'local', started_at: iso(mins), finished_at: status === 'running' ? null : iso(mins - 6), verify_result: status === 'success' ? 'passed' : undefined,
    upload_intent: 'upload', upload_outcome: status === 'success' ? 'uploaded' : undefined, version: '2.4.0', build_number: 118 - id, ...extra,
  });
  if (!BUILDS.length) {
    BUILDS.push(mkBuild(31, 60 * 5, 'success', 'android-release-aab', { upload_message: 'Uploaded to Play internal testing' }),
      mkBuild(30, 60 * 29, 'success', 'ios-release', { upload_message: 'Processed by TestFlight', source: 'remote', sourceNodeId: 'demo-mac', sourceNodeLabel: 'Demo Mac', _pbKey: 'remote:demo-mac:30' }),
      mkBuild(29, 60 * 53, 'failed', 'android-release-aab', { verify_result: 'failed', error_message: 'Gradle: signing config "release" is missing a keystore password (demo).' }));
  }
  const buildList = (ctx) => {
    const slug = ctx.match[1];
    return { ok: true, project: slug, builds: slug === 'pocket-notes' ? BUILDS.map((b) => ({ ...b })) : [], degraded: false, mode: 'unified', sources: { legacy: { available: true, count: 0 }, dispatch: { available: true, count: BUILDS.length }, remote: { available: true, count: 1 } } };
  };
  demo.route('GET', /^\/release\/builds\/([a-z0-9-]+)\/history$/, buildList);
  demo.route('GET', /^\/api\/builds\/([a-z0-9-]+)\/history$/, buildList);
  const BUILD_LOG = ['> Resolving dependencies', '> Task :app:bundleRelease', 'BUILD SUCCESSFUL in 12s', '> Signing app-release.aab', '> Uploading to Play internal testing', 'Upload complete (demo, nothing was uploaded)'];
  demo.route('GET', /^\/release\/build\/([^/]+)$/, (ctx) => {
    const b = BUILDS.find((x) => String(x.id) === decodeURIComponent(ctx.match[1]));
    return b ? { ok: true, build: { ...b, live: b.status === 'running' ? { running: true, startedAt: b.started_at } : null } } : notFound('Build not found');
  });
  demo.route('GET', /^\/release\/build\/([^/]+)\/log$/, (ctx) => {
    const b = BUILDS.find((x) => String(x.id) === decodeURIComponent(ctx.match[1]));
    const n = b && b.status === 'running' ? Math.min(BUILD_LOG.length, 1 + Math.floor((Date.now() - Date.parse(b.started_at)) / 2400)) : BUILD_LOG.length;
    return BUILD_LOG.slice(0, n).join('\n');
  });
  demo.route('POST', /^\/release\/build\/([a-z0-9-]+)$/, (ctx) => {
    const id = Math.max(...BUILDS.map((b) => b.id)) + 1;
    const b = mkBuild(id, 0, 'running', (ctx.body && ctx.body.target) || 'android-release-aab');
    BUILDS.unshift(b);
    setTimeout(() => { b.status = 'success'; b.finished_at = iso(0); b.verify_result = 'passed'; b.upload_outcome = 'uploaded'; b.upload_message = 'Uploaded to Play internal testing'; }, 14000);
    return { ok: true, buildId: String(id), status: 'running', snapshotDigest: U.hex(`build-${id}`, 12) };
  });
  demo.route('POST', /^\/release\/build\/([^/]+)\/cancel$/, (ctx) => {
    const b = BUILDS.find((x) => String(x.id) === decodeURIComponent(ctx.match[1]));
    if (b) { b.status = 'failed'; b.finished_at = iso(0); b.error_message = 'Cancelled in the demo.'; }
    return ok();
  });
  demo.route('GET', /^\/release\/mobile-macs\/([a-z0-9-]+)$/, () => ({ ok: true, macs: [{ nodeId: 'demo-mac', nodeLabel: 'Demo Mac', platform: 'darwin', online: true }] }));
  demo.route('GET', /^\/release\/mobile-capability\/([^/]+)\/([a-z0-9-]+)$/, () => ({ ok: true, capability: { online: true, projectAvailable: true, iosProjectAvailable: true, toolchainReady: true, iosBuildConfigured: true, iosShipConfigured: true } }));
  demo.route('POST', /^\/release\/mobile-build\/([^/]+)\/([a-z0-9-]+)$/, (ctx) => {
    const id = Math.max(...BUILDS.map((b) => b.id)) + 1;
    const b = mkBuild(id, 0, 'running', 'ios-release', { source: 'remote', sourceNodeId: ctx.match[1], sourceNodeLabel: 'Demo Mac', _pbKey: `remote:${ctx.match[1]}:${id}` });
    BUILDS.unshift(b);
    setTimeout(() => { b.status = 'success'; b.finished_at = iso(0); b.upload_message = 'Processed by TestFlight'; }, 16000);
    return { ok: true, buildId: String(id), targetNodeId: ctx.match[1], action: ctx.body && ctx.body.action, status: 'running' };
  });

  // ── settings ─────────────────────────────────────────────────────────────
  const prefs = (S.mobilePrefs = S.mobilePrefs || { apolloPersonality: 'casual' });
  const baseSettings = fx['GET /config/settings'];
  fx['GET /config/settings'] = (ctx) => ({ ...(typeof baseSettings === 'function' ? baseSettings(ctx) : baseSettings), ...prefs });
  demo.route('POST', /^\/config\/settings$/, (ctx) => {
    Object.assign(prefs, (ctx.body && typeof ctx.body === 'object') ? ctx.body : {});
    demo.sse.emit({ type: 'config-updated' });
    return { ...prefs };
  });
  // Dictation: pwa-boot.js feeds the recorder a silent stream (no microphone is ever opened); the "transcript"
  // is one of a few canned questions Apollo can answer.
  const SAID = ['What is running right now?', 'What shipped today?', 'Why did Pocket Notes #56 fail?', 'What is waiting for my approval?'];
  let said = 0;
  fx['GET /api/mobile/transcribe/available'] = { available: true };
  demo.route('POST', /^\/api\/mobile\/transcribe$/, () => ({ transcript: SAID[said++ % SAID.length] }));
  fx['GET /api/mobile/push/public-key'] = { publicKey: 'BDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoDemoAA' };
  const subs = (S.mobilePush = S.mobilePush || { id: null, prefs: { prompt_completed: true, diary_update: true, queue_update: false } });
  demo.route('POST', /^\/api\/mobile\/push\/subscriptions$/, (ctx) => {
    subs.id = 'demo-push-subscription';
    if (ctx.body && ctx.body.categories) subs.prefs = { ...subs.prefs, ...ctx.body.categories };
    return { subscription: { id: subs.id, preferences: subs.prefs, createdAt: iso(0), updatedAt: iso(0), failureCount: 0 } };
  });
  demo.route('GET', /^\/api\/mobile\/push\/status$/, () => ({ subscription: subs.id ? { id: subs.id, preferences: subs.prefs, createdAt: iso(60), updatedAt: iso(1), lastSuccessAt: null, failureCount: 0 } : null }));
  demo.route('PATCH', /^\/api\/mobile\/push\/subscriptions\/([^/]+)\/preferences$/, (ctx) => {
    if (ctx.body && ctx.body.categories) subs.prefs = { ...subs.prefs, ...ctx.body.categories };
    return { subscription: { id: subs.id || ctx.match[1], preferences: subs.prefs } };
  });
  demo.route('DELETE', /^\/api\/mobile\/push\/subscriptions\/([^/]+)$/, () => { subs.id = null; return ok(); });
  // "Send prompt test": the real route sends one push to this device; here nothing is sent (the OS banner is never shown)
  demo.route('POST', /^\/api\/mobile\/push\/test$/, (ctx) => (subs.id ? { ok: true, sent: 1, category: (ctx.body && ctx.body.category) || 'prompt_completed', demo: true }
    : { __status: 404, __body: { error: 'Subscription not found for this device and Orbit node.', code: 'SUBSCRIPTION_NOT_FOUND' } }));

  // ── agent sessions (Apollo tab → Agent sessions) ─────────────────────────
  const liveSessions = () => Q.items.filter((r) => r.section === 'running' && r.sessionId).map((r) => ({
    sessionId: r.sessionId, projectId: r.project, projectName: r.projectName, title: `#${r.promptNumber} ${r.description}`,
    workspacePath: `C:\\Projects\\${r.project}`, agentLabel: 'Claude Code', nodeLabel: 'This machine', channelMode: 'structured',
    conversationAvailable: true, startedAt: r.startedAt ? new Date(parseT(r.startedAt)).toISOString() : iso(2), alive: true, viewers: 1, leaseHolder: 'desktop',
  }));
  fx['GET /api/mobile/agent-sessions'] = () => ({ sessions: liveSessions(), mobileViewer: 'REMOTE_VIEWER_PROVED', mobileLaunch: 'REMOTE_LAUNCH_PROVED', phase: 'REMOTE_LAUNCH', canLaunch: true, rawTerminalAvailable: false });
  fx['GET /api/mobile/agent-sessions/agents'] = { agents: [
    { runnerId: 'claude', label: 'Claude Code', vendor: 'anthropic', launchable: true, needs: [], structured: true },
    { runnerId: 'codex', label: 'Codex CLI', vendor: 'openai', launchable: true, needs: [], structured: true },
  ] };
  fx['GET /api/mobile/agent-sessions/setup'] = { lastUsed: { workspace: 'C:\\Projects\\acme-web' } };
  fx['GET /api/mobile/agent-sessions/runner-models'] = (ctx) => ({ models: (ctx.url && ctx.url.searchParams.get('agentId')) === 'codex'
    ? [{ id: 'gpt-5-codex', displayName: 'gpt-5-codex' }] : [{ id: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' }, { id: 'claude-opus-5-5', displayName: 'Opus 5.5' }] });
  demo.route('GET', /^\/api\/mobile\/agent-sessions\/([^/]+)\/chrome$/, () => ({ channelMode: 'structured', context: { pct: 0.42, measured: true } }));
  demo.route('POST', /^\/api\/mobile\/agent-sessions$/, () => ({ operationId: 'demo-launch-1', state: 'succeeded', sessionId: cast.running.sessionId, message: 'Session started (demo).' }));
  demo.route('GET', /^\/api\/mobile\/agent-sessions\/launches\/([^/]+)$/, () => ({ operationId: 'demo-launch-1', state: 'succeeded', sessionId: cast.running.sessionId }));
  demo.route('POST', /^\/api\/mobile\/agent-sessions\/([^/]+)\/handoff$/, () => ({ ok: true, newSessionId: cast.running.sessionId }));

  // WS /api/mobile/agent-sessions/attach?session=ID — a read-only conversation view of the live run:
  // governed frames from the same script the CLI replays (see agent-session-conversation.js for the vocabulary).
  demo.ws.handle((u) => { try { return new URL(u, location.href).pathname === '/api/mobile/agent-sessions/attach'; } catch { return false; } }, (socket) => {
    let sid = null;
    try { sid = new URL(socket.url, location.href).searchParams.get('session'); } catch { /* none */ }
    const row = sessionRow(sid);
    const slug = row ? row.project : 'acme-web';
    const desc = row ? row.description : 'Working on the project';
    const tr = scriptFor(slug);
    let closed = false;
    socket.addEventListener('close', () => { closed = true; });
    let n = 0;
    const send = (frame) => { if (!closed) socket.serverSend(frame); };
    const msgId = () => `msg_demo_${++n}`;
    send({ type: 'lease', hasLease: false, holder: { kind: 'desktop', label: 'Desktop' }, readOnly: true });
    send({ type: 'attached', hasLease: false, chrome: { channelMode: 'structured', context: { pct: 0.42, measured: true } } });
    let useId = 0;
    const script = [];
    script.push({ kind: 'assistant', blocks: { text: [`I'll work on: ${desc}.`] } });
    for (const st of tr.steps) {
      if (st.t === 'say') script.push({ kind: 'assistant', blocks: { text: [st.text] } });
      if (st.t === 'tool' || st.t === 'edit' || st.t === 'bash') {
        const id = `toolu_demo_${++useId}`;
        const name = st.t === 'tool' ? st.name : st.t === 'edit' ? (st.create ? 'Write' : 'Edit') : 'Bash';
        const input = st.t === 'tool' ? { path: String(st.arg).replace(/^pattern:.*path:\s*"?/, '').replace(/"$/, '') } : st.t === 'edit' ? { file_path: st.file } : { command: st.cmd };
        const result = st.t === 'tool' ? st.result : st.t === 'edit' ? `Applied ${st.diff.filter((d) => d[1] !== ' ').length} line changes to ${st.file}` : ((st.out || []).map((o) => o[0]).join('\n') || '(no output)');
        script.push({ kind: 'assistant', blocks: { toolUses: [{ toolUseId: id, name, input }] } });
        script.push({ kind: 'user', blocks: { toolResults: [{ toolUseId: id, isError: false, content: result }] } });
      }
    }
    // Replay what has "happened so far" at once, then trickle the rest.
    const so = Math.max(4, Math.floor(script.length * 0.45));
    let i = 0;
    const emitOne = () => {
      const st = script[i++];
      send({ type: 'agent-event', kind: st.kind, event: { message: { id: msgId() } }, blocks: st.blocks, timestamp: Date.now() });
    };
    setTimeout(() => { for (; i < so && i < script.length; ) emitOne(); }, 250);
    const timer = setInterval(() => { if (closed || i >= script.length) { clearInterval(timer); return; } emitOne(); }, 2600);
    socket.onClientMessage((raw) => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      // Read-only on purpose: a visitor must not be able to type into anything that looks like a real session.
      if (m.type === 'take-lease') send({ type: 'lease-refused', reason: 'Taking control is switched off in the demo.' });
      else if (m.type === 'message' || m.type === 'interrupt' || m.type === 'permission-answer') send({ type: `${m.type}-refused`, reason: 'input-lease-required' });
    });
  });
})();
