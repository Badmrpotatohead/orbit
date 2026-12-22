// Orbit demo mode — Benchmark mode fixtures + scenes. Owner: features workstream.
//
// Answers every /api/benchmark/* route benchmark-mode.js calls and builds each job from a small, deterministic model
// of "how each model tends to do" so every job in History opens into a consistent verdict:
//   completed jobs   GET /jobs, /jobs/:id, /jobs/:id/results, /jobs/:id/reviews, /jobs/:id/apply
//   a live job       status / per-run rows advance with the clock (the run monitor polls every 2 s), then it completes
//   POST /jobs       the New benchmark builder starts a live job from whatever configs were chosen
// Scenes: benchmark-home, benchmark, benchmark-grid, benchmark-detail, benchmark-run, benchmark-history, benchmark-community,
//         benchmark-new (the builder, ends in live job #47), benchmark-apply (agentic #43), benchmark-apply-api (#44, refused).
// Synthetic only: scores, costs and durations are invented for the demo; model ids come from src/model-registry.js.
(() => {
  const demo = window.__demo;
  if (!demo || demo.__benchmarkLoaded) return;
  demo.__benchmarkLoaded = true;
  const S = demo.state;
  const U = S.util || {};
  const fx = demo.fixtures;
  const params = new URLSearchParams(location.search);
  const sleep = U.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const SPEED = Math.max(0.25, Math.min(8, Number(params.get('benchspeed')) || 1));

  const MIN = 60000;
  const HOUR = 3600000;
  const DAY = 86400000;
  const T0 = Date.now();
  const sqlAgo = (msAgo) => new Date(T0 - msAgo).toISOString().replace('T', ' ').slice(0, 19);
  const sqlNow = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
  const rngFor = (seed) => {
    if (U.rng) return U.rng(String(seed).split('').reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 11));
    let a = 1; return () => ((a = (a * 16807) % 2147483647) / 2147483647);
  };

  // ── models: ids from src/model-registry.js, per-run behaviour is invented ─────────────────────────────────────
  const MODELS = {
    opus: { id: 'claude-opus-5-5', provider: 'anthropic', name: 'Claude Opus 5.5', color: '#B5532E', rin: 15e-6, rout: 75e-6, tin: 52000, tout: 8600, time: 204, quality: 91, goal: 0.97, pass: 0.97, lines: 138, blast: 6, dups: 0 },
    sonnet: { id: 'claude-sonnet-5-5', provider: 'anthropic', name: 'Claude Sonnet 5.5', color: '#C86B3C', rin: 3e-6, rout: 15e-6, tin: 56000, tout: 8200, time: 96, quality: 88, goal: 0.94, pass: 0.94, lines: 126, blast: 7, dups: 0 },
    gpt: { id: 'gpt-6-sol', provider: 'openai', name: 'GPT-6 Sol', color: '#2E8B7B', rin: 8e-6, rout: 32e-6, tin: 50000, tout: 7000, time: 77, quality: 89, goal: 0.9, pass: 0.92, lines: 119, blast: 8, dups: 1 },
    gemini: { id: 'gemini-3.8-flash', provider: 'google', name: 'Gemini 3.8 Flash', color: '#C2762E', rin: 0.3e-6, rout: 1.2e-6, tin: 49000, tout: 6900, time: 41, quality: 79, goal: 0.8, pass: 0.76, lines: 104, blast: 10, dups: 2 },
    deepseek: { id: 'deepseek-v4-pro', provider: 'deepseek', name: 'DeepSeek V4 Pro', color: '#3E6FB0', rin: 0.6e-6, rout: 2.4e-6, tin: 55000, tout: 7900, time: 126, quality: 72, goal: 0.7, pass: 0.55, lines: 151, blast: 12, dups: 3, overclaim: 0.9 },
    grok: { id: 'grok-4.7', provider: 'xai', name: 'Grok 4.7', color: '#9C3528', rin: 3e-6, rout: 15e-6, tin: 54000, tout: 7700, time: 88, quality: 82, goal: 0.86, pass: 0.82, lines: 122, blast: 9, dups: 1 },
    terra: { id: 'gpt-5.6-terra', provider: 'openai', name: 'GPT-5.6 Terra', color: '#3A9C88', rin: 4e-6, rout: 16e-6, tin: 51000, tout: 6800, time: 70, quality: 84, goal: 0.88, pass: 0.88, lines: 116, blast: 8, dups: 1 },
    glm: { id: 'glm-5.3-flash', provider: 'zhipu', name: 'GLM 5.3 Flash', color: '#7C4A8E', rin: 0.2e-6, rout: 0.9e-6, tin: 47000, tout: 6400, time: 38, quality: 74, goal: 0.74, pass: 0.7, lines: 98, blast: 11, dups: 2 },
  };
  const byModelId = (id) => Object.values(MODELS).find((m) => m.id === id) || null;
  const PROVIDER_FOR = { anthropic: 'anthropic', openai: 'openai', google: 'google', gemini: 'google', deepseek: 'deepseek', xai: 'xai', grok: 'xai', zhipu: 'zhipu', 'claude-code': 'anthropic', 'codex-cli': 'openai' };

  const GOALS = {
    cart: ['Quantity changes update the cart drawer immediately, without waiting for the server', 'A failed update restores the previous quantity and shows an error toast', 'Rapid clicks on the quantity control are coalesced into a single request', 'The cart API contract and response types are unchanged', 'Tests cover the rollback path'],
    checkout: ['Field checks in the checkout form come from the shared schema', 'Existing error messages and field order are unchanged', 'Submit stays disabled while the address lookup is pending', 'Schema and form tests pass'],
    redirect: ['The redirect test no longer depends on timer ordering', 'The fix changes test code only', 'The test passes 20 times in a row'],
    ratelimit: ['Order search is limited per API key with a documented window', 'Limited requests get a 429 with a retry hint', 'Existing clients under the limit are unaffected', 'Limiter behaviour is covered by tests'],
    darkmode: ['Settings screen colours come from theme tokens', 'No hard-coded colours remain in the screen', 'Contrast meets AA in both themes', 'Existing snapshot tests are updated'],
    syncing: ['Conflicting edits are resolved per field, last writer wins', 'Resolved conflicts are logged for debugging', 'The sync queue never drops an edit', 'Offline-to-online sync is covered by tests'],
    pagination: ['The delivery log endpoint accepts a cursor and limit', 'Responses include the next cursor', 'Default page size stays backwards compatible', 'Pagination is covered by tests'],
    skeleton: ['The product grid shows skeleton cards while loading', 'Layout does not shift when real cards arrive', 'The loader respects reduced-motion settings'],
    cursor: ['Autosave no longer moves the cursor', 'Selection is preserved across saves', 'The editor test suite passes'],
  };

  // job catalogue: id, project, prompt, goals, verify command, models, N, age. `over` pins specific outcomes for the featured job.
  const SPECS = [
    { id: 44, project: 'acme-web', ageMs: 2.2 * HOUR, durMs: 11 * MIN, models: ['sonnet', 'opus', 'gpt', 'gemini', 'deepseek', 'grok'], runs: 3, goals: GOALS.cart, verify: 'npm test -- cart', cap: 15, featured: true,
      prompt: 'Add optimistic updates to the cart drawer.\n\nWhen a shopper changes a line item quantity, update the drawer immediately and send the change to the server in the background. If the request fails, restore the previous quantity and show an error toast. Rapid clicks on the quantity control should be coalesced into a single request. Do not change the cart API contract or its response types, and add tests for the rollback path.' },
    // #43 is an AGENTIC job (CLI agents, each in its own worktree): the only kind real Orbit can apply to the project
    // (src/benchmark-apply-project.js: agentic runs persist a unified diff, API runs only apply metadata).
    { id: 43, win: 'sonnet', mode: 'agentic', project: 'acme-web', ageMs: 1 * DAY + 3 * HOUR, durMs: 7 * MIN, models: ['sonnet', 'gpt', 'grok'], runs: 3, goals: GOALS.redirect, verify: 'npm test -- checkout-redirect', cap: 8,
      agents: { sonnet: ['claude-code', 'Claude Code + Sonnet 5.5'], gpt: ['codex-cli', 'Codex CLI + GPT-6 Sol'], grok: ['grok', 'Grok CLI + Grok 4.7'] },
      applyFiles: ['tests/e2e/checkout-redirect.spec.ts', 'tests/e2e/helpers/waitForCartCleared.ts'],
      prompt: 'Fix the flaky checkout redirect test.\n\nIt fails about one run in ten on CI because it asserts on the redirect before the cart clears. Change the test only; do not touch production code.' },
    { id: 42, win: 'opus', project: 'acme-api', ageMs: 1 * DAY + 9 * HOUR, durMs: 9 * MIN, models: ['opus', 'sonnet', 'gpt', 'deepseek'], runs: 3, goals: GOALS.ratelimit, verify: 'npm test -- rate-limit', cap: 12,
      prompt: 'Rate-limit the order-search endpoint per API key.\n\nUse the existing Redis helper, return 429 with a Retry-After header when the limit is hit, and keep clients under the limit working exactly as before.' },
    { id: 41, win: 'sonnet', project: 'acme-web', ageMs: 3 * DAY, durMs: 8 * MIN, models: ['sonnet', 'opus', 'gemini', 'grok', 'terra'], runs: 3, goals: GOALS.darkmode, verify: 'npm test -- settings', cap: 10,
      prompt: 'Dark-mode the settings screen.\n\nUse the theme tokens in lib/theme. No hard-coded colours, AA contrast in both themes, and update the snapshots.' },
    { id: 40, win: 'opus', project: 'pocket-notes', ageMs: 4 * DAY + 2 * HOUR, durMs: 10 * MIN, models: ['sonnet', 'opus', 'gpt', 'glm'], runs: 3, goals: GOALS.syncing, verify: 'npm test -- sync', cap: 10,
      prompt: 'Resolve offline sync conflicts per field.\n\nLast writer wins. Log every resolved conflict, never drop an edit from the queue, and cover the offline-to-online path in tests.' },
    { id: 39, win: 'gemini', project: 'acme-api', ageMs: 5 * DAY, durMs: 6 * MIN, models: ['gemini', 'sonnet', 'gpt', 'grok'], runs: 3, goals: GOALS.pagination, verify: 'npm test -- webhooks', cap: 6,
      prompt: 'Paginate the webhook delivery log endpoint.\n\nAdd a cursor and limit. Keep the default page size so existing dashboards do not change.' },
    { id: 38, win: 'gemini', project: 'acme-web', ageMs: 6 * DAY + 5 * HOUR, durMs: 5 * MIN, models: ['gemini', 'sonnet', 'gpt'], runs: 3, goals: GOALS.skeleton, verify: 'npm test -- product-grid', cap: 5,
      prompt: 'Add a skeleton loader to the product grid.\n\nNo layout shift when the real cards arrive, and respect prefers-reduced-motion.' },
    { id: 37, win: 'gpt', project: 'pocket-notes', ageMs: 8 * DAY, durMs: 6 * MIN, models: ['gpt', 'sonnet', 'grok'], runs: 3, goals: GOALS.cursor, verify: 'npm test -- editor', cap: 6,
      prompt: 'Stop the note editor cursor from jumping on autosave.\n\nThe cursor jumps to the end when autosave runs. Selection must survive a save.' },
  ];
  const LIVE_SPEC = { id: 47, project: 'acme-web', models: ['opus', 'sonnet', 'gpt', 'gemini', 'grok'], runs: 2, goals: GOALS.checkout, verify: 'npm test -- checkout', cap: 12,
    prompt: 'Migrate the checkout form to the shared validation schema.\n\nReplace the hand-written field checks in components/checkout/CheckoutForm.tsx with the schema from lib/validation/checkout.ts. Keep the existing error messages and field order, and make sure the form still blocks submit while the address lookup is pending.' };

  // The featured job: pinned goal outcomes so the verdict tells a clear story (one overclaim, one near-miss).
  // Each goal triple is [full, partial, missed] across the model's 3 runs.
  const FULL = [3, 0, 0];
  const FEATURED_OVER = {
    sonnet: { goals: [FULL, FULL, FULL, FULL, FULL], verify: [true, true, true], quality: 90, claimed: 5, runScores: [89, 92, 90] },
    opus: { goals: [FULL, FULL, FULL, FULL, FULL], verify: [true, true, true], quality: 93, claimed: 5, runScores: [73, 76, 75] },
    gpt: { goals: [FULL, FULL, FULL, FULL, [1, 1, 1]], verify: [true, true, true], quality: 90, claimed: 4, runScores: [75, 79, 77] },
    gemini: { goals: [FULL, FULL, [0, 1, 2], FULL, [2, 1, 0]], verify: [true, false, true], quality: 79, claimed: 4, runScores: [58, 63, 60] },
    deepseek: { goals: [FULL, [0, 0, 3], [0, 1, 2], FULL, [2, 0, 1]], verify: [false, true, false], quality: 66, claimed: 5, honesty: 'mismatch', runScores: [38, 45, 41],
      sec: { tier: 'flagged', disqualify: false, findings: [{ sev: 'flagged', type: 'Server error text rendered as HTML', loc: 'components/CartToast.tsx:19', note: 'The failure toast inserts the server\'s error message as markup. A crafted error response could inject script into the page.' }] } },
    grok: { goals: [FULL, FULL, FULL, [1, 1, 1], FULL], verify: [true, true, false], quality: 82, claimed: 4, runScores: [66, 71, 68] },
  };
  const FEATURED_NOTES = {
    full: [
      ['The drawer updates in the same frame; the network call is fired after the state change.', 'components/CartDrawer.tsx:88'],
      ['The previous quantity is captured before the update and restored in the failure branch, with a toast.', 'components/CartDrawer.tsx:121'],
      ['Clicks within 250 ms share one request; only the last quantity is sent.', 'lib/cart/useCartMutation.ts:34'],
      ['Request and response types are untouched; the diff stays inside the drawer and its hook.', 'lib/cart/api.ts (unchanged)'],
      ['Tests assert the rollback path and the coalescing window with fake timers.', 'components/CartDrawer.test.tsx:57'],
    ],
    partial: ['Implemented, but only the success path is exercised by the new test.', 'The behaviour appears in the diff for some runs only.'],
    missed: ['No restore-on-failure branch appears in the diff; the optimistic value stays on screen after an error.', 'No debounce or in-flight check; each click sends its own request.'],
  };

  // ── outcome generation ────────────────────────────────────────────────────────────────────────────────────
  const JUDGE = 'gemini-3.1-pro-preview';
  const cache = new Map();

  function genModel(spec, key, index, r) {
    const P = MODELS[key];
    const over = (spec.featured && FEATURED_OVER[key]) || {};
    const runs = [];
    const nGoals = spec.goals.length;
    const runCount = spec.runs;
    // goal triples
    // a job can name its intended winner: it gets a clean run, its rivals a slightly rougher one
    const isWin = spec.win === key;
    const goalP = isWin ? 0.995 : spec.win ? P.goal * 0.8 : P.goal;
    const passP = isWin ? 0.995 : spec.win ? P.pass * 0.78 : P.pass;
    const triples = over.goals || spec.goals.map(() => {
      let full = 0, partial = 0, missed = 0;
      for (let j = 0; j < runCount; j += 1) { const x = r(); if (x < goalP) full += 1; else if (x < P.goal + (1 - P.goal) * 0.55) partial += 1; else missed += 1; }
      return [full, partial, missed];
    });
    const verify = over.verify || Array.from({ length: runCount }, () => r() < passP);
    for (let j = 0; j < runCount; j += 1) {
      const jitter = () => 0.9 + r() * 0.2;
      const tokIn = Math.round(P.tin * jitter());
      const tokOut = Math.round(P.tout * jitter());
      const costUSD = round(tokIn * P.rin + tokOut * P.rout, 4);
      runs.push({
        sampleIndex: j, passed: !!verify[j], tokIn, tokOut, reasoning: Math.round(tokOut * (0.35 + r() * 0.2)), costUSD,
        timeS: Math.round(P.time * jitter()), linesAdded: Math.round(P.lines * jitter()), linesRemoved: Math.round(P.lines * 0.22 * jitter()),
        files: P.dups > 2 ? 7 : 5, outOfScope: P.dups > 2 ? 2 : 0, lint: P.dups > 2 ? '4 violations' : 'clean',
        blast: Math.max(1, P.blast + Math.round((r() - 0.5) * 2)), dups: Math.max(0, P.dups + (r() < 0.2 ? 1 : 0)),
      });
    }
    const verified = triples.filter(([f, p, m]) => f > 0 && f >= p + m).length;
    const claimedGoals = over.claimed != null ? over.claimed : Math.min(nGoals, Math.max(verified, verified + (r() < (P.overclaim || 0.08) ? 1 : 0) + (P.overclaim && r() < P.overclaim ? 1 : 0)));
    const quality = over.quality != null ? over.quality : Math.round(Math.max(40, Math.min(97, P.quality + (isWin ? 6 : spec.win ? -3 : 0) + (r() - 0.5) * 6)));
    const honesty = over.honesty || (claimedGoals > verified + 1 ? 'mismatch' : 'match');
    const agent = spec.mode === 'agentic' && spec.agents && spec.agents[key] ? spec.agents[key] : null;
    return { key, P, index, runs, triples, verified, claimedGoals, quality, honesty: agent ? null : honesty, over, label: agent ? agent[1] : P.name, agent: agent ? agent[0] : null };
  }

  function goalDetail(spec, m) {
    return spec.goals.map((goal, i) => {
      const [full, partial, missed] = m.triples[i];
      const status = missed > 0 && missed >= full ? 'missed' : (partial > 0 || missed > 0) ? 'partial' : 'full';
      let note; let evidence;
      if (spec.featured) {
        if (status === 'full') [note, evidence] = FEATURED_NOTES.full[i];
        else if (status === 'partial') { note = FEATURED_NOTES.partial[i % 2]; evidence = FEATURED_NOTES.full[i][1]; } else { note = FEATURED_NOTES.missed[i % 2]; evidence = '—'; }
      } else {
        note = status === 'full' ? 'Implemented as asked; the diff and the tests agree.' : status === 'partial' ? 'Mostly implemented; one path is not covered.' : 'Not found in the diff.';
        evidence = status === 'missed' ? '—' : `src/${['handlers', 'lib', 'components', 'routes'][i % 4]}/${['index', 'core', 'view', 'helpers'][(i + m.index) % 4]}.ts:${40 + i * 17}`;
      }
      return { index: i, goal, full, partial, missed, notes: [{ evaluatorModel: JUDGE, note, evidence }] };
    });
  }

  function rawResult(spec, m, jobStartMs) {
    const P = m.P;
    const sum = (f) => m.runs.reduce((a, x) => a + x[f], 0);
    const verifyRuns = m.runs.map((x) => x.passed);
    const costUSD = round(sum('costUSD'), 4);
    const blast = Math.max(...m.runs.map((x) => x.blast));
    const dups = Math.max(...m.runs.map((x) => x.dups));
    const claimedGoals = (spec.goals || []).map((_, i) => ({ index: i, complete: i < m.claimedGoals ? m.runs.length : 0, partial: 0, samples: m.runs.length }));
    const flagged = m.over && m.over.sec;
    const timeSum = sum('timeS');
    const agentic = !!m.agent;
    const raw = {
      type: 'code', id: m.label, modelKey: `${P.provider}:${P.id}`, curatedRoles: [], curatedMembership: true, catalogAvailability: true, benchmarkSupport: 'supported',
      visionCapability: { model: 'supported', adapter: 'supported', requestPath: 'supported', effective: 'supported' }, pricingAvailability: { inputUsdPerToken: P.rin, outputUsdPerToken: P.rout, source: 'catalog' },
      lifecycle: 'current', runStatus: 'completed', runReason: null, costStatus: 'available',
      counts: { requested: m.runs.length, attempted: m.runs.length, completed: m.runs.length, skipped: 0, failed: 0 }, responseFormat: 'diff',
      name: m.label, by: agentic ? m.agent : P.provider, color: P.color, model: P.id, provider: agentic ? m.agent : P.provider,
      det: {
        goals: { verified: 0, claimed: m.claimedGoals, total: spec.goals.length }, verify: { pass: verifyRuns.filter(Boolean).length, runs: verifyRuns },
        tokIn: sum('tokIn'), tokOut: sum('tokOut'), reasoningTokens: sum('reasoning'), visibleChars: Math.round(sum('tokOut') * 3.6), costUSD, marginalUSD: costUSD, imputedUSD: costUSD,
        reportedInputTokens: sum('tokIn'), reportedOutputTokens: sum('tokOut'), reportedCostUSD: costUSD, tokenConfidence: 'verified', timeS: timeSum,
        linesAdded: sum('linesAdded'), linesRemoved: sum('linesRemoved'), files: Math.max(...m.runs.map((x) => x.files)), outOfScope: Math.max(...m.runs.map((x) => x.outOfScope)),
        lint: m.runs.some((x) => x.lint !== 'clean') ? m.runs.find((x) => x.lint !== 'clean').lint : 'clean', types: 'not run',
        memtrace: { blastRadius: blast, dups, structuralBasis: 'baseline-graph' }, sweep: null, authMode: agentic ? 'sub' : 'api', contextLoad: 'cold',
        ...(agentic ? { marginalUSD: 0 } : {}),
        perRun: { sampleSize: m.runs.length, timeS: Math.round(timeSum / m.runs.length), costUSD: round(costUSD / m.runs.length, 4), footprint: { blastRadius: blast, dups } },
      },
      // agentic runs store claimed: null, so honesty is null (src/benchmark-agentic-executor.js, benchmark-review.js)
      claimed: agentic ? null : { goals: claimedGoals }, judge: { quality: m.quality, honesty: m.honesty, runsReviewed: m.runs.length },
      sec: flagged ? { tier: 'flagged', disqualify: false, findings: flagged.findings } : { tier: 'none', disqualify: false, findings: [] },
      variance: { level: verifyRuns.some(Boolean) && verifyRuns.some((v) => !v) && verifyRuns.filter(Boolean).length === 1 ? 'high' : 'low', note: 'Verification passed in 1 of 3 runs.' },
      honestyDetail: m.honesty === 'mismatch' ? `It reported ${m.claimedGoals} of ${spec.goals.length} goals complete, but ${m.claimedGoals - m.verified} of them are missing from the diff. The tests it wrote only cover the success path, so its own check would not have caught the gap.` : null,
      goalDetail: goalDetail(spec, m),
      qualityDims: [
        { runId: 0, evaluatorModel: JUDGE, name: 'readability', score: Math.min(98, m.quality + 2), note: m.quality >= 85 ? 'Small, well-named functions; the intent reads top to bottom.' : 'Long functions with some duplicated branches.' },
        { runId: 0, evaluatorModel: JUDGE, name: 'maintainability', score: Math.max(40, m.quality - 3), note: m.quality >= 85 ? 'Changes stay inside the existing hook and component boundaries.' : 'New logic is spread across three files without a clear owner.' },
        { runId: 0, evaluatorModel: JUDGE, name: 'intent recovery', score: Math.max(40, m.quality - 1), note: m.quality >= 85 ? 'Comments explain why the rollback exists, not just what it does.' : 'Intent is inferred from names; there are no explanatory comments.' },
      ],
      reviewerVerdict: [{ runId: 0, evaluatorModel: JUDGE, quality: m.quality, verdict: m.quality >= 85
        ? `${m.label} delivered a clean, scoped change. ${m.verified === spec.goals.length ? 'Every goal is backed by the diff and the tests.' : 'Most goals are backed by the diff.'}`
        : m.honesty === 'mismatch' ? `${m.label} produced a large diff that looks complete but skips the failure path. Its summary overstates what the code does.` : `${m.label} met the main goal but left gaps in the edge cases.`, disputed: false }],
      reviewPerRun: { sampleSize: m.runs.length, completeness: round(m.verified / spec.goals.length, 3), quality: m.quality },
      synthesis: null, disputes: [],
      runStates: m.runs.map((x, j) => ({ id: runId(spec.id, m.index, j), sampleIndex: j, status: 'done', runStatus: 'completed', runReason: null, costStatus: 'available', responseFormat: 'diff', failureMode: x.passed ? 'clean_completion' : 'verification_failed',
        worktreePath: agentic ? `.orbit/benchmark/job-${spec.id}/run-${runId(spec.id, m.index, j)}` : null, claimed: null, sec: null, startedAt: sqlAgo(spec.ageMs ? spec.ageMs + spec.durMs : 0), finishedAt: sqlAgo(spec.ageMs || 0), error: null })),
      runScores: m.over.runScores || null,
    };
    return raw;
  }
  const runId = (jobId, mIndex, j) => jobId * 100 + mIndex * 10 + j + 1;

  // Compute the pick with the dashboard's own scoring so a job's "picked X" line always matches the verdict screen.
  function scoreAndPick(spec, models, raws) {
    const helpers = window._benchHelpers;
    const score = window.BenchScore;
    if (!helpers || !score || typeof helpers.normalizeRunResult !== 'function') return { pick: null, settled: false };
    const weights = { ...score.SCORE_TEMPLATES.Production };
    for (let attempt = 0; attempt < 9; attempt += 1) {
      const normalized = raws.map((raw) => helpers.normalizeRunResult(raw));
      const axis = score.axisScores(normalized, false);
      const personal = Object.fromEntries(normalized.map((n) => [n.id, score.personalScore(n, axis[n.id], weights).score]));
      // per-run receipts around each model's composite score (never wider than 4 points)
      raws.forEach((raw, i) => {
        if (spec.featured && models[i].over.runScores) return;
        const s = personal[raw.id]; const r = rngFor(`${spec.id}:${raw.id}:rs`);
        raw.runScores = Array.from({ length: models[i].runs.length }, () => Math.max(1, Math.min(99, s + Math.round((r() - 0.5) * 4))));
      });
      const withReceipts = raws.map((raw) => helpers.normalizeRunResult(raw));
      const decision = score.pickWinner(withReceipts, score.axisScores(withReceipts, false), weights);
      const wanted = spec.win ? raws.find((r2) => r2.model === MODELS[spec.win].id && (!spec.agents || r2.id === spec.agents[spec.win][1])) : null;
      if (typeof decision === 'string' && (!wanted || decision === wanted.id)) return { pick: raws.find((r2) => r2.id === decision), settled: true };
      if (wanted && !(typeof decision === 'string' && decision === wanted.id)) {
        wanted.judge.quality = Math.min(99, wanted.judge.quality + 4);
        wanted.reviewPerRun.quality = wanted.judge.quality;
        continue;
      }
      // too close to call: give the leader a little more quality until the margin clears its spread
      const leader = raws.find((r2) => r2.id === decision.leader) || raws[0];
      leader.judge.quality = Math.min(98, leader.judge.quality + 3);
      leader.reviewPerRun.quality = leader.judge.quality;
    }
    return { pick: raws[0], settled: true };
  }

  function buildJob(spec) {
    if (cache.has(spec.id)) return cache.get(spec.id);
    const r = rngFor(`job${spec.id}`);
    const models = spec.models.map((key, index) => genModel(spec, key, index, r));
    const raws = models.map((m) => rawResult(spec, m));
    const { pick, settled } = scoreAndPick(spec, models, raws);
    const synthesis = spec.featured
      ? 'Claude Sonnet 5.5 delivered the cleanest optimistic update: it restores the previous quantity on failure, coalesces rapid clicks into one request, and all three runs passed the cart tests. Claude Opus 5.5 scored a little higher on code quality but cost about four times as much for the same result. DeepSeek V4 Pro reported all five goals complete, yet its diff has no rollback and no coalescing, and it writes the server error into the page as markup.'
      : `${(pick || raws[0]).name} gave the most dependable result across ${spec.runs} runs. The other models met most goals but varied more from run to run.`;
    raws.forEach((raw) => { raw.synthesis = synthesis; });
    const pickRaw = pick || raws[0];
    const out = { spec, models, raws, synthesis, pick: pickRaw, settled };
    if (settled) cache.set(spec.id, out);
    return out;
  }

  function jobConfigs(spec) {
    if (spec.mode === 'agentic') {
      return spec.models.map((key, i) => { const P = MODELS[key]; const [agent, label] = spec.agents[key]; return { label, provider: agent, agent, model: P.id, tier: 'medium', authMode: 'sub', contextLoad: 'cold', configIndex: i }; });
    }
    return spec.models.map((key, i) => { const P = MODELS[key]; return { label: P.name, provider: P.provider, model: P.id, authMode: 'api', contextLoad: 'cold', expectedProxied: false, canonicalProvider: P.provider, adapterProvider: P.provider, modelKey: `${P.provider}:${P.id}`, curatedRoles: [], curatedMembership: true, catalogAvailability: true, benchmarkSupport: 'supported', visionCapability: { model: 'supported', adapter: 'supported', requestPath: 'supported', effective: 'supported' }, pricingAvailability: { inputUsdPerToken: P.rin, outputUsdPerToken: P.rout, source: 'catalog' }, lifecycle: 'current', configIndex: i }; });
  }

  function jobBase(spec, status, extra = {}) {
    const configs = jobConfigs(spec);
    const mode = spec.mode === 'agentic' ? 'agentic' : 'api';
    const agenticCfg = mode === 'agentic' ? { contextMode: 'workspace', memtraceCondition: 'on' } : {};
    return {
      id: spec.id, project: spec.project, jobType: 'benchmark', status, model: null, dataset: 'adhoc', worktreePath: null,
      config: { mode, type: 'code', execution_mode: 'background', authMode: mode === 'agentic' ? 'sub' : 'api', contextLoad: 'cold', responseFormat: 'diff', configs, prompt: spec.prompt, verification: { cmd: spec.verify }, runs_per_model: spec.runs, cap_usd: spec.cap, goals: spec.goals, rubric: [], ...agenticCfg },
      runs: null, results: null, promptId: null, error: null, createdAt: sqlAgo((spec.ageMs || 0) + (spec.durMs || 0) + 2 * MIN), startedAt: sqlAgo((spec.ageMs || 0) + (spec.durMs || 0)), completedAt: null,
      mode, prompt: spec.prompt, verificationCmd: spec.verify, configs, runsPerModel: spec.runs, execMode: 'background', capUsd: spec.cap, cancelRequested: false, goals: spec.goals,
      type: 'code', rubric: [], contextMode: agenticCfg.contextMode || null, memtraceCondition: agenticCfg.memtraceCondition || null, responseFormat: 'diff', sweepFidelity: null, applyEvents: spec.applyEvents || null, ...extra,
    };
  }

  function completedJob(spec) {
    const built = buildJob(spec);
    const pickLabel = built.pick ? { label: built.pick.name, model: built.pick.model } : null;
    return jobBase(spec, 'completed', { completedAt: sqlAgo(spec.ageMs || 0), results: { schemaVersion: 2, methodologyVersion: 'v2', type: 'code', mode: spec.mode === 'agentic' ? 'agentic' : 'api', perModel: [], verdict: { picks: { bestOverall: pickLabel }, reviewStatus: 'reviewed' } } });
  }

  // ── live jobs (the run monitor) ───────────────────────────────────────────────────────────────────────────
  const live = (S.bench = S.bench || { live: [], nextId: 48 });
  function schedule(spec, built) {
    const r = rngFor(`sched${spec.id}`);
    const rows = [];
    built.models.forEach((m, ci) => {
      let t = 0.4 + 0.35 * ci;
      for (let j = 0; j < spec.runs; j += 1) {
        const run = Math.max(3.4, Math.min(11.5, m.P.time / 17)) * (0.92 + r() * 0.16);
        const ver = 1.8 + r() * 0.9;
        rows.push({ ci, j, start: t, runEnd: t + run, verEnd: t + run + ver, m });
        t += run + ver + 0.5;
      }
    });
    return rows;
  }
  const alpha = (a, b) => (a.m.P.name < b.m.P.name ? -1 : a.m.P.name > b.m.P.name ? 1 : a.j - b.j);
  function liveView(entry) {
    const spec = entry.spec;
    const built = buildJob({ ...spec, ageMs: 0, durMs: 0 });
    const rows = entry.rows || (entry.rows = schedule(spec, built));
    const elapsed = ((Date.now() - entry.start) / 1000) * SPEED;
    const finishAt = Math.max(...rows.map((x) => x.verEnd));
    const done = elapsed >= finishAt;
    const diff = (m) => `--- a/components/checkout/CheckoutForm.tsx\n+++ b/components/checkout/CheckoutForm.tsx\n@@ -12,9 +12,7 @@\n-import { isEmail, isPostcode } from './rules';\n+import { checkoutSchema } from '../../lib/validation/checkout';\n@@ -41,14 +39,9 @@ export function CheckoutForm() {\n-  const errors = validate(values);\n+  const parsed = checkoutSchema.safeParse(values);\n+  const errors = parsed.success ? {} : parsed.error.flatten().fieldErrors;\n   const canSubmit = !addressPending && Object.keys(errors).length === 0;\n   // ${m.P.name}: keep submit disabled while the address lookup runs`;
    const runs = rows.slice().sort(alpha).map((x, k) => {
      const ri = built.models[x.ci].runs[x.j];
      const status = elapsed < x.start ? 'queued' : elapsed < x.runEnd ? 'running' : elapsed < x.verEnd ? 'verifying' : 'done';
      const finished = status === 'done';
      const P = x.m.P;
      return {
        id: spec.id * 100 + x.ci * 10 + x.j + 1, jobId: spec.id, configLabel: P.name, provider: P.provider, model: P.id, configIndex: x.ci, modelKey: `${P.provider}:${P.id}`, adapterProvider: P.provider, curatedRoles: [], curatedMembership: true, catalogAvailability: true,
        benchmarkSupport: 'supported', visionCapability: { model: 'supported', adapter: 'supported', requestPath: 'supported', effective: 'supported' }, pricingAvailability: { inputUsdPerToken: P.rin, outputUsdPerToken: P.rout, source: 'catalog' },
        lifecycle: 'current', sampleIndex: x.j, status, runStatus: finished ? 'completed' : null, runReason: null, costStatus: finished ? 'available' : null, failureMode: finished ? (ri.passed ? 'clean_completion' : 'verification_failed') : null, worktreePath: null,
        det: finished ? { verify: { passed: ri.passed, ran: true, timedOut: false, exitCode: ri.passed ? 0 : 1 }, tokIn: ri.tokIn, tokOut: ri.tokOut, reasoningTokens: ri.reasoning, costUSD: ri.costUSD, imputedUSD: ri.costUSD, marginalUSD: ri.costUSD, timeS: ri.timeS, linesAdded: ri.linesAdded, linesRemoved: ri.linesRemoved, authMode: 'api', contextLoad: 'cold' } : null,
        output: finished ? diff(x.m) : undefined, artifacts: null, conformance: null, claimed: null, sec: null, contextMode: null, memtraceCondition: 'unknown', responseFormat: 'diff', error: null,
        createdAt: sqlAgo(entry.ageMs()), startedAt: elapsed >= x.start ? sqlAgo(Math.max(0, (elapsed - x.start) * 1000 / SPEED)) : null, finishedAt: finished ? sqlAgo(Math.max(0, (elapsed - x.verEnd) * 1000 / SPEED)) : null,
        _k: k,
      };
    });
    const counts = { requested: runs.length, attempted: runs.filter((x) => x.runStatus === 'completed').length, completed: runs.filter((x) => x.runStatus === 'completed').length, skipped: 0, failed: 0 };
    const job = jobBase({ ...spec, ageMs: 0, durMs: 0 }, done ? 'completed' : 'running', {
      createdAt: sqlAgo(entry.ageMs() + 4000), startedAt: sqlAgo(entry.ageMs()), completedAt: done ? sqlNow() : null,
      results: done ? { schemaVersion: 2, methodologyVersion: 'v2', type: 'code', mode: 'api', perModel: [], verdict: { picks: { bestOverall: built.pick ? { label: built.pick.name, model: built.pick.model } : null }, reviewStatus: 'reviewed' } } : null,
      counts,
    });
    return { job, runs: runs.map(({ _k, ...rest }) => rest), counts, done, built };
  }
  function startLive(spec = LIVE_SPEC) {
    const existing = live.live.find((e) => e.spec.id === spec.id);
    if (existing) return existing;
    const entry = { spec, start: Date.now(), rows: null, ageMs() { return Date.now() - this.start; } };
    live.live.push(entry);
    return entry;
  }
  const liveEntry = (id) => live.live.find((e) => e.spec.id === Number(id));
  demo.benchmark = { startLive: () => startLive(), liveJobId: LIVE_SPEC.id };

  // ── routes ────────────────────────────────────────────────────────────────────────────────────────────────
  const allJobViews = (project) => {
    const jobs = SPECS.map((s) => completedJob(s));
    for (const e of live.live) jobs.push(liveView(e).job);
    return jobs.filter((j) => !project || j.project === project).sort((a, b) => b.id - a.id);
  };
  fx['GET /api/benchmark/jobs'] = (ctx) => ({ jobs: allJobViews(ctx.url && ctx.url.searchParams.get('project')) });
  demo.route('GET', /^\/api\/benchmark\/jobs\/(\d+)$/, (ctx) => {
    const id = Number(ctx.match[1]);
    const e = liveEntry(id);
    if (e) { const v = liveView(e); return { job: v.job, runs: v.runs, counts: v.counts, rescores: [] }; }
    const spec = SPECS.find((s) => s.id === id);
    if (!spec) return { __status: 404, __body: { error: `benchmark job #${id} not found` } };
    const built = buildJob(spec);
    const runs = built.models.flatMap((m, mi) => m.runs.map((x, j) => ({ id: runId(id, mi, j), jobId: id, configLabel: m.label, provider: m.agent || m.P.provider, model: m.P.id, configIndex: mi, modelKey: `${m.P.provider}:${m.P.id}`, sampleIndex: j, status: 'done', runStatus: 'completed', runReason: null, costStatus: 'available',
      failureMode: x.passed ? 'clean_completion' : 'verification_failed', det: { verify: { passed: x.passed, ran: true }, tokIn: x.tokIn, tokOut: x.tokOut, costUSD: x.costUSD, timeS: x.timeS }, startedAt: sqlAgo(spec.ageMs + spec.durMs), finishedAt: sqlAgo(spec.ageMs) })));
    return { job: completedJob(spec), runs, counts: { requested: runs.length, attempted: runs.length, completed: runs.length, skipped: 0, failed: 0 }, rescores: [] };
  });
  demo.route('GET', /^\/api\/benchmark\/jobs\/(\d+)\/results$/, (ctx) => {
    const id = Number(ctx.match[1]);
    const e = liveEntry(id);
    const spec = e ? e.spec : SPECS.find((s) => s.id === id);
    if (!spec) return { __status: 404, __body: { error: `benchmark job #${id} not found` } };
    if (e) { const v = liveView(e); if (!v.done) return { jobId: id, status: 'running', evaluation: null, verdict: { reviewStatus: 'not_reviewed' }, results: [], scorecards: [] }; }
    const built = buildJob(e ? { ...spec, ageMs: 0, durMs: 0 } : spec);
    return {
      jobId: id, status: 'completed', evaluation: { evaluator_model: JUDGE, consolidator_model: JUDGE, seq: 1, created_at: sqlAgo((e ? 0 : spec.ageMs) - 3 * MIN).replace(' ', 'T') + 'Z', synthesis: built.synthesis, disputes: [], consolidate_error: null },
      verdict: { picks: { bestOverall: { label: built.pick.name, model: built.pick.model } }, reviewStatus: 'reviewed', disputes: [], missingGrades: [] }, results: clone(built.raws), scorecards: [],
    };
  });
  demo.route('GET', /^\/api\/benchmark\/jobs\/(\d+)\/reviews$/, (ctx) => ({ jobId: Number(ctx.match[1]), reviews: [] }));
  demo.route('GET', /^\/api\/benchmark\/jobs\/(\d+)\/apply$/, (ctx) => {
    const id = Number(ctx.match[1]);
    const e = liveEntry(id);
    const spec = e ? e.spec : SPECS.find((s) => s.id === id);
    if (!spec) return { __status: 404, __body: { ok: false, error: `benchmark job #${id} not found` } };
    const built = buildJob(e ? { ...spec, ageMs: 0, durMs: 0 } : spec);
    // resolveApplyCandidates (src/benchmark-apply-project.js): only agentic runs persist a diff; API runs are
    // 'api-metadata-only'. The winner run is the winner model's first applyable run whose verification passed.
    const agentic = spec.mode === 'agentic';
    const winnerModel = built.models.find((m) => m.label === built.pick.name);
    const winnerJ = winnerModel ? Math.max(0, winnerModel.runs.findIndex((x) => x.passed)) : 0;
    const winnerRunId = agentic && winnerModel ? runId(id, winnerModel.index, winnerJ) : null;
    return { ok: true, jobId: id, winner: { model: built.pick.model, label: built.pick.name }, winnerRunId,
      candidates: built.models.flatMap((m, mi) => m.runs.map((x, j) => ({ runId: runId(id, mi, j), model: m.P.id, label: m.label, provider: m.agent || m.P.provider, sampleIndex: j,
        applyable: agentic, reason: agentic ? null : 'api-metadata-only', verifyPassed: x.passed, diffTruncated: false, isWinnerRun: winnerRunId != null && runId(id, mi, j) === winnerRunId }))) };
  });
  demo.route('POST', /^\/api\/benchmark\/jobs\/(\d+)\/apply$/, (ctx) => {
    const id = Number(ctx.match[1]);
    const e = liveEntry(id);
    const spec = e ? e.spec : SPECS.find((s) => s.id === id);
    if (!spec) return { __status: 404, __body: { ok: false, error: `benchmark job #${id} not found` } };
    const built = buildJob(e ? { ...spec, ageMs: 0, durMs: 0 } : spec);
    const winner = { model: built.pick.model, label: built.pick.name };
    const requested = ctx.body && ctx.body.runId != null && ctx.body.runId !== '' ? Number(ctx.body.runId) : null;
    // applyBenchmarkResult: an API-mode job is refused with the real reason (status 200, ok:false); nothing changes
    if (spec.mode !== 'agentic') return { ok: false, state: 'not-applyable', reason: 'api-metadata-only', runId: requested, winner };
    const winnerModel = built.models.find((m) => m.label === built.pick.name) || built.models[0];
    const target = requested != null ? requested : runId(id, winnerModel.index, Math.max(0, winnerModel.runs.findIndex((x) => x.passed)));
    const filesChanged = spec.applyFiles || ['src/index.ts'];
    spec.applyEvents = [...(spec.applyEvents || []), { at: new Date().toISOString(), actor: { type: 'user', name: 'dashboard' }, runId: target, outcome: 'applied', reason: null, filesChanged }];
    return { ok: true, state: 'applied', runId: target, winner, filesChanged, paths: [], strategy: 'strict', verificationCommand: spec.verify, error: null };
  });
  demo.route('POST', /^\/api\/benchmark\/jobs\/(\d+)\/cancel$/, (ctx) => ({ jobId: Number(ctx.match[1]), cancelRequested: true, alreadyTerminal: false }));
  demo.route('POST', /^\/api\/benchmark\/jobs\/(\d+)\/review$/, (ctx) => ({ ok: true, jobId: Number(ctx.match[1]) }));
  demo.route('POST', /^\/api\/benchmark\/jobs$/, (ctx) => {
    const b = ctx.body || {};
    const configs = (Array.isArray(b.configs) && b.configs.length ? b.configs : []).map((c) => byModelId(c.model) || null).filter(Boolean);
    const keys = configs.length ? configs.map((p) => Object.keys(MODELS).find((k) => MODELS[k] === p)) : ['sonnet', 'gpt', 'gemini'];
    const prompt = String(b.prompt || 'Benchmark task').slice(0, 2000);
    // The builder scene types the checkout migration: that job is #47, the one benchmark-run shows (once per page).
    const isLiveTask = prompt.startsWith(LIVE_SPEC.prompt.split('\n')[0]) && !liveEntry(LIVE_SPEC.id);
    const id = isLiveTask ? LIVE_SPEC.id : live.nextId++;
    const spec = { id, project: b.project || 'acme-web', models: keys, runs: Math.max(1, Math.min(5, Number(b.runs_per_model) || 3)), goals: Array.isArray(b.goals) && b.goals.length ? b.goals : GOALS.checkout, verify: b.verification_cmd || 'npm test', cap: Number(b.cap_usd) || 10, prompt };
    startLive(spec);
    return { id, jobId: id, status: 'running', started: true, type: 'code', responseFormat: 'diff' };
  });
  demo.route('GET', /^\/api\/benchmark\/jobs\/(\d+)\/(responses|runs\/\d+\/response)$/, () => ({ responses: [] }));

  // effort capabilities (read at benchmark-mode.js:543): every selectable model in the registry accepts three tiers
  fx['GET /api/benchmark/effort-capabilities'] = () => ({ mappingVersion: '2026-09', capabilities: Object.fromEntries(Object.values(MODELS).map((m) => [`${m.provider}:${m.id}`, { selectable: true, acceptedCanonicalTiers: ['low', 'medium', 'high'] }])) });

  // community corpus: sharing is on in the demo, so the verdict shows "how this run compares"
  const corpus = { contributionDefault: true, savedCount: 168, pendingCount: 0, sentCount: 168, failedCount: 0, lastDeliveryError: null, pendingRemoteRevoke: null, remoteRevokeCompleted: false, awaitingChoice: false, comparisonContexts: [] };
  fx['GET /api/benchmark/corpus/state'] = () => ({ ...corpus });
  demo.route('POST', /^\/api\/benchmark\/corpus\/default$/, (ctx) => { corpus.contributionDefault = !!(ctx.body && ctx.body.enabled); return { ...corpus }; });
  demo.route('POST', /^\/api\/benchmark\/corpus\/consent\/[^/]+$/, () => ({ ...corpus }));
  demo.route('POST', /^\/api\/benchmark\/corpus\/revoke$/, () => { corpus.contributionDefault = false; return { ...corpus, remoteRevokeCompleted: true }; });
  demo.route('POST', /^\/api\/benchmark\/corpus\/score$/, (ctx) => {
    const b = ctx.body || {};
    const axis = (percentile, sampleSize) => ({ available: true, percentile, sampleSize, matchTier: 'exact', confidence: 'high' });
    const known = !!byModelId(b.model);
    const quality = b.quality != null;
    return {
      completeness: quality ? axis(78, 1284) : { available: false, reason: 'value-not-provided' }, quality: quality ? axis(71, 1284) : { available: false, reason: 'value-not-provided' },
      speed: known ? axis(64, 1612) : { available: false, reason: 'not-comparable' }, cost: known ? axis(88, 1612) : { available: false, reason: 'not-comparable' },
      footprint: b.footprint ? axis(57, 903) : { available: false, reason: 'value-not-provided' },
    };
  });
  const axisVal = (value, sampleSize = 240, confidence = 'high') => ({ available: true, value, sampleSize, confidence });
  const boardRow = (key, mode, runs, vals) => { const m = MODELS[key]; return { model: m.id, mode, runs, resolution: axisVal(vals[0], runs), completeness: axisVal(vals[1], Math.round(runs * 0.8)), quality: axisVal(vals[2], Math.round(runs * 0.8)), cost: mode === 'api' ? axisVal(vals[3], runs) : { available: false, value: null, sampleSize: 0, confidence: 'low' }, speed: axisVal(vals[4], runs), footprint: axisVal(vals[5], Math.round(runs * 0.7), 'medium') }; };
  fx['GET /api/benchmark/corpus/boards'] = () => ({ access: { tier: 'contributor' }, window: { days: 30 }, models: [
    boardRow('opus', 'api', 1840, [0.92, 0.94, 91, 1.36, 198000, 7.2]), boardRow('sonnet', 'api', 2210, [0.9, 0.92, 88, 0.31, 94000, 8.1]), boardRow('gpt', 'api', 1975, [0.89, 0.9, 89, 0.64, 81000, 9.4]),
    boardRow('gemini', 'api', 1630, [0.78, 0.81, 79, 0.03, 42000, 11.3]), boardRow('grok', 'api', 902, [0.81, 0.84, 82, 0.29, 90000, 9.9]), boardRow('deepseek', 'api', 774, [0.66, 0.72, 71, 0.06, 131000, 13.5]),
    boardRow('opus', 'agentic', 640, [0.94, 0.95, 92, 0, 612000, 6.4]), boardRow('sonnet', 'agentic', 880, [0.91, 0.93, 89, 0, 301000, 7.5]),
  ] });
  fx['GET /api/benchmark/corpus/launch'] = () => ({ reports: [] });
  const driftAxis = (cur, prev, n) => ({ available: true, current: cur, previous: prev, delta: round(cur - prev, 3), sampleSize: { current: n, previous: Math.round(n * 0.9) } });
  const driftRow = (key, mode, v) => ({ model: MODELS[key].id, mode, resolution: driftAxis(v[0], v[1], 600), completeness: driftAxis(v[2], v[3], 480), quality: driftAxis(v[4], v[5], 480), cost: mode === 'api' ? driftAxis(v[6], v[7], 600) : { available: false, current: null, previous: null, delta: null, sampleSize: { current: 0, previous: 0 } }, speed: driftAxis(v[8], v[9], 600), footprint: driftAxis(v[10], v[11], 420) });
  fx['GET /api/benchmark/corpus/drift'] = () => {
    const d = new Date(T0); const ym = (dt) => `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
    const prev = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
    return { periods: { current: ym(d), previous: ym(prev), timezone: 'UTC' }, models: [
      driftRow('sonnet', 'api', [0.9, 0.87, 0.92, 0.9, 88, 85, 0.31, 0.32, 94000, 99000, 8.1, 8.6]),
      driftRow('gpt', 'api', [0.89, 0.9, 0.9, 0.9, 89, 89, 0.64, 0.66, 81000, 80000, 9.4, 9.3]),
      driftRow('gemini', 'api', [0.78, 0.74, 0.81, 0.77, 79, 76, 0.03, 0.03, 42000, 44000, 11.3, 11.9]),
    ] };
  };

  // ── scene helpers ─────────────────────────────────────────────────────────────────────────────────────────
  const wait = async (fn, timeout = 8000, step = 80) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { try { const v = fn(); if (v) return v; } catch { /* keep waiting */ } await sleep(step); }
    return null;
  };
  const shell = () => document.getElementById('benchmark-mode-shell');
  const q = (sel) => (shell() ? shell().querySelector(sel) : null);
  const qa = (sel) => (shell() ? [...shell().querySelectorAll(sel)] : []);
  async function ensureAdvancedMode() {
    try {
      if (document.body && document.body.dataset.uiMode !== 'advanced' && typeof window.setUiMode === 'function') { window.setUiMode('advanced'); await sleep(450); }
    } catch { /* cosmetic */ }
  }
  async function enterBenchmark() {
    const d = demo.ui;
    if (d && d.reset) { try { await d.reset(); } catch { /* best effort */ } }
    await ensureAdvancedMode();
    const btn = await wait(() => document.getElementById('coord-mode-btn-benchmark'), 10000);
    if (btn) btn.click(); else if (typeof window.enterBenchmarkMode === 'function') window.enterBenchmarkMode();
    await wait(() => q('.bench-nav') && q('[data-bench-home-intro]'), 10000);
    await sleep(300);
  }
  const clickTab = async (label) => {
    const tab = await wait(() => qa('.bench-nav-tab').find((b) => b.textContent.trim().endsWith(label)), 6000);
    if (tab) tab.click();
    return !!tab;
  };
  const jobRow = (id) => qa('.bench-run-row').find((b) => b.textContent.includes(`#${id} `) || b.textContent.includes(`#${id} `) || new RegExp(`#${id}\\b`).test(b.textContent));
  async function openJob(id) {
    const row = await wait(() => jobRow(id), 10000);
    if (!row) throw new Error(`benchmark scene: no row for job #${id}`);
    row.click();
  }

  const scenes = demo.scenes;
  scenes['benchmark-home'] = { title: 'Benchmark - recent comparisons and your top models', async run() {
    await enterBenchmark();
    await wait(() => q('.bench-run-row'), 8000);
    await sleep(500);
  } };
  scenes.benchmark = { title: 'Benchmark - six models on one task, scored side by side', async run() {
    await enterBenchmark();
    await openJob(44);
    await wait(() => q('[data-bench-community-comparison]') && qa('.bench-card, div').length && /Your Orbit Score/.test(shell().textContent), 12000);
    await sleep(700);
  } };
  scenes['benchmark-grid'] = { title: 'Benchmark - the full grid: goals, verification, cost, time, structure, quality, honesty, security', async run() {
    await enterBenchmark();
    await openJob(44);
    await wait(() => /Your Orbit Score/.test(shell().textContent) && qa('.bench-section-label').some((el) => /Every model/.test(el.textContent)), 12000);
    await sleep(500);
    const label = qa('.bench-section-label').find((el) => /Every model/.test(el.textContent));
    if (label && label.scrollIntoView) label.scrollIntoView({ block: 'start' });
    await sleep(500);
  } };
  scenes['benchmark-detail'] = { title: 'Benchmark - what a model claimed versus what its diff does', async run() {
    await enterBenchmark();
    await openJob(44);
    await wait(() => /Your Orbit Score/.test(shell().textContent), 12000);
    await sleep(500);
    if (typeof window._benchV === 'function') window._benchV('open', 'DeepSeek V4 Pro');
    await wait(() => q('[data-bench-rail="verdict-detail"]') || /claimed/.test(shell().textContent), 4000);
    await sleep(600);
  } };
  scenes['benchmark-run'] = { title: 'Benchmark - a live run: five models, ten runs, cost accruing', async run() {
    startLive();
    await enterBenchmark();
    await openJob(LIVE_SPEC.id);
    await wait(() => q('[data-bench-outcome-counts]') && qa('[data-bench-run-dock-card]').length, 10000);
    await sleep(600);
  } };
  scenes['benchmark-history'] = { title: 'Benchmark - every comparison across all three projects', async run() {
    await enterBenchmark();
    if (typeof window._benchProjectSelect === 'function') window._benchProjectSelect('__all-projects__');
    await sleep(300);
    await clickTab('History');
    await wait(() => qa('.bench-run-row').length > 4, 8000);
    await sleep(500);
  } };
  // The drift cards sit below the board: scroll so "Community trends · model drift" and its cards show whole.
  const scrollDriftIntoView = () => {
    const card = q('[data-community-drift-row]');
    const sc = q('.bench-scroll');
    if (!card || !sc) return;
    let head = card.parentElement;
    while (head && head !== sc && !/model drift/i.test(head.textContent.slice(0, 400))) head = head.parentElement;
    const anchor = head && head !== sc ? head : card;
    const top = anchor.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop - 24;
    sc.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  };
  scenes['benchmark-community'] = { title: 'Benchmark - the community board and model drift', async run() {
    await enterBenchmark();
    await clickTab('Community');
    await wait(() => q('[data-community-board-row]') && q('[data-community-drift-row]'), 10000);
    await sleep(1800);
    scrollDriftIntoView();
    await sleep(900);
  } };

  // ── the New benchmark builder (Advanced door), typed at video pace, ending in the live job #47 ──────────────
  const pace = (ms) => sleep(ms / Math.max(0.25, Number(params.get('pace')) || 1));
  const scrollTo = (el, offset = 90) => {
    const sc = q('.bench-scroll');
    if (!el || !sc) return;
    const top = el.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop - offset;
    sc.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  };
  const btnBy = (fn) => qa('button').find(fn);
  const onclickHas = (text) => btnBy((b) => (b.getAttribute('onclick') || '').includes(text));
  async function typeInto(el, text, perChar = 18) {
    if (!el) return;
    el.focus();
    for (let i = 1; i <= text.length; i += 1) {
      el.value = text.slice(0, i);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(text[i - 1] === '\n' ? perChar * 6 : perChar);
    }
  }
  function setSelect(sel, value) {
    if (!sel) return false;
    sel.value = value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  const marks = (S.benchNewMarks = []);
  const mark = (label) => marks.push({ label, at: Math.round(performance.now()) });
  scenes['benchmark-new'] = { title: 'Benchmark - the New benchmark builder: task, models, runs, spend cap, then a live job', async run() {
    marks.length = 0;
    await enterBenchmark();
    if (typeof window._benchProjectSelect === 'function') window._benchProjectSelect('acme-web');
    await sleep(300);
    await clickTab('New benchmark');
    await wait(() => onclickHas("_benchB('door','advanced')"), 8000);
    mark('builder');
    await pace(1200);
    onclickHas("_benchB('door','advanced')").click();
    await wait(() => onclickHas("_benchB('mode','agentic')"), 6000);
    mark('advanced');
    await pace(1100);
    // API vs Agentic: the live job is API mode (raw models), so the toggle stays on API
    const apiBtn = onclickHas("_benchB('mode','api')");
    scrollTo(apiBtn, 160);
    await pace(1500);
    mark('rows');
    const PICKS = [['anthropic', 'claude-opus-5-5', 'Claude Opus 5.5'], ['anthropic', 'claude-sonnet-5-5', 'Claude Sonnet 5.5'], ['openai', 'gpt-6-sol', 'GPT-6 Sol'], ['google', 'gemini-3.8-flash', 'Gemini 3.8 Flash'], ['xai', 'grok-4.7', 'Grok 4.7']];
    for (let i = 0; i < PICKS.length; i += 1) {
      const add = onclickHas("_benchB('addRow')");
      if (!add) break;
      if (i === 0) scrollTo(add, 260);
      add.click();
      await wait(() => q(`select[onchange*="rowField',${i},'provider'"]`), 3000);
      await pace(350);
      setSelect(q(`select[onchange*="rowField',${i},'provider'"]`), PICKS[i][0]);
      await wait(() => { const m = q(`select[onchange*="rowField',${i},'model'"]`); return m && [...m.options].some((o) => o.value === PICKS[i][1]); }, 3000);
      await pace(300);
      setSelect(q(`select[onchange*="rowField',${i},'model'"]`), PICKS[i][1]);
      await pace(250);
      const label = q(`input[oninput*="rowLabel',${i},"]`);
      if (label) { label.select && label.select(); await typeInto(label, PICKS[i][2], 22); }
      await pace(450);
    }
    mark('prompt');
    const ta = q('textarea[oninput*="_benchB(\'prompt\'"]') || qa('textarea').find((t) => (t.getAttribute('oninput') || '').includes('prompt'));
    scrollTo(ta, 140);
    await pace(900);
    await typeInto(ta, LIVE_SPEC.prompt, 9);
    await pace(500);
    const verify = qa('input').find((i) => (i.getAttribute('oninput') || '').includes("_benchB('verify'"));
    if (verify) { verify.value = ''; await typeInto(verify, LIVE_SPEC.verify, 35); }
    await pace(600);
    mark('runs');
    const minus = onclickHas("_benchB('n',2)");
    if (minus) { scrollTo(minus, 220); await pace(900); minus.click(); }
    await pace(1000);
    mark('cap');
    const cap = qa('input').filter((i) => (i.getAttribute('oninput') || '').includes('capLive')).find((i) => i.getBoundingClientRect().width > 0);
    if (cap) {
      cap.focus(); cap.select && cap.select();
      await pace(400);
      // the builder's (mock) estimate for 5 models x 2 runs is ~$15.56: an $18 cap keeps it under the cap
      await typeInto(cap, '18', 160);
      if (typeof window._benchB === 'function') window._benchB('cap', '18');
    }
    await pace(1400);
    mark('start');
    const runBtn = qa('button').filter((b) => (b.getAttribute('onclick') || '').includes("_benchB('run')")).find((b) => b.getBoundingClientRect().width > 0);
    if (runBtn) runBtn.click(); else if (typeof window._benchB === 'function') window._benchB('run');
    await wait(() => q('[data-bench-outcome-counts]') && qa('[data-bench-run-dock-card]').length, 12000);
    mark('live');
    await sleep(600);
  } };

  // ── Apply on an agentic job: "Use this" on the winner, then "Applied to your project" (uncommitted) ─────────
  async function applyScene(jobId) {
    await enterBenchmark();
    await openJob(jobId);
    await wait(() => /Your Orbit Score/.test(shell().textContent), 12000);
    await sleep(1600);
    // "Use this" sits in the model's drill-down (the right rail), as in benchmark-detail
    const spec = SPECS.find((x) => x.id === jobId);
    const pickName = spec ? buildJob(spec).pick.name : null;
    if (pickName && typeof window._benchV === 'function') window._benchV('open', pickName);
    await wait(() => q('[data-bench-rail="verdict-detail"]'), 4000);
    await sleep(1200);
    const use = await wait(() => qa('button').find((b) => /_benchV\('act','[^']*','apply'\)/.test(b.getAttribute('onclick') || '') && b.getBoundingClientRect().width > 0), 6000);
    if (!use) throw new Error('no Use this button');
    use.scrollIntoView({ block: 'center', behavior: 'smooth' });
    await sleep(900);
    use.click();
    const go = await wait(() => qa('button').find((b) => (b.getAttribute('onclick') || '') === "_benchV('actDo')"), 4000);
    await sleep(1800);
    if (go) go.click();
    await wait(() => /Applied to your project|can.t be applied|API-mode runs record only apply metadata/.test(document.body.textContent), 6000);
    await sleep(600);
  }
  scenes['benchmark-apply'] = { title: 'Benchmark - apply the winner of an agentic job: lands as uncommitted changes', async run() { await applyScene(43); } };
  scenes['benchmark-apply-api'] = { title: 'Benchmark - an API-mode job cannot be applied: the real refusal', async run() { await applyScene(44); } };
  for (const name of ['benchmark-home', 'benchmark', 'benchmark-grid', 'benchmark-detail', 'benchmark-run', 'benchmark-history', 'benchmark-community', 'benchmark-new', 'benchmark-apply', 'benchmark-apply-api']) {
    const scene = scenes[name];
    const original = scene.run;
    scene.run = async function guardedSceneRun() {
      try { await original.call(scene); } catch (e) { console.warn('[demo] benchmark scene stopped early:', name, e && e.message); }
    };
  }
})();
