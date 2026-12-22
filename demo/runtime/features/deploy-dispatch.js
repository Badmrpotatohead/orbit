// Orbit demo mode — Deploy and Dispatch (project tabs, release flows). Owner: deploy/dispatch workstream.
//
// What this makes real in the project window (src/dashboard.html; every synthetic value below is invented):
//
//   Deploy tab    acme-web on Vercel (auto-detected project, production + preview env vars, latest deployment, health green,
//                 "Redeploy" / "Sync Env Vars" / "View Env Vars"), acme-api on Railway (project -> environment -> service,
//                 env vars, latest deployment, health green). Env values are always `••••••••`; nothing here is shaped
//                 like a token. The env listings are masked the way src/vault-boundary.js maskDeployEnvList masks them (first four characters,
//                 "…", the length; `length`, `masked: true`), over invented values. The sidebar / pipeline deploy dots follow GET /deploy/health.
//   Dispatch tab  pocket-notes as an iOS + Android app (four lanes, a Play internal + TestFlight build history, release notes,
//                 a published release group) and acme-web as a web release (two zip lanes). Starting a build runs it through
//                 its stages (preparing -> build -> verify -> release notes -> manifest -> upload -> succeeded) as a function of
//                 the clock, so the dashboard's own 2 s pollers (/release/build/:id, /release/build/:id/log) draw it. Publish
//                 creates a draft release, Go Live publishes it, "Build All Release" stages a release group, and acme-api can
//                 run the real "Set up release lanes" wizard.
//
// Writes work in-state: redeploy, sync env vars, add / delete env vars, link a project, start / cancel a build, create a draft
// release, go live, approve release notes. Timers + __demo.sse.emit carry the events the UI listens to (deploy, release-build-started,
// build-complete). Everything is derived from timestamps in `window.__demo.state.deployDispatch`, so a page load looks the same
// every time. ?ddspeed=2 runs the stages at double speed (capture helper).
//
// Routes answered (dashboard.html line that reads each):
//   GET  /config                                  61 loadPdDeployContent (services.<provider>.project_id, railwayEnvironmentId, railwayServiceId)
//   POST /api/config, POST /api/projects/:p/settings   deploySaveConfig / deploySaveField (link a provider project)
//   GET  /vault                                   39278 vaultSecrets (the Deploy tab reads the vercel / railway entries)
//   GET  /api/deploy/auto-discover/:p             61460 auto-detect the Vercel / Railway project from the git remote
//   GET  /deploy/vercel/projects, /:id/envs, /:id/latest     61497 / 61551 / 61558
//   POST /deploy/vercel/projects/:id/{deploy,envs,sync-envs}, DELETE /:id/envs/:envId     62047 / 61913 / 61790 / 61840
//   GET  /deploy/railway/projects, /envs          61498 / 61651;  POST /deploy/railway/{deploy,envs,sync-envs}, DELETE /envs    62110 / 61984 / 61820 / 61853
//   GET  /deploy/vault-entries/:p                 61784 / 61814 (sync source, values redacted)
//   GET  /deploy/health, /deploy/health/:p, /api/deploy/health/:p      38284 (all) / 38273 (one) / 61569 (the Deploy tab)
//   GET  /api/git/head/:p                         61610 (deployed commit vs HEAD -> "Redeploy")
//   GET  /deploys                                 recent deploy events (phone project detail)
//   GET  /release/config/:p                       41049 capability + lanes; POST /release/config/:p (Build settings save)
//   GET  /release/builds/:p, /release/version/:p, /release/intents/:p       69893-69895 _pbLoadBuilds
//   POST /release/version/:p, /release/release-group/:p, /release/release-group-preflight/:p, /release/release-group/:id/{accept,fail}   71434-71490 Build all
//   POST /release/build/:p (start), GET /release/build/:id, GET /release/build/:id/log, POST /release/build/:id/cancel      71231 / 70080 / 70144 / 70343
//   GET  /release/publish/:id/preflight, POST /release/publish/:id, POST /release/golive/:id       69530 / 71660 / 71610
//   GET  /release/notes/:p/review, POST /release/notes/:p/{regenerate,revision,approve}    src/modules/release-notes-panel.js
//   GET  /release/detect/:p, POST /release/setup/:p         71095 / 71175 (acme-api: "Set up release lanes")
//
// Scenes: deploy, deploy-redeploy, dispatch, dispatch-release.
(() => {
  'use strict';
  const demo = window.__demo;
  if (!demo) return;
  const S = demo.state;
  const U = S.util;
  const cast = S.cast;
  const fx = demo.fixtures;
  if (!U || !cast) return;
  const params = new URLSearchParams(location.search);
  const SP = Math.max(0.25, Number(params.get('ddspeed')) || 1);        // stage speed-up (capture helper)
  const sleep = U.sleep;
  const now = () => Date.now();
  const ago = (mins) => now() - mins * 60000;
  const isoAt = (ms) => new Date(ms).toISOString();
  const hex = (seed, len) => U.hex(seed, len);
  const uuid = (seed) => { const h = hex(seed, 32); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`; };
  const REDACT = '••••••••';
  // The env listing routes mask every value as maskDeployEnvList does (src/vault-boundary.js, PR #62): `${first 4}…${length}`,
  // plus `length` and `masked: true`. The raw values are invented here and never leave this function.
  const FAKE_ENV = { NEXT_PUBLIC_SITE_URL: 'https://acme-web.example.test', NEXT_PUBLIC_API_BASE_URL: 'https://api.acme.example.test/v1',
    NEXT_PUBLIC_ANALYTICS_ID: 'demo-analytics-0000', DATABASE_URL: 'postgres://acme_app@db.acme.example.test:5432/acme', REDIS_URL: 'redis://cache.acme.example.test:6379',
    LOG_LEVEL: 'info', RATE_LIMIT_PER_MIN: '120', PORT: '8080' };
  const maskEnv = (env, keyName) => {
    const k = String(keyName || '');
    const raw = FAKE_ENV[k] || `demo-not-a-secret-${k.toLowerCase().replace(/_/g, '-')}`;
    return { ...env, value: `${raw.slice(0, 4)}…${raw.length}`, length: raw.length, masked: true };
  };
  const WEB = 'acme-web';
  const API = 'acme-api';
  const NOTES = 'pocket-notes';
  const slugOf = (s) => cast.bySlug[s];
  const notFound = (msg = 'Not found') => ({ __status: 404, __body: { error: msg } });
  const PASS = Symbol('pass');

  // A route registered here must win over an older one for the same path (workspaces.js answers a few of these as "missing").
  // Returning PASS hands the request to the next matching route, so only the slugs this file owns are taken over.
  function routeFirst(method, pattern, handler) {
    const M = method.toUpperCase();
    const entry = {
      method: M, pattern,
      handler: (ctx) => {
        const out = handler(ctx);
        if (out !== PASS) return out;
        const list = demo._routes;
        for (let i = list.indexOf(entry) + 1; i < list.length; i++) {
          const r = list[i];
          if (r.method !== M && r.method !== '*') continue;
          const m = ctx.path.match(r.pattern);
          if (m) return r.handler({ ...ctx, match: m });
        }
        return undefined;
      },
    };
    demo._routes.unshift(entry);
  }
  // Wrap an existing exact fixture without re-implementing it.
  const wrapFixture = (key, fn) => { const inner = fx[key]; fx[key] = (ctx) => fn(typeof inner === 'function' ? inner(ctx) : inner, ctx); };

  // The dashboard decides which lanes run "on this machine" from the browser's own platform (_pbLocalPlatform), so every lane
  // is declared for that platform: whoever opens the demo, the lanes are active and the builds run here.
  const localPlatform = (() => {
    const p = String(navigator.platform || '').toLowerCase();
    return p.includes('win') ? 'win' : p.includes('mac') ? 'mac' : p.includes('linux') ? 'linux' : 'win';
  })();

  const D = (S.deployDispatch = S.deployDispatch || { seq: 0 });

  // Commit messages the way an Orbit run writes them, from the same cast the pipeline shows.
  const msg = (n, text) => `[Orbit] Prompt #${n} — ${text}`;

  // ════════════════════════════════════════════════════════════════════════
  // DEPLOY
  // ════════════════════════════════════════════════════════════════════════
  const webHead = () => hex('acme-web-tip', 40);                        // /api/git/head answers this for acme-web (fixtures/workspaces.js)
  if (!D.vercel) {
    D.vercel = {
      projectId: 'prj_acme_web',
      team: 'acme-demo',
      projects: [
        { id: 'prj_acme_web', name: 'acme-web', url: 'acme-web.example.test', framework: 'nextjs', gitRepo: { type: 'github', repo: 'acme-demo/acme-web' } },
        { id: 'prj_acme_marketing', name: 'acme-marketing', url: 'www.acme.example.test', framework: 'astro', gitRepo: { type: 'github', repo: 'acme-demo/marketing-site' } },
        { id: 'prj_acme_docs', name: 'acme-docs', url: 'docs.acme.example.test', framework: 'docusaurus', gitRepo: { type: 'github', repo: 'acme-demo/docs' } },
      ],
      envs: [
        ['NEXT_PUBLIC_SITE_URL', ['production', 'preview', 'development'], 'plain'],
        ['NEXT_PUBLIC_API_BASE_URL', ['production', 'preview'], 'plain'],
        ['NEXT_PUBLIC_ANALYTICS_ID', ['production'], 'plain'],
        ['DATABASE_URL', ['production', 'preview'], 'encrypted'],
        ['SESSION_SECRET', ['production', 'preview', 'development'], 'encrypted'],
        ['STRIPE_WEBHOOK_SECRET', ['production'], 'encrypted'],
        ['FEATURE_FLAGS_URL', ['preview', 'development'], 'plain'],
      ].map(([key, target, type], i) => ({ id: `env_${hex(`web-env-${i}`, 10)}`, key, value: REDACT, target, type })),
      // Newest first. A production deployment, its predecessors and a preview from a branch.
      deployments: [
        { id: `dpl_${hex('web-d0', 9)}`, target: 'production', ref: 'main', sha: webHead(), message: msg(142, 'Add avatar component to user list'), createdAt: ago(38), buildMs: 71000 },
        { id: `dpl_${hex('web-d1', 9)}`, target: 'production', ref: 'main', sha: hex('web-d1-sha', 40), message: msg(141, 'Checkout: show inline address validation errors'), createdAt: ago(60 * 3 + 12), buildMs: 68000 },
        { id: `dpl_${hex('web-d2', 9)}`, target: 'preview', ref: 'fix/cart-badge-count', sha: hex('web-d2-sha', 40), message: msg(139, 'Fix cart badge count after quantity edit'), createdAt: ago(60 * 26), buildMs: 64000 },
        { id: `dpl_${hex('web-d3', 9)}`, target: 'production', ref: 'main', sha: hex('web-d3-sha', 40), message: msg(140, 'Lazy-load product gallery images'), createdAt: ago(60 * 29), buildMs: 66000 },
        { id: `dpl_${hex('web-d4', 9)}`, target: 'production', ref: 'main', sha: hex('web-d4-sha', 40), message: msg(138, 'Replace moment with date-fns in the order view'), createdAt: ago(60 * 52), buildMs: 70000 },
      ],
      // Orbit run #143 is still in flight, so the vault holds one variable the project does not have yet.
      vault: ['NEXT_PUBLIC_SITE_URL', 'NEXT_PUBLIC_API_BASE_URL', 'NEXT_PUBLIC_ANALYTICS_ID', 'DATABASE_URL', 'SESSION_SECRET', 'STRIPE_WEBHOOK_SECRET', 'FEATURE_FLAGS_URL', 'SENTRY_DSN'],
    };
  }
  if (!D.railway) {
    const projectId = uuid('rw-project');
    const prodId = uuid('rw-env-prod');
    const stagingId = uuid('rw-env-staging');
    const serviceId = uuid('rw-service-api');
    D.railway = {
      projectId, prodId, stagingId, serviceId,
      projects: [
        { id: projectId, name: 'acme-api', environments: [{ id: prodId, name: 'production' }, { id: stagingId, name: 'staging' }],
          services: [{ id: serviceId, name: 'acme-api' }, { id: uuid('rw-service-worker'), name: 'webhook-worker' }, { id: uuid('rw-service-pg'), name: 'postgres' }] },
        { id: uuid('rw-project-jobs'), name: 'acme-jobs', environments: [{ id: uuid('rw-jobs-prod'), name: 'production' }],
          services: [{ id: uuid('rw-jobs-svc'), name: 'nightly-reports' }] },
      ],
      envs: {
        production: ['DATABASE_URL', 'REDIS_URL', 'JWT_SIGNING_KEY', 'STRIPE_WEBHOOK_SECRET', 'WEBHOOK_SIGNING_SECRET', 'SENTRY_DSN', 'LOG_LEVEL', 'RATE_LIMIT_PER_MIN', 'PORT'],
        staging: ['DATABASE_URL', 'REDIS_URL', 'JWT_SIGNING_KEY', 'LOG_LEVEL', 'PORT'],
      },
      deployments: [
        { id: uuid('rw-d0'), createdAt: ago(97), commitMessage: msg(88, 'Rate-limit the public search endpoint'), buildMs: 52000 },
        { id: uuid('rw-d1'), createdAt: ago(60 * 5), commitMessage: msg(87, 'Add OpenAPI examples for /v1/customers'), buildMs: 49000 },
        { id: uuid('rw-d2'), createdAt: ago(60 * 27), commitMessage: msg(86, 'Add request-id logging middleware'), buildMs: 51000 },
      ],
      url: 'https://api.acme.example.test',
      vault: ['DATABASE_URL', 'REDIS_URL', 'JWT_SIGNING_KEY', 'STRIPE_WEBHOOK_SECRET', 'WEBHOOK_SIGNING_SECRET', 'SENTRY_DSN', 'LOG_LEVEL', 'RATE_LIMIT_PER_MIN', 'PORT', 'OTEL_EXPORTER_URL'],
    };
  }
  // Provider linkage the dashboard saves (POST /api/config). acme-api is linked; acme-web is found by git remote (auto-discover).
  if (!D.deployConfig) {
    D.deployConfig = {
      [API]: { services: { railway: { project_id: D.railway.projectId } }, railwayEnvironmentId: D.railway.prodId, railwayServiceId: D.railway.serviceId },
    };
  }
  const repoUrl = (slug) => `https://git.example.test/acme-demo/${slug}`;

  // ── deployment state as a function of the clock ──────────────────────────
  const vState = (d) => {
    if (d.fixed) return d.fixed;
    const t = ((now() - d.createdAt) / 1000) * SP;
    return t < 1.5 ? 'QUEUED' : t < 17 ? 'BUILDING' : 'READY';
  };
  const rState = (d) => {
    if (d.fixed) return d.fixed;
    const t = ((now() - d.createdAt) / 1000) * SP;
    return t < 2 ? 'INITIALIZING' : t < 12 ? 'BUILDING' : t < 18 ? 'DEPLOYING' : 'SUCCESS';
  };
  const vLatest = () => D.vercel.deployments.find((d) => d.target === 'production');
  const vercelLatestPayload = (d) => {
    const url = 'acme-web.example.test';
    return {
      id: d.id, url, state: vState(d), created: d.createdAt, createdAt: d.createdAt,
      gitCommitMessage: d.message, gitCommitSha: d.sha, commitMessage: d.message, commitSha: d.sha, commitRef: d.ref, commitRepoUrl: repoUrl(WEB),
      projectName: 'acme-web', teamSlug: D.vercel.team, dashboardUrl: `https://dashboard.example.test/${D.vercel.team}/acme-web`,
    };
  };
  const STATUS_MAP = { READY: 'healthy', BUILDING: 'building', QUEUED: 'building', INITIALIZING: 'building', ERROR: 'failed', CANCELED: 'skipped',
    SUCCESS: 'healthy', DEPLOYING: 'building', FAILED: 'failed' };
  const healthBase = (provider, status, extra = {}) => ({ provider, status, latestDeploymentId: null, latestUrl: null, checkedAt: isoAt(now()), message: null,
    failureReason: null, errorSnippet: null, ...extra });
  const MSG = { healthy: 'Deployment live', building: 'Deployment building', skipped: 'Deployment skipped — no build ran for this commit' };

  // ── a failed build (deploy-failed): the provider log, read the way src/deploy.js reads it ────────────
  // redactDeployLogText, extractDeployErrorSnippet and _failureSummary are the product's own rules (src/deploy.js), applied to a
  // synthetic Vercel build log. The log's one credential-shaped line holds no credential: it is blanked before anything leaves.
  function redactDeployLogText(value) {
    return String(value ?? '')
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
      .replace(/((?:api[_-]?key|token|secret|password|passwd|pwd|private[_-]?key)\s*[:=]\s*)["']?[^"'\s]+["']?/gi, '$1[REDACTED]')
      .replace(/([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|URL|DSN)\s*=\s*)[^\s]+/g, '$1[REDACTED]')
      .replace(/(https?:\/\/)[^\s@/]+:[^\s@/]+@/gi, '$1[REDACTED]@')
      .replace(/\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s]+/gi, '[REDACTED_CONNECTION_STRING]');
  }
  function extractDeployErrorSnippet(rawText, fallbackLines = 8) {
    const lines = redactDeployLogText(rawText).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return '';
    const idx = lines.findIndex((line) => [/Error:/i, /error occurred/i, /Build error/i].some((p) => p.test(line)));
    if (idx < 0) return lines.slice(Math.max(0, lines.length - fallbackLines)).join('\n').slice(0, 2500);
    return lines.slice(Math.max(0, idx - 5), Math.min(lines.length, idx + 6)).join('\n').slice(0, 2500);
  }
  function failureSummary(snippet, providerStatus) {
    const s = snippet || '';
    const env = s.match(/(?:missing|required|not\s+set|undefined)[^\n]*(?:environment variable|env var|env)[^\n]*\b([A-Z][A-Z0-9_]{2,})\b/i)
      || s.match(/\b([A-Z][A-Z0-9_]{2,})\b[^\n]*(?:is not defined|missing|required|not set)/i);
    if (env) return `Build failed: missing environment variable ${env[1]}`;
    const firstError = s.split('\n').map((l) => l.trim()).filter(Boolean).find((l) => /error|failed|exception/i.test(l));
    return firstError ? `Build failed: ${firstError.slice(0, 140)}` : `Deployment failed${providerStatus ? `: ${providerStatus}` : ''}`;
  }
  // The build of a commit that reads SENTRY_DSN at build time; the project has no such variable (the vault does, see D.vercel.vault).
  function failedBuildLog(d) {
    const t0 = d.createdAt;
    const at = (s) => new Date(t0 + s * 1000).toISOString();
    return [
      [0, `Cloning git.acme.example/acme-web (Branch: main, Commit: ${d.sha.slice(0, 7)})`], [1.2, 'Cloning completed: 812.004ms'],
      [2.1, 'Running "vercel build"'], [2.6, 'Vercel CLI 41.2.0'], [3.4, 'Installing dependencies...'], [11.8, 'added 412 packages in 8s'],
      [12.3, 'Detected Next.js version: 15.1.0'], [12.6, 'Running "npm run build"'], [13.1, '> acme-web@2.4.0 build'], [13.2, '> next build'],
      [14.0, 'Loading env from the Vercel project: NEXT_PUBLIC_SITE_URL, NEXT_PUBLIC_API_BASE_URL, NEXT_PUBLIC_ANALYTICS_ID, DATABASE_URL, SESSION_SECRET'],
      [14.1, 'DATABASE_URL=postgres://acme_app@db.acme.example.test:5432/acme'],
      [15.4, 'Creating an optimized production build ...'],
      [21.7, 'Error: Missing required environment variable SENTRY_DSN'],
      [21.7, '    at readEnv (src/lib/env.ts:18:11)'], [21.7, '    at Object.<anonymous> (sentry.client.config.ts:4:19)'],
      [21.9, '> Build error occurred'], [22.0, 'Error: Command "npm run build" exited with 1'],
    ].map(([s, text]) => `[${at(s)}] ${text}`).join('\n');
  }
  function failureFields(d, withLogs) {
    const state = vState(d);
    if (!withLogs) { const reason = failureSummary('', state); return { failureReason: reason, message: reason }; }
    const redacted = redactDeployLogText(failedBuildLog(d));
    const snippet = extractDeployErrorSnippet(redacted);
    const reason = failureSummary(snippet, state);
    // As getDeploymentHealth returns it since PR #62: the redacted text only, as fullLogs (no rawLogs); the failure toast reads fullLogs.
    return { failureReason: reason, message: reason, errorSnippet: snippet, fullLogs: redacted };
  }

  function healthFor(slug, withLogs = false) {
    if (slug === WEB) {
      const d = vLatest(); const status = STATUS_MAP[vState(d)] || 'unknown';
      return healthBase('vercel', status, { latestDeploymentId: d.id, latestUrl: 'https://acme-web.example.test', createdAt: d.createdAt, commitMessage: d.message,
        commitSha: d.sha, commitRef: d.ref, commitRepoUrl: repoUrl(WEB), message: MSG[status] || 'Deployment status unavailable',
        ...(status === 'failed' ? failureFields(d, withLogs) : {}) });
    }
    if (slug === API) {
      const d = D.railway.deployments[0]; const status = STATUS_MAP[rState(d)] || 'unknown';
      return healthBase('railway', status, { latestDeploymentId: d.id, latestUrl: D.railway.url, createdAt: d.createdAt, message: MSG[status] || 'Deployment status unavailable' });
    }
    return healthBase(null, 'not_configured', { message: 'No deployment integration configured.' });
  }
  wrapFixture('GET /config', (base, ctx) => {
    const projects = { ...((base && base.projects) || {}) };
    for (const [slug, cfg] of Object.entries(D.deployConfig)) projects[slug] = { ...(projects[slug] || {}), ...cfg };
    return { ...(base || {}), projects };
  });
  fx['GET /deploy/health'] = () => Object.fromEntries(cast.projects.map((p) => [p.slug, healthFor(p.slug)]));
  const wantsLogs = (ctx) => !!(ctx.url && ctx.url.searchParams.get('logs') === '1');
  routeFirst('GET', /^\/deploy\/health\/([a-z0-9-]+)$/, (ctx) => (slugOf(ctx.match[1]) ? healthFor(ctx.match[1], wantsLogs(ctx)) : PASS));
  routeFirst('GET', /^\/api\/deploy\/health\/([a-z0-9-]+)$/, (ctx) => {
    const slug = ctx.match[1];
    if (!slugOf(slug)) return PASS;
    const h = healthFor(slug, wantsLogs(ctx));
    return slug === WEB ? { ...h, gitCommitMessage: h.commitMessage, gitCommitSha: h.commitSha } : h;
  });
  routeFirst('GET', /^\/api\/deploy\/auto-discover\/([a-z0-9-]+)$/, (ctx) => {
    const slug = ctx.match[1];
    if (slug === WEB) return { vercel: { id: D.vercel.projectId, project_id: D.vercel.projectId, name: 'acme-web', repoUrl: repoUrl(WEB) }, railway: null };
    if (slug === API) return { vercel: null, railway: { id: D.railway.projectId, project_id: D.railway.projectId, name: 'acme-api', repoUrl: repoUrl(API) } };
    return slugOf(slug) ? { vercel: null, railway: null } : PASS;
  });

  // ── the commit the tab compares against (HEAD vs the deployed sha) ───────
  routeFirst('GET', /^\/api\/git\/head\/([a-z0-9-]+)$/, (ctx) => {
    const slug = ctx.match[1];
    if (slug !== WEB && slug !== API) return PASS;
    const head = hex(`${slug}-tip`, 40);
    const base = (ctx.url && ctx.url.searchParams.get('base')) || '';
    const same = base && (head.startsWith(base.toLowerCase()) || base.toLowerCase().startsWith(head));
    return { ok: true, project: slug, head, shortHead: head.slice(0, 12), branch: 'main', detached: false, dirty: false, conflict: false,
      aheadFromBase: base ? (same ? 0 : 1) : null, baseReachable: base ? true : null, comparisonValid: base ? true : null };
  });

  // ── vault: the Deploy tab only needs the provider tokens to exist (their names, never a value) ─────
  wrapFixture('GET /vault', (base) => {
    const list = Array.isArray(base) ? base.slice() : [];
    const entry = (service, label, minsAgo) => ({ service, label, project_id: null, original_project_id: null, orphaned: false, scopeLabel: 'Global',
      createdAt: isoAt(ago(minsAgo)), lastAccessed: isoAt(ago(40)), disabled: false });
    for (const e of [entry('vercel', 'Vercel deploy token', 60 * 24 * 38), entry('railway', 'Railway API token', 60 * 24 * 31)]) {
      if (!list.some((s) => s.service === e.service)) list.push(e);
    }
    return list;
  });
  // With no window.orbit the dashboard flags itself as a web tunnel, which never reads GET /vault, so state.vaultSecrets stays empty and a
  // linked project would read as having no provider token. The names (never a value) are served through the property itself, so a later
  // fetchAll() that resets it cannot take them away.
  const vaultNames = () => (typeof fx['GET /vault'] === 'function' ? fx['GET /vault']() : fx['GET /vault'] || []);
  (function installVaultNames() {
    let tries = 0;
    const iv = setInterval(() => {
      const st = window.state;
      if (st && typeof st === 'object') {
        clearInterval(iv);
        try { Object.defineProperty(st, 'vaultSecrets', { configurable: true, enumerable: true, get: vaultNames, set: () => {} }); } catch { /* frozen */ }
      } else if (++tries > 400) clearInterval(iv);
    }, 25);
  })();
  routeFirst('GET', /^\/vault\/(vercel|railway)$/, (ctx) => ({ service: ctx.match[1], key: '••••••••••••••••' }));
  routeFirst('GET', /^\/deploy\/vault-entries\/([a-z0-9-]+)$/, (ctx) => {
    const slug = ctx.match[1];
    const keys = slug === WEB ? D.vercel.vault : slug === API ? D.railway.vault : null;
    if (!keys) return slugOf(slug) ? { entries: {}, sourceEntries: [], collisions: [], syncCollisions: [] } : PASS;
    // Every demo key is scoped to its project (buildVaultEnvEntries, #8057: only project-scoped keys are in `entries`, the map Sync pushes).
    return { entries: Object.fromEntries(keys.map((k) => [k, REDACT])), sourceEntries: keys.map((k) => ({ source: `${k.toLowerCase()}::project::${slug}`, key: k, value: REDACT, scope: 'project' })), collisions: [], syncCollisions: [] };
  });

  // ── saving a linkage (Vercel project / Railway project, environment, service) ─────
  routeFirst('POST', /^\/api\/config$/, (ctx) => {
    const b = ctx.body;
    if (!b || typeof b !== 'object' || !b.project || !b.services) return PASS;
    const cur = D.deployConfig[b.project] = D.deployConfig[b.project] || {};
    cur.services = { ...(cur.services || {}), ...b.services };
    return { success: true };
  });
  routeFirst('POST', /^\/api\/projects\/([a-z0-9-]+)\/settings$/, (ctx) => {
    const b = ctx.body;
    if (!b || typeof b !== 'object' || !b.settings || !Object.keys(b.settings).some((k) => /^railway/.test(k))) return PASS;
    D.deployConfig[ctx.match[1]] = { ...(D.deployConfig[ctx.match[1]] || {}), ...b.settings };
    return { success: true };
  });

  // ── Vercel ───────────────────────────────────────────────────────────────
  routeFirst('GET', /^\/deploy\/vercel\/projects$/, () => ({ projects: D.vercel.projects, truncated: false }));
  routeFirst('GET', /^\/deploy\/vercel\/projects\/([^/]+)\/envs$/, (ctx) => (ctx.match[1] === D.vercel.projectId ? D.vercel.envs.map((e) => maskEnv(e, e.key)) : []));
  routeFirst('GET', /^\/deploy\/vercel\/projects\/([^/]+)\/latest$/, (ctx) => (ctx.match[1] === D.vercel.projectId ? vercelLatestPayload(vLatest()) : null));
  routeFirst('POST', /^\/deploy\/vercel\/projects\/([^/]+)\/envs$/, async (ctx) => {
    const b = ctx.body || {};
    await sleep(500);
    const existing = D.vercel.envs.find((e) => e.key === b.key);
    if (existing) { existing.target = b.targets || existing.target; return { updated: true, key: b.key, envId: existing.id }; }
    const env = { id: `env_${hex(`web-env-${D.vercel.envs.length}-${b.key}`, 10)}`, key: String(b.key || 'NEW_VARIABLE'), value: REDACT, target: b.targets || ['production', 'preview', 'development'], type: 'encrypted' };
    D.vercel.envs.push(env);
    return { created: true, key: env.key, envId: env.id };
  });
  routeFirst('DELETE', /^\/deploy\/vercel\/projects\/([^/]+)\/envs\/([^/]+)$/, (ctx) => {
    D.vercel.envs = D.vercel.envs.filter((e) => e.id !== ctx.match[2]);
    return { deleted: true, envId: ctx.match[2] };
  });
  routeFirst('POST', /^\/deploy\/vercel\/projects\/([^/]+)\/sync-envs$/, async (ctx) => {
    const map = (ctx.body && ctx.body.envMap) || {};
    await sleep(1800);
    let synced = 0;
    for (const key of Object.keys(map)) {
      if (!D.vercel.envs.some((e) => e.key === key)) {
        D.vercel.envs.push({ id: `env_${hex(`web-env-${key}`, 10)}`, key, value: REDACT, target: ['production', 'preview', 'development'], type: 'encrypted' });
      }
      synced++;
    }
    return { synced, failed: [] };
  });
  routeFirst('POST', /^\/deploy\/vercel\/projects\/([^/]+)\/deploy$/, async (ctx) => {
    await sleep(1100);
    const prev = vLatest();
    const d = { id: `dpl_${hex(`web-redeploy-${++D.seq}`, 9)}`, target: 'production', ref: prev.ref, sha: prev.sha, message: prev.message, createdAt: now(), buildMs: 71000, live: true };
    D.vercel.deployments.unshift(d);
    watchDeploy(WEB);
    return { success: true, deploymentId: d.id, url: 'acme-web.example.test', state: 'BUILDING', redeployedFrom: prev.id, strategy: 'git_source' };
  });
  // A new production deployment of a commit that broke the build (deploy-failed). Built, then ERROR.
  function failDeploy() {
    if (D.vercel.deployments[0] && D.vercel.deployments[0].fixed === 'ERROR') return D.vercel.deployments[0];
    // The failing commit is the checkout's HEAD now (/api/git/head), so the tab does not report it as a commit ahead; the
    // deployment that was live keeps the commit before it.
    const prev = vLatest();
    if (prev && prev.sha === webHead()) prev.sha = hex('web-d0-sha', 40);
    const d = { id: `dpl_${hex(`web-fail-${++D.seq}`, 9)}`, target: 'production', ref: 'main', sha: webHead(),
      message: 'feat: report client errors to Sentry', createdAt: now() - 26000, buildMs: 22000, fixed: 'ERROR' };
    D.vercel.deployments.unshift(d);
    return d;
  }
  // "Ask Apollo To Draft Fix": the real route asks the model for a prompt in a fixed format and then inserts Orbit's own evidence
  // block under "## Context" (src/routes/deploy.js draft-fix, buildDeploymentDraftEvidence, attachDeploymentDraftEvidence).
  routeFirst('POST', /^\/deploy\/health\/([a-z0-9-]+)\/draft-fix$/, async (ctx) => {
    const slug = ctx.match[1];
    if (slug !== WEB) return PASS;
    await sleep(2200);
    const h = healthFor(WEB, true);
    const good = D.vercel.deployments.find((d) => d.target === 'production' && vState(d) === 'READY');
    const bad = vLatest();
    const ref = (d) => `${d.sha} (${vState(d)}) — ${d.message}`;
    const evidence = `## Evidence gathered by Orbit\n\n### Failure output\nThe following is the verbatim redacted failing excerpt (not a diagnosis):\n\n\`\`\`text\n${h.errorSnippet}\n\`\`\`\n\n### Deployment history boundary\n- Last known-good revision: ${good ? ref(good) : 'unavailable in the inspected deployment history'}\n- First broken revision: ${ref(bad)}\n\n### Evidence handling\n- These are observed symptoms, not a confirmed cause. Label any explanation as a hypothesis.\n- Do not exclude a category of fix, including deployment-provider configuration, unless evidence above specifically rules it out.\n- Verify the repair at the failed surface: obtain a successful provider deployment and confirm its production status, not only a local build.`;
    const draft = `[Acme Web] Prompt #NEXT — Fix: deployment failure\ncomplexity: medium\n\n## Context\n${evidence}\n\nThe latest production deployment of Acme Web failed at build time after "feat: report client errors to Sentry". The build log reports a missing SENTRY_DSN; the Vercel project does not define it (hypothesis: the variable exists in the vault but was never synced to the project). The cause is not confirmed.\n\n## Task\nInvestigate and fix the failed deployment. Either supply SENTRY_DSN to the Vercel project's production and preview environments, or make the Sentry client config tolerate its absence at build time. Treat provider configuration and repository code as possible areas; label any cause as a hypothesis.\n\n## Completion Log\nAfter making all changes, append an entry to COMPLETION_LOG.md with prompt number, status, date, commit hash, model used, and concise notes.\n\n## Verification\n- Run npm run build locally with and without SENTRY_DSN\n- Confirm a new Vercel production deployment reaches READY and the site responds\n- Confirm no secret values appear in logs, UI or completion notes\n- Commit all changes with a message referencing #NEXT`;
    return { draftPrompt: draft };
  });
  routeFirst('POST', /^\/deploy\/vercel\/create-project$/, async (ctx) => {
    const name = String((ctx.body && ctx.body.name) || 'new-project');
    await sleep(600);
    const p = { id: `prj_${name.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}`, name, url: `${name}.example.test`, framework: (ctx.body && ctx.body.framework) || null, gitRepo: null };
    D.vercel.projects.push(p);
    return { id: p.id, name: p.name };
  });

  // ── Railway ──────────────────────────────────────────────────────────────
  routeFirst('GET', /^\/deploy\/railway\/projects$/, () => D.railway.projects);
  routeFirst('GET', /^\/deploy\/railway\/envs$/, (ctx) => {
    const q = ctx.url ? ctx.url.searchParams : new URLSearchParams();
    if (q.get('projectId') !== D.railway.projectId) return [];
    const env = q.get('environmentId') === D.railway.stagingId ? 'staging' : 'production';
    return (D.railway.envs[env] || []).map((name) => maskEnv({ name }, name));
  });
  routeFirst('POST', /^\/deploy\/railway\/envs$/, async (ctx) => {
    const b = ctx.body || {};
    await sleep(500);
    const env = b.environmentId === D.railway.stagingId ? 'staging' : 'production';
    if (b.key && !D.railway.envs[env].includes(b.key)) D.railway.envs[env].push(String(b.key));
    return { updated: true, key: b.key };
  });
  routeFirst('DELETE', /^\/deploy\/railway\/envs$/, (ctx) => {
    const b = ctx.body || {};
    const env = b.environmentId === D.railway.stagingId ? 'staging' : 'production';
    D.railway.envs[env] = D.railway.envs[env].filter((k) => k !== b.key);
    return { deleted: true, key: b.key };
  });
  routeFirst('POST', /^\/deploy\/railway\/sync-envs$/, async (ctx) => {
    const b = ctx.body || {};
    const map = b.envMap || {};
    await sleep(1800);
    const env = b.environmentId === D.railway.stagingId ? 'staging' : 'production';
    let synced = 0;
    for (const key of Object.keys(map)) { if (!D.railway.envs[env].includes(key)) D.railway.envs[env].push(key); synced++; }
    return { synced, failed: [] };
  });
  routeFirst('POST', /^\/deploy\/railway\/deploy$/, async () => {
    await sleep(2400);                                   // the real route waits for the new deployment to appear
    const prev = D.railway.deployments[0];
    const d = { id: uuid(`rw-redeploy-${++D.seq}`), createdAt: now(), commitMessage: prev.commitMessage, buildMs: 52000 };
    D.railway.deployments.unshift(d);
    watchDeploy(API);
    return { deployed: true, serviceId: D.railway.serviceId, environmentId: D.railway.prodId,
      latest: { id: d.id, status: 'BUILDING', url: D.railway.url, created: isoAt(d.createdAt) } };
  });

  // GET /deploys: the recent deploy events (the phone project detail reads it).
  const deployEvent = (slug, d, provider) => ({ id: `dep-${d.id}`, slug, project: slug, projectName: slugOf(slug).project, status: 'success', source: provider, color: slugOf(slug).color,
    url: provider === 'vercel' ? 'https://acme-web.example.test' : D.railway.url, commitMessage: d.message || d.commitMessage, ts: d.createdAt + (d.buildMs || 60000) });
  fx['GET /deploys'] = () => ({ deploys: [
    ...D.vercel.deployments.filter((d) => !d.live).map((d) => deployEvent(WEB, d, 'vercel')),
    ...D.railway.deployments.filter((d) => !d.live).map((d) => deployEvent(API, d, 'railway')),
  ].sort((a, b) => b.ts - a.ts) });

  // A redeploy moves through QUEUED -> BUILDING -> READY on its own. The dashboard has no deploy poller (its health timer runs every
  // 30 s), so this plays the part of the operator pressing "Refresh Deploy Health": it re-reads through the tab's own loaders while
  // a deployment is in flight and announces the finish on the event stream.
  function watchDeploy(slug) {
    const t0 = now();
    const tick = async () => {
      const fin = slug === WEB ? vState(vLatest()) === 'READY' : rState(D.railway.deployments[0]) === 'SUCCESS';
      try {
        const ds = window._deployState && window._deployState.get(slug);
        if (ds && !ds.loading) {
          // Re-read like the "Refresh Deploy Health" button does, but repaint once and keep the reader's scroll position
          // (the tab rebuilds its markup on every repaint).
          const tops = [...document.querySelectorAll('.pw-deploy-surface')].map((e) => e.scrollTop);
          if (slug === WEB && ds.vercelProjectId) ds.vercelLatest = await fetch(`/deploy/vercel/projects/${ds.vercelProjectId}/latest`).then((r) => r.json());
          const h = await fetch(`/api/deploy/health/${slug}`).then((r) => r.json());
          ds.deployHealth = h;
          if (typeof window._applyDeployHealth === 'function') window._applyDeployHealth(slug, h);
          if (fin && slug === API) {
            if (ds.railwayLatest) ds.railwayLatest = { ...ds.railwayLatest, status: 'SUCCESS' };
            if (/^Deployed:/.test(ds.railwayDeployMessage || '')) ds.railwayDeployMessage = 'Deployed: SUCCESS';
          }
          if (typeof window._deployRerender === 'function') window._deployRerender(slug);
          [...document.querySelectorAll('.pw-deploy-surface')].forEach((e, i) => { if (tops[i]) e.scrollTop = tops[i]; });
        }
      } catch { /* the panel is closed or mid-render: the next tick or the next open reads the new state */ }
      if (fin) {
        const d = slug === WEB ? vLatest() : D.railway.deployments[0];
        d.live = false;
        try { demo.sse.emit({ type: 'deploy', ...deployEvent(slug, d, slug === WEB ? 'vercel' : 'railway'), ts: now() }); } catch { /* no stream yet */ }
        try { if (typeof window.refreshAllDeploymentHealth === 'function') window.refreshAllDeploymentHealth(); } catch { /* sidebar dots catch up at the next poll */ }
        return;
      }
      if (now() - t0 < 60000) setTimeout(tick, 2200);
    };
    setTimeout(tick, 2200);
  }

  // ════════════════════════════════════════════════════════════════════════
  // DISPATCH
  // ════════════════════════════════════════════════════════════════════════
  const semverNum = (v) => String(v).split('.').reduce((a, n) => a * 1000 + (Number(n) || 0), 0);
  const nextVersion = (v) => { const p = String(v).split('.').map(Number); return `${p[0]}.${p[1]}.${p[2] + 1}`; };
  const KIND_FOR = { 'android-release-aab': 'aab', 'android-qa': 'aab', 'ios-release': 'ipa', 'ios-archive': 'ipa', 'web-bundle': 'zip', storybook: 'zip', 'api-bundle': 'zip' };
  const PLATFORM_FOR = (kind) => (kind === 'aab' || kind === 'apk' ? 'android' : kind === 'ipa' ? 'ios' : localPlatform);

  function configFor(slug) {
    const L = localPlatform;
    if (slug === NOTES) {
      return {
        schemaVersion: 2, displayName: 'Pocket Notes',
        targets: {
          'android-release-aab': { label: 'Android release (Play)', platform: L, buildCommand: 'cd android && ./gradlew bundleRelease', artifacts: ['android/app/build/outputs/bundle/release/app-release.aab'],
            kind: 'aab', verifyCommand: 'bundletool validate --bundle=android/app/build/outputs/bundle/release/app-release.aab', autoUpload: true, storeBound: true, uploadLane: 'internal', uploadBranch: 'main' },
          'android-qa': { label: 'Android QA bundle (no upload)', platform: L, buildCommand: 'cd android && ./gradlew bundleRelease -PqaFlavor', artifacts: ['android/app/build/outputs/bundle/release/app-release.aab'],
            kind: 'aab', verifyCommand: 'bundletool validate --bundle=android/app/build/outputs/bundle/release/app-release.aab', storeBound: false },
          'ios-archive': { label: 'iOS archive (no upload)', platform: L, artifacts: [], kind: 'ipa', verifyCommand: 'xcrun altool --validate-app -f build/ios/PocketNotes.ipa -t ios', storeBound: false },
          'ios-release': { label: 'iOS release (TestFlight)', platform: L, artifacts: [], kind: 'ipa', verifyCommand: 'xcrun altool --validate-app -f build/ios/PocketNotes.ipa -t ios',
            autoUpload: true, storeBound: true, uploadBranch: 'main' },
        },
        iosRelease: { appleAppId: '1000000001', bundleIdentifier: 'test.acme.pocketnotes' },
        publish: { provider: 'github', repo: 'acme-demo/pocket-notes', draft: true },
        // Vault references, never values: build-runner.js resolveSigningEnv reads `{ vault: <service> }` sources.
        signing: { ios: { env: { APP_STORE_CONNECT_KEY: { vault: 'asc-api-key' }, MATCH_PASSWORD: { vault: 'ios-signing-passphrase' } } }, android: { env: { ANDROID_KEYSTORE_PASSWORD: { vault: 'android-upload-keystore' } } } },
      };
    }
    if (slug === WEB) {
      return {
        schemaVersion: 2, displayName: 'Acme Web',
        targets: {
          'web-bundle': { label: 'Web bundle (Next.js)', platform: L, buildCommand: 'npm run build && npm run bundle', artifacts: ['dist/acme-web-bundle.zip'], kind: 'zip', verifyCommand: 'npm test -- --ci' },
          storybook: { label: 'Storybook (static)', platform: L, buildCommand: 'npm run build-storybook', artifacts: ['storybook-static.zip'], kind: 'zip' },
        },
        iosRelease: { appleAppId: '', bundleIdentifier: '' },
        publish: { provider: 'github', repo: 'acme-demo/acme-web', draft: true },
      };
    }
    return null;
  }
  const VAULT_ENTRIES = [
    { service: 'asc-api-key', label: 'App Store Connect API key', project_id: NOTES, disabled: false },
    { service: 'ios-signing-passphrase', label: 'iOS signing passphrase', project_id: NOTES, disabled: false },
    { service: 'android-upload-keystore', label: 'Android upload keystore password', project_id: NOTES, disabled: false },
    { service: 'play-service-account', label: 'Google Play service account', project_id: NOTES, disabled: false },
  ];

  // ── build plans: seconds on the stage clock, one row per target kind ────
  function planFor(kind, upload) {
    const up = upload === 'upload' || upload === 'testflight';
    if (kind === 'ipa') return up ? { prepare: 3, verify: 17, notes: 19, manifest: 21, upload: 22, end: 30 } : { prepare: 3, verify: 17, notes: 19, manifest: 21, end: 23 };
    if (kind === 'aab') return up ? { prepare: 2, verify: 13, notes: 15, manifest: 16, upload: 17, end: 25 } : { prepare: 2, verify: 13, notes: 15, manifest: 16, end: 18 };
    if (kind === 'apk') return { prepare: 2, verify: null, notes: null, manifest: 11, end: 12 };
    return { prepare: 2, verify: 13, notes: 14, manifest: 15, end: 17 };
  }
  const SIGNER = { ipa: 'Apple Distribution: Acme Demo Ltd', aab: 'Acme Demo upload key', apk: null, zip: null };
  const MB = 1024 * 1024;
  function artifactsFor(project, b) {
    const v = b.version;
    const make = (path, mb, signing) => ({ path, relativePath: path, size: Math.round(mb * MB), sha256: hex(`${b.id}-${path}`, 64),
      ...(signing ? { signing: { status: 'signed', signer: { value: signing } } } : {}) });
    if (b.kind === 'ipa') return [make(`build/ios/PocketNotes-${v}.ipa`, 23.8, SIGNER.ipa)];
    if (b.kind === 'aab') return [make('android/app/build/outputs/bundle/release/app-release.aab', 14.6, SIGNER.aab)];
    if (b.kind === 'apk') return [make('android/app/build/outputs/apk/debug/app-debug.apk', 41.2, null)];
    return [make(b.target === 'storybook' ? 'storybook-static.zip' : 'dist/acme-web-bundle.zip', b.target === 'storybook' ? 9.4 : 18.7, null)];
  }

  // ── the build log, line by line (stage seconds). Android, iOS and web each read like their own tool. ───
  function scriptFor(b) {
    const v = b.version, n = b.id, c7 = (b.sourceCommit || '').slice(0, 7), v7 = (b.versionCommit || '').slice(0, 7);
    const head = [
      [0, `[orbit] Dispatch build #${n} · ${b.name} ${v} · ${b.target}`],
      [0.4, `[orbit] Source main @ ${c7}: clean, matches origin/main`],
      [0.8, `[orbit] Version ${v} recorded at ${v7} (tag v${v})`],
      [1.4, '[orbit] Preparing a copy of your current project'],
    ];
    const up = b.uploadIntent === 'upload' || b.uploadIntent === 'testflight';
    const pl = b.plan;
    if (b.kind === 'ipa') {
      return [...head,
        [2.6, '[orbit] npm ci: 1,214 packages from cache'],
        [3.0, '> bundle exec fastlane ios release'],
        [3.4, "[fastlane] Driving the lane 'ios release'"],
        [3.9, '[fastlane] Signing identity and the "Pocket Notes AppStore" profile are in the keychain'],
        [4.6, `[fastlane] Build number ${b.buildNumber - 1} -> ${b.buildNumber}`],
        [5.2, '▸ pod install --deployment (42 pods, cache hit)'],
        [6.5, '▸ xcodebuild archive -workspace ios/PocketNotes.xcworkspace -scheme PocketNotes'],
        [7.4, '▸ Compiling AppDelegate.swift'], [8.6, '▸ Compiling RCTNoteStore.mm'], [10.0, '▸ Compiling SwipeRowManager.swift'],
        [11.3, '▸ Linking PocketNotes'], [12.8, '▸ Signing PocketNotes.app with Apple Distribution'],
        [14.4, '** ARCHIVE SUCCEEDED **'],
        [15.2, '[fastlane] Exporting the app-store IPA'],
        [16.4, `[fastlane] PocketNotes-${v}.ipa (23.8 MB)`],
        [17.0, '[orbit] Verify: xcrun altool --validate-app'],
        [17.8, 'No errors validating archive.'],
        [18.0, '[orbit] Verification passed'],
        [19.0, '[orbit] Release notes: approved revision attached (What to Test)'],
        [21.0, '[orbit] Manifest: 1 artifact, sha256 recorded'],
        ...(up ? [
          [22.0, '[orbit] Upload gate: branch main is approved, automatic uploads are enabled'],
          [22.8, '[orbit] Uploading to App Store Connect (TestFlight)'],
          [24.0, 'Transferring 23.8 MB: 40%'], [26.0, 'Transferring 23.8 MB: 100%'],
          [28.0, `[orbit] Uploaded. Apple is processing build ${v} (${b.buildNumber})`],
        ] : [[22.0, '[orbit] Build only: nothing was uploaded']]),
        [pl.end - 0.4, `[orbit] Build #${n} succeeded`]];
    }
    if (b.kind === 'aab' || b.kind === 'apk') {
      const task = b.kind === 'aab' ? 'bundleRelease' : 'assembleDebug';
      return [...head,
        [2.4, '[orbit] npm ci: 1,214 packages from cache'],
        [2.8, `> cd android && ./gradlew ${task}`],
        [3.4, 'Starting a Gradle Daemon (subsequent builds will be faster)'],
        [4.6, '> Task :app:preBuild UP-TO-DATE'], [5.4, '> Task :app:mergeReleaseResources'],
        [6.4, '> Task :app:compileReleaseKotlin'], [7.8, '> Task :app:minifyReleaseWithR8'],
        [9.2, `> Task :app:${task}`],
        ...(b.kind === 'aab' ? [
          [10.6, '> Task :app:signReleaseBundle (upload key)'],
          [11.8, 'BUILD SUCCESSFUL in 9s'],
          [13.0, '[orbit] Verify: bundletool validate'],
          [13.6, 'The bundle is valid.'],
          [14.0, '[orbit] Verification passed'],
          [15.0, '[orbit] Release notes: approved revision attached (What\'s new)'],
          [16.0, '[orbit] Manifest: 1 artifact, sha256 recorded'],
          ...(up ? [
            [17.2, '[orbit] Upload gate: branch main is approved, automatic uploads are enabled'],
            [18.0, '[orbit] Uploading to Google Play (internal testing track)'],
            [20.0, 'Uploaded app-release.aab (14.6 MB)'],
            [22.4, `[orbit] Committed edit: version code ${b.buildNumber} is on the internal track`],
          ] : [[17.0, '[orbit] Build only: nothing was uploaded']]),
        ] : [
          [10.6, 'BUILD SUCCESSFUL in 8s'],
          [11.2, '[orbit] Manifest: 1 artifact, sha256 recorded'],
        ]),
        [pl.end - 0.4, `[orbit] Build #${n} succeeded`]];
    }
    return [...head,
      [2.4, '[orbit] npm ci: 1,038 packages from cache'],
      [2.8, b.target === 'storybook' ? '> npm run build-storybook' : '> npm run build && npm run bundle'],
      [4.0, b.target === 'storybook' ? 'info => Building manager and preview' : 'Creating an optimized production build'],
      [6.0, b.target === 'storybook' ? 'info => Output directory: storybook-static' : '✓ Compiled successfully'],
      [8.0, b.target === 'storybook' ? 'info => Preview built (4.1 s)' : '✓ Generating static pages (62/62)'],
      [10.0, b.target === 'storybook' ? '[orbit] Zipping storybook-static' : '[orbit] Bundling .next/standalone into acme-web-bundle.zip'],
      ...(pl.verify ? [[13.0, '> npm test -- --ci'], [13.6, 'Tests: 184 passed, 184 total'], [14.0, '[orbit] Verification passed']] : []),
      ...(pl.notes ? [[14.4, '[orbit] Release notes: approved revision attached']] : []),
      [pl.manifest, '[orbit] Manifest: 1 artifact, sha256 recorded'],
      [pl.end - 0.4, `[orbit] Build #${n} succeeded`]];
  }

  // ── a build record and the row the dashboard reads from it ───────────────
  // record: { id, slug, name, target, kind, version, buildNumber, uploadIntent, startedAt, plan, outcome, durMs?, error?, group?, publish?, publishUrl?,
  //           sourceCommit, versionCommit, cancelledAt? }
  const stageT = (b, at = now()) => Math.max(0, ((at - b.startedAt) / 1000) * SP);
  const buildEnded = (b, at = now()) => !!(b.cancelledAt && at >= b.cancelledAt) || (b.durMs != null ? at - b.startedAt >= b.durMs : stageT(b, at) >= b.plan.end);
  const endMs = (b) => (b.cancelledAt ? b.cancelledAt : b.startedAt + (b.durMs != null ? b.durMs : (b.plan.end / SP) * 1000));
  const OUTCOME_STATUS = { succeeded: 'succeeded', failed: 'failed', 'failed-verify': 'failed-verify' };

  // A release group is staged, then accepted (its builds run), then publishes once every member's artifact is verified.
  function groupView(g, at = now()) {
    if (g.fixed) return { state: g.fixed };
    if (g.failed) return { state: g.failed };
    if (!g.acceptedAt) return { state: 'staged' };
    const members = g.memberIds.map((id) => D.builds.get(id)).filter(Boolean);
    const allDone = members.length > 0 && members.every((m) => buildEnded(m, at) && m.outcome === 'succeeded');
    if (!allDone) return { state: 'running' };
    const lastEnd = Math.max(...members.map(endMs));
    return { state: ((at - lastEnd) / 1000) * SP < 4 ? 'publishing' : 'published' };
  }

  function rowOf(b) {
    const at = now();
    const pl = b.plan;
    const ended = buildEnded(b, at);
    const cancelled = !!(b.cancelledAt && at >= b.cancelledAt);
    // The stage clock stops where the build stopped (a cancelled build never reaches a later stage).
    const t = cancelled ? stageT(b, b.cancelledAt) : (ended ? Math.max(pl.end, stageT(b, at)) : stageT(b, at));
    const status = cancelled ? 'cancelled' : (!ended ? (t < pl.prepare ? 'preparing' : 'running') : (OUTCOME_STATUS[b.outcome] || 'failed'));
    const done = ended && !cancelled;
    const verifyPassed = b.outcome !== 'failed-verify' && pl.verify != null && (done ? b.outcome === 'succeeded' : t >= pl.verify);
    const verify = verifyPassed ? 'passed' : (done && b.outcome === 'failed-verify' ? 'failed' : (ended ? 'not-run' : null));
    const upload = b.uploadIntent === 'upload' || b.uploadIntent === 'testflight';
    const kindLabel = b.kind === 'ipa' ? 'TestFlight' : 'Play internal testing';
    let uploadMessage = null, uploadOutcome = null;
    if (upload && (b.kind === 'ipa' || b.kind === 'aab') && b.outcome === 'succeeded' && pl.upload != null && t >= pl.upload) {
      if (done) {
        uploadOutcome = 'upload-completed';
        uploadMessage = b.kind === 'ipa' ? `Uploaded to TestFlight. Apple is processing build ${b.version} (${b.buildNumber}).` : `Uploaded to ${kindLabel} (version code ${b.buildNumber}).`;
      } else uploadMessage = b.kind === 'ipa' ? 'Uploading to TestFlight…' : 'Uploading to the Play internal testing track…';
    }
    if (done && b.outcome === 'failed' && upload && b.error && /upload/i.test(b.error)) { uploadOutcome = 'upload-failed'; uploadMessage = b.error; }
    const gv = b.group ? groupView(D.groups.get(b.group), at) : null;
    let memberState = null;
    if (gv) {
      if (gv.state === 'staged') memberState = 'pending';
      else if (gv.state === 'published') memberState = 'succeeded';
      else if (gv.state.startsWith('failed_')) memberState = 'group_failed';
      else memberState = done && b.outcome === 'succeeded' ? 'artifact_verified' : 'running';
    }
    const g = b.group ? D.groups.get(b.group) : null;
    const publishState = gv && gv.state === 'published' ? 'published' : (b.publish || 'none');
    const publishUrl = publishState !== 'none' ? (b.publishUrl || `https://releases.example.test/${b.slug}/v${b.version}`) : null;
    const durationMs = ended ? Math.round(b.durMs != null ? Math.min(b.durMs, endMs(b) - b.startedAt) : endMs(b) - b.startedAt) : Math.round(at - b.startedAt);
    const notes = D.notes.bodyFor(b);
    const preparingMsg = t < 1.6 ? 'Preparing a copy of your current project.' : 'Capturing a source snapshot and installing dependencies.';
    return {
      id: b.id, project: b.slug, version: b.version, platform: PLATFORM_FOR(b.kind), target: b.target, node: 'This machine',
      started_at: isoAt(b.startedAt), finished_at: ended ? isoAt(endMs(b)) : null, status,
      artifact_manifest: (done || (pl.manifest != null && t >= pl.manifest && !ended)) && status !== 'failed' && status !== 'failed-verify' ? b.artifacts : [],
      verify_result: verify,
      verify_output: verify === 'failed' ? (b.error || 'Verification failed.') : (verify === 'passed' ? (b.kind === 'ipa' ? 'No errors validating archive.' : b.kind === 'aab' ? 'The bundle is valid.' : '184 tests passed.') : ''),
      release_notes_path: pl.notes != null && t >= pl.notes && status !== 'failed' ? `.orbit/release-notes/${b.slug}-${b.version}.md` : null,
      publish_state: publishState, publish_url: publishUrl,
      log_path: `.orbit/builds/${b.slug}/build-${b.id}.log`, kind: b.kind, upload_intent: b.uploadIntent || null,
      upload_outcome: uploadOutcome, upload_message: uploadMessage,
      source_commit: b.sourceCommit, version_commit: b.versionCommit, version_record_state: 'recorded', release_tag: `v${b.version}`,
      build_number: b.buildNumber, source_node_id: null, target_node_id: null,
      signing_outcomes: [], artifacts_pruned: 0, duration_ms: durationMs, error_message: done && b.error ? b.error : null,
      provenance: 'dispatch', legacy_build_id: null, self_build_id: null,
      status_message: status === 'preparing' ? preparingMsg : (status === 'running' && t < pl.prepare + 2 ? 'Building the release artifacts.' : null),
      snapshot_digest: hex(`${b.id}-snap`, 40), release_notes: notes || '',
      ...(g ? { release_group_id: g.id, release_group_state: gv.state, release_group_member_state: memberState } : {}),
      live: { running: status === 'preparing' || status === 'running' },
    };
  }

  // ── per-project store: config, builds, release groups, notes ───────────
  D.builds = D.builds || new Map();           // id -> record (ids are unique across projects)
  D.groups = D.groups || new Map();
  D.disp = D.disp || {};
  function ensureProject(slug) {
    if (D.disp[slug]) return D.disp[slug];
    const config = configFor(slug);
    if (!config) return null;
    return (D.disp[slug] = { config, version: slug === NOTES ? '2.4.0' : (slugOf(slug) && slug === WEB ? '2.4.0' : '1.12.3'), ids: [] });
  }
  const projectBuilds = (slug) => { const P = D.disp[slug]; return P ? P.ids.map((id) => D.builds.get(id)).filter(Boolean) : []; };

  // The notes store. Drafts are written from the shipped prompts, the way the review panel's drafter reads commits.
  D.notes = D.notes || { items: new Map() };
  const NOTE_BODY = {
    [`${NOTES}|2.4.0`]: '• Pin notes to the top of the list\n• Dark theme for the editor toolbar\n• Offline sync shows a conflict banner when two devices edited the same note\n• Fixes a crash when opening a note from a notification',
    [`${NOTES}|2.4.1`]: '• Swipe a note to archive it, with undo\n• Sync retries now back off instead of looping when the server is slow\n• Faster list scrolling on long notebooks',
    [`${WEB}|2.4.0`]: '• Avatar component in the user list\n• Inline address validation errors at checkout\n• Product gallery images load lazily',
  };
  const noteKey = (slug, target, version, ident) => `${slug}|${target}|${version}|${ident}`;
  const adapterFor = (cfg) => {
    const kind = cfg && cfg.kind;
    if (kind === 'ipa') return { id: 'testflight', label: 'TestFlight', field: 'What to Test', supportsNotes: true, localized: false, maxLength: 4000, sentExternally: true, retainedInOrbit: true,
      summary: 'Orbit submits the approved text as TestFlight What to Test for this build.' };
    if (kind === 'aab') return { id: 'google_play', label: 'Google Play', field: "What's new", supportsNotes: true, localized: true, maxLength: 500, sentExternally: true, retainedInOrbit: true,
      summary: 'Orbit uploads the approved text to Google Play for this exact version code.' };
    return { id: 'github_release', label: 'GitHub release', field: 'Release body', supportsNotes: true, localized: false, maxLength: 125000, sentExternally: true, retainedInOrbit: true,
      summary: 'Orbit sets the approved text as the GitHub release body.' };
  };
  const draftBody = (slug, version) => NOTE_BODY[`${slug}|${version}`] || '• Fixes and improvements';
  D.notes.bodyFor = (b) => {
    const it = D.notes.items.get(noteKey(b.slug, b.target, b.version, String(b.buildNumber)));
    return it ? it.body : (b.publish ? draftBody(b.slug, b.version) : '');
  };
  const noteView = (n) => n && ({ id: n.id, revision: n.revision, body: n.body, origin: n.origin, approvalState: n.approvalState, approvedBy: n.approvedBy || null, approvedAt: n.approvedAt || null,
    invalidatedReason: null, draftEvidence: null });
  function reviewFor(slug, q) {
    const P = ensureProject(slug);
    const target = String(q.target || ''), version = String(q.version || ''), ident = String(q.buildIdentifier || q.build_identifier || '');
    const cfg = P.config.targets[target] || {};
    const adapter = adapterFor(cfg);
    const channel = String(q.channel || cfg.uploadLane || (cfg.kind === 'ipa' ? 'testflight' : 'production')).toLowerCase();
    const key = noteKey(slug, target, version, ident);
    let note = D.notes.items.get(key) || null;
    if (!note) {
      note = { id: `note_${hex(key, 10)}`, revision: 1, body: draftBody(slug, version), origin: 'drafted', approvalState: 'draft', approvedBy: null, approvedAt: null, revs: [] };
      note.revs.push({ id: note.id, revision: 1, origin: 'drafted', approvalState: 'draft', updatedAt: isoAt(now()) });
      D.notes.items.set(key, note);
    }
    const length = note.body.length;
    const approved = note.approvalState === 'approved';
    return {
      project: slug, target, channel, locale: String(q.locale || 'en-US'), destination: adapter.id, version, buildIdentifier: ident,
      sourceRange: { fromCommit: hex(`${slug}-prev-${version}`, 40), toCommit: hex(`${slug}-tip`, 40), origin: 'previous_publication', trustworthy: true, reason: null },
      destinationInfo: adapter, actions: ['approve', 'edit', 'regenerate'],
      identityFingerprint: hex(key, 32), ready: approved, requiresManualNotes: false, requiresManualSourceRange: false,
      note: noteView(note), revisions: note.revs.map((r) => ({ ...r })), draft: null, quality: { ok: true, length },
      approval: { state: note.approvalState, allowed: approved, code: approved ? null : 'not_approved', reason: approved ? null : 'These notes are not approved yet.' },
      blockedReason: approved ? null : 'These notes are not approved yet.',
    };
  }

  // ── seeding: a believable history ────────────────────────────────────────
  function addBuild(slug, o) {
    const P = ensureProject(slug);
    const cfg = P.config.targets[o.target] || {};
    const kind = o.kind || cfg.kind || KIND_FOR[o.target] || 'zip';
    const D_ = ++D.seq;
    const id = o.id != null ? o.id : (D.nextId = (D.nextId || 40) + 1);
    const b = {
      id, slug, name: P.config.displayName, target: o.target, kind, version: o.version, buildNumber: o.buildNumber || 0,
      uploadIntent: o.upload === undefined ? (kind === 'aab' && cfg.autoUpload ? 'upload' : kind === 'ipa' && cfg.autoUpload ? 'testflight' : null) : o.upload,
      startedAt: o.startedAt != null ? o.startedAt : ago(o.minsAgo || 0), outcome: o.outcome || 'succeeded', error: o.error || null, group: o.group || null,
      publish: o.publish || null, publishUrl: o.publishUrl || null, sourceCommit: o.sourceCommit || hex(`${slug}-src-${o.version}-${D_}`, 40), versionCommit: o.versionCommit || hex(`${slug}-ver-${o.version}`, 40),
      durMs: o.durMs != null ? o.durMs : null,
    };
    b.plan = o.plan || planFor(kind, b.uploadIntent);
    b.artifacts = artifactsFor(slug, b);
    D.builds.set(id, b);
    P.ids.unshift(id);
    return b;
  }
  const minutes = (m, s = 0) => (m * 60 + s) * 1000;
  if (!D.seeded) {
    D.seeded = true;
    ensureProject(NOTES);
    ensureProject(WEB);
    // Pocket Notes: ids 29-31 are the same builds the phone app lists (demo/runtime/mobile/routes.js).
    const rg = { id: `rg_${hex('notes-rg-232', 8)}`, project: NOTES, version: '2.3.2', tag: 'v2.3.2', fixed: 'published', memberIds: [] };
    D.groups.set(rg.id, rg);
    const seed = [
      [NOTES, { id: 24, target: 'android-qa', version: '2.3.1', buildNumber: 2301, minsAgo: 60 * 24 * 6 + 30, durMs: minutes(2, 38), upload: null }],
      [NOTES, { id: 25, target: 'android-release-aab', version: '2.3.2', buildNumber: 2302, minsAgo: 60 * 24 * 4 + 190, durMs: minutes(4, 6), group: rg.id, publish: 'published' }],
      [NOTES, { id: 26, target: 'ios-release', version: '2.3.2', buildNumber: 114, minsAgo: 60 * 24 * 4 + 180, durMs: minutes(7, 41), group: rg.id, publish: 'published' }],
      [NOTES, { id: 27, target: 'ios-archive', version: '2.4.0', buildNumber: 117, minsAgo: 60 * 70, durMs: minutes(6, 52), upload: null, outcome: 'failed-verify', error: 'altool: the bundle is missing an App Store icon (1024x1024).' }],
      [NOTES, { id: 28, target: 'android-qa', version: '2.4.0', buildNumber: 2400, minsAgo: 60 * 60, durMs: minutes(2, 21), upload: null }],
      [NOTES, { id: 29, target: 'android-release-aab', version: '2.4.0', buildNumber: 2399, minsAgo: 60 * 53, durMs: minutes(1, 12), outcome: 'failed', error: 'Gradle: signing config "release" is missing a keystore password.' }],
      [NOTES, { id: 30, target: 'ios-release', version: '2.4.0', buildNumber: 118, minsAgo: 60 * 29, durMs: minutes(7, 58), publish: 'draft' }],
      [NOTES, { id: 31, target: 'android-release-aab', version: '2.4.0', buildNumber: 2400, minsAgo: 60 * 5, durMs: minutes(4, 12) }],
      [NOTES, { id: 36, target: 'ios-archive', version: '2.4.0', buildNumber: 118, minsAgo: 60 * 31, durMs: minutes(6, 40), upload: null }],
      [WEB, { id: 32, target: 'web-bundle', version: '2.3.9', buildNumber: 0, minsAgo: 60 * 24 * 3, durMs: minutes(1, 44), publish: 'published' }],
      [WEB, { id: 33, target: 'storybook', version: '2.3.9', buildNumber: 0, minsAgo: 60 * 24 * 3 - 5, durMs: minutes(0, 58), upload: null }],
      [WEB, { id: 34, target: 'web-bundle', version: '2.4.0', buildNumber: 0, minsAgo: 60 * 26, durMs: minutes(1, 49), publish: 'published' }],
      [WEB, { id: 35, target: 'web-bundle', version: '2.4.0', buildNumber: 0, minsAgo: 60 * 3, durMs: minutes(0, 41), outcome: 'failed', error: 'npm run build: type error in src/components/AvatarStack.tsx (TS2322).', upload: null }],
    ];
    for (const [slug, o] of seed) addBuild(slug, o);
    rg.memberIds = [25, 26];
    D.nextId = 40;
    // Approved notes for the shipped 2.4.0 builds, so the review panel has something to show.
    const approve = (slug, target, version, ident, by) => {
      const key = noteKey(slug, target, version, ident);
      const n = { id: `note_${hex(key, 10)}`, revision: 2, body: draftBody(slug, version), origin: 'edited', approvalState: 'approved', approvedBy: by, approvedAt: isoAt(ago(60 * 29)), revs: [] };
      n.revs.push({ id: `${n.id}_1`, revision: 1, origin: 'drafted', approvalState: 'superseded', updatedAt: isoAt(ago(60 * 29 + 20)) }, { id: n.id, revision: 2, origin: 'edited', approvalState: 'approved', updatedAt: isoAt(ago(60 * 29)) });
      D.notes.items.set(key, n);
    };
    approve(NOTES, 'ios-release', '2.4.0', '118', 'operator');
    approve(NOTES, 'android-release-aab', '2.4.0', '2400', 'operator');
    approve(WEB, 'web-bundle', '2.4.0', '0', 'operator');
  }
  const maxVersion = (slug) => {
    const P = D.disp[slug];
    const vs = [P.version, ...(P.recorded || [])];
    return vs.sort((a, b) => semverNum(b) - semverNum(a))[0];
  };

  // ── routes: configuration, history, version ────────────────────────────
  // The lanes run where the dashboard says they run: a target's platform must be this browser's own (_pbResolveLanes), so every
  // lane is declared on it and a visitor's builds run "on this machine". The Build settings editor (orbit-release.json) shows
  // what the file of an iOS app says instead: its iOS targets build on a Mac. Saving keeps the lanes on this machine.
  const isIosTarget = (t) => t && t.kind === 'ipa';
  const asFile = (config) => ({ ...config, targets: Object.fromEntries(Object.entries(config.targets || {}).map(([id, t]) => [id, isIosTarget(t) ? { ...t, platform: 'mac' } : t])) });
  routeFirst('GET', /^\/release\/config\/([a-z0-9-]+)$/, (ctx) => {
    const P = D.disp[ctx.match[1]];
    if (!P) return PASS;
    const editor = window._pdBuildsSettingsEditor;
    const forEditor = !!(editor && editor.open && editor.slug === ctx.match[1]);
    return { enabled: true, config: forEditor ? asFile(P.config) : P.config, vaultEntries: ctx.match[1] === NOTES ? VAULT_ENTRIES : [] };
  });
  routeFirst('POST', /^\/release\/config\/([a-z0-9-]+)$/, (ctx) => {
    const P = D.disp[ctx.match[1]];
    if (!P) return PASS;
    const incoming = ctx.body && (ctx.body.config || ctx.body);
    if (incoming && incoming.targets) {
      const targets = Object.fromEntries(Object.entries(incoming.targets).map(([id, t]) => [id, isIosTarget(t) ? { ...t, platform: localPlatform } : t]));
      P.config = { ...P.config, ...incoming, targets };
    }
    return { enabled: true, ok: true, config: P.config };
  });
  routeFirst('GET', /^\/release\/builds\/([a-z0-9-]+)$/, (ctx) => {
    if (!D.disp[ctx.match[1]]) return PASS;
    const limit = Number(ctx.url && ctx.url.searchParams.get('limit')) || 30;
    return { ok: true, builds: projectBuilds(ctx.match[1]).slice(0, limit).map(rowOf) };
  });
  routeFirst('GET', /^\/release\/version\/([a-z0-9-]+)$/, (ctx) => (D.disp[ctx.match[1]] ? { ok: true, version: maxVersion(ctx.match[1]), packageVersion: maxVersion(ctx.match[1]) } : PASS));
  routeFirst('GET', /^\/release\/intents\/([a-z0-9-]+)$/, (ctx) => (D.disp[ctx.match[1]] ? { ok: true, intents: [] } : PASS));
  const SEMVER = /^\d+\.\d+\.\d+$/;
  const recordVersion = (slug, version) => {
    const P = D.disp[slug];
    P.recorded = P.recorded || [];
    if (!P.recorded.includes(version)) P.recorded.push(version);
    return { commit: hex(`${slug}-ver-${version}`, 40), tag: `v${version}` };
  };
  routeFirst('POST', /^\/release\/version\/([a-z0-9-]+)$/, async (ctx) => {
    const slug = ctx.match[1];
    if (!D.disp[slug]) return PASS;
    const version = String((ctx.body && ctx.body.version) || '');
    if (!SEMVER.test(version)) return { __status: 400, __body: { ok: false, error: 'Version must be a valid X.Y.Z semver value.' } };
    await sleep(900);
    const rec = recordVersion(slug, version);
    return { ok: true, version, recorded: true, versionCommit: rec.commit, tag: rec.tag, message: `Version ${version} recorded.` };
  });

  // ── routes: release groups (Build All Release) ─────────────────────────
  const groupRecord = (g) => {
    const v = groupView(g);
    return { id: g.id, project: g.project, version: g.version, tag: g.tag, state: v.state, version_commit: g.versionCommit, source_commit: g.sourceCommit,
      pending_ref: `refs/orbit/release-pending/${g.id}`, remote: 'origin', default_branch: 'main', members: g.participants.map((p) => ({ target: p.target, platform: p.platform, assigned_node_id: p.nodeId || 'local',
        assigned_node_label: p.nodeLabel || 'This machine', state: g.memberIds.length ? (v.state === 'published' ? 'succeeded' : 'running') : 'pending' })), failure_reason: null };
  };
  routeFirst('POST', /^\/release\/release-group\/([a-z0-9-]+)$/, async (ctx) => {
    const slug = ctx.match[1];
    if (!D.disp[slug]) return PASS;
    const b = ctx.body || {};
    const version = String(b.version || '');
    if (!SEMVER.test(version)) return { __status: 409, __body: { ok: false, code: 'release_group_stage_failed', error: 'Version must be a valid X.Y.Z semver value.' } };
    await sleep(1100);
    const rec = recordVersion(slug, version);
    const g = { id: `rg_${hex(`${slug}-${version}-${++D.seq}`, 8)}`, project: slug, version, tag: rec.tag, memberIds: [], participants: Array.isArray(b.participants) ? b.participants : [],
      versionCommit: rec.commit, sourceCommit: hex(`${slug}-src-${version}`, 40) };
    D.groups.set(g.id, g);
    return { ok: true, reused: false, group: groupRecord(g) };
  });
  routeFirst('POST', /^\/release\/release-group-preflight\/([a-z0-9-]+)$/, async (ctx) => {
    if (!D.disp[ctx.match[1]]) return PASS;
    await sleep(700);
    const parts = (ctx.body && ctx.body.participants) || [];
    return { ok: true, checks: parts.map((p) => ({ key: p.target, pass: true, reason: `${p.nodeLabel || 'This machine'} is ready for ${p.target}` })) };
  });
  routeFirst('GET', /^\/release\/release-group\/(rg_[a-z0-9]+)$/, (ctx) => { const g = D.groups.get(ctx.match[1]); return g ? { ok: true, group: groupRecord(g) } : notFound('Release group was not found.'); });
  routeFirst('POST', /^\/release\/release-group\/(rg_[a-z0-9]+)\/accept$/, async (ctx) => {
    const g = D.groups.get(ctx.match[1]);
    if (!g) return notFound('Release group was not found.');
    await sleep(500);
    g.acceptedAt = now();
    return { ok: true, reused: false, group: groupRecord(g) };
  });
  routeFirst('POST', /^\/release\/release-group\/(rg_[a-z0-9]+)\/fail$/, (ctx) => {
    const g = D.groups.get(ctx.match[1]);
    if (!g) return notFound('Release group was not found.');
    g.failed = 'failed_acceptance';
    return { __status: 409, __body: { ok: false, group: groupRecord(g), error: 'Release-group acceptance failed.' } };
  });

  // ── routes: start, poll, log, cancel ───────────────────────────────────
  routeFirst('POST', /^\/release\/build\/([a-z0-9-]+)$/, async (ctx) => {
    const slug = ctx.match[1];
    if (!D.disp[slug] || /^\d+$/.test(slug)) return PASS;
    const b = ctx.body || {};
    const P = D.disp[slug];
    const cfg = P.config.targets[b.target];
    if (!cfg) return { __status: 400, __body: { ok: false, code: 'unknown_target', error: `Target ${b.target} is not configured.` } };
    const version = String(b.version || maxVersion(slug));
    if (!SEMVER.test(version)) return { __status: 400, __body: { ok: false, code: 'release_version_failed', error: 'Version must be a valid X.Y.Z semver value.' } };
    if (projectBuilds(slug).some((x) => x.target === b.target && !buildEnded(x))) return { __status: 409, __body: { ok: false, code: 'build_in_progress', error: 'A build for this target is already running.' } };
    await sleep(b.releaseGroupId ? 300 : 900);                         // recording the version commit
    const rec = recordVersion(slug, version);
    const kind = cfg.kind;
    const lastNumber = projectBuilds(slug).filter((x) => x.target === b.target || (x.kind === kind && kind !== 'zip')).reduce((m, x) => Math.max(m, x.buildNumber || 0), 0);
    const upload = kind === 'ipa' ? (b.uploadIntent === 'testflight' || b.uploadIntent === 'upload' ? 'testflight' : 'build_only')
      : (kind === 'aab' && cfg.autoUpload ? (b.uploadIntent === 'upload' ? 'upload' : 'build_only') : null);
    const rec2 = addBuild(slug, { target: b.target, version, buildNumber: kind === 'zip' || kind === 'apk' ? (kind === 'apk' ? lastNumber + 1 : 0) : lastNumber + 1, startedAt: now(),
      upload, group: b.releaseGroupId || null, versionCommit: rec.commit, sourceCommit: hex(`${slug}-src-${version}`, 40) });
    rec2.durMs = null;
    if (b.releaseGroupId && D.groups.get(b.releaseGroupId)) D.groups.get(b.releaseGroupId).memberIds.push(rec2.id);
    try { demo.sse.emit({ type: 'release-build-started', project: slug, slug, buildId: rec2.id }); } catch { /* stream not open */ }
    scheduleCompletionEvents(rec2);
    return { ok: true, buildId: rec2.id, legacyBuildId: null, logPath: `.orbit/builds/${slug}/build-${rec2.id}.log`, status: 'preparing', intentId: null, tag: rec.tag,
      releaseGroupId: b.releaseGroupId || null, statusMessage: 'Preparing a copy of your current project.', snapshotDigest: hex(`${rec2.id}-snap`, 12), version, versionCommit: rec.commit,
      sourceCommit: rec2.sourceCommit };
  });
  routeFirst('GET', /^\/release\/build\/(\d+)$/, (ctx) => { const b = D.builds.get(Number(ctx.match[1])); return b ? { ok: true, build: rowOf(b) } : notFound('Build not found.'); });
  routeFirst('GET', /^\/release\/build\/(\d+)\/log$/, (ctx) => {
    const b = D.builds.get(Number(ctx.match[1]));
    if (!b) return 'Build not found.';
    const t = stageT(b);
    const lines = scriptFor(b).filter(([at]) => at <= t || buildEnded(b)).map(([, text]) => text);
    if (b.cancelledAt && now() >= b.cancelledAt) lines.push('[orbit] Build cancelled. The process was stopped.');
    const n = Number(ctx.url && ctx.url.searchParams.get('lines')) || 200;
    return lines.slice(-n).join('\n');
  });
  routeFirst('POST', /^\/release\/build\/(\d+)\/cancel$/, (ctx) => {
    const b = D.builds.get(Number(ctx.match[1]));
    if (!b) return notFound('Build not found.');
    if (!buildEnded(b)) b.cancelledAt = now();
    return { ok: true, status: 'cancelled', code: null, message: 'Build cancelled.', alreadyCancelling: false, alreadyCancelled: false };
  });
  // The bell hears about a finished mobile build the way it does for the real runner.
  function scheduleCompletionEvents(b) {
    if (b.kind !== 'ipa' && b.kind !== 'aab') return;
    setTimeout(() => {
      if (b.cancelledAt || b.outcome !== 'succeeded') return;
      try {
        demo.sse.emit({ type: 'build-complete', project: b.slug, slug: b.slug, platform: b.kind === 'ipa' ? 'ios' : 'android', track: b.kind === 'ipa' ? 'testflight' : 'internal',
          version: b.version, buildNumber: b.buildNumber, success: true, sessionId: `dispatch-${b.id}`, ts: now() });
      } catch { /* stream not open */ }
    }, (b.plan.end / SP) * 1000 + 300);
  }

  // ── routes: publish and go live ────────────────────────────────────────
  routeFirst('GET', /^\/release\/publish\/(\d+)\/preflight$/, (ctx) => {
    const b = D.builds.get(Number(ctx.match[1]));
    if (!b) return notFound('Build not found.');
    const row = rowOf(b);
    const ok = row.status === 'succeeded' && row.verify_result === 'passed' && row.publish_state === 'none';
    const store = b.kind === 'ipa' ? 'TestFlight' : b.kind === 'aab' ? 'Play internal testing' : 'the release page';
    const checks = [
      { key: 'verify', pass: row.verify_result === 'passed', reason: row.verify_result === 'passed' ? 'Verification passed on this machine.' : 'Verification has not passed.' },
      { key: 'provenance', pass: true, reason: `Version ${b.version} is recorded at commit ${b.versionCommit.slice(0, 7)} (tag v${b.version}).` },
      { key: 'artifacts', pass: row.artifact_manifest.length > 0, reason: `${row.artifact_manifest.length} artifact${row.artifact_manifest.length === 1 ? '' : 's'} match the recorded manifest.` },
      { key: 'node', pass: true, reason: 'The build files are on this machine.' },
      { key: 'notes', pass: true, reason: `Release notes are approved for ${store}.` },
      { key: 'clobber', pass: row.publish_state === 'none', reason: row.publish_state === 'none' ? `v${b.version} is not published yet.` : `v${b.version} already has a ${row.publish_state} release.` },
    ];
    return { ok: ok && checks.every((c) => c.pass), error: null, checks };
  });
  routeFirst('POST', /^\/release\/publish\/(\d+)$/, async (ctx) => {
    const b = D.builds.get(Number(ctx.match[1]));
    if (!b) return notFound('Build not found.');
    await sleep(2200);                                   // uploading the artifacts to the draft release
    b.publish = 'draft';
    b.publishUrl = `https://releases.example.test/${b.slug}/v${b.version}`;
    return { ok: true, publish_state: 'draft' };         // no publish_url here: the dashboard would open it in a new tab
  });
  routeFirst('POST', /^\/release\/golive\/(\d+)$/, async (ctx) => {
    const b = D.builds.get(Number(ctx.match[1]));
    if (!b) return notFound('Build not found.');
    await sleep(1600);
    b.publish = 'published';
    return { ok: true, publish_state: 'published', publish_url: b.publishUrl || `https://releases.example.test/${b.slug}/v${b.version}` };
  });
  routeFirst('GET', /^\/release\/publish\/(\d+)\/log$/, () => '[orbit] Creating the draft release\n[orbit] Uploading artifacts\n[orbit] Draft release created');

  // ── routes: release notes (the review panel) ───────────────────────────
  routeFirst('GET', /^\/release\/notes\/([a-z0-9-]+)\/review$/, (ctx) => {
    if (!D.disp[ctx.match[1]]) return PASS;
    const q = Object.fromEntries(ctx.url.searchParams.entries());
    if (!q.target || !q.version || !(q.buildIdentifier || q.build_identifier)) return { __status: 400, __body: { ok: false, error: 'Release notes require both a version and a build identifier.' } };
    return { ok: true, review: reviewFor(ctx.match[1], q) };
  });
  routeFirst('POST', /^\/release\/notes\/([a-z0-9-]+)\/regenerate$/, async (ctx) => {
    const slug = ctx.match[1];
    if (!D.disp[slug]) return PASS;
    const b = ctx.body || {};
    await sleep(900);
    const key = noteKey(slug, b.target, b.version, String(b.buildIdentifier || ''));
    const n = D.notes.items.get(key);
    if (n) { n.revision += 1; n.body = draftBody(slug, b.version); n.origin = 'regenerated'; n.approvalState = 'draft'; n.approvedBy = null; n.revs.push({ id: `${n.id}_${n.revision}`, revision: n.revision, origin: 'regenerated', approvalState: 'draft', updatedAt: isoAt(now()) }); }
    return { ok: true, review: reviewFor(slug, { target: b.target, version: b.version, buildIdentifier: b.buildIdentifier, channel: b.channel, locale: b.locale }) };
  });
  routeFirst('POST', /^\/release\/notes\/([a-z0-9-]+)\/revision$/, async (ctx) => {
    const slug = ctx.match[1];
    if (!D.disp[slug]) return PASS;
    const b = ctx.body || {};
    await sleep(400);
    const ident = String(b.buildIdentifier || b.build_identifier || '');
    const key = noteKey(slug, b.target, b.version, ident);
    let n = D.notes.items.get(key);
    if (!n) { n = { id: `note_${hex(key, 10)}`, revision: 0, body: '', origin: 'manual', approvalState: 'draft', approvedBy: null, approvedAt: null, revs: [] }; D.notes.items.set(key, n); }
    n.revision += 1; n.body = String(b.body || ''); n.origin = b.origin || 'manual'; n.approvalState = 'draft'; n.approvedBy = null; n.approvedAt = null;
    n.revs.push({ id: `${n.id}_${n.revision}`, revision: n.revision, origin: n.origin, approvalState: 'draft', updatedAt: isoAt(now()) });
    return { ok: true, note: noteView(n), identityFingerprint: hex(key, 32) };
  });
  routeFirst('POST', /^\/release\/notes\/([a-z0-9-]+)\/approve$/, async (ctx) => {
    if (!D.disp[ctx.match[1]]) return PASS;
    const id = ctx.body && ctx.body.noteId;
    await sleep(400);
    for (const n of D.notes.items.values()) {
      if (n.id === id) { n.approvalState = 'approved'; n.approvedBy = (ctx.body && ctx.body.approvedBy) || 'operator'; n.approvedAt = isoAt(now()); return { ok: true, note: noteView(n) }; }
    }
    return { __status: 409, __body: { ok: false, error: 'The note revision was not found.', code: 'not_found' } };
  });

  // ── routes: "Set up release lanes" for a project with no config (acme-api) ───
  routeFirst('GET', /^\/release\/detect\/([a-z0-9-]+)$/, async (ctx) => {
    const slug = ctx.match[1];
    if (D.disp[slug]) return { proposals: Object.keys(D.disp[slug].config.targets).map((id) => ({ id, status: 'existing', proposal: null, confidence: 'high', actionable: false, detectedFrom: 'orbit-release.json', note: null })), flagged: [] };
    if (slug !== API) return PASS;
    await sleep(900);
    return { proposals: [{ id: 'api-bundle', status: 'new', confidence: 'high', actionable: true, detectedFrom: 'package.json scripts.build',
      note: 'Bundles the compiled service with its production dependencies.',
      proposal: { label: 'API bundle (zip)', platform: localPlatform, buildCommand: 'npm run build && npm run bundle', artifacts: ['dist/acme-api-bundle.zip'], kind: 'zip' } }], flagged: [] };
  });
  routeFirst('POST', /^\/release\/setup\/([a-z0-9-]+)$/, async (ctx) => {
    const slug = ctx.match[1];
    if (slug !== API || D.disp[slug]) return PASS;
    await sleep(1100);
    const targets = {};
    for (const t of (ctx.body && ctx.body.targets) || []) targets[t.id] = { ...t.target, platform: t.target.platform || localPlatform };
    const config = { schemaVersion: 2, displayName: 'Acme API', targets, iosRelease: { appleAppId: '', bundleIdentifier: '' }, publish: { provider: 'github', repo: 'acme-demo/acme-api', draft: true } };
    D.disp[slug] = { config, version: '1.12.3', ids: [] };
    return { enabled: true, config };
  });

  // ════════════════════════════════════════════════════════════════════════
  // scenes
  // ════════════════════════════════════════════════════════════════════════
  const wait = async (fn, ms = 8000, step = 100) => {
    const t0 = now();
    while (now() - t0 < ms) { try { const v = fn(); if (v) return v; } catch { /* not ready */ } await sleep(step); }
    return null;
  };
  const ui = () => demo.ui || {};
  const win = (slug) => (ui().projectWindow ? ui().projectWindow(slug) : null);
  const pdEl = (slug) => { const w = win(slug); return w ? document.getElementById(`pd-content-${w.id}`) : null; };
  const clickBtn = (el) => { if (el) { el.click(); return true; } return false; };
  const byOnclick = (root, name, extra) => [...(root || document).querySelectorAll('button')].find((b) => { const o = b.getAttribute('onclick') || ''; return o.includes(name) && (!extra || o.includes(extra)); });

  // Scroll the project window's content so `sel` (a selector or an element) sits `offset` px below the top.
  function scrollTo(root, sel, offset = 0, smooth = false) {
    const target = typeof sel === 'string' ? root && root.querySelector(sel) : sel;
    if (!target) return;
    let p = target.parentElement;
    while (p && p !== (root && root.parentElement)) {
      if (p.scrollHeight > p.clientHeight + 4 && /(auto|scroll)/.test(getComputedStyle(p).overflowY)) {
        const top = p.scrollTop + target.getBoundingClientRect().top - p.getBoundingClientRect().top - offset;
        if (smooth) p.scrollTo({ top, behavior: 'smooth' }); else p.scrollTop = top;
        return;
      }
      p = p.parentElement;
    }
  }
  async function openDeploy(slug) {
    await ui().reset();
    await ui().openProject(slug, 'Deploy', { maximize: true });
    const el = await wait(() => { const e = pdEl(slug); return e && e.querySelector('.pw-deploy-actions') ? e : null; }, 12000);
    await sleep(500);
    return el;
  }
  async function openDispatch(slug) {
    await ui().reset();
    await ui().openProject(slug, 'Dispatch', { maximize: true });
    const el = await wait(() => { const e = pdEl(slug); return e && e.querySelector('[data-pb-history-row]') ? e : null; }, 12000);
    await sleep(500);
    return el;
  }

  demo.scenes['deploy'] = { title: 'Acme Web - Deploy: Vercel project, production and preview env vars, health green', async run() {
    const el = await openDeploy(WEB);
    if (!el) return;
    clickBtn(byOnclick(el, 'deployToggleVercelEnvs'));
    await sleep(500);
    scrollTo(el, '.pw-deploy-health', 6);
  } };
  // Acme Web's newest production deployment fails (~3 s after the tab shows Live): the dashboard's own health refresh sees
  // healthy -> failed and raises "Deployment failed — Acme Web"; the tab re-reads (Refresh Deploy Health) and goes red (~4 s).
  // View Full Logs (~8 s) shows the reason ("Build failed: missing environment variable SENTRY_DSN") and the redacted failing
  // lines (DATABASE_URL=[REDACTED]). Ask Apollo To Draft Fix (~14 s) opens New Prompt with the drafted fix (~16.5 s) and the toast
  // "Draft prompt ready for review. It has not been queued."
  demo.scenes['deploy-failed'] = { title: 'Acme Web - Deploy: a production deploy fails, the logs, and a drafted fix', async run() {
    const el = await openDeploy(WEB);
    if (!el) return;
    scrollTo(el, '.pw-deploy-health', 6);
    (async () => {
      const t0 = now();
      const at = async (s) => { const ms = s * 1000 - (now() - t0); if (ms > 0) await sleep(ms); };
      try { if (typeof window.refreshAllDeploymentHealth === 'function') await window.refreshAllDeploymentHealth(); } catch { /* the dot catches up at its next poll */ }
      await at(3);
      failDeploy();
      try { if (typeof window.refreshAllDeploymentHealth === 'function') await window.refreshAllDeploymentHealth(); } catch { /* ditto */ }
      await at(4);
      const ds = window._deployState && window._deployState.get(WEB);
      try { if (ds && ds.vercelProjectId) ds.vercelLatest = await fetch(`/deploy/vercel/projects/${ds.vercelProjectId}/latest`).then((r) => r.json()); } catch { /* the card catches up */ }
      if (!clickBtn(byOnclick(pdEl(WEB), 'deployRefreshHealth')) && typeof window.deployRefreshHealth === 'function') window.deployRefreshHealth(WEB);
      await sleep(1200);
      scrollTo(pdEl(WEB), '.pw-deploy-health', 6, true);
      await at(8);
      if (!clickBtn(byOnclick(pdEl(WEB), 'deployViewFullLogs')) && typeof window.deployViewFullLogs === 'function') window.deployViewFullLogs(WEB);
      await sleep(1400);
      scrollTo(pdEl(WEB), '.pw-deploy-health', 6, true);
      await at(14);
      if (!clickBtn(byOnclick(pdEl(WEB), 'deployAskApolloFix')) && typeof window.deployAskApolloFix === 'function') window.deployAskApolloFix(WEB);
      // The draft opens with the caret at its end; read it from the top.
      const box = await wait(() => { const m = document.getElementById('new-prompt-modal'); const c = document.getElementById('np-content'); return m && !m.classList.contains('hidden') && c && c.value ? c : null; }, 8000);
      if (box) { await sleep(300); box.scrollTop = 0; }
    })().catch((e) => console.warn('[demo] deploy-failed', e));
  } };
  // Acme API on Railway: project -> environment -> service, the variables (names only, values masked) and Deploy to Railway.
  demo.scenes['deploy-railway'] = { title: 'Acme API - Deploy: Railway project, environment, service and variables', async run() {
    const el = await openDeploy(API);
    if (!el) return;
    await sleep(600);
    scrollTo(pdEl(API), '.pw-deploy-health', 6);
  } };
  demo.scenes['deploy-redeploy'] = { title: 'Acme Web - Deploy: a redeploy queued, building and live', async run() {
    const el = await openDeploy(WEB);
    if (!el) return;
    clickBtn(byOnclick(el, 'deployVercelDeploy'));
    await sleep(2400);                                    // the click's own repaints are done
    scrollTo(pdEl(WEB), '.pw-deploy-health', 6);
  } };
  demo.scenes['dispatch'] = { title: 'Pocket Notes - Dispatch: four release lanes, TestFlight and Play history, release notes', async run() {
    const el = await openDispatch(NOTES);
    if (!el) return;
    // The release-notes panel shows the approved 2.4.0 notes for the iOS lane.
    try {
      const w = win(NOTES);
      const cKey = el.getAttribute('data-pd-builds-ckey');
      if (cKey && window.rnState) {
        const rn = window.rnState(cKey);
        Object.assign(rn, { target: 'ios-release', version: '2.4.0', buildIdentifier: '118', channel: '', fromCommit: '' });
        await window.rnLoadReleaseNotes(cKey, NOTES);
      }
      void w;
    } catch (e) { console.warn('[demo] release notes', e); }
    // Rest on the top (header, version, the four lanes) ~3 s, then the release notes ~3 s, then the build history.
    (async () => {
      await sleep(3200);
      scrollTo(pdEl(NOTES), '[data-release-notes-panel]', 70, true);
      await sleep(3400);
      scrollTo(pdEl(NOTES), '[data-pb-history-shell]', 70, true);
    })().catch(() => {});
  } };
  // Build settings (orbit-release.json) opened and scrolled to Signing / build secrets: vault references, never values.
  demo.scenes['dispatch-settings'] = { title: 'Pocket Notes - Dispatch: Build settings, signing secrets from the vault', async run() {
    const el = await openDispatch(NOTES);
    if (!el) return;
    if (!clickBtn(byOnclick(el, 'pdBuildsOpenSettings'))) return;
    const row = await wait(() => document.querySelector('#pd-builds-settings-card [data-pb-signing-row]'), 8000);
    await sleep(1600);
    if (row) row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  } };
  demo.scenes['dispatch-release'] = { title: 'Pocket Notes - Dispatch: a live build, uploaded to TestFlight, then a draft release and Go Live', async run() {
    const el = await openDispatch(NOTES);
    if (!el) return;
    const start = byOnclick(el, 'pdBuildsStartBuild', "'testflight'");
    if (!clickBtn(start)) return;
    const confirmBtn = await wait(() => document.querySelector('button[onclick="window._confirmAction()"]'), 4000);
    await sleep(600);
    if (confirmBtn) confirmBtn.click();
    // The panel only repaints a lane when its status changes, but the log fills in place: put the iOS lane and its live log in view.
    await wait(() => pdEl(NOTES) && pdEl(NOTES).querySelector('[data-pb-log-block]'), 6000);
    scrollTo(pdEl(NOTES), '[data-pb-log-block]', 520);
    void autopilot();
  } };

  // After the build lands the scene carries on by itself, pressing the same real controls a person would, until the release is
  // live. The first click, key press or touch of a visitor hands the page back to them.
  async function autopilot() {
    let stopped = false;
    const stop = () => { stopped = true; };
    ['pointerdown', 'keydown'].forEach((t) => window.addEventListener(t, (e) => { if (e.isTrusted) stop(); }, { capture: true, once: true }));
    const step = async (fn, ms = 60000) => { const v = await wait(() => (stopped ? 'stop' : fn()), ms, 250); return stopped || v === 'stop' ? null : v; };
    const panel = () => pdEl(NOTES);
    // The panel repaints every couple of seconds, so a control is looked up again at the moment it is pressed.
    const press = (find) => { const el = find(); if (el && !el.disabled) { el.click(); return true; } return false; };
    const findRow = () => [...(panel() || document).querySelectorAll('[data-pb-history-row]')].find((r) => /succeeded/.test(r.textContent) && /2[.]4[.]1/.test(r.textContent));
    const findCreate = () => byOnclick(panel(), 'pdBuildsPublishSelected');
    const findGoLive = () => byOnclick(panel(), 'pdBuildsShowGoLiveConfirmation');
    const findConfirm = () => byOnclick(panel(), 'pdBuildsGoLiveConfirmed');
    if (!(await step(findRow, 90000))) return;
    await sleep(1800);
    if (stopped) return;
    press(findRow);                                                     // select the finished build: its publish checks load
    if (!(await step(() => { const c = findCreate(); return c && !c.disabled; }, 15000))) return;
    await sleep(2200);
    if (stopped || !press(findCreate)) return;
    if (!(await step(findGoLive, 20000))) return;
    await sleep(2600);
    if (stopped || !press(findGoLive)) return;
    if (!(await step(findConfirm, 8000))) return;
    // The whole confirmation card in view (its header says what Go Live does), held before Publish.
    await sleep(500);
    const card = findConfirm() && findConfirm().closest('aside');
    if (card) scrollTo(panel(), card, 70, true);
    await sleep(2600);
    if (stopped || !press(findConfirm)) return;
    // Once it is live, bring the history row (v2.4.1, published) into view.
    await step(() => { const r = findRow(); return r && /published/.test(r.textContent) && !/Go Live/.test(r.textContent); }, 12000);
    await sleep(800);
    if (!stopped) scrollTo(panel(), '[data-pb-history-shell]', 90);
  }

  // A small handle for the capture scripts and for poking the demo by hand.
  demo.deploy = {
    state: D,
    rowOf, healthFor,
    redeploy: (slug = WEB) => fetch(slug === WEB ? `/deploy/vercel/projects/${D.vercel.projectId}/deploy` : '/deploy/railway/deploy', { method: 'POST', body: '{}' }).then((r) => r.json()),
    startBuild: (slug = NOTES, target = 'ios-release', uploadIntent = 'testflight', version) => fetch(`/release/build/${slug}`, { method: 'POST', body: JSON.stringify({ target, version: version || nextVersion(maxVersion(slug)), uploadIntent }) }).then((r) => r.json()),
    builds: (slug = NOTES) => projectBuilds(slug).map(rowOf),
  };
})();
