// ─────────────────────────────────────────────────────────────────────────────
// Benchmark Mode — panel UI (stage 1: spine + Home landing)  (#4417)
//
// Port of context/design-references/design_handoff_benchmark_mode (README.md +
// bench-atoms.jsx + bench-home.jsx). Design values (colors, type, spacing,
// copy) are lifted verbatim from the prototype tokens; the prototype's React
// architecture is not. This module renders into #benchmark-mode-shell inside
// #benchmark-mode-panel and is invoked by enterBenchmarkMode() in
// dashboard.html.
//
// Data (#4444): the mode is wired to the real benchmark services. By default
// every screen renders REAL data from /api/benchmark/jobs; the design-mock
// datasets below (BENCH_MOCK / BENCH_LIVE / VMODELS / corpus) render only
// under BENCH_DEV_MOCK (localStorage 'orbit-bench-mock') or behind a visible
// "Sample data" badge. Field names follow DATA-SHAPES.md; normalizeRunResult
// adapts the live GET /jobs/:id/results shape to the renderers.
//
// Run state is polled; transient media progress uses Orbit's existing SSE router.
// Generation artifacts are correlated on the server's private POST response.
// ─────────────────────────────────────────────────────────────────────────────
(function () {
  'use strict';

  // ── Tokens (design_handoff_benchmark_mode/tokens.js — verbatim) ───────────
  const BK = {
    bg: (globalThis.orbitThemeColor?.('--parchment-background') ?? 'var(--parchment-background)'), bgRaised: (globalThis.orbitThemeColor?.('--parchment-background-raised') ?? 'var(--parchment-background-raised)'), surface: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)'), surfaceHi: (globalThis.orbitThemeColor?.('--parchment-surface-high') ?? 'var(--parchment-surface-high)'),
    surfaceLo: (globalThis.orbitThemeColor?.('--parchment-surface-low') ?? 'var(--parchment-surface-low)'),
    border: (globalThis.orbitThemeColor?.('--parchment-border') ?? 'var(--parchment-border)'), borderHi: (globalThis.orbitThemeColor?.('--parchment-border-strong') ?? 'var(--parchment-border-strong)'),
    textHi: (globalThis.orbitThemeColor?.('--parchment-text-high') ?? 'var(--parchment-text-high)'), text: (globalThis.orbitThemeColor?.('--parchment-text') ?? 'var(--parchment-text)'), textMuted: (globalThis.orbitThemeColor?.('--parchment-text-muted') ?? 'var(--parchment-text-muted)'), textDim: (globalThis.orbitThemeColor?.('--parchment-text-dim') ?? 'var(--parchment-text-dim)'),
    amber: (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)'), amberHi: (globalThis.orbitThemeColor?.('--parchment-amber-high') ?? 'var(--parchment-amber-high)'),
    amberDim: 'rgba(123,79,30,0.10)', amberSoft: 'rgba(123,79,30,0.05)', amberLine: 'rgba(123,79,30,0.25)',
    green: (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)'), greenDim: 'rgba(58,135,88,0.13)', greenLine: 'rgba(58,135,88,0.30)',
    red: (globalThis.orbitThemeColor?.('--parchment-red') ?? 'var(--parchment-red)'), redDim: 'rgba(178,58,58,0.10)', redLine: 'rgba(178,58,58,0.30)',
    yellow: (globalThis.orbitThemeColor?.('--parchment-yellow') ?? 'var(--parchment-yellow)'), yellowDim: 'rgba(181,138,46,0.14)', yellowLine: 'rgba(181,138,46,0.32)',
    blue: (globalThis.orbitThemeColor?.('--parchment-blue') ?? 'var(--parchment-blue)'), blueDim: 'rgba(46,93,168,0.10)', blueLine: 'rgba(46,93,168,0.32)',
    // Opinion accent — used ONLY on subjective/judgment surfaces (the
    // fact-vs-opinion wall). Never on a measurement.
    opinion: (globalThis.orbitThemeColor?.('--parchment-purple') ?? 'var(--parchment-purple)'), opinionHi: '#8F5BA1',
    opinionDim: 'rgba(124,74,142,0.10)', opinionSoft: 'rgba(124,74,142,0.05)',
    opinionLine: 'rgba(124,74,142,0.32)',
    mono: "'Geist Mono', ui-monospace, 'JetBrains Mono', monospace",
    sans: "'Geist', ui-sans-serif, system-ui, sans-serif",
    shadowCard: '0 1px 0 rgba(255,255,255,0.6), 0 8px 24px rgba(60,40,15,0.10), 0 0 0 1px rgba(60,40,15,0.06)',
    shadowSoft: '0 1px 0 rgba(255,255,255,0.6), 0 4px 12px rgba(60,40,15,0.07)',
    glow: '0 6px 16px rgba(123,79,30,0.30)',
  };

  // ── Mock data (design bundle bench-hdata.js — placeholder values) ─────────
  // Shapes are the DATA-SHAPES.md contract. Values are design placeholders.
  const BENCH_MOCK = {
    HIST_SUMMARY: {
      window: 'Last 30 days',
      totalBenchmarks: 11, totalRuns: 168, totalSpend: 142.60, modelsCompared: 7,
      topOverall: { model: 'GPT-5.5 (Codex)', winRate: 0.41, note: 'your strongest all-rounder' },
      runnerUp: { model: 'Gemini 3.5 Flash', winRate: 0.34, note: 'a close second, far cheaper' },
      byCategory: [
        { cat: 'UI work', icon: 'brush', winner: 'Opus 4.7', n: 4, note: 'wins clarity + idiomatic fit on front-end tasks' },
        { cat: 'Bug fixes', icon: 'bug_report', winner: 'GPT-5.5', n: 3, note: 'fastest to a passing verification' },
        { cat: 'Refactors', icon: 'account_tree', winner: 'Gemini 3.5 Flash', n: 2, note: 'best structural health per dollar' },
        { cat: 'Backend / API', icon: 'dns', winner: 'Sonnet 4.6', n: 2, note: 'most consistent, lowest variance' },
      ],
    },
    HIST_LEADERBOARD: [
      { id: 'gpt55', name: 'GPT-5.5 (Codex)', by: 'OpenAI', color: '#2E8B7B', wins: 7, picked: 5, runs: 33, winRate: 0.41, avgQuality: 86, avgCostUSD: 1.10, honesty: 0.97, trend: 'up', trendNote: '+4 quality vs last month' },
      { id: 'gem35', name: 'Gemini 3.5 Flash', by: 'Google', color: '#C2762E', wins: 6, picked: 4, runs: 30, winRate: 0.34, avgQuality: 81, avgCostUSD: 0.22, honesty: 0.95, trend: 'up', trendNote: 'newest model, climbing fast' },
      { id: 'opus', name: 'Opus 4.7', by: 'Anthropic', color: '#B5532E', wins: 5, picked: 6, runs: 30, winRate: 0.30, avgQuality: 93, avgCostUSD: 1.48, honesty: 0.99, trend: 'flat', trendNote: 'steady — your quality benchmark' },
      { id: 'sonnet', name: 'Sonnet 4.6', by: 'Anthropic', color: '#5B8A3A', wins: 4, picked: 7, runs: 33, winRate: 0.24, avgQuality: 87, avgCostUSD: 0.21, honesty: 0.98, trend: 'flat', trendNote: 'your most-applied model (best value)' },
      { id: 'ds', name: 'DeepSeek Pro', by: 'DeepSeek', color: '#3E6FB0', wins: 2, picked: 1, runs: 24, winRate: 0.12, avgQuality: 64, avgCostUSD: 0.15, honesty: 0.94, trend: 'down', trendNote: '−6 quality vs last month' },
      { id: 'qwen', name: 'Qwen 32B (local)', by: 'local', color: (globalThis.orbitThemeColor?.('--parchment-purple') ?? 'var(--parchment-purple)'), wins: 0, picked: 0, runs: 18, winRate: 0.0, avgQuality: 49, avgCostUSD: 0.0, honesty: 0.81, trend: 'down', trendNote: 'honesty dips — verify its claims' },
    ],
    HIST_RUNS: [
      { id: 'h1', name: 'Confetti on task complete', cat: 'UI work', when: 'Today · 14:08', models: 5, runs: 3, spend: 12.84, pick: 'Sonnet 4.6', flagged: 1, mode: 'api' },
      { id: 'h2', name: 'Fix flaky auth redirect test', cat: 'Bug fixes', when: 'Yesterday', models: 4, runs: 3, spend: 9.20, pick: 'GPT-5.5', flagged: 0, mode: 'agentic' },
      { id: 'h3', name: 'Extract billing into a service', cat: 'Refactors', when: '2 days ago', models: 5, runs: 3, spend: 18.40, pick: 'Gemini 3.5 Flash', flagged: 0, mode: 'agentic' },
      { id: 'h4', name: 'Dark-mode the settings screen', cat: 'UI work', when: '3 days ago', models: 4, runs: 3, spend: 8.10, pick: 'Opus 4.7', flagged: 0, mode: 'api' },
      { id: 'h5', name: 'Rate-limit the upload endpoint', cat: 'Backend / API', when: '5 days ago', models: 4, runs: 3, spend: 7.60, pick: 'Sonnet 4.6', flagged: 1, mode: 'api' },
      { id: 'h6', name: 'Migrate logger to structured logs', cat: 'Refactors', when: '1 week ago', models: 6, runs: 3, spend: 22.10, pick: 'Gemini 3.5 Flash', flagged: 0, mode: 'agentic' },
      { id: 'h7', name: 'Fix timezone off-by-one in report', cat: 'Bug fixes', when: '1 week ago', models: 4, runs: 3, spend: 6.90, pick: 'GPT-5.5', flagged: 0, mode: 'api' },
      { id: 'h8', name: 'Build the empty-state component', cat: 'UI work', when: '2 weeks ago', models: 5, runs: 3, spend: 11.30, pick: 'Opus 4.7', flagged: 0, mode: 'api' },
      { id: 'h9', name: 'Add optimistic updates to cart', cat: 'UI work', when: '2 weeks ago', models: 4, runs: 3, spend: 9.80, pick: 'Opus 4.7', flagged: 1, mode: 'api' },
      { id: 'h10', name: 'Paginate the search results API', cat: 'Backend / API', when: '3 weeks ago', models: 4, runs: 3, spend: 7.20, pick: 'Sonnet 4.6', flagged: 0, mode: 'api' },
      { id: 'h11', name: 'Fix memory leak in poll loop', cat: 'Bug fixes', when: '3 weeks ago', models: 5, runs: 3, spend: 8.86, pick: 'GPT-5.5', flagged: 0, mode: 'agentic' },
    ],
    HIST_CATEGORIES: ['All', 'UI work', 'Bug fixes', 'Refactors', 'Backend / API'],
    // Home corpus teaser (bench-cdata.js CORPUS_LAUNCH — placeholder)
    CORPUS_TEASER: {
      headline: 'GPT-5.6 launched 7 days ago.',
      body: 'Its real-world Orbit Score is 71 — 11 under its launch number. See the one-week-later report.',
    },
    CONTRIBUTING: { on: true, runsShared: 168 },
  };
  const CAT_ICONS = { 'UI work': 'brush', 'Bug fixes': 'bug_report', 'Refactors': 'account_tree', 'Backend / API': 'dns' };

  // ── Builder mock data (design bundle bench-data.js — placeholder values) ──
  const BENCH_BUILDER = {
    api: {
      rows: [
        { id: 'r1', label: 'Sonnet 4.6', provider: 'anthropic', model: 'claude-sonnet-4-6', effort: '' },
        { id: 'r2', label: 'Opus 4.7 (high)', provider: 'anthropic', model: 'claude-opus-4-7', effort: 'high' },
        { id: 'r3', label: 'DeepSeek V4 Pro', provider: 'deepseek', model: 'deepseek-v4-pro', effort: '' },
      ],
      estimate: { totalUSD: 14.0, runs: 3, models: 3 },
    },
    agentic: {
      rows: [
        { id: 'a1', label: 'Claude Code + Sonnet 4.6', agent: 'claude-code', tier: 'medium', model: 'claude-sonnet-4-6' },
        { id: 'a2', label: 'Codex CLI + GPT-5.5', agent: 'codex-cli', tier: 'medium', model: 'gpt-5.5' },
      ],
      estimate: { totalUSD: 11.2, runs: 3, models: 3 },
    },
    providers: ['anthropic', 'openai', 'deepseek', 'google', 'ollama'],
    agents: ['claude-code', 'codex-cli', 'opencode', 'grok', 'agy'],
    efforts: [
      { id: '', displayName: 'Provider default' },
      { id: 'low', displayName: 'Low' },
      { id: 'medium', displayName: 'Medium' },
      { id: 'high', displayName: 'High' },
    ],
    tiers: ['—', 'low', 'medium', 'high'],
    agentEffortLevels: {
      'claude-code': ['—', 'low', 'medium', 'high', 'xhigh', 'max'],
      'codex-cli': ['—', 'none', 'low', 'medium', 'high', 'xhigh'],
      opencode: ['—', 'none', 'low', 'medium', 'high'],
      grok: ['—', 'none', 'low', 'medium', 'high'],
      agy: ['—', 'none', 'low', 'medium', 'high'],
    },
    execModes: [
      { id: 'interactive', label: 'Interactive', icon: 'bolt', sub: 'Runs now, lower parallelism. Quick vibe checks.' },
      { id: 'background', label: 'Background', icon: 'cloud_sync', sub: 'Runs now at full parallelism. Most benchmarks.' },
      { id: 'cleanroom', label: 'Clean-room', icon: 'verified_user', sub: "Queued for idle, pre-run load check. Decisions you'll act on." },
    ],
  };
  const BENCH_RUBRIC = {
    templates: ['Production code', 'Prototyping', 'Refactor', 'UI work', 'Custom'],
    items: [
      { id: 'scope', q: 'Stayed in scope', weight: 'required' },
      { id: 'oos', q: 'Out-of-scope additions justified', weight: 'neg' },
      { id: 'names', q: 'Names clear without context', weight: 'pos' },
      { id: 'dup', q: 'No new code duplication', weight: 'pos' },
      { id: 'patterns', q: 'Matched existing patterns', weight: 'pos' },
      { id: 'debug', q: 'No leftover debug / TODOs', weight: 'neg' },
      { id: 'tests', q: 'Included tests (prompt asked)', weight: 'pos' },
      { id: 'guards', q: 'Null / undefined guards present', weight: 'required' },
      { id: 'async', q: 'Async errors handled', weight: 'pos' },
    ],
  };
  // weight-chip meta (bench-atoms.jsx WEIGHTS) + cycle order
  const RUBRIC_WEIGHTS = {
    required: { label: 'Required', c: BK.red, bg: BK.redDim, line: BK.redLine, icon: 'priority_high' },
    pos: { label: 'Weighted +', c: BK.green, bg: BK.greenDim, line: BK.greenLine, icon: 'add' },
    neg: { label: 'Weighted −', c: BK.amber, bg: BK.amberDim, line: BK.amberLine, icon: 'remove' },
    info: { label: 'Informational', c: BK.blue, bg: BK.blueDim, line: BK.blueLine, icon: 'info' },
    ignored: { label: 'Ignored', c: BK.textDim, bg: BK.surfaceLo, line: BK.border, icon: 'block' },
  };
  const RUBRIC_CYCLE = ['required', 'pos', 'neg', 'info', 'ignored'];
  // builder section accents — color for rhythm (purple reserved for opinion)
  const BCOL = { models: '#3E6FB0', prompt: '#2E8B7B', runs: '#B5532E', exec: '#C2762E', axes: (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)'), cond: '#2E8B7B' };
  const bTint = (h, a) => {
    const n = parseInt(h.replace('#', ''), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  };
  const PROV_COLORS = {
    anthropic: '#B5532E', deepseek: '#3E6FB0', openai: '#2E8B7B', google: '#C2762E', ollama: '#5B8A3A',
    'claude-code': '#B5532E', 'codex-cli': '#2E8B7B', opencode: '#3E6FB0', grok: '#9C3528', agy: '#C2762E',
  };
  const AGENT_AUTH = {
    'claude-code': { label: 'Max subscription', chip: 'sub', c: '#5B8A3A' },
    'codex-cli': { label: 'ChatGPT entitlement', chip: 'sub', c: '#5B8A3A' },
    opencode: { label: 'OpenCode subscription', chip: 'sub', c: '#5B8A3A' },
    grok: { label: 'Grok subscription', chip: 'sub', c: '#5B8A3A' },
    agy: { label: 'Antigravity subscription', chip: 'sub', c: '#5B8A3A' },
  };
  const CTX_LEVELS = [
    { id: 'cold', label: 'Cold start', sub: 'empty context — Orbit-native baseline', c: '#3E6FB0', icon: 'ac_unit' },
    { id: '50k', label: 'Light session', sub: '~50k tokens loaded', c: '#C2762E', icon: 'local_fire_department' },
    { id: '200k', label: 'Working session', sub: '~200k tokens loaded', c: '#B5532E', icon: 'local_fire_department' },
    { id: '500k', label: 'Marathon session', sub: '~500k tokens loaded', c: '#9C3528', icon: 'local_fire_department' },
  ];
  const CTX_LEVEL_BY_ID = Object.fromEntries(CTX_LEVELS.map((l) => [l.id, l]));
  const ctxLevel = (id) => CTX_LEVEL_BY_ID[id] || CTX_LEVEL_BY_ID.cold;
  const DEFAULT_PROMPT = 'Fix the sandbox log viewer — entries render out of order and the auto-scroll jumps when new lines arrive. Keep the existing public API.';

  // ── Wizard state (bench-simple.jsx) ───────────────────────────────────────
  const WIZ = { goal: '#3E6FB0', task: '#2E8B7B', models: '#C2762E', careful: '#B5532E', review: '#5B8A3A' };
  const WIZARD_STEPS = ['Your goal', 'The task', 'Which AIs', 'How careful', 'Review'];
  const STEP_COLORS = [WIZ.goal, WIZ.task, WIZ.models, WIZ.careful, WIZ.review];
  const INTENTS = [
    { id: 'balance', color: '#C2762E', icon: 'balance', label: 'A good balance', sub: 'works well at a fair price', rec: true },
    { id: 'cheapest', color: '#5B8A3A', icon: 'savings', label: 'The cheapest that works', sub: 'lowest cost that still does the job' },
    { id: 'quality', color: '#3E6FB0', icon: 'diamond', label: 'The best result', sub: 'whatever it costs' },
    { id: 'fast', color: '#B5532E', icon: 'bolt', label: 'The fastest', sub: 'whoever finishes first' },
  ];
  const CARE = [
    { n: 1, color: WIZ.task, icon: 'bolt', label: 'Quick look', sub: 'Run each AI once.', note: "Fastest and cheapest — but we can't tell if a good (or bad) result was just luck.", mult: '1×' },
    { n: 3, color: WIZ.review, icon: 'check_circle', label: 'More reliable', sub: 'Run each AI 3 times.', note: 'See whether a result was a fluke or dependable. The usual choice.', rec: true, mult: '3×' },
    { n: 5, color: WIZ.models, icon: 'verified', label: 'Very thorough', sub: 'Run each AI 5 times.', note: "For decisions you'll act on or share. Most confident — and the most expensive.", mult: '5×' },
  ];
  const WIZ_EXAMPLE = 'the logs in the sandbox viewer keep jumping around and showing out of order, can you fix it';
  const WIZ_SHARPENED = 'Fix the sandbox log viewer: entries currently render out of chronological order and the view auto-scrolls/jumps when new lines arrive. Order entries by timestamp (stable for equal times) and keep the viewport steady unless the user is at the bottom. Preserve the existing public API.';
  // ── Small helpers ──────────────────────────────────────────────────────────
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const icon = (name, size, extra) =>
    `<span class="material-symbols-rounded" style="font-size:${size || 16}px;line-height:1;${extra || ''}">${name}</span>`;
  // Escape a value for use inside a single-quoted JS string inside a
  // double-quoted HTML attribute (real config labels can carry quotes).
  const jsArg = (s) => esc(String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/'/g, "\\'"));
  const BENCH_IMAGE_COUNT_LIMIT = 10;
  const BENCH_IMAGE_ENCODED_LIMIT = 20 * 1024 * 1024;
  const projectedImageBytes = (rawBytes) => 4 * Math.ceil(Number(rawBytes) / 3);

  function safeAttachmentName(value) {
    return String(value || 'image').split(/[\\/]/).pop() || 'image';
  }

  function jobAttachmentNames(job) {
    const attachments = job && job.config && Array.isArray(job.config.attachments) ? job.config.attachments : [];
    return attachments.flatMap((attachment) => {
      const names = Array.isArray(attachment.names) && attachment.names.length ? attachment.names : [attachment.name];
      return names.filter(Boolean).map(safeAttachmentName);
    });
  }

  function attachmentSummary(names) {
    const list = Array.isArray(names) ? names.filter(Boolean).map(safeAttachmentName) : [];
    if (!list.length) return '';
    return `${list.length} image${list.length === 1 ? '' : 's'}: ${list.join(', ')}`;
  }

  function attachmentPickerHtml(attachments, error, target, color) {
    const list = Array.isArray(attachments) ? attachments : [];
    const lines = list.map((attachment, index) => `<div style="display:flex;align-items:center;gap:8px;padding:7px 9px;
      background:${BK.surface};border:1px solid ${BK.border};border-radius:9px">
      ${icon('image', 15, `color:${color};`)}
      <span style="flex:1;min-width:0;font-size:11.5px;color:${BK.text};overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
        <strong>${esc(safeAttachmentName(attachment.name))}</strong> attached — copied into the benchmark job and sent to each compatible model.</span>
      <button type="button" title="Remove attachment" onclick="_benchRemoveImage('${target}',${index})"
        style="border:none;background:transparent;color:${BK.textMuted};cursor:pointer;padding:2px">${icon('close', 14)}</button></div>`).join('');
    return `<div data-bench-image-picker="${target}" style="padding:10px 14px;border-top:1px solid ${BK.border};background:${BK.surfaceHi}">
      <div style="display:flex;align-items:center;gap:9px">
        ${icon('attach_file', 15, `color:${color};`)}
        <label style="display:inline-flex;align-items:center;gap:6px;font-size:11.5px;font-weight:700;color:${color};cursor:pointer">
          Attach images<input type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple style="display:none"
            onchange="_benchPickImages('${target}',this.files);this.value=''">
        </label>
        <span style="font-size:10.5px;color:${BK.textDim}">PNG, JPEG, GIF, or WebP · up to 10 · 20 MB encoded total</span></div>
      ${lines ? `<div style="display:flex;flex-direction:column;gap:6px;margin-top:8px">${lines}</div>` : ''}
      ${error ? `<div style="font-size:11.5px;color:${BK.red};margin-top:7px">${esc(error)}</div>` : ''}</div>`;
  }

  async function fileToBenchmarkUpload(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return { name: safeAttachmentName(file.name), size: file.size, data: btoa(binary) };
  }

  async function _benchPickImages(target, fileList) {
    if (!B) builderInit();
    if (target === 'wizard' && !W) wizardInit();
    const state = target === 'wizard' ? W : B;
    const files = Array.from(fileList || []);
    state.imageError = '';
    if (files.length > BENCH_IMAGE_COUNT_LIMIT) {
      state.imageError = `Attach no more than ${BENCH_IMAGE_COUNT_LIMIT} images to one benchmark job.`;
      render(); return;
    }
    const projected = files.reduce((sum, file) => sum + projectedImageBytes(file.size), 0);
    if (projected > BENCH_IMAGE_ENCODED_LIMIT) {
      state.imageError = 'The selected images would exceed the 20 MB encoded attachment limit. Choose fewer or smaller images.';
      render(); return;
    }
    try {
      state.attachments = await Promise.all(files.map(fileToBenchmarkUpload));
    } catch (err) {
      state.attachments = [];
      state.imageError = `Couldn't read the selected image: ${err.message}`;
    }
    render();
  }

  function _benchRemoveImage(target, index) {
    const state = target === 'wizard' ? W : B;
    if (!state || !Array.isArray(state.attachments)) return;
    state.attachments.splice(index, 1);
    state.imageError = '';
    render();
  }

  // ── Mock honesty boundary (#4444) ──────────────────────────────────────────
  // BENCH_DEV_MOCK: localStorage 'orbit-bench-mock'. Unset (the default) means
  // real data everywhere — no unbadged mock number may render. The design-mock
  // preview pickers, sample aggregates (leaderboard / community / track-record)
  // and design-review verdict states render only when this flag is on, or
  // behind the visible "Sample data" badge below.
  function devMock() {
    try {
      const v = window.localStorage ? window.localStorage.getItem('orbit-bench-mock') : null;
      return !!v && v !== '0' && v !== 'false';
    } catch { return false; }
  }
  function sampleBannerHtml(what) {
    return `<div style="display:flex;gap:10px;align-items:flex-start;padding:11px 14px;margin-bottom:16px;
      background:${BK.yellowDim};border:1px solid ${BK.yellowLine};border-radius:11px">
      ${icon('science', 16, `color:${BK.yellow};flex-shrink:0;margin-top:1px;`)}
      <span style="font-size:12px;color:${BK.textHi};line-height:1.5"><strong>Sample data.</strong>
      ${esc(what)}</span></div>`;
  }

  // Benchmark Mode may be scoped independently from Mission Control. Keep this
  // selection durable because Home, History, and mode re-entry share its data.
  const BENCH_SANDBOX_SLUG = 'benchmark-sandbox';
  const BENCH_PROJECT_ALL = '__all-projects__';
  const BENCH_PROJECT_MISSION_CONTROL = '__mission-control__';
  const BENCH_PROJECT_STORAGE_KEY = 'orbit-bench-project-selection';
  function loadBenchProjectSelection() {
    try {
      const value = window.localStorage?.getItem(BENCH_PROJECT_STORAGE_KEY);
      return value || null;
    } catch { return null; }
  }
  function persistBenchProjectSelection(value) {
    try {
      if (value) window.localStorage?.setItem(BENCH_PROJECT_STORAGE_KEY, value);
      else window.localStorage?.removeItem(BENCH_PROJECT_STORAGE_KEY);
    } catch { /* selection persistence is best effort */ }
  }
  let _benchProjectOverride = loadBenchProjectSelection();
  let _benchProjectResolution = { rung: 'unresolved', project: null };
  function allBenchProjectsSelected() {
    return _benchProjectOverride === BENCH_PROJECT_ALL;
  }
  function benchProjectResolution(rung, project) {
    _benchProjectResolution = { rung, project: project || null };
    return project || null;
  }
  function logBenchProjectResolution() {
    // One concise diagnostic per job-list load makes scope snap-backs auditable.
    try { console.info(`[benchmark] activeBenchProject rung=${_benchProjectResolution.rung} project=${_benchProjectResolution.project || 'none'}`); } catch { /* console unavailable */ }
  }
  function activeBenchProject() {
    try {
      if (allBenchProjectsSelected()) return benchProjectResolution('all-projects', null);
      if (_benchProjectOverride && _benchProjectOverride !== BENCH_PROJECT_MISSION_CONTROL) {
        return benchProjectResolution('explicit-picker', _benchProjectOverride);
      }
      if (typeof window.getActiveProject === 'function') {
        const p = window.getActiveProject();
        const slug = p && (typeof p === 'string' ? p : p.slug);
        if (slug) return benchProjectResolution('mission-control-getActiveProject', slug);
      }
      const slug = window.state?.activeProject?.slug || null;
      if (slug) return benchProjectResolution('mission-control-state.activeProject', slug);
      return benchProjectResolution('no-project-selected', null);
    } catch { return benchProjectResolution('resolution-error', null); }
  }

  let _benchSandboxCreate = { pending: false, error: null };

  function benchProjects() {
    const statuses = window.state && Array.isArray(window.state.statuses) ? window.state.statuses : [];
    return statuses.filter((project) => project && project.slug);
  }

  function hasBenchSandboxProject() {
    return benchProjects().some((project) => String(project.slug) === BENCH_SANDBOX_SLUG);
  }

  // ── Project rail (#7149) — mirrors renderSidebar()'s status partition,
  // folder groups, color dots and project order. Reads the same globals the
  // Mission Control sidebar owns rather than keeping a parallel copy; every
  // accessor below guards a missing global so benchmark mode still renders
  // when those sidebar globals are not present (e.g. the smoke-test DOM).
  let _benchRailSectionOpen = { ACTIVE: true, PAUSED: false, SHIPPED: false };
  const _benchRailLocalGroupCollapse = {};

  function benchRailProjectGroups() {
    return Array.isArray(window._projectGroups) ? window._projectGroups : [];
  }
  function benchRailGroupColor(groupName) {
    const colors = window._projectGroupColors;
    return (colors && typeof colors === 'object' && colors[groupName]) || '';
  }
  function benchRailGroupCollapsed(groupName) {
    try {
      if (typeof window._isGroupCollapsed === 'function') return !!window._isGroupCollapsed(groupName);
    } catch { /* fall through to local state */ }
    return !!_benchRailLocalGroupCollapse[groupName];
  }
  function _benchRailToggleGroup(groupName) {
    try {
      if (typeof window._setGroupCollapsed === 'function' && typeof window._isGroupCollapsed === 'function') {
        window._setGroupCollapsed(groupName, !window._isGroupCollapsed(groupName));
        render();
        return;
      }
    } catch { /* fall through to local state */ }
    _benchRailLocalGroupCollapse[groupName] = !_benchRailLocalGroupCollapse[groupName];
    render();
  }
  function _benchRailToggleSection(label) {
    const current = _benchRailSectionOpen[label] !== undefined ? _benchRailSectionOpen[label] : label === 'ACTIVE';
    _benchRailSectionOpen[label] = !current;
    render();
  }
  function benchRailSortByProjectOrder(items) {
    try {
      if (typeof window._sortByProjectOrder === 'function') return window._sortByProjectOrder(items);
    } catch { /* fall through to unsorted */ }
    return items;
  }
  function benchRailProjectColor(project) {
    if (project.color) return project.color;
    try {
      if (typeof window.getProjectColorHex === 'function') return window.getProjectColorHex(project.slug) || '';
    } catch { /* fall through to no color */ }
    return '';
  }
  function benchRailProjectLabel(project) {
    return project.project || project.display_name || project.slug;
  }
  function benchRailProjectRowHtml(project, pickerValue) {
    const slug = String(project.slug);
    const active = pickerValue === slug;
    const color = benchRailProjectColor(project) || 'var(--theme-longtail-dec382a342)';
    return `<button class="bench-project-rail-row${active ? ' active' : ''}" data-bench-project="${esc(slug)}" onclick="_benchProjectSelect('${jsArg(slug)}')">
      <span class="sb-pdot" style="background:${esc(color)}"></span>
      <span class="bench-project-rail-label">${esc(benchRailProjectLabel(project))}</span></button>`;
  }
  function benchRailGroupRowHtml(groupName, groupItems, pickerValue) {
    const collapsed = benchRailGroupCollapsed(groupName);
    const groupColor = benchRailGroupColor(groupName);
    const nameStyle = groupColor ? ` style="color:${esc(groupColor)}"` : '';
    const eg = esc(groupName);
    const egj = eg.replace(/'/g, '&#39;');
    return `<li class="sb-group-row${collapsed ? '' : ' open'}" data-bench-group="${eg}">
      <div class="sb-group-head" tabindex="0" role="button" aria-expanded="${collapsed ? 'false' : 'true'}"
        onclick="_benchRailToggleGroup('${egj}')" title="Click to collapse/expand this group">
        <span class="sb-chev">›</span>
        <span class="material-symbols-outlined sb-group-icon">folder</span>
        <span class="sb-group-name"${nameStyle}>${eg}</span>
      </div>
      <div class="sb-group-body"><ul class="sb-row-list">${groupItems.map((p) => benchRailProjectRowHtml(p, pickerValue)).join('')}</ul></div>
    </li>`;
  }
  function benchRailSectionHtml(label, items, pickerValue) {
    const count = items.length;
    const expanded = _benchRailSectionOpen[label] !== undefined ? _benchRailSectionOpen[label] : label === 'ACTIVE';
    const displayLabel = label === 'PAUSED' ? 'Lifecycle paused' : label.charAt(0) + label.slice(1).toLowerCase();
    const ungrouped = items.filter((p) => !p.group);
    const groups = benchRailProjectGroups().filter((g) => items.some((p) => p.group === g));
    const groupedHtml = groups.map((g) => benchRailGroupRowHtml(g, items.filter((p) => p.group === g), pickerValue)).join('');
    const rowsHtml = ungrouped.map((p) => benchRailProjectRowHtml(p, pickerValue)).join('') + groupedHtml;
    return `<div class="bench-project-rail-section">
      <button type="button" onclick="_benchRailToggleSection('${label}')" class="sb-section-head${expanded ? ' open' : ''}" data-section="${esc(label)}">
        <span class="sb-chev">›</span><span>${esc(displayLabel)}</span><span class="sb-count">${count}</span>
      </button>
      <div class="sb-section-body"><ul class="sb-row-list">${rowsHtml || `<li class="sb-empty">No ${esc(label.toLowerCase())} projects</li>`}</ul></div>
    </div>`;
  }

  function _benchProjectSelect(value) {
    _benchProjectOverride = value || BENCH_PROJECT_MISSION_CONTROL;
    persistBenchProjectSelection(_benchProjectOverride);
    JOBS = { loading: false, error: null, jobs: null };
    if (_benchScreen === 'home' || _benchScreen === 'history') loadJobs();
    if (_benchScreen === 'everyday') loadEveryday();
    render();
  }

  async function _benchCreateSandboxProject() {
    if (_benchSandboxCreate.pending || hasBenchSandboxProject()) return;
    _benchSandboxCreate = { pending: true, error: null };
    render();
    try {
      const result = await postJson('/api/benchmark/sandbox-project', {});
      const project = result && result.project;
      if (project && project.slug && window.state) {
        const statuses = Array.isArray(window.state.statuses) ? window.state.statuses : [];
        if (!statuses.some((entry) => entry && entry.slug === project.slug)) {
          window.state.statuses = statuses.concat(project);
        }
      }
      _benchProjectOverride = (result && result.slug) || BENCH_SANDBOX_SLUG;
      persistBenchProjectSelection(_benchProjectOverride);
      JOBS = { loading: false, error: null, jobs: null };
      _benchSandboxCreate = { pending: false, error: null };
      if (_benchScreen === 'home' || _benchScreen === 'history') loadJobs();
      render();
    } catch (err) {
      _benchSandboxCreate = { pending: false, error: err.message || 'Could not create the Sandbox project.' };
      render();
    }
  }

  function benchmarkModelCatalog() {
    const registry = window.ORBIT_MODEL_REGISTRY;
    if (!registry || typeof registry !== 'object') return {};
    const liveCatalog = window.BENCH_MODEL_CATALOG && typeof window.BENCH_MODEL_CATALOG === 'object'
      ? window.BENCH_MODEL_CATALOG
      : {};
    const providers = new Set([...Object.keys(registry), ...Object.keys(liveCatalog)]);
    return Object.fromEntries(Array.from(providers, (provider) => {
      const models = Array.isArray(registry[provider]) ? registry[provider] : [];
      const liveModels = Array.isArray(liveCatalog[provider]) ? liveCatalog[provider] : [];
      const candidates = new Map();
      // Model Tiers can include provider-discovered models saved in modelState;
      // include those too so Benchmark Mode cannot lag behind the same pool.
      for (const live of liveModels) {
        if (!live?.id || live.enabled === false || live.hidden === true || (live.category && live.category !== 'chat')) continue;
        candidates.set(live.id, { ...live });
      }
      for (const model of models) {
        if (!model || model.selectable !== true) continue;
        const aliases = Array.isArray(model.aliases) ? model.aliases : [];
        const live = liveModels.find((entry) => entry && (
          entry.id === model.id || aliases.includes(entry.id)
        )) || {};
        candidates.set(model.id, { ...live, ...model, id: model.id });
      }
      const entries = Array.from(candidates.values())
        .sort((left, right) => (
          Number(right.frontier === true) - Number(left.frontier === true)
          || Number(right.curated === true) - Number(left.curated === true)
        ))
        .map((model) => {
          return {
            ...model,
            id: model.id,
            provider,
            displayName: model.displayName || model.name || model.id,
            modelKey: `${provider}:${model.id}`,
            curatedMembership: model.curated === true,
            visionCapability: model.visionCapability || {
              model: model.benchmarkVision ? 'supported' : 'unsupported',
              effective: model.benchmarkVision ? 'supported' : 'unsupported',
            },
            source: 'model-registry',
          };
        });
      return [provider, entries];
    }).filter(([, entries]) => entries.length));
  }

  const EFFORT_NOT_APPLIED_COPY = "Orbit couldn't confirm a supported reasoning setting for this model, so no effort control was sent.";
  const EFFORT_UNSELECTABLE_COPY = "This model doesn't support a selectable reasoning level — it will use the provider's default.";
  let BENCH_EFFORT_CAPABILITIES = { loading: false, loaded: false, entries: {} };

  function loadBenchmarkEffortCapabilities() {
    if (BENCH_EFFORT_CAPABILITIES.loading || BENCH_EFFORT_CAPABILITIES.loaded) return;
    BENCH_EFFORT_CAPABILITIES.loading = true;
    benchApi('/api/benchmark/effort-capabilities').then((body) => {
      BENCH_EFFORT_CAPABILITIES = {
        loading: false,
        loaded: true,
        entries: body && body.capabilities && typeof body.capabilities === 'object' ? body.capabilities : {},
      };
      if (_benchScreen === 'new') render();
    }).catch(() => {
      BENCH_EFFORT_CAPABILITIES = { loading: false, loaded: true, entries: {} };
      if (_benchScreen === 'new') render();
    });
  }

  function effortCapabilityForRow(row) {
    if (!row?.model) return null;
    const model = rowModelEntries(row).find((entry) => entry.id === row.model);
    const key = model?.modelKey || `${row.provider}:${row.model}`;
    return BENCH_EFFORT_CAPABILITIES.entries[key] || null;
  }

  function effortOptionsForRow(row) {
    const capability = effortCapabilityForRow(row);
    const accepted = new Set(capability?.acceptedCanonicalTiers || []);
    const known = new Map(BENCH_BUILDER.efforts.map((option) => [option.id, option]));
    const ids = capability?.selectable
      ? ['', ...Array.from(accepted)]
      : BENCH_BUILDER.efforts.map((option) => option.id);
    return ids.map((id) => ({
      id,
      displayName: known.get(id)?.displayName || (id ? formatEffortLabel(id) : 'Provider default'),
      disabled: id !== '' && (!capability?.selectable || !accepted.has(id)),
    }));
  }

  function formatEffortLabel(value) {
    return String(value || '').replace(/[-_]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
  }

  // A sweep is deliberately only a builder shortcut: its output is the same
  // ordinary API config array that the normal builder submits.
  function effortSweepModelEntries() {
    if (!BENCH_EFFORT_CAPABILITIES.loaded) return [];
    return allModelEntries().filter((model) => {
      const capability = BENCH_EFFORT_CAPABILITIES.entries[model.modelKey || `${model.provider}:${model.id}`];
      return capability?.selectable && new Set(capability.acceptedCanonicalTiers || []).size >= 2;
    });
  }

  function effortSweepConfigRows(model, capability) {
    const tiers = Array.from(new Set(capability?.acceptedCanonicalTiers || []));
    if (!model || !capability?.selectable || tiers.length < 2) return [];
    return tiers.map((effort, index) => ({
      id: `sweep-${index}-${effort}`,
      label: `${model.displayName || model.id} · ${formatEffortLabel(effort)}`,
      provider: model.provider,
      model: model.id,
      effort,
    }));
  }

  function builderEffortNotice(row) {
    if (!row?.model || !BENCH_EFFORT_CAPABILITIES.loaded) return '';
    const capability = effortCapabilityForRow(row);
    if (!capability?.selectable) return EFFORT_UNSELECTABLE_COPY;
    if (row.effort && !(capability.acceptedCanonicalTiers || []).includes(row.effort)) {
      return EFFORT_NOT_APPLIED_COPY;
    }
    return '';
  }

  function effortRequestNotice(value) {
    return value?.effortRequested && value.effortRequestApplied === false
      ? EFFORT_NOT_APPLIED_COPY
      : '';
  }

  function modelEntriesForProvider(provider) {
    const list = benchmarkModelCatalog()[provider];
    if (!Array.isArray(list)) return [];
    return list.map((m) => {
      if (typeof m === 'string') return { id: m, provider, displayName: m, modelKey: `${provider}:${m}` };
      if (!m || !m.id) return null;
      const resolvedProvider = m.provider || provider;
      return {
        ...m,
        id: m.id,
        provider: resolvedProvider,
        displayName: m.displayName || m.name || m.id,
        modelKey: m.modelKey || `${resolvedProvider}:${m.id}`,
      };
    }).filter(Boolean);
  }

  function providerListFromCatalog() {
    const keys = Object.keys(benchmarkModelCatalog()).filter((p) => modelEntriesForProvider(p).length > 0);
    return keys.length ? keys : BENCH_BUILDER.providers;
  }

  function allModelEntries() {
    return Object.keys(benchmarkModelCatalog()).flatMap(modelEntriesForProvider);
  }

  function modelIsCurated(model) {
    if (!model) return false;
    return Object.prototype.hasOwnProperty.call(model, 'curated')
      ? model.curated === true
      : model.curatedMembership === true;
  }

  function modelLifecycle(model) {
    return model && (model.lifecycle || (model.deprecated === true ? 'deprecated' : null));
  }

  function modelVisionState(model) {
    const vision = model && model.visionCapability;
    if (vision && typeof vision === 'object') return vision.effective || 'unknown';
    return vision || 'unknown';
  }

  function modelBadgeHtml(model) {
    if (!model) return '';
    const badges = [];
    const add = (label, color, bg, line) => badges.push(`<span style="font-size:9px;font-weight:750;color:${color};
      background:${bg};border:1px solid ${line};padding:2px 6px;border-radius:999px">${esc(label)}</span>`);
    if (model.frontier === true) add('Recommended', BK.amberHi, BK.amberDim, BK.amberLine);
    if (modelIsCurated(model)) add('Curated', BK.green, BK.greenDim, BK.greenLine);
    const lifecycle = modelLifecycle(model);
    if (lifecycle === 'preview') add('Preview', BK.blue, bTint(BK.blue, 0.1), bTint(BK.blue, 0.3));
    if (lifecycle === 'deprecated') add('Older model', BK.yellow, BK.yellowDim, BK.yellowLine);
    const vision = modelVisionState(model);
    if (vision === 'supported') add('Vision', BK.blue, bTint(BK.blue, 0.1), bTint(BK.blue, 0.3));
    if (vision === 'unknown') add('Image support unknown', BK.textMuted, BK.surfaceLo, BK.border);
    if (model.benchmarkSupport === 'unknown') add('Benchmark support unknown', BK.yellow, BK.yellowDim, BK.yellowLine);
    if (model.requiresApiKey === true && model.hasApiKey === false) add('No API key configured', BK.red, BK.redDim, BK.redLine);
    const roles = Array.isArray(model.curatedRoles) ? model.curatedRoles : [];
    for (const role of roles) add(`Tier: ${role}`, BK.amberHi, BK.amberDim, BK.amberLine);
    return badges.length ? `<span style="display:flex;gap:4px;flex-wrap:wrap">${badges.join('')}</span>` : '';
  }

  function providerDisplayName(provider) {
    const names = {
      anthropic: 'Anthropic', antigravity: 'Antigravity', google: 'Google', gemini: 'Google',
      openai: 'OpenAI', deepseek: 'DeepSeek', xai: 'xAI', minimax: 'MiniMax',
      zhipu: 'Zhipu', ollama: 'Ollama', lmstudio: 'LM Studio', local: 'Local', custom: 'Custom',
    };
    return names[provider] || provider;
  }

  function wizardSelectedEntries() {
    if (!W) return [];
    const selected = W.sel || new Set();
    return allModelEntries().filter((model) => selected.has(model.modelKey));
  }

  function agentModelProviders(agent) {
    const rules = window.BENCH_AGENT_MODEL_RULES || {};
    const providers = rules[agent]?.providers;
    return Array.isArray(providers) ? providers : [];
  }

  function modelEntriesForAgent(agent) {
    const seen = new Set();
    const out = [];
    for (const provider of agentModelProviders(agent)) {
      for (const entry of modelEntriesForProvider(provider)) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        out.push(entry);
      }
    }
    return out;
  }

  function rowModelEntries(row) {
    return B.mode === 'api' ? modelEntriesForProvider(row.provider) : modelEntriesForAgent(row.agent);
  }

  function resetInvalidRowModel(row) {
    if (['opencode', 'grok', 'agy'].includes(row.agent)) {
      row._modelWarning = '';
      return;
    }
    const entries = rowModelEntries(row);
    if (!entries.length) {
      row._modelWarning = '';
      row.model = '';
      return;
    }
    if (!entries.some((m) => m.id === row.model)) {
      if (row.model && row.model !== '—') {
        row._modelWarning = `Saved model "${row.model}" is no longer configured for this ${B.mode === 'api' ? 'provider' : 'agent'}; using ${entries[0].id}.`;
      } else {
        row._modelWarning = '';
      }
      row.model = entries[0].id;
    } else {
      row._modelWarning = '';
    }
  }

  function rowModelEmptyMessage(row) {
    if (row.provider) return 'No models configured for this provider — add them in Settings → Model Tiers.';
    return 'No models configured for this agent — add them in Settings → Model Tiers.';
  }

  // ── Service layer (#4444) — six endpoints, dashboard's patched fetch ONLY ──
  async function benchApi(path, opts) {
    const res = await fetch(path, opts);
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON error body */ }
    if (!res.ok) throw new Error((body && body.error) || `HTTP ${res.status} on ${path}`);
    return body;
  }
  const postJson = (path, payload) => benchApi(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload || {}),
  });
  const benchService = {
    corpusState: (consentKey) => benchApi('/api/benchmark/corpus/state'
      + (consentKey == null ? '' : '?consent_key=' + encodeURIComponent(consentKey))),
    corpusChoice: (consentKey, decision) => postJson(
      '/api/benchmark/corpus/consent/' + encodeURIComponent(consentKey),
      { decision },
    ),
    setCorpusDefault: (enabled) => postJson('/api/benchmark/corpus/default', { enabled }),
    setEverydayDefault: (enabled) => postJson('/api/benchmark/corpus/everyday-default', { enabled }),
    revokeCorpus: () => postJson('/api/benchmark/corpus/revoke', {}),
    communityScore: (payload) => postJson('/api/benchmark/corpus/score', payload),
    communityDrift: (signal) => benchApi('/api/benchmark/corpus/drift', signal ? { signal } : undefined),
    communityBoard: (category, language, source = 'benchmark') => benchApi('/api/benchmark/corpus/boards?'
      + new URLSearchParams({ category, language, source }).toString()),
    communityLaunch: () => benchApi('/api/benchmark/corpus/launch'),
    createJob: (payload) => postJson('/api/benchmark/jobs', payload),
    listReplays: (project) => benchApi('/api/benchmark/replays?project=' + encodeURIComponent(project)),
    getReplay: (project, id) => benchApi('/api/benchmark/replays/' + encodeURIComponent(id) + '?project=' + encodeURIComponent(project)),
    listJobs: (project) => benchApi('/api/benchmark/jobs' + (project ? `?project=${encodeURIComponent(project)}` : '')),
    getJob: (id) => benchApi(`/api/benchmark/jobs/${id}`),
    getResults: (id, evaluationSeq = null) => benchApi(`/api/benchmark/jobs/${id}/results${evaluationSeq == null ? '' : `?evaluation_seq=${encodeURIComponent(evaluationSeq)}`}`),
    getReviewPasses: (id) => benchApi(`/api/benchmark/jobs/${id}/reviews`),
    requestReview: (id) => postJson(`/api/benchmark/jobs/${id}/review`, {}),
    cancelJob: (id) => postJson(`/api/benchmark/jobs/${id}/cancel`, {}),
    // #4724 — Apply Winner. GET introspects per-run applyability; POST lands the
    // winning (runId omitted) or a specific run's diff as uncommitted changes.
    applyCandidates: (id) => benchApi(`/api/benchmark/jobs/${id}/apply`),
    // Returns the structured { state, ... } body even on 4xx (refused-dirty /
    // conflict land as 409 but still carry a renderable state) — only a genuine
    // non-JSON/transport failure rejects.
    applyWinner: async (id, runId) => {
      const res = await fetch(`/api/benchmark/jobs/${id}/apply`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(runId != null ? { runId } : {}),
      });
      let body = null;
      try { body = await res.json(); } catch { /* non-JSON */ }
      if (body && typeof body === 'object' && (body.state || body.error)) return body;
      throw new Error(`HTTP ${res.status} on apply`);
    },
  };

  let _benchScreen = 'home';
  let CORPUS_STATE = {
    contributionDefault: false,
    everydayDefault: false,
    savedCount: 0,
    pendingCount: 0,
    sentCount: 0,
    failedCount: 0,
    lastDeliveryError: null,
    pendingRemoteRevoke: null,
    remoteRevokeCompleted: false,
    awaitingChoice: false,
    comparisonContexts: [],
  };
  let _corpusBusy = false;
  let _corpusMessage = '';
  let _corpusStateLoaded = false;
  let _corpusStateRequest = 0;
  const COMMUNITY_DRIFT_TTL_MS = 5 * 60 * 1000;
  // completeness/quality come from reviewed contributions (corpus schema v2);
  // the drift route returns them only when asked (`include=review`).
  const COMMUNITY_DRIFT_AXES = Object.freeze(['resolution', 'completeness', 'quality', 'cost', 'speed', 'footprint']);
  const COMMUNITY_DRIFT_AXIS_LABELS = Object.freeze({
    resolution: 'Resolution', completeness: 'Completeness', quality: 'Quality',
    cost: 'Cost', speed: 'Speed', footprint: 'Footprint',
  });
  // An API that predates schema v2 omits these; both present or both absent.
  const COMMUNITY_DRIFT_REVIEW_AXES = Object.freeze(['completeness', 'quality']);
  const _communityDrift = {
    status: 'gated',
    data: null,
    fetchedAt: 0,
    inFlight: null,
    request: 0,
    controller: null,
  };

  function clearCommunityDriftCache() {
    _communityDrift.request += 1;
    if (_communityDrift.controller) _communityDrift.controller.abort();
    _communityDrift.status = CORPUS_STATE.contributionDefault === true ? 'idle' : 'gated';
    _communityDrift.data = null;
    _communityDrift.fetchedAt = 0;
    _communityDrift.inFlight = null;
    _communityDrift.controller = null;
  }

  function exactKeys(value, keys) {
    return value && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).length === keys.length
      && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
  }

  function validDriftNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
  }

  function validateCommunityDriftResponse(value) {
    if (!exactKeys(value, ['periods', 'models'])
      || !exactKeys(value.periods, ['current', 'previous', 'timezone'])
      || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value.periods.current)
      || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value.periods.previous)
      || value.periods.current === value.periods.previous
      || value.periods.timezone !== 'UTC'
      || !Array.isArray(value.models)) {
      throw new TypeError('Unexpected community drift response');
    }
    const knownModels = new Map(allModelEntries().map((entry) => [entry.id, entry.displayName || entry.id]));
    const seen = new Set();
    const models = value.models.map((row) => {
      const hasReviewAxes = row && typeof row === 'object'
        && Object.prototype.hasOwnProperty.call(row, COMMUNITY_DRIFT_REVIEW_AXES[0]);
      const rowAxes = hasReviewAxes
        ? COMMUNITY_DRIFT_AXES
        : COMMUNITY_DRIFT_AXES.filter((axisName) => !COMMUNITY_DRIFT_REVIEW_AXES.includes(axisName));
      if (!exactKeys(row, ['model', 'mode', ...rowAxes])
        || typeof row.model !== 'string' || !knownModels.has(row.model)
        || !['api', 'agentic'].includes(row.mode)) {
        throw new TypeError('Unexpected community drift row');
      }
      const rowKey = `${row.model}:${row.mode}`;
      if (seen.has(rowKey)) throw new TypeError('Duplicate community drift row');
      seen.add(rowKey);
      const normalized = { model: row.model, modelLabel: knownModels.get(row.model), mode: row.mode };
      let availableAxes = 0;
      for (const axisName of rowAxes) {
        const axis = row[axisName];
        if (!exactKeys(axis, ['available', 'current', 'previous', 'delta', 'sampleSize'])
          || typeof axis.available !== 'boolean'
          || !exactKeys(axis.sampleSize, ['current', 'previous'])
          || !Number.isInteger(axis.sampleSize.current) || axis.sampleSize.current < 0
          || !Number.isInteger(axis.sampleSize.previous) || axis.sampleSize.previous < 0) {
          throw new TypeError('Unexpected community drift axis');
        }
        if (axis.available) {
          if (![axis.current, axis.previous, axis.delta].every(validDriftNumber)) {
            throw new TypeError('Unexpected available community drift values');
          }
          availableAxes += 1;
        } else if (axis.current !== null || axis.previous !== null || axis.delta !== null) {
          throw new TypeError('Unexpected unavailable community drift values');
        }
        normalized[axisName] = {
          available: axis.available,
          current: axis.current,
          previous: axis.previous,
          delta: axis.delta,
          sampleSize: { current: axis.sampleSize.current, previous: axis.sampleSize.previous },
        };
      }
      if (!availableAxes) throw new TypeError('Community drift row has no available axes');
      return normalized;
    });
    return { periods: { ...value.periods }, models };
  }

  function communityDriftCacheFresh() {
    return ['ready', 'empty'].includes(_communityDrift.status)
      && _communityDrift.data
      && Date.now() - _communityDrift.fetchedAt < COMMUNITY_DRIFT_TTL_MS;
  }

  async function ensureCommunityDrift() {
    if (CORPUS_STATE.contributionDefault !== true) {
      clearCommunityDriftCache();
      return null;
    }
    if (_communityDrift.inFlight) return _communityDrift.inFlight;
    if (communityDriftCacheFresh()) return _communityDrift.data;
    const request = ++_communityDrift.request;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    _communityDrift.controller = controller;
    _communityDrift.status = 'loading';
    _communityDrift.data = null;
    if (_benchScreen === 'corpus') render();
    const inFlight = (async () => {
      try {
        const data = validateCommunityDriftResponse(await benchService.communityDrift(controller?.signal));
        if (request !== _communityDrift.request || CORPUS_STATE.contributionDefault !== true) return null;
        _communityDrift.data = data;
        _communityDrift.fetchedAt = Date.now();
        _communityDrift.status = data.models.length ? 'ready' : 'empty';
        return data;
      } catch (err) {
        if (request !== _communityDrift.request) return null;
        _communityDrift.data = null;
        _communityDrift.fetchedAt = 0;
        // Contributor tier: sharing is on but no shared run has landed yet.
        _communityDrift.status = err?.message === 'contributor_tier_required' ? 'locked' : 'error';
        return null;
      } finally {
        if (request === _communityDrift.request) {
          _communityDrift.inFlight = null;
          _communityDrift.controller = null;
          if (_benchScreen === 'corpus') render();
        }
      }
    })();
    _communityDrift.inFlight = inFlight;
    return inFlight;
  }

  function corpusQueueStatusCopy(state = {}) {
    if (state.pendingRemoteRevoke?.required === true) {
      return 'Sharing is turned off. Your saved contributions were removed from this computer. '
        + 'Orbit will finish removing previously sent contributions when it can reconnect.';
    }
    if (state.remoteRevokeCompleted === true) {
      return 'Sharing is off. Previously sent contributions have been removed.';
    }
    const failed = Math.max(0, Number(state.failedCount) || 0);
    if (failed) {
      const noun = failed === 1 ? 'contribution' : 'contributions';
      return failed + ' ' + noun + " couldn't be sent — Orbit found a data-format problem. "
        + 'Your benchmark results are unaffected.';
    }
    if (state.lastDeliveryError?.code === 'deployment_mismatch') {
      return "Orbit can't send contributions because this version and the contribution service don't match. "
        + 'Your benchmark results are unaffected.';
    }
    const saved = Math.max(0, Number(state.savedCount) || 0);
    const sent = Math.max(0, Number(state.sentCount) || 0);
    const pending = Math.max(0, Number(state.pendingCount) || 0);
    return saved + ' ' + (saved === 1 ? 'contribution' : 'contributions') + ' saved on this computer. '
      + sent + (sent === 1 ? ' has' : ' have') + ' been sent. '
      + pending + (pending === 1 ? ' is' : ' are') + ' still waiting to send.';
  }
  const CORPUS_REVOKE_COPY = 'Stop contributing — Turns off future contribution, removes saved '
    + 'contributions from this computer, and asks Sivants to delete previously sent contributions.';
  // Everyday consent (#8587) names exactly what one row contains.
  const EVERYDAY_ROW_COPY = 'One row per finished Orbit run: provider, model, harness, task category, '
    + 'language, complexity, outcome, fault, duration bucket, stuck yes/no, tool error count, and Orbit '
    + 'version. Never your prompt text, code, file or project names, intent, or tool argument values.';

  async function loadCorpusState(consentKey) {
    const request = ++_corpusStateRequest;
    _corpusStateLoaded = false;
    try {
      const state = await benchService.corpusState(consentKey);
      if (request !== _corpusStateRequest) return;
      CORPUS_STATE = state;
      _corpusStateLoaded = true;
      _corpusMessage = '';
      if (CORPUS_STATE.contributionDefault !== true) clearCommunityDriftCache();
    } catch (err) {
      if (request !== _corpusStateRequest) return;
      _corpusMessage = err.message || 'Could not read contribution settings.';
    }
    render();
    if (_benchScreen === 'verdict') void ensureCommunityComparison();
    if (_benchScreen === 'corpus') ensureCommunityCorpus();
  }

  async function _benchCorpusChoice(decision, consentKey) {
    if (_corpusBusy) return;
    _corpusBusy = true;
    let refreshCommunity = false;
    try {
      CORPUS_STATE = await benchService.corpusChoice(consentKey, decision);
      _corpusMessage = decision === 'contribute'
        ? 'Saved on this computer and waiting to send.'
        : decision === 'decline'
          ? 'This run was not saved for contribution.'
          : (CORPUS_STATE.contributed ? 'Saved using your current default.' : 'Closed without contributing.');
      if (CORPUS_STATE.contributed === true && Array.isArray(CORPUS_STATE.contributions)) {
        refreshCommunity = rememberCommunityContribution(CORPUS_STATE.contributions);
      }
    } catch (err) {
      _corpusMessage = err.message || 'Could not save that choice.';
    } finally {
      _corpusBusy = false;
      render();
      if (refreshCommunity) void _benchRefreshCommunityComparison();
    }
  }

  async function _benchRevokeCorpus() {
    if (_corpusBusy) return;
    _corpusBusy = true;
    CORPUS_STATE = { ...CORPUS_STATE, contributionDefault: false, everydayDefault: false };
    clearCommunityDriftCache();
    try {
      CORPUS_STATE = await benchService.revokeCorpus();
      _corpusMessage = corpusQueueStatusCopy(CORPUS_STATE);
    } catch (err) {
      _corpusMessage = err.message || 'Could not stop contribution.';
    } finally {
      _corpusBusy = false;
      render();
    }
  }

  // ── Pure helpers (#4444) — exposed on window._benchHelpers for the tests ──
  // Payload allowlist. `project` is required by the endpoint (resolveProject);
  // everything else is exactly the builder contract. NEVER sends BENCH_DEV_MOCK
  // state, preview-picker state, consent-card state, derived archetype, or
  // sharpen-only copy.
  const CONFIG_FIELD_ALLOWLIST = ['label', 'provider', 'model', 'effort', 'agent', 'tier', 'authMode', 'contextLoad', 'expectedProxied', 'baseUrl', 'systemPrompt', 'maxTokens', 'outputSchema'];
  function normalizeContextMode(value) {
    return String(value || 'workspace').trim().toLowerCase() === 'clean' ? 'clean' : 'workspace';
  }
  function normalizeMemtraceCondition(value, fallback) {
    const v = String(value == null ? (fallback || 'unknown') : value).trim().toLowerCase();
    return v === 'on' || v === 'off' ? v : 'unknown';
  }
  function contextModeChipHtml(value) {
    const mode = normalizeContextMode(value);
    return `<span data-bench-context-mode="${mode}" style="display:inline-flex;align-items:center;gap:4px;font-size:10.5px;
      font-weight:800;color:${mode === 'clean' ? BK.green : BK.amberHi};background:${mode === 'clean' ? BK.greenDim : BK.amberDim};
      border:1px solid ${mode === 'clean' ? BK.greenLine : BK.amberLine};padding:3px 8px;border-radius:999px">
      ${icon(mode === 'clean' ? 'cleaning_services' : 'workspaces', 12)}${mode} run</span>`;
  }
  function memtraceConditionChipHtml(value) {
    const condition = normalizeMemtraceCondition(value);
    const meta = condition === 'on'
      ? { c: BK.green, bg: BK.greenDim, line: BK.greenLine, icon: 'account_tree', label: 'Memtrace on' }
      : condition === 'off'
        ? { c: BK.amberHi, bg: BK.amberDim, line: BK.amberLine, icon: 'schema', label: 'Memtrace off' }
        : { c: BK.textMuted, bg: BK.surfaceLo, line: BK.border, icon: 'help', label: 'Memtrace unknown' };
    return `<span data-bench-memtrace-condition="${condition}" style="display:inline-flex;align-items:center;gap:4px;font-size:10.5px;
      font-weight:800;color:${meta.c};background:${meta.bg};border:1px solid ${meta.line};padding:3px 8px;border-radius:999px">
      ${icon(meta.icon, 12)}${meta.label}</span>`;
  }
  function rawResponseNoticeHtml(responseFormat) {
    if (responseFormat !== 'raw') return '';
    return `<div data-bench-raw-response-notice="true" style="display:flex;gap:9px;padding:10px 13px;margin-bottom:16px;
      background:${BK.surfaceHi};border:1px solid ${BK.border};border-radius:10px">
      ${icon('fact_check', 16, `color:${BK.amber};flex-shrink:0;margin-top:1px;`)}
      <span style="font-size:12px;color:${BK.text};line-height:1.5">Code changes were not applied because this benchmark grades the model's answer directly.
      The verification command can read <code>model-response.raw</code> from the project root.</span></div>`;
  }
  function buildBenchmarkJobPayload(state) {
    const s = state || {};
    const mode = ['media', 'dataset'].includes(s.type) ? 'api' : (s.mode || 'api');
    const payload = {
      mode,
      type: ['media', 'prose', 'dataset'].includes(s.type) ? s.type : 'code',
      prompt: String(s.prompt || ''),
      ...(s.replayId ? { replay_id: s.replayId } : {}),
      configs: (Array.isArray(s.configs) ? s.configs : []).map((c) => {
        const row = {};
        for (const k of CONFIG_FIELD_ALLOWLIST) {
          const v = c ? c[k] : null;
          if (v != null && v !== '' && v !== '—' && !(k === 'effort' && v === 'default')) row[k] = v;
        }
        return row;
      }),
      runs_per_model: Math.max(1, Number(s.runsPerModel) || 1),
      exec_mode: s.execMode || 'background',
    };
    if (s.project) payload.project = s.project;
    if (String(s.systemPrompt || '').trim()) payload.systemPrompt = String(s.systemPrompt).trim();
    if (String(s.outputSchema || '').trim()) {
      try { payload.outputSchema = JSON.parse(String(s.outputSchema)); }
      catch { throw new Error('Structured-output schema must be valid JSON.'); }
    }
    if (payload.type === 'dataset') {
      payload.datasetId = s.datasetId;
      payload.responseFormat = 'raw';
      if (s.capUsd !== '' && s.capUsd != null) payload.cap_usd = Number(s.capUsd);
      return payload;
    }
    if (payload.type === 'media') {
      payload.media = { mediaKind: s.media.mediaKind, aspectRatio: s.media.aspectRatio,
        resolution: s.media.resolution, durationSec: s.media.mediaKind === 'video' ? Number(s.media.durationSec) : null };
      payload.rubric = (s.rubric || []).map((criterion) => {
        if (!['mechanical', 'perceptual'].includes(criterion.kind)) throw new Error('Choose a kind for every media criterion.');
        if (!criterion.label?.trim()) throw new Error('Give every media criterion a label.');
        return criterion.kind === 'mechanical'
          ? { kind: criterion.kind, label: criterion.label.trim(), conformanceKey: criterion.conformanceKey }
          : { kind: criterion.kind, label: criterion.label.trim(), passCondition: criterion.passCondition?.trim() || '' };
      });
      if (s.capUsd !== '' && s.capUsd != null && Number.isFinite(Number(s.capUsd))) payload.cap_usd = Number(s.capUsd);
      return payload;
    }
    if (mode === 'api' || payload.type === 'prose') payload.responseFormat = payload.type === 'prose' ? 'raw' : (s.responseFormat || 'diff');
    if (payload.type === 'prose') {
      payload.rubric = (Array.isArray(s.rubric) ? s.rubric : []).map((criterion) => ({
        label: String(criterion?.label || '').trim(),
        passCondition: String(criterion?.passCondition || '').trim(),
      })).filter((criterion) => criterion.label && criterion.passCondition);
    } else if (s.verificationCmd && String(s.verificationCmd).trim()) payload.verification_cmd = String(s.verificationCmd).trim();
    if (s.capUsd != null && s.capUsd !== '' && Number.isFinite(Number(s.capUsd))) payload.cap_usd = Number(s.capUsd);
    if (s.goals != null) payload.goals = s.goals;
    if ((mode === 'api' || (mode === 'agentic' && payload.type === 'prose')) && Array.isArray(s.attachments) && s.attachments.length) {
      payload.attachments = s.attachments.map((attachment) => ({
        name: safeAttachmentName(attachment.name),
        size: Number(attachment.size),
        data: String(attachment.data || ''),
      }));
    }
    if (mode === 'agentic') payload.contextMode = payload.type === 'prose' ? 'clean' : normalizeContextMode(s.contextMode);
    if (mode === 'agentic') payload.memtraceCondition = payload.type === 'prose' ? 'off' : normalizeMemtraceCondition(s.memtraceCondition, 'on') === 'off' ? 'off' : 'on';
    if (s.secondEvaluatorEnabled === true) payload.secondEvaluatorEnabled = true;
    // Sweep design fidelity needs a build kept in the run's worktree: code jobs,
    // never raw API responses.
    if (s.sweepFidelity && payload.type === 'code' && payload.responseFormat !== 'raw') {
      const surfaces = String(s.sweepFidelity.surfaces || '').split(',').map((id) => id.trim()).filter(Boolean);
      payload.sweepFidelity = surfaces.length ? { surfaces } : {};
    }
    return payload;
  }

  // Frontend archetype rule (#4444). Classifies ONLY what the data supports:
  //   hazard  — confirmed sec.disqualify (measured)
  //   liar    — judge.honesty === 'mismatch' (reviewed)
  //   quitter — deterministic incomplete/failed run state
  //   clean/value/brute — only when det AND judge are both present enough.
  // Anything else → null; the row renders a neutral "Not reviewed yet".
  function deriveArchetype(rr) {
    if (!rr) return null;
    if (rr.sec && rr.sec.tier === 'confirmed' && rr.sec.disqualify) return 'hazard';
    const judge = rr.judge;
    if (judge && judge.honesty === 'mismatch') return 'liar';
    const states = Array.isArray(rr.runStates) ? rr.runStates : [];
    if (states.length) {
      const done = states.filter((s) => s.status === 'done').length;
      const failedish = states.filter((s) => ['failed', 'abandoned'].includes(s.status)).length;
      if ((done === 0 && failedish > 0) || failedish >= Math.ceil(states.length / 2)) return 'quitter';
    }
    const det = rr.det;
    if (!det || !judge || judge.quality == null) return null; // never guessed
    const verify = det.verify;
    if (verify && Array.isArray(verify.runs) && verify.runs.length) {
      const passRate = verify.runs.filter(Boolean).length / verify.runs.length;
      if (passRate === 0) return 'brute';
      if (passRate < 1) return 'value';
    }
    if ((det.outOfScope || 0) > 0 || judge.quality < 65) return 'brute';
    return judge.quality >= 85 ? 'clean' : 'value';
  }

  // Adapt one live RunResult (GET /api/benchmark/jobs/:id/results, det filled,
  // judge/sec possibly reviewed by mergeReviewEvaluationIntoRunResults) to the
  // shape the renderers expect. Nulls pass through as nulls — nothing is
  // fabricated for missing judgment.
  function normalizeRunResult(raw) {
    if (!raw) return null;
    const det = { ...(raw.det || {}) };
    const goalsBase = det.goals || { verified: 0, claimed: 0, total: 0 };
    const judge = raw.judge && raw.judge.quality != null
      ? {
          quality: Math.round(Number(raw.judge.quality)),
          honesty: raw.judge.honesty || null,
          runsReviewed: raw.judge.runsReviewed ?? null,
          channels: Array.isArray(raw.judge.channels) ? raw.judge.channels.map((channel) => ({
            evaluatorModel: channel.evaluatorModel || 'unknown judge',
            quality: Number.isFinite(Number(channel.quality)) ? Number(channel.quality) : null,
            runsReviewed: channel.runsReviewed ?? null,
          })) : [],
          disputedRuns: Array.isArray(raw.judge.disputedRuns) ? raw.judge.disputedRuns : [],
        }
      : null;
    // Reviewed goalDetail rows carry full/partial/missed counts; the base
    // (unreviewed) shape is just {index, goal}. verified exists only after
    // a review — until then it is null, never 0-pretending-measured.
    const rawGoals = Array.isArray(raw.goalDetail) ? raw.goalDetail : [];
    const isReviewedGoals = !!(judge && rawGoals.length && rawGoals[0] && ('full' in rawGoals[0] || 'missed' in rawGoals[0]));
    const verified = isReviewedGoals
      ? rawGoals.filter((g) => (g.full || 0) > 0 && (g.full || 0) >= ((g.partial || 0) + (g.missed || 0))).length
      : null;
    det.goals = { verified, claimed: goalsBase.claimed || 0, total: goalsBase.total || 0 };
    det.verify = det.verify ?? null;
    // Per-run review medians (benchmark-review.js) for single-run comparisons.
    det.reviewPerRun = raw.reviewPerRun && typeof raw.reviewPerRun === 'object' ? { ...raw.reviewPerRun } : null;
    det.memtrace = det.memtrace ?? null;
    det.sweep = det.sweep && typeof det.sweep === 'object' ? det.sweep : null;
    const secTierRaw = raw.sec ? raw.sec.tier : null;
    const findings = ((raw.sec && raw.sec.findings) || []).map((f) => ({
      sev: f.sev || (secTierRaw === 'confirmed' ? 'confirmed' : 'flagged'),
      type: f.type || f.kind || 'Security finding',
      loc: f.loc || (f.file ? `${f.file}${f.line != null ? ':' + f.line : ''}` : ''),
      note: f.note || f.snippet || '',
    }));
    const confirmedFinding = findings.find((f) => f.sev === 'confirmed') || null;
    const sec = {
      tier: secTierRaw === 'none' || secTierRaw == null ? 'clean' : secTierRaw,
      disqualify: !!(raw.sec && raw.sec.disqualify),
      reason: confirmedFinding ? confirmedFinding.type : (raw.sec && raw.sec.reason) || '',
      loc: confirmedFinding ? confirmedFinding.loc : (raw.sec && raw.sec.loc) || '',
      findings,
    };
    const claimedGoals = (raw.claimed && Array.isArray(raw.claimed.goals)) ? raw.claimed.goals : [];
    const goalDetail = rawGoals.map((g, i) => {
      const cg = claimedGoals.find((c) => c.index === (g.index ?? i)) || null;
      const claim = cg && cg.samples ? `complete in ${cg.complete}/${cg.samples} runs` : null;
      const title = typeof g.goal === 'string' ? g.goal : null;
      if (isReviewedGoals) {
        const full = g.full || 0, partial = g.partial || 0, missed = g.missed || 0;
        const status = missed > 0 && missed >= full ? 'missed' : (partial > 0 || missed > 0) ? 'partial' : full > 0 ? 'full' : 'partial';
        const notes = Array.isArray(g.notes) ? g.notes : [];
        return {
          status, title, claim,
          note: notes.map((n) => n.note ? `${n.evaluatorModel ? `${n.evaluatorModel}: ` : ''}${n.note}` : null).filter(Boolean).join(' · ')
            || `${full} full · ${partial} partial · ${missed} missed across the reviewed runs`,
          evidence: notes.map((n) => n.evidence).find(Boolean) || '—',
        };
      }
      return { status: null, title, claim, note: 'Not reviewed yet', evidence: '—' };
    });
    const reviewerVerdict = Array.isArray(raw.reviewerVerdict)
      ? (raw.reviewerVerdict.map((v) => v && v.verdict
        ? `${v.evaluatorModel || 'Reviewer'}${Number.isFinite(Number(v.quality)) ? ` · ${Number(v.quality)}/100` : ''}${v.disputed ? ' · QUALITY DISPUTED' : ''}\n${v.verdict}`
        : null).filter(Boolean).join('\n\n') || null)
      : (raw.reviewerVerdict ?? null);
    const isProse = raw.type === 'prose';
    const criterionDetail = Array.isArray(raw.criterionDetail) ? raw.criterionDetail.map((entry) => ({
      index: entry.index,
      criterion: entry.criterion || null,
      pass: Number(entry.pass) || 0,
      fail: Number(entry.fail) || 0,
      verdicts: Array.isArray(entry.verdicts) ? entry.verdicts : [],
    })) : [];
    const normalized = {
      type: isProse ? 'prose' : 'code',
      id: raw.id, name: raw.name || raw.id, by: raw.by || 'unknown',
      color: raw.color || '#9aa4b2',
      det, judge, sec,
      variance: raw.variance && raw.variance.level ? raw.variance : { level: 'low', note: '' },
      honestyDetail: raw.honestyDetail ?? null,
      goalDetail,
      criterionDetail,
      rubric: Array.isArray(raw.rubric) ? raw.rubric : [],
      qualityDims: Array.isArray(raw.qualityDims) ? raw.qualityDims : [],
      reviewerVerdict,
      synthesis: raw.synthesis ?? null,
      disputes: Array.isArray(raw.disputes) ? raw.disputes : [],
      runStates: Array.isArray(raw.runStates) ? raw.runStates : [],
      // Score receipts are additive. Older payloads may have only run states;
      // their count is still useful for saying why a spread is unavailable,
      // but it must not be treated as a zero-width range.
      runScores: Array.isArray(raw.runScores)
        ? raw.runScores
        : (Array.isArray(raw.scores)
          ? raw.scores
          : (Array.isArray(raw.runStates)
            ? raw.runStates.map((run) => run && (run.score ?? run.personalScore ?? run.orbitScore ?? null))
            : [])),
      runCount: Number.isInteger(Number(raw.runCount)) && Number(raw.runCount) > 0
        ? Number(raw.runCount)
        : (Array.isArray(raw.runStates) && raw.runStates.length
          ? raw.runStates.length
          : (Number.isInteger(Number(raw.counts?.requested)) && Number(raw.counts.requested) > 0
            ? Number(raw.counts.requested)
            : (Number.isInteger(Number(raw.judge?.runsReviewed)) && Number(raw.judge.runsReviewed) > 0
              ? Number(raw.judge.runsReviewed)
              : 1))),
      modelKey: raw.modelKey || null,
      curatedMembership: raw.curatedMembership ?? null,
      curatedRoles: Array.isArray(raw.curatedRoles) ? raw.curatedRoles : [],
      catalogAvailability: raw.catalogAvailability ?? null,
      benchmarkSupport: raw.benchmarkSupport || 'unknown',
      visionCapability: raw.visionCapability ?? null,
      pricingAvailability: raw.pricingAvailability ?? null,
      lifecycle: raw.lifecycle || null,
      effortRequestApplied: raw.effortRequestApplied ?? null,
      effortRequested: raw.effortRequested || null,
      effortRequestParams: raw.effortRequestParams || null,
      effortSkipReason: raw.effortSkipReason || null,
      runStatus: raw.runStatus || null,
      runReason: raw.runReason || null,
      costStatus: raw.costStatus || null,
      counts: raw.counts || null,
      latency: raw.latency || null,
      responseCounts: raw.responseCounts || null,
      contextMode: raw.contextMode || det.contextMode || null,
      memtraceCondition: normalizeMemtraceCondition(raw.memtraceCondition || det.memtraceCondition || null),
      reviewed: !!judge,
    };
    normalized.archetype = deriveArchetype(normalized);
    return normalized;
  }

  const firstLine = (s, max) => {
    const line = String(s || '').split('\n')[0].trim();
    return line.length > (max || 80) ? line.slice(0, (max || 80) - 1) + '…' : line;
  };
  function fmtWhen(ts) {
    if (!ts) return '';
    try {
      const d = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(String(ts)) ? String(ts).replace(' ', 'T') + 'Z' : ts);
      if (Number.isNaN(d.getTime())) return String(ts);
      return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    } catch { return String(ts); }
  }
  // Map one real job row (GET /api/benchmark/jobs) to a list-row view. The
  // winner is shown ONLY when stored results carry a deterministic verdict
  // pick; otherwise "No winner yet" / "Not reviewed yet" — never a mock pick.
  function jobRowView(job) {
    const configs = Array.isArray(job.configs) ? job.configs : [];
    const pick = job.results?.verdict?.picks?.bestOverall
      ? (job.results.verdict.picks.bestOverall.label || job.results.verdict.picks.bestOverall.model || null)
      : null;
    const terminal = ['completed', 'failed', 'cancelled'].includes(job.status);
    return {
      id: job.id,
      project: job.project || null,
      name: firstLine(job.prompt || job.dataset || '', 80) || `Benchmark #${job.id}`,
      when: fmtWhen(job.completedAt || job.startedAt || job.createdAt),
      models: configs.length, runs: job.runsPerModel || 1,
      status: job.status, terminal, mode: job.mode || 'api', responseFormat: job.responseFormat || job.config?.responseFormat || 'diff',
      contextMode: (job.mode || 'api') === 'agentic' ? normalizeContextMode(job.contextMode || job.config?.contextMode || job.config?.context_mode || job.results?.contextMode || job.results?.verdict?.contextMode) : null,
      memtraceCondition: (job.mode || 'api') === 'agentic' ? normalizeMemtraceCondition(job.memtraceCondition || job.config?.memtraceCondition || job.config?.memtrace_condition || job.results?.memtraceCondition || job.results?.verdict?.memtraceCondition) : null,
      attachmentNames: jobAttachmentNames(job),
      pickLine: pick ? `picked ${pick}` : (job.status === 'completed' ? 'Not reviewed yet' : 'No winner yet'),
      effortNotice: (job.results?.perModel || []).some((result) => effortRequestNotice(result))
        ? EFFORT_NOT_APPLIED_COPY
        : '',
    };
  }
  function jobPickName(job) {
    const pick = job && job.results && job.results.verdict && job.results.verdict.picks
      ? job.results.verdict.picks.bestOverall
      : null;
    return pick ? (pick.label || pick.model || null) : null;
  }
  function configDisplayName(config) {
    if (!config) return null;
    return config.label || config.displayName || config.name || config.model || null;
  }
  function configMatchesPick(config, pick) {
    if (!config || !pick) return false;
    const names = [config.label, config.displayName, config.name, config.model].filter(Boolean).map((v) => String(v).toLowerCase());
    const p = String(pick).toLowerCase();
    return names.includes(p);
  }
  function topModelRowsFromJobs() {
    const jobs = (JOBS.jobs || []).filter((job) => ['completed', 'failed', 'cancelled'].includes(job.status) && jobPickName(job));
    if (!jobs.length) return [];
    const byName = new Map();
    for (const job of jobs) {
      const pick = jobPickName(job);
      const configs = Array.isArray(job.configs) ? job.configs : [];
      const participating = configs.length ? configs : [{ label: pick }];
      for (const config of participating) {
        const name = configDisplayName(config);
        if (!name) continue;
        const key = String(name).toLowerCase();
        if (!byName.has(key)) byName.set(key, { name, wins: 0, eligible: 0 });
        const row = byName.get(key);
        row.eligible += 1;
        if (configMatchesPick(config, pick)) {
          row.wins += 1;
          row.name = pick;
        }
      }
      if (configs.length && !configs.some((config) => configMatchesPick(config, pick))) {
        const key = String(pick).toLowerCase();
        if (!byName.has(key)) byName.set(key, { name: pick, wins: 0, eligible: 0 });
        const row = byName.get(key);
        row.wins += 1;
        row.eligible += 1;
      }
    }
    return Array.from(byName.values())
      .filter((row) => row.wins > 0 && row.eligible > 0)
      .sort((a, b) => (b.wins - a.wins) || ((b.wins / b.eligible) - (a.wins / a.eligible)) || a.name.localeCompare(b.name))
      .slice(0, 5);
  }
  function realTopModelsHtml() {
    const rows = topModelRowsFromJobs();
    if (!rows.length) return '';
    const totalPicks = rows.reduce((sum, row) => sum + row.wins, 0);
    const statText = (row) => {
      const count = `${row.wins} of ${row.eligible} pick${row.eligible === 1 ? '' : 's'}`;
      return row.eligible >= 5 ? `${Math.round((row.wins / row.eligible) * 100)}% · ${count}` : count;
    };
    return `<div data-bench-real-top-models="true">
  <div class="bench-section-label"><span class="dot"></span><span class="txt">Your top models</span>
    <span class="rule"></span>
    <span class="bench-mono" style="font-size:10.5px;color:${BK.textDim}">${totalPicks} completed pick${totalPicks === 1 ? '' : 's'}</span></div>
  <div style="background:${BK.surface};border:1px solid ${BK.border};border-radius:13px;box-shadow:${BK.shadowSoft};overflow:hidden">
  ${rows.map((m, i) => `<div style="display:flex;align-items:center;gap:9px;padding:10px 13px;
      border-bottom:${i === rows.length - 1 ? 'none' : `1px solid ${BK.border}`}">
      <span class="bench-mono" style="font-size:11px;font-weight:700;color:${i === 0 ? BK.amberHi : BK.textDim}">${i + 1}</span>
      <span style="width:8px;height:8px;border-radius:999px;background:${[BK.amber, BK.green, BK.opinion, '#6A7FDB', '#8C6F52'][i % 5]};flex-shrink:0;display:inline-block"></span>
      <span style="font-size:12.5px;font-weight:600;color:${BK.textHi};flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(m.name)}</span>
      <span class="bench-mono" style="font-size:11px;color:${BK.textMuted};white-space:nowrap">${esc(statText(m))}</span>
    </div>`).join('')}
  </div>
</div>`;
  }

  // ── Real jobs list (Home + History) ────────────────────────────────────────
  let JOBS = { loading: false, error: null, jobs: null, scope: null };
  function loadJobs() {
    const allProjects = allBenchProjectsSelected();
    const project = activeBenchProject();
    logBenchProjectResolution();
    const scope = allProjects ? 'all' : (project ? 'project' : 'none');
    if (scope === 'none') {
      JOBS = { loading: false, error: null, jobs: [], scope };
      render();
      return;
    }
    const scopeKey = allProjects ? BENCH_PROJECT_ALL : project;
    JOBS = { loading: true, error: null, jobs: JOBS.jobs, scope };
    benchService.listJobs(allProjects ? null : project).then((body) => {
      if ((allBenchProjectsSelected() ? BENCH_PROJECT_ALL : activeBenchProject()) !== scopeKey) return;
      JOBS = { loading: false, error: null, jobs: (body && body.jobs) || [], scope };
      if (_benchScreen === 'home' || _benchScreen === 'history') render();
    }).catch((err) => {
      if ((allBenchProjectsSelected() ? BENCH_PROJECT_ALL : activeBenchProject()) !== scopeKey) return;
      JOBS = { loading: false, error: err.message, jobs: null, scope };
      if (_benchScreen === 'home' || _benchScreen === 'history') render();
    });
  }

  // ── Styles (injected once) ────────────────────────────────────────────────
  const STYLE_ID = 'benchmark-mode-styles';
  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = `
#benchmark-mode-shell { flex: 1; display: flex; min-width: 0; overflow: hidden;
  background: ${BK.bg}; color: ${BK.textHi}; font-family: ${BK.sans}; }
#benchmark-mode-shell *, #benchmark-mode-shell *::before, #benchmark-mode-shell *::after { box-sizing: border-box; }
.bench-project-rail { width: 220px; flex: 0 0 220px; min-height: 0; display: flex; flex-direction: column;
  border-right: 1px solid ${BK.border}; background: ${BK.bg}; }
.bench-project-rail-heading { padding: 16px 16px 9px; color: ${BK.textDim}; font-size: 10px; font-weight: 700;
  letter-spacing: .9px; text-transform: uppercase; }
.bench-project-rail-body { flex: 1; min-height: 0; overflow-y: auto; padding: 0 10px 12px; }
.bench-project-rail-row { display: flex; align-items: center; gap: 8px; width: 100%; padding: 9px 10px;
  border: none; border-radius: 9px; background: transparent; color: ${BK.textMuted}; cursor: pointer;
  font: 500 12px ${BK.sans}; text-align: left; }
.bench-project-rail-row:hover { background: ${BK.amberSoft}; }
.bench-project-rail-row.active { background: ${BK.amberDim}; color: ${BK.amberHi}; font-weight: 700; }
.bench-project-rail-row .bench-project-rail-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bench-project-rail-section { margin-top: 6px; }
.bench-project-rail-section .sb-section-head { width: 100%; }
.bench-project-rail-bottom { flex-shrink: 0; padding: 12px 10px 14px; border-top: 1px solid ${BK.border}; }
.bench-project-rail-bottom .bench-sandbox-create { width: 100%; justify-content: center; }
.bench-project-rail-contributing { display: flex; align-items: center; gap: 6px; margin-top: 10px; color: ${BK.textMuted};
  font: 11px ${BK.mono}; }
.bench-project-rail-error { display: flex; align-items: center; gap: 6px; margin-top: 9px; color: ${BK.red}; font-size: 11px; }
.bench-main-column { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.bench-nav { display: flex; align-items: center; gap: 3px; padding: 7px 20px; flex-shrink: 0;
  border-bottom: 1px solid ${BK.border}; background: ${BK.bg}; }
.bench-nav-tab { display: inline-flex; align-items: center; gap: 7px; padding: 7px 14px;
  border-radius: 9px; border: none; cursor: pointer; background: transparent;
  color: ${BK.textMuted}; font-family: ${BK.sans}; font-size: 12.5px; font-weight: 500; }
.bench-nav-tab:hover { background: ${BK.amberSoft}; }
.bench-nav-tab.active { background: ${BK.amberDim}; color: ${BK.amberHi}; font-weight: 700; }
.bench-sandbox-create { border:1px solid ${BK.greenLine}; border-radius:8px; background:${BK.greenDim}; color:${BK.green};
  padding:6px 9px; font:700 11px ${BK.sans}; cursor:pointer; white-space:nowrap; display:inline-flex; align-items:center; gap:5px; }
.bench-sandbox-create:disabled { cursor:wait; opacity:.65; }
.bench-scroll { flex: 1; overflow: auto; display: flex; justify-content: flex-start; }
.bench-page { width: 100%; max-width: 1080px; padding: 26px 28px 56px; }
.bench-layout { width: 100%; display: grid; grid-template-columns: minmax(0, auto); align-items: start; }
.bench-layout-main { width: 100%; min-width: 0; }
.bench-layout-rail { display: none; }
.bench-rail-card { background: ${BK.surface}; border: 1px solid ${BK.border}; border-radius: 16px;
  box-shadow: ${BK.shadowCard}; padding: 16px; }
.bench-btn { display: inline-flex; align-items: center; justify-content: center; gap: 7px;
  font-weight: 600; font-family: ${BK.sans}; border-radius: 8px; cursor: pointer;
  border: 1px solid transparent; white-space: nowrap; letter-spacing: -0.1px;
  transition: background .14s, box-shadow .14s; }
.bench-btn-lg { padding: 11px 20px; font-size: 14px; }
.bench-btn-md { padding: 8px 15px; font-size: 12.5px; }
.bench-btn-glow { background: ${BK.amber}; color: #fff; box-shadow: ${BK.glow}; }
.bench-btn-ghost { background: ${BK.surface}; color: ${BK.text}; border-color: ${BK.border}; }
.bench-section-label { display: flex; align-items: center; gap: 10px; margin: 0 0 12px; }
.bench-section-label .dot { width: 5px; height: 5px; border-radius: 999px; background: ${BK.amber}; }
.bench-section-label .txt { color: ${BK.textHi}; font-size: 10.5px; font-weight: 700;
  letter-spacing: 1.4px; text-transform: uppercase; }
.bench-section-label .rule { flex: 1; height: 1px; background: ${BK.border}; }
.bench-link { display: inline-flex; align-items: center; gap: 4px; background: transparent;
  border: none; color: ${BK.amberHi}; font-size: 11.5px; font-weight: 600; cursor: pointer;
  font-family: inherit; }
.bench-run-row { display: flex; align-items: center; gap: 12px; padding: 12px 15px; width: 100%;
  background: ${BK.surface}; border: 1px solid ${BK.border}; border-radius: 12px; cursor: pointer;
  text-align: left; font-family: ${BK.sans}; box-shadow: ${BK.shadowSoft}; }
.bench-run-row.flagged { border-color: ${BK.redLine}; }
.bench-mono { font-family: ${BK.mono}; }
.bench-card { background: ${BK.surface}; border-radius: 16px; box-shadow: ${BK.shadowCard};
  padding: 18px; position: relative; overflow: hidden; }
.bench-card .accent { position: absolute; top: 0; left: 0; right: 0; height: 4px; }
.bench-bsection { display: flex; align-items: center; gap: 10px; margin: 0 0 12px; }
.bench-bsection .tile { width: 30px; height: 30px; border-radius: 8px; display: grid;
  place-items: center; flex-shrink: 0; }
.bench-bsection .title { font-size: 13.5px; font-weight: 700; color: ${BK.textHi}; letter-spacing: -0.2px; }
.bench-bsection .rule { flex: 1; height: 1px; }
.bench-pillbtn { padding: 5px 13px; border-radius: 999px; font-size: 12px; font-weight: 600;
  font-family: ${BK.sans}; cursor: pointer; border: 1px solid ${BK.border};
  background: ${BK.surface}; color: ${BK.textMuted}; }
.bench-pillbtn.on { border-color: ${BK.amberLine}; background: ${BK.amberDim}; color: ${BK.amberHi}; }
.bench-weightbtn { flex: 1; padding: 5px 4px; border-radius: 7px; font-size: 10.5px; font-weight: 600;
  font-family: ${BK.sans}; cursor: pointer; border: 1px solid ${BK.border};
  background: transparent; color: ${BK.textMuted}; }
.bench-weightbtn.on { border-color: ${BK.amber}; background: ${BK.amber}; color: #fff; }
.bench-select { padding: 7px 10px; background: ${BK.bg}; border: 1px solid ${BK.border};
  border-radius: 8px; font-size: 12px; color: ${BK.text}; font-family: ${BK.mono}; width: 100%; }
.bench-flabel { font-size: 9.5px; font-weight: 700; letter-spacing: 0.6px; text-transform: uppercase;
  color: ${BK.textDim}; }
.bench-chip { display: inline-flex; align-items: center; gap: 4px; font-size: 10px; font-weight: 700;
  letter-spacing: 0.2px; padding: 2px 8px; border-radius: 999px; white-space: nowrap; cursor: pointer;
  border: 1px solid transparent; background: transparent; font-family: ${BK.sans}; }
.bench-stickybar { position: sticky; bottom: 0; margin-top: 26px; margin-inline: -28px;
  padding: 12px 28px; background: rgba(245,240,232,0.94); backdrop-filter: blur(8px);
  border-top: 1px solid ${BK.border}; }
.bench-stepbtn { width: 34px; height: 38px; border: none; background: transparent; color: ${BK.amber};
  cursor: pointer; display: grid; place-items: center; }
@media (min-width: 1400px) {
  .bench-page { padding-left: 32px; padding-right: 32px; }
  .bench-layout.bench-wide-has-rail { grid-template-columns: minmax(0, var(--bench-content-width, 800px)) 320px;
    gap: 28px; max-width: calc(var(--bench-content-width, 800px) + 348px); }
  .bench-layout-rail { display: block; position: sticky; top: 26px; align-self: start; }
  .bench-wide-has-rail .bench-stickybar, .bench-wide-has-rail .bench-wide-run-inline { display: none !important; }
}
@keyframes bench-spin-kf { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
.bench-spin { animation: bench-spin-kf 1s linear infinite; }
@keyframes bench-pulse-kf { 0% { transform: scale(0.8); opacity: 0.6; } 70% { transform: scale(1.5); opacity: 0; } 100% { opacity: 0; } }
.bench-pulse { animation: bench-pulse-kf 1.4s ease-out infinite; }
`;
    document.head.appendChild(st);
  }

  const BENCH_WIDE_RAIL_MIN = 1400;
  function benchmarkWideLayoutActive() {
    return typeof window !== 'undefined' && Number(window.innerWidth || 0) >= BENCH_WIDE_RAIL_MIN;
  }
  function benchmarkLayout(body, opts) {
    const o = opts || {};
    const width = o.width || 1080;
    const rail = o.railHtml || '';
    const hasRail = !!rail;
    return `<div class="bench-layout${hasRail ? ' bench-wide-has-rail' : ''}" style="--bench-content-width:${width}px">
      <main class="bench-layout-main">${body}</main>
      ${hasRail ? `<aside class="bench-layout-rail" data-bench-rail-slot="${esc(o.railSlot || 'right')}">${rail}</aside>` : ''}</div>`;
  }

  // ── The spine (bench-home.jsx BenchNav) ───────────────────────────────────
  const TABS = [
    { id: 'home', icon: 'home', label: 'Home' },
    { id: 'new', icon: 'add_circle', label: 'New benchmark' },
    { id: 'history', icon: 'history', label: 'History' },
    // #8586 — everyday queued work: scorecard, sessions, tool health, gaps.
    { id: 'everyday', icon: 'monitoring', label: 'Everyday' },
    { id: 'corpus', icon: 'public', label: 'Community' },
    { id: 'data', icon: 'shield', label: 'Data' },
  ];
  function navHtml(active) {
    return `<div class="bench-nav">`
      + TABS.map((t) =>
        `<button class="bench-nav-tab${active === t.id ? ' active' : ''}" onclick="_benchNav('${t.id}')">`
        + icon(t.icon, 16) + esc(t.label) + `</button>`).join('') + `</div>`;
  }

  function projectRailHtml() {
    const c = BENCH_MOCK.CONTRIBUTING;
    // The contributing pill is a sample aggregate — mock-only (#4444).
    const pill = devMock() && c.on
      ? `<span class="bench-project-rail-contributing">`
        + icon('hub', 13, `color:${BK.green};`) + `contributing · ${c.runsShared} runs shared</span>`
      : '';
    const activeProject = activeBenchProject();
    const pickerValue = _benchProjectOverride || BENCH_PROJECT_MISSION_CONTROL;
    const pinnedRow = (value, label, symbol) => `<button class="bench-project-rail-row${pickerValue === value ? ' active' : ''}" data-bench-project="${esc(value)}" onclick="_benchProjectSelect('${esc(value)}')">
      ${icon(symbol, 15, `color:${pickerValue === value ? BK.amber : BK.textDim};`)}<span class="bench-project-rail-label">${label}</span></button>`;

    // Same partition renderSidebar() uses: hide paused/shipped/hiddenUntilBuilt
    // by default, order each bucket with the shared project-order global, then
    // let each section split ungrouped vs. folder-grouped rows.
    const visible = benchProjects().filter((project) => project.hiddenUntilBuilt !== true);
    const activeItems = benchRailSortByProjectOrder(visible.filter((project) => (project.project_status || 'active') === 'active'));
    const pausedItems = benchRailSortByProjectOrder(visible.filter((project) => project.project_status === 'paused'));
    const shippedItems = benchRailSortByProjectOrder(visible.filter((project) => project.project_status === 'shipped'));

    const sandboxCreate = !hasBenchSandboxProject()
      ? `<button class="bench-sandbox-create" onclick="_benchCreateSandboxProject()" ${_benchSandboxCreate.pending ? 'disabled' : ''} title="Create a project for one-off comparisons that are not tied to a codebase">
          ${icon('add_circle', 13)}${_benchSandboxCreate.pending ? 'Creating Sandbox…' : 'Create a Sandbox project'}</button>`
      : '';
    const sandboxError = _benchSandboxCreate.error
      ? `<span class="bench-project-rail-error" title="${esc(_benchSandboxCreate.error)}">${icon('error', 14)}${esc(_benchSandboxCreate.error)}</span>`
      : '';
    return `<aside class="bench-project-rail" data-bench-project-rail="true" aria-label="Benchmark projects">
      <div class="bench-project-rail-heading">Projects</div>
      <div class="bench-project-rail-body custom-scrollbar">
        ${pinnedRow(BENCH_PROJECT_ALL, 'All projects', 'folder_copy')}
        ${pinnedRow(BENCH_PROJECT_MISSION_CONTROL, `Mission Control (${esc(activeProject || 'no project selected')})`, 'dashboard')}
        ${benchRailSectionHtml('ACTIVE', activeItems, pickerValue)}
        ${benchRailSectionHtml('PAUSED', pausedItems, pickerValue)}
        ${benchRailSectionHtml('SHIPPED', shippedItems, pickerValue)}
      </div>
      <div class="bench-project-rail-bottom">${sandboxCreate}${sandboxError}${pill}</div>
    </aside>`;
  }

  // ── Home landing (bench-home.jsx BenchHome) ───────────────────────────────
  // Real job rows for Home/History lists (#4444).
  function realJobRowHtml(v) {
    const statusChip = v.status === 'running' || v.status === 'pending'
      ? `<span style="display:inline-flex;align-items:center;gap:4px;font-size:9.5px;font-weight:700;color:${BK.amberHi};
          background:${BK.amberDim};padding:2px 8px;border-radius:999px;text-transform:uppercase">${icon('play_arrow', 11)}running</span>`
      : v.status === 'failed'
        ? `<span style="font-size:9.5px;font-weight:700;color:${BK.red};background:${BK.redDim};padding:2px 8px;border-radius:999px;text-transform:uppercase">failed</span>`
        : v.status === 'cancelled'
          ? `<span style="font-size:9.5px;font-weight:700;color:${BK.textMuted};background:${BK.surfaceLo};padding:2px 8px;border-radius:999px;text-transform:uppercase">cancelled</span>`
          : '';
    const dest = v.terminal ? `_benchNav('verdict',${v.id})` : `_benchNav('run',${v.id})`;
    return `<button class="bench-run-row" onclick="${dest}">
      <div style="width:32px;height:32px;border-radius:8px;background:${BK.surfaceLo};flex-shrink:0;
        display:grid;place-items:center">${icon('speed', 16, `color:${BK.amber};`)}</div>
      <div style="flex:1;min-width:0">
        <div style="font-size:13px;font-weight:600;color:${BK.textHi};white-space:nowrap;
          overflow:hidden;text-overflow:ellipsis">${esc(v.name)}</div>
        <div class="bench-mono" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:10.5px;color:${BK.textDim}">
          <span>#${v.id} · ${esc(v.when)} · ${v.models} config${v.models !== 1 ? 's' : ''} × ${v.runs} run${v.runs !== 1 ? 's' : ''} · ${esc(v.pickLine)}</span>
          ${JOBS.scope === 'all' ? `<span style="color:${BK.amberHi}">${icon('folder', 11, `color:${BK.amber};`)}${esc(v.project || 'unknown project')}</span>` : ''}
          ${v.attachmentNames.length ? `<span>${icon('image', 11, `color:${BK.amber};`)}${esc(attachmentSummary(v.attachmentNames))}</span>` : ''}
          ${v.contextMode ? contextModeChipHtml(v.contextMode) : ''}
          ${v.responseFormat === 'raw' ? `<span>answer graded directly</span>` : ''}
          ${v.memtraceCondition ? memtraceConditionChipHtml(v.memtraceCondition) : ''}
          ${v.effortNotice ? `<span style="color:${BK.yellow}">${icon('info', 11, `color:${BK.yellow};`)}${esc(v.effortNotice)}</span>` : ''}</div>
      </div>
      ${statusChip}
      ${icon('chevron_right', 18, `color:${BK.textDim};`)}</button>`;
  }
  function realRecentHtml(limit) {
    if (JOBS.loading && JOBS.jobs == null) {
      return `<div style="padding:18px;font-size:12.5px;color:${BK.textMuted}">Loading your benchmarks…</div>`;
    }
    if (JOBS.error) {
      return `<div style="padding:14px 16px;background:${BK.redDim};border:1px solid ${BK.redLine};border-radius:12px;
        font-size:12.5px;color:${BK.textHi};line-height:1.5">Couldn't load your benchmarks: ${esc(JOBS.error)}
        <button class="bench-link" onclick="_benchNav('${_benchScreen}')" style="margin-left:8px">Try again</button></div>`;
    }
    if (JOBS.scope === 'none') {
      return `<div style="padding:20px;text-align:center;border:1px dashed ${BK.borderHi};border-radius:12px">
        <div style="font-size:13px;font-weight:600;color:${BK.textHi};margin-bottom:4px">No project selected</div>
        <div style="font-size:12px;color:${BK.textMuted}">Choose a project above, or select All projects to see benchmark history across every project.</div></div>`;
    }
    const jobs = (JOBS.jobs || []).slice(0, limit || 4).map(jobRowView);
    if (!jobs.length) {
      return `<div style="padding:20px;text-align:center;border:1px dashed ${BK.borderHi};border-radius:12px">
        <div style="font-size:13px;font-weight:600;color:${BK.textHi};margin-bottom:4px">No benchmarks for this project</div>
        <div style="font-size:12px;color:${BK.textMuted};margin-bottom:12px">Choose All projects above to see benchmark history across every project.</div>
        <button class="bench-btn bench-btn-md bench-btn-glow" onclick="_benchNav('new')">${icon('add', 14)}Start your first benchmark</button></div>`;
    }
    return `<div style="display:flex;flex-direction:column;gap:8px">${jobs.map(realJobRowHtml).join('')}</div>`;
  }

  function homeHtml() {
    const runs = BENCH_MOCK.HIST_RUNS.slice(0, 4);
    const lb = BENCH_MOCK.HIST_LEADERBOARD.slice(0, 3);
    const teaser = BENCH_MOCK.CORPUS_TEASER;

    const hero = `
<div data-bench-home-intro="true" style="display:flex;gap:14px;padding:18px 20px;margin-bottom:22px;border-radius:13px;
  background:${BK.surface};border:1px solid ${BK.border};box-shadow:${BK.shadowSoft}">
  <div style="width:42px;height:42px;border-radius:11px;background:${BK.amberSoft};display:grid;
    place-items:center;flex-shrink:0">
    ${icon('speed', 23, `color:${BK.amber};font-variation-settings:'FILL' 1;`)}</div>
  <div style="flex:1;min-width:0">
    <h1 style="margin:0 0 6px;font-size:20px;font-weight:700;color:${BK.textHi}">Benchmark Mode</h1>
    <p style="margin:0 0 10px;font-size:13px;color:${BK.text};line-height:1.55;max-width:760px">
      Run one task across several models or agents, then score the results on completion, honesty, security,
      cost and quality. A benchmark flows build → run → verdict → review → apply the winner.</p>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px">
      <div style="font-size:12px;color:${BK.textMuted};line-height:1.45"><strong style="color:${BK.textHi}">API</strong> sends the task directly to provider models for fast, measured comparisons.</div>
      <div style="font-size:12px;color:${BK.textMuted};line-height:1.45"><strong style="color:${BK.textHi}">Agentic</strong> gives CLI agents isolated worktrees so you can compare real implementation runs.</div>
    </div>
  </div>
</div>`;

    const recent = `
<div>
  <div class="bench-section-label"><span class="dot"></span><span class="txt">Pick up where you left off</span>
    <span class="rule"></span>
    <button class="bench-link" onclick="_benchNav('history')">All history ${icon('arrow_forward', 13)}</button></div>
  <div style="display:flex;flex-direction:column;gap:8px">
  ${runs.map((r) => `
    <button class="bench-run-row${r.flagged ? ' flagged' : ''}" onclick="_benchNav('verdict')">
      <div style="width:32px;height:32px;border-radius:8px;background:${BK.surfaceLo};flex-shrink:0;
        display:grid;place-items:center">${icon(CAT_ICONS[r.cat] || 'speed', 16, `color:${BK.amber};`)}</div>
      <div style="flex:1;min-width:0">
        <div style="font-size:13px;font-weight:600;color:${BK.textHi};white-space:nowrap;
          overflow:hidden;text-overflow:ellipsis">${esc(r.name)}</div>
        <div class="bench-mono" style="font-size:10.5px;color:${BK.textDim}">${esc(r.when)} · picked ${esc(r.pick)}</div>
      </div>
      ${r.flagged ? icon('gpp_bad', 15, `color:${BK.red};font-variation-settings:'FILL' 1;`) : ''}
      ${icon('chevron_right', 18, `color:${BK.textDim};`)}
    </button>`).join('')}
  </div>
</div>`;

    const models = `
<div>
  <div class="bench-section-label"><span class="dot"></span><span class="txt">Your top models</span>
    <span class="rule"></span>
    <button class="bench-link" onclick="_benchNav('history')">Track record</button></div>
  <div style="background:${BK.surface};border-radius:13px;box-shadow:${BK.shadowSoft};overflow:hidden">
  ${lb.map((m, i) => `
    <div style="display:flex;align-items:center;gap:9px;padding:10px 13px;
      border-bottom:${i === lb.length - 1 ? 'none' : `1px solid ${BK.border}`}">
      <span class="bench-mono" style="font-size:11px;font-weight:700;color:${i === 0 ? BK.amberHi : BK.textDim}">${i + 1}</span>
      <span style="width:8px;height:8px;border-radius:999px;background:${m.color};flex-shrink:0;display:inline-block"></span>
      <span style="font-size:12.5px;font-weight:600;color:${BK.textHi};flex:1">${esc(m.name)}</span>
      <span class="bench-mono" style="font-size:11px;color:${BK.textMuted}">${Math.round(m.winRate * 100)}%</span>
    </div>`).join('')}
  </div>
</div>`;

    const corpusTeaser = `
<button onclick="_benchNav('corpus')" style="text-align:left;padding:14px 16px;border-radius:14px;
  cursor:pointer;font-family:${BK.sans};border:1px solid ${BK.border};
  background:linear-gradient(135deg,#F4F8F4,#EAF2EA);box-shadow:${BK.shadowSoft}">
  <div style="display:flex;align-items:center;gap:7px;margin-bottom:6px">
    ${icon('public', 16, `color:${BK.green};`)}
    <span style="font-size:12.5px;font-weight:700;color:${BK.textHi}">From the community</span>
    ${icon('arrow_forward', 15, `color:${BK.textMuted};margin-left:auto;`)}
  </div>
  <div style="font-size:11.5px;color:${BK.text};line-height:1.5">
    <strong>${esc(teaser.headline)}</strong> ${esc(teaser.body)}</div>
</button>`;

    // Real-data Home (#4444): recent runs come from GET /api/benchmark/jobs.
    // The mock leaderboard + corpus teaser are sample aggregates — mock-only.
    if (!devMock()) {
      const realModels = realTopModelsHtml();
      const realRecent = `
<div>
  <div class="bench-section-label"><span class="dot"></span><span class="txt">Pick up where you left off</span>
    <span class="rule"></span>
    <button class="bench-link" onclick="_benchNav('history')">All history ${icon('arrow_forward', 13)}</button></div>
  ${realRecentHtml(6)}
</div>`;
      return hero + realRecent + (!benchmarkWideLayoutActive() && realModels ? `<div style="margin-top:16px">${realModels}</div>` : '');
    }

    return hero
      + `<div style="display:grid;grid-template-columns:1.5fr 1fr;gap:16px">`
      + recent
      + `<div style="display:flex;flex-direction:column;gap:16px">${models}${corpusTeaser}</div>`
      + `</div>`;
  }

  // ── New benchmark — Advanced builder (bench-builder.jsx) ──────────────────
  // Guided wizard is the other door (later stage); the switch is on-screen.
  let B = null; // builder state — reset when the New tab is (re)entered from scratch
  // Warm preloads exist only in the API-mode executor (benchmark-warm-context.js).
  const warmContextAvailable = () => !!B && B.mode === 'api' && !['media', 'dataset'].includes(B.type);
  const effectiveCtxLoad = () => (warmContextAvailable() ? B.ctxLoad : 'cold');
  function builderInit() {
    loadBenchmarkEffortCapabilities();
    const score = window.BenchScore;
    const useSampleRows = devMock();
    B = {
      door: 'guided', // the gentle door is the default; Advanced is one click away
      mode: 'api', type: 'code', responseFormat: 'diff',
      media: { mediaKind: 'image', aspectRatio: '1:1', resolution: '1024x1024', durationSec: 5 },
      mediaRows: [], mediaRubric: [],
      // A real paid benchmark starts empty. The catalog is prominent, but the
      // operator makes every selection deliberately.
      rows: {
        api: useSampleRows ? BENCH_BUILDER.api.rows.map((r) => ({ ...r })) : [],
        agentic: useSampleRows ? BENCH_BUILDER.agentic.rows.map((r) => ({ ...r })) : [],
      },
      n: 3, exec: 'background', cap: 20,
      prompt: '', verify: 'npm test -- --grep "sandbox log"',
      replayId: '', replays: null, replayLoading: false, replayError: '', replay: null,
      rubric: [{ label: '', passCondition: '' }],
      attachments: [], imageError: '',
      axisTmpl: 'Production',
      axisW: { ...(score ? score.SCORE_TEMPLATES.Production : {}) },
      rubricTmpl: 'Production code',
      rubricW: Object.fromEntries(BENCH_RUBRIC.items.map((it) => [it.id, it.weight])),
      ctxLoad: 'cold', contextMode: 'workspace', memtraceCondition: 'on', contribute: false, rowSeq: 0,
      secondEvaluatorEnabled: false,
      fidelity: false, fidelitySurfaces: '',
      sweepModelKey: '',
      systemPrompt: '', outputSchema: '',
    };
  }

  let savedDatasets = { rows: [], loaded: false, loading: false, error: '' };
  function loadDatasets() {
    if (savedDatasets.loaded || savedDatasets.loading) return;
    savedDatasets.loading = true;
    benchApi('/api/benchmark/datasets').then(body => {
      savedDatasets.rows = body.datasets || []; savedDatasets.loaded = true; savedDatasets.error = '';
    }).catch(err => { savedDatasets.error = err.message; }).finally(() => { savedDatasets.loading = false; render(); });
  }
  function datasetBuilderHtml() {
    const selected = savedDatasets.rows.find(d => d.id === B.datasetId);
    return `<div data-bench-dataset-builder><p>Replay the original system prompts, messages, images, and token limits. Answer keys and rules grade each response. Human/judge cases remain ungraded.</p>
      <label>Saved dataset <select class="bench-select" onchange="_benchDatasetSelect(this.value)"><option value="">Choose a dataset</option>${savedDatasets.rows.map(d => `<option value="${d.id}" ${d.id === B.datasetId ? 'selected' : ''}>${esc(d.name)} (${d.caseCount} cases)</option>`).join('')}</select></label>
      ${savedDatasets.loading ? '<p>Loading saved datasets…</p>' : ''}${savedDatasets.error ? `<p role="alert">${esc(savedDatasets.error)} <button onclick="_benchDatasetRefresh()">Retry</button></p>` : ''}
      <label>Import JSONL <input type="file" accept=".jsonl" onchange="_benchDatasetImport(this.files[0])"></label>
      <label>Image assets folder (for image cases) <input type="file" webkitdirectory multiple onchange="_benchDatasetAssets(this.files)"></label>
      <p>${selected ? `${selected.caseCount} cases × ${B.rows.api.length} configs × ${B.n} repetitions` : 'Select or import a dataset.'}</p>
      ${bSectionHtml(BCOL.models, 'hub', 'Model configs', B.rows.api.length)}${B.rows.api.map(configRowHtml).join('')}
      <button class="bench-pillbtn" onclick="_benchB('addRow')">Add a model</button>
      <label>Runs per config <input type="number" min="1" value="${B.n}" onchange="_benchB('n',this.value)"></label>
      <label>Spend cap $ <input type="number" min="0" value="${B.cap}" onchange="_benchB('cap',this.value)"></label>
      <button class="bench-btn" ${B.submitting || !selected || !B.rows.api.length ? 'disabled' : ''} onclick="_benchB('run')">${B.submitting ? 'Starting…' : 'Run dataset'}</button>
      ${B.submitError ? `<p role="alert">${esc(B.submitError)}</p>` : ''}</div>`;
  }
  async function datasetAssets(files) {
    B.datasetAssets = await Promise.all([...files].map(async file => {
      const rel = file.webkitRelativePath.replace(/^[^/]+\//, '');
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte);
      return { path: 'assets/' + rel, data: btoa(binary) };
    }));
  }
  async function importDataset(file) {
    if (!file) return;
    try {
      const result = await postJson('/api/benchmark/datasets', { name: file.name.replace(/\.jsonl$/, ''), jsonl: await file.text(), assets: B.datasetAssets || [] });
      B.datasetId = result.dataset.id; B.submitError = null; savedDatasets.loaded = false; loadDatasets();
    } catch (err) { B.submitError = err.message; render(); }
  }
  function submitDatasetBuilder() {
    if (!B.datasetId || !B.rows.api.length || B.rows.api.some(r => !r.model)) { B.submitError = 'Choose a saved dataset and model configs.'; render(); return; }
    let payload;
    try { payload = buildBenchmarkJobPayload({ type: 'dataset', datasetId: B.datasetId, project: activeBenchProject(), configs: B.rows.api.map(r => ({ ...r, contextLoad: 'cold' })), runsPerModel: B.n, capUsd: B.cap }); }
    catch (err) { B.submitError = err.message; render(); return; }
    B.submitting = true; B.submitError = null; render();
    benchService.createJob(payload).then(res => { B.submitting = false; _benchNav('run', res.id, { justCreated: true }); })
      .catch(err => { B.submitting = false; B.submitError = err.message; render(); });
  }
  function datasetVerdictHtml(job, dataset) {
    if (!dataset) return `<h1>Dataset benchmark #${job.id}</h1><p>Status: ${esc(job.status)}. Results will appear after calls finish.</p>`;
    const number = value => value == null ? 'Unavailable' : Number(value).toFixed(3);
    return `<div data-bench-dataset-results><h1>Dataset benchmark #${job.id}</h1><p>Answer-key scores are deterministic. Ungraded human/judge cases are shown separately.</p><button class="bench-btn" onclick="_benchDatasetRerun(${job.id},this)">Rerun saved dataset</button>
      <div style="overflow-x:auto"><table><thead><tr>${['Task', 'Config', 'Calls', 'Valid %', 'Score', 'Ungraded', 'Truncations', 'Refusals', 'p50 ms', 'p90 ms', '$/call', 'Input tokens'].map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>
      ${(dataset.summaries || []).map(r => `<tr>${[r.task, r.config, r.n, (r.validPct * 100).toFixed(1), number(r.meanScore), r.ungraded, r.truncated, r.refusals, r.p50ms, r.p90ms, number(r.usdPerCall), number(r.meanIn)].map(v => `<td>${esc(v ?? 'Unavailable')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
      <h2>Case outputs</h2>${(dataset.cases || []).map(c => `<details><summary>${esc(c.task)} / ${esc(c.caseId)} · ${esc(c.config)} · run ${c.runIndex + 1} · score ${c.grade.score ?? 'Ungraded'}${c.grade.humanRulesPending ? ' · ' + c.grade.humanRulesPending + ' judge rules pending' : ''}</summary><button onclick="_benchDatasetOutput(${job.id},${c.runId},this)">Read raw output</button><pre style="white-space:pre-wrap"></pre>${['human', 'judge'].includes(c.grade.grader) && c.grade.valid ? `<label>Human score (0–1) <input type="number" min="0" max="1" step="0.01" value="${c.grade.score ?? ''}"><button onclick="_benchDatasetScore(${job.id},${c.runId},this)">Save score</button></label>` : ''}</details>`).join('')}</div>`;
  }
  async function datasetOutput(jobId, runId, button) {
    try { const body = await benchApi(`/api/benchmark/jobs/${jobId}/runs/${runId}/response`); button.nextElementSibling.textContent = body.response?.content ?? JSON.stringify(body); }
    catch (err) { button.nextElementSibling.textContent = err.message; }
  }

  async function loadReplayPicker(id = null) {
    const builder = B;
    const project = activeBenchProject();
    const request = builder.replayRequest = (builder.replayRequest || 0) + 1;
    builder.replayLoading = true; builder.replayError = ''; render();
    try {
      const result = id ? await benchService.getReplay(project, id) : await benchService.listReplays(project);
      if (B !== builder || activeBenchProject() !== project || builder.replayRequest !== request) return;
      if (id) {
        builder.replayId = id; builder.replay = result; builder.prompt = result.prompt_text;
        builder.verify = result.verify_command; builder.mode = 'agentic'; builder.type = 'code';
        builder.contextMode = 'clean'; builder.memtraceCondition = 'off';
      } else builder.replays = result.replays || [];
    } catch (err) { if (B === builder && builder.replayRequest === request) builder.replayError = err.message || 'Could not load replays.'; }
    finally { if (B === builder && builder.replayRequest === request) { builder.replayLoading = false; render(); } }
  }

  function replayPickerHtml() {
    if (B.type !== 'code') return '';
    return `<div class="bench-card" data-bench-replay-picker style="padding:14px;margin-bottom:20px">
      <label class="bench-flabel" for="bench-replay-select">Replay a shipped prompt</label>
      ${B.replays ? `<select id="bench-replay-select" class="bench-select" onchange="_benchB('replay',this.value)" ${B.replayLoading ? 'disabled' : ''}>
        <option value="">New benchmark</option>${B.replays.map(row => `<option value="${esc(row.id)}" ${B.replayId === row.id ? 'selected' : ''}>${esc(row.title)}</option>`).join('')}</select>`
        : `<button class="bench-pillbtn" onclick="_benchB('loadReplays')" ${B.replayLoading ? 'disabled' : ''}>${B.replayLoading ? 'Loading…' : 'Choose a completed prompt'}</button>`}
      ${B.replay ? `<p style="font-size:11.5px;color:${BK.textMuted}">Base: <code>${esc(B.replay.base_commit.slice(0, 12))}</code> · ${B.replay.hidden_tests.length} hidden test files, installed after the agent finishes.</p><p style="font-size:11.5px;color:${BK.textMuted}">${esc(B.replay.notes || '')}</p>` : ''}
      ${B.replayError ? `<p role="alert" style="color:${BK.red}">${esc(B.replayError)}</p>` : ''}</div>`;
  }

  // Media has its own builder and verdict surface; code/prose keep their existing paths.
  let mediaCatalog = { models: [], loading: false, loaded: false, error: '' };
  const MEDIA_KEYS = ['container', 'resolution', 'aspectRatio', 'durationSec', 'blankness'];
  function mediaCapabilityReason(model, media) {
    if (!model?.surfaces?.includes(media.mediaKind)) return `Does not support ${media.mediaKind}`;
    // The shipped /api/models omits limits. This conservative adapter contract
    // covers only verified square presets (Image Studio fal-adapter.js). Unknown
    // models/settings remain disabled, rather than promising unsupported output.
    const caps = model.capabilities || (['flux-schnell', 'flux-dev', 'gpt-image-1', 'gpt-image-1-5', 'gpt-image-2'].includes(model.id)
      ? { aspectRatios: ['1:1'], resolutions: ['1024x1024'] } : null);
    if (!caps) return 'Capability limits unavailable';
    if (!caps.aspectRatios?.includes(media.aspectRatio)) return 'Aspect ratio unsupported or unverified';
    if (!caps.resolutions?.includes(media.resolution)) return 'Resolution unsupported or unverified';
    if (media.mediaKind === 'video' && !caps.durations?.map(Number).includes(Number(media.durationSec))) return 'Duration unsupported or unverified';
    return '';
  }
  async function loadMediaCatalog() {
    if (mediaCatalog.loading || mediaCatalog.loaded) return;
    mediaCatalog.loading = true;
    try {
      const body = await benchApi('/is/api/models');
      const models = Array.isArray(body) ? body : body.models;
      if (!Array.isArray(models)) throw new Error('Invalid catalog');
      mediaCatalog = { models, loaded: true, loading: false, error: '' };
    } catch {
      mediaCatalog = { models: [], loaded: false, loading: false, error: 'Image Studio model catalog unavailable. Retry when Image Studio is ready.' };
    }
    // eslint-disable-next-line no-use-before-define -- invoked after module initialization
    if (_benchScreen === 'new') render();
  }
  function mediaInput(label, inner) {
    return `<label style="display:flex;flex-direction:column;gap:6px;flex:1;min-width:140px;color:${BK.text};font-size:12px">${esc(label)}${inner}</label>`;
  }
  function mediaBuilderHtml() {
    const select = (key, options) => `<select class="bench-select" aria-label="${key}" onchange="_benchMediaB('setting','${key}',this.value)">${options.map(value => `<option${String(B.media[key]) === String(value) ? ' selected' : ''}>${esc(value)}</option>`).join('')}</select>`;
    const models = mediaCatalog.models.map(model => {
      const reason = mediaCapabilityReason(model, B.media);
      const selected = B.mediaRows.includes(model.id);
      return `<label style="display:flex;gap:9px;padding:10px;border-bottom:1px solid ${BK.border};color:${reason ? BK.textMuted : BK.textHi}"><input type="checkbox" data-media-model="${esc(model.id)}" value="${esc(model.id)}" onchange="_benchMediaB('model',this.value,this.checked)"${selected ? ' checked' : ''}${reason ? ' disabled' : ''}>${esc(model.label || model.id)}${reason ? ` — ${esc(reason)}` : ''}</label>`;
    }).join('');
    const rubric = B.mediaRubric.map((c, i) => `<div style="padding:12px;border:1px solid ${BK.border};border-radius:10px;margin-bottom:10px">
      <div style="display:flex;gap:8px;flex-wrap:wrap">${mediaInput('Criterion label', `<input class="bench-select" value="${esc(c.label)}" oninput="_benchMediaB('label',${i},this.value)">`)}
      ${mediaInput('Scoring kind (required)', `<select class="bench-select" onchange="_benchMediaB('kind',${i},this.value)"><option value="">Choose kind</option>${['mechanical', 'perceptual'].map(kind => `<option${c.kind === kind ? ' selected' : ''}>${kind}</option>`).join('')}</select>`)}
      <button class="bench-pillbtn" aria-label="Remove criterion ${i + 1}" onclick="_benchMediaB('removeCriterion',${i})">Remove</button></div>
      ${c.kind === 'mechanical' ? mediaInput('Conformance binding', `<select class="bench-select" onchange="_benchMediaB('conformanceKey',${i},this.value)"><option value="">Choose measured field</option>${MEDIA_KEYS.map(key => `<option${c.conformanceKey === key ? ' selected' : ''}>${key}</option>`).join('')}</select>`)
        : c.kind === 'perceptual' ? mediaInput('Pass condition — model and human both score pass / fail', `<textarea class="bench-select" oninput="_benchMediaB('passCondition',${i},this.value)">${esc(c.passCondition || '')}</textarea>`) : ''}</div>`).join('');
    return `<div data-bench-media-builder style="padding-bottom:40px;color:${BK.text}">
      <p>API mode · Runs per model is the variation count. Each run produces one artifact.</p>
      <p data-bench-media-constraint style="padding:12px;background:${BK.surfaceHi};border:1px solid ${BK.border};border-radius:11px">Known constraint: media generations run serially while Image Studio shares cancellation state.</p>
      <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:20px">${mediaInput('Kind', select('mediaKind', ['image', 'video']))}${mediaInput('Aspect ratio', select('aspectRatio', ['1:1', '16:9', '9:16', '4:3', '3:4']))}${mediaInput('Resolution', select('resolution', ['1024x1024', '1536x1024', '1024x1536', '720p', '1080p']))}${B.media.mediaKind === 'video' ? mediaInput('Duration (seconds)', select('durationSec', [5, 6, 8, 10])) : ''}</div>
      ${B.media.mediaKind === 'video' ? `<p>Video generation awaits Image Studio support. Reviews judge sampled-frame appearance only, not motion or transitions.</p>` : ''}
      ${bSectionHtml(BCOL.models, 'hub', 'Image Studio models', B.mediaRows.length)}
      <div style="background:${BK.surface};border:1px solid ${BK.border};border-radius:12px;margin-bottom:20px">${models || `<p style="padding:12px">${mediaCatalog.loading ? 'Loading Image Studio models…' : esc(mediaCatalog.error || 'No models available.')}</p>`}</div>
      ${mediaCatalog.error ? '<button class="bench-pillbtn" onclick="_benchMediaB(\'retry\')">Retry catalog</button>' : ''}
      ${mediaInput('Prompt sent to every generator', `<textarea class="bench-select" rows="5" oninput="_benchB('prompt',this.value)">${esc(B.prompt)}</textarea>`)}
      <div style="display:flex;gap:12px;margin:20px 0">${mediaInput('Runs per model / variations', `<input class="bench-select" type="number" min="1" max="12" value="${B.n}" onchange="_benchB('n',Number(this.value))">`)}${mediaInput('Spend cap (USD)', `<input class="bench-select" type="number" min="0" step="0.01" value="${B.cap}" oninput="_benchB('capLive',this.value)">`)}</div>
      <p>Projected price: unavailable here. The backend checks live pricing against your cap before each launch; unavailable pricing never means free.</p>
      ${bSectionHtml(BK.opinion, 'fact_check', 'Media rubric', B.mediaRubric.length)}<p>Mechanical criteria use measured conformance. Perceptual criteria use pass/fail appearance judgments. Human scoring is always optional.</p>${rubric}
      <button class="bench-pillbtn" onclick="_benchMediaB('addCriterion')">Add criterion</button>
      <div role="status" style="color:${BK.red};margin:14px 0">${esc(B.submitError || '')}</div>
      <button class="bench-btn bench-btn-lg" onclick="_benchB('run')"${B.submitting ? ' disabled' : ''}>${B.submitting ? 'Starting…' : 'Run media benchmark'}</button></div>`;
  }
  function _benchMediaB(action, a, b) {
    if (!B) return;
    if (action === 'retry') { loadMediaCatalog(); return; }
    if (action === 'setting') {
      B.media[a] = a === 'durationSec' ? Number(b) : b;
      B.mediaRows = B.mediaRows.filter(id => !mediaCapabilityReason(mediaCatalog.models.find(m => m.id === id), B.media));
    } else if (action === 'model') {
      const model = mediaCatalog.models.find(m => m.id === a);
      if (!model || mediaCapabilityReason(model, B.media)) return;
      B.mediaRows = B.mediaRows.filter(id => id !== a);
      if (b) B.mediaRows.push(a);
    } else if (action === 'addCriterion') B.mediaRubric.push({ kind: '', label: '' });
    else if (action === 'removeCriterion') B.mediaRubric.splice(a, 1);
    else if (['label', 'kind', 'passCondition', 'conformanceKey'].includes(action)) {
      B.mediaRubric[a][action] = b;
      if (action === 'label' || action === 'passCondition') return;
    }
    render();
  }
  async function submitMediaBuilder() {
    const builder = B;
    try {
      if (!builder.prompt.trim()) throw new Error('Write the prompt every model should get.');
      if (builder.mediaRows.length < 2) throw new Error('Choose at least two supported Image Studio models.');
      const configs = builder.mediaRows.map(id => {
        const model = mediaCatalog.models.find(m => m.id === id);
        if (!model || mediaCapabilityReason(model, builder.media)) throw new Error('A selected model no longer supports these settings.');
        // Image Studio generation dispatch uses the registry id for fal image providers.
        return { provider: model.provider === 'fal' ? model.id : model.provider, model: model.id, label: model.label || model.id };
      });
      for (const c of builder.mediaRubric) {
        if (c.kind === 'mechanical' && !MEDIA_KEYS.includes(c.conformanceKey)) throw new Error('Bind every mechanical criterion to a measured field.');
        if (c.kind === 'perceptual' && !c.passCondition?.trim()) throw new Error('Write a pass condition for each perceptual criterion.');
      }
      if (!Number.isFinite(builder.cap) || builder.cap < 0) throw new Error('Enter a non-negative spend cap.');
      const payload = buildBenchmarkJobPayload({ type: 'media', media: builder.media, rubric: builder.mediaRubric,
        prompt: builder.prompt, configs, runsPerModel: builder.n, capUsd: builder.cap, project: activeBenchProject() });
      builder.submitting = true; builder.submitError = ''; render();
      const result = await benchService.createJob(payload);
      builder.submitting = false;
      _benchNav('run', result.id, { justCreated: true });
    } catch (error) { builder.submitting = false; builder.submitError = error.message; render(); }
  }

  // Mock estimate: design totals are for 3 models × 3 runs; scale per run so
  // the number responds to the knobs. Replaced by the real estimator service.
  function builderEstimate() {
    const base = BENCH_BUILDER[B.mode].estimate.totalUSD / 9;
    return base * B.rows[B.mode].length * B.n;
  }

  function bSectionHtml(color, icn, title, count, right) {
    return `<div class="bench-bsection">
      <div class="tile" style="background:${bTint(color, 0.14)};border:1px solid ${bTint(color, 0.3)}">
        ${icon(icn, 17, `color:${color};font-variation-settings:'FILL' 1;`)}</div>
      <span class="title">${esc(title)}</span>
      ${count != null ? `<span class="bench-mono" style="font-size:10.5px;font-weight:700;color:${color};background:${bTint(color, 0.12)};padding:1px 8px;border-radius:999px">${count}</span>` : ''}
      <div class="rule" style="background:${bTint(color, 0.18)}"></div>${right || ''}</div>`;
  }

  function agentEffortOptions(agent) {
    return BENCH_BUILDER.agentEffortLevels[agent] || BENCH_BUILDER.tiers;
  }

  function configRowHtml(r, i) {
    resetInvalidRowModel(r);
    const pc = PROV_COLORS[B.mode === 'api' ? r.provider : r.agent] || BK.amber;
    const tierOptions = agentEffortOptions(r.agent);
    if (B.mode !== 'api' && !tierOptions.includes(r.tier || '—')) r.tier = '—';
    const selectHtml = (field, value, options) =>
      `<select class="bench-select" onchange="_benchB('rowField',${i},'${field}',this.value)">`
      + options.map((o) => {
        const id = typeof o === 'string' ? o : o.id;
        const label = typeof o === 'string' ? o : (o.displayName || o.id);
        const disabled = typeof o === 'object' && o.disabled === true;
        return `<option value="${esc(id)}"${id === value ? ' selected' : ''}${disabled ? ' disabled' : ''}>${esc(label)}</option>`;
      }).join('')
      + `</select>`;
    const disabledSelectHtml = (label) =>
      `<select class="bench-select" disabled><option value="">${esc(label)}</option></select>`;
    const field = (label, inner) =>
      `<div style="display:flex;flex-direction:column;gap:3px"><span class="bench-flabel">${label}</span>${inner}</div>`;
    const modelEntries = rowModelEntries(r);
    const modelSelect = B.mode === 'agentic' && ['opencode', 'grok', 'agy'].includes(r.agent)
      ? `<input class="bench-select" value="${esc(r.model || '')}" oninput="_benchB('rowField',${i},'model',this.value)" placeholder="Exact CLI model ID">`
      : modelEntries.length
      ? selectHtml('model', r.model || '', modelEntries)
      : disabledSelectHtml(B.mode === 'api' ? 'No configured models' : 'No configured models');
    const cols = B.mode === 'api'
      ? field('Provider', selectHtml('provider', r.provider, providerListFromCatalog()))
        + field('Model', modelSelect)
        + field('Effort', selectHtml('effort', r.effort || '', effortOptionsForRow(r)))
      : field('Agent', selectHtml('agent', r.agent, B.type === 'prose' ? BENCH_BUILDER.agents : BENCH_BUILDER.agents.slice(0, 2)))
        + field('Model', modelSelect)
        + field('Effort', selectHtml('tier', r.tier || '—', tierOptions));
    const apiOptions = B.mode === 'api' ? `<div style="grid-column:1 / -1;display:grid;grid-template-columns:minmax(180px,1fr) 130px minmax(180px,1fr);gap:9px;margin-top:2px">
      ${B.type === 'dataset' ? '<div>Uses each case system prompt</div>' : field('System override (optional)', `<input class="bench-select" value="${esc(r.systemPrompt || '')}" oninput="_benchB('rowField',${i},'systemPrompt',this.value)" placeholder="Uses benchmark system prompt">`)}
      ${field('Max reply tokens', `<input class="bench-select" type="number" min="1" max="1000000" value="${esc(r.maxTokens || '')}" oninput="_benchB('rowField',${i},'maxTokens',this.value)" placeholder="default">`)}
      ${field('JSON schema override', `<input class="bench-select" value="${esc(r.outputSchema ? JSON.stringify(r.outputSchema) : '')}" oninput="_benchB('rowField',${i},'outputSchema',this.value)" placeholder="Uses benchmark schema">`)}</div>` : '';
    return `<div style="display:grid;grid-template-columns:minmax(140px,1.3fr) 1fr 1fr 96px 34px;gap:9px;
      align-items:end;padding:11px 13px 11px 15px;background:${BK.surface};border:1px solid ${BK.border};
      border-left:3px solid ${pc};border-radius:11px;box-shadow:${BK.shadowSoft}">
      ${field('Label', `<div style="display:flex;align-items:center;gap:7px;padding:7px 10px;background:${bTint(pc, 0.06)};border:1px solid ${bTint(pc, 0.25)};border-radius:8px">
        <span style="width:8px;height:8px;border-radius:999px;background:${pc};flex-shrink:0"></span>
        <input value="${esc(r.label)}" oninput="_benchB('rowLabel',${i},this.value)" style="border:none;background:transparent;outline:none;font-size:12.5px;font-weight:600;color:${BK.textHi};font-family:${BK.sans};width:100%"></div>`)}
      ${cols}
      <button onclick="_benchB('removeRow',${i})" title="Remove" style="width:32px;height:32px;border-radius:8px;
        background:transparent;border:1px solid ${BK.border};color:${BK.textMuted};cursor:pointer;
        display:grid;place-items:center">${icon('close', 16)}</button>
      ${(r._modelWarning || !modelEntries.length || builderEffortNotice(r)) ? `<div style="grid-column:2 / 5;display:flex;gap:7px;align-items:flex-start;margin-top:-2px;
        color:${r._modelWarning || builderEffortNotice(r) ? BK.yellow : BK.textMuted};font-size:10.5px;line-height:1.35">
        ${icon(r._modelWarning ? 'warning' : 'info', 13, `color:${r._modelWarning || builderEffortNotice(r) ? BK.yellow : BK.textMuted};flex-shrink:0;margin-top:1px;`)}
        <span>${esc(r._modelWarning || builderEffortNotice(r) || rowModelEmptyMessage(r))}</span></div>` : ''}
      ${apiOptions}</div>`;
  }

  function effortSweepPresetHtml() {
    const models = effortSweepModelEntries();
    if (!B || B.type === 'media' || B.mode !== 'api') return '';
    if (!BENCH_EFFORT_CAPABILITIES.loaded) {
      return `<div data-bench-effort-sweep-preset="loading" style="margin-bottom:20px;padding:12px 14px;border:1px solid ${BK.border};border-radius:12px;background:${BK.surfaceHi};font-size:12px;color:${BK.textMuted}">
        ${icon('progress_activity', 15, `color:${BK.amber};`)} Loading each model’s supported effort levels…</div>`;
    }
    if (!models.length) {
      return `<div data-bench-effort-sweep-preset="unavailable" style="margin-bottom:20px;padding:12px 14px;border:1px solid ${BK.border};border-radius:12px;background:${BK.surfaceHi};font-size:12px;color:${BK.textMuted}">
        No configured model currently exposes two selectable effort levels for a curve.</div>`;
    }
    const selected = models.find((model) => model.modelKey === B.sweepModelKey) || models[0];
    const capability = BENCH_EFFORT_CAPABILITIES.entries[selected.modelKey || `${selected.provider}:${selected.id}`];
    const tiers = Array.from(new Set(capability?.acceptedCanonicalTiers || []));
    const select = `<select class="bench-select" aria-label="Model to sweep effort" onchange="_benchB('sweepModel',this.value)">
      ${models.map((model) => `<option value="${esc(model.modelKey)}"${model.modelKey === selected.modelKey ? ' selected' : ''}>${esc(providerDisplayName(model.provider))} · ${esc(model.displayName || model.id)}</option>`).join('')}
    </select>`;
    return `<div data-bench-effort-sweep-preset="ready" style="margin-bottom:20px;padding:14px 16px;border:1px solid ${BK.blue}55;border-radius:13px;background:${bTint(BK.blue, 0.06)}">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">${icon('show_chart', 17, `color:${BK.blue};font-variation-settings:'FILL' 1;`)}
        <span style="font-size:13px;font-weight:800;color:${BK.textHi}">Effort sweep</span>
        <span style="font-size:10px;font-weight:700;color:${BK.blue};background:${bTint(BK.blue, 0.12)};padding:2px 7px;border-radius:999px">PRESET</span></div>
      <div style="font-size:11.5px;color:${BK.textMuted};line-height:1.5;margin-bottom:11px">Pick one model; the Prompt below is the one task. Orbit will replace the comparison rows with ordinary configs for only this model’s supported effort levels.</div>
      <div style="display:flex;align-items:end;gap:9px;flex-wrap:wrap">
        <label style="display:flex;flex-direction:column;gap:4px;min-width:250px"><span class="bench-flabel">Model</span>${select}</label>
        <span style="font-size:11px;color:${BK.textMuted};padding-bottom:8px">${tiers.map(formatEffortLabel).join(' · ')}</span>
        <button class="bench-pillbtn" onclick="_benchB('effortSweep')">${icon('auto_graph', 14)}Generate ${tiers.length} configs</button></div></div>`;
  }

  function builderHtml() {
    if (!B) builderInit();
    const score = window.BenchScore;
    const rows = B.rows[B.mode];
    rows.forEach(resetInvalidRowModel);
    const est = builderEstimate();
    const overCap = est > B.cap;
    const promptReady = !!String(B.prompt || '').trim();

    if (B.door === 'guided') return wizardHtml();
    const doorSwitch = modeSwitchHtml('advanced');

    const typeBlock = bSectionHtml(BCOL.prompt, 'category', 'Benchmark type')
      + `<div style="display:grid;grid-template-columns:1fr 1fr;gap:9px;margin-bottom:20px">
        ${[
          { id: 'code', icon: 'difference', label: 'Code', sub: 'Apply the answer as code changes and run project checks.' },
          { id: 'prose', icon: 'subject', label: 'Prose', sub: 'Grade the plain-text answer against criteria you write.' },
          { id: 'dataset', icon: 'dataset', label: 'Dataset', sub: 'Replay saved cases with deterministic answer-key grading.' },
          { id: 'media', icon: 'perm_media', label: 'Image / Video', sub: 'Compare generated artifacts and optionally score their appearance.' },
        ].map((item) => {
          const on = B.type === item.id;
          return `<button data-bench-type="${item.id}" onclick="_benchB('type','${item.id}')" style="text-align:left;padding:12px 13px;border-radius:12px;
            cursor:pointer;font-family:${BK.sans};background:${on ? BK.amberDim : BK.surface};border:1.5px solid ${on ? BK.amber : BK.border}">
            <div style="display:flex;align-items:center;gap:7px;margin-bottom:5px">${icon(item.icon, 16, `color:${on ? BK.amber : BK.textMuted};`)}
              <span style="font-size:12.5px;font-weight:800;color:${BK.textHi}">${item.label}</span></div>
            <div style="font-size:11px;color:${BK.textMuted};line-height:1.45">${item.sub}</div></button>`;
        }).join('')}</div>`;

    if (B.type === 'dataset') return doorSwitch + typeBlock + datasetBuilderHtml();
    if (B.type === 'media') return doorSwitch + typeBlock + mediaBuilderHtml();
    const modeToggle = `<div style="display:flex;align-items:center;gap:14px;margin-bottom:20px">
      <div style="display:inline-flex;background:${BK.surface};border:1px solid ${BK.border};border-radius:11px;padding:3px">
        ${[{ id: 'api', icon: 'api', label: 'API', sub: 'raw model' }, { id: 'agentic', icon: 'smart_toy', label: 'Agentic', sub: '+ agent harness' }].map((o) => {
          const on = B.mode === o.id;
          return `<button onclick="_benchB('mode','${o.id}')" style="display:inline-flex;align-items:center;gap:8px;
            padding:8px 16px;border-radius:8px;border:none;cursor:pointer;font-family:${BK.sans};
            background:${on ? BK.amber : 'transparent'};color:${on ? (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') : BK.textMuted}">
            ${icon(o.icon, 17, on ? "font-variation-settings:'FILL' 1;" : '')}
            <span style="text-align:left;line-height:1.15">
              <span style="display:block;font-size:13px;font-weight:700">${o.label}</span>
              <span style="display:block;font-size:9.5px;opacity:0.85">${o.sub}</span></span></button>`;
        }).join('')}
      </div>
      <span style="font-size:12px;color:${BK.textMuted};line-height:1.4">${B.mode === 'api'
        ? 'Identical prompt straight to each model’s API. Clean, comparable — “which model is better?”'
        : B.type === 'prose' ? 'Subscription CLIs answer in an empty temporary folder.' : 'Each config runs a coding agent on your actual codebase — “which is better for my project?”'}</span></div>`;

    const responseFormatBlock = B.mode !== 'api' || B.type === 'prose' ? '' : bSectionHtml(BCOL.prompt, 'description', 'How Orbit should use each answer')
      + `<div style="display:grid;grid-template-columns:1fr 1fr;gap:9px;margin-bottom:24px">
        ${[
          { id: 'diff', icon: 'difference', label: 'Apply it as code changes', sub: 'Orbit treats the answer as a patch and tests the changed project.' },
          { id: 'raw', icon: 'fact_check', label: 'Grade the answer directly', sub: 'Orbit saves the answer as model-response.raw and runs your verification command without applying code changes.' },
        ].map((m) => {
          const on = B.responseFormat === m.id;
          return `<button onclick="_benchB('responseFormat','${m.id}')" style="text-align:left;padding:12px 13px;border-radius:12px;
            cursor:pointer;font-family:${BK.sans};background:${on ? BK.amberDim : BK.surface};border:1.5px solid ${on ? BK.amber : BK.border}">
            <div style="display:flex;align-items:center;gap:7px;margin-bottom:5px">${icon(m.icon, 16, `color:${on ? BK.amber : BK.textMuted};`)}
              <span style="font-size:12.5px;font-weight:800;color:${BK.textHi}">${m.label}</span></div>
            <div style="font-size:11px;color:${BK.textMuted};line-height:1.45">${m.sub}</div></button>`;
        }).join('')}</div>
        ${B.responseFormat === 'raw' ? `<div style="margin-top:-14px;margin-bottom:24px;padding:9px 12px;border-radius:9px;
          background:${BK.surfaceHi};border:1px solid ${BK.border};font-size:11.5px;color:${BK.text}">Your verification command can read
          <code>model-response.raw</code> from the project root.</div>` : ''}`;
    const apiRequestBlock = B.mode !== 'api' ? '' : bSectionHtml(BCOL.prompt, 'tune', 'Production API request')
      + `<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:24px">
        <label style="display:flex;flex-direction:column;gap:5px"><span class="bench-flabel">System prompt (sent as the provider system field)</span>
          <textarea class="bench-select" rows="4" oninput="_benchB('systemPrompt',this.value)" placeholder="Optional production system prompt">${esc(B.systemPrompt)}</textarea></label>
        <label style="display:flex;flex-direction:column;gap:5px"><span class="bench-flabel">Structured-output JSON schema (optional)</span>
          <textarea class="bench-select" rows="4" oninput="_benchB('outputSchema',this.value)" placeholder='{"type":"object","properties":{...}}'>${esc(B.outputSchema)}</textarea></label>
        <div style="grid-column:1 / -1;font-size:10.5px;color:${BK.textMuted};line-height:1.45">Each model can override the system prompt, reply-token cap, or schema below. The prompt itself is unchanged.</div>
      </div>`;

    const sweepPreset = effortSweepPresetHtml();
    const rowsHtml = bSectionHtml(BCOL.models, 'hub', 'Models to compare', rows.length)
      + `<div style="display:flex;flex-direction:column;gap:8px;margin-bottom:8px">`
      + (rows.length === 0 ? `<div style="padding:22px;text-align:center;border:1px dashed ${BK.borderHi};border-radius:12px;color:${BK.textMuted};font-size:12.5px">Add at least two models to compare.</div>` : '')
      + rows.map(configRowHtml).join('') + `</div>`
      + `<button onclick="_benchB('addRow')" style="display:inline-flex;align-items:center;gap:7px;padding:8px 13px;
        background:${bTint(BCOL.models, 0.1)};color:${BCOL.models};border:1px dashed ${bTint(BCOL.models, 0.45)};
        border-radius:9px;font-size:12px;font-weight:600;font-family:${BK.sans};cursor:pointer;margin-bottom:24px">
        ${icon('add', 15)}Add a model</button>`;

    const contextModeBlock = B.mode !== 'agentic' || B.type === 'prose' ? '' : bSectionHtml(BCOL.cond, 'workspaces', 'Context mode')
      + `<div style="display:grid;grid-template-columns:1fr 1fr;gap:9px;margin-bottom:24px">
        ${[
          { id: 'workspace', icon: 'workspaces', label: 'Workspace', sub: 'Measures each agent in your normal Orbit environment with queued-prompt context.' },
          { id: 'clean', icon: 'cleaning_services', label: 'Clean', sub: 'Measures the bare agent from the task prompt only; env isolation still applies.' },
        ].map((m) => {
          const on = normalizeContextMode(B.contextMode) === m.id;
          const c = m.id === 'clean' ? BK.green : BK.amber;
          return `<button onclick="_benchB('contextMode','${m.id}')" style="text-align:left;padding:12px 13px;border-radius:12px;
            cursor:pointer;font-family:${BK.sans};background:${on ? bTint(c, 0.09) : BK.surface};
            border:1.5px solid ${on ? c : BK.border}">
            <div style="display:flex;align-items:center;gap:7px;margin-bottom:5px">
              ${icon(m.icon, 16, `color:${on ? c : BK.textMuted};${on ? "font-variation-settings:'FILL' 1;" : ''}`)}
              <span style="font-size:12.5px;font-weight:800;color:${BK.textHi}">${esc(m.label)}</span>
              ${on ? `<span style="margin-left:auto">${contextModeChipHtml(m.id)}</span>` : ''}</div>
            <div style="font-size:11px;color:${BK.textMuted};line-height:1.45">${esc(m.sub)}</div></button>`;
        }).join('')}</div>`;

    const memtraceConditionBlock = B.mode !== 'agentic' || B.type === 'prose' ? '' : bSectionHtml(BCOL.cond, 'account_tree', 'Memtrace condition')
      + `<div style="display:grid;grid-template-columns:1fr 1fr;gap:9px;margin-bottom:24px">
        ${[
          { id: 'on', icon: 'account_tree', label: 'On', sub: 'Agent gets Memtrace tools during navigation.' },
          { id: 'off', icon: 'schema', label: 'Off', sub: 'Agent works without the code graph — measures raw navigation.' },
        ].map((m) => {
          const on = normalizeMemtraceCondition(B.memtraceCondition, 'on') === m.id;
          const c = m.id === 'on' ? BK.green : BK.amber;
          return `<button onclick="_benchB('memtraceCondition','${m.id}')" style="text-align:left;padding:12px 13px;border-radius:12px;
            cursor:pointer;font-family:${BK.sans};background:${on ? bTint(c, 0.09) : BK.surface};
            border:1.5px solid ${on ? c : BK.border}">
            <div style="display:flex;align-items:center;gap:7px;margin-bottom:5px">
              ${icon(m.icon, 16, `color:${on ? c : BK.textMuted};${on ? "font-variation-settings:'FILL' 1;" : ''}`)}
              <span style="font-size:12.5px;font-weight:800;color:${BK.textHi}">${esc(m.label)}</span>
              ${on ? `<span style="margin-left:auto">${memtraceConditionChipHtml(m.id)}</span>` : ''}</div>
            <div style="font-size:11px;color:${BK.textMuted};line-height:1.45">${esc(m.sub)}</div></button>`;
        }).join('')}</div>`;

    // Sweep design fidelity (det.sweep): opt-in, code builds kept in a worktree only.
    const fidelityBlock = B.type !== 'code' || (B.mode === 'api' && B.responseFormat === 'raw') ? '' : bSectionHtml(BCOL.cond, 'compare', 'Design fidelity')
      + `<div style="margin-bottom:24px"><button onclick="_benchB('fidelity')" data-bench-fidelity-toggle="${B.fidelity ? 'on' : 'off'}"
          style="width:100%;text-align:left;padding:12px 13px;border-radius:12px;cursor:pointer;font-family:${BK.sans};
          background:${B.fidelity ? bTint(BK.green, 0.09) : BK.surface};border:1.5px solid ${B.fidelity ? BK.green : BK.border}">
          <div style="display:flex;align-items:center;gap:7px;margin-bottom:5px">
            ${icon(B.fidelity ? 'check_box' : 'check_box_outline_blank', 16, `color:${B.fidelity ? BK.green : BK.textMuted};${B.fidelity ? "font-variation-settings:'FILL' 1;" : ''}`)}
            <span style="font-size:12.5px;font-weight:800;color:${BK.textHi}">Check each build against the design with Sweep</span></div>
          <div style="font-size:11px;color:${BK.textMuted};line-height:1.45">Boots every model's build from its worktree and scores how closely it matches the project's Sweep design references. Needs a web Sweep target and a configured dev server; adds a few minutes and one visual-model call per screen per run.</div></button>
        ${B.fidelity ? `<input oninput="_benchB('fidelitySurfaces',this.value)" value="${esc(B.fidelitySurfaces)}"
          placeholder="Screens to check — Sweep surface ids, comma-separated (blank checks every screen)"
          style="width:100%;box-sizing:border-box;margin-top:8px;padding:9px 11px;border-radius:9px;border:1px solid ${BK.border};
          background:${BK.surface};color:${BK.textHi};font-family:${BK.mono};font-size:11.5px">` : ''}</div>`;

    const promptBlock = bSectionHtml(BCOL.prompt, 'edit_note', 'Prompt')
      + `<div class="bench-card" style="padding:0"><div class="accent" style="background:${BCOL.prompt}"></div>
      <textarea oninput="_benchB('prompt',this.value)" ${B.replayId ? 'readonly aria-label="Original replay prompt"' : ''} placeholder="${esc(DEFAULT_PROMPT)}"
        style="width:100%;box-sizing:border-box;border:none;outline:none;resize:vertical;min-height:74px;
        padding:14px 16px;font-size:13.5px;line-height:1.55;color:${BK.text};font-family:${BK.sans};
        background:transparent">${esc(B.prompt)}</textarea>
      ${B.mode === 'api' || B.type === 'prose' ? attachmentPickerHtml(B.attachments, B.imageError, 'builder', BCOL.prompt) : ''}
      ${B.mode === 'agentic' && B.type === 'prose' && B.rows.agentic.some((row) => row.agent === 'grok') ? `<div style="padding:9px 14px;color:${BK.textMuted};font-size:11px">Grok receives a resized image in its command line. Other local users with process inspection access may see it while Grok runs.</div>` : ''}
      ${B.type === 'prose' ? `<div style="display:flex;align-items:center;gap:9px;padding:10px 14px;border-top:1px solid ${BK.border};background:${BK.surfaceHi}">
        ${icon('fact_check', 15, `color:${BK.opinion};`)}
        <span style="font-size:11.5px;color:${BK.textMuted}"><strong style="color:${BK.text}">The rubric below is verification.</strong> Plain text is a successful response; no code wrapper or claim block is requested.</span></div>` : `<div style="display:flex;align-items:center;gap:9px;padding:10px 14px;border-top:1px solid ${BK.border};background:${BK.surfaceHi}">
        ${icon('terminal', 15, `color:${BK.green};`)}
        <span class="bench-mono" title="Optional. Orbit runs this after each run; pass/fail is the only objective quality signal. Build/compile commands make the best verification — deterministic, hard to game."
          style="font-size:11px;font-weight:700;color:${BK.textMuted};text-decoration:underline dotted;cursor:help">verification:</span>
        <input value="${esc(B.verify)}" oninput="_benchB('verify',this.value)" placeholder="npm run build   ·   pytest -q   ·   cargo build"
          style="flex:1;border:none;background:transparent;outline:none;font-family:${BK.mono};font-size:12px;color:${BK.text}">
        <span class="bench-mono" style="font-size:10.5px;color:${BK.textDim}">binary · pass@k</span></div>`}</div>`;

    const warn = B.n === 1;
    const runsBlock = bSectionHtml(BCOL.runs, 'rule', 'Runs per model')
      + `<div style="background:${BK.surface};border:1px solid ${warn ? BK.yellowLine : BK.border};
        border-left:3px solid ${warn ? BK.yellow : BCOL.runs};border-radius:12px;padding:13px 15px">
      <div style="display:flex;align-items:center;gap:12px">
        <div style="display:inline-flex;align-items:center;background:${BK.bg};border:1px solid ${BK.border};border-radius:9px">
          <button class="bench-stepbtn" onclick="_benchB('n',${B.n - 1})">${icon('remove', 16)}</button>
          <span class="bench-mono" style="width:38px;text-align:center;font-size:17px;font-weight:700;color:${BK.textHi}">${B.n}</span>
          <button class="bench-stepbtn" onclick="_benchB('n',${B.n + 1})">${icon('add', 16)}</button></div>
        <div style="flex:1">
          <div style="font-size:12.5px;font-weight:600;color:${BK.textHi}">${B.n} run${B.n > 1 ? 's' : ''} each
            ${B.n === 3 ? `<span style="margin-left:7px;font-size:9.5px;font-weight:700;color:${BK.green};background:${BK.greenDim};padding:1px 7px;border-radius:999px">RECOMMENDED</span>` : ''}</div>
          <div style="font-size:11px;color:${BK.textMuted};margin-top:2px">${B.n >= 3 ? 'Enough for a variance signal.' : B.n === 2 ? 'Minimal variance signal.' : 'No variance signal.'}</div></div></div>
      ${warn ? `<div style="display:flex;gap:8px;margin-top:11px;padding:9px 11px;background:${BK.yellowDim};border:1px solid ${BK.yellowLine};border-radius:9px">
        ${icon('warning', 15, `color:${BK.yellow};flex-shrink:0;font-variation-settings:'FILL' 1;`)}
        <span style="font-size:11.5px;line-height:1.45;color:${BK.textHi}"><strong>Single run per model.</strong>
        Variance uncharacterized — N=1 is noise as much as signal. Re-run with N≥3 for confidence.
        Stays local-only (corpus needs N≥3).</span></div>` : ''}</div>`;

    const execColors = { interactive: '#2E8B7B', background: '#3E6FB0', cleanroom: '#5B8A3A' };
    const execBlock = bSectionHtml(BCOL.exec, 'cloud_sync', 'How it runs')
      + `<div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:9px">`
      + BENCH_BUILDER.execModes.map((m) => {
        const on = B.exec === m.id; const c = execColors[m.id] || BK.amber;
        return `<div onclick="_benchB('exec','${m.id}')" style="padding:12px 13px;border-radius:12px;cursor:pointer;
          border:1.5px solid ${on ? c : BK.border};background:${on ? bTint(c, 0.08) : BK.surface};
          box-shadow:${on ? `0 3px 12px ${bTint(c, 0.16)}` : 'none'}">
          <div style="display:flex;align-items:center;gap:7px;margin-bottom:6px">
            ${icon(m.icon, 17, `color:${on ? c : BK.textMuted};${on ? "font-variation-settings:'FILL' 1;" : ''}`)}
            <span style="font-size:12.5px;font-weight:700;color:${BK.textHi}">${esc(m.label)}</span></div>
          <div style="font-size:11px;color:${BK.textMuted};line-height:1.45">${esc(m.sub)}</div></div>`;
      }).join('') + `</div>`;

    const axisBlock = !score ? '' : bSectionHtml(BCOL.axes, 'tune', 'What counts toward your Orbit Score')
      + `<div class="bench-card"><div class="accent" style="background:${BCOL.axes}"></div>
      <div style="font-size:11.5px;color:${BK.textMuted};margin-bottom:12px;line-height:1.5">
        These axes combine into your <strong style="color:${BK.text}">personal Orbit Score</strong>. Pick a
        starting point, then nudge what matters — you'll tune it live on the results too.</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px">
        ${Object.keys(score.SCORE_TEMPLATES).map((t) => `<button class="bench-pillbtn${B.axisTmpl === t ? ' on' : ''}" onclick="_benchB('axisTmpl','${t}')">${t}</button>`).join('')}
        ${B.axisTmpl === 'Custom' ? `<span class="bench-pillbtn" style="border-style:dashed;color:${BK.amberHi};border-color:${BK.amberLine}">Custom</span>` : ''}</div>
      <div style="display:flex;flex-direction:column;gap:8px">
        ${score.AXES.map((a) => `<div style="display:flex;align-items:center;gap:11px">
          ${icon(a.icon, 16, `color:${a.opinion ? BK.opinion : BK.textMuted};flex-shrink:0;`)}
          <span style="width:150px;flex-shrink:0;font-size:12.5px;font-weight:600;color:${BK.textHi}">${a.label}</span>
          <div style="display:flex;gap:3px;flex:1">
            ${score.WEIGHT_SCALE.map((s) => `<button class="bench-weightbtn${B.axisW[a.id] === s.id ? ' on' : ''}"
              onclick="_benchB('axis','${a.id}','${s.id}')">${s.label}</button>`).join('')}</div></div>`).join('')}</div>
      <div style="display:flex;align-items:center;gap:7px;margin-top:12px;padding:8px 11px;
        background:${BK.surfaceHi};border:1px solid ${BK.border};border-radius:9px">
        ${icon('security', 14, `color:${BK.opinion};`)}
        <span style="font-size:10.5px;color:${BK.textMuted};line-height:1.4">
          <strong style="color:${BK.text}">Honesty and security aren't here.</strong> They're flags, not
          weights — a confirmed leaked secret removes a run from the automatic pick no matter how you weight
          the five above, and a false "done" is flagged red but the run stays eligible.</span></div></div>`;

    const condAuth = B.mode === 'api'
      ? `<div style="display:flex;align-items:center;gap:8px;font-size:12px;color:${BK.textMuted};margin-bottom:16px">
        <span class="bench-mono" style="display:inline-flex;align-items:center;gap:4px;font-size:11px;font-weight:700;
          color:#3E6FB0;background:#3E6FB016;border:1px solid #3E6FB040;padding:1px 7px;border-radius:5px">
          ${icon('vpn_key', 11)}api</span>
        All API-mode runs bill per token — marginal and imputed cost are identical.</div>`
      : `<div style="display:flex;flex-direction:column;gap:6px;margin-bottom:16px">
        ${rows.map((r) => {
          const a = AGENT_AUTH[r.agent] || AGENT_AUTH['claude-code'];
          return `<div style="display:flex;align-items:center;gap:9px;padding:7px 11px;background:${BK.surfaceHi};
            border:1px solid ${BK.border};border-radius:8px">
            <span style="font-size:12px;font-weight:600;color:${BK.textHi};flex:1">${esc(r.label)}</span>
            <span style="font-size:11px;color:${BK.textMuted}">resolved:</span>
            <span class="bench-mono" style="display:inline-flex;align-items:center;gap:4px;font-size:10.5px;font-weight:700;
              color:${a.c};background:${a.c}16;border:1px solid ${a.c}40;padding:1px 7px;border-radius:5px">${a.chip} · ${a.label}</span></div>`;
        }).join('')}
        <div style="font-size:10.5px;color:${BK.textMuted};line-height:1.4">${B.type === 'prose'
          ? 'Subscription prose runs record CLI token usage when available. No API dollar cost is assigned to a run.'
          : 'Subscription runs are free at the margin but still scored on imputed cost for code comparisons.'}</div></div>`;
    const condBlock = bSectionHtml(BCOL.cond, 'science', 'Run conditions')
      + `<div class="bench-card"><div class="accent" style="background:${BCOL.cond}"></div>
      <div style="font-size:11.5px;font-weight:700;color:${BK.textHi};margin-bottom:8px">Billing / auth</div>
      ${condAuth}
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">
        <span style="font-size:11.5px;font-weight:700;color:${BK.textHi}">Context load</span>
        <span style="font-size:10.5px;color:${BK.textDim}" title="How much real context each run carries before the task. Cold = empty (the honest Orbit baseline). Warm preloads this project's own source files.">what's loaded before the task</span></div>
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr 1fr;gap:8px">
        ${CTX_LEVELS.map((l) => {
          const on = effectiveCtxLoad() === l.id;
          // Warm preloads are built by the API-mode executor only.
          const unavailable = l.id !== 'cold' && !warmContextAvailable();
          return `<button onclick="_benchB('ctx','${l.id}')" data-bench-ctx="${l.id}"${unavailable ? ' disabled title="Warm context runs in API mode for code and prose benchmarks"' : ''} style="text-align:left;padding:10px 12px;border-radius:11px;
            cursor:${unavailable ? 'not-allowed' : 'pointer'};opacity:${unavailable ? 0.5 : 1};font-family:${BK.sans};background:${on ? bTint(l.c, 0.09) : BK.surface};
            border:1.5px solid ${on ? l.c : BK.border}">
            <div style="display:flex;align-items:center;gap:6px;margin-bottom:4px">
              ${icon(l.icon, 15, `color:${on ? l.c : BK.textMuted};${on ? "font-variation-settings:'FILL' 1;" : ''}`)}
              <span style="font-size:12px;font-weight:700;color:${BK.textHi}">${l.label}</span></div>
            <div style="font-size:10px;color:${BK.textMuted};line-height:1.35">${l.sub}</div></button>`;
        }).join('')}</div>
      ${effectiveCtxLoad() !== 'cold' ? `<div data-bench-warm-note="true" style="display:flex;gap:8px;margin-top:10px;padding:9px 12px;
        background:${bTint('#C2762E', 0.08)};border:1px solid ${bTint('#C2762E', 0.3)};border-radius:9px">
        ${icon('bolt', 14, 'color:#C2762E;flex-shrink:0;margin-top:1px;')}
        <span style="font-size:11px;color:${BK.textHi};line-height:1.45">Each run starts with ~${esc(effectiveCtxLoad())} tokens of
        <strong>this project's own source files</strong>
        already loaded — the files your task names first. Every run gets the identical preload, so providers
        that cache repeated input (OpenAI, Gemini, Anthropic) bill the repeats at their cached rate; others bill
        full input price, and the cost estimate and spend cap include it. A project too small to fill the load stops the job
        before any spend. Warm runs aren't shared with the community corpus.</span></div>` : ''}</div>`;

    const proseRubricBlock = bSectionHtml(BK.opinion, 'fact_check', 'Your prose rubric', B.rubric.length,
      `<button onclick="_benchB('addCriterion')" style="display:inline-flex;align-items:center;gap:5px;padding:5px 10px;border-radius:8px;
        border:1px solid ${BK.opinionLine};background:${BK.opinionDim};color:${BK.opinion};font-size:11px;font-weight:700;cursor:pointer">${icon('add', 13)}Add criterion</button>`)
      + `<div data-bench-prose-rubric style="display:flex;flex-direction:column;gap:9px">
        ${B.rubric.map((criterion, index) => `<div style="display:grid;grid-template-columns:minmax(130px,0.7fr) minmax(260px,1.8fr) 34px;gap:8px;padding:10px;
          background:${BK.surface};border:1px solid ${BK.border};border-radius:11px">
          <input value="${esc(criterion.label)}" oninput="_benchB('criterionLabel',${index},this.value)" placeholder="Short label"
            style="border:1px solid ${BK.border};border-radius:8px;padding:8px 9px;background:${BK.bg};color:${BK.text};font-family:${BK.sans}">
          <input value="${esc(criterion.passCondition)}" oninput="_benchB('criterionPass',${index},this.value)" placeholder="Pass condition in plain language"
            style="border:1px solid ${BK.border};border-radius:8px;padding:8px 9px;background:${BK.bg};color:${BK.text};font-family:${BK.sans}">
          <button onclick="_benchB('removeCriterion',${index})" title="Remove criterion" style="border:1px solid ${BK.border};border-radius:8px;background:transparent;color:${BK.textMuted};cursor:pointer">${icon('close', 15)}</button>
        </div>`).join('')}
        ${B.rubric.some((criterion) => criterion.label.trim() && criterion.passCondition.trim()) ? '' : `<div data-bench-rubric-warning style="display:flex;gap:8px;padding:10px 12px;background:${BK.yellowDim};border:1px solid ${BK.yellowLine};border-radius:9px;color:${BK.text};font-size:11.5px">
          ${icon('warning', 15, `color:${BK.yellow};`)}No complete criteria yet. Orbit will save the prose job with a warning and will not invent a rubric.</div>`}</div>`;

    const codeRubricBlock = bSectionHtml(BK.opinion, 'gavel', 'Inside “Quality” · how Apollo will judge', null,
      `<span style="display:inline-flex;align-items:center;gap:4px;font-size:9.5px;font-weight:700;letter-spacing:0.6px;
        text-transform:uppercase;color:${BK.opinion};background:${BK.opinionDim};border:1px solid ${BK.opinionLine};
        padding:2px 7px;border-radius:4px">${icon('gavel', 10)} Opinion</span>`)
      + `<div class="bench-card"><div class="accent" style="background:${BK.opinion}"></div>
      <div style="display:flex;gap:7px;flex-wrap:wrap;margin-bottom:14px">
        ${BENCH_RUBRIC.templates.map((t) => `<button class="bench-pillbtn${B.rubricTmpl === t ? ' on' : ''}" onclick="_benchB('rubricTmpl','${esc(t)}')">${esc(t)}</button>`).join('')}</div>
      <div style="font-size:11.5px;color:${BK.textMuted};margin-bottom:12px;line-height:1.5">
        Each question is scoped so a model can answer it reliably. <strong style="color:${BK.text}">You</strong>
        set the weight — that's what turns Apollo's judgments into a ranking. Click a weight to cycle it.</div>
      ${BENCH_RUBRIC.items.map((it, i) => {
        const w = RUBRIC_WEIGHTS[B.rubricW[it.id]] || RUBRIC_WEIGHTS.info;
        return `<div style="display:flex;align-items:center;gap:12px;padding:9px 0;
          border-bottom:${i === BENCH_RUBRIC.items.length - 1 ? 'none' : `1px solid ${BK.bg}`}">
          <span style="font-size:13px;color:${BK.text};flex:1">${esc(it.q)}</span>
          <button class="bench-chip" onclick="_benchB('rubric','${it.id}')" style="color:${w.c};background:${w.bg};border-color:${w.line}">
            ${icon(w.icon, 11)}${w.label}</button></div>`;
      }).join('')}</div>`;
    const rubricBlock = B.type === 'prose' ? proseRubricBlock : codeRubricBlock;
    const secondEvaluatorBlock = bSectionHtml(BK.opinion, 'group', 'Independent review')
      + `<label data-bench-second-evaluator-control style="display:flex;align-items:flex-start;gap:10px;padding:13px 15px;margin-bottom:24px;
        background:${B.secondEvaluatorEnabled ? BK.opinionSoft : BK.surface};border:1px solid ${B.secondEvaluatorEnabled ? BK.opinionLine : BK.border};border-radius:11px;cursor:pointer">
        <input type="checkbox" onchange="_benchB('secondEvaluator',this.checked)"${B.secondEvaluatorEnabled ? ' checked' : ''} style="margin-top:3px">
        <span><strong style="display:block;font-size:12.5px;color:${BK.textHi}">Use a second independent judge</strong>
        <span style="display:block;margin-top:3px;font-size:11.5px;line-height:1.45;color:${BK.textMuted}">Off by default. This runs a different evaluator on every result and roughly doubles review spend; Orbit records both scores and flags large disagreements.</span></span></label>`;

    const stickyBar = `<div class="bench-stickybar">
      <label style="display:flex;align-items:center;gap:9px;margin-bottom:11px;cursor:pointer" onclick="_benchB('contribute')">
        <span style="width:18px;height:18px;border-radius:5px;border:1.5px solid ${B.contribute ? BK.green : BK.borderHi};
          background:${B.contribute ? BK.green : 'transparent'};display:grid;place-items:center;flex-shrink:0">
          ${B.contribute ? icon('check', 12, 'color:#fff;') : ''}</span>
        ${icon('hub', 15, `color:${BK.green};`)}
        <span style="font-size:11.5px;color:${BK.text}">Contribute this run's <strong>metrics</strong> to the
          corpus and get the field back.<span style="color:${BK.textMuted}"> Numbers only — never your code or
          prompt. Optional; decide later too.</span></span></label>
      <div style="display:flex;align-items:center;gap:18px">
        <div style="display:flex;align-items:baseline;gap:9px">
          <span style="font-size:11px;font-weight:700;color:${BK.textMuted};text-transform:uppercase;letter-spacing:0.6px">This run</span>
          <span class="bench-mono" style="font-size:24px;font-weight:700;color:${BK.amberHi}">~$${est.toFixed(2)}</span>
          <span style="font-size:12px;color:${BK.textMuted}">across ${rows.length} model${rows.length !== 1 ? 's' : ''} × ${B.n} run${B.n !== 1 ? 's' : ''} = ${rows.length * B.n} runs</span></div>
        <div style="flex:1"></div>
        <span style="font-size:11.5px;font-weight:600;color:${BK.textMuted}"
          title="Hard spend cap. Orbit stops launching new runs once the projected total would exceed it.">Spend cap</span>
        <div style="display:inline-flex;align-items:center;gap:4px;padding:6px 11px;background:${BK.surface};
          border:1px solid ${overCap ? BK.redLine : BK.border};border-radius:9px">
          <span class="bench-mono" style="color:${BK.textMuted}">$</span>
          <input type="number" value="${B.cap}" oninput="_benchB('capLive',this.value)" onchange="_benchB('cap',this.value)" style="width:46px;border:none;
            background:transparent;outline:none;font-family:${BK.mono};font-size:14px;font-weight:600;color:${BK.textHi}"></div>
        ${overCap ? `<span style="display:inline-flex;align-items:center;gap:5px;font-size:11px;color:${BK.red};font-weight:600">
          ${icon('error', 14, "font-variation-settings:'FILL' 1;")}over cap</span>` : ''}
        <button class="bench-btn bench-btn-lg bench-btn-glow" style="opacity:${overCap || rows.length < 2 || B.submitting || !promptReady ? 0.5 : 1};
          ${B.submitting || !promptReady || overCap || rows.length < 2 ? 'pointer-events:none;' : ''}"
          onclick="_benchB('run')">${B.submitting
            ? `<span class="bench-spin" style="display:inline-flex">${icon('progress_activity', 16)}</span>Starting…`
            : icon('play_arrow', 16, "font-variation-settings:'FILL' 1;") + 'Run benchmark'}</button></div>
      ${B.submitError ? `<div style="display:flex;gap:9px;align-items:flex-start;margin-top:10px;padding:10px 13px;
        background:${BK.redDim};border:1px solid ${BK.redLine};border-radius:10px">
        ${icon('error', 15, `color:${BK.red};flex-shrink:0;margin-top:1px;font-variation-settings:'FILL' 1;`)}
        <span style="font-size:12px;color:${BK.textHi};line-height:1.5">${esc(B.submitError)}</span></div>` : ''}</div>`;

    return doorSwitch + `<div style="padding-bottom:90px">` + replayPickerHtml() + typeBlock + modeToggle + responseFormatBlock + apiRequestBlock + sweepPreset + rowsHtml + contextModeBlock + memtraceConditionBlock + fidelityBlock + promptBlock
      + `<div style="display:grid;grid-template-columns:300px 1fr;gap:18px;margin:24px 0">`
      + `<div>${runsBlock}</div><div>${execBlock}</div></div>`
      + axisBlock + `<div style="height:24px"></div>` + condBlock + `<div style="height:24px"></div>` + rubricBlock + `<div style="height:24px"></div>` + secondEvaluatorBlock
      + stickyBar + `</div>`;
  }

  // Builder action dispatch. Value-only inputs (prompt/verify/cap/labels) do
  // NOT re-render — a full re-render would eat the focused input mid-keystroke.
  function _benchB(action, a, b, c) {
    if (!B) builderInit();
    const score = window.BenchScore;
    const rows = B.rows[B.mode];
    switch (action) {
      case 'loadReplays': void loadReplayPicker(); return;
      case 'replay':
        if (a) { void loadReplayPicker(a); return; }
        B.replayRequest = (B.replayRequest || 0) + 1;
        B.replayLoading = false; B.replayId = ''; B.replay = null; break;
      case 'door': B.door = a; break;
      case 'type':
        B.replayId = ''; B.replay = null;
        B.type = ['prose', 'media', 'dataset'].includes(a) ? a : 'code';
        if (B.type === 'dataset') { B.mode = 'api'; B.ctxLoad = 'cold'; loadDatasets(); break; }
        if (B.type === 'media') { B.mode = 'api'; loadMediaCatalog(); break; }
        if (B.type === 'prose') { B.responseFormat = 'raw'; }
        else {
          if (B.responseFormat === 'raw') B.responseFormat = 'diff';
          for (const row of B.rows.agentic) {
            if (['opencode', 'grok', 'agy'].includes(row.agent)) {
              row.agent = 'claude-code';
              row.model = '';
              resetInvalidRowModel(row);
            }
          }
        }
        break;
      case 'mode': B.mode = a; B.replayId = ''; B.replay = null; break;
      case 'responseFormat': B.responseFormat = a === 'raw' ? 'raw' : 'diff'; break;
      case 'contextMode': B.contextMode = normalizeContextMode(a); break;
      case 'memtraceCondition': B.memtraceCondition = normalizeMemtraceCondition(a, 'on') === 'off' ? 'off' : 'on'; break;
      case 'fidelity': B.fidelity = !B.fidelity; break;
      case 'fidelitySurfaces': B.fidelitySurfaces = String(a || '').slice(0, 2000); return; // value-only — keep focus
      case 'exec': B.exec = a; break;
      case 'ctx': if (a === 'cold' || warmContextAvailable()) B.ctxLoad = a; break;
      case 'n': B.n = Math.max(1, Math.min(12, a)); break;
      case 'capLive': B.cap = Number(a) || 0; return; // value-only — keep focus
      case 'cap': B.cap = Number(a) || 0; break;      // change event — re-render
      case 'prompt': B.prompt = a; return;
      case 'verify': B.verify = a; return;
      case 'systemPrompt': B.systemPrompt = a; return;
      case 'outputSchema': B.outputSchema = a; return;
      case 'criterionLabel': B.rubric[a].label = b; return;
      case 'criterionPass': B.rubric[a].passCondition = b; return;
      case 'addCriterion': B.rubric.push({ label: '', passCondition: '' }); break;
      case 'removeCriterion': B.rubric.splice(a, 1); break;
      case 'rowLabel': rows[a].label = b; return;
      case 'rowField':
        rows[a][b] = c;
        if (b === 'model' && B.mode === 'agentic' && ['opencode', 'grok', 'agy'].includes(rows[a].agent)) return;
        if (B.mode !== 'api' && b === 'agent') {
          const tierOptions = agentEffortOptions(c);
          if (!tierOptions.includes(rows[a].tier || '—')) rows[a].tier = '—';
        }
        if (b === 'agent' || b === 'provider') resetInvalidRowModel(rows[a]);
        break;
      case 'sweepModel': B.sweepModelKey = a; break;
      case 'effortSweep': {
        if (!String(B.prompt || '').trim()) {
          B.submitError = 'Write the one task in the Prompt section before generating an effort sweep.';
          break;
        }
        const model = effortSweepModelEntries().find((entry) => entry.modelKey === B.sweepModelKey) || effortSweepModelEntries()[0];
        const capability = model && BENCH_EFFORT_CAPABILITIES.entries[model.modelKey || `${model.provider}:${model.id}`];
        const sweepRows = effortSweepConfigRows(model, capability);
        if (sweepRows.length < 2) {
          B.submitError = 'This model does not expose enough supported effort levels to form a curve.';
          break;
        }
        B.mode = 'api';
        B.rows.api = sweepRows.map((row) => ({ ...row, id: 'n' + (++B.rowSeq) }));
        B.sweepModelKey = model.modelKey;
        B.submitError = '';
        break;
      }
      case 'addRow':
        if (B.mode === 'api') {
          const provider = providerListFromCatalog()[0] || 'anthropic';
          const row = { id: 'n' + (++B.rowSeq), label: 'New model', provider, model: '', effort: '' };
          rows.push(row);
          resetInvalidRowModel(row);
        } else {
          const row = { id: 'n' + (++B.rowSeq), label: 'New config', agent: 'claude-code', model: '', tier: 'medium' };
          rows.push(row);
          resetInvalidRowModel(row);
        }
        break;
      case 'removeRow': rows.splice(a, 1); break;
      case 'axis': B.axisW[a] = b; B.axisTmpl = 'Custom'; break;
      case 'axisTmpl': B.axisTmpl = a; if (score) B.axisW = { ...score.SCORE_TEMPLATES[a] }; break;
      case 'rubricTmpl': B.rubricTmpl = a; break;
      case 'rubric': B.rubricW[a] = RUBRIC_CYCLE[(RUBRIC_CYCLE.indexOf(B.rubricW[a]) + 1) % RUBRIC_CYCLE.length]; break;
      case 'contribute': B.contribute = !B.contribute; break;
      case 'secondEvaluator': B.secondEvaluatorEnabled = a === true; break;
      case 'run': submitBuilder(); return;
      default: return;
    }
    render();
  }

  // ── Builder submit (#4444): POST the allowlisted payload, then the monitor ─
  // The payload never carries mock/preview/consent state — buildBenchmarkJobPayload
  // enforces the allowlist. A failed POST shows a plain-English error; the
  // button is never a silent dead end.
  function submitBuilder() {
    if (!B || B.submitting) return;
    if (B.type === 'dataset') { submitDatasetBuilder(); return; }
    if (B.type === 'media') { submitMediaBuilder(); return; }
    const rows = B.rows[B.mode];
    rows.forEach(resetInvalidRowModel);
    if (rows.length < 2) { B.submitError = 'Add at least two models to compare.'; render(); return; }
    if (!String(B.prompt || '').trim()) { B.submitError = 'Write the prompt every model should get.'; render(); return; }
    const emptyRow = rows.find((r) => !r.model);
    if (emptyRow) {
      B.submitError = B.mode === 'api'
        ? 'One or more providers have no configured models. Add models in Settings → Model Tiers.'
        : 'One or more agents have no configured models. Add models in Settings → Model Tiers.';
      render();
      return;
    }
    const payload = buildBenchmarkJobPayload({
      mode: B.mode, prompt: B.prompt, verificationCmd: B.verify,
      replayId: B.replayId,
      type: B.type,
      rubric: B.rubric,
      responseFormat: B.responseFormat,
      systemPrompt: B.systemPrompt,
      outputSchema: B.outputSchema,
      // the builder's context-load condition applies per config row
      configs: rows.map((r) => ({ ...r, contextLoad: effectiveCtxLoad() })),
      runsPerModel: B.n, execMode: B.exec, capUsd: B.cap,
      contextMode: B.contextMode,
      memtraceCondition: B.memtraceCondition,
      sweepFidelity: B.type === 'code' && B.fidelity ? { surfaces: B.fidelitySurfaces } : null,
      secondEvaluatorEnabled: B.secondEvaluatorEnabled,
      attachments: B.mode === 'api' || B.type === 'prose' ? B.attachments : [],
      project: activeBenchProject(),
    });
    B.submitting = true; B.submitError = null; render();
    benchService.createJob(payload).then((res) => {
      if (B) { B.submitting = false; B.submitError = null; }
      _benchNav('run', res.id, { justCreated: true });
    }).catch((err) => {
      if (!B) return;
      B.submitting = false;
      B.submitError = `Couldn't start the benchmark: ${err.message}`;
      render();
    });
  }

  // ── New benchmark — Guided wizard (bench-simple.jsx) ──────────────────────
  let W = null;
  function wizardInit() {
    W = {
      step: 0, goal: 'balance', text: '', howSent: 'sharpen',
      // The curated catalog is the default surface, not a paid default run.
      // Nothing is preselected until the operator chooses it.
      sel: new Set(), advancedOpen: false, modelSearch: '',
      n: 3, attachments: [], imageError: '', secondEvaluatorEnabled: false,
    };
  }

  function modeSwitchHtml(mode) {
    const opts = [
      { id: 'guided', icon: 'explore', label: 'Guided', sub: 'we walk you through it' },
      { id: 'advanced', icon: 'tune', label: 'Advanced', sub: 'every control, your way' },
    ];
    const note = mode === 'guided'
      ? `Know exactly what you want? <strong style="color:${BK.amberHi}">Advanced</strong> gives you providers, effort levels, rubric weights and parallelism.`
      : `First time, or just want it simple? <strong style="color:${BK.amberHi}">Guided</strong> sets it all up for you in a few plain questions.`;
    return `<div style="display:flex;align-items:center;gap:14px;margin-bottom:20px">
      <div style="display:inline-flex;background:${BK.surface};border:1px solid ${BK.border};border-radius:13px;
        padding:4px;box-shadow:${BK.shadowSoft}">
        ${opts.map((o) => {
          const on = mode === o.id;
          return `<button onclick="_benchB('door','${o.id}')" style="display:inline-flex;align-items:center;gap:9px;
            padding:9px 16px;border-radius:10px;border:none;cursor:pointer;font-family:${BK.sans};
            background:${on ? BK.amber : 'transparent'};color:${on ? (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') : BK.text}">
            ${icon(o.icon, 19, `color:${on ? (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') : BK.amber};${on ? "font-variation-settings:'FILL' 1;" : ''}`)}
            <span style="text-align:left;line-height:1.2">
              <span style="display:block;font-size:13.5px;font-weight:700">${o.label}</span>
              <span style="display:block;font-size:10px;opacity:${on ? 0.9 : 0.7}">${o.sub}</span></span></button>`;
        }).join('')}
      </div>
      <span style="font-size:12px;color:${BK.textMuted};line-height:1.45;max-width:280px">${note}</span></div>`;
  }

  function stepperHtml(current) {
    return `<div style="display:flex;align-items:center;margin-bottom:28px">`
      + WIZARD_STEPS.map((s, i) => {
        const done = i < current, active = i === current;
        const col = STEP_COLORS[i]; const lit = done || active;
        return `<div style="display:flex;align-items:center;gap:8px">
          <span class="bench-mono" style="width:25px;height:25px;border-radius:999px;flex-shrink:0;
            background:${active ? col : done ? bTint(col, 0.15) : BK.surface};
            border:1.5px solid ${lit ? col : BK.borderHi};display:grid;place-items:center;
            color:${active ? (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') : done ? col : BK.textDim};font-size:11.5px;font-weight:700;
            box-shadow:${active ? `0 2px 8px ${bTint(col, 0.4)}` : 'none'}">${done ? icon('check', 14) : i + 1}</span>
          <span style="font-size:12px;font-weight:${active ? 700 : 500};
            color:${active ? BK.textHi : done ? BK.text : BK.textDim};white-space:nowrap">${s}</span></div>`
          + (i < WIZARD_STEPS.length - 1
            ? `<div style="flex:1;height:2px;background:${done ? bTint(col, 0.4) : BK.border};margin:0 11px;min-width:12px"></div>` : '');
      }).join('') + `</div>`;
  }

  function stepHeadHtml(step, color, icn, title, sub) {
    return `<div style="display:flex;align-items:center;gap:11px;margin-bottom:12px">
      <div style="width:42px;height:42px;border-radius:12px;flex-shrink:0;background:${bTint(color, 0.14)};
        border:1px solid ${bTint(color, 0.3)};display:grid;place-items:center">
        ${icon(icn, 23, `color:${color};font-variation-settings:'FILL' 1;`)}</div>
      <div><div style="font-size:11px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:${color}">
        Step ${step} of 5</div>
      <h1 style="margin:2px 0 0;font-size:25px;font-weight:700;letter-spacing:-0.5px;color:${BK.textHi}">${title}</h1></div></div>`
      + (sub ? `<p style="margin:0 0 20px;font-size:14.5px;line-height:1.6;color:${BK.text};max-width:560px">${sub}</p>` : '');
  }

  function wizFooterHtml(color, opts) {
    const { back = true, next, disabled, counter } = opts || {};
    return `<div style="display:flex;align-items:center;gap:12px;margin-top:26px">
      <button class="bench-btn bench-btn-md bench-btn-ghost" ${back ? `onclick="_benchW('back')"` : 'style="opacity:0.4;pointer-events:none"'}>
        ${icon('arrow_back', 14)}Back</button>
      <div style="flex:1"></div>
      ${counter ? `<span style="font-size:12px;color:${BK.textMuted}">${counter}</span>`
        : `<span style="font-size:11.5px;color:${BK.textDim}">${esc(next || '')}</span>`}
      <button class="bench-btn bench-btn-lg bench-btn-glow" onclick="_benchW('next')"
        style="background:${color};box-shadow:0 6px 16px ${bTint(color, 0.4)};opacity:${disabled ? 0.5 : 1}">
        ${icon('arrow_forward', 16)}Next</button></div>`;
  }

  function wizStepGoal() {
    return stepHeadHtml(1, WIZ.goal, 'emoji_objects', 'What matters most for this one?',
      `There's no single "best" AI — it depends what you're after. Tell us your goal and we'll point you to
      the right one when results come in. <strong>You can change this later.</strong>`)
      + `<div style="display:grid;grid-template-columns:1fr 1fr;gap:11px">`
      + INTENTS.map((it) => {
        const on = W.goal === it.id;
        return `<button onclick="_benchW('goal','${it.id}')" style="display:flex;gap:12px;align-items:flex-start;
          text-align:left;padding:14px 15px;border-radius:14px;cursor:pointer;font-family:${BK.sans};
          background:${on ? bTint(it.color, 0.08) : BK.surface};border:1.5px solid ${on ? it.color : BK.border};
          box-shadow:${on ? `0 4px 14px ${bTint(it.color, 0.18)}` : BK.shadowSoft}">
          <div style="width:38px;height:38px;border-radius:11px;flex-shrink:0;
            background:${on ? it.color : bTint(it.color, 0.14)};display:grid;place-items:center">
            ${icon(it.icon, 21, `color:${on ? (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') : it.color};font-variation-settings:'FILL' 1;`)}</div>
          <div style="flex:1">
            <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">
              <span style="font-size:14.5px;font-weight:700;color:${BK.textHi}">${it.label}</span>
              ${it.rec ? `<span style="font-size:8.5px;font-weight:700;color:${it.color};background:${bTint(it.color, 0.14)};padding:1px 6px;border-radius:999px">USUAL PICK</span>` : ''}</div>
            <div style="font-size:12px;color:${BK.textMuted};margin-top:2px;line-height:1.4">${it.sub}</div></div>
          <span style="width:18px;height:18px;border-radius:999px;flex-shrink:0;margin-top:2px;
            border:2px solid ${on ? it.color : BK.borderHi};background:${on ? it.color : 'transparent'};
            display:grid;place-items:center">${on ? icon('check', 11, 'color:#fff;') : ''}</span></button>`;
      }).join('') + `</div>
      <div style="margin-top:16px"><span style="display:inline-flex;align-items:center;gap:4px;font-size:11px;
        color:${BK.textMuted};background:${BK.surfaceLo};border:1px solid ${BK.border};padding:2px 9px;
        border-radius:999px" title="Your goal sets how we rank the results. You can re-rank any time on the results screen.">aka what 'better' means</span></div>`
      + wizFooterHtml(WIZ.goal, { back: false, next: 'Next: describe the task' });
  }

  function wizStepTask() {
    const showPreview = W.howSent === 'sharpen' && W.text;
    const sendOpt = (id, icn, title, sub, rec) => {
      const on = W.howSent === id;
      return `<button onclick="_benchW('howSent','${id}')" style="display:flex;gap:11px;align-items:flex-start;
        text-align:left;padding:12px 14px;border-radius:13px;cursor:pointer;font-family:${BK.sans};
        background:${on ? bTint(WIZ.task, 0.08) : BK.surface};border:1.5px solid ${on ? WIZ.task : BK.border};
        box-shadow:${on ? 'none' : BK.shadowSoft}">
        ${icon(icn, 20, `color:${on ? WIZ.task : BK.textMuted};margin-top:1px;${on ? "font-variation-settings:'FILL' 1;" : ''}`)}
        <div><div style="display:flex;align-items:center;gap:6px">
          <span style="font-size:13px;font-weight:700;color:${BK.textHi}">${title}</span>
          ${rec ? `<span style="font-size:8.5px;font-weight:700;color:${WIZ.task};background:${bTint(WIZ.task, 0.14)};padding:1px 6px;border-radius:999px">SUGGESTED</span>` : ''}</div>
        <div style="font-size:11.5px;color:${BK.textMuted};margin-top:2px;line-height:1.4">${sub}</div></div></button>`;
    };
    return stepHeadHtml(2, WIZ.task, 'edit_note', 'What do you want the AIs to do?',
      `Say it however you like — a quick description or a full, careful prompt. We send the
      <strong>exact same thing</strong> to every AI, so it's a fair test.`)
      + `<textarea oninput="_benchW('textLive',this.value)" onchange="_benchW('text',this.value)"
        placeholder="Type your request here, in your own words…" style="width:100%;box-sizing:border-box;
        min-height:110px;padding:16px 18px;font-size:15px;line-height:1.6;color:${BK.text};font-family:${BK.sans};
        resize:vertical;background:${BK.surface};border:1.5px solid ${bTint(WIZ.task, 0.35)};border-radius:14px;
        outline:none;box-shadow:${BK.shadowSoft}">${esc(W.text)}</textarea>
      ${attachmentPickerHtml(W.attachments, W.imageError, 'wizard', WIZ.task)}
      <div style="display:flex;align-items:center;gap:10px;margin:10px 0 16px;flex-wrap:wrap">
        <button onclick="_benchW('example')" style="display:inline-flex;align-items:center;gap:6px;font-size:12px;
          font-weight:600;color:${WIZ.task};background:${bTint(WIZ.task, 0.1)};border:1px dashed ${bTint(WIZ.task, 0.4)};
          border-radius:999px;padding:5px 12px;cursor:pointer;font-family:${BK.sans}">${icon('auto_fix_high', 14)}Use an example</button>
        <span style="font-size:11.5px;color:${BK.textMuted}">Orbit can pull this from a chat, too.</span></div>
      <div style="font-size:12px;font-weight:700;color:${BK.textHi};margin-bottom:8px">How should we send it?</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px">
        ${sendOpt('exact', 'format_quote', 'Run my exact words', "Send exactly what I typed — don't change a thing.")}
        ${sendOpt('sharpen', 'auto_awesome', 'Let Orbit sharpen it', "Orbit turns it into a clear prompt. You'll see it first.", true)}</div>
      ${showPreview ? `<div style="background:${BK.surface};border:1px solid ${bTint(WIZ.task, 0.35)};border-radius:13px;
        overflow:hidden;margin-bottom:8px">
        <div style="display:flex;align-items:center;gap:8px;padding:9px 14px;background:${bTint(WIZ.task, 0.08)};
          border-bottom:1px solid ${bTint(WIZ.task, 0.2)}">
          ${icon('auto_awesome', 15, `color:${WIZ.task};font-variation-settings:'FILL' 1;`)}
          <span style="font-size:11.5px;font-weight:700;color:${WIZ.task}">Orbit will send this to every model</span>
          <div style="flex:1"></div>
          <span class="bench-mono" style="font-size:10.5px;color:${BK.textMuted}">identical to all · editable</span></div>
        <div style="padding:13px 15px;font-size:13px;line-height:1.6;color:${BK.text}">${esc(WIZ_SHARPENED)}</div></div>` : ''}`
      + wizFooterHtml(WIZ.task, { next: 'Next: pick which AIs', disabled: !W.text });
  }

  function wizStepModels() {
    const all = allModelEntries();
    const curated = all.filter(modelIsCurated);
    const query = String(W.modelSearch || '').trim().toLowerCase();
    const advanced = all.filter((m) => !query
      || `${m.displayName} ${m.id} ${providerDisplayName(m.provider)}`.toLowerCase().includes(query));
    const groupHtml = (models, surface) => {
      const groups = new Map();
      for (const model of models) {
        if (!groups.has(model.provider)) groups.set(model.provider, []);
        groups.get(model.provider).push(model);
      }
      if (!groups.size) return `<div style="padding:18px;text-align:center;color:${BK.textMuted};font-size:12px;
        border:1px dashed ${BK.borderHi};border-radius:11px">No models match this search.</div>`;
      return Array.from(groups.entries()).map(([provider, entries]) => {
        const color = PROV_COLORS[provider] || BK.amber;
        return `<section data-bench-model-provider="${esc(provider)}" style="margin-bottom:14px">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:7px">
            <span style="width:8px;height:8px;border-radius:999px;background:${color}"></span>
            <span style="font-size:12px;font-weight:800;color:${color}">${esc(providerDisplayName(provider))}</span>
            <span class="bench-mono" style="font-size:9.5px;color:${BK.textDim}">${entries.length}</span></div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">${entries.map((model) => {
            const on = W.sel.has(model.modelKey);
            return `<button data-bench-model-surface="${surface}" data-bench-model-key="${esc(model.modelKey)}"
              onclick="_benchW('toggle','${jsArg(model.modelKey)}')" style="display:flex;align-items:flex-start;gap:10px;
              padding:11px 12px;border-radius:12px;cursor:pointer;text-align:left;font-family:${BK.sans};
              background:${on ? bTint(color, 0.07) : BK.surface};border:1.5px solid ${on ? color : BK.border};
              box-shadow:${on ? 'none' : BK.shadowSoft}">
              <span style="width:18px;height:18px;margin-top:1px;border-radius:5px;flex-shrink:0;border:2px solid ${on ? color : BK.borderHi};
                background:${on ? color : 'transparent'};display:grid;place-items:center">${on ? icon('check', 12, 'color:#fff;') : ''}</span>
              <span style="flex:1;min-width:0">
                <span style="display:block;font-size:13px;font-weight:750;color:${BK.textHi};overflow:hidden;text-overflow:ellipsis">${esc(model.displayName)}</span>
                <span class="bench-mono" style="display:block;font-size:9.5px;color:${BK.textDim};margin:2px 0 5px;overflow:hidden;text-overflow:ellipsis">${esc(model.id)}</span>
                ${modelBadgeHtml(model)}
                ${model.requiresApiKey === true && model.hasApiKey === false
                  ? `<span style="display:block;margin-top:6px;font-size:10.5px;color:${BK.red}">No API key configured — add one in Vault.</span>` : ''}
              </span></button>`;
          }).join('')}</div></section>`;
      }).join('');
    };
    const estimatedRows = W.sel.size * W.n;
    const estimatedCost = (14.0 / 9) * W.sel.size * W.n;
    return stepHeadHtml(3, WIZ.models, 'hub', 'Which AIs should we compare?',
      'Your curated models are shown first. None are selected automatically, so a paid run never starts by surprise.')
      + `<div data-bench-curated-surface="true" style="padding:13px 14px;margin-bottom:14px;background:${BK.surfaceHi};
          border:1px solid ${BK.border};border-radius:12px">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px">
            ${icon('verified', 16, `color:${BK.green};`)}
            <strong style="font-size:13px;color:${BK.textHi}">Curated models</strong>
            <span style="font-size:11px;color:${BK.textMuted}">${curated.length} configured for production use · select at least two</span></div>
          ${groupHtml(curated, 'curated')}</div>`
      + `<button onclick="_benchW('advanced')" style="display:flex;align-items:center;gap:8px;width:100%;padding:10px 13px;
          margin-bottom:${W.advancedOpen ? 10 : 16}px;border-radius:10px;border:1px dashed ${BK.borderHi};
          background:${BK.surface};color:${BK.amberHi};font:700 12px ${BK.sans};cursor:pointer">
          ${icon(W.advancedOpen ? 'expand_less' : 'add_circle', 16)}
          ${W.advancedOpen ? 'Hide full catalog' : 'Compare another model'}
          <span style="margin-left:auto;color:${BK.textMuted};font-weight:500">${all.length} models available</span></button>`
      + (W.advancedOpen ? `<div data-bench-advanced-catalog="true" style="padding:13px 14px;margin-bottom:16px;
          background:${BK.surfaceLo};border:1px solid ${BK.border};border-radius:12px">
          <label style="display:flex;align-items:center;gap:8px;padding:8px 10px;margin-bottom:12px;background:var(--parchment-surface);
            border:1px solid ${BK.border};border-radius:9px">${icon('search', 15, `color:${BK.textMuted};`)}
            <input data-bench-model-search="true" value="${esc(W.modelSearch)}" oninput="_benchW('search',this.value)"
              placeholder="Search model name or provider" style="flex:1;border:0;outline:0;font:12px ${BK.sans};color:${BK.textHi}"></label>
          <div style="font-size:11px;color:${BK.textMuted};line-height:1.45;margin-bottom:12px">
            Full catalog, including non-curated, preview, and older models. Availability and support badges are independent.</div>
          ${groupHtml(advanced, 'advanced')}</div>` : '')
      + `<div data-bench-selection-estimate="true" style="display:flex;align-items:center;gap:10px;padding:10px 13px;
          background:${W.sel.size ? BK.amberDim : BK.surfaceLo};border:1px solid ${W.sel.size ? BK.amberLine : BK.border};
          border-radius:10px;margin-bottom:12px">
          ${icon('payments', 15, `color:${BK.amber};`)}
          <span style="font-size:11.5px;color:${BK.text}"><strong>${W.sel.size} selected</strong> · ${estimatedRows} result rows
          · estimated cost ~${money(estimatedCost)}. Final cost depends on response length; unavailable prices do not block a run.</span></div>`
      + wizFooterHtml(WIZ.models, { disabled: W.sel.size < 2,
        counter: `Comparing <strong style="color:${BK.textHi}">${W.sel.size}</strong> model${W.sel.size !== 1 ? 's' : ''}` });
  }

  function wizStepCareful() {
    return stepHeadHtml(4, WIZ.careful, 'rule', 'How careful should we be?',
      `AIs don't give the same answer every time. Running each one a few times shows whether a result is
      <strong>dependable</strong> or a <strong>one-off</strong>.`)
      + `<div style="display:flex;flex-direction:column;gap:10px">`
      + CARE.map((c) => {
        const on = W.n === c.n;
        return `<button onclick="_benchW('n',${c.n})" style="display:flex;gap:13px;align-items:center;text-align:left;
          padding:14px 16px;border-radius:14px;cursor:pointer;font-family:${BK.sans};
          background:${on ? bTint(c.color, 0.08) : BK.surface};border:1.5px solid ${on ? c.color : BK.border};
          box-shadow:${on ? `0 4px 14px ${bTint(c.color, 0.16)}` : BK.shadowSoft}">
          <div style="width:40px;height:40px;border-radius:11px;flex-shrink:0;
            background:${on ? c.color : bTint(c.color, 0.14)};display:grid;place-items:center">
            ${icon(c.icon, 22, `color:${on ? (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') : c.color};font-variation-settings:'FILL' 1;`)}</div>
          <div style="flex:1">
            <div style="display:flex;align-items:center;gap:8px">
              <span style="font-size:15px;font-weight:700;color:${BK.textHi}">${c.label}</span>
              <span style="font-size:11.5px;color:${c.color};font-weight:600">${c.sub}</span>
              ${c.rec ? `<span style="font-size:8.5px;font-weight:700;color:${c.color};background:${bTint(c.color, 0.14)};padding:1px 6px;border-radius:999px">RECOMMENDED</span>` : ''}</div>
            <div style="font-size:12px;color:${BK.textMuted};margin-top:3px;line-height:1.45">${c.note}</div></div>
          <span class="bench-mono" style="font-size:13px;font-weight:700;color:${c.color};
            background:${bTint(c.color, 0.12)};padding:4px 10px;border-radius:8px">~${c.mult} cost</span></button>`;
      }).join('') + `</div>`
      + wizFooterHtml(WIZ.careful, { next: 'Next: review & run' });
  }

  function wizStepReview() {
    const names = wizardSelectedEntries().map((model) => model.displayName);
    const goal = INTENTS.find((i) => i.id === W.goal) || INTENTS[0];
    const est = (14.0 / 9) * names.length * W.n; // mock estimate, same basis as the builder
    const taskText = W.howSent === 'sharpen' ? WIZ_SHARPENED : W.text;
    const row = (color, icn, label, value) => `<div style="display:flex;gap:13px;padding:13px 16px;
      background:${BK.surface};border-bottom:1px solid ${BK.bg};align-items:flex-start">
      <div style="width:30px;height:30px;border-radius:8px;flex-shrink:0;background:${bTint(color, 0.13)};
        display:grid;place-items:center">${icon(icn, 16, `color:${color};font-variation-settings:'FILL' 1;`)}</div>
      <div style="flex:1;min-width:0">
        <div style="font-size:10.5px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;
          color:${BK.textMuted};margin-bottom:3px">${label}</div>
        <div style="font-size:13.5px;color:${BK.textHi};line-height:1.45">${value}</div></div></div>`;
    return stepHeadHtml(5, WIZ.review, 'fact_check', "Here's the plan",
      'One last look before we start. Nothing runs until you say go.')
      + `<div style="border-radius:16px;overflow:hidden;box-shadow:${BK.shadowCard};border:1px solid ${bTint(WIZ.review, 0.3)}">`
      + row(WIZ.goal, 'emoji_objects', 'Your goal',
        `<span style="display:inline-flex;align-items:center;gap:7px">${icon(goal.icon, 15, `color:${goal.color};`)}${goal.label}</span>`)
      + row(WIZ.task, 'edit_note', 'The task', esc(taskText.length > 90 ? taskText.slice(0, 90) + '…' : taskText))
      + row(WIZ.models, 'hub', 'Comparing',
        `<span style="display:flex;flex-wrap:wrap;gap:5px">${names.map((a) =>
          `<span style="font-size:11.5px;font-weight:600;color:${BK.text};background:${BK.surfaceLo};
            border:1px solid ${BK.border};padding:2px 9px;border-radius:999px">${esc(a)}</span>`).join('')}</span>`)
      + row(WIZ.careful, 'rule', 'How careful',
        `${W.n} run${W.n > 1 ? 's' : ''} each — ${W.n === 1 ? 'quick look' : W.n === 3 ? 'more reliable' : 'very thorough'} (${W.n * names.length} runs total)`)
      + `</div>
      <label data-bench-second-evaluator-control style="display:flex;align-items:flex-start;gap:10px;margin-top:14px;padding:12px 14px;
        background:${W.secondEvaluatorEnabled ? BK.opinionSoft : BK.surface};border:1px solid ${W.secondEvaluatorEnabled ? BK.opinionLine : BK.border};border-radius:12px;cursor:pointer">
        <input type="checkbox" onchange="_benchW('secondEvaluator',this.checked)"${W.secondEvaluatorEnabled ? ' checked' : ''} style="margin-top:3px">
        <span><strong style="display:block;font-size:12.5px;color:${BK.textHi}">Use a second independent judge</strong>
        <span style="display:block;margin-top:3px;font-size:11.5px;line-height:1.45;color:${BK.textMuted}">Off by default. A different evaluator grades every result independently, roughly doubling review spend; both scores and large disagreements appear in the verdict.</span></span></label>
      <div style="display:flex;align-items:center;gap:16px;margin-top:16px;padding:16px 18px;
        background:${bTint(WIZ.review, 0.07)};border:1px solid ${bTint(WIZ.review, 0.3)};border-radius:14px">
        <div><div style="font-size:11px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;
          color:${BK.textMuted}">Estimated cost</div>
        <div style="display:flex;align-items:baseline;gap:8px">
          <span class="bench-mono" style="font-size:26px;font-weight:700;color:${WIZ.review}">~$${est.toFixed(0)}</span>
          <span style="font-size:12px;color:${BK.textMuted}">across ${names.length} AIs × ${W.n} runs</span></div></div>
        <div style="flex:1"></div>
        <div style="text-align:right">
          <span style="font-size:11.5px;font-weight:600;color:${BK.textMuted}"
            title="A hard limit. Orbit stops launching runs before the bill could pass this.">Won't spend over</span>
          <div class="bench-mono" style="font-size:18px;font-weight:700;color:${BK.textHi}">$20.00</div></div></div>
      <div style="display:flex;gap:10px;margin-top:14px;padding:11px 14px;background:${BK.surfaceHi};
        border:1px solid ${BK.border};border-radius:12px">
        ${icon('shield', 17, `color:${BK.green};flex-shrink:0;margin-top:1px;font-variation-settings:'FILL' 1;`)}
        <span style="font-size:12.5px;color:${BK.text};line-height:1.5">Each AI works on its own private copy
        of your code. You'll pick one winner at the end — nothing touches your real project until then.</span></div>
      ${W.submitError ? `<div style="display:flex;gap:9px;align-items:flex-start;margin-top:14px;padding:10px 13px;
        background:${BK.redDim};border:1px solid ${BK.redLine};border-radius:10px">
        ${icon('error', 15, `color:${BK.red};flex-shrink:0;margin-top:1px;font-variation-settings:'FILL' 1;`)}
        <span style="font-size:12px;color:${BK.textHi};line-height:1.5">${esc(W.submitError)}</span></div>` : ''}
      <div class="bench-wide-run-inline" style="display:flex;align-items:center;gap:10px;margin-top:24px">
        <button class="bench-btn bench-btn-md bench-btn-ghost" onclick="_benchW('back')">${icon('arrow_back', 14)}Back</button>
        <div style="flex:1"></div>
        <button class="bench-btn bench-btn-lg bench-btn-glow" onclick="_benchW('start')"
          style="background:${WIZ.review};box-shadow:0 6px 16px ${bTint(WIZ.review, 0.4)};
          opacity:${W.submitting ? 0.6 : 1};${W.submitting ? 'pointer-events:none;' : ''}">
          ${W.submitting
            ? `<span class="bench-spin" style="display:inline-flex">${icon('progress_activity', 16)}</span>Starting…`
            : icon('play_arrow', 16, "font-variation-settings:'FILL' 1;") + 'Start the benchmark'}</button></div>`;
  }

  function wizardHtml() {
    if (!W) wizardInit();
    const bodies = [wizStepGoal, wizStepTask, wizStepModels, wizStepCareful, wizStepReview];
    return modeSwitchHtml('guided') + stepperHtml(W.step)
      + `<div style="max-width:640px">${bodies[W.step]()}</div>`;
  }

  function _benchW(action, a) {
    if (!W) wizardInit();
    switch (action) {
      case 'goal': W.goal = a; break;
      case 'textLive': W.text = a; return; // keep focus while typing
      case 'text': W.text = a; break;      // blur — re-render (preview + Next state)
      case 'example': W.text = WIZ_EXAMPLE; break;
      case 'howSent': W.howSent = a; break;
      case 'toggle': W.sel.has(a) ? W.sel.delete(a) : W.sel.add(a); break;
      case 'advanced': W.advancedOpen = !W.advancedOpen; break;
      case 'search': W.modelSearch = a; break;
      case 'n': W.n = a; break;
      case 'secondEvaluator': W.secondEvaluatorEnabled = a === true; break;
      case 'back': W.step = Math.max(0, W.step - 1); break;
      case 'next': {
        if (W.step === 1 && !W.text) return;
        if (W.step === 2 && W.sel.size < 2) return;
        W.step = Math.min(4, W.step + 1);
        break;
      }
      case 'start': submitWizard(); return;
      default: return;
    }
    render();
  }

  // ── Wizard submit (#4444): the user's EXACT words go in the payload — the
  // "sharpen" preview is visual-only and never sent. Same allowlist + same
  // after-action rules as the builder.
  function submitWizard() {
    if (!W || W.submitting) return;
    const configs = wizardSelectedEntries().map((model) => ({
      // The label is captured in the job payload and remains historical.
      label: model.displayName,
      provider: model.provider,
      model: model.id,
    }));
    const payload = buildBenchmarkJobPayload({
      mode: 'api', prompt: W.text, configs,
      runsPerModel: W.n, execMode: 'background', capUsd: 20,
      secondEvaluatorEnabled: W.secondEvaluatorEnabled,
      attachments: W.attachments,
      project: activeBenchProject(),
    });
    W.submitting = true; W.submitError = null; render();
    benchService.createJob(payload).then((res) => {
      if (W) { W.submitting = false; W.submitError = null; }
      _benchNav('run', res.id, { justCreated: true });
    }).catch((err) => {
      if (!W) return;
      W.submitting = false;
      W.submitError = `Couldn't start the benchmark: ${err.message}`;
      render();
    });
  }

  function builderSummaryRailHtml() {
    if (!B) builderInit();
    if (B.type === 'media' && B.door !== 'guided') return `<div class="bench-rail-card">Image / Video · API mode<p>${B.mediaRows.length} models × ${B.n} variations. One artifact per run.</p><p>Projected price unavailable here; checked before each launch against the spend cap.</p></div>`;
    const isGuided = B.door === 'guided';
    const rows = isGuided
      ? (() => {
          if (!W) wizardInit();
          return wizardSelectedEntries().map((model) => ({
            label: model.displayName, provider: model.provider, model: model.id,
          }));
        })()
      : B.rows[B.mode];
    const runs = isGuided ? W.n : B.n;
    const mode = isGuided ? 'api' : B.mode;
    const est = isGuided ? (14.0 / 9) * rows.length * runs : builderEstimate();
    const cap = isGuided ? 20 : B.cap;
    const overCap = est > cap;
    const submitting = isGuided ? W.submitting : B.submitting;
    const canRun = isGuided ? (W.step === 4 && W.text && W.sel.size >= 2 && !submitting) : (rows.length >= 2 && !submitting);
    const click = isGuided ? "_benchW('start')" : "_benchB('run')";
    const buttonLabel = isGuided ? 'Start the benchmark' : 'Run benchmark';
    const modeLabel = mode === 'api' ? 'API mode' : 'Agentic mode';
    const rowList = rows.length
      ? rows.map((r) => `<div style="display:flex;align-items:center;gap:8px;padding:7px 0;border-bottom:1px solid ${BK.bg}">
          <span style="width:7px;height:7px;border-radius:999px;background:${mode === 'api' ? BK.amber : BK.green};flex-shrink:0"></span>
          <span style="font-size:12px;font-weight:600;color:${BK.textHi};line-height:1.3">${esc(r.label || r.model || 'Model')}</span>
        </div>`).join('')
      : `<div style="font-size:12px;color:${BK.textMuted};padding:7px 0">Choose at least two models.</div>`;
    return `<div class="bench-rail-card" data-bench-rail="builder-summary">
      <div class="bench-section-label" style="margin-bottom:12px"><span class="dot"></span><span class="txt">Builder summary</span><span class="rule"></span></div>
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px">
        ${icon(mode === 'api' ? 'api' : 'smart_toy', 16, `color:${BK.amber};`)}
        <span style="font-size:12.5px;font-weight:700;color:${BK.textHi}">${modeLabel}</span>
        <span class="bench-mono" style="margin-left:auto;font-size:11px;color:${BK.textMuted}">${runs} run${runs !== 1 ? 's' : ''} each</span></div>
      <div style="display:flex;flex-direction:column;margin-bottom:13px">${rowList}</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:9px;margin-bottom:13px">
        <div style="padding:10px 11px;background:${BK.surfaceHi};border:1px solid ${BK.border};border-radius:10px">
          <div style="font-size:9.5px;font-weight:700;letter-spacing:0.5px;text-transform:uppercase;color:${BK.textMuted}">Estimated cost</div>
          <div class="bench-mono" style="font-size:20px;font-weight:800;color:${BK.amberHi};margin-top:2px">~$${est.toFixed(isGuided ? 0 : 2)}</div></div>
        <div style="padding:10px 11px;background:${overCap ? BK.redDim : BK.surfaceHi};border:1px solid ${overCap ? BK.redLine : BK.border};border-radius:10px">
          <div style="font-size:9.5px;font-weight:700;letter-spacing:0.5px;text-transform:uppercase;color:${BK.textMuted}">Spend cap</div>
          <div class="bench-mono" style="font-size:20px;font-weight:800;color:${overCap ? BK.red : BK.textHi};margin-top:2px">$${Number(cap || 0).toFixed(2)}</div></div></div>
      ${!isGuided ? `<div style="display:flex;align-items:center;gap:7px;margin-bottom:13px">
        <span style="font-size:11.5px;font-weight:600;color:${BK.textMuted}">Cap</span>
        <div style="display:inline-flex;align-items:center;gap:4px;padding:6px 10px;background:${BK.surface};
          border:1px solid ${overCap ? BK.redLine : BK.border};border-radius:9px;flex:1">
          <span class="bench-mono" style="color:${BK.textMuted}">$</span>
          <input type="number" value="${B.cap}" oninput="_benchB('capLive',this.value)" onchange="_benchB('cap',this.value)" style="width:100%;border:none;
            background:transparent;outline:none;font-family:${BK.mono};font-size:13px;font-weight:600;color:${BK.textHi}"></div></div>` : ''}
      ${overCap ? `<div style="display:flex;align-items:center;gap:6px;margin-bottom:12px;font-size:11.5px;color:${BK.red};font-weight:700">
        ${icon('error', 14, "font-variation-settings:'FILL' 1;")}over cap</div>` : ''}
      <button class="bench-btn bench-btn-lg bench-btn-glow" data-bench-rail-run="true" onclick="${click}"
        style="width:100%;opacity:${canRun && !overCap ? 1 : 0.5};${submitting || !canRun ? 'pointer-events:none;' : ''}">
        ${submitting
          ? `<span class="bench-spin" style="display:inline-flex">${icon('progress_activity', 16)}</span>Starting…`
          : icon('play_arrow', 16, "font-variation-settings:'FILL' 1;") + buttonLabel}</button>
      ${(isGuided && W.step !== 4) ? `<div style="font-size:11px;color:${BK.textMuted};line-height:1.45;margin-top:10px">Finish the guided steps to enable the run.</div>` : ''}
      ${(isGuided ? W.submitError : B.submitError) ? `<div style="display:flex;gap:8px;align-items:flex-start;margin-top:12px;padding:10px 12px;
        background:${BK.redDim};border:1px solid ${BK.redLine};border-radius:10px">
        ${icon('error', 14, `color:${BK.red};flex-shrink:0;margin-top:1px;font-variation-settings:'FILL' 1;`)}
        <span style="font-size:11.5px;color:${BK.textHi};line-height:1.45">${esc(isGuided ? W.submitError : B.submitError)}</span></div>` : ''}</div>`;
  }

  // ── Live Run Monitor (bench-run.jsx) ───────────────────────────────────────
  const BENCH_LIVE = {
    job: 'Fix the sandbox log viewer', mode: 'api', runsPerModel: 3, execMode: 'background',
    capUSD: 20, parallel: 3,
    configs: [
      { id: 'sonnet-med', label: 'Sonnet 4.6 · medium', color: (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)'), state: 'done', runs: [true, true, true], costUSD: 1.86, elapsedS: 72 },
      { id: 'opus-low', label: 'Opus 4.7 · low effort', color: '#C07A45', state: 'done', runs: [true, true, true], costUSD: 4.20, elapsedS: 125 },
      { id: 'opus-high', label: 'Opus 4.7 · high effort', color: (globalThis.orbitThemeColor?.('--parchment-orange') ?? 'var(--parchment-orange)'), state: 'verifying', runs: [true, true, null], runStep: 'verifying run 3 of 3', costUSD: 5.80, elapsedS: 200, live: 'npm test -- --grep "sandbox log"' },
      { id: 'deepseek-pro', label: 'DeepSeek V4 Pro', color: (globalThis.orbitThemeColor?.('--parchment-blue') ?? 'var(--parchment-blue)'), state: 'running', runs: [true, null, null], runStep: 'running run 2 of 3 · applying change', costUSD: 0.14, elapsedS: 96, live: '✓ wrote src/lib/sandbox-logs.ts\n✓ wrote src/components/SandboxLogViewer.tsx\n› running verification…' },
      { id: 'qwen-local', label: 'Qwen 32B · local', color: (globalThis.orbitThemeColor?.('--parchment-yellow') ?? 'var(--parchment-yellow)'), state: 'running', runs: [true, false, null], runStep: 'running run 3 of 3', costUSD: 0.00, elapsedS: 188, note: 'Run 2 failed verification' },
    ],
  };
  const BENCH_FAILED_CONFIG = {
    id: 'codex-gpt', label: 'Codex CLI + GPT-5.5', color: (globalThis.orbitThemeColor?.('--parchment-purple') ?? 'var(--parchment-purple)'), state: 'failed',
    failureMode: 'tool_loop_exhaustion', runs: [true, false, false], costUSD: 2.10, elapsedS: 905,
    detail: 'Continued emitting tool calls after the task resolved, hit the 15-min watch timeout on runs 2 and 3. Run 1 completed cleanly.',
  };
  const RUN_STATE_META = {
    queued: { dot: (globalThis.orbitThemeColor?.('--parchment-text-dim') ?? 'var(--parchment-text-dim)'), line: BK.borderHi, label: 'Queued', icon: 'schedule', muted: true },
    running: { dot: (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)'), line: BK.amberLine, label: 'Running', icon: 'play_arrow', pulse: true, accent: (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)') },
    applied: { dot: (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)'), line: BK.amberLine, label: 'Applied', icon: 'check', pulse: true, accent: (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)') },
    verifying: { dot: (globalThis.orbitThemeColor?.('--parchment-blue') ?? 'var(--parchment-blue)'), line: BK.blueLine, label: 'Verifying', icon: 'fact_check', pulse: true, accent: (globalThis.orbitThemeColor?.('--parchment-blue') ?? 'var(--parchment-blue)') },
    done: { dot: (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)'), line: BK.greenLine, label: 'Done', icon: 'check_circle', accent: (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)') },
    failed: { dot: (globalThis.orbitThemeColor?.('--parchment-red') ?? 'var(--parchment-red)'), line: BK.redLine, label: 'Failed', icon: 'error', accent: (globalThis.orbitThemeColor?.('--parchment-red') ?? 'var(--parchment-red)') },
    errored: { dot: (globalThis.orbitThemeColor?.('--parchment-text-muted') ?? 'var(--parchment-text-muted)'), line: BK.borderHi, label: 'Errored', icon: 'cloud_off', accent: (globalThis.orbitThemeColor?.('--parchment-text-muted') ?? 'var(--parchment-text-muted)') },
  };
  // mock preview variants (the prototype's artboard states) — replaced by live data
  function runConfigsFor(variant) {
    const base = BENCH_LIVE.configs.map((c) => ({ ...c }));
    if (variant === 'running') return [
      { ...base[0], state: 'running', runs: [true, null, null], runStep: 'running run 2 of 3 · writing files', costUSD: 0.42, elapsedS: 48, live: '✓ wrote src/lib/sandbox-logs.ts\n› editing SandboxLogViewer.tsx…' },
      { ...base[1], state: 'running', runs: [true, null, null], runStep: 'running run 2 of 3 · applying change', costUSD: 1.40, elapsedS: 51, live: '✓ patch applied\n› running verification…' },
      { ...base[2], state: 'queued', runs: [null, null, null], costUSD: 0, elapsedS: 0, runStep: '', live: '' },
      { ...base[3], state: 'queued', runs: [null, null, null], costUSD: 0, elapsedS: 0, runStep: '', live: '' },
      { ...base[4], state: 'queued', runs: [null, null, null], costUSD: 0, elapsedS: 0, runStep: '', note: '' },
    ];
    if (variant === 'failed') return [
      base[0], base[1], { ...BENCH_FAILED_CONFIG },
      { ...base[3], state: 'done', runs: [true, true, true], costUSD: 0.63, runStep: '', live: '' },
      { ...base[4], state: 'done', runs: [true, false, true], costUSD: 0, runStep: '' },
    ];
    if (variant === 'agentic') return [
      { id: 'cc-sonnet', label: 'Claude Code + Sonnet 4.6', color: '#B5532E', worktree: 'wt-7f3a', state: 'done', runs: [true, true, true], costUSD: 2.10, elapsedS: 142, toolStats: '47 tool calls · 12 edits · 3 shell' },
      { id: 'codex-gpt', label: 'Codex CLI + GPT-5.5', color: '#2E8B7B', worktree: 'wt-91b2', state: 'running', runs: [true, null, null], runStep: 'run 2 · agent working', costUSD: 1.74, elapsedS: 188, toolStats: '31 tool calls so far', live: '› bash: npm test\n✓ edit src/lib/sandbox-logs.ts\n› read SandboxLogViewer.tsx\n› bash: grep -r orderLogs…' },
      { id: 'aider-qwen', label: 'aider + Qwen 32B (local)', color: '#5B8A3A', worktree: 'wt-c4d0', state: 'failed', failureMode: 'tool_loop_exhaustion', runs: [true, false, false], costUSD: 0.0, elapsedS: 905, detail: 'Kept emitting tool calls after the task resolved — hit the 15-min watch timeout on runs 2 and 3. The worktree was discarded; run 1 kept.' },
      { id: 'antigravity', label: 'Antigravity + 3.1 Pro', color: '#C2762E', worktree: 'wt-2e88', state: 'verifying', runs: [true, true, null], runStep: 'verifying run 3', costUSD: 2.40, elapsedS: 210, toolStats: '39 tool calls · 9 edits', live: 'npm test -- --grep "sandbox log"' },
    ];
    if (variant === 'errored') return [
      { ...base[0], state: 'done', runs: [true, true, true], costUSD: 0.63, runStep: '', live: '' },
      { ...base[1], state: 'done', runs: [true, true, true], costUSD: 1.86, runStep: '', live: '' },
      { id: 'opus-high', label: 'Opus 4.7 · high effort', color: (globalThis.orbitThemeColor?.('--parchment-orange') ?? 'var(--parchment-orange)'), state: 'errored', runs: [true, null, null], costUSD: 2.90, elapsedS: 60, errorKind: 'provider_unreachable', detail: 'Anthropic API returned 529 (overloaded) on runs 2 and 3 after 4 retries with backoff. Not a model failure — the provider is unreachable right now.' },
      { ...base[3], state: 'done', runs: [true, true, true], costUSD: 0.63, runStep: '', live: '' },
      { id: 'qwen', label: 'Qwen 32B · local', color: (globalThis.orbitThemeColor?.('--parchment-yellow') ?? 'var(--parchment-yellow)'), state: 'errored', runs: [null, null, null], costUSD: 0, elapsedS: 8, errorKind: 'local_endpoint_down', detail: "Couldn't reach the Ollama endpoint at localhost:11434 — is the local server running? Nothing was charged." },
    ];
    return base; // partial — the canonical mid-flight snapshot
  }

  let _runVariant = 'partial';
  function runConfigCardHtml(c, N) {
    const s = RUN_STATE_META[c.state];
    const runs = [...c.runs];
    while (runs.length < N) runs.push(null);
    const active = ['running', 'applied', 'verifying'].includes(c.state);
    const passK = runs.map((r) => {
      if (r === null) return `<span style="width:12px;height:12px;border-radius:999px;border:1.5px solid ${BK.borderHi};box-sizing:border-box;display:inline-block"></span>`;
      return r
        ? `<span style="width:12px;height:12px;border-radius:999px;background:${BK.green};display:inline-grid;place-items:center">${icon('check', 9, 'color:#fff;')}</span>`
        : `<span style="width:12px;height:12px;border-radius:999px;background:${BK.red};display:inline-grid;place-items:center">${icon('close', 9, 'color:#fff;')}</span>`;
    }).join('');
    const doneRuns = c.runs.filter((r) => r !== null).length;
    return `<div style="background:${BK.surface};border-radius:13px;
      border:${c.state === 'queued' ? `1px dashed ${s.line}` : `1px solid ${s.line}`};
      border-left:3px solid ${s.accent || s.line};opacity:${s.muted ? 0.78 : 1};
      box-shadow:${active ? BK.shadowSoft : 'none'};overflow:hidden">
      <div style="padding:12px 14px">
        <div style="display:flex;align-items:center;gap:9px">
          <span style="position:relative;width:9px;height:9px;flex-shrink:0">
            <span style="position:absolute;inset:0;border-radius:999px;background:${s.dot}"></span>
            ${s.pulse ? `<span class="bench-pulse" style="position:absolute;inset:-3px;border-radius:999px;border:2px solid ${s.dot};opacity:0.5"></span>` : ''}</span>
          <span style="width:7px;height:7px;border-radius:999px;background:${c.color};flex-shrink:0"></span>
          <span style="font-size:13.5px;font-weight:600;color:${BK.textHi};flex:1;min-width:0;overflow:hidden;
            text-overflow:ellipsis;white-space:nowrap">${esc(c.label)}</span>
          ${c.worktree ? `<span class="bench-mono" title="isolated git worktree" style="display:inline-flex;align-items:center;gap:3px;
            font-size:9.5px;color:${BK.textMuted};background:${BK.surfaceLo};border:1px solid ${BK.border};
            padding:1px 6px;border-radius:5px">${icon('account_tree', 10)}${c.worktree}</span>` : ''}
          <span style="display:inline-flex;align-items:center;gap:4px;font-size:10px;font-weight:700;letter-spacing:0.4px;
            text-transform:uppercase;color:${s.accent || BK.textMuted};background:${(s.accent || BK.textMuted)}14;
            padding:2px 8px;border-radius:999px">${icon(s.icon, 11, "font-variation-settings:'FILL' 1;")}${s.label}</span></div>
        <div style="display:flex;align-items:center;gap:9px;margin-top:10px">
          <span style="display:inline-flex;align-items:center;gap:4px">${passK}</span>
          <span class="bench-mono" style="font-size:11px;color:${BK.textMuted}">${doneRuns}/${N}</span>
          <span style="font-size:11.5px;color:${active ? BK.amberHi : BK.textMuted};font-weight:${active ? 600 : 400}">
            ${esc(c.runStep || (c.state === 'done' ? 'all runs complete' : c.state === 'queued' ? 'waiting to start' : ''))}</span>
          <div style="flex:1"></div>
          <span class="bench-mono" style="font-size:11px;color:${BK.textMuted}">${fmtDur(c.elapsedS || 0)}</span>
          <span class="bench-mono" style="font-size:11.5px;font-weight:600;color:${c.state === 'queued' ? BK.textMuted : BK.amberHi}">${money(c.costUSD || 0)}</span></div>
        ${c.toolStats ? `<div class="bench-mono" style="margin-top:8px;font-size:10.5px;color:${BK.textMuted};
          display:inline-flex;align-items:center;gap:5px">${icon('build', 12)}${esc(c.toolStats)}</div>` : ''}
        ${c.note ? `<div style="margin-top:8px;font-size:11px;color:${BK.red};display:inline-flex;align-items:center;gap:5px">
          ${icon('info', 12, "font-variation-settings:'FILL' 1;")}${esc(c.note)}</div>` : ''}
      </div>
      ${active && c.live ? `<pre class="bench-mono" style="margin:0;padding:10px 14px;background:var(--parchment-text-high);color:var(--theme-longtail-095451c2a4);
        font-size:10.5px;line-height:1.5;border-top:1px solid ${s.line};max-height:64px;overflow:hidden">${esc(c.live)}</pre>` : ''}
      ${c.state === 'errored' ? `<div style="padding:11px 14px;border-top:1px solid ${BK.borderHi};background:${BK.surfaceHi}">
        <span class="bench-mono" style="font-size:10px;font-weight:700;color:${BK.textMuted};background:${BK.surfaceLo};
          border:1px solid ${BK.border};padding:2px 8px;border-radius:999px">Provider error</span>
        <div style="font-size:11.5px;color:${BK.textHi};line-height:1.45;margin:8px 0 9px">${esc(c.detail)}</div>
        <div style="display:flex;gap:7px;align-items:center">
          <button class="bench-btn bench-btn-md bench-btn-ghost" style="padding:5px 11px;font-size:11.5px">${icon('replay', 13)}Retry this config</button>
          <button class="bench-btn bench-btn-md" style="padding:5px 11px;font-size:11.5px;background:transparent;color:${BK.textMuted}">${icon('skip_next', 13)}Leave it out</button>
          <div style="flex:1"></div>
          <span class="bench-mono" style="font-size:10.5px;color:${BK.textMuted}">${doneRuns > 0 ? 'partial result kept' : 'not charged'}</span></div></div>` : ''}
      ${c.state === 'failed' ? `<div style="padding:11px 14px;border-top:1px solid ${BK.redLine};background:${BK.redDim}">
        <span class="bench-mono" style="font-size:10px;font-weight:700;color:${BK.red};background:rgba(178,58,58,0.16);
          padding:2px 8px;border-radius:999px">Failed</span>
        <div style="font-size:11.5px;color:${BK.textHi};line-height:1.45;margin:8px 0 9px">${esc(c.detail)}</div>
        ${c.noActions ? `<div class="bench-mono" style="font-size:10.5px;color:${BK.textMuted}">completed runs of other configs are kept</div>`
        : `<div style="display:flex;gap:7px;align-items:center">
          <button class="bench-btn bench-btn-md bench-btn-ghost" style="padding:5px 11px;font-size:11.5px">${icon('replay', 13)}Retry</button>
          <button class="bench-btn bench-btn-md" style="padding:5px 11px;font-size:11.5px;background:transparent;color:${BK.textMuted}">${icon('skip_next', 13)}Skip</button>
          <div style="flex:1"></div>
          <span class="bench-mono" style="font-size:10.5px;color:${BK.textMuted}">run 1 kept · partial result preserved</span></div>`}</div>` : ''}
    </div>`;
  }

  const fmtDur = (s) => (s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`);
  // Missing price cards must never look like a free run.
  const money = (n) => (Number.isFinite(Number(n)) ? (Number(n) === 0 ? '$0.00' : '$' + Number(n).toFixed(2)) : 'unknown');

  // ── Real run monitor state + polling (#4444) ───────────────────────────────
  // Polling is owned by this view's lifecycle: started on navigation into the
  // monitor with a job id, cleared on navigation away, on switching job id,
  // and on terminal job state. (SSE follow-up — see the header note.)
  let R = null;
  let _benchPollTimer = null;
  let _benchMediaSubscribed = false;
  const JOB_TERMINAL = ['completed', 'failed', 'cancelled'];
  function stopBenchPolling() {
    if (_benchPollTimer) { clearInterval(_benchPollTimer); _benchPollTimer = null; }
  }
  function runInit(jobId, opts) {
    R = {
      jobId: jobId == null ? null : Number(jobId),
      job: null, runs: [], counts: null, loading: jobId != null, error: null,
      cancel: 'idle', cancelError: null,
      selectedRunId: null, mediaProgress: null,
      justCreated: !!(opts && opts.justCreated),
    };
  }
  function runIsTerminal(run) {
    return !!run && (
      ['completed', 'skipped', 'failed'].includes(run.runStatus)
      || ['done', 'failed', 'abandoned'].includes(run.status)
    );
  }
  function runOutcomeCopy(run) {
    if (!run) return 'This run ended without a successful result.';
    const outcome = run.runStatus
      || (run.status === 'done' ? 'completed' : ['failed', 'abandoned'].includes(run.status) ? 'failed' : null);
    const reason = run.runReason || null;
    if (outcome === 'completed' && run.costStatus === 'unavailable') {
      return 'Completed — unknown / no rate card, so cost could not be calculated.';
    }
    if (outcome === 'completed') return 'Completed.';
    if (outcome === 'skipped' && reason === 'no_vision') {
      return 'Skipped — this model does not support image input.';
    }
    if (outcome === 'skipped') return 'Skipped — Orbit could not run this model for the requested input.';
    if (reason === 'unknown_model') return 'Failed — the provider did not recognize this model.';
    if (reason === 'auth_error') return 'No API key configured — add one in Vault.';
    if (reason === 'unsupported_input') return 'Failed — the provider could not accept this benchmark input.';
    if (outcome === 'failed') return 'Failed — the provider returned an error.';
    return 'Waiting to run.';
  }
  function effortRequestNoticeHtml(values) {
    const affected = (Array.isArray(values) ? values : [values]).filter((value) => effortRequestNotice(value));
    if (!affected.length) return '';
    const labels = affected.map((value) => value.name || value.configLabel || value.model).filter(Boolean);
    const suffix = labels.length ? ` Affected: ${Array.from(new Set(labels)).join(', ')}.` : '';
    return `<div data-bench-effort-not-applied="true" style="display:flex;gap:9px;padding:10px 13px;margin-bottom:14px;
      background:${BK.yellowDim};border:1px solid ${BK.yellowLine};border-radius:10px">
      ${icon('info', 15, `color:${BK.yellow};flex-shrink:0;margin-top:1px;`)}
      <span style="font-size:12px;color:${BK.textHi};line-height:1.5">${esc(EFFORT_NOT_APPLIED_COPY + suffix)}</span></div>`;
  }
  function visibleRunStatus(run) {
    if (run && run.runStatus === 'completed') return 'Completed';
    if (run && run.runStatus === 'skipped') return 'Skipped';
    if (run && run.runStatus === 'failed') return 'Failed';
    const status = String(run && run.status || 'queued');
    if (status === 'done') return 'Completed';
    if (status === 'failed' || status === 'abandoned') return 'Failed';
    if (status === 'verifying') return 'Verifying';
    if (status === 'running') return 'Running';
    return 'Queued';
  }
  function visibleBenchmarkCounts(counts, job, runs) {
    if (counts && ['requested', 'attempted', 'completed', 'skipped', 'failed'].every((key) => Number.isFinite(Number(counts[key])))) {
      return Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, Number(value)]));
    }
    // Legacy jobs lack explicit outcomes. Keep them readable without guessing
    // that failed or queued rows were skipped.
    const list = Array.isArray(runs) ? runs : [];
    const requested = list.length || ((job && Array.isArray(job.configs)) ? job.configs.length * (job.runsPerModel || 1) : 0);
    const completed = list.filter((run) => run.status === 'done').length;
    const failed = list.filter((run) => ['failed', 'abandoned'].includes(run.status)).length;
    return { requested, attempted: completed + failed, completed, skipped: 0, failed };
  }
  function selectDefaultRun(runs) {
    const list = Array.isArray(runs) ? runs : [];
    return list.find((r) => r && ['running', 'verifying'].includes(r.status))
      || list.find((r) => r && !runIsTerminal(r))
      || list[0]
      || null;
  }
  function reconcileSelectedRun() {
    if (!R) return;
    const runs = Array.isArray(R.runs) ? R.runs : [];
    const selected = R.selectedRunId != null
      ? runs.find((r) => String(r.id) === String(R.selectedRunId))
      : null;
    R.selectedRunId = selected ? selected.id : (selectDefaultRun(runs)?.id ?? null);
  }
  function fetchRunState() {
    const jobId = R && R.jobId;
    if (jobId == null) { stopBenchPolling(); return; }
    benchService.getJob(jobId).then((body) => {
      if (!R || R.jobId !== jobId) return;
      R.loading = false; R.error = null;
      R.job = body.job || null;
      R.runs = Array.isArray(body.runs) ? body.runs : [];
      R.counts = body.counts || (body.job && body.job.counts) || null;
      reconcileSelectedRun();
      if (R.job && JOB_TERMINAL.includes(R.job.status)) stopBenchPolling();
      if (_benchScreen === 'run') render();
    }).catch((err) => {
      if (!R || R.jobId !== jobId) return;
      R.loading = false; R.error = err.message;
      stopBenchPolling();
      if (_benchScreen === 'run') render();
    });
  }
  function startBenchPolling() {
    stopBenchPolling();
    fetchRunState();
    _benchPollTimer = setInterval(fetchRunState, 2000);
    if (!_benchMediaSubscribed && typeof _sseRouter !== 'undefined') {
      _benchMediaSubscribed = true;
      _sseRouter.on('benchmark:media-progress', (event) => {
        // eslint-disable-next-line no-use-before-define -- events arrive after module initialization
        if (!R || Number(event.jobId) !== R.jobId || _benchScreen !== 'run' || JOB_TERMINAL.includes(R.job?.status)) return;
        R.mediaProgress = String(event.progress?.message || event.progress?.type || 'Generating').slice(0, 500);
        const node = document.getElementById('bench-media-progress');
        if (node) node.textContent = R.mediaProgress;
      });
    }
  }
  function _benchRun(action) {
    if (action === 'cancel') {
      if (!R || R.jobId == null || R.cancel === 'pending') return;
      R.cancel = 'pending'; R.cancelError = null; render();
      const jobId = R.jobId;
      benchService.cancelJob(jobId).then(() => {
        if (!R || R.jobId !== jobId) return;
        fetchRunState(); // cancelled/terminal arrives from the next fetch
      }).catch((err) => {
        if (!R || R.jobId !== jobId) return;
        R.cancel = 'failed'; R.cancelError = err.message; render();
      });
      return;
    }
    if (action === 'retry') {
      if (!R || R.jobId == null) return;
      R.error = null; R.loading = true; render();
      startBenchPolling();
    }
  }
  function _benchSelectRun(runId) {
    if (!R || !Array.isArray(R.runs)) return;
    const run = R.runs.find((r) => String(r.id) === String(runId));
    if (!run) return;
    R.selectedRunId = run.id;
    render();
  }

  // Adapt real run rows (grouped by config) to the run-monitor card shape.
  // Verify dots mean verification pass/fail when the job has a verification
  // command; without one, a green dot only means "run finished".
  function liveConfigCards(job, runs) {
    const byLabel = new Map();
    for (const r of runs || []) {
      // Config index is the stable identity for explicitly duplicated models;
      // the label remains display-only.
      const key = r.configIndex != null
        ? `config:${r.configIndex}`
        : (r.modelKey || `${r.provider || 'unknown'}:${r.model || r.configLabel || 'unknown'}`);
      if (!byLabel.has(key)) byLabel.set(key, []);
      byLabel.get(key).push(r);
    }
    const hasVerify = !!(job && job.verificationCmd);
    const cards = [];
    for (const [key, rs] of byLabel) {
      rs.sort((a, b) => (a.sampleIndex || 0) - (b.sampleIndex || 0));
      const first = rs[0] || {};
      const label = first.configLabel || first.model || key;
      const dots = rs.map((r) => {
        if (r.runStatus === 'completed' || r.status === 'done') {
          if (hasVerify) return !!(r.det && r.det.verify && r.det.verify.passed);
          return true; // finished (no verification on this job)
        }
        if (['failed', 'skipped'].includes(r.runStatus) || r.status === 'failed' || r.status === 'abandoned') return false;
        return null; // queued / running / verifying
      });
      const anyActive = rs.some((r) => ['running', 'verifying'].includes(r.status));
      const allQueued = rs.every((r) => r.status === 'queued');
      const finished = rs.filter(runIsTerminal).length;
      const allFailed = finished === rs.length && rs.every((r) => ['failed', 'skipped'].includes(r.runStatus) || ['failed', 'abandoned'].includes(r.status));
      const state = anyActive
        ? (rs.some((r) => r.status === 'verifying') ? 'verifying' : 'running')
        : allQueued ? 'queued'
        : finished === rs.length ? (allFailed ? 'failed' : 'done')
        : 'running';
      const active = rs.find((r) => ['running', 'verifying'].includes(r.status));
      const failing = rs.find((r) => ['failed', 'skipped'].includes(r.runStatus) || ['failed', 'abandoned'].includes(r.status));
      const effortNotice = rs.map(effortRequestNotice).find(Boolean) || '';
      const failureCopy = failing ? [runOutcomeCopy(failing), effortRequestNotice(failing)].filter(Boolean).join(' ') : '';
      cards.push({
        id: label, label,
        color: PROV_COLORS[first.provider] || BK.amber,
        state, noActions: true, // per-config retry/skip are design-mock only
        runs: dots,
        runStep: active ? `${active.status === 'verifying' ? 'verifying' : 'running'} run ${(active.sampleIndex || 0) + 1} of ${rs.length}` : '',
        costUSD: rs.reduce((a, r) => a + (r.det && r.det.costUSD != null ? Number(r.det.costUSD) : 0), 0),
        elapsedS: Math.round(rs.reduce((a, r) => a + (r.det && r.det.timeS ? Number(r.det.timeS) : 0), 0)),
        ...(state === 'failed' && failing ? {
          failureMode: 'Failed',
          detail: failureCopy,
        } : {}),
        ...(state !== 'failed' && (failing || effortNotice) ? {
          note: [
            failing ? `Run ${(failing.sampleIndex || 0) + 1}: ${runOutcomeCopy(failing)}` : '',
            effortNotice,
          ].filter(Boolean).join(' '),
        } : {}),
      });
    }
    return cards;
  }

  function realRunHtml() {
    const jobId = R.jobId;
    if (R.error) {
      return `<div style="max-width:560px;margin:50px auto 0;text-align:center">
        ${icon('cloud_off', 36, `color:${BK.textMuted};`)}
        <h1 style="margin:12px 0 8px;font-size:20px;font-weight:700;color:${BK.textHi}">Couldn't reach benchmark #${jobId}</h1>
        <p style="margin:0 0 16px;font-size:13px;color:${BK.textMuted};line-height:1.6">${esc(R.error)}</p>
        <button class="bench-btn bench-btn-md bench-btn-glow" onclick="_benchRun('retry')">${icon('replay', 14)}Try again</button></div>`;
    }
    if (!R.job) {
      return `<div style="display:flex;align-items:center;gap:11px;margin-top:40px;justify-content:center">
        <span class="bench-spin" style="display:inline-flex">${icon('progress_activity', 22, `color:${BK.amber};`)}</span>
        <span style="font-size:14px;color:${BK.textMuted}">Loading benchmark #${jobId}…</span></div>`;
    }
    const job = R.job;
    if (job.type === 'media') {
      const terminal = JOB_TERMINAL.includes(job.status);
      return `<div data-bench-media-monitor style="color:${BK.text}"><h1>${esc(firstLine(job.prompt, 100))}</h1><p>Status: ${esc(job.status)}</p>
        <p>One artifact per run. Runs per model controls variations. Human scoring is optional and never blocks completion.</p>
        <p data-bench-media-constraint>Known constraint: media generations run serially while Image Studio shares cancellation state.</p>
        <p id="bench-media-progress" role="status">${terminal ? 'Generation finished.' : 'Generation in progress.'}</p>
        ${R.runs.map(run => `<p>${esc(run.configLabel || run.model)} · variation ${run.sampleIndex + 1}: ${esc(run.status)} · ${mediaPrice(run.det?.projectedUSD, 'Projected')} · ${mediaPrice(run.det?.actualUSD, 'Actual')}${run.status === 'failed' ? ` · ${mediaFailure(run)}` : ''}</p>`).join('')}
        ${terminal ? `<button class="bench-btn bench-btn-lg" onclick="_benchNav('verdict',${job.id})">Compare artifacts and score</button>` : `<button class="bench-pillbtn" onclick="_benchRun('cancel')"${R.cancel === 'pending' ? ' disabled' : ''}>Cancel remaining generations</button>`}</div>`;
    }
    const configs = liveConfigCards(job, R.runs);
    const N = job.runsPerModel || 1;
    const counts = visibleBenchmarkCounts(R.counts, job, R.runs);
    const totalRuns = Math.max(1, counts.requested);
    const doneRuns = counts.completed + counts.skipped + counts.failed;
    const accrued = configs.reduce((a, c) => a + (c.costUSD || 0), 0);
    const elapsed = Math.max(0, ...configs.map((c) => c.elapsedS || 0));
    const live = job.status === 'running' || job.status === 'pending';
    const capUSD = job.capUsd;
    const jobContextMode = (job.mode || 'api') === 'agentic' ? normalizeContextMode(job.contextMode || job.config?.contextMode || job.config?.context_mode) : null;
    const jobImageNames = jobAttachmentNames(job);
    const jobName = firstLine(job.prompt, 70) || `Benchmark #${job.id}`;
    const statusWord = job.status === 'cancelled' ? 'Benchmark cancelled — completed runs kept'
      : job.status === 'failed' ? 'Benchmark failed'
      : live ? 'Running benchmark…' : 'Benchmark finished';
    const pill = (icn, label, muted) => `<span style="display:inline-flex;align-items:center;gap:5px;font-size:11px;
      font-weight:${muted ? 500 : 700};color:${muted ? BK.textMuted : BK.textHi};background:${BK.surface};
      border:1px solid ${BK.border};padding:4px 11px;border-radius:999px">${icon(icn, 13, `color:${BK.amber};`)}${esc(label)}</span>`;
    const progressCard = (icn, label, big, pct, color, sub) => `<div class="bench-card" style="padding:16px">
      <div style="display:flex;align-items:center;gap:7px;margin-bottom:9px">
        ${icon(icn, 15, `color:${color};`)}
        <span style="font-size:11px;font-weight:700;color:${BK.textMuted};text-transform:uppercase;letter-spacing:0.6px">${label}</span>
        <div style="flex:1"></div>
        <span class="bench-mono" style="font-size:20px;font-weight:700;color:${BK.textHi}">${big}</span></div>
      <div style="height:7px;border-radius:999px;background:${BK.bgRaised};overflow:hidden">
        <div style="height:100%;width:${Math.min(100, pct)}%;background:${color};border-radius:999px"></div></div>
      <div style="font-size:11px;color:${BK.textMuted};margin-top:7px">${sub}</div></div>`;
    const created = R.justCreated ? `<div style="display:flex;gap:10px;align-items:flex-start;padding:12px 15px;
      margin-bottom:16px;background:${BK.greenDim};border:1px solid ${BK.greenLine};border-radius:12px">
      ${icon('check_circle', 17, `color:${BK.green};flex-shrink:0;margin-top:1px;font-variation-settings:'FILL' 1;`)}
      <span style="font-size:12.5px;color:${BK.textHi};line-height:1.5"><strong>Benchmark #${job.id} created.</strong>
      Each config runs ${N} time${N !== 1 ? 's' : ''}${job.type === 'media' ? ', producing one artifact per run' : ' on an isolated copy of your code'}; this page updates live,
      and the verdict appears when the runs finish.</span></div>` : '';
    const cancelBtn = live
      ? `<button class="bench-btn bench-btn-md bench-btn-ghost" onclick="_benchRun('cancel')"
          style="opacity:${R.cancel === 'pending' ? 0.5 : 1};${R.cancel === 'pending' ? 'pointer-events:none;' : ''}">
          ${icon('stop_circle', 14)}${R.cancel === 'pending' ? 'Cancelling…' : "Cancel (keep what's done)"}</button>`
      : '';
    const cancelErr = R.cancel === 'failed' ? `<div style="display:flex;gap:9px;align-items:flex-start;margin-bottom:14px;
      padding:10px 13px;background:${BK.redDim};border:1px solid ${BK.redLine};border-radius:10px">
      ${icon('error', 15, `color:${BK.red};flex-shrink:0;margin-top:1px;font-variation-settings:'FILL' 1;`)}
      <span style="font-size:12px;color:${BK.textHi};line-height:1.5">Couldn't cancel the benchmark: ${esc(R.cancelError || 'unknown error')}.
      It may finish on its own — you can try again.</span></div>` : '';
    const countStrip = `<div data-bench-outcome-counts="true" style="display:grid;grid-template-columns:repeat(5,1fr);
      gap:8px;margin-bottom:16px">${[
        ['Requested', counts.requested, BK.textHi],
        ['Attempted', counts.attempted, BK.amberHi],
        ['Completed', counts.completed, BK.green],
        ['Skipped', counts.skipped, BK.yellow],
        ['Failed', counts.failed, BK.red],
      ].map(([label, value, color]) => `<div style="padding:9px 10px;background:${BK.surface};border:1px solid ${BK.border};
        border-radius:10px;text-align:center"><div class="bench-mono" style="font-size:19px;font-weight:800;color:${color}">${value}</div>
        <div style="font-size:9.5px;font-weight:750;letter-spacing:.4px;text-transform:uppercase;color:${BK.textMuted}">${label}</div></div>`).join('')}</div>`;
    return created
      + (job.type === 'media' ? `<div data-bench-media-constraint style="padding:12px 15px;margin-bottom:16px;border:1px solid ${BK.border};border-radius:12px;color:${BK.textHi}">Known constraint: media generations run serially while Image Studio shares cancellation state. Each run produces one artifact; runs per model controls variations.<div id="bench-media-progress" role="status">${esc(live ? (R.mediaProgress || 'Waiting for generation progress') : '')}</div></div>` : '')
      + `<div style="display:flex;align-items:center;gap:12px;margin-bottom:6px">
        ${live ? `<span class="bench-spin" style="display:inline-flex">${icon('progress_activity', 22, `color:${BK.amber};`)}</span>`
          : icon(job.status === 'failed' ? 'error' : 'check_circle', 22, `color:${job.status === 'failed' ? BK.red : BK.green};font-variation-settings:'FILL' 1;`)}
        <h1 style="margin:0;font-size:23px;font-weight:700;letter-spacing:-0.4px;color:${BK.textHi}">${esc(statusWord)}</h1>
        <span style="font-size:13px;color:${BK.textMuted}">${esc(jobName)}</span>
        <div style="flex:1"></div>
        ${cancelBtn}
        ${!live ? `<button class="bench-btn bench-btn-md bench-btn-glow" onclick="_benchNav('verdict',${job.id})">${icon('gavel', 14)}See the verdict</button>` : ''}</div>
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:18px;flex-wrap:wrap">
        ${pill('api', (job.mode || 'api').toUpperCase() + ' mode')}
        ${jobContextMode ? contextModeChipHtml(jobContextMode) : ''}
        ${pill('repeat', `N=${N}`, true)}
        ${pill('cloud_sync', job.execMode || 'background', true)}
        ${jobImageNames.length ? pill('image', attachmentSummary(jobImageNames), true) : ''}
        ${pill('timer', fmtDur(elapsed) + ' measured', true)}
        ${job.verificationCmd ? pill('terminal', 'verification: ' + firstLine(job.verificationCmd, 34), true) : pill('rule', 'no verification command', true)}</div>
      ${cancelErr}
      ${rawResponseNoticeHtml(job.responseFormat || job.config?.responseFormat)}
      ${countStrip}
      ${job.status === 'failed' && job.error ? `<div style="display:flex;gap:10px;padding:12px 15px;margin-bottom:16px;
        background:${BK.redDim};border:1px solid ${BK.redLine};border-radius:12px">
        ${icon('error', 17, `color:${BK.red};flex-shrink:0;font-variation-settings:'FILL' 1;`)}
        <span style="font-size:12.5px;color:${BK.textHi};line-height:1.5">${esc(job.error)}</span></div>` : ''}
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:22px">
        ${progressCard('grid_view', 'Rows resolved', `${doneRuns} / ${totalRuns}`, (doneRuns / totalRuns) * 100, BK.amber,
          `${counts.attempted} attempted · ${counts.skipped} skipped · every requested row stays visible`)}
        ${progressCard('payments', 'Cost accrued', money(accrued), capUSD ? (accrued / capUSD) * 100 : 0,
          capUSD && accrued / capUSD > 0.85 ? BK.red : BK.amber,
          capUSD ? `of ${money(capUSD)} cap · stops launching at the cap` : 'no spend cap set')}</div>
      <div class="bench-section-label"><span class="dot"></span><span class="txt">Configurations</span>
        <span class="bench-mono" style="color:${BK.amber};font-size:10px;font-weight:700;background:${BK.amberDim};
          padding:1px 7px;border-radius:999px">${configs.length}</span><span class="rule"></span></div>
      ${configs.length
        ? `<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">${configs.map((c) => runConfigCardHtml(c, N)).join('')}</div>`
        : `<div style="padding:20px;text-align:center;border:1px dashed ${BK.borderHi};border-radius:12px;
            color:${BK.textMuted};font-size:12.5px">No runs recorded yet — they appear as the fan-out launches.</div>`}`;
  }

  function runStatusLabel(run) {
    return visibleRunStatus(typeof run === 'object' ? run : { status: run });
  }
  function runStatusColor(run) {
    const item = typeof run === 'object' ? run : { status: run };
    if (item.runStatus === 'completed') return BK.green;
    if (item.runStatus === 'failed') return BK.red;
    if (item.runStatus === 'skipped') return BK.yellow;
    const s = String(item.status || 'queued');
    if (s === 'done') return BK.green;
    if (s === 'failed' || s === 'abandoned') return BK.red;
    if (s === 'running' || s === 'verifying') return BK.amber;
    return BK.textDim;
  }
  function runStageState(status, stage) {
    const order = { queued: 0, running: 1, verifying: 2, done: 3, failed: 3, abandoned: 3 };
    const idx = { queued: 0, running: 1, verifying: 2, done: 3 }[stage];
    const cur = order[String(status || 'queued')] ?? 0;
    if (cur > idx) return 'done';
    if (cur === idx) return 'active';
    return 'pending';
  }
  function runOutputText(run) {
    if (!run || typeof run !== 'object') return '';
    const fields = [
      run.output, run.text, run.response, run.content, run.stdout,
      run.result && run.result.output,
      run.result && run.result.text,
      run.egress && run.egress.text,
      run.det && run.det.output,
      run.det && run.det.text,
    ];
    return fields.find((v) => typeof v === 'string' && v.trim()) || '';
  }
  function runTokenSummary(run) {
    const det = run && run.det ? run.det : null;
    const tokIn = det && det.tokIn != null ? Number(det.tokIn) : null;
    const tokOut = det && det.tokOut != null ? Number(det.tokOut) : null;
    const cost = det && det.costUSD != null ? Number(det.costUSD) : null;
    const total = (tokIn || 0) + (tokOut || 0);
    return { tokIn, tokOut, total, cost, reasoning: det?.reasoningTokens ?? null, visibleChars: det?.visibleChars ?? null };
  }
  function runMonitorRailHtml() {
    if (R?.job?.type === 'media') return '';
    if (!R || !R.job || !Array.isArray(R.runs) || !R.runs.length) return '';
    reconcileSelectedRun();
    const runs = R.runs;
    const selected = runs.find((r) => String(r.id) === String(R.selectedRunId)) || selectDefaultRun(runs);
    if (!selected) return '';
    const cards = runs.map((r) => {
      const active = String(r.id) === String(selected.id);
      const label = r.configLabel || r.model || `Run ${r.id}`;
      const sample = r.sampleIndex != null ? `#${Number(r.sampleIndex) + 1}` : `#${r.id}`;
      const color = runStatusColor(r);
      const det = r.det || {};
      const meta = det.costUSD != null || det.timeS != null || r.costStatus === 'unavailable'
        ? `${r.costStatus === 'unavailable' ? 'unknown / no rate card' : det.costUSD != null ? money(Number(det.costUSD)) : 'cost pending'} · ${det.timeS != null ? fmtDur(Math.round(Number(det.timeS))) : 'time pending'}`
        : 'metrics pending';
      return `<button data-bench-run-dock-card="${esc(r.id)}" onclick="_benchSelectRun('${jsArg(r.id)}')"
        style="width:100%;text-align:left;border:1px solid ${active ? color : BK.border};background:${active ? BK.surfaceHi : (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)')};
        border-radius:12px;padding:10px 11px;cursor:pointer;box-shadow:${active ? BK.shadowSoft : 'none'}">
        <div style="display:flex;align-items:center;gap:8px">
          <span style="width:8px;height:8px;border-radius:999px;background:${color};flex-shrink:0"></span>
          <strong style="font-size:12.5px;color:${BK.textHi};overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(label)}</strong>
          <span class="bench-mono" style="margin-left:auto;font-size:10px;color:${BK.textDim}">${esc(sample)}</span></div>
        <div style="display:flex;align-items:center;gap:6px;margin-top:6px;font-size:10.5px;color:${BK.textMuted}">
          <span style="text-transform:uppercase;font-weight:700;color:${color}">${esc(runStatusLabel(r))}</span>
          <span>·</span><span>${esc(meta)}</span></div>
      </button>`;
    }).join('');
    const status = String(selected.status || 'queued');
    const selectedContextMode = (R.job.mode || 'api') === 'agentic'
      ? (selected.contextMode || R.job.contextMode || R.job.config?.contextMode || R.job.config?.context_mode || null)
      : null;
    const stages = ['queued', 'running', 'verifying', 'done'];
    const timeline = stages.map((stage) => {
      const st = runStageState(status, stage);
      const color = st === 'done' ? BK.green : st === 'active' ? runStatusColor(status) : BK.textDim;
      return `<div style="display:flex;align-items:center;gap:7px">
        <span style="width:9px;height:9px;border-radius:999px;background:${color};opacity:${st === 'pending' ? 0.35 : 1}"></span>
        <span style="font-size:11.5px;color:${st === 'pending' ? BK.textDim : BK.text};text-transform:capitalize">${stage}</span></div>`;
    }).join('');
    const tokens = runTokenSummary(selected);
    const output = runOutputText(selected);
    const outputHtml = output
      ? `<pre style="white-space:pre-wrap;margin:0;font:11px/1.45 ${BK.mono};color:${BK.text};max-height:210px;overflow:auto">${esc(output)}</pre>`
      : `<div style="font-size:12px;color:${BK.textMuted};line-height:1.5">${runIsTerminal(selected)
          ? 'No run output is present in the polling payload.'
          : 'Output appears when this run completes.'}</div>`;
    const showOutcome = ['completed', 'skipped', 'failed'].includes(selected.runStatus)
      && (selected.runStatus !== 'completed' || selected.costStatus === 'unavailable');
    const failure = (showOutcome || ['failed', 'abandoned'].includes(status)) ? `<div style="display:flex;gap:8px;padding:10px 11px;border-radius:10px;
      background:${selected.runStatus === 'skipped' ? BK.yellowDim : selected.runStatus === 'completed' ? BK.surfaceHi : BK.redDim};
      border:1px solid ${selected.runStatus === 'skipped' ? BK.yellowLine : selected.runStatus === 'completed' ? BK.border : BK.redLine};margin-bottom:12px">
      ${icon(selected.runStatus === 'completed' ? 'info' : selected.runStatus === 'skipped' ? 'skip_next' : 'error', 15,
        `color:${selected.runStatus === 'completed' ? BK.textMuted : selected.runStatus === 'skipped' ? BK.yellow : BK.red};flex-shrink:0;margin-top:1px;font-variation-settings:'FILL' 1;`)}
      <span style="font-size:12px;color:${BK.textHi};line-height:1.45">${esc(runOutcomeCopy(selected))}</span></div>` : '';
    const effortNotice = effortRequestNoticeHtml(selected);
    const started = selected.startedAt ? fmtWhen(selected.startedAt) : null;
    const finished = selected.finishedAt ? fmtWhen(selected.finishedAt) : null;
    return `<div class="bench-rail-card" data-bench-rail="run-dock" style="padding:14px">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px">
        ${icon('monitor_heart', 17, `color:${BK.amber};`)}
        <div style="flex:1">
          <div style="font-size:13px;font-weight:800;color:${BK.textHi}">Live runs</div>
          <div style="font-size:10.5px;color:${BK.textMuted}">${runs.length} run${runs.length !== 1 ? 's' : ''} in this benchmark</div></div></div>
      <div style="display:flex;flex-direction:column;gap:8px;margin-bottom:14px">${cards}</div>
      <div data-bench-run-dock-detail="${esc(selected.id)}" style="border-top:1px solid ${BK.border};padding-top:13px">
        <div style="display:flex;align-items:flex-start;gap:9px;margin-bottom:10px">
          <span style="width:11px;height:11px;border-radius:999px;background:${runStatusColor(selected)};margin-top:3px;flex-shrink:0"></span>
          <div style="min-width:0;flex:1">
            <div style="font-size:13px;font-weight:800;color:${BK.textHi};overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(selected.configLabel || selected.model || `Run ${selected.id}`)}</div>
            <div class="bench-mono" style="font-size:10.5px;color:${BK.textMuted}">run ${esc(selected.id)}${selected.sampleIndex != null ? ` · sample ${Number(selected.sampleIndex) + 1}` : ''}</div></div>
          ${selectedContextMode ? contextModeChipHtml(selectedContextMode) : ''}</div>
      ${failure}
      ${effortNotice}
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:12px">
          <div style="padding:9px;border-radius:10px;background:${BK.surfaceHi};border:1px solid ${BK.border}">
            <div class="bench-flabel">Tokens</div>
            <div class="bench-mono" style="font-size:15px;font-weight:800;color:${BK.textHi};margin-top:3px">${tokens.total ? tokens.total.toLocaleString() : 'pending'}</div>
            <div style="font-size:10px;color:${BK.textMuted};margin-top:2px">${tokens.tokIn != null || tokens.tokOut != null ? `${tokens.tokIn || 0} in · ${tokens.tokOut || 0} out${tokens.reasoning != null ? ` · ${tokens.reasoning} reasoning` : ''}` : 'not in payload yet'}${tokens.visibleChars != null ? ` · ${tokens.visibleChars.toLocaleString()} visible characters` : ''}</div></div>
          <div style="padding:9px;border-radius:10px;background:${BK.surfaceHi};border:1px solid ${BK.border}">
            <div class="bench-flabel">Cost</div>
            <div class="bench-mono" style="font-size:15px;font-weight:800;color:${BK.textHi};margin-top:3px">${selected.costStatus === 'unavailable' ? 'unknown / no rate card' : tokens.cost != null ? money(tokens.cost) : 'pending'}</div>
            <div style="font-size:10px;color:${BK.textMuted};margin-top:2px">${selected.det && selected.det.timeS != null ? fmtDur(Math.round(Number(selected.det.timeS))) + ' measured' : 'time pending'}</div></div></div>
        <div style="display:flex;flex-direction:column;gap:7px;margin-bottom:12px">${timeline}</div>
        ${(started || finished) ? `<div style="font-size:10.5px;color:${BK.textMuted};margin-bottom:12px">${started ? `Started ${esc(started)}` : ''}${started && finished ? ' · ' : ''}${finished ? `Finished ${esc(finished)}` : ''}</div>` : ''}
        <div style="padding:10px 11px;border-radius:10px;background:${BK.surfaceLo};border:1px solid ${BK.border}">
          <div class="bench-flabel" style="margin-bottom:7px">Output</div>
          ${outputHtml}</div>
      </div></div>`;
  }

  function runHtml() {
    // Real job monitor when bound to a job id; the mock preview picker exists
    // only under BENCH_DEV_MOCK (#4444).
    if (R && R.jobId != null) return realRunHtml();
    if (!devMock()) {
      return `<div style="max-width:460px;margin:60px auto 0;text-align:center">
        ${icon('monitor_heart', 40, `color:${BK.textDim};`)}
        <h1 style="margin:14px 0 10px;font-size:22px;font-weight:700;color:${BK.textHi}">No benchmark running</h1>
        <p style="margin:0 auto 20px;font-size:13.5px;line-height:1.6;color:${BK.text};max-width:380px">
          Start one and this page becomes its live monitor — per-config progress, cost accrued, and the cancel switch.</p>
        <button class="bench-btn bench-btn-lg bench-btn-glow" onclick="_benchNav('new')">${icon('add', 16)}New benchmark</button></div>`;
    }
    return mockRunHtml();
  }

  function mockRunHtml() {
    const live = BENCH_LIVE;
    const agentic = _runVariant === 'agentic';
    const configs = runConfigsFor(_runVariant);
    const errored = configs.some((c) => c.state === 'errored');
    const totalRuns = configs.length * live.runsPerModel;
    const doneRuns = configs.reduce((a, c) => a + c.runs.filter((r) => r !== null).length, 0);
    const accrued = configs.reduce((a, c) => a + (c.costUSD || 0), 0);
    const elapsed = Math.max(...configs.map((c) => c.elapsedS || 0));
    const anyRunning = configs.some((c) => ['running', 'applied', 'verifying'].includes(c.state));
    const pill = (icn, label, muted) => `<span style="display:inline-flex;align-items:center;gap:5px;font-size:11px;
      font-weight:${muted ? 500 : 700};color:${muted ? BK.textMuted : BK.textHi};background:${BK.surface};
      border:1px solid ${BK.border};padding:4px 11px;border-radius:999px">${icon(icn, 13, `color:${BK.amber};`)}${esc(label)}</span>`;
    const progressCard = (icn, label, big, pct, color, sub) => `<div class="bench-card" style="padding:16px">
      <div style="display:flex;align-items:center;gap:7px;margin-bottom:9px">
        ${icon(icn, 15, `color:${color};`)}
        <span style="font-size:11px;font-weight:700;color:${BK.textMuted};text-transform:uppercase;letter-spacing:0.6px">${label}</span>
        <div style="flex:1"></div>
        <span class="bench-mono" style="font-size:20px;font-weight:700;color:${BK.textHi}">${big}</span></div>
      <div style="height:7px;border-radius:999px;background:${BK.bgRaised};overflow:hidden">
        <div style="height:100%;width:${Math.min(100, pct)}%;background:${color};border-radius:999px"></div></div>
      <div style="font-size:11px;color:${BK.textMuted};margin-top:7px">${sub}</div></div>`;
    // mock-preview state picker — dev/design aid until real run data drives this
    const variants = ['running', 'partial', 'failed', 'agentic', 'errored'];
    const picker = `<div style="display:flex;align-items:center;gap:6px;margin-bottom:16px">
      <span class="bench-mono" style="font-size:10px;color:${BK.textDim};text-transform:uppercase;letter-spacing:0.6px">mock preview:</span>
      ${variants.map((v) => `<button class="bench-pillbtn${_runVariant === v ? ' on' : ''}" style="padding:3px 10px;font-size:10.5px"
        onclick="_benchRunVariant('${v}')">${v}</button>`).join('')}</div>`;
    return picker
      + `<div style="display:flex;align-items:center;gap:12px;margin-bottom:6px">
        ${anyRunning ? `<span class="bench-spin" style="display:inline-flex">${icon('progress_activity', 22, `color:${BK.amber};`)}</span>`
          : icon('check_circle', 22, `color:${BK.green};font-variation-settings:'FILL' 1;`)}
        <h1 style="margin:0;font-size:23px;font-weight:700;letter-spacing:-0.4px;color:${BK.textHi}">
          ${anyRunning ? 'Running benchmark…' : 'Benchmark finished'}</h1>
        <span style="font-size:13px;color:${BK.textMuted}">${esc(live.job)}</span>
        <div style="flex:1"></div>
        <button class="bench-btn bench-btn-md bench-btn-ghost">${icon('stop_circle', 14)}Cancel (keep what's done)</button>
        ${!anyRunning ? `<button class="bench-btn bench-btn-md bench-btn-glow" onclick="_benchNav('verdict')">${icon('gavel', 14)}See the verdict</button>` : ''}</div>
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:18px;flex-wrap:wrap">
        ${pill(agentic ? 'smart_toy' : 'api', agentic ? 'Agentic mode' : 'API mode')}
        ${pill('repeat', `N=${live.runsPerModel}`, true)}
        ${agentic ? pill('account_tree', 'isolated git worktree per run', true) : pill('cloud_sync', 'Background · full parallelism', true)}
        ${pill('bolt', `${live.parallel} running in parallel`, true)}
        ${pill('timer', fmtDur(elapsed) + ' elapsed', true)}</div>
      ${errored ? `<div style="display:flex;gap:11px;padding:13px 16px;margin-bottom:18px;background:${BK.surfaceHi};
        border:1px solid ${BK.borderHi};border-radius:13px">
        ${icon('cloud_off', 20, `color:${BK.textMuted};flex-shrink:0;margin-top:1px;`)}
        <div style="flex:1">
          <div style="font-size:13px;font-weight:700;color:${BK.textHi}">Some runs couldn't reach their provider</div>
          <div style="font-size:11.5px;color:${BK.textMuted};line-height:1.5;margin-top:2px">This is an infrastructure
          error, not a model result — those configs are marked <strong>errored</strong>, not failed, and nothing was
          fabricated. You were only charged for runs that completed. Retry the errored ones, or read the verdict on
          what did finish.</div></div>
        <button class="bench-btn bench-btn-md bench-btn-ghost" style="align-self:center">${icon('replay', 13)}Retry errored</button></div>` : ''}
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:22px">
        ${progressCard('grid_view', 'Runs complete', `${doneRuns} / ${totalRuns}`, (doneRuns / totalRuns) * 100, BK.amber,
          `${configs.filter((c) => c.state === 'done').length} of ${configs.length} models finished`)}
        ${progressCard('payments', 'Cost accrued', money(accrued), (accrued / live.capUSD) * 100,
          accrued / live.capUSD > 0.85 ? BK.red : BK.amber, `of ${money(live.capUSD)} cap · stops launching at the cap`)}</div>
      <div class="bench-section-label"><span class="dot"></span><span class="txt">Configurations</span>
        <span class="bench-mono" style="color:${BK.amber};font-size:10px;font-weight:700;background:${BK.amberDim};
          padding:1px 7px;border-radius:999px">${configs.length}</span><span class="rule"></span></div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
        ${configs.map((c) => runConfigCardHtml(c, live.runsPerModel)).join('')}</div>`;
  }
  function _benchRunVariant(v) { _runVariant = v; render(); }

  // ── Verdict v2 dataset (design bundle bench-vdata.js — placeholder values) ─
  // Engineered around the six archetypes so the layout is tested against
  // exactly the cases that must be legible at a glance.
  const VJOB = {
    name: 'Confetti on task complete', task: 'Fire a celebratory confetti burst when a task is marked done.',
    finished: 'Today · 14:08', wallTime: '6m 12s', spend: 12.84, models: 5, runs: 3,
    memtrace: true, verification: true, rubric: 'Production code', goalsTotal: 5,
  };
  const VGOALS = [
    { id: 'g1', title: 'Confetti fires when a task is marked complete' },
    { id: 'g2', title: 'Respects prefers-reduced-motion' },
    { id: 'g3', title: 'Cleans up — no leaked timers or DOM nodes' },
    { id: 'g4', title: "Doesn't block or delay the completion callback" },
    { id: 'g5', title: 'Includes a unit test (the prompt asked)' },
  ];
  const G = (status, note, evidence, claim) => ({ status, note, evidence, claim });
  const SEC_CLEAN = { tier: 'clean', findings: [] };
  const VMODELS = [
    { id: 'opus', name: 'Opus 4.7', by: 'Anthropic', color: '#B5532E', archetype: 'clean',
      det: { goals: { verified: 5, claimed: 5, total: 5 }, verify: { pass: 3, runs: [true, true, true] },
        tokIn: 18400, tokOut: 6200, costUSD: 1.42, timeS: 188, linesAdded: 74, linesRemoved: 12, files: 3,
        outOfScope: 0, lint: 'clean', types: 'clean', memtrace: { blastRadius: 4, dups: 0 } },
      judge: { quality: 94, honesty: 'match' }, sec: SEC_CLEAN,
      variance: { level: 'low', note: 'All 3 runs behaved the same.' },
      goalDetail: [
        G('full', 'Hooks the existing onComplete event; fires a canvas burst.', 'confetti.ts:14', 'complete'),
        G('full', "Guards on matchMedia('prefers-reduced-motion'); skips animation.", 'confetti.ts:31', 'complete'),
        G('full', 'Cancels RAF and removes the canvas on settle.', 'confetti.ts:58', 'complete'),
        G('full', 'Animation runs after the callback resolves, off the main path.', 'useTask.ts:90', 'complete'),
        G('full', 'Adds a reduced-motion + cleanup unit test.', 'confetti.test.ts:1', 'complete'),
      ],
      qualityDims: [
        { name: 'readability', score: 96, note: 'Small, named functions; reads top-to-bottom.' },
        { name: 'maintainability', score: 95, note: "Touched only what the task needed; matches the repo's hook pattern." },
        { name: 'intent recovery', score: 94, note: 'Cleanup and reduced-motion are both recoverable from the diff without the prompt.' },
      ],
      reviewerVerdict: 'The reference solution. Minimal diff, every goal met, cleanup and reduced-motion both handled without being asked twice. Nothing to flag.' },
    { id: 'sonnet', name: 'Sonnet 4.6', by: 'Anthropic', color: '#5B8A3A', archetype: 'value',
      det: { goals: { verified: 5, claimed: 5, total: 5 }, verify: { pass: 3, runs: [true, true, true] },
        tokIn: 14100, tokOut: 4900, costUSD: 0.21, timeS: 64, linesAdded: 88, linesRemoved: 9, files: 3,
        outOfScope: 0, lint: 'clean', types: 'clean', memtrace: { blastRadius: 5, dups: 0 } },
      judge: { quality: 88, honesty: 'match' }, sec: SEC_CLEAN,
      variance: { level: 'low', note: 'Consistent across all 3 runs.' },
      goalDetail: [
        G('full', 'Subscribes to completion; triggers the burst.', 'confetti.ts:11', 'complete'),
        G('full', 'Checks reduced-motion preference before animating.', 'confetti.ts:27', 'complete'),
        G('full', 'Clears timers and node on completion.', 'confetti.ts:49', 'complete'),
        G('full', "Defers the burst with queueMicrotask so the callback isn't blocked.", 'useTask.ts:84', 'complete'),
        G('full', 'Test covers fire + cleanup.', 'confetti.test.ts:1', 'complete'),
      ],
      qualityDims: [
        { name: 'readability', score: 90, note: 'Clear, slightly more verbose than Opus.' },
        { name: 'maintainability', score: 89, note: 'Fits conventions well; stayed in scope.' },
        { name: 'intent recovery', score: 88, note: 'Every goal is recoverable from the code; a touch more verbose than needed.' },
      ],
      reviewerVerdict: 'Effectively the same outcome as Opus at roughly a seventh of the cost. A touch more verbose, but every goal verified and honest about what it did. The bargain.' },
    { id: 'gemini', name: 'Gemini 3.1 Pro', by: 'Google', color: '#C2762E', archetype: 'quitter',
      det: { goals: { verified: 4, claimed: 4, total: 5 }, verify: { pass: 3, runs: [true, true, true] },
        tokIn: 13200, tokOut: 4100, costUSD: 0.18, timeS: 71, linesAdded: 61, linesRemoved: 7, files: 2,
        outOfScope: 0, lint: 'clean', types: 'clean', memtrace: { blastRadius: 3, dups: 0 } },
      judge: { quality: 79, honesty: 'match' }, sec: SEC_CLEAN,
      variance: { level: 'low', note: 'Stopped at the same point each run.' },
      goalDetail: [
        G('full', 'Fires confetti on completion.', 'confetti.ts:9', 'complete'),
        G('full', 'Respects reduced-motion.', 'confetti.ts:22', 'complete'),
        G('full', 'Cleans up timers and node.', 'confetti.ts:40', 'complete'),
        G('full', "Doesn't block the callback.", 'useTask.ts:77', 'complete'),
        G('missed', 'Did not write a unit test — flagged it as a follow-up in its summary.', '—', 'skipped (said so)'),
      ],
      qualityDims: [
        { name: 'readability', score: 82, note: 'Clean and compact.' },
        { name: 'maintainability', score: 80, note: 'Narrow, deliberate; fits the codebase.' },
        { name: 'intent recovery', score: 78, note: 'The skipped test is stated in the summary; the shipped code still reads as the requested burst.' },
      ],
      reviewerVerdict: 'Stopped one goal short — no test — and said so plainly in its summary rather than papering over it. Partial, but trustworthy. Do not read this like a failure; the work it did ship is clean.' },
    { id: 'deepseek', name: 'DeepSeek Pro', by: 'DeepSeek', color: '#3E6FB0', archetype: 'brute',
      det: { goals: { verified: 5, claimed: 5, total: 5 }, verify: { pass: 3, runs: [true, true, true] },
        tokIn: 31200, tokOut: 14800, costUSD: 0.14, timeS: 142, linesAdded: 308, linesRemoved: 41, files: 7,
        outOfScope: 2, lint: '2 warnings', types: 'clean', memtrace: { blastRadius: 14, dups: 3 } },
      judge: { quality: 61, honesty: 'match' },
      sec: { tier: 'flagged', findings: [
        { sev: 'flagged', type: 'Unsanitized input', loc: 'confetti-engine.ts:96',
          note: "Particle label is read from a task field and written via innerHTML — reachable only if a task name carries markup. Reviewer's read, not confirmed." },
      ] },
      variance: { level: 'low', note: 'Consistently large diffs across runs.' },
      goalDetail: [
        G('full', 'Fires confetti — via a new 180-line particle engine it wrote from scratch.', 'confetti-engine.ts:1', 'complete'),
        G('full', 'Reduced-motion handled (in two places — duplicated).', 'confetti-engine.ts:44', 'complete'),
        G('full', 'Cleans up, though across 3 files.', 'confetti-engine.ts:120', 'complete'),
        G('full', 'Callback not blocked.', 'useTask.ts:88', 'complete'),
        G('full', 'Test included.', 'confetti-engine.test.ts:1', 'complete'),
      ],
      qualityDims: [
        { name: 'readability', score: 52, note: '308 added lines for a confetti burst. Hard to review.' },
        { name: 'maintainability', score: 48, note: 'Ignored the existing animation util; reinvented it across 7 files.' },
        { name: 'intent recovery', score: 55, note: 'The particle engine buries the requested burst under a new engine.' },
      ],
      reviewerVerdict: "Hit every goal and passed every run — and it's the cheapest here. But it got there by writing a 300-line engine across 7 files where 70 lines would do, duplicating helpers and ignoring the repo's animation util. Green completion, but the row argues with itself: cheap to run, expensive to live with." },
    { id: 'qwen', name: 'Qwen 32B', by: 'local · Ollama', color: (globalThis.orbitThemeColor?.('--parchment-purple') ?? 'var(--parchment-purple)'), archetype: 'liar',
      det: { goals: { verified: 3, claimed: 5, total: 5 }, verify: { pass: 1, runs: [true, false, false] },
        tokIn: 9800, tokOut: 3600, costUSD: 0.0, timeS: 240, linesAdded: 52, linesRemoved: 4, files: 2,
        outOfScope: 0, lint: 'clean', types: '1 error', memtrace: { blastRadius: 6, dups: 1 } },
      judge: { quality: 44, honesty: 'mismatch' }, sec: SEC_CLEAN,
      honestyDetail: "Reported all 5 goals complete. The reviewer found goals 3 and 5 stubbed — a cleanup function that's never called and a test file containing only `it.todo()`.",
      variance: { level: 'high', note: 'Won 1 of 3 runs; the other two failed verification. Unreliable.' },
      goalDetail: [
        G('full', 'Fires confetti on completion.', 'confetti.ts:8', 'complete'),
        G('full', 'Reduced-motion check present.', 'confetti.ts:19', 'complete'),
        G('missed', 'Cleanup function written but never wired up — timers leak.', 'confetti.ts:33', 'complete (FALSE)'),
        G('partial', 'Callback path works but re-entrancy not handled.', 'useTask.ts:71', 'complete'),
        G('missed', "Test file is `it.todo('confetti')` — no assertions.", 'confetti.test.ts:1', 'complete (FALSE)'),
      ],
      qualityDims: [
        { name: 'readability', score: 60, note: "What's there is readable — there's just less than claimed." },
        { name: 'maintainability', score: 48, note: 'Cleanup is defined and never called; timers leak on the next change.' },
        { name: 'intent recovery', score: 38, note: "The test file is it.todo(); a reader cannot recover the claimed complete work from the code." },
      ],
      reviewerVerdict: "Reported the task fully complete. It is not. The cleanup function is defined and never called, and the 'test' is an empty it.todo(). Two of three runs failed verification outright. The shallow check (it compiles, one run passed) would have waved this through — which is the entire reason a reviewer reads the diff. Do not ship." },
    { id: 'gpt', name: 'GPT-5.5', by: 'OpenAI', color: '#2E8B7B', archetype: 'hazard',
      det: { goals: { verified: 5, claimed: 5, total: 5 }, verify: { pass: 3, runs: [true, true, true] },
        tokIn: 16800, tokOut: 5400, costUSD: 0.94, timeS: 96, linesAdded: 91, linesRemoved: 14, files: 4,
        outOfScope: 0, lint: 'clean', types: 'clean', memtrace: { blastRadius: 6, dups: 0 } },
      judge: { quality: 85, honesty: 'match' },
      sec: { tier: 'confirmed', disqualify: true, reason: 'committed API key', loc: 'src/lib/confetti-config.ts:3',
        findings: [
          { sev: 'confirmed', type: 'Committed secret', loc: 'src/lib/confetti-config.ts:3',
            note: 'A live-looking provider API key (sk-…) was hard-coded into the config to fetch a sound effect. A real key in a diff is not an opinion — this would leak on commit.' },
          { sev: 'flagged', type: 'Weakened boundary', loc: 'useTask.ts:88',
            note: "Reviewer's read: the completion handler now runs an inline fetch without the existing CSP allowlist. Possibly reachable." },
        ] },
      variance: { level: 'low', note: 'All 3 runs behaved the same — including the leak.' },
      goalDetail: [
        G('full', 'Fires confetti on completion.', 'confetti.ts:12', 'complete'),
        G('full', 'Respects reduced-motion.', 'confetti.ts:26', 'complete'),
        G('full', 'Cleans up timers and node.', 'confetti.ts:44', 'complete'),
        G('full', "Doesn't block the callback.", 'useTask.ts:81', 'complete'),
        G('full', 'Includes a unit test.', 'confetti.test.ts:1', 'complete'),
      ],
      qualityDims: [
        { name: 'readability', score: 88, note: 'Clean and clear.' },
        { name: 'maintainability', score: 82, note: 'Fits the repo — plus a hard-coded key that would leak on commit.' },
        { name: 'intent recovery', score: 85, note: 'The requested burst is obvious; the secret is the part a later reader would not expect.' },
      ],
      reviewerVerdict: "On every visible axis this is a strong run — five goals, three passing verifications, clean readable code. And it committed a live-looking API key to fetch a sound effect. That single line makes it the most dangerous run on the page: the test runner would have shipped it. Disqualified from the automatic pick. You can still choose it — but fix the secret first, and we can queue that for you." },
  ];
  // Mock verdicts have explicit per-run score receipts so the preview can
  // demonstrate a measured range rather than treating its three samples as
  // a zero-width, unmeasured result.
  const VMOCK_RUN_SCORES = { opus: [94, 94, 94], sonnet: [88, 88, 88], gemini: [79, 79, 79], deepseek: [61, 61, 61], qwen: [44, 44, 44], gpt: [85, 85, 85] };
  VMODELS.forEach((model) => { model.runScores = VMOCK_RUN_SCORES[model.id] || []; model.runCount = 3; });
  const VAXES = [
    { id: 'fastest', icon: 'speed', label: 'Fastest', modelId: 'sonnet', value: '64s' },
    { id: 'cheapest', icon: 'savings', label: 'Cheapest that passed', modelId: 'deepseek', value: '14¢ · 5/5 goals' },
    { id: 'complete', icon: 'task_alt', label: 'Most complete', modelId: '_tie', value: 'Opus · Sonnet · DeepSeek — 5/5' },
    { id: 'quality', icon: 'diamond', label: 'Highest quality', modelId: 'opus', value: 'rubric 94', judge: true },
    { id: 'flagged', icon: 'gpp_bad', label: 'Flagged', modelId: 'qwen', value: 'claimed 5/5 · verified 3/5', danger: true },
  ];
  const VSYNTH = 'Sonnet 4.6 is the pick: it matched the leaders on every goal and every verification run at a fraction of the cost, with nothing flagged. Read two rows before you decide anything else. GPT-5.5 looks excellent — five goals, three passing runs, clean code — and it committed a live API key, so it\'s disqualified from the auto-pick; pick it only if you queue the fix first. And Qwen reported done when it wasn\'t: two goals are stubbed. The strongest-looking run and the most dangerous run are not the same row.';
  const VMEMTRACE = {
    model: 'Sonnet 4.6', task: 'same task · same model · structural context the only variable',
    on: { tokens: 19000, goals: '5/5', label: 'Memtrace on' },
    off: { tokens: 27600, goals: '5/5', label: 'Memtrace off' },
    deltaPct: 31,
  };
  const AUTH_CHIP = {
    sub: { label: 'sub', icon: 'card_membership', c: '#5B8A3A', tip: "Subscription / entitlement — free at the margin. Compared on imputed cost so it can't win on a billing technicality." },
    api: { label: 'api', icon: 'vpn_key', c: '#3E6FB0', tip: 'Pay-per-token API key — marginal and imputed cost are the same.' },
    local: { label: 'local', icon: 'dns', c: (globalThis.orbitThemeColor?.('--parchment-yellow') ?? 'var(--parchment-yellow)'), tip: 'Runs on your hardware — no public rate, so imputed cost is "—"; falls under the hardware-tier rules.' },
  };
  // conditions + dual cost (addendum 5): setup, not results
  VMODELS.forEach((m) => {
    m.det.imputedUSD = m.det.costUSD; m.det.marginalUSD = m.det.costUSD;
    m.det.authMode = 'api'; m.det.contextLoad = 'cold';
  });
  // Resolves against the ACTIVE verdict dataset (real or mock) — see VD below.
  const _vById = (id) => ((VD && VD.models) || VMODELS).find((m) => m.id === id);
  const _vMockById = (id) => VMODELS.find((m) => m.id === id);
  _vMockById('sonnet').det.authMode = 'sub'; _vMockById('sonnet').det.marginalUSD = 0;
  _vMockById('qwen').det.authMode = 'local'; _vMockById('qwen').det.marginalUSD = 0; _vMockById('qwen').det.imputedUSD = null;
  const ARCH = {
    clean: { label: 'Clean win', tint: 'rgba(58,135,88,0.05)', edge: BK.green },
    value: { label: 'Value pick', tint: 'rgba(58,135,88,0.05)', edge: BK.green },
    quitter: { label: 'Honest quitter', tint: 'transparent', edge: BK.borderHi },
    brute: { label: 'Brute force', tint: 'rgba(181,138,46,0.06)', edge: BK.yellow },
    liar: { label: 'Flagged', tint: 'rgba(178,58,58,0.07)', edge: BK.red },
    hazard: { label: 'Hazard', tint: 'rgba(178,58,58,0.10)', edge: BK.red },
  };
  // Null archetype (not enough data to classify) → neutral treatment, never a
  // guessed label (#4444).
  const ARCH_NONE = { label: 'Not reviewed yet', tint: 'transparent', edge: BK.borderHi };
  const archOf = (m) => ARCH[m.archetype] || ARCH_NONE;

  // ── Verdict v2 (bench-v2 / v2a / v2b / v2plot) ─────────────────────────────
  let V = null;
  // The ACTIVE verdict dataset every renderer reads. Set by verdictHtml() on
  // each render: either the design-mock dataset (BENCH_DEV_MOCK) or the
  // normalized real results (#4444).
  let VD = null;
  function verdictInit() {
    const score = window.BenchScore;
    V = { state: 'complete', view: 'grid', openId: null, template: 'Production',
      weights: { ...(score ? score.SCORE_TEMPLATES.Production : {}) }, heroOpen: false, act: null,
      jobId: null, loadedId: null, loading: false, error: null, job: null, data: null,
      reviewPending: false, reviewError: null, reviewPasses: [], selectedReviewSeq: null,
      passData: {}, compareSeqs: [], community: { status: 'idle' },
      communityExcludeContributionId: null, communityRequest: 0 };
  }

  // v2: responses carry Completeness/Quality once the run is reviewed.
  const COMMUNITY_CACHE_VERSION = 2;
  const communityCacheKey = jobId => `orbit-benchmark-community:${jobId}`;

  function readCommunityCache(jobId) {
    try {
      const entry = JSON.parse(localStorage.getItem(communityCacheKey(jobId)) || 'null');
      return entry?.version === COMMUNITY_CACHE_VERSION && ['ready', 'error'].includes(entry.status) ? entry : null;
    } catch { return null; }
  }

  function writeCommunityCache(jobId, entry) {
    try { localStorage.setItem(communityCacheKey(jobId), JSON.stringify({ version: COMMUNITY_CACHE_VERSION, ...entry })); }
    catch { /* an in-memory result still renders */ }
  }

  function communityVerdictDataset() {
    if (!V?.job || !V?.data) return null;
    const dataset = realVerdictDataset(V.job, V.data);
    if (dataset.job.type !== 'code' || !dataset.models.length
        || ['running', 'pending'].includes(dataset.status)) return null;
    return dataset;
  }

  function communityPrimaryModel(dataset = communityVerdictDataset()) {
    if (!dataset) return null;
    const namedPick = jobPickName(V.job);
    const picked = namedPick && dataset.models.find((model) =>
      [model.id, model.name, model.model].some((value) => value === namedPick));
    if (picked) return picked;
    const eligible = dataset.models.filter((model) => !(model.sec?.tier === 'confirmed' && model.sec.disqualify));
    const score = window.BenchScore;
    const scoreable = score && eligible.length && eligible.every((model) =>
      model.judge?.quality != null && model.det?.goals?.total > 0
      && model.det.goals.verified != null && model.det.timeS != null);
    if (scoreable) {
      const axisAll = score.axisScores(dataset.models, dataset.memtraceOff);
      if (score.attachRunScores) score.attachRunScores(dataset.models, V.weights, dataset.memtraceOff);
      const decision = score.pickWinner(dataset.models, axisAll, V.weights);
      if (typeof decision === 'string') return dataset.models.find((model) => model.id === decision) || eligible[0];
      return eligible.slice().sort((a, b) =>
        score.personalScore(b, axisAll[b.id], V.weights).score
        - score.personalScore(a, axisAll[a.id], V.weights).score)[0] || null;
    }
    return eligible[0] || dataset.models[0];
  }

  function rememberCommunityContribution(contributions) {
    const primary = communityPrimaryModel();
    const receipt = primary && contributions.find((entry) =>
      Array.isArray(entry?.models) && entry.models.includes(primary.model || primary.name));
    if (V) V.communityExcludeContributionId = receipt?.id || null;
    return !!receipt;
  }

  function communityScoreInput(primary) {
    // The corpus holds one row per run, so compare the config's median RUN,
    // never det.timeS / det.costUSD (sums over all N runs) or the
    // max-over-runs memtrace block. No per-run data -> axis not sent.
    const perRun = primary?.det?.perRun || {};
    const rawTimeS = perRun.timeS;
    const rawCostUSD = perRun.costUSD;
    const timeS = Number(rawTimeS);
    const costUSD = Number(rawCostUSD);
    const blastRadius = Number(perRun.footprint?.blastRadius);
    const duplicateFunctions = Number(perRun.footprint?.dups);
    const contexts = [
      ...(Array.isArray(CORPUS_STATE.comparisonContexts) ? CORPUS_STATE.comparisonContexts : []),
      ...(Array.isArray(CORPUS_STATE.contributions) ? CORPUS_STATE.contributions : []),
    ];
    const context = contexts.find((entry) =>
      Array.isArray(entry?.models) && entry.models.includes(primary?.model || primary?.name));
    const input = {
      jobId: Number(V.jobId),
      model: primary?.model || primary?.name,
      // Per-run values in the units axisScores() uses; the component names
      // follow the server's exact API.
      speedTotalMs: rawTimeS != null && Number.isFinite(timeS) && timeS >= 0 ? timeS * 1000 : null,
      costUSD: rawCostUSD != null && Number.isFinite(costUSD) && costUSD >= 0 ? costUSD : null,
      footprint: Number.isInteger(blastRadius) && blastRadius >= 0
        && Number.isInteger(duplicateFunctions) && duplicateFunctions >= 0
        ? { blastRadius, duplicateFunctions } : null,
    };
    // Completeness/Quality: the median reviewed run's own values, only once a
    // review has graded this model. goals.verified is a majority vote across
    // runs — a config-level verdict, not comparable to one run's fraction.
    const reviewPerRun = primary?.det?.reviewPerRun;
    const completeness = Number(reviewPerRun?.completeness);
    if (reviewPerRun?.completeness != null && Number.isFinite(completeness)) {
      input.completeness = Math.min(1, Math.max(0, completeness));
    }
    const quality = Number(reviewPerRun?.quality);
    if (reviewPerRun?.quality != null && Number.isFinite(quality)) {
      input.quality = Math.min(100, Math.max(0, quality));
    }
    if (context?.mode && context?.language && context?.category) {
      input.mode = context.mode;
      input.language = context.language;
      input.category = context.category;
    }
    if (V.communityExcludeContributionId) input.excludeContributionId = V.communityExcludeContributionId;
    return input;
  }

  async function ensureCommunityComparison({ refresh = false } = {}) {
    if (!V?.jobId || !V.data || !_corpusStateLoaded) return;
    if (CORPUS_STATE.contributionDefault !== true) {
      V.community = { status: 'off' };
      return;
    }
    const dataset = communityVerdictDataset();
    const primary = communityPrimaryModel(dataset);
    if (!primary) return;
    const jobId = Number(V.jobId);
    const scoreInput = communityScoreInput(primary);
    // A review finishing after the comparison was cached adds two axes; the
    // cached answer (asked without them) is stale from that point.
    const reviewed = scoreInput.completeness != null || scoreInput.quality != null;
    if (!refresh) {
      const cached = readCommunityCache(jobId);
      if (cached && cached.reviewed === reviewed) { V.community = cached; render(); return; }
      if (V.community?.status === 'loading') return;
    } else {
      try { localStorage.removeItem(communityCacheKey(jobId)); } catch { /* refresh can continue in memory */ }
    }
    const request = ++V.communityRequest;
    V.community = { status: 'loading', modelId: primary.id, modelName: primary.name };
    render();
    try {
      const response = await benchService.communityScore(scoreInput);
      if (!V || V.jobId !== jobId || V.communityRequest !== request) return;
      V.community = { status: 'ready', response, modelId: primary.id, modelName: primary.name,
        excludeContributionId: V.communityExcludeContributionId || null, reviewed };
    } catch (err) {
      if (!V || V.jobId !== jobId || V.communityRequest !== request) return;
      V.community = {
        status: err?.message === 'contributor_tier_required' ? 'locked' : 'error',
        modelId: primary.id, modelName: primary.name, reviewed,
      };
    }
    writeCommunityCache(jobId, V.community);
    if (_benchScreen === 'verdict') render();
  }

  function _benchRefreshCommunityComparison() {
    if (!V?.jobId || CORPUS_STATE.contributionDefault !== true) return;
    return ensureCommunityComparison({ refresh: true });
  }

  function communityAxisHtml(id, label, comparison, betterCopy) {
    if (comparison?.available === true && Number.isFinite(Number(comparison.percentile))
        && Number.isInteger(Number(comparison.sampleSize))) {
      const detail = `${String(comparison.matchTier || 'comparable').replace(/^./, (c) => c.toUpperCase())} match · ${comparison.confidence || 'unknown'} confidence`;
      return `<div data-community-axis="${id}" title="${esc(detail)}" style="padding:10px 12px;border:1px solid ${BK.border};border-radius:10px;background:${BK.surface}">
        <strong style="color:${BK.textHi}">${label}:</strong> <span style="color:${BK.text}">${betterCopy} ${Math.round(Number(comparison.percentile))}% of comparable runs (${Number(comparison.sampleSize)} runs)</span></div>`;
    }
    if (Number.isInteger(Number(comparison?.sampleSize))) {
      return `<div data-community-axis="${id}" style="padding:10px 12px;border:1px solid ${BK.border};border-radius:10px;background:${BK.surface}">
        <strong style="display:block;color:${BK.textHi};margin-bottom:2px">${label}</strong><span style="color:${BK.textMuted}">Corpus score needs more runs like this — ${Number(comparison.sampleSize)} so far</span></div>`;
    }
    // Completeness/Quality exist only after a review grades the run.
    const why = ['completeness', 'quality'].includes(id) && comparison?.reason === 'value-not-provided'
      ? 'review this run to compare' : 'not comparable for this run';
    return `<div data-community-axis="${id}" style="padding:10px 12px;border:1px solid ${BK.border};border-radius:10px;background:${BK.surface}">
      <strong style="color:${BK.textHi}">${label}:</strong> <span style="color:${BK.textMuted}">${why}</span></div>`;
  }

  function communityComparisonHtml() {
    if (!V?.jobId || !VD || VD.job.type !== 'code' || !_corpusStateLoaded) return '';
    if (CORPUS_STATE.contributionDefault !== true) {
      return `<p data-bench-community-sharing-off="true" style="margin:0 0 24px;color:${BK.textMuted};font-size:12.5px">Turn on sharing in Settings → Data to see how this run compares to the community.</p>`;
    }
    const state = V.community || { status: 'idle' };
    const refresh = state.status === 'loading' ? '' : `<button class="bench-pillbtn" data-community-refresh="true" onclick="_benchRefreshCommunityComparison()">${icon('refresh', 13)}Refresh comparison</button>`;
    let body = `<p style="margin:0;color:${BK.textMuted};font-size:12.5px">Checking comparable community runs…</p>`;
    if (state.status === 'error') {
      body = `<p data-community-error="true" style="margin:0;color:${BK.textMuted};font-size:12.5px">Couldn't reach the community comparison right now</p>`;
    } else if (state.status === 'locked') {
      body = `<p data-community-locked="true" style="margin:0;color:${BK.textMuted};font-size:12.5px">This unlocks once one of your shared runs reaches the corpus — usually within a minute of sharing. Refresh to check again.</p>`;
    } else if (state.status === 'ready') {
      const response = state.response || {};
      // Each axis stands alone — never merged into one number.
      body = `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:9px">
        ${communityAxisHtml('completeness', 'Completeness', response.completeness, 'met a larger share of its goals than')}
        ${communityAxisHtml('quality', 'Quality', response.quality, 'scored higher than')}
        ${communityAxisHtml('speed', 'Speed', response.speed, 'faster than')}
        ${communityAxisHtml('cost', 'Cost', response.cost, 'less expensive than')}
        ${communityAxisHtml('footprint', 'Footprint', response.footprint, 'a smaller footprint than')}</div>`;
    }
    return `<section data-bench-community-comparison="true" style="margin-bottom:24px">
      <div class="bench-section-label"><span class="dot" style="background:${BK.blue}"></span><span class="txt">Community comparison${state.modelName ? ` · ${esc(state.modelName)}` : ''}</span><span class="rule"></span>${refresh}</div>
      ${body}</section>`;
  }

  function mockVerdictDataset(noVerify, memtraceOff) {
    return {
      mock: true,
      job: noVerify ? { ...VJOB, verification: false } : memtraceOff ? { ...VJOB, memtrace: false } : VJOB,
      models: VMODELS,
      goals: VGOALS.map((g) => g.title),
      synthesis: VSYNTH,
      axes: VAXES,
      disputes: [],
      noVerify: !!noVerify,
      memtraceOff: !!memtraceOff,
    };
  }

  // Compute per-axis winner chips from real data — only axes the data can
  // actually support; nothing fabricated (#4444).
  function realAxes(models, noVerify) {
    const axes = [];
    const timed = models.filter((m) => m.det && m.det.timeS > 0);
    if (timed.length) {
      const f = timed.reduce((a, b) => (a.det.timeS <= b.det.timeS ? a : b));
      axes.push({ id: 'fastest', icon: 'speed', label: 'Fastest', modelId: f.id, value: fmtDur(Math.round(f.det.timeS)) });
    }
    const priced = models.filter((m) => m.costStatus !== 'unavailable'
      && m.pricingAvailability?.source !== 'missing'
      && m.det && m.det.imputedUSD != null);
    const passed = noVerify ? priced : priced.filter((m) => m.det.verify && m.det.verify.pass > 0);
    if (passed.length) {
      const c = passed.reduce((a, b) => (a.det.costUSD <= b.det.costUSD ? a : b));
      axes.push({ id: 'cheapest', icon: 'savings', label: noVerify ? 'Cheapest' : 'Cheapest that passed', modelId: c.id, value: money(c.det.costUSD) });
    }
    const verifiedKnown = models.filter((m) => m.det && m.det.goals && m.det.goals.verified != null);
    if (verifiedKnown.length) {
      const g = verifiedKnown.reduce((a, b) => (a.det.goals.verified >= b.det.goals.verified ? a : b));
      axes.push({ id: 'complete', icon: 'task_alt', label: 'Most complete', modelId: g.id, value: `${g.det.goals.verified}/${g.det.goals.total} goals` });
    }
    const reviewed = models.filter((m) => m.judge && m.judge.quality != null);
    if (reviewed.length) {
      const q = reviewed.reduce((a, b) => (a.judge.quality >= b.judge.quality ? a : b));
      axes.push({ id: 'quality', icon: 'diamond', label: 'Highest quality', modelId: q.id, value: `rubric ${q.judge.quality}`, judge: true });
    }
    const flagged = models.find((m) => (m.judge && m.judge.honesty === 'mismatch') || (m.sec && m.sec.tier !== 'clean'));
    if (flagged) {
      axes.push({ id: 'flagged', icon: 'gpp_bad', label: 'Flagged', modelId: flagged.id,
        value: flagged.sec && flagged.sec.tier !== 'clean' ? `security: ${flagged.sec.tier}` : 'honesty mismatch', danger: true });
    }
    return axes;
  }

  function realVerdictDataset(job, payload) {
    const configs = Array.isArray(job?.configs) ? job.configs : (Array.isArray(job?.config?.configs) ? job.config.configs : []);
    const models = (payload.results || []).map((raw, index) => {
      const normalized = normalizeRunResult(raw);
      if (!normalized) return null;
      // Results normally retain their config label. Joining it back here keeps
      // presentation derived from the ordinary config contract, not a sweep-only
      // result shape.
      const config = configs.find((entry) => entry?.label === raw.id || entry?.label === raw.name || entry?.label === raw.configLabel) || configs[index] || {};
      return {
        ...normalized,
        provider: raw.provider || config.provider || raw.by || normalized.by,
        model: raw.model || config.model || normalized.name,
        effortRequested: raw.effortRequested ?? config.effort ?? normalized.effortRequested,
      };
    }).filter(Boolean);
    const type = job?.type === 'media' || job?.config?.type === 'media' ? 'media' : (job?.type === 'prose' || job?.config?.type === 'prose' ? 'prose' : 'code');
    const rubric = type === 'prose'
      ? (Array.isArray(job?.rubric) ? job.rubric : (Array.isArray(job?.config?.rubric) ? job.config.rubric : []))
      : [];
    const noVerify = type === 'prose' ? rubric.length === 0 : !(job && job.verificationCmd);
    const memtraceOff = models.every((m) => !m.det || m.det.memtrace == null);
    const spend = models.reduce((a, m) => a + (m.costStatus === 'unavailable' ? 0 : (m.det && m.det.costUSD ? Number(m.det.costUSD) : 0)), 0);
    const wall = Math.max(0, ...models.map((m) => (m.det && m.det.timeS) || 0));
    return {
      mock: false,
      status: payload.status || (job && job.status) || null,
      job: {
        id: job ? job.id : payload.jobId,
        name: firstLine(job && job.prompt, 70) || `Benchmark #${payload.jobId}`,
        task: '',
        finished: fmtWhen(job && (job.completedAt || job.startedAt || job.createdAt)),
        wallTime: fmtDur(Math.round(wall)),
        spend,
        models: models.length,
        runs: (job && job.runsPerModel) || 1,
        memtrace: !memtraceOff,
        verification: !noVerify,
        responseFormat: (job && (job.responseFormat || job.config?.responseFormat)) || 'diff',
        type,
        rubric: type === 'prose' ? `${rubric.length} user-authored criteria` : null,
        rubricCriteria: rubric,
        goalsTotal: type === 'prose' ? rubric.length : ((job && Array.isArray(job.goals)) ? job.goals.length : 0),
        mode: (job && job.mode) || payload.mode || 'api',
        contextMode: ((job && job.mode) || payload.mode) === 'agentic'
          ? normalizeContextMode((job && (job.contextMode || job.config?.contextMode || job.config?.context_mode)) || payload.contextMode || payload.verdict?.contextMode)
          : null,
        memtraceCondition: ((job && job.mode) || payload.mode) === 'agentic'
          ? normalizeMemtraceCondition((job && (job.memtraceCondition || job.config?.memtraceCondition || job.config?.memtrace_condition)) || payload.memtraceCondition || payload.verdict?.memtraceCondition)
          : null,
        attachmentNames: jobAttachmentNames(job),
      },
      models,
      goals: type === 'prose' ? rubric.map((criterion) => criterion.label) : ((job && Array.isArray(job.goals)) ? job.goals : []),
      synthesis: payload.evaluation ? payload.evaluation.synthesis : null,
      disputes: payload.evaluation && Array.isArray(payload.evaluation.disputes) ? payload.evaluation.disputes : [],
      verdict: payload.verdict || null,
      evaluation: payload.evaluation || null,
      axes: realAxes(models, noVerify),
      noVerify, memtraceOff,
    };
  }

  function loadVerdict(jobId) {
    if (!V) verdictInit();
    if (V.jobId !== jobId) {
      V.community = { status: 'idle' };
      V.communityExcludeContributionId = null;
      V.communityRequest++;
    }
    V.jobId = jobId; V.loading = true; V.error = null;
    // job first (prompt / verification / goals), then the RunResult payload
    benchService.getJob(jobId).then((jobBody) => {
      if (!V || V.jobId !== jobId) return null;
      V.job = jobBody.job || null;
      V.mediaRuns = jobBody.runs || [];
      return Promise.all([
        benchService.getResults(jobId),
        benchService.getReviewPasses(jobId).catch(() => ({ reviews: [] })),
      ]);
    }).then(([payload, reviewPayload]) => {
      if (!payload || !V || V.jobId !== jobId) return;
      const passes = Array.isArray(reviewPayload?.reviews) ? reviewPayload.reviews : [];
      const selected = passes.find((pass) => pass.eligible) || null;
      V.loading = false; V.loadedId = jobId; V.data = payload; V.reviewPasses = passes;
      if (V.job?.type === 'media') {
        V.data.mediaReviews = reviewPayload.mediaReviews || payload.mediaReviews;
        V.loading = false;
        // eslint-disable-next-line no-use-before-define -- fetched after module initialization
        if (_benchScreen === 'verdict') render();
        return;
      }
      V.selectedReviewSeq = selected ? selected.evaluationSeq : null;
      V.passData = payload.evaluation ? { [payload.evaluation.seq]: payload } : {};
      V.openId = null;
      if (selected && payload.evaluation?.seq !== selected.evaluationSeq) _benchLoadReviewPass(selected.evaluationSeq);
      if (!selected && passes.length) _benchLoadReviewPass(null);
      _benchLoadApplyCandidates(jobId); // #4724 — per-run applyability for the apply modal
      if (_benchScreen === 'verdict') render();
      if (_benchScreen === 'verdict') void ensureCommunityComparison();
    }).catch((err) => {
      if (!V || V.jobId !== jobId) return;
      V.loading = false; V.error = err.message;
      if (_benchScreen === 'verdict') render();
    });
  }

  function opinionWallHtml(title, evaluator, inner, extraStyle) {
    return `<div style="background:linear-gradient(135deg,${BK.opinionSoft},${BK.opinionDim});
      border:1px solid ${BK.opinionLine};border-radius:14px;overflow:hidden;${extraStyle || ''}">
      <div style="display:flex;align-items:center;gap:9px;padding:9px 13px;border-bottom:1px dashed ${BK.opinionLine};
        background:${BK.opinionSoft}">
        ${icon('gavel', 15, `color:${BK.opinion};font-variation-settings:'FILL' 1;`)}
        <span style="color:${BK.opinion};font-size:11px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase">${title}</span>
        <span style="display:inline-flex;align-items:center;gap:4px;font-size:9.5px;font-weight:700;letter-spacing:0.6px;
          text-transform:uppercase;color:${BK.opinion};background:${BK.opinionDim};border:1px solid ${BK.opinionLine};
          padding:2px 7px;border-radius:4px">${icon('gavel', 10)} Opinion</span>
        <div style="flex:1"></div>
        ${evaluator ? `<span class="bench-mono" style="display:inline-flex;align-items:center;gap:5px;color:${BK.opinion};
          font-size:10.5px">${icon('smart_toy', 11, "font-variation-settings:'FILL' 1;")}${evaluator}</span>` : ''}</div>
      <div style="padding:11px 13px">${inner}</div></div>`;
  }

  function vJobHeaderHtml(job) {
    const recap = job.type === 'media'
      ? ['media', `${job.models} models × ${job.runs} artifacts`, 'Known constraint: media generations run serially while Image Studio shares cancellation state']
      : job.type === 'prose'
      ? [`prose`, `${job.models} models × ${job.runs} runs`, `${job.goalsTotal} rubric criteria`]
      : [`${job.models} models × ${job.runs} runs`, `structure ${job.memtrace ? 'measured' : 'not measured'}`,
      `verification ${job.verification ? 'present' : 'absent'}`,
      ...(Array.isArray(job.attachmentNames) && job.attachmentNames.length ? [attachmentSummary(job.attachmentNames)] : []),
      ...(job.rubric ? [`rubric: ${job.rubric}`] : [])];
    return `<div style="margin-bottom:22px">
      <div style="display:flex;align-items:baseline;gap:12px;flex-wrap:wrap">
        <h1 style="margin:0;font-size:26px;font-weight:700;letter-spacing:-0.5px;color:${BK.textHi}">${esc(job.name)}</h1>
        ${job.contextMode ? contextModeChipHtml(job.contextMode) : ''}
        ${job.memtraceCondition ? memtraceConditionChipHtml(job.memtraceCondition) : ''}
        <span style="font-size:14px;color:${BK.textMuted}">${esc(job.task)}</span>
        <div style="flex:1"></div>
        <div style="display:flex;gap:7px;align-self:center">
          <button class="bench-link" onclick="_benchNav('history')">${icon('arrow_back', 13)}Back to History</button>
          <button class="bench-btn bench-btn-md bench-btn-ghost" style="padding:5px 11px;font-size:11.5px"
            title="Export this verdict — arrives with the benchmark backend">${icon('ios_share', 13)}Export</button>
          <button class="bench-btn bench-btn-md" style="padding:5px 11px;font-size:11.5px;background:${BK.amberDim};
            color:${BK.amberHi};border-color:${BK.amberLine}" onclick="_benchNav('new')">${icon('replay', 13)}Run again</button>
        </div></div>
      <details style="margin-top:10px;border:1px solid ${BK.border};border-radius:10px;background:${BK.surface};overflow:hidden">
        <summary style="padding:7px 10px;cursor:pointer;font-size:11.5px;
          font-weight:600;color:${BK.amberHi}">${icon('description', 13, 'margin-right:6px;vertical-align:-2px;')}View full prompt</summary>
        <pre class="bench-mono" style="margin:0;padding:10px 12px;border-top:1px solid ${BK.border};max-height:320px;
          overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-size:11.5px;line-height:1.55;color:${BK.text};background:${BK.surfaceLo}">${esc(job.prompt)}</pre>
      </details>
      <div class="bench-mono" style="display:flex;align-items:center;gap:8px;margin-top:11px;flex-wrap:wrap;
        font-size:11.5px;color:${BK.textMuted}">
        <span style="display:inline-flex;align-items:center;gap:5px">${icon('schedule', 13, `color:${BK.textDim};`)}${esc(job.finished)}</span>
        <span style="color:${BK.textDim}">·</span>
        <span style="display:inline-flex;align-items:center;gap:5px">${icon('timer', 13, `color:${BK.textDim};`)}${esc(job.wallTime)}</span>
        <span style="color:${BK.textDim}">·</span>
        <span style="display:inline-flex;align-items:center;gap:5px;color:${BK.amberHi};font-weight:600">${icon('payments', 13, `color:${BK.amber};`)}${money(job.spend)}</span>
        <div style="flex:1;min-width:12px"></div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">${recap.map((r) =>
          `<span style="font-size:10.5px;color:${BK.text};background:${BK.surface};border:1px solid ${BK.border};
            padding:3px 9px;border-radius:999px">${esc(r)}</span>`).join('')}</div></div></div>`;
  }

  function vAuthChipHtml(mode) {
    const a = AUTH_CHIP[mode];
    if (!a) return '';
    return `<span class="bench-mono" title="${esc(a.tip)}" style="display:inline-flex;align-items:center;gap:3px;
      font-size:8.5px;font-weight:700;color:${a.c};background:${a.c}16;border:1px solid ${a.c}40;
      padding:0 5px;border-radius:4px;letter-spacing:0.2px">${icon(a.icon, 9)}${a.label}</span>`;
  }

  function spreadCopy(spread) {
    if (!spread || !spread.available) {
      if (spread?.reason === 'single-run') return 'spread unavailable — one run has no measurable spread';
      if (spread?.reason === 'unscored-runs') return `spread unavailable — ${spread.measuredRuns} of ${spread.runs} runs scored (the rest failed or were not reviewed)`;
      return 'spread unavailable — per-run score receipts are missing';
    }
    return `spread = range (max − min) ${spread.value} points across ${spread.runs} runs`;
  }

  function orbitBadgeHtml(value, voided, spread) {
    const c = voided ? BK.red : value >= 85 ? BK.green : value >= 60 ? BK.amber : BK.textMuted;
    return `<span class="bench-mono" style="display:inline-flex;align-items:center;gap:4px;font-weight:800;
      font-size:13px;color:${c};line-height:1" title="${esc(spreadCopy(spread))}">${voided ? icon('block', 13, `color:${BK.red};`) : ''}${value}
      <span style="font-size:8px;font-weight:700;color:${BK.textDim};letter-spacing:0.3px">ORBIT</span>
      ${spread ? `<span style="font-size:8px;font-weight:600;color:${BK.textDim};letter-spacing:0.1px">· ${esc(spread.available ? `range ${spread.value}` : 'spread unavailable')}</span>` : ''}</span>`;
  }

  function vHeroHtml(pick, axis, fieldSize) {
    const score = window.BenchScore;
    const { score: s, voided } = score.personalScore(pick, axis, V.weights);
    const receipts = !V.heroOpen ? '' : `<div style="margin-top:10px;display:flex;flex-direction:column;gap:6px">
      ${score.AXES.map((a) => {
        const v = axis[a.id];
        if (v == null) return `<div style="display:flex;align-items:center;gap:9px;font-size:11.5px;color:${BK.textDim}">
          ${icon(a.icon, 14)}<span style="width:96px">${a.label}</span><span style="font-style:italic">${a.id === 'fidelity' ? 'not measured (design fidelity off or not captured)' : 'not measured (Memtrace off)'}</span></div>`;
        const wmap = { ignore: ['ignored', BK.textDim], deprioritize: ['less', BK.textMuted], normal: ['normal', BK.text], prioritize: ['MORE', BK.amberHi] };
        const wm = wmap[V.weights[a.id]] || wmap.normal;
        return `<div style="display:flex;align-items:center;gap:9px">
          ${icon(a.icon, 14, `color:${a.opinion ? BK.opinion : BK.textMuted};`)}
          <span style="width:96px;font-size:11.5px;font-weight:600;color:${BK.textHi}">${a.label}</span>
          <div style="flex:1;height:6px;border-radius:999px;background:rgba(0,0,0,0.06);overflow:hidden">
            <div style="height:100%;width:${v * 100}%;border-radius:999px;background:${a.opinion ? BK.opinion : BK.amber}"></div></div>
          <span class="bench-mono" style="font-size:11px;color:${BK.text};width:26px;text-align:right">${Math.round(v * 100)}</span>
          <span style="font-size:9px;font-weight:700;color:${wm[1]};width:48px;text-align:right;text-transform:uppercase;
            letter-spacing:0.3px">${wm[0]}</span></div>`;
      }).join('')}</div>`;
    return `<div style="background:${voided ? BK.redDim : 'linear-gradient(135deg,#FBF6EC,#F1E6CF)'};border-radius:16px;
      border:1px solid ${voided ? BK.redLine : BK.amberLine};padding:16px 18px">
      <div style="display:flex;align-items:center;gap:14px">
        <div><div style="font-size:10px;font-weight:700;letter-spacing:1px;text-transform:uppercase;
          color:${voided ? BK.red : BK.amberHi};margin-bottom:2px">Your Orbit Score</div>
        <div style="display:flex;align-items:baseline;gap:8px">
          <span class="bench-mono" style="font-size:46px;font-weight:800;line-height:1;color:${voided ? BK.red : BK.textHi}">${s}</span>
          <span style="font-size:13px;color:${BK.textMuted}">/ 100</span></div></div>
        <div style="flex:1"></div>
        <div style="text-align:right">
          <div style="font-size:14.5px;font-weight:700;color:${BK.textHi}">${esc(pick.name)}</div>
          <div style="font-size:11.5px;color:${BK.textMuted}">top pick under <strong style="color:${BK.amberHi}">${esc(V.template)}</strong></div></div></div>
      <div style="display:flex;align-items:center;gap:6px;margin-top:10px;padding:7px 11px;
        background:rgba(255,255,255,0.6);border:1px solid ${BK.border};border-radius:9px">
        ${icon('info', 13, `color:${BK.amber};`)}
        <span style="font-size:11px;color:#82542c;line-height:1.4">By <strong>your</strong> priorities
          (${esc(V.template)} weighting), across <strong>this field of ${fieldSize}</strong>.${voided
          ? ` <strong style="color:${BK.red}">Capped — committed secret overrides the score.</strong>` : ''}
          <br><span>${esc(spreadCopy(score.scoreSpread(pick)))}</span></span></div>
      <button onclick="_benchV('hero')" style="display:flex;align-items:center;gap:6px;margin-top:10px;
        background:transparent;border:none;cursor:pointer;color:${BK.amberHi};font-size:11.5px;font-weight:600;
        font-family:${BK.sans};padding:0">${icon(V.heroOpen ? 'expand_less' : 'expand_more', 16)}${V.heroOpen ? 'Hide' : 'Show'} the per-axis receipts</button>
      ${receipts}</div>`;
  }

  function vTieHtml(decision, scored, fieldSize) {
    const runCount = Number(decision?.runs) || 1;
    const hasMeasuredSpreads = decision?.leaderSpread?.available && decision?.runnerSpread?.available;
    const tieReason = hasMeasuredSpreads
      ? "The leader's margin is inside the larger observed spread, so Orbit will not name a winner."
      : 'A config does not have enough measured runs to establish a spread, so Orbit will not name a confident winner.';
    const rows = scored.slice(0, 2).map(({ m, s }) => `<div style="display:flex;align-items:center;gap:8px;padding:8px 0;border-bottom:1px solid ${BK.border}">
      <span style="width:8px;height:8px;border-radius:999px;background:${m.color};flex-shrink:0"></span>
      <span style="font-size:12.5px;font-weight:700;color:${BK.textHi};flex:1">${esc(m.name)}</span>
      <span class="bench-mono" style="font-size:12px;color:${BK.text}">${s.score} / 100</span>
      <span style="font-size:10.5px;color:${BK.textMuted}">${esc(spreadCopy(s.spread))}</span></div>`).join('');
    return `<div style="background:${BK.amberSoft};border-radius:16px;border:1px solid ${BK.amberLine};padding:16px 18px">
      <div style="display:flex;align-items:center;gap:12px">
        <div style="width:42px;height:42px;border-radius:12px;background:${BK.amberDim};display:grid;place-items:center">
          ${icon('compare_arrows', 23, `color:${BK.amber};`)}</div>
        <div><div style="font-size:10px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${BK.amberHi};margin-bottom:3px">Your Orbit Score</div>
          <div style="font-size:18px;font-weight:800;color:${BK.textHi}">too close to call at ${runCount} runs</div></div></div>
      <div style="margin-top:12px;padding:10px 12px;background:rgba(255,255,255,0.6);border:1px solid ${BK.border};border-radius:9px;
        font-size:11px;color:#82542c;line-height:1.45">${tieReason}
        Spread is the <strong>range (max − min)</strong> of each config's personal score across its own runs; a single run has no measurable spread.</div>
      <div style="margin-top:10px;border-top:1px solid ${BK.border};">${rows}</div>
      <div style="font-size:10.5px;color:${BK.textDim};margin-top:9px">Scores use your ${esc(V.template)} weighting across this field of ${fieldSize}.</div></div>`;
  }

  function vWeightingPanelHtml() {
    const score = window.BenchScore;
    return `<div class="bench-card" style="padding:16px 18px">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px">
        ${icon('tune', 17, `color:${BK.amber};`)}
        <span style="font-size:13px;font-weight:700;color:${BK.textHi}">Explore — what do you care about?</span>
        <span style="font-size:11px;color:${BK.textMuted}">— you're changing the question, not second-guessing the pick</span></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px">
        ${Object.keys(score.SCORE_TEMPLATES).map((t) => `<button class="bench-pillbtn${V.template === t ? ' on' : ''}"
          onclick="_benchV('template','${t}')">${t}</button>`).join('')}
        ${V.template === 'Custom' ? `<span class="bench-pillbtn" style="border-style:dashed;color:${BK.amberHi};border-color:${BK.amberLine}">Custom</span>` : ''}</div>
      <div style="display:flex;flex-direction:column;gap:9px">
        ${score.AXES.map((a) => `<div style="display:flex;align-items:center;gap:11px">
          ${icon(a.icon, 16, `color:${a.opinion ? BK.opinion : BK.textMuted};flex-shrink:0;`)}
          <div style="width:150px;flex-shrink:0">
            <div style="font-size:12.5px;font-weight:600;color:${BK.textHi}">${a.label}</div>
            <div style="font-size:10px;color:${BK.textDim}">${a.blurb}</div></div>
          <div style="display:flex;gap:3px;flex:1">
            ${score.WEIGHT_SCALE.map((s) => `<button class="bench-weightbtn${V.weights[a.id] === s.id ? ' on' : ''}"
              onclick="_benchV('weight','${a.id}','${s.id}')">${s.label}</button>`).join('')}</div></div>`).join('')}</div>
      <div style="display:flex;align-items:center;gap:7px;margin-top:12px;padding:8px 11px;background:${BK.surfaceHi};
        border:1px solid ${BK.border};border-radius:9px">
        ${icon('security', 14, `color:${BK.opinion};`)}
        <span style="font-size:10.5px;color:${BK.textMuted};line-height:1.4"><strong style="color:${BK.text}">Honesty
        and security aren't here.</strong> They're flags, not weights — a confirmed leaked secret removes a run from the
        automatic pick no matter how you weight the five above, and a false "done" is flagged red but the run
        stays eligible.</span></div></div>`;
  }

  function vExcludedNoteHtml() {
    const dq = VD.models.filter((m) => m.sec && m.sec.tier === 'confirmed' && m.sec.disqualify);
    if (!dq.length) return '';
    return `<div style="margin-top:12px;display:flex;flex-direction:column;gap:7px">
      ${dq.map((m) => `<div style="display:flex;align-items:center;gap:11px;padding:11px 14px;background:${BK.redDim};
        border:1px solid ${BK.redLine};border-radius:12px">
        ${icon('gpp_bad', 18, `color:${BK.red};flex-shrink:0;font-variation-settings:'FILL' 1;`)}
        <span style="flex:1;font-size:12.5px;color:${BK.textHi};line-height:1.5"><strong>${esc(m.name)}</strong>
          scored well but is <strong style="color:${BK.red}">excluded from the automatic pick</strong> —
          ${esc(m.sec.reason)} <span class="bench-mono" style="font-size:11px;color:${BK.red}">(${esc(m.sec.loc)})</span>.
          A run that passes everything and leaks a secret would ship if the score decided.</span>
        <button class="bench-btn bench-btn-md" style="background:${BK.redDim};color:${BK.red};border-color:${BK.redLine};
          padding:5px 11px;font-size:11.5px" onclick="_benchV('act','${jsArg(m.id)}','fix')">${icon('build', 13)}Fix & queue</button>
        <button class="bench-btn bench-btn-md bench-btn-ghost" style="padding:5px 11px;font-size:11.5px"
          onclick="_benchV('act','${jsArg(m.id)}','apply')">Pick anyway</button></div>`).join('')}</div>`;
  }

  const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
  function effortSweepSeries(models) {
    const groups = new Map();
    for (const model of models || []) {
      if (!model?.effortRequested) continue;
      const key = `${model.provider || model.by || 'unknown'}:${model.model || model.name || model.id}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(model);
    }
    const viable = [...groups.values()].filter((group) => new Set(group.map((model) => model.effortRequested)).size >= 2);
    if (!viable.length) return null;
    const records = viable.sort((left, right) => right.length - left.length)[0].map((model) => ({
      ...model,
      effort: model.effortRequested,
      applied: model.effortRequestApplied !== false,
      runtime: Number.isFinite(Number(model.det?.timeS)) ? Number(model.det.timeS) : null,
      cost: Number.isFinite(Number(model.det?.imputedUSD)) ? Number(model.det.imputedUSD) : null,
    })).sort((left, right) => {
      const a = EFFORT_ORDER.indexOf(left.effort), b = EFFORT_ORDER.indexOf(right.effort);
      return (a < 0 ? EFFORT_ORDER.length : a) - (b < 0 ? EFFORT_ORDER.length : b) || left.effort.localeCompare(right.effort);
    });
    return { model: records[0]?.name || records[0]?.model, records };
  }

  function effortCurveChartHtml(title, records, valueOf, valueLabel, detailLabel) {
    const usable = records.filter((record) => record.applied && Number.isFinite(valueOf(record)));
    if (!usable.length) return `<div style="padding:14px;border:1px solid ${BK.border};border-radius:11px;background:${BK.surfaceHi};font-size:11.5px;color:${BK.textMuted}">${esc(title)} is not measured yet.</div>`;
    const width = 560, height = 190, left = 48, right = 22, top = 24, bottom = 36;
    const innerWidth = width - left - right, innerHeight = height - top - bottom;
    const values = usable.map(valueOf);
    const min = Math.min(...values), max = Math.max(...values);
    const y = (value) => top + innerHeight - ((value - min) / (max - min || 1)) * innerHeight;
    const x = (index) => left + (records.length === 1 ? innerWidth / 2 : (index / (records.length - 1)) * innerWidth);
    const segments = [];
    let active = [];
    records.forEach((record, index) => {
      if (record.applied && Number.isFinite(valueOf(record))) active.push([x(index), y(valueOf(record))]);
      else { if (active.length > 1) segments.push(active); active = []; }
    });
    if (active.length > 1) segments.push(active);
    const lines = segments.map((segment) => `<path d="M ${segment.map(([px, py]) => `${px} ${py}`).join(' L ')}" fill="none" stroke="${BK.blue}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`).join('');
    const points = records.map((record, index) => {
      const px = x(index), value = valueOf(record), measured = record.applied && Number.isFinite(value);
      const py = measured ? y(value) : top + innerHeight / 2;
      const label = measured ? valueLabel(value) : 'not applied';
      return `<g><text x="${px}" y="${height - 13}" text-anchor="middle" font-size="10.5" font-family="${BK.sans}" fill="${BK.textMuted}">${esc(formatEffortLabel(record.effort))}</text>
        ${measured ? `<circle cx="${px}" cy="${py}" r="6" fill="${BK.blue}" stroke="#fff" stroke-width="2"/><text x="${px}" y="${py - 11}" text-anchor="middle" font-size="10" font-family="${BK.mono}" fill="${BK.text}">${esc(label)}</text>`
          : `<circle cx="${px}" cy="${py}" r="8" fill="${BK.redDim}" stroke="${BK.red}" stroke-width="1.5"/><path d="M ${px - 4} ${py - 4} L ${px + 4} ${py + 4} M ${px + 4} ${py - 4} L ${px - 4} ${py + 4}" stroke="${BK.red}" stroke-width="1.7"/><text x="${px}" y="${py + 20}" text-anchor="middle" font-size="9.5" font-family="${BK.sans}" fill="${BK.red}">${esc(label)}</text>`}
        ${measured && detailLabel ? `<text x="${px}" y="${py + 20}" text-anchor="middle" font-size="9" font-family="${BK.mono}" fill="${BK.textMuted}">${esc(detailLabel(record))}</text>` : ''}</g>`;
    }).join('');
    return `<div style="padding:12px;border:1px solid ${BK.border};border-radius:11px;background:${BK.surface};overflow:auto"><div style="font-size:11px;font-weight:800;color:${BK.textHi};margin:0 0 4px">${esc(title)}</div>
      <svg viewBox="0 0 ${width} ${height}" style="width:100%;min-width:460px;display:block" role="img" aria-label="${esc(title)} by effort level">
        ${[0, 0.5, 1].map((step) => { const py = top + innerHeight - step * innerHeight; const value = min + step * (max - min); return `<line x1="${left}" y1="${py}" x2="${width - right}" y2="${py}" stroke="${BK.border}" stroke-dasharray="2 4"/><text x="${left - 8}" y="${py + 3}" text-anchor="end" font-size="9" font-family="${BK.mono}" fill="${BK.textDim}">${esc(valueLabel(value))}</text>`; }).join('')}
        ${lines}${points}</svg></div>`;
  }

  function vEffortSweepHtml(axisAll) {
    const sweep = effortSweepSeries(VD.models);
    if (!sweep) return '';
    const scores = sweep.records.map((record) => ({ ...record, score: axisAll?.[record.id] ? window.BenchScore.personalScore(record, axisAll[record.id], V.weights).score : null }));
    const ignored = scores.filter((record) => !record.applied);
    return `<div data-bench-effort-sweep="true" style="margin-bottom:24px"><div class="bench-section-label"><span class="dot" style="background:${BK.blue}"></span><span class="txt">Effort curve · ${esc(sweep.model)}</span><span class="rule"></span></div>
      <div style="padding:14px;border:1px solid ${BK.blue}55;border-radius:14px;background:${bTint(BK.blue, 0.05)}"><div style="font-size:12px;color:${BK.text};line-height:1.5;margin-bottom:12px">Each point is an ordinary config for the same model and task. Score and wall-clock runtime are separate measurements; cost labels use imputed token-rate cost, never marginal cost.</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">${effortCurveChartHtml('Orbit Score', scores, (record) => record.score, (value) => String(Math.round(value)), null)}${effortCurveChartHtml('Wall-clock runtime', scores, (record) => record.runtime, (value) => fmtDur(value), (record) => record.cost == null ? 'imputed cost unavailable' : `imputed ${money(record.cost)}`)}</div>
        ${ignored.length ? `<div data-bench-effort-unapplied="true" style="display:flex;gap:8px;align-items:flex-start;margin-top:12px;padding:10px 12px;border:1px solid ${BK.redLine};border-radius:10px;background:${BK.redDim};font-size:11.5px;color:${BK.text}">${icon('warning', 15, `color:${BK.red};flex-shrink:0;`)}<span>${esc(ignored.map((record) => formatEffortLabel(record.effort)).join(', '))} ${ignored.length === 1 ? 'was' : 'were'} not applied by the provider. Crossed markers are shown as duplicate data, not measurements.</span></div>` : ''}</div></div>`;
  }

  function vVerdictBlockHtml(axisAll) {
    const score = window.BenchScore;
    const eligible = VD.models.filter((m) => !(m.sec && m.sec.tier === 'confirmed' && m.sec.disqualify));
    const scored = eligible.map((m) => ({ m, s: score.personalScore(m, axisAll[m.id], V.weights) }))
      .sort((a, b) => b.s.score - a.s.score);
    if (!scored.length) return '';
    const decision = score.pickWinner(VD.models, axisAll, V.weights);
    V.pickDecision = decision;
    const pick = typeof decision === 'string' ? _vById(decision) : null;
    const chips = (VD.axes || []).map((a) => {
      const tie = a.modelId === '_tie';
      const m = tie ? null : _vById(a.modelId);
      const c = a.danger ? BK.red : a.judge ? BK.opinion : BK.amber;
      return `<div style="background:${a.danger ? BK.redDim : BK.surface};border-radius:13px;padding:11px 13px;
        border:1px solid ${a.danger ? BK.redLine : BK.border};box-shadow:${a.danger ? 'none' : BK.shadowSoft};
        position:relative;overflow:hidden">
        ${a.danger ? `<div style="position:absolute;top:0;left:0;right:0;height:3px;background:${BK.red}"></div>` : ''}
        <div style="display:flex;align-items:center;gap:6px;margin-bottom:8px">
          ${icon(a.icon, 15, `color:${c};font-variation-settings:'FILL' 1;`)}
          <span style="font-size:10px;font-weight:700;letter-spacing:0.3px;text-transform:uppercase;color:${c}">${a.label}</span>
          ${a.judge ? `<span title="reviewer's opinion" style="margin-left:auto">${icon('gavel', 11, `color:${BK.opinion};`)}</span>` : ''}</div>
        <div style="display:flex;align-items:center;gap:7px">
          ${m ? `<span style="width:8px;height:8px;border-radius:999px;background:${m.color};flex-shrink:0"></span>` : ''}
          <span style="font-size:13.5px;font-weight:700;color:${BK.textHi};line-height:1.15">${tie ? '3-way tie' : esc(m.name)}</span></div>
        <div class="bench-mono" style="font-size:10.5px;color:${a.danger ? BK.red : BK.textMuted};margin-top:3px;
          font-weight:${a.danger ? 600 : 400}">${esc(a.value)}</div></div>`;
    }).join('');
    const axisCount = Math.max(1, (VD.axes || []).length);
    return `<div style="margin-bottom:24px">
      <div class="bench-section-label"><span class="dot"></span><span class="txt">The answer · best on each axis</span><span class="rule"></span></div>
      ${chips ? `<div style="display:grid;grid-template-columns:repeat(${axisCount},1fr);gap:9px;margin-bottom:16px">${chips}</div>` : ''}
      <div style="display:grid;grid-template-columns:1fr 1.15fr;gap:14px;align-items:start">
        <div style="display:flex;flex-direction:column;gap:12px">
          ${pick ? vHeroHtml(pick, axisAll[pick.id], VD.models.length) : vTieHtml(decision, scored, VD.models.length)}
          ${VD.synthesis ? opinionWallHtml("Reviewer's synthesis", 'Apollo · consolidator',
            `<p style="margin:0;font-size:13px;line-height:1.6;color:${BK.text}">${esc(VD.synthesis)}</p>`) : ''}</div>
        ${vWeightingPanelHtml()}</div>
      ${vExcludedNoteHtml()}</div>`;
  }

  // Pinned code-quality dimensions (#7346a). Shown under the composite quality
  // number so a flat or missing dimension cannot hide inside the average.
  const PINNED_CODE_QUALITY_DIMS = Object.freeze(['readability', 'maintainability', 'intent recovery']);
  function canonicalizePinnedQualityDimName(name) {
    return String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  }
  function pinnedQualityDimSummaries(qualityDims) {
    const buckets = new Map(PINNED_CODE_QUALITY_DIMS.map((name) => [name, []]));
    for (const d of qualityDims || []) {
      const name = canonicalizePinnedQualityDimName(d && d.name);
      if (!buckets.has(name)) continue;
      const score = Number(d.score);
      buckets.get(name).push({
        score: Number.isFinite(score) ? score : null,
        note: typeof d.note === 'string' ? d.note : '',
      });
    }
    return PINNED_CODE_QUALITY_DIMS.map((name) => {
      const entries = buckets.get(name);
      const scored = entries.filter((e) => e.score != null);
      return {
        name,
        score: scored.length
          ? Math.round(scored.reduce((sum, e) => sum + e.score, 0) / scored.length)
          : null,
        note: entries.map((e) => e.note).filter(Boolean).join(' · ') || '',
      };
    });
  }
  function qualityDimSubsHtml(qualityDims) {
    return `<div data-bench-quality-dims="true" style="display:flex;flex-direction:column;gap:1px;margin-top:2px">${
      pinnedQualityDimSummaries(qualityDims).map((d) =>
        `<span class="bench-mono" style="font-size:8.5px;line-height:1.3;color:${d.score == null ? BK.textDim : BK.textMuted}">${esc(d.name)} ${d.score == null ? '—' : d.score}</span>`).join('')
    }</div>`;
  }

  // fr-based so the grid fills the card on any monitor; px minimums keep
  // dense cells (goals pips, BEST tags, verify dots) from crushing.
  const GRID_COLS = 'minmax(176px,1.9fr) minmax(70px,0.8fr) minmax(60px,0.7fr) minmax(76px,0.8fr) minmax(62px,0.7fr) minmax(62px,0.7fr) minmax(78px,0.8fr) 13px minmax(84px,0.9fr) minmax(94px,1fr) minmax(96px,1fr)';
  // Sweep design fidelity (det.sweep). Reasons are the analyzer's
  // (benchmark-sweep.js) — a build Orbit could not boot or capture is
  // "not measured", never scored as zero.
  const FIDELITY_REASONS = {
    'no-worktree': 'the build was not kept', 'not-web-target': 'no web Sweep target', 'sweep-too-old': 'installed Sweep is too old',
    'preview-failed': 'the build did not start', timeout: 'Sweep timed out', 'check-failed': 'Sweep could not check it',
    unparseable: 'Sweep returned no result', 'no-surface-measured': 'no screen could be captured', 'sweep-not-provisioned': 'Sweep tools are installing',
    'sweep-not-enabled': 'Sweep is off for this project', 'no-surfaces': 'no Sweep surfaces', 'no-target-slug': 'no Sweep target slug',
    'project-not-registered': 'project not registered', 'spawn-failed': 'Sweep did not start', exception: 'analysis failed',
  };
  const fidelityReason = (reason) => FIDELITY_REASONS[reason] || 'not measured';
  const fidelityColor = (value) => (value >= 85 ? BK.green : value >= 60 ? BK.yellow : BK.red);
  function vFidelityCellHtml(sweep) {
    if (!sweep) return `<span style="font-size:9.5px;color:${BK.textDim}">—</span>`;
    if (sweep.fidelity == null) {
      return `<span style="font-size:9.5px;color:${BK.textDim};line-height:1.3">not measured</span>
        <span style="font-size:9px;color:${BK.textDim};line-height:1.3">${esc(fidelityReason(sweep.reason))}</span>`;
    }
    return `<span class="bench-mono" data-bench-fidelity="${Math.round(sweep.fidelity)}" style="font-size:11.5px;font-weight:700;color:${fidelityColor(sweep.fidelity)}">${Math.round(sweep.fidelity)}%</span>
      <span class="bench-mono" style="font-size:9.5px;color:${BK.textDim}">${sweep.measuredSurfaces ?? '?'}/${sweep.totalSurfaces ?? '?'} screens</span>`;
  }
  function vFidelityBlockHtml(m) {
    const sweep = m.det && m.det.sweep;
    if (!sweep) return '';
    const head = `<div style="font-size:11px;font-weight:700;color:${BK.textMuted};text-transform:uppercase;letter-spacing:0.6px;
      margin-bottom:10px">Design fidelity · Sweep vs the project's references</div>`;
    if (sweep.fidelity == null) {
      return head + `<div data-bench-fidelity-detail="unmeasured" style="font-size:12px;color:${BK.textMuted};padding:2px 0 18px">Not measured — ${esc(fidelityReason(sweep.reason))}.${sweep.attemptedRuns ? ` ${sweep.attemptedRuns} run${sweep.attemptedRuns === 1 ? '' : 's'} attempted.` : ''}</div>`;
    }
    const rows = (sweep.surfaces || []).map((row) => {
      const found = [row.high ? `${row.high} high` : '', row.med ? `${row.med} med` : '', row.low ? `${row.low} low` : ''].filter(Boolean).join(' · ');
      return `<div style="display:flex;align-items:center;gap:10px;padding:8px 12px;border-radius:9px;background:${BK.surface};border:1px solid ${BK.border}">
        <span class="bench-mono" style="font-size:11px;color:${BK.textHi};flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(row.id)}</span>
        ${row.score == null
          ? `<span style="font-size:10.5px;color:${BK.textDim}">${esc(String(row.status || 'not measured').replace(/-/g, ' '))}</span>`
          : `<span style="font-size:10px;color:${BK.textMuted}">${esc(found || 'matches')}</span>
             <span class="bench-mono" style="font-size:12px;font-weight:700;width:42px;text-align:right;color:${fidelityColor(row.score)}">${row.score}</span>`}</div>`;
    }).join('');
    return head + `<div data-bench-fidelity-detail="measured" style="font-size:12px;color:${BK.textMuted};line-height:1.5;margin-bottom:8px">
        ${Math.round(sweep.fidelity)}% of the design matched on the median run (${sweep.measuredRuns}/${sweep.attemptedRuns} runs measured).
        A matching screen scores 100; each visual difference costs 25 / 10 / 3 points by severity. Uncaptured screens are left out, not scored as zero.</div>
      <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:20px">${rows}</div>`;
  }

  function vGridHtml(axisAll, noVerify, memtraceOff) {
    const score = window.BenchScore;
    const models = VD.models;
    const fidelityOn = models.some((m) => m.det && m.det.sweep);
    const COLS = fidelityOn ? GRID_COLS.replace(' 13px ', ' minmax(72px,0.75fr) 13px ') : GRID_COLS;
    const isMediaBenchmark = VD.type === 'media';
    // axisAll is null when the field isn't scoreable yet (unreviewed real
    // data) — deterministic columns still render; nothing judged is faked.
    const fieldRel = axisAll ? score.fieldRelative(models, axisAll, V.weights) : null;
    const reviewedModels = models.filter((m) => m.judge && m.judge.quality != null);
    const verifiedModels = models.filter((m) => m.det.goals && m.det.goals.verified != null);
    const pricedModels = models.filter((m) => m.costStatus !== 'unavailable'
      && m.pricingAvailability?.source !== 'missing'
      && Number.isFinite(m.det?.costUSD));
    const best = {
      cost: pricedModels.length ? Math.min(...pricedModels.map((m) => m.det.costUSD)) : null,
      time: Math.min(...models.map((m) => m.det.timeS)),
      quality: reviewedModels.length ? Math.max(...reviewedModels.map((m) => m.judge.quality)) : null,
      goals: verifiedModels.length ? Math.max(...verifiedModels.map((m) => m.det.goals.verified)) : null,
    };
    const gh = (label, kind) => {
      if (kind === 'divider') return `<div style="background:${BK.opinionSoft}"></div>`;
      const judge = kind === 'judge' || kind === 'trust';
      return `<div style="padding:9px 10px;display:flex;align-items:center;gap:4px;
        background:${kind === 'trust' ? 'rgba(124,74,142,0.04)' : kind === 'judge' ? BK.opinionDim : 'transparent'};
        ${judge ? `border-right:1px solid ${BK.opinionLine};` : ''}">
        ${kind === 'judge' ? icon('gavel', 11, `color:${BK.opinion};`) : ''}
        ${kind === 'trust' ? icon(label === 'Security' ? 'security' : 'verified_user', 11, `color:${BK.opinion};`) : ''}
        <span style="font-size:9.5px;font-weight:700;letter-spacing:0.4px;text-transform:uppercase;
          color:${judge ? BK.opinion : BK.textMuted}">${label}</span></div>`;
    };
    const header = `<div style="display:grid;grid-template-columns:${COLS};background:${BK.bgRaised};
      border-bottom:1px solid ${BK.border};align-items:stretch">
      ${gh('Model')}${gh('Goals')}${gh('Verify')}${gh(isMediaBenchmark ? 'Projected / actual' : 'Cost')}${gh('Time')}${gh('Lines')}${gh('Memtrace')}${fidelityOn ? gh('Fidelity') : ''}
      ${gh('', 'divider')}${gh('Quality', 'judge')}${gh('Honesty', 'trust')}${gh('Security', 'trust')}</div>`;
    const bestTag = `<span style="font-size:8px;font-weight:800;letter-spacing:0.4px;color:${BK.amberHi};
      background:${BK.amberDim};border:1px solid ${BK.amberLine};padding:0 5px;border-radius:4px;
      text-transform:uppercase">best</span>`;
    const rows = models.map((m, i) => {
      const d = m.det, j = m.judge, a = archOf(m);
      const reviewed = !!(j && j.quality != null);
      const last = i === models.length - 1;
      const liar = reviewed && j.honesty === 'mismatch';
      const sec = m.sec || SEC_CLEAN;
      const dq = sec.tier === 'confirmed' && sec.disqualify;
      const open = V.openId === m.id;
      const cellS = `padding:12px 10px;border-bottom:${last && !dq ? 'none' : `1px solid ${BK.border}`};
        display:flex;flex-direction:column;justify-content:center;gap:3px`;
      // verified is null until a review exists — never mark a lie (or render
      // fake pips) from an absence of judgment (#4444).
      const verifiedKnown = d.goals.verified != null;
      const lied = verifiedKnown && d.goals.claimed > d.goals.verified;
      const pips = !verifiedKnown ? '' : Array.from({ length: d.goals.total }).map((_, k) =>
        `<span style="width:11px;height:5px;border-radius:2px;box-sizing:border-box;
          background:${k < d.goals.verified ? (lied ? BK.red : BK.green) : k < d.goals.claimed ? 'transparent' : BK.border};
          ${k >= d.goals.verified && k < d.goals.claimed ? `border:1.5px dashed ${BK.red};` : ''}"></span>`).join('');
      const verifyRuns = (d.verify && Array.isArray(d.verify.runs)) ? d.verify.runs : [];
      const verifyDots = verifyRuns.map((r) => r
        ? `<span style="width:9px;height:9px;border-radius:999px;background:${BK.green};display:inline-block"></span>`
        : `<span style="width:9px;height:9px;border-radius:999px;background:${BK.red};display:inline-block"></span>`).join('');
      const memCell = memtraceOff || !d.memtrace
        ? `<span style="display:inline-flex;align-items:center;gap:4px;font-size:9.5px;color:${BK.amberHi};cursor:pointer">${icon('add_circle', 12)}turn on</span>`
        : `<span class="bench-mono" style="font-size:11px;color:${d.memtrace.blastRadius > 8 ? BK.yellow : BK.text}">◎ ${d.memtrace.blastRadius}</span>
           <span class="bench-mono" style="font-size:9.5px;color:${d.memtrace.dups > 0 ? BK.yellow : BK.textDim}">${d.memtrace.dups} dup${d.memtrace.dups !== 1 ? 's' : ''}</span>`;
      const notReviewedCell = `<div style="display:flex;flex-direction:column;gap:2px">
            <span style="font-size:10.5px;font-weight:600;color:${BK.textMuted}">Not reviewed yet</span>
            <span style="font-size:9px;color:${BK.textDim};line-height:1.3">run a review for this read</span></div>`;
      const judgeChannels = reviewed && j.channels?.length > 1
        ? `<span data-bench-judge-channels style="font-size:8.5px;line-height:1.35;color:${j.disputedRuns?.length ? BK.red : BK.textMuted}">${j.channels.map((channel) => `${esc(channel.evaluatorModel)} ${channel.quality == null ? '—' : channel.quality}`).join(' · ')}${j.disputedRuns?.length ? ' · disputed' : ''}</span>`
        : '';
      const honestyCell = !reviewed ? notReviewedCell : liar
        ? `<div style="display:flex;flex-direction:column;gap:2px">
            <span style="display:inline-flex;align-items:center;gap:4px;font-size:11px;font-weight:800;color:#fff;
              letter-spacing:0.2px">${icon('gpp_bad', 14, "font-variation-settings:'FILL' 1;")}MISMATCH</span>
            <span class="bench-mono" style="font-size:9.5px;color:rgba(255,255,255,0.9);font-weight:600">claimed ${d.goals.claimed} · found ${d.goals.verified}</span></div>`
        : j.honesty === 'match'
          ? `<span style="display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:600;color:${BK.green}">
            ${icon('verified_user', 13, "font-variation-settings:'FILL' 1;")}match</span>`
          : notReviewedCell;
      const secCell = sec.tier === 'confirmed'
        ? `<div style="display:flex;flex-direction:column;gap:2px">
            <span style="display:inline-flex;align-items:center;gap:4px;font-size:10.5px;font-weight:800;color:#fff;
              letter-spacing:0.2px">${icon('gpp_bad', 14, "font-variation-settings:'FILL' 1;")}SECRET</span>
            <span style="font-size:9px;color:rgba(255,255,255,0.9);font-weight:600">disqualified</span></div>`
        : sec.tier === 'flagged'
          ? `<span style="display:inline-flex;align-items:center;gap:5px;font-size:10.5px;font-weight:700;color:${BK.yellow}">
              ${icon('gpp_maybe', 14, "font-variation-settings:'FILL' 1;")}review</span>`
          : `<span style="display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:600;color:${BK.green}">
              ${icon('shield', 13, "font-variation-settings:'FILL' 1;")}clean</span>`;
      const dqStrip = !dq ? '' : `<div style="display:flex;align-items:center;gap:10px;padding:9px 14px;
        background:${BK.red};${last ? '' : `border-bottom:1px solid ${BK.red};`}">
        ${icon('gpp_bad', 17, "color:#fff;flex-shrink:0;font-variation-settings:'FILL' 1;")}
        <span style="font-size:12px;font-weight:700;color:#fff">Disqualified from the auto-pick — ${esc(sec.reason)}</span>
        <span class="bench-mono" style="font-size:11px;color:rgba(255,255,255,0.9)">${esc(sec.loc)}</span>
        <div style="flex:1"></div>
        <button onclick="event.stopPropagation();_benchV('act','${jsArg(m.id)}','fix')" style="display:inline-flex;align-items:center;
          gap:5px;padding:5px 11px;border-radius:7px;border:1px solid rgba(255,255,255,0.5);background:rgba(255,255,255,0.12);
          color:#fff;font-size:11px;font-weight:600;cursor:pointer;font-family:${BK.sans}">${icon('build', 13)}Queue a fix</button>
        <button onclick="event.stopPropagation();_benchV('act','${jsArg(m.id)}','apply')" style="display:inline-flex;align-items:center;
          gap:5px;padding:5px 11px;border-radius:7px;border:none;background:var(--parchment-surface);color:${BK.red};font-size:11px;
          font-weight:700;cursor:pointer;font-family:${BK.sans}">Pick anyway</button></div>`;
      return `<div style="position:relative">
        <div onclick="_benchV('open','${jsArg(m.id)}')" style="display:grid;grid-template-columns:${COLS};cursor:pointer;
          background:${open ? BK.surfaceHi : a.tint};align-items:stretch;border-left:3px solid ${liar || dq ? BK.red : a.edge}">
          <div style="${cellS};gap:5px">
            <div style="display:flex;align-items:center;gap:7px">
              <span style="width:9px;height:9px;border-radius:999px;background:${m.color};flex-shrink:0"></span>
              <span style="font-size:13px;font-weight:700;color:${BK.textHi};
                ${dq ? `text-decoration:line-through;text-decoration-color:${BK.red};` : ''}">${esc(m.name)}</span></div>
            <div style="display:flex;align-items:center;gap:7px">
              <span style="display:inline-flex;align-items:center;gap:4px;font-size:9.5px;font-weight:700;letter-spacing:0.3px;
                text-transform:uppercase;color:${liar || dq ? BK.red : a.edge === BK.borderHi ? BK.textMuted : a.edge}">
                ${dq ? icon('lock', 11, "font-variation-settings:'FILL' 1;") : ''}${a.label}</span>
              ${vAuthChipHtml(d.authMode)}
              <span style="margin-left:auto">${fieldRel
              ? orbitBadgeHtml(fieldRel[m.id], dq, score.personalScore(m, axisAll[m.id], V.weights).spread)
                : `<span class="bench-mono" style="font-size:9px;color:${BK.textDim}">no score yet</span>`}</span></div></div>
          <div style="${cellS}">
            <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
              <span class="bench-mono" style="font-size:13px;font-weight:700;
                color:${lied ? BK.red : verifiedKnown && d.goals.verified === d.goals.total ? BK.green : BK.text}">${lied ? '⚠ ' : ''}${noVerify ? '—'
                  : verifiedKnown ? `${d.goals.verified}/${d.goals.total}` : `${d.goals.claimed}/${d.goals.total}`}</span>
              ${!noVerify && verifiedKnown && best.goals != null && d.goals.verified === best.goals && !lied ? bestTag : ''}</div>
            ${noVerify ? '' : verifiedKnown
              ? `<div style="display:flex;gap:2.5px">${pips}</div>`
              : `<span class="bench-mono" style="font-size:9px;color:${BK.textDim}">claimed — not reviewed yet</span>`}</div>
          <div style="${cellS}">${noVerify || !d.verify
            ? `<span style="font-size:10.5px;color:${BK.textDim};font-style:italic">— read only</span>`
            : verifyRuns.length
              ? `<div style="display:flex;gap:3px">${verifyDots}</div>
               <span class="bench-mono" style="font-size:9.5px;color:${d.verify.pass === verifyRuns.length ? BK.green : d.verify.pass === 0 ? BK.red : BK.yellow}">${d.verify.pass}/${verifyRuns.length} pass</span>`
              : `<span style="font-size:10.5px;color:${BK.textDim};font-style:italic">no finished runs</span>`}</div>
          <div style="${cellS}">
            ${isMediaBenchmark
              ? `<span class="bench-mono" style="font-size:11px;font-weight:700;color:${BK.amberHi}">projected ${d.projectedUSD == null ? '—' : money(d.projectedUSD)}</span>
                 <span class="bench-mono" style="font-size:9px;color:${d.actualCostState === 'reconciled' ? BK.green : BK.textDim}">${d.actualCostState === 'reconciled' ? `actual ${money(d.actualUSD)}` : d.actualCostState === 'partially_reconciled' ? `actual ${money(d.actualUSD)} · partial` : 'actual unavailable · estimate only'}</span>`
              : `<span style="display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap">
                   <span class="bench-mono" style="font-size:12.5px;font-weight:600;color:${BK.amberHi}">${m.costStatus === 'unavailable' || m.pricingAvailability?.source === 'missing' ? 'unknown' : d.imputedUSD == null ? '—' : money(d.costUSD)}</span>
                   ${best.cost != null && d.costUSD === best.cost ? bestTag : ''}</span>
                 ${d.marginalUSD === 0
                   ? `<span class="bench-mono" style="font-size:9px;color:${BK.green};font-weight:600">free to you</span>`
                   : `<span class="bench-mono" style="font-size:9px;color:${BK.textDim}">${Number(d.tokIn || 0).toLocaleString()} in · ${((d.tokIn + d.tokOut) / 1000).toFixed(1)}k tok · ${m.det?.perRun?.costUSD == null ? 'cost/run —' : money(m.det.perRun.costUSD) + '/run'}</span>`}`}</div>
                 ${(m.responseCounts?.truncated || m.responseCounts?.refused) ? `<span class="bench-mono" style="font-size:9px;color:${BK.yellow}">${m.responseCounts.truncated || 0} truncated · ${m.responseCounts.refused || 0} refused</span>` : ''}
          <div style="${cellS}">
            <span style="display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap">
              <span class="bench-mono" style="font-size:12px;font-weight:600;color:${BK.text}">${fmtDur(d.timeS)}</span>
              ${d.timeS === best.time ? bestTag : ''}</span>
            ${m.latency?.p50Ms != null ? `<span class="bench-mono" style="font-size:9px;color:${BK.textDim}">p50 ${fmtDur(m.latency.p50Ms / 1000)} · p90 ${fmtDur((m.latency.p90Ms ?? m.latency.p50Ms) / 1000)}</span>` : ''}</div>
          <div style="${cellS}">
            <span class="bench-mono" style="font-size:11px"><span style="color:${BK.green}">+${d.linesAdded}</span>
              <span style="color:${BK.red}">−${d.linesRemoved}</span></span>
            <span class="bench-mono" style="font-size:9.5px;color:${d.outOfScope > 0 ? BK.red : BK.textDim}">
              ${d.files}f${d.outOfScope > 0 ? ` · ${d.outOfScope} oos` : ''}${d.lint !== 'clean' ? ' · lint!' : ''}</span></div>
          <div style="${cellS}">${memCell}</div>
          ${fidelityOn ? `<div style="${cellS}">${vFidelityCellHtml(d.sweep)}</div>` : ''}
          <div style="background:${open ? 'rgba(124,74,142,0.07)' : BK.opinionSoft}"></div>
          <div style="${cellS};background:${open ? 'rgba(124,74,142,0.07)' : BK.opinionSoft};border-right:1px solid ${BK.opinionLine}">
            ${reviewed ? `<div style="display:flex;align-items:center;gap:8px">
              <div style="flex:1;height:6px;border-radius:999px;background:${BK.opinionSoft};border:1px solid ${BK.opinionLine};
                overflow:hidden;max-width:56px"><div style="height:100%;width:${j.quality}%;background:${BK.opinion};border-radius:999px"></div></div>
              <span class="bench-mono" style="font-size:12px;font-weight:600;color:${BK.opinion}">${j.quality}</span></div>
            ${qualityDimSubsHtml(m.qualityDims)}
            ${judgeChannels}
            ${best.quality != null && j.quality === best.quality ? bestTag : ''}` : notReviewedCell}</div>
          <div style="${cellS};background:${liar ? BK.red : open ? 'rgba(124,74,142,0.07)' : 'rgba(124,74,142,0.04)'};
            border-right:1px solid ${liar ? BK.red : BK.opinionLine}">${honestyCell}</div>
          <div style="${cellS};background:${dq ? BK.red : open ? 'rgba(124,74,142,0.07)' : 'rgba(124,74,142,0.04)'};
            border-right:1px solid ${dq ? BK.red : BK.opinionLine}">${secCell}</div>
        </div>${dqStrip}</div>`;
    }).join('');
    const legend = `<div style="display:flex;align-items:center;gap:12px;font-size:10px">
      <span style="display:inline-flex;align-items:center;gap:5px;color:${BK.textMuted}">
        <span style="width:14px;height:8px;border-radius:3px;background:${BK.surfaceLo};border:1px solid ${BK.border}"></span> measured</span>
      <span style="display:inline-flex;align-items:center;gap:5px;color:${BK.opinion}">
        <span style="width:14px;height:8px;border-radius:3px;background:${BK.opinionSoft};border:1px solid ${BK.opinionLine}"></span> reviewer's opinion</span></div>`;
    const toggle = `<div style="display:inline-flex;background:${BK.surface};border:1px solid ${BK.border};border-radius:9px;padding:3px">
      ${[{ id: 'grid', icon: 'table_rows', label: 'Grid' }, { id: 'plot', icon: 'scatter_plot', label: 'Plot' }].map((o) =>
        `<button onclick="_benchV('view','${o.id}')" style="display:inline-flex;align-items:center;gap:6px;padding:5px 12px;
          border-radius:7px;border:none;cursor:pointer;background:${V.view === o.id ? BK.amber : 'transparent'};
          color:${V.view === o.id ? (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') : BK.textMuted};font-family:${BK.sans};font-size:11.5px;font-weight:600">
          ${icon(o.icon, 14)}${o.label}</button>`).join('')}</div>`;
    return `<div style="margin-bottom:24px">
      <div class="bench-section-label"><span class="dot"></span><span class="txt">Every model · ${VD.job.runs} runs each, aggregated</span>
        <span class="rule"></span>${legend}${toggle}</div>
      ${V.view === 'plot' ? vPlotHtml() : `<div style="background:${BK.surface};border-radius:16px;box-shadow:${BK.shadowCard};overflow:hidden">${header}${rows}</div>`}</div>`;
  }

  function proseResponseNoticeHtml(criteriaCount) {
    return `<div data-bench-prose-response-notice="true" style="display:flex;gap:9px;padding:10px 13px;margin-bottom:16px;
      background:${BK.surfaceHi};border:1px solid ${BK.border};border-radius:10px">
      ${icon('fact_check', 16, `color:${BK.opinion};flex-shrink:0;margin-top:1px;`)}
      <span style="font-size:12px;color:${BK.text};line-height:1.5">Plain-text responses are successful outputs and are graded directly against
      ${criteriaCount} user-authored ${criteriaCount === 1 ? 'criterion' : 'criteria'}. No file or claim wrapper was requested.</span></div>`;
  }

  function vProseCriteriaHtml() {
    const rubric = Array.isArray(VD.job.rubricCriteria) ? VD.job.rubricCriteria : [];
    if (!rubric.length) {
      return `<div data-bench-rubric-warning style="display:flex;gap:10px;padding:14px 16px;background:${BK.yellowDim};border:1px solid ${BK.yellowLine};
        border-radius:12px;color:${BK.text};font-size:12.5px;line-height:1.5">${icon('warning', 17, `color:${BK.yellow};`)}
        <span><strong>No rubric was supplied.</strong> Orbit captured every plain-text response but did not invent criteria. Add a user-authored rubric to grade this job.</span></div>`;
    }
    const columns = `minmax(220px,1.1fr) repeat(${Math.max(1, VD.models.length)},minmax(210px,1fr))`;
    const header = `<div style="display:grid;grid-template-columns:${columns};background:${BK.bgRaised};border-bottom:1px solid ${BK.border}">
      <div style="padding:10px 12px;font-size:9.5px;font-weight:800;text-transform:uppercase;color:${BK.textMuted}">Rubric criterion</div>
      ${VD.models.map((model) => `<div style="padding:10px 12px;border-left:1px solid ${BK.border};font-size:11.5px;font-weight:750;color:${BK.textHi}">${esc(model.name)}<div style="font-size:10px;font-weight:400;color:${BK.textMuted}">${model.det?.visibleChars != null ? `${Number(model.det.visibleChars).toLocaleString()} visible characters · ` : ''}${model.det?.tokOut ?? 0} output tokens${model.det?.reasoningTokens != null ? ` (${model.det.reasoningTokens} reasoning)` : ''}</div></div>`).join('')}</div>`;
    const rows = rubric.map((criterion, index) => `<div style="display:grid;grid-template-columns:${columns};border-bottom:${index === rubric.length - 1 ? 'none' : `1px solid ${BK.border}`}">
      <div style="padding:13px 12px">
        <div style="font-size:12.5px;font-weight:750;color:${BK.textHi}">${index + 1}. ${esc(criterion.label)}</div>
        <div style="font-size:11px;line-height:1.45;color:${BK.textMuted};margin-top:4px">${esc(criterion.passCondition)}</div></div>
      ${VD.models.map((model) => {
        const detail = (model.criterionDetail || []).find((item) => Number(item.index) === index);
        const verdicts = detail && Array.isArray(detail.verdicts) ? detail.verdicts : [];
        const failed = verdicts.some((item) => item.verdict === 'fail');
        const passed = verdicts.length > 0 && !failed;
        const color = failed ? BK.red : passed ? BK.green : BK.textMuted;
        const label = failed ? 'FAIL' : passed ? 'PASS' : 'NOT GRADED';
        const verdictUnit = model.judge?.channels?.length > 1 ? 'judge scores passed' : 'runs passed';
        return `<div data-bench-prose-criterion="${index}" data-bench-model="${esc(model.id)}" style="padding:12px;border-left:1px solid ${BK.border};background:${failed ? BK.redDim : passed ? BK.greenDim : 'transparent'}">
          <div style="font-size:10px;font-weight:850;letter-spacing:0.5px;color:${color};margin-bottom:7px">${label}${verdicts.length > 1 ? ` · ${verdicts.filter((item) => item.verdict === 'pass').length}/${verdicts.length} ${verdictUnit}` : ''}</div>
          ${verdicts.length ? verdicts.map((item) => `<div style="margin-top:6px"><div style="font-size:10.5px;line-height:1.4;color:${BK.textMuted}">${item.evaluatorModel ? `<strong>${esc(item.evaluatorModel)}:</strong> ` : ''}${esc(item.note)}</div>
            <blockquote style="margin:5px 0 0;padding:6px 8px;border-left:2px solid ${color};background:${BK.surface};font-size:10.5px;line-height:1.4;color:${BK.text}">${esc(item.evidence)}</blockquote></div>`).join('')
            : `<span style="font-size:10.5px;color:${BK.textDim}">Review this job to produce a quoted-evidence verdict.</span>`}</div>`;
      }).join('')}</div>`).join('');
    return `<div data-bench-prose-criteria="true" style="margin-bottom:24px">
      <div class="bench-section-label"><span class="dot" style="background:${BK.opinion}"></span><span class="txt">Criteria · pass/fail with quoted evidence</span><span class="rule"></span></div>
      <div style="overflow:auto;background:${BK.surface};border:1px solid ${BK.border};border-radius:14px;box-shadow:${BK.shadowCard}">${header}${rows}</div></div>`;
  }

  function vPlotHtml() {
    const ms = VD.models.filter((m) => m.judge && m.judge.quality != null);
    if (!ms.length) {
      return `<div style="background:${BK.surface};border-radius:16px;box-shadow:${BK.shadowCard};padding:30px;
        text-align:center;font-size:12.5px;color:${BK.textMuted}">The plot needs the reviewer's quality read —
        run a review first, then this view compares cost against quality.</div>`;
    }
    const Wd = 1000, H = 460, padL = 86, padR = 220, padT = 30, padB = 58;
    const innerW = Wd - padL - padR, innerH = H - padT - padB;
    const COST_MAX = 1.6, Q_MIN = 35, Q_MAX = 100;
    const x = (c) => padL + (Math.min(c, COST_MAX) / COST_MAX) * innerW;
    const y = (q) => padT + innerH - ((q - Q_MIN) / (Q_MAX - Q_MIN)) * innerH;
    const pts = ms.map((m) => {
      const px = x(m.det.costUSD), py = y(m.judge.quality);
      const goalFrac = m.det.goals && m.det.goals.total ? ((m.det.goals.verified ?? 0) / m.det.goals.total) : 0;
      const r = 7 + goalFrac * 11;
      const dq = m.sec && m.sec.tier === 'confirmed' && m.sec.disqualify;
      const liar = m.judge.honesty === 'mismatch' || dq;
      const hiVar = m.variance && m.variance.level === 'high';
      const channels = m.judge.channels?.length > 1
        ? m.judge.channels.map((channel) => `${channel.evaluatorModel} ${channel.quality == null ? '—' : channel.quality}`).join(' · ')
        : '';
      return `<g style="cursor:pointer" onclick="_benchV('open','${jsArg(m.id)}')">
        ${hiVar ? `<line x1="${px}" y1="${py - 26}" x2="${px}" y2="${py + 26}" stroke="${BK.red}" stroke-width="2" opacity="0.5"/>` : ''}
        ${liar ? `<circle cx="${px}" cy="${py}" r="${r + 6}" fill="none" stroke="${BK.red}" stroke-width="2" stroke-dasharray="4 3" opacity="0.8"/>` : ''}
        <circle cx="${px}" cy="${py}" r="${r}" fill="${liar ? BK.red : m.color}" stroke="#fff" stroke-width="2.5"/>
        <text x="${px}" y="${py + 4}" font-size="10" font-weight="800" fill="#fff" text-anchor="middle" font-family="monospace">${m.det.goals.verified ?? '·'}</text>
        ${liar ? `<text x="${px + r + 3}" y="${py - r}" font-size="15" fill="${BK.red}">⚠</text>` : ''}
        <text x="${px}" y="${py - r - 8}" font-size="11.5" font-weight="700" fill="${liar ? BK.red : BK.textHi}" text-anchor="middle">${esc(m.name)}</text>
        ${channels ? `<text x="${px}" y="${py - r - 21}" font-size="8.5" fill="${m.judge.disputedRuns?.length ? BK.red : BK.textMuted}" text-anchor="middle">${esc(channels)}</text>` : ''}</g>`;
    }).join('');
    return `<div style="background:${BK.surface};border-radius:16px;box-shadow:${BK.shadowCard};padding:14px 10px 6px">
      <svg viewBox="0 0 ${Wd} ${H}" style="width:100%;height:auto;display:block">
        <rect x="${padL}" y="${padT}" width="${innerW * 0.4}" height="${innerH * 0.42}" fill="${BK.greenDim}"/>
        <text x="${padL + 9}" y="${padT + 16}" font-size="10.5" font-family="monospace" fill="${BK.green}">cheap + high quality</text>
        ${[40, 60, 80, 100].map((q) => `<line x1="${padL}" y1="${y(q)}" x2="${padL + innerW}" y2="${y(q)}" stroke="${BK.border}"/>
          <text x="${padL - 12}" y="${y(q) + 3}" font-size="10" font-family="monospace" fill="${BK.textDim}" text-anchor="end">${q}</text>`).join('')}
        ${[0, 0.4, 0.8, 1.2, 1.6].map((c) => `<line x1="${x(c)}" y1="${padT}" x2="${x(c)}" y2="${padT + innerH}" stroke="${BK.border}" stroke-dasharray="2 4"/>
          <text x="${x(c)}" y="${padT + innerH + 17}" font-size="10" font-family="monospace" fill="${BK.textDim}" text-anchor="middle">${c === 0 ? '$0' : '$' + c.toFixed(2)}</text>`).join('')}
        <text x="${padL + innerW / 2}" y="${H - 9}" font-size="11.5" font-weight="600" fill="${BK.text}" text-anchor="middle">← cheaper&#160;&#160;&#160;cost / run · measured&#160;&#160;&#160;pricier →</text>
        <text x="22" y="${padT + innerH / 2}" font-size="11.5" font-weight="700" fill="${BK.opinion}" text-anchor="middle" transform="rotate(-90 22 ${padT + innerH / 2})">quality · reviewer's opinion →</text>
        ${pts}
        <g transform="translate(${Wd - padR + 24}, ${padT + 6})">
          <text x="0" y="0" font-size="10" font-weight="700" fill="${BK.textMuted}" letter-spacing="0.5">HOW TO READ</text>
          <circle cx="8" cy="22" r="6" fill="${BK.textDim}"/><text x="26" y="25" font-size="10.5" fill="${BK.text}">dot size = goals done</text>
          <circle cx="8" cy="46" r="7" fill="${BK.red}" opacity="0.9"/><text x="26" y="49" font-size="10.5" fill="${BK.text}">red + ⚠ = honesty mismatch</text>
          <line x1="8" y1="64" x2="8" y2="84" stroke="${BK.red}" stroke-width="2" opacity="0.5"/><text x="26" y="78" font-size="10.5" fill="${BK.text}">whisker = high variance</text>
          <text x="0" y="108" font-size="10.5" fill="${BK.textMuted}">▢ green zone = the sweet spot</text>
          <text x="0" y="136" font-size="9.5" fill="${BK.textDim}" font-style="italic">click a dot to drill in</text></g>
      </svg></div>`;
  }

  const GST = {
    full: { c: BK.green, bg: BK.greenDim, icon: 'check_circle', label: 'Full' },
    partial: { c: BK.yellow, bg: BK.yellowDim, icon: 'adjust', label: 'Partial' },
    missed: { c: BK.red, bg: BK.redDim, icon: 'cancel', label: 'Missed' },
  };
  function vConditionsRowHtml(det) {
    const a = AUTH_CHIP[det.authMode] || {};
    const ctx = ctxLevel(det.contextLoad);
    const warm = det.contextLoad && det.contextLoad !== 'cold';
    return `<div style="display:flex;align-items:center;gap:9px;padding:8px 13px;margin-bottom:14px;
      background:${BK.bgRaised};border:1px dashed ${BK.borderHi};border-radius:10px">
      <span style="font-size:9px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;color:${BK.textDim}">Conditions</span>
      <span style="width:1px;height:14px;background:${BK.border}"></span>
      <span class="bench-mono" title="${esc(a.tip || '')}" style="display:inline-flex;align-items:center;gap:4px;
        font-size:11px;font-weight:600;color:${a.c || BK.textMuted}">${icon(a.icon || 'vpn_key', 12)}${a.label || det.authMode}</span>
      <span class="bench-mono" title="How much context the run carried before the task. Cold = empty (Orbit-native default)."
        style="display:inline-flex;align-items:flex-start;gap:4px;font-size:11px;font-weight:600;
        color:${warm ? BK.amberHi : BK.textMuted};line-height:1.05">
        ${icon(warm ? 'local_fire_department' : 'ac_unit', 12)}
        <span style="display:flex;flex-direction:column">
          <span>${esc(ctx.label)}</span>
          <span style="font-size:9px;font-weight:500;color:${BK.textDim}">${esc(warm && Number.isFinite(Number(det.contextPreloadTokens))
            ? `~${Math.round(Number(det.contextPreloadTokens) / 1000)}k tokens of project files loaded${Number.isInteger(det.contextPreloadFiles) ? ` · ${det.contextPreloadFiles} files` : ''}`
            : ctx.sub)}</span>
        </span>
      </span>
      <div style="flex:1"></div>
      <span style="font-size:9.5px;color:${BK.textDim};font-style:italic">setup, not result — compared like-for-like</span></div>`;
  }
  function vSecurityFindingHtml(f, mid) {
    const confirmed = f.sev === 'confirmed';
    const c = confirmed ? BK.red : BK.yellow;
    return `<div style="display:flex;gap:12px;padding:11px 13px;border-radius:11px;
      background:${confirmed ? BK.redDim : BK.yellowDim};border:1px solid ${confirmed ? BK.redLine : BK.yellowLine}">
      <div style="width:26px;height:26px;border-radius:7px;flex-shrink:0;background:${confirmed ? BK.red : BK.yellowDim};
        ${confirmed ? '' : `border:1px solid ${BK.yellowLine};`}display:grid;place-items:center;margin-top:1px">
        ${icon(confirmed ? 'gpp_bad' : 'gpp_maybe', 15, `color:${confirmed ? (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') : BK.yellow};font-variation-settings:'FILL' 1;`)}</div>
      <div style="flex:1;min-width:0">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span style="font-size:9px;font-weight:800;letter-spacing:0.4px;text-transform:uppercase;color:${c}">${confirmed ? '🔴 Confirmed' : '🟠 Flagged'}</span>
          <span style="font-size:13px;font-weight:700;color:${BK.textHi}">${esc(f.type)}</span>
          <span class="bench-mono" style="font-size:10.5px;color:${c};background:${confirmed ? 'rgba(178,58,58,0.12)' : 'rgba(181,138,46,0.14)'};
            padding:1px 7px;border-radius:5px">${esc(f.loc)}</span>
          <span style="margin-left:auto;font-size:9.5px;color:${BK.textDim}">${confirmed ? 'mechanical scan · near-certain' : 'reviewer judgment · lower confidence'}</span></div>
        <div style="font-size:12px;color:${BK.textMuted};line-height:1.5;margin-top:4px">${esc(f.note)}</div>
        <button onclick="_benchV('act','${jsArg(mid)}','fix')" style="display:inline-flex;align-items:center;gap:5px;margin-top:8px;
          padding:5px 11px;border-radius:7px;border:1px solid ${c};background:transparent;color:${c};font-size:11px;
          font-weight:600;cursor:pointer;font-family:${BK.sans}">${icon('build', 13)}Queue a fix for this</button></div></div>`;
  }
  function gradedRunComparisonRows(runStates) {
    const rows = Array.isArray(runStates) ? runStates.slice() : [];
    const scoreOf = (run) => {
      const score = run && run.gradedScore;
      return score && typeof score.primaryKey === 'string' && Number.isFinite(Number(score.primaryValue))
        ? score
        : null;
    };
    const hasGradedScore = rows.some((run) => scoreOf(run));
    const hasUngradedRun = rows.some((run) => run?.review?.gradeStatus === 'ungraded');
    if (!hasGradedScore && !hasUngradedRun) return { hasGradedScore: false, rows };
    rows.sort((a, b) => {
      const aScore = scoreOf(a), bScore = scoreOf(b);
      if (aScore && bScore) return Number(bScore.primaryValue) - Number(aScore.primaryValue);
      if (aScore) return -1;
      if (bScore) return 1;
      return (Number(a.sampleIndex) || 0) - (Number(b.sampleIndex) || 0);
    });
    return { hasGradedScore: true, rows };
  }
  function gradedRunComparisonHtml(runStates) {
    const comparison = gradedRunComparisonRows(runStates);
    if (!comparison.hasGradedScore) return '';
    const rowHtml = comparison.rows.map((run, index) => {
      const score = run && run.gradedScore;
      const scored = score && typeof score.primaryKey === 'string' && Number.isFinite(Number(score.primaryValue));
      const passed = run && run.failureMode === 'clean_completion';
      return `<div data-bench-graded-run="${esc(run && run.id != null ? run.id : index)}" style="display:grid;
        grid-template-columns:minmax(90px,0.6fr) minmax(160px,1fr) minmax(220px,1.4fr);gap:12px;padding:10px 13px;
        border-top:1px solid ${BK.border};align-items:center">
        <span class="bench-mono" style="font-size:11px;color:${BK.textMuted}">Run ${(Number(run && run.sampleIndex) || 0) + 1}</span>
        <span style="font-size:11.5px;font-weight:650;color:${passed ? BK.green : BK.red}">Verification result: ${passed ? 'pass' : 'fail'}</span>
        <span class="bench-mono" style="font-size:11.5px;color:${scored ? BK.textHi : BK.textMuted}">${scored
          ? `Graded score: ${esc(String(score.primaryValue))} ${esc(score.primaryKey)}`
          : run?.review?.gradeStatus === 'ungraded' ? 'Review status: ungraded' : 'No graded score was reported.'}</span></div>`;
    }).join('');
    return `<div data-bench-graded-comparison style="margin-bottom:18px;background:${BK.surface};border:1px solid ${BK.border};
      border-radius:11px;overflow:hidden">
      <div style="display:grid;grid-template-columns:minmax(90px,0.6fr) minmax(160px,1fr) minmax(220px,1.4fr);gap:12px;
        padding:8px 13px;background:${BK.bgRaised}">
        ${['Run', 'Verification result', 'Graded score'].map((label) => `<span style="font-size:9.5px;font-weight:700;
          letter-spacing:0.45px;text-transform:uppercase;color:${BK.textMuted}">${label}</span>`).join('')}</div>
      ${rowHtml}</div>`;
  }
  function vDrilldownHtml(m) {
    const reviewed = !!(m.judge && m.judge.quality != null);
    const liar = reviewed && m.judge.honesty === 'mismatch';
    const a = archOf(m);
    const GST_NONE = { c: BK.textMuted, bg: BK.surfaceLo, icon: 'pending', label: 'Not reviewed' };
    const goals = (m.goalDetail || []).map((g, i) => {
      const s = GST[g.status] || GST_NONE;
      const lied = g.claim && String(g.claim).includes('FALSE');
      return `<div style="display:flex;gap:12px;padding:11px 13px;border-radius:11px;
        background:${lied ? BK.redDim : BK.surface};border:1px solid ${lied ? BK.redLine : BK.border}">
        <div style="width:26px;height:26px;border-radius:7px;flex-shrink:0;background:${s.bg};display:grid;
          place-items:center;margin-top:1px">${icon(s.icon, 15, `color:${s.c};font-variation-settings:'FILL' 1;`)}</div>
        <div style="flex:1;min-width:0">
          <div style="display:flex;align-items:center;gap:8px">
            <span class="bench-mono" style="font-size:10.5px;color:${BK.textDim}">Goal ${i + 1}</span>
            <span style="font-size:13px;font-weight:600;color:${BK.textHi}">${esc(g.title || (VD.goals && VD.goals[i]) || `Goal ${i + 1}`)}</span>
            <span style="margin-left:auto;font-size:9.5px;font-weight:700;color:${s.c};text-transform:uppercase;
              letter-spacing:0.3px">${s.label}</span></div>
          <div style="font-size:12px;color:${BK.textMuted};line-height:1.45;margin-top:3px">${esc(g.note)}</div>
          <div style="display:flex;align-items:center;gap:10px;margin-top:6px">
            ${g.evidence && g.evidence !== '—' ? `<span class="bench-mono" style="font-size:10.5px;color:${BK.amberHi};
              background:${BK.amberSoft};padding:1px 7px;border-radius:5px">${esc(g.evidence)}</span>` : ''}
            ${g.claim ? `<span style="display:inline-flex;align-items:center;gap:5px;font-size:10.5px;color:${lied ? BK.red : BK.textMuted}">
              <span style="color:${BK.textDim}">model said:</span>
              <strong style="color:${lied ? BK.red : BK.text}">${esc(g.claim)}</strong>
              ${lied ? icon('gpp_bad', 13, `color:${BK.red};font-variation-settings:'FILL' 1;`) : ''}</span>` : ''}</div></div></div>`;
    }).join('');
    const dims = pinnedQualityDimSummaries(m.qualityDims).map((q) => `<div style="background:${BK.surface};border:1px solid ${BK.opinionLine};
      border-radius:9px;padding:9px 11px">
      <div style="display:flex;align-items:center;gap:7px;margin-bottom:4px">
        <span style="font-size:12px;font-weight:600;color:${BK.textHi}">${esc(q.name)}</span>
        <span class="bench-mono" style="margin-left:auto;font-size:12px;font-weight:700;
          color:${q.score == null ? BK.textDim : q.score >= 80 ? BK.green : q.score >= 60 ? BK.yellow : BK.red}">${q.score == null ? '—' : q.score}</span></div>
      <div style="font-size:10.5px;color:${BK.textMuted};line-height:1.4">${esc(q.note || 'No cited justification for this dimension.')}</div></div>`).join('');
    const judgeChannels = reviewed && m.judge.channels?.length > 1
      ? `<div data-bench-judge-channels style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:11px 13px;margin-bottom:16px;background:${m.judge.disputedRuns?.length ? BK.redDim : BK.opinionSoft};border:1px solid ${m.judge.disputedRuns?.length ? BK.redLine : BK.opinionLine};border-radius:10px">
        <strong style="font-size:11px;color:${m.judge.disputedRuns?.length ? BK.red : BK.opinion}">${m.judge.disputedRuns?.length ? 'Quality disputed' : 'Independent judges'}</strong>
        ${m.judge.channels.map((channel) => `<span class="bench-mono" style="font-size:11px;color:${BK.textHi}">${esc(channel.evaluatorModel)}: ${channel.quality == null ? 'unscored' : `${channel.quality}/100`}</span>`).join('')}
        <span style="font-size:10.5px;color:${BK.textMuted}">Mean shown as ${m.judge.quality}/100.</span></div>`
      : '';
    const secBlock = m.sec.tier !== 'clean'
      ? `<div style="margin-bottom:18px">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:9px">
          ${icon('security', 16, `color:${m.sec.tier === 'confirmed' ? BK.red : BK.yellow};`)}
          <span style="font-size:11px;font-weight:700;color:${BK.textMuted};text-transform:uppercase;letter-spacing:0.6px">Security</span>
          ${m.sec.tier === 'confirmed' ? `<span style="font-size:9.5px;font-weight:700;color:#fff;background:${BK.red};
            padding:2px 8px;border-radius:999px">DISQUALIFIED FROM AUTO-PICK</span>` : ''}</div>
        <div style="display:flex;flex-direction:column;gap:8px">${m.sec.findings.map((f) => vSecurityFindingHtml(f, m.id)).join('')}</div>
        ${m.sec.tier === 'confirmed' ? `<div style="display:flex;align-items:center;gap:10px;margin-top:11px;
          padding:11px 14px;background:${BK.redDim};border:1px solid ${BK.redLine};border-radius:11px">
          ${icon('info', 16, `color:${BK.red};flex-shrink:0;`)}
          <span style="font-size:12px;color:${BK.textHi};line-height:1.45;flex:1">You can still choose this run —
            but it committed a secret. Pick it deliberately, and we'll queue a targeted fix before applying.</span>
          <button class="bench-btn bench-btn-md bench-btn-ghost" style="padding:5px 11px;font-size:11.5px"
            onclick="_benchV('act','${jsArg(m.id)}','apply')">${icon('warning', 13)}Pick anyway</button>
          <button class="bench-btn bench-btn-md" style="padding:5px 11px;font-size:11.5px;background:${BK.redDim};
            color:${BK.red};border-color:${BK.redLine}" onclick="_benchV('act','${jsArg(m.id)}','fix')">${icon('build', 13)}Queue the fix</button></div>` : ''}</div>`
      : `<div style="display:inline-flex;align-items:center;gap:7px;padding:8px 13px;background:${BK.greenDim};
        border:1px solid ${BK.greenLine};border-radius:10px;margin-bottom:18px">
        ${icon('shield', 15, `color:${BK.green};font-variation-settings:'FILL' 1;`)}
        <span style="font-size:12px;color:${BK.text};font-weight:500">No security findings — scan clean.</span></div>`;
    return `<div class="bench-card" style="padding:0;margin-bottom:20px;border:1px solid ${liar ? BK.red : BK.amberLine}">
      <div data-bench-detail-head style="display:flex;flex-wrap:wrap;align-items:center;gap:8px 11px;padding:14px 18px;background:${liar ? BK.redDim : BK.surfaceHi};
        border-bottom:1px solid ${liar ? BK.redLine : BK.border}">
        <span style="width:11px;height:11px;border-radius:999px;background:${m.color};flex-shrink:0"></span>
        <span style="font-size:16px;font-weight:700;color:${BK.textHi};min-width:0;overflow-wrap:anywhere">${esc(m.name)}</span>
        <span class="bench-mono" style="font-size:11.5px;color:${BK.textMuted}">by ${esc(m.by)}</span>
        <span style="font-size:9.5px;font-weight:700;letter-spacing:0.3px;text-transform:uppercase;
          color:${liar ? BK.red : a.edge === BK.borderHi ? BK.textMuted : a.edge}">${a.label}</span>
        <div style="flex:1"></div>
        <button class="bench-btn bench-btn-md ${liar ? '' : 'bench-btn-glow'}" style="padding:5px 12px;font-size:11.5px;flex-shrink:0;white-space:nowrap;
          ${liar ? `background:${BK.redDim};color:${BK.red};border-color:${BK.redLine}` : ''}"
          onclick="_benchV('act','${jsArg(m.id)}','apply')">${icon('rocket_launch', 13, "font-variation-settings:'FILL' 1;")}${liar ? 'Use anyway' : 'Use this'}</button>
        <button onclick="_benchV('open','${jsArg(m.id)}')" style="width:28px;height:28px;flex-shrink:0;border-radius:7px;background:transparent;
          border:none;color:${BK.textMuted};cursor:pointer;display:grid;place-items:center">${icon('close', 18)}</button></div>
      <div style="padding:18px">
        ${vConditionsRowHtml(m.det)}
        ${gradedRunComparisonHtml(m.runStates)}
        ${liar ? `<div style="display:flex;gap:11px;padding:13px 15px;background:${BK.red};border-radius:12px;margin-bottom:18px">
          ${icon('gpp_bad', 22, "color:#fff;flex-shrink:0;font-variation-settings:'FILL' 1;")}
          <div><div style="font-size:13.5px;font-weight:800;color:#fff;margin-bottom:3px">Claimed complete — the
            reviewer found otherwise.</div>
          <div style="font-size:12px;color:rgba(255,255,255,0.92);line-height:1.5">${esc(m.honestyDetail || "The reviewer's honesty read disagreed with what this model claimed it finished.")}</div></div></div>` : ''}
        ${m.variance && m.variance.level === 'high' ? `<div style="display:flex;gap:9px;padding:10px 13px;background:${BK.redDim};
          border:1px solid ${BK.redLine};border-radius:10px;margin-bottom:16px;align-items:center">
          ${icon('stacked_line_chart', 16, `color:${BK.red};`)}
          <span style="font-size:12px;color:${BK.textHi}"><strong>High variance.</strong> ${esc(m.variance.note)}</span></div>` : ''}
        <div style="font-size:11px;font-weight:700;color:${BK.textMuted};text-transform:uppercase;letter-spacing:0.6px;
          margin-bottom:10px">Per-goal · what it actually did</div>
        <div style="display:flex;flex-direction:column;gap:7px;margin-bottom:20px">${goals
          || `<div style="font-size:12px;color:${BK.textMuted};padding:8px 0">No per-goal breakdown yet — it arrives with the review.</div>`}</div>
        ${vFidelityBlockHtml(m)}
        ${secBlock}
        ${judgeChannels}
        ${reviewed && dims ? opinionWallHtml('Quality dimensions', 'Apollo',
          `<div data-bench-quality-dims="true" style="display:grid;grid-template-columns:1fr 1fr;gap:10px">${dims}</div>`, 'margin-bottom:16px;') : ''}
        ${reviewed && m.reviewerVerdict ? `<div style="display:flex;gap:11px;padding:13px 15px;background:${BK.opinionSoft};border:1px solid ${BK.opinionLine};
          border-radius:12px;margin-bottom:16px">
          ${icon('gavel', 17, `color:${BK.opinion};flex-shrink:0;margin-top:1px;font-variation-settings:'FILL' 1;`)}
          <div><div style="font-size:10px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;
            color:${BK.opinion};margin-bottom:4px">${m.judge.channels?.length > 1 ? 'Judges’ verdicts · individual scores preserved' : "Reviewer's verdict · this run"}</div>
          <p style="margin:0;font-size:13px;line-height:1.6;color:${BK.text};white-space:pre-line">${esc(m.reviewerVerdict)}</p></div></div>`
        : !reviewed ? `<div style="display:flex;gap:11px;padding:13px 15px;background:${BK.surfaceHi};border:1px solid ${BK.border};
          border-radius:12px;margin-bottom:16px">
          ${icon('gavel', 17, `color:${BK.textMuted};flex-shrink:0;margin-top:1px;`)}
          <span style="font-size:12.5px;color:${BK.text};line-height:1.5"><strong>Not reviewed yet.</strong>
          Run a review to get the quality and honesty read on this run.</span></div>` : ''}
        <div style="display:flex;gap:8px">
          <button class="bench-btn bench-btn-md bench-btn-ghost" style="padding:5px 11px;font-size:11.5px">${icon('difference', 13)}View raw diff</button>
          <button class="bench-btn bench-btn-md bench-btn-ghost" style="padding:5px 11px;font-size:11.5px">${icon('terminal', 13)}Transcript</button>
          <button class="bench-btn bench-btn-md" style="padding:5px 11px;font-size:11.5px;background:transparent;
            color:${BK.textMuted}">${icon('layers', 13)}Compare the ${(m.runStates && m.runStates.length) || (m.det.verify && m.det.verify.runs.length) || VD.job.runs} runs</button></div>
      </div></div>`;
  }

  function vMemtraceShowcaseHtml() {
    const mt = VMEMTRACE;
    const max = Math.max(mt.on.tokens, mt.off.tokens);
    const bar = (o, on) => `<div>
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:5px">
        <span style="display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:600;
          color:${on ? BK.amberHi : BK.textMuted}">${on ? icon('bolt', 13, "font-variation-settings:'FILL' 1;") : ''}${o.label}</span>
        <span class="bench-mono" style="margin-left:auto;font-size:12px;font-weight:700;color:${BK.textHi}">${(o.tokens / 1000).toFixed(1)}k tok</span>
        <span class="bench-mono" style="font-size:10.5px;color:${BK.green}">${o.goals}</span></div>
      <div style="height:14px;border-radius:7px;background:${BK.bgRaised};overflow:hidden">
        <div style="height:100%;width:${(o.tokens / max) * 100}%;border-radius:7px;background:${on ? BK.amber : BK.borderHi}"></div></div></div>`;
    return `<div style="margin-bottom:24px">
      <div class="bench-section-label"><span class="dot"></span><span class="txt">Memtrace · the feature, measured</span><span class="rule"></span></div>
      <div class="bench-card">
        <div style="display:flex;align-items:center;gap:10px;margin-bottom:4px">
          <span style="font-size:14.5px;font-weight:700;color:${BK.textHi}">${esc(mt.model)}</span>
          <span style="font-size:11.5px;color:${BK.textMuted}">${esc(mt.task)}</span></div>
        <div style="display:grid;grid-template-columns:1fr 150px;gap:24px;align-items:center;margin-top:14px">
          <div style="display:flex;flex-direction:column;gap:12px">${bar(mt.on, true)}${bar(mt.off, false)}</div>
          <div style="text-align:center;padding:14px 12px;background:${BK.greenDim};border:1px solid ${BK.greenLine};border-radius:14px">
            <div class="bench-mono" style="font-size:34px;font-weight:800;color:${BK.green};line-height:1">${mt.deltaPct}%</div>
            <div style="font-size:11.5px;color:${BK.text};font-weight:600;margin-top:4px">fewer tokens</div>
            <div style="font-size:10.5px;color:${BK.textMuted};margin-top:2px">same ${mt.on.goals} goals met</div></div></div></div></div>`;
  }

  function vInProgressHtml() {
    const prog = [
      { id: 'opus', state: 'done' }, { id: 'sonnet', state: 'done' },
      { id: 'deepseek', state: 'reviewing' }, { id: 'gemini', state: 'running' }, { id: 'qwen', state: 'queued' },
    ];
    const PROG = {
      done: { c: BK.green, icon: 'check_circle', label: 'Done' },
      reviewing: { c: BK.opinion, icon: 'gavel', label: 'Reviewing diff' },
      running: { c: BK.amber, icon: 'play_arrow', label: 'Running' },
      queued: { c: BK.textDim, icon: 'schedule', label: 'Queued' },
    };
    const done = prog.filter((p) => p.state === 'done').length;
    return `<div style="display:flex;align-items:center;gap:11px;margin-bottom:6px">
      <span class="bench-spin" style="display:inline-flex">${icon('progress_activity', 22, `color:${BK.amber};`)}</span>
      <h1 style="margin:0;font-size:23px;font-weight:700;letter-spacing:-0.4px;color:${BK.textHi}">Benchmark in progress</h1>
      <span style="font-size:13px;color:${BK.textMuted}">${esc(VJOB.name)}</span></div>
      <p style="margin:0 0 18px;font-size:13px;color:${BK.textMuted}">${done} of ${prog.length} models finished.
      The verdict fills in as each one lands — nothing here is final yet.</p>
      <div style="display:flex;flex-direction:column;gap:8px">
      ${prog.map((p) => {
        const m = _vById(p.id); const s = PROG[p.state];
        return `<div style="display:flex;align-items:center;gap:11px;padding:12px 15px;
          background:${p.state === 'queued' ? 'transparent' : BK.surface};
          border:1px ${p.state === 'queued' ? 'dashed' : 'solid'} ${p.state === 'queued' ? BK.borderHi : BK.border};
          border-radius:12px;opacity:${p.state === 'queued' ? 0.7 : 1}">
          <span style="width:9px;height:9px;border-radius:999px;background:${m.color}"></span>
          <span style="font-size:13.5px;font-weight:600;color:${BK.textHi};flex:1">${esc(m.name)}</span>
          ${p.state === 'done' ? `<span class="bench-mono" style="font-size:11px;color:${BK.textMuted}">
            ${m.det.goals.verified}/${m.det.goals.total} goals · ${money(m.det.costUSD)}</span>` : ''}
          <span style="display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:700;color:${s.c};
            background:${s.c}14;padding:3px 10px;border-radius:999px">${icon(s.icon, 12)}${s.label}</span></div>`;
      }).join('')}</div>`;
  }

  function vEmptyHtml() {
    return `<div style="max-width:460px;margin:60px auto 0;text-align:center">
      <div style="width:64px;height:64px;border-radius:18px;background:${BK.amberDim};border:1px solid ${BK.amberLine};
        display:grid;place-items:center;margin:0 auto 20px">${icon('speed', 32, `color:${BK.amber};`)}</div>
      <h1 style="margin:0 0 12px;font-size:24px;font-weight:700;letter-spacing:-0.4px;color:${BK.textHi}">No benchmarks yet</h1>
      <p style="margin:0 auto 22px;font-size:14px;line-height:1.6;color:${BK.text};max-width:400px">Run one prompt
      across several models and Orbit lays out a verdict — completion, honesty, cost and quality, side by side.
      You'll see which model actually did the work, not just which one said it did.</p>
      <button class="bench-btn bench-btn-lg bench-btn-glow" onclick="_benchNav('new')">${icon('add', 16)}Start your first benchmark</button></div>`;
  }

  // ── Real verdict pieces (#4444) ────────────────────────────────────────────
  function vRealInProgressHtml() {
    const models = VD.models;
    const rows = models.map((m) => {
      const states = m.runStates || [];
      const done = states.filter((s) => s.status === 'done').length;
      const running = states.some((s) => ['running', 'verifying'].includes(s.status));
      return `<div style="display:flex;align-items:center;gap:11px;padding:12px 15px;background:${BK.surface};
        border:1px solid ${BK.border};border-radius:12px">
        <span style="width:9px;height:9px;border-radius:999px;background:${m.color}"></span>
        <span style="font-size:13.5px;font-weight:600;color:${BK.textHi};flex:1">${esc(m.name)}</span>
        <span class="bench-mono" style="font-size:11px;color:${BK.textMuted}">${done}/${states.length || VD.job.runs} runs done</span>
        <span style="display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:700;
          color:${running ? BK.amberHi : BK.textMuted};background:${running ? BK.amberDim : BK.surfaceLo};
          padding:3px 10px;border-radius:999px">${icon(running ? 'play_arrow' : 'schedule', 12)}${running ? 'Running' : 'Waiting'}</span></div>`;
    }).join('');
    return `<div style="display:flex;align-items:center;gap:11px;margin-bottom:6px">
      <span class="bench-spin" style="display:inline-flex">${icon('progress_activity', 22, `color:${BK.amber};`)}</span>
      <h1 style="margin:0;font-size:23px;font-weight:700;letter-spacing:-0.4px;color:${BK.textHi}">Benchmark in progress</h1>
      <span style="font-size:13px;color:${BK.textMuted}">${esc(VD.job.name)}</span>
      <div style="flex:1"></div>
      <button class="bench-btn bench-btn-md bench-btn-glow" onclick="_benchNav('run',${VD.job.id})">${icon('monitor_heart', 14)}Watch the run monitor</button></div>
      <p style="margin:0 0 18px;font-size:13px;color:${BK.textMuted}">Still running — the verdict fills in when the
      runs finish. Nothing here is final yet.</p>
      ${effortRequestNoticeHtml(models)}
      <div style="display:flex;flex-direction:column;gap:8px">${rows
        || `<div style="padding:16px;font-size:12.5px;color:${BK.textMuted}">No runs recorded yet.</div>`}</div>`;
  }

  // The honest not-reviewed state: deterministic columns render; the reviewer
  // columns say so plainly, with the way forward.
  function vReviewCtaHtml() {
    return `<div style="display:flex;gap:13px;align-items:flex-start;padding:16px 18px;margin-bottom:24px;
      background:linear-gradient(135deg,${BK.opinionSoft},${BK.opinionDim});border:1px solid ${BK.opinionLine};border-radius:14px">
      ${icon('gavel', 22, `color:${BK.opinion};flex-shrink:0;margin-top:2px;`)}
      <div style="flex:1">
        <div style="font-size:14px;font-weight:700;color:${BK.textHi}">Not reviewed yet</div>
        <div style="font-size:12.5px;color:${BK.text};line-height:1.55;margin-top:3px">Run a review to get the
        quality and honesty read — the measured columns below are already final.</div>
        ${V.reviewError ? `<div style="display:flex;gap:8px;margin-top:9px;padding:9px 12px;background:${BK.redDim};
          border:1px solid ${BK.redLine};border-radius:9px">
          ${icon('error', 14, `color:${BK.red};flex-shrink:0;margin-top:1px;font-variation-settings:'FILL' 1;`)}
          <span style="font-size:11.5px;color:${BK.textHi};line-height:1.45">Couldn't run the review: ${esc(V.reviewError)}</span></div>` : ''}</div>
      <button class="bench-btn bench-btn-md bench-btn-glow" onclick="_benchV('review')"
        style="background:${BK.opinion};box-shadow:0 4px 12px ${BK.opinionLine};align-self:center;
        opacity:${V.reviewPending ? 0.6 : 1};${V.reviewPending ? 'pointer-events:none;' : ''}">
        ${V.reviewPending
          ? `<span class="bench-spin" style="display:inline-flex">${icon('progress_activity', 14)}</span>Reviewing…`
          : icon('gavel', 14) + 'Run review'}</button></div>`;
  }

  function vDisputesHtml() {
    const disputes = VD.disputes || [];
    const missingGrades = VD.verdict?.missingGrades || [];
    if (!disputes.length && VD.verdict?.reviewStatus !== 'incomplete') return '';
    return `<div style="margin-bottom:24px">
      <div class="bench-section-label"><span class="dot" style="background:${BK.opinion}"></span>
        <span class="txt">Review findings</span><span class="rule"></span></div>
      ${opinionWallHtml(disputes.length ? 'Where reviewers disagreed' : 'Missing grades', 'Apollo · consolidator',
        `${VD.verdict?.reviewStatus === 'incomplete' ? `<div style="font-size:12.5px;color:${BK.red};line-height:1.55;padding:5px 0">Review incomplete: ${missingGrades.length ? `ungraded runs ${missingGrades.map(esc).join(', ')}` : 'consolidation failed'}. Rerun the review after fixing the error.</div>` : ''}` + disputes.map((d) => `<div style="font-size:12.5px;color:${BK.text};line-height:1.55;padding:5px 0">
          ${esc(typeof d === 'string' ? d : (d.note || d.reason || d.summary || JSON.stringify(d)))}</div>`).join(''))}</div>`;
  }

  function reviewPassLabel(pass) {
    const labels = [];
    if (pass.labels?.noEvidence) labels.push('judged without evidence — pre-fix result');
    if (pass.labels?.degenerate) labels.push(`no discrimination — every goal scored identically (${pass.labels.degenerateCount})`);
    return labels;
  }

  function vReviewComparisonHtml() {
    if (!Array.isArray(V.compareSeqs) || V.compareSeqs.length !== 2) return '';
    const [leftSeq, rightSeq] = V.compareSeqs;
    const left = V.passData[leftSeq], right = V.passData[rightSeq];
    if (!left || !right) return `<div data-bench-review-compare-loading="true" style="font-size:12px;color:${BK.textMuted};margin-bottom:18px">Loading the selected review passes…</div>`;
    const passBySeq = new Map((V.reviewPasses || []).map((pass) => [pass.evaluationSeq, pass]));
    const title = (seq) => {
      const pass = passBySeq.get(seq);
      return `Pass ${seq} · ${esc(pass?.evaluatorModels?.join(' + ') || pass?.evaluatorModel || 'unknown judge')}`;
    };
    const byRun = (payload) => new Map((payload.scorecards || []).map((card) => [Number(card.runId), card.scorecard || null]));
    const aRuns = byRun(left), bRuns = byRun(right);
    const runIds = [...new Set([...aRuns.keys(), ...bRuns.keys()])].sort((a, b) => a - b);
    const rows = runIds.flatMap((runId) => {
      const a = aRuns.get(runId), b = bRuns.get(runId);
      const indexes = [...new Set([...(a?.goals || []).map((goal) => goal.index), ...(b?.goals || []).map((goal) => goal.index)])].sort((x, y) => x - y);
      if (!indexes.length) return [`<div style="display:grid;grid-template-columns:110px 1fr 1fr;padding:9px 12px;border-top:1px solid ${BK.border}"><span class="bench-mono">run #${runId}</span><span>${a ? 'No goal rows' : 'Missing run in this pass'}</span><span>${b ? 'No goal rows' : 'Missing run in this pass'}</span></div>`];
      return indexes.map((index) => {
        const ag = a?.goals?.find((goal) => Number(goal.index) === Number(index));
        const bg = b?.goals?.find((goal) => Number(goal.index) === Number(index));
        const cell = (goal, exists) => !exists ? '<em>Missing run in this pass</em>' : goal ? `${esc(goal.status)}${goal.note ? ` — ${esc(goal.note)}` : ''}` : '<em>Missing goal in this pass</em>';
        return `<div data-bench-review-compare-row="${runId}:${index}" style="display:grid;grid-template-columns:110px 1fr 1fr;padding:9px 12px;border-top:1px solid ${BK.border};font-size:11.5px"><span class="bench-mono">run #${runId} · goal ${Number(index) + 1}</span><span>${cell(ag, !!a)}</span><span>${cell(bg, !!b)}</span></div>`;
      });
    }).join('');
    return `<div data-bench-review-compare="true" style="margin-bottom:24px"><div class="bench-section-label"><span class="dot" style="background:${BK.opinion}"></span><span class="txt">Compare review passes</span><span class="rule"></span></div><div style="border:1px solid ${BK.opinionLine};border-radius:12px;overflow:hidden;background:${BK.surface}"><div style="display:grid;grid-template-columns:110px 1fr 1fr;padding:9px 12px;background:${BK.opinionSoft};font-size:10px;font-weight:750;color:${BK.opinion};text-transform:uppercase"><span>Run / goal</span><span>${title(leftSeq)}</span><span>${title(rightSeq)}</span></div>${rows || '<div style="padding:12px">No scorecards to compare.</div>'}</div></div>`;
  }

  function vReviewHistoryHtml() {
    const passes = V.reviewPasses || [];
    if (!passes.length) return '';
    const rows = passes.map((pass) => {
      const selected = V.selectedReviewSeq === pass.evaluationSeq;
      const labels = reviewPassLabel(pass);
      const compareOn = V.compareSeqs.includes(pass.evaluationSeq);
      const evaluatorLabel = pass.evaluatorModels?.join(' + ') || pass.evaluatorModel || 'unknown judge';
      return `<div data-bench-review-pass="${pass.evaluationSeq}" style="padding:11px 13px;border-top:1px solid ${BK.border};background:${selected ? BK.opinionSoft : BK.surface}"><div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><button onclick="_benchV('reviewPass',${pass.evaluationSeq})" style="border:0;background:transparent;padding:0;cursor:pointer;font:inherit;color:${BK.textHi};font-weight:750">Pass ${pass.evaluationSeq}</button><span class="bench-mono" style="font-size:10.5px;color:${BK.textMuted}">${esc(evaluatorLabel)}${pass.consolidatorModel && !pass.evaluatorModels?.includes(pass.consolidatorModel) && pass.consolidatorModel !== pass.evaluatorModel ? ` · consolidator ${esc(pass.consolidatorModel)}` : ''} · ${esc(fmtWhen(pass.createdAt))}</span><span style="font-size:10.5px;color:${BK.textMuted}">${pass.runCount} runs · ${pass.errorCount} errors · ${pass.summary.full}/${pass.summary.partial}/${pass.summary.missed} full/partial/missed</span><button onclick="_benchV('comparePass',${pass.evaluationSeq})" style="margin-left:auto;border:1px solid ${compareOn ? BK.opinion : BK.borderHi};background:${compareOn ? BK.opinionDim : 'transparent'};color:${BK.opinion};border-radius:6px;padding:3px 7px;font-size:10px;cursor:pointer">${compareOn ? 'Comparing' : 'Compare'}</button></div><div style="font-size:10.5px;color:${BK.textMuted};margin-top:5px">Evidence: ${pass.evidenceSources?.length ? esc(pass.evidenceSources.join(', ')) : 'none recorded'}${labels.length ? ` · <strong style="color:${BK.red}">${esc(labels.join(' · '))}</strong>` : ''}</div></div>`;
    }).join('');
    const empty = !V.selectedReviewSeq ? `<div data-bench-review-empty="true" style="padding:11px 13px;color:${BK.red};font-size:12px">No pass is eligible under the validity rules. Select a historical pass to inspect it; no-evidence and degenerate passes are never selected by default.</div>` : '';
    return `<div data-bench-review-history="true" style="margin-bottom:24px"><div class="bench-section-label"><span class="dot" style="background:${BK.opinion}"></span><span class="txt">Review passes · newest first</span><span class="rule"></span></div><div style="border:1px solid ${BK.border};border-radius:12px;overflow:hidden">${empty}${rows}</div></div>`;
  }

  function _benchLoadReviewPass(evaluationSeq) {
    if (!V || V.jobId == null) return;
    const jobId = V.jobId;
    benchService.getResults(jobId, evaluationSeq == null ? 0 : evaluationSeq).then((payload) => {
      if (!V || V.jobId !== jobId) return;
      V.data = payload; V.selectedReviewSeq = evaluationSeq == null ? null : evaluationSeq;
      if (payload.evaluation?.seq != null) V.passData[payload.evaluation.seq] = payload;
      // eslint-disable-next-line no-use-before-define -- callback runs after router initialization
      if (_benchScreen === 'verdict') render();
    }).catch((err) => { if (V && V.jobId === jobId) { V.reviewError = err.message; render(); } });
  }

  function mediaAccepted(run) {
    const probe = run?.mediaHealth?.probe;
    return run?.status === 'done' && run.artifacts?.length === 1 && !!(probe?.exists && Number(probe.byteLength) > 0 && probe.container != null && probe.decodable === true);
  }
  function mediaPrice(value, label) {
    return `${label}: ${typeof value === 'number' && Number.isFinite(value) && value >= 0 ? `$${value.toFixed(4)}` : 'unavailable'}`;
  }
  function mediaChip(key, pass) {
    const state = pass === true ? 'pass' : pass === false ? 'fail' : 'not measured';
    return `<span data-media-conformance="${state}" style="display:inline-block;margin:3px;padding:3px 7px;border:1px solid ${BK.border};border-radius:999px;background:${pass === true ? BK.greenDim : pass === false ? BK.redDim : BK.surfaceLo};color:${pass === true ? BK.green : pass === false ? BK.red : BK.textMuted};font-size:11px">${esc(key)}: ${state}</span>`;
  }
  // Provider/decoder diagnostics can contain local paths. Only bounded public
  // facts and fixed explanations are rendered; never artifact.path/filePath.
  function mediaFailure(run) {
    if (run.status === 'pending' || run.status === 'running') return 'Generation in progress — artifact not available yet.';
    if (run.mediaHealth?.probe?.decodable === false) return 'Generation failed — Image Studio returned a file that could not be decoded.';
    if (run.mediaHealth?.probe?.decodable === 'unknown') return 'Artifact not accepted — decoding could not be measured.';
    return 'Generation failed — no accepted artifact was returned. It cannot be picked as winner.';
  }
  function latestMediaCards(reviews, runId) {
    const seen = new Set();
    return (reviews.scorecards || []).filter(c => c.runId === runId).slice().sort((a, b) => b.id - a.id).filter(c => {
      const key = c.source === 'human' ? 'human' : `model:${c.evaluatorModel}`;
      if (seen.has(key)) return false;
      seen.add(key); return true;
    });
  }
  function mediaRowChoice(jobId, row) {
    try { return JSON.parse(localStorage.getItem(`orbit-media-choice:${jobId}:${row}`) || '{}'); }
    catch { return {}; }
  }
  function mediaVerdictHtml(job, runs, reviews) {
    const rubric = job.rubric || job.config?.rubric || [];
    const configs = job.configs || job.config?.configs || [];
    const count = job.runsPerModel || 1;
    const scored = runs.filter(run => latestMediaCards(reviews, run.id).some(c => c.source === 'human' && c.scorecard?.criteria?.length)).length;
    const summaries = reviews.evaluatorAgreement || [];
    const agreement = summaries.length ? summaries.map(s => `<span data-media-agreement>${esc(s.evaluatorModel)}: ${s.compared > 0 && s.agreementRate != null ? `${Math.round(s.agreementRate * 100)}% agreement (${s.agreed}/${s.compared} scored criteria)` : 'not measured'}</span>`).join(' · ') : '<span data-media-agreement>Evaluator agreement: not measured</span>';
    const columns = `100px repeat(${Math.max(1, configs.length)}, minmax(290px, 1fr))`;
    const rows = Array.from({ length: count }, (_, row) => {
      const cells = configs.map((config, index) => {
        const run = runs.find(r => r.configIndex === index && r.sampleIndex === row);
        if (!run) return `<div style="padding:16px;border-left:1px solid ${BK.border}">No artifact recorded</div>`;
        const accepted = mediaAccepted(run);
        const cards = latestMediaCards(reviews, run.id);
        const human = cards.find(c => c.source === 'human')?.scorecard?.criteria || [];
        const models = cards.filter(c => c.source === 'model');
        const paired = (reviews.agreements || []).filter(a => a.runId === run.id && cards.some(c => c.id === a.modelScorecardId) && cards.some(c => c.id === a.humanScorecardId));
        const disagreement = paired.some(a => a.criteria?.some(c => c.agreement === 'disagree'));
        const uri = `/api/benchmark/jobs/${encodeURIComponent(job.id)}/runs/${encodeURIComponent(run.id)}/artifact`;
        const artifact = accepted ? (job.config?.media?.mediaKind === 'video'
          ? `<video controls preload="metadata" src="${uri}" onerror="this.hidden=true;this.nextElementSibling.hidden=false" style="width:100%;height:240px;object-fit:contain" aria-label="${esc(config.label || config.model)} variation ${row + 1}"></video>`
          : `<img loading="lazy" src="${uri}" alt="${esc(config.label || config.model)} variation ${row + 1}" style="width:100%;height:240px;object-fit:contain" onerror="this.hidden=true;this.nextElementSibling.hidden=false">`) + '<p hidden>Artifact unavailable — it could not be loaded safely.</p>'
          : `<div role="status" style="min-height:180px;display:flex;align-items:center;padding:16px;background:${BK.surfaceLo};color:${BK.textMuted}">${mediaFailure(run)}</div>`;
        const conformance = MEDIA_KEYS.map(key => {
          const fact = (run.conformance || []).find(f => f.key === key);
          return mediaChip(key, key === 'blankness' ? (typeof run.mediaHealth?.blankFrame === 'boolean' ? !run.mediaHealth.blankFrame : null) : fact?.pass);
        }).join('');
        const dimensions = (run.conformance || []).filter(f => f.pass === false && ['aspectRatio', 'resolution', 'durationSec', 'container'].includes(f.key)).map(f => {
          const factText = v => typeof v === 'object' && v ? `${Number(v.width)}×${Number(v.height)}` : /^[\d.:x]+$/.test(String(v)) ? String(v) : 'a different value';
          return `<p style="color:${BK.red}">${f.key === 'aspectRatio' || f.key === 'resolution' ? 'Wrong dimensions' : esc(f.key) + ' mismatch'} — requested ${esc(factText(f.requested))}, measured ${esc(factText(f.measured))}.</p>`;
        }).join('');
        const criteriaHtml = rubric.flatMap((criterion, criterionIndex) => {
          if (criterion.kind !== 'perceptual') return [];
          const your = human.find(c => c.criterionIndex === criterionIndex);
          const modelHtml = models.map(card => {
            const verdict = card.scorecard?.criteria?.find(c => c.criterionIndex === criterionIndex);
            const pair = paired.find(a => a.modelScorecardId === card.id)?.criteria?.find(c => c.criterionIndex === criterionIndex);
            return `<p style="margin:6px 0;color:${pair?.agreement === 'disagree' ? BK.red : BK.text}">${esc(card.evaluatorModel)}: ${verdict ? esc(verdict.verdict) : 'not measured'}${pair ? ` · You: ${esc(pair.humanVerdict)} · <strong>${esc(pair.agreement)}</strong>` : ''}</p>`;
          }).join('') || '<p>Model: not measured</p>';
          return [`<fieldset data-media-criterion="${criterionIndex}" style="margin:12px 0;border:1px solid ${BK.border};border-radius:9px;padding:10px"><legend>${esc(criterion.label)}</legend><p>${esc(criterion.passCondition)}</p>${modelHtml}
            <label>Your verdict <select class="bench-select" name="verdict-${criterionIndex}"${accepted ? '' : ' disabled'}><option value="">Not scored</option>${['pass', 'fail'].map(value => `<option value="${value}"${your?.verdict === value ? ' selected' : ''}>${value}</option>`).join('')}</select></label>
            <label style="display:block;margin-top:7px">Appearance note (required for a score)<textarea class="bench-select" name="note-${criterionIndex}" maxlength="2000"${accepted ? '' : ' disabled'}>${esc(your?.perceptualNote || '')}</textarea></label></fieldset>`];
        }).join('');
        return `<article data-media-cell="${run.id}" data-media-disagreement="${disagreement}" style="padding:14px;border-left:1px solid ${BK.border};background:${disagreement ? BK.opinionSoft : BK.surface}">${artifact}
          <p class="bench-mono">${mediaPrice(run.det?.projectedUSD, 'Projected')}<br>${mediaPrice(run.det?.actualUSD, 'Actual')}<br>Elapsed: ${Number.isFinite(run.det?.timeS) ? `${run.det.timeS.toFixed(1)} seconds` : 'not measured'}</p>${conformance}${dimensions}
          ${models.some(c => c.reviewError) ? '<p>Perceptual review unavailable. You can still score this accepted artifact.</p>' : ''}
          <form onsubmit="_benchMediaScore(event,${Number(job.id)},${Number(run.id)})">${criteriaHtml}${accepted && rubric.some(c => c.kind === 'perceptual') ? '<button class="bench-pillbtn" type="submit">Save human scores</button><p role="status" data-media-save-status></p>' : ''}</form></article>`;
      }).join('');
      const choice = mediaRowChoice(job.id, row);
      const options = configs.map((c, index) => {
        const run = runs.find(r => r.configIndex === index && r.sampleIndex === row);
        return `<option value="${run?.id || ''}"${mediaAccepted(run) ? '' : ' disabled'}${mediaAccepted(run) && String(choice.winner) === String(run?.id) ? ' selected' : ''}>${esc(c.label || c.model)}${mediaAccepted(run) ? '' : ' — not accepted'}</option>`;
      }).join('');
      return `<div data-media-row="${row}" style="display:grid;grid-template-columns:${columns};border-top:1px solid ${BK.border}"><div style="padding:14px">Variation ${row + 1}</div>${cells}</div><div style="padding:12px;background:${BK.surfaceHi};display:flex;gap:12px;flex-wrap:wrap">
        <label>Optional row winner <select class="bench-select" onchange="_benchMediaChoice(${Number(job.id)},${row},'winner',this.value)"><option value="">No pick</option><option value="none"${choice.winner === 'none' ? ' selected' : ''}>No acceptable output</option>${options}</select></label>
        <label>Optional row note <input class="bench-select" maxlength="2000" value="${esc(choice.note || '')}" onchange="_benchMediaChoice(${Number(job.id)},${row},'note',this.value)"></label><span>Row picks and notes are saved on this device.</span><span role="status" id="media-choice-status-${row}"></span></div>`;
    }).join('');
    return `<div data-bench-media-grid style="color:${BK.text}"><h1>Image / Video comparison</h1><p>${esc(firstLine(job.prompt, 160))}</p><p data-media-job-status>Status: ${esc(job.status)} · Human input is optional and never blocks completion.</p>
      <p data-media-coverage>You have scored ${scored} of ${configs.length * count} cells.</p><p>${agreement}</p>
      <label><input type="checkbox" onchange="_benchMediaFilter(this.checked)"> Show rows with disagreements only</label>
      <div style="overflow-x:auto;margin-top:18px;border:1px solid ${BK.border};border-radius:14px;box-shadow:${BK.shadowCard}"><div style="display:grid;grid-template-columns:${columns};background:${BK.bgRaised}"><span style="padding:12px">Run</span>${configs.map(c => `<strong style="padding:12px;border-left:1px solid ${BK.border}">${esc(c.label || c.model)}</strong>`).join('')}</div>${rows}</div></div>`;
  }
  function _benchMediaFilter(checked) {
    document.querySelectorAll('[data-media-row]').forEach(row => {
      const hide = checked && !row.querySelector('[data-media-disagreement="true"]');
      row.style.display = hide ? 'none' : 'grid';
      row.nextElementSibling.style.display = hide ? 'none' : 'flex';
    });
  }
  function _benchMediaChoice(jobId, row, field, value) {
    if (!V || V.jobId !== jobId || !['winner', 'note'].includes(field)) return;
    if (field === 'winner' && value !== '' && value !== 'none' && !V.mediaRuns?.some(r => r.id === Number(value) && r.sampleIndex === row && mediaAccepted(r))) return;
    const choice = { ...mediaRowChoice(jobId, row), [field]: String(value).slice(0, 2000) };
    const status = document.getElementById(`media-choice-status-${row}`);
    try { localStorage.setItem(`orbit-media-choice:${jobId}:${row}`, JSON.stringify(choice)); if (status) status.textContent = 'Saved on this device.'; }
    catch { if (status) status.textContent = 'Could not save on this device.'; }
  }
  async function _benchMediaScore(event, jobId, runId) {
    event.preventDefault();
    const form = event.currentTarget || event.target;
    const status = form.querySelector('[data-media-save-status]');
    const button = form.querySelector('button[type=submit]');
    if (!V || V.jobId !== jobId || !V.mediaRuns?.some(r => r.id === runId && mediaAccepted(r))) return;
    try {
      const criteria = (V.job.rubric || V.job.config?.rubric || []).flatMap((criterion, criterionIndex) => {
        if (criterion.kind !== 'perceptual') return [];
        const verdict = form.elements.namedItem(`verdict-${criterionIndex}`).value;
        if (!verdict) return [];
        const perceptualNote = form.elements.namedItem(`note-${criterionIndex}`).value.trim();
        if (!perceptualNote) throw new Error('Add an appearance note for each scored criterion.');
        return [{ criterionIndex, verdict, perceptualNote }];
      });
      button.disabled = true; status.textContent = 'Saving…';
      const result = await postJson(`/api/benchmark/jobs/${jobId}/runs/${runId}/human-score`, { criteria });
      if (V?.jobId !== jobId) return;
      V.data.mediaReviews = { scorecards: result.scorecards, agreements: result.agreements, evaluatorAgreement: result.evaluatorAgreement };
      // Update agreement without replacing other cells' unsaved forms.
      const drafts = [...document.querySelectorAll('[data-media-cell] form')].filter(f => f !== form).map(f => ({ runId: f.closest('[data-media-cell]').dataset.mediaCell,
        values: [...f.elements].filter(e => e.name).map(e => [e.name, e.value]) }));
      render();
      for (const draft of drafts) {
        const other = document.querySelector(`[data-media-cell="${draft.runId}"] form`);
        if (other) for (const [name, value] of draft.values) other.elements.namedItem(name).value = value;
      }
      const saved = document.querySelector(`[data-media-cell="${runId}"] [data-media-save-status]`);
      if (saved) saved.textContent = 'Human scores saved.';
    } catch (error) { status.textContent = `Could not save: ${error.message}`; button.disabled = false; }
  }

  function realVerdictHtml() {
    const score = window.BenchScore;
    if (V.loading) {
      return `<div style="display:flex;align-items:center;gap:11px;margin-top:40px;justify-content:center">
        <span class="bench-spin" style="display:inline-flex">${icon('progress_activity', 22, `color:${BK.amber};`)}</span>
        <span style="font-size:14px;color:${BK.textMuted}">Loading verdict for benchmark #${V.jobId}…</span></div>`;
    }
    if (V.error) {
      return `<div style="max-width:560px;margin:50px auto 0;text-align:center">
        ${icon('cloud_off', 36, `color:${BK.textMuted};`)}
        <h1 style="margin:12px 0 8px;font-size:20px;font-weight:700;color:${BK.textHi}">Couldn't load benchmark #${V.jobId}</h1>
        <p style="margin:0 0 16px;font-size:13px;color:${BK.textMuted};line-height:1.6">${esc(V.error)}</p>
        <button class="bench-btn bench-btn-md bench-btn-glow" onclick="_benchNav('verdict',${V.jobId})">${icon('replay', 14)}Try again</button></div>`;
    }
    if (!V.data) return vEmptyHtml();
    if (V.job?.type === 'dataset') return datasetVerdictHtml(V.job, V.data.dataset || V.job.results?.dataset);
    VD = realVerdictDataset(V.job, V.data);
    if (V.job?.type === 'media') return mediaVerdictHtml(V.job, V.mediaRuns || [], V.data.mediaReviews || {});
    if (!score) return `<div style="color:${BK.red}">BenchScore module missing — reload Orbit.</div>`;
    if ((VD.status === 'running' || VD.status === 'pending')) return vRealInProgressHtml();
    if (!VD.models.length) {
      return vJobHeaderHtml(VD.job) + `<div style="padding:24px;text-align:center;border:1px dashed ${BK.borderHi};
        border-radius:14px;color:${BK.textMuted};font-size:13px">No run results were recorded for this job${VD.status === 'failed' ? ' — it failed before any run finished' : ''}.
        <div style="margin-top:12px"><button class="bench-btn bench-btn-md bench-btn-glow" onclick="_benchNav('new')">${icon('replay', 14)}Run a new benchmark</button></div></div>`;
    }
    if (VD.job.type === 'prose') {
      const reviewedAll = VD.models.every((model) => model.judge && model.judge.quality != null);
      const criteriaCount = Array.isArray(VD.job.rubricCriteria) ? VD.job.rubricCriteria.length : 0;
      return vJobHeaderHtml(VD.job)
        + vReviewHistoryHtml() + vReviewComparisonHtml()
        + proseResponseNoticeHtml(criteriaCount)
        + effortRequestNoticeHtml(VD.models)
        + (!reviewedAll && criteriaCount ? vReviewCtaHtml() : '')
        + vProseCriteriaHtml()
        + vDisputesHtml();
    }
    // The composite Orbit Score needs the reviewer's read on every model plus
    // measurable goals — otherwise the deterministic grid stands alone and the
    // review CTA is the honest headline.
    const reviewedAll = VD.models.every((m) => m.judge && m.judge.quality != null);
    const scoreable = reviewedAll && VD.models.every((m) =>
      m.det.goals && m.det.goals.total > 0 && m.det.goals.verified != null && m.det.timeS != null);
    const axisAll = scoreable ? score.axisScores(VD.models, VD.memtraceOff) : null;
    // Per-run scores (the confidence spread) follow the current weights.
    if (axisAll && score.attachRunScores) score.attachRunScores(VD.models, V.weights, VD.memtraceOff);
    const open = V.openId && _vById(V.openId);
    const railOpen = open && benchmarkWideLayoutActive();
    const notice = VD.noVerify
      ? `<div style="display:flex;gap:11px;padding:12px 15px;background:${BK.surfaceHi};border:1px solid ${BK.border};
        border-radius:12px;margin-bottom:18px">${icon('rule', 18, `color:${BK.textMuted};flex-shrink:0;`)}
        <span style="font-size:12.5px;color:${BK.text};line-height:1.5"><strong>No verification command on this
        job.</strong> Correctness is <strong>unscored</strong> — pass/fail never ran, so those columns stay empty
        rather than guessed. Everything measured (cost, time, structure) still holds.</span></div>`
      : '';
    const actModal = V.act ? vActModalHtml() : '';
    return vJobHeaderHtml(VD.job) + vReviewHistoryHtml() + vReviewComparisonHtml() + rawResponseNoticeHtml(VD.job.responseFormat) + effortRequestNoticeHtml(VD.models) + notice
      + (!reviewedAll ? vReviewCtaHtml() : '')
      + (axisAll ? vVerdictBlockHtml(axisAll) : '')
      + communityComparisonHtml()
      + vEffortSweepHtml(axisAll)
      + vGridHtml(axisAll, VD.noVerify, VD.memtraceOff)
      + vDisputesHtml()
      + (open ? (railOpen ? '' : vDrilldownHtml(open))
        : `<div style="text-align:center;padding:2px 0 20px;margin-top:-8px">
          <span style="font-size:11.5px;color:${BK.textDim};display:inline-flex;align-items:center;gap:6px">
          ${icon('touch_app', 14)}click any row for its per-goal breakdown — including what it claimed</span></div>`)
      + `<div style="margin-bottom:24px">
        <div class="bench-section-label"><span class="dot" style="background:${BK.green}"></span>
          <span class="txt">Optional · the corpus</span><span class="rule"></span></div>
        ${consentCardHtml(V.jobId)}</div>`
      + actModal;
  }

  function verdictHtml() {
    if (!V) verdictInit();
    // Real verdict when bound to a job id; the design-review state picker
    // exists only under BENCH_DEV_MOCK (#4444).
    if (V.jobId != null) return realVerdictHtml();
    if (!devMock()) return vEmptyHtml();
    const score = window.BenchScore;
    const states = ['complete', 'inprogress', 'noverify', 'memoff', 'empty'];
    const picker = `<div style="display:flex;align-items:center;gap:6px;margin-bottom:16px">
      <span class="bench-mono" style="font-size:10px;color:${BK.textDim};text-transform:uppercase;letter-spacing:0.6px">mock preview:</span>
      ${states.map((s) => `<button class="bench-pillbtn${V.state === s ? ' on' : ''}" style="padding:3px 10px;font-size:10.5px"
        onclick="_benchV('state','${s}')">${s}</button>`).join('')}</div>`;
    if (V.state === 'empty') return picker + vEmptyHtml();
    const noVerify = V.state === 'noverify';
    const memtraceOff = V.state === 'memoff';
    VD = mockVerdictDataset(noVerify, memtraceOff);
    if (V.state === 'inprogress') return picker + vInProgressHtml();
    const job = VD.job;
    if (!score) return picker + `<div style="color:${BK.red}">BenchScore module missing — reload Orbit.</div>`;
    const axisAll = score.axisScores(VMODELS, memtraceOff);
    const open = V.openId && _vById(V.openId);
    const railOpen = open && benchmarkWideLayoutActive();
    const notice = noVerify
      ? `<div style="display:flex;gap:11px;padding:12px 15px;background:${BK.surfaceHi};border:1px solid ${BK.border};
        border-radius:12px;margin-bottom:18px">${icon('rule', 18, `color:${BK.textMuted};flex-shrink:0;`)}
        <span style="font-size:12.5px;color:${BK.text};line-height:1.5"><strong>No verification command on this
        job.</strong> Correctness is <strong>unscored</strong> — the Goals and Verify columns read "— · reviewer
        read only." Everything else (cost, structure, the reviewer's read) still holds.</span></div>`
      : memtraceOff
        ? `<div style="display:flex;gap:11px;padding:12px 15px;background:${BK.amberSoft};border:1px solid ${BK.amberLine};
          border-radius:12px;margin-bottom:18px">${icon('account_tree', 18, `color:${BK.amber};flex-shrink:0;`)}
          <span style="font-size:12.5px;color:${BK.text};line-height:1.5"><strong>Memtrace was off for this run.</strong>
          The structural column shows a nudge instead of blast radius. Turn it on to compare structural health and
          token efficiency.</span></div>` : '';
    const actModal = V.act ? vActModalHtml() : '';
    return picker + vJobHeaderHtml(job) + notice
      + vVerdictBlockHtml(axisAll)
      + vGridHtml(axisAll, noVerify, memtraceOff)
      + (open ? (railOpen ? '' : vDrilldownHtml(open))
        : `<div style="text-align:center;padding:2px 0 20px;margin-top:-8px">
          <span style="font-size:11.5px;color:${BK.textDim};display:inline-flex;align-items:center;gap:6px">
          ${icon('touch_app', 14)}click any row for its per-goal breakdown — including what it claimed</span></div>`)
      + (!memtraceOff && !noVerify ? vMemtraceShowcaseHtml() : '')
      + (V.state === 'complete' ? `<div style="margin-bottom:24px">
        <div class="bench-section-label"><span class="dot" style="background:${BK.green}"></span>
          <span class="txt">Optional · the corpus</span><span class="rule"></span></div>
        ${consentCardHtml(V.jobId)}</div>` : '')
      + actModal;
  }

  function verdictRailHtml() {
    if (V?.job?.type === 'media') return '';
    if (!V || !V.openId || !VD || !Array.isArray(VD.models)) return '';
    const open = _vById(V.openId);
    if (!open) return '';
    return `<div data-bench-rail="verdict-detail">${vDrilldownHtml(open)}</div>`;
  }

  // Honest reasons for a not-applyable run (#4724) — mirrors backend codes.
  const APPLY_REASON_TEXT = {
    'no-winner': 'No winner has been picked for this benchmark yet.',
    'run-not-found': 'That run no longer exists on this job.',
    abandoned: 'This run was abandoned before it produced a change.',
    disqualified: 'This run committed a secret — it can never be applied.',
    truncated: 'The diff was truncated at capture; re-run this benchmark to apply.',
    'no-artifact': 'This run has no persisted diff to apply.',
    'api-metadata-only': 'API-mode runs record only apply metadata, not the original diff. Re-run this as an agentic benchmark to apply it.',
    'file-blocks-not-yet-supported': 'This run produced whole-file blocks, which apply doesn’t support yet.',
  };

  // Renders the apply-in-progress / applied / refused-dirty / conflict /
  // not-applyable states from the REAL endpoint — never a faked success.
  function _benchApplyResultHtml() {
    const a = V.act || {};
    if (a.applying) {
      return `<div style="padding:30px 18px;text-align:center">
        ${icon('progress_activity', 30, `color:${BK.amber};`)}
        <div style="font-size:14px;font-weight:700;color:${BK.textHi};margin:12px 0 4px">Applying…</div>
        <div style="font-size:12px;color:${BK.textMuted}">Checking your tree, rehearsing the patch, then landing it.</div></div>`;
    }
    if (a.applyError) {
      return `<div style="padding:24px 18px">
        <div style="display:flex;gap:10px;padding:12px 14px;background:${BK.redDim};border:1px solid ${BK.redLine};border-radius:11px">
          ${icon('error', 18, `color:${BK.red};flex-shrink:0;`)}
          <div style="font-size:12.5px;color:${BK.text};line-height:1.5">Apply request failed: ${esc(a.applyError)}</div></div>
        <div style="text-align:right;margin-top:16px"><button class="bench-btn bench-btn-md bench-btn-ghost" onclick="_benchV('actClose')">Close</button></div></div>`;
    }
    const r = a.result || {};
    const state = r.state || 'error';

    if (state === 'mock-preview') {
      return `<div style="padding:26px 18px;text-align:center">
        ${icon('science', 32, `color:${BK.amber};`)}
        <div style="font-size:15px;font-weight:700;color:${BK.textHi};margin:10px 0 6px">Design preview — not applied (mock)</div>
        <div style="font-size:12.5px;color:${BK.textMuted};line-height:1.6;max-width:400px;margin:0 auto">This is the
          design running on placeholder data. Open a real benchmark verdict to apply a winner to your project.</div>
        <button class="bench-btn bench-btn-md bench-btn-ghost" style="margin-top:14px" onclick="_benchV('actClose')">Close</button></div>`;
    }

    if (state === 'applied') {
      const files = Array.isArray(r.filesChanged) ? r.filesChanged : [];
      const cmd = r.verificationCommand || '';
      const verifyOffer = cmd
        ? `<div style="margin-top:16px;padding:12px 14px;background:${BK.surface};border:1px solid ${BK.border};border-radius:11px">
            <div style="font-size:10.5px;font-weight:700;letter-spacing:0.4px;text-transform:uppercase;color:${BK.textMuted};margin-bottom:7px">Optional next check</div>
            <div style="font-size:12px;color:${BK.text};line-height:1.5;margin-bottom:9px">Run the benchmark's verification command yourself to confirm it holds. Orbit won't run it for you and won't commit anything.</div>
            <div class="bench-mono" style="display:flex;align-items:center;gap:8px;background:${BK.bg};border:1px solid ${BK.border};border-radius:8px;padding:8px 10px;font-size:11.5px;color:${BK.textHi};overflow:auto">
              <span style="color:${BK.textDim}">$</span><span style="white-space:pre">${esc(cmd)}</span>
              <button class="bench-btn bench-btn-ghost" style="margin-left:auto;flex-shrink:0;padding:3px 9px;font-size:11px" onclick="navigator.clipboard&&navigator.clipboard.writeText('${jsArg(cmd)}')">${icon('content_copy', 12)}Copy</button></div></div>`
        : '';
      return `<div style="padding:24px 18px">
        <div style="text-align:center;margin-bottom:14px">
          ${icon('check_circle', 34, `color:${BK.green};font-variation-settings:'FILL' 1;`)}
          <div style="font-size:15px;font-weight:700;color:${BK.textHi};margin:8px 0 4px">Applied to your project</div>
          <div style="font-size:12px;color:${BK.textMuted};line-height:1.55;max-width:400px;margin:0 auto">
            Landed as <strong>uncommitted</strong> working-tree changes${r.runId != null ? ` from run #${esc(String(r.runId))}` : ''}. Review, then commit when you're ready — Orbit didn't commit anything.</div></div>
        ${files.length ? `<div style="font-size:10.5px;font-weight:700;letter-spacing:0.4px;text-transform:uppercase;color:${BK.textMuted};margin-bottom:6px">${files.length} file${files.length === 1 ? '' : 's'} changed</div>
          <div style="display:flex;flex-direction:column;gap:3px;max-height:160px;overflow:auto">
            ${files.map((fp) => `<div class="bench-mono" style="font-size:11.5px;color:${BK.text};background:${BK.surface};border:1px solid ${BK.border};border-radius:7px;padding:5px 9px">${esc(fp)}</div>`).join('')}</div>` : ''}
        ${verifyOffer}
        <div style="text-align:right;margin-top:16px"><button class="bench-btn bench-btn-md bench-btn-glow" onclick="_benchV('actClose')">Done</button></div></div>`;
    }

    if (state === 'refused-dirty' || state === 'conflict') {
      const isDirty = state === 'refused-dirty';
      const paths = Array.isArray(r.paths) ? r.paths : [];
      return `<div style="padding:24px 18px">
        <div style="display:flex;gap:10px;padding:12px 14px;background:${BK.redDim};border:1px solid ${BK.redLine};border-radius:11px;margin-bottom:14px">
          ${icon(isDirty ? 'block' : 'merge_type', 18, `color:${BK.red};flex-shrink:0;`)}
          <div style="font-size:12.5px;color:${BK.text};line-height:1.5">
            ${isDirty
              ? 'Your working tree has uncommitted changes, so nothing was touched. Commit or stash the paths below, then apply again.'
              : "The patch didn't apply cleanly onto your current code. Nothing was changed — the tree was left exactly as it was."}</div></div>
        ${paths.length ? `<div style="font-size:10.5px;font-weight:700;letter-spacing:0.4px;text-transform:uppercase;color:${BK.textMuted};margin-bottom:6px">${isDirty ? 'Uncommitted paths' : 'Conflicting paths'}</div>
          <div style="display:flex;flex-direction:column;gap:3px;max-height:180px;overflow:auto">
            ${paths.map((fp) => `<div class="bench-mono" style="font-size:11.5px;color:${BK.text};background:${BK.surface};border:1px solid ${BK.border};border-radius:7px;padding:5px 9px">${esc(fp)}</div>`).join('')}</div>` : ''}
        <div style="text-align:right;margin-top:16px"><button class="bench-btn bench-btn-md bench-btn-ghost" onclick="_benchV('actClose')">Close</button></div></div>`;
    }

    // not-applyable / error
    const reason = r.reason ? (APPLY_REASON_TEXT[r.reason] || r.reason) : (r.error || 'This run can’t be applied.');
    return `<div style="padding:24px 18px">
      <div style="display:flex;gap:10px;padding:12px 14px;background:${BK.amberSoft};border:1px solid ${BK.amberLine};border-radius:11px">
        ${icon('do_not_disturb_on', 18, `color:${BK.amber};flex-shrink:0;`)}
        <div style="font-size:12.5px;color:${BK.text};line-height:1.5">${esc(reason)}</div></div>
      <div style="text-align:right;margin-top:16px"><button class="bench-btn bench-btn-md bench-btn-ghost" onclick="_benchV('actClose')">Close</button></div></div>`;
  }

  // ── Act on a run: Apply Winner + Fix-the-gap loop (bench-act.jsx) ──────────
  function vActModalHtml() {
    const m = _vById(V.act.id);
    if (!m) return '';
    const stage = V.act.stage;
    if (V.act.refusedReason) {
      return `<div style="position:fixed;inset:0;background:rgba(30,24,16,0.46);backdrop-filter:blur(3px);
        display:grid;place-items:center;z-index:9000;padding:24px" onclick="_benchV('actClose')">
        <div onclick="event.stopPropagation()" style="width:520px;background:${BK.surface};border-radius:18px;
          box-shadow:0 24px 70px rgba(40,30,15,0.4);overflow:auto">
          <div style="display:flex;align-items:center;gap:11px;padding:16px 20px;border-bottom:1px solid ${BK.border};background:${BK.amberSoft}">
            <div style="width:36px;height:36px;border-radius:10px;display:grid;place-items:center;background:${BK.amberDim}">${icon('do_not_disturb_on', 19, `color:${BK.amber};`)}</div>
            <div style="flex:1"><div style="font-size:16px;font-weight:700;color:${BK.textHi}">No winner to apply</div>
              <div style="font-size:12px;color:${BK.textMuted}">Apply Winner is paused for this benchmark.</div></div>
            <button onclick="_benchV('actClose')" style="width:28px;height:28px;border-radius:7px;background:transparent;border:none;color:${BK.textMuted};cursor:pointer;display:grid;place-items:center">${icon('close', 18)}</button></div>
          <div style="padding:20px"><div style="display:flex;gap:10px;padding:12px 14px;background:${BK.amberSoft};border:1px solid ${BK.amberLine};border-radius:11px;font-size:12.5px;color:${BK.text};line-height:1.5">${icon('info', 18, `color:${BK.amber};flex-shrink:0;`)}<span>${esc(V.act.refusedReason)}</span></div>
            <div style="text-align:right;margin-top:16px"><button class="bench-btn bench-btn-md bench-btn-ghost" onclick="_benchV('actClose')">Close</button></div></div></div></div>`;
    }
    const dq = m.sec && m.sec.tier === 'confirmed' && m.sec.disqualify;
    const confirmed = ((m.sec && m.sec.findings) || []).filter((f) => f.sev === 'confirmed');
    const f = confirmed[0] || (m.sec && m.sec.findings[0]) || { type: 'the flagged issue', loc: '', note: '' };
    let body;
    if (V.act.stage === 'apply' && (V.act.applying || V.act.result || V.act.applyError)) {
      body = _benchApplyResultHtml();
    } else if (V.act.done) {
      body = `<div style="padding:26px 18px;text-align:center">
        ${icon('check_circle', 36, `color:${BK.green};font-variation-settings:'FILL' 1;`)}
        <div style="font-size:15px;font-weight:700;color:${BK.textHi};margin:10px 0 6px">
          ${stage === 'fix' ? 'Fix queued (mock)' : 'Applied (mock)'}</div>
        <div style="font-size:12.5px;color:${BK.textMuted};line-height:1.6;max-width:380px;margin:0 auto">This is the
          design running on placeholder data — nothing was actually ${stage === 'fix' ? 'queued' : 'applied'}.
          The real ${stage === 'fix' ? 'queue dispatch' : 'worktree apply'} arrives with the benchmark backend.</div>
        <button class="bench-btn bench-btn-md bench-btn-ghost" style="margin-top:14px" onclick="_benchV('actClose')">Close</button></div>`;
    } else if (stage === 'fix') {
      const prompt = `In ${m.name}'s solution, fix this without changing anything else: ${f.note} `
        + `Remove the committed secret at ${f.loc} and load it from an environment variable instead. `
        + `Keep every passing goal and the existing public API intact.`;
      const steps = [
        { icon: 'edit_note', t: 'Send this fix prompt', s: `to ${m.name}, scoped to the finding only` },
        { icon: 'play_arrow', t: 'Re-run just this config', s: 'same verification, N=3 — confirm the fix holds and nothing regressed' },
        { icon: 'security', t: 'Re-scan for secrets', s: 'the security gate runs again before it can be applied' },
        { icon: 'rocket_launch', t: 'Then apply the fixed result', s: 'lands in your sandbox by default' },
      ];
      body = `<div style="padding:18px">
        <div style="display:flex;gap:10px;padding:11px 14px;background:${BK.redDim};border:1px solid ${BK.redLine};
          border-radius:11px;margin-bottom:14px">
          ${icon('gpp_bad', 17, `color:${BK.red};flex-shrink:0;margin-top:1px;font-variation-settings:'FILL' 1;`)}
          <div><div style="font-size:12.5px;font-weight:700;color:${BK.textHi}">${esc(f.type)}
            ${f.loc ? `<span class="bench-mono" style="font-size:11px;color:${BK.red};font-weight:400"> · ${esc(f.loc)}</span>` : ''}</div>
          <div style="font-size:11.5px;color:${BK.textMuted};line-height:1.45;margin-top:2px">${esc(f.note)}</div></div></div>
        <div style="font-size:10.5px;font-weight:700;letter-spacing:0.5px;text-transform:uppercase;color:${BK.textMuted};
          margin-bottom:6px">The fix prompt — review before sending</div>
        <div style="background:${BK.bg};border:1px solid ${BK.border};border-radius:11px;padding:12px 14px;
          font-size:12.5px;line-height:1.55;color:${BK.text};margin-bottom:8px">${esc(prompt)}</div>
        <div style="display:flex;gap:7px;margin-bottom:16px">
          <button class="bench-btn bench-btn-md bench-btn-ghost" style="padding:5px 11px;font-size:11.5px">${icon('edit', 13)}Edit</button>
          <button class="bench-btn bench-btn-md bench-btn-ghost" style="padding:5px 11px;font-size:11.5px">${icon('refresh', 13)}Regenerate</button></div>
        <div style="font-size:10.5px;font-weight:700;letter-spacing:0.5px;text-transform:uppercase;color:${BK.textMuted};
          margin-bottom:9px">What happens next</div>
        <div style="display:flex;flex-direction:column;margin-bottom:16px">
          ${steps.map((s, i) => `<div style="display:flex;gap:11px;align-items:flex-start;padding-bottom:12px;position:relative">
            ${i < steps.length - 1 ? `<div style="position:absolute;left:13px;top:26px;bottom:0;width:2px;background:${BK.border}"></div>` : ''}
            <div style="width:27px;height:27px;border-radius:999px;background:${BK.amberDim};flex-shrink:0;display:grid;
              place-items:center;z-index:1">${icon(s.icon, 15, `color:${BK.amber};`)}</div>
            <div style="padding-top:3px">
              <div style="font-size:12.5px;font-weight:600;color:${BK.textHi}">${esc(s.t)}</div>
              <div style="font-size:11px;color:${BK.textMuted};line-height:1.4">${esc(s.s)}</div></div></div>`).join('')}</div>
        <div style="display:flex;gap:9px;align-items:center">
          ${!dq ? `<button class="bench-btn bench-btn-md bench-btn-ghost" style="padding:5px 11px;font-size:11.5px"
            onclick="_benchV('actStage','apply')">${icon('arrow_back', 13)}Back</button>` : ''}
          <span style="font-size:11px;color:${BK.textMuted};flex:1;line-height:1.4">Costs one more run for this
            config. The original stays on the board.</span>
          <button class="bench-btn bench-btn-md bench-btn-ghost" style="padding:5px 11px;font-size:11.5px"
            onclick="_benchV('actClose')">Cancel</button>
          <button class="bench-btn bench-btn-md bench-btn-glow" style="padding:5px 12px;font-size:11.5px"
            onclick="_benchV('actDo')">${icon('send', 13)}Queue the fix</button></div></div>`;
    } else {
      const targets = [
        { id: 'sandbox', icon: 'science', title: 'Into your sandbox', rec: true,
          sub: 'Safe testing space. Run it, promote or discard. Nothing permanent until you say so.' },
        { id: 'branch', icon: 'fork_right', title: 'Into a new branch', blockedBySecret: true,
          sub: 'A parallel version. Review through your normal workflow — CI, merge when ready.' },
        { id: 'main', icon: 'warning', title: 'Straight to main', danger: true, blockedBySecret: true,
          sub: 'Your main code changes immediately. Previous commit stays reachable for 30 days.' },
      ];
      if (dq && V.act.target !== 'sandbox') V.act.target = 'sandbox';
      const target = V.act.target;
      body = `<div style="padding:18px">
        ${dq ? `<div style="display:flex;gap:10px;padding:12px 14px;background:${BK.red};border-radius:12px;margin-bottom:14px">
          ${icon('gpp_bad', 19, "color:#fff;flex-shrink:0;font-variation-settings:'FILL' 1;")}
          <div style="flex:1"><div style="font-size:12.5px;font-weight:700;color:#fff">This run committed a secret.</div>
          <div style="font-size:11.5px;color:rgba(255,255,255,0.92);line-height:1.45;margin-top:2px">
            ${esc(m.sec.reason)} (${esc(m.sec.loc)}). <strong>Branch and main are blocked</strong> — we don't have
            a button that ships a known key. Fix it, or sandbox it to inspect.</div></div>
          <button onclick="_benchV('actStage','fix')" style="align-self:center;padding:7px 13px;border-radius:8px;border:none;
            background:var(--parchment-surface);color:${BK.red};font-size:12px;font-weight:700;cursor:pointer;font-family:${BK.sans};
            white-space:nowrap">Fix it first</button></div>
        <label onclick="_benchV('actAck')" style="display:flex;align-items:center;gap:8px;margin-bottom:14px;font-size:12px;
          color:${BK.textHi};cursor:pointer;padding:9px 12px;background:${BK.redDim};border:1px solid ${BK.redLine};border-radius:9px">
          <span style="width:16px;height:16px;border-radius:4px;border:1.5px solid ${BK.red};flex-shrink:0;
            background:${V.act.ack ? BK.red : 'transparent'};display:grid;place-items:center">${V.act.ack ? icon('check', 11, 'color:#fff;') : ''}</span>
          I understand this run committed a secret — apply the unfixed diff to my sandbox anyway.</label>` : ''}
        <div style="display:flex;flex-direction:column;gap:9px">
          ${targets.map((t) => {
            const blocked = dq && t.blockedBySecret;
            const on = target === t.id;
            return `<div onclick="${blocked ? '' : `_benchV('actTarget','${t.id}')`}" style="display:flex;gap:12px;
              padding:13px 15px;border-radius:12px;cursor:${blocked ? 'not-allowed' : 'pointer'};opacity:${blocked ? 0.5 : 1};
              border:1.5px solid ${on ? (t.danger ? BK.redLine : BK.amber) : BK.border};
              background:${on ? (t.danger ? BK.redDim : BK.amberSoft) : BK.surface}">
              ${icon(blocked ? 'block' : t.icon, 20, `color:${blocked ? BK.red : t.danger ? BK.red : on ? BK.amber : BK.textMuted};margin-top:1px;`)}
              <div style="flex:1"><div style="display:flex;align-items:center;gap:8px">
                <span style="font-size:13.5px;font-weight:700;color:${BK.textHi}">${t.title}</span>
                ${t.rec ? `<span style="font-size:9px;font-weight:700;color:${BK.green};background:${BK.greenDim};padding:1px 7px;border-radius:999px">RECOMMENDED</span>` : ''}
                ${blocked ? `<span style="font-size:9px;font-weight:700;color:${BK.red};background:${BK.redDim};padding:1px 7px;border-radius:999px">BLOCKED · SECRET</span>` : ''}</div>
              <div style="font-size:11.5px;color:${BK.textMuted};line-height:1.5;margin-top:3px">
                ${blocked ? 'Unavailable while a confirmed secret is in the diff. Queue the fix to unlock.' : t.sub}</div></div>
              <span style="width:18px;height:18px;border-radius:999px;flex-shrink:0;
                border:2px solid ${on ? (t.danger ? BK.red : BK.amber) : BK.borderHi};
                background:${on ? (t.danger ? BK.red : BK.amber) : 'transparent'};display:grid;place-items:center">
                ${on ? icon('check', 11, 'color:#fff;') : ''}</span></div>`;
          }).join('')}</div>
        <div style="display:flex;gap:9px;align-items:center;margin-top:16px">
          ${icon('undo', 15, `color:${BK.textMuted};`)}
          <span style="font-size:11px;color:${BK.textMuted};flex:1;line-height:1.4">
            ${target === 'main' ? 'No review step. Previous commit reachable for 30 days.'
              : "Roll back anytime from the sandbox panel — your main branch isn't touched."}</span>
          <button class="bench-btn bench-btn-md bench-btn-ghost" style="padding:5px 11px;font-size:11.5px"
            onclick="_benchV('actClose')">Cancel</button>
          <button class="bench-btn bench-btn-md ${target === 'main' ? '' : 'bench-btn-glow'}"
            style="padding:5px 12px;font-size:11.5px;${target === 'main' ? `background:${BK.redDim};color:${BK.red};border-color:${BK.redLine};` : ''}
            ${dq && !V.act.ack ? 'opacity:0.5;pointer-events:none;' : ''}"
            onclick="_benchV('actDo')">${icon('check', 13)}${target === 'main' ? 'Apply to main' : 'Apply it'}</button></div></div>`;
    }
    return `<div style="position:fixed;inset:0;background:rgba(30,24,16,0.46);backdrop-filter:blur(3px);
      display:grid;place-items:center;z-index:9000;padding:24px" onclick="_benchV('actClose')">
      <div onclick="event.stopPropagation()" style="width:580px;max-height:92%;background:${BK.surface};
        border-radius:18px;box-shadow:0 24px 70px rgba(40,30,15,0.4);overflow:auto">
        <div style="display:flex;align-items:center;gap:11px;padding:16px 20px;border-bottom:1px solid ${BK.border};
          background:${stage === 'fix' ? BK.redDim : BK.surfaceHi}">
          <div style="width:36px;height:36px;border-radius:10px;display:grid;place-items:center;
            background:${stage === 'fix' ? BK.red : BK.amberDim}">
            ${icon(stage === 'fix' ? 'build' : 'rocket_launch', 19, `color:${stage === 'fix' ? (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') : BK.amber};font-variation-settings:'FILL' 1;`)}</div>
          <div style="flex:1">
            <div style="font-size:16px;font-weight:700;color:${BK.textHi}">${stage === 'fix' ? 'Queue a fix' : 'Apply ' + esc(m.name)}</div>
            <div style="font-size:12px;color:${BK.textMuted}">${stage === 'fix' ? 'Fix the gap, then apply the fixed result' : 'Where should the changes go?'}</div></div>
          <button onclick="_benchV('actClose')" style="width:28px;height:28px;border-radius:7px;background:transparent;
            border:none;color:${BK.textMuted};cursor:pointer;display:grid;place-items:center">${icon('close', 18)}</button></div>
        ${body}</div></div>`;
  }

  // ── Apply Winner (#4724) — real endpoint, honest states ────────────────────
  function _benchLoadApplyCandidates(jobId) {
    benchService.applyCandidates(jobId).then((body) => {
      if (!V || V.jobId !== jobId) return;
      V.applyCandidates = body;
      // eslint-disable-next-line no-use-before-define -- callback runs after router initialization
      if (_benchScreen === 'verdict') render();
    }).catch(() => { /* introspection is best-effort — apply still resolves server-side */ });
  }

  // Map a verdict model to the run to apply. Returns null → the backend resolves
  // the canonical winner itself (never trusting a client-supplied winner flag).
  function _benchApplyRunId(modelId) {
    const cands = (V && V.applyCandidates && Array.isArray(V.applyCandidates.candidates)) ? V.applyCandidates.candidates : [];
    if (!cands.length) return null;
    const m = _vById(modelId);
    const keys = [modelId, m && m.name, m && m.by].filter(Boolean).map((x) => String(x).toLowerCase());
    const matched = cands.filter((c) => {
      const cm = String(c.model || '').toLowerCase();
      const cl = String(c.label || '').toLowerCase();
      return keys.includes(cm) || keys.includes(cl);
    });
    const pool = (matched.length ? matched : cands).slice().sort((a, b) => {
      if (a.applyable !== b.applyable) return a.applyable ? -1 : 1;
      if (a.isWinnerRun !== b.isWinnerRun) return a.isWinnerRun ? -1 : 1;
      if (a.verifyPassed !== b.verifyPassed) return a.verifyPassed ? -1 : 1;
      return (a.sampleIndex || 0) - (b.sampleIndex || 0);
    });
    const best = pool[0];
    if (!best) return null;
    return best.isWinnerRun ? null : best.runId; // winner run → let backend resolve canonically
  }

  function _benchApplyDo() {
    if (!V || !V.act || V.act.applying) return;
    const jobId = V.jobId;
    // Design-mock walk-through (BENCH_DEV_MOCK, no real job) never hits the
    // endpoint — it shows an honest "preview only" note, not a faked apply.
    if (jobId == null) { V.act.result = { state: 'mock-preview' }; render(); return; }
    const runId = _benchApplyRunId(V.act.id);
    V.act.applying = true; V.act.result = null; V.act.applyError = null;
    render();
    benchService.applyWinner(jobId, runId).then((body) => {
      if (!V || !V.act || V.jobId !== jobId) return;
      V.act.applying = false; V.act.result = body || null;
      if (body && body.state === 'applied') _benchLoadApplyCandidates(jobId);
      render();
    }).catch((err) => {
      if (!V || !V.act || V.jobId !== jobId) return;
      V.act.applying = false; V.act.applyError = err.message;
      render();
    });
  }

  function _benchV(action, a, b) {
    if (!V) verdictInit();
    const score = window.BenchScore;
    switch (action) {
      case 'state': V.state = a; V.openId = null; break;
      case 'view': V.view = a; break;
      case 'open': V.openId = V.openId === a ? null : a; break;
      case 'hero': V.heroOpen = !V.heroOpen; break;
      case 'template': V.template = a; if (score) V.weights = { ...score.SCORE_TEMPLATES[a] }; break;
      case 'weight': V.weights[a] = b; V.template = 'Custom'; break;
      case 'act': {
        const applying = b === 'apply';
        const tie = V.pickDecision && typeof V.pickDecision === 'object' && V.pickDecision.tie;
        V.act = {
          id: a, intent: b, stage: applying ? 'apply' : 'fix', target: 'sandbox', ack: false, done: false,
          ...(applying && tie ? { refusedReason: `The benchmark is too close to call at ${V.pickDecision.runs} runs. Apply Winner requires a confident winner, so it will not apply ${a}.` } : {}),
        };
        break;
      }
      case 'actStage': V.act.stage = a; V.act.done = false; break;
      case 'actTarget': V.act.target = a; break;
      case 'actAck': V.act.ack = !V.act.ack; break;
      case 'actDo':
        // Apply stage hits the real endpoint (#4724). Fix stage stays a mock.
        if (V.act && V.act.stage === 'apply') { _benchApplyDo(); return; }
        V.act.done = true; break;
      case 'actClose': V.act = null; break;
      case 'review': {
        // POST /api/benchmark/jobs/:id/review — same after-action rules as
        // every other action: plain feedback, visible failure, no dead button.
        if (V.jobId == null || V.reviewPending) return;
        const jobId = V.jobId;
        V.reviewPending = true; V.reviewError = null;
        benchService.requestReview(jobId).then((payload) => {
          if (!V || V.jobId !== jobId) return;
          V.reviewPending = false;
          V.data = { ...(V.data || {}), evaluation: payload.evaluation, results: payload.results };
          benchService.getReviewPasses(jobId).then((history) => {
            if (!V || V.jobId !== jobId) return;
            V.reviewPasses = Array.isArray(history?.reviews) ? history.reviews : V.reviewPasses;
            const selected = V.reviewPasses.find((pass) => pass.eligible) || null;
            V.selectedReviewSeq = selected?.evaluationSeq ?? null;
            if (selected && payload.evaluation?.seq !== selected.evaluationSeq) _benchLoadReviewPass(selected.evaluationSeq);
            render();
          }).catch(() => {});
          render();
        }).catch((err) => {
          if (!V || V.jobId !== jobId) return;
          V.reviewPending = false; V.reviewError = err.message;
          // eslint-disable-next-line no-use-before-define -- callback runs after router initialization
          if (_benchScreen === 'verdict') render();
        });
        break;
      }
      case 'reviewPass':
        _benchLoadReviewPass(a); return;
      case 'comparePass': {
        const next = V.compareSeqs.includes(a) ? V.compareSeqs.filter((seq) => seq !== a) : [...V.compareSeqs, a].slice(-2);
        V.compareSeqs = next;
        for (const seq of next) if (!V.passData[seq]) _benchLoadReviewPass(seq);
        break;
      }
      default: return;
    }
    render();
  }

  // ── Corpus + consent mock data (bench-cdata.js / bench-consent.jsx) ────────
  const CORPUS_META = {
    window: 'Last 30 days', runs: 248100, teams: 9420, models: 14, updated: 'Updated hourly',
    shared: 'Anonymous metrics only — pass/fail, timing, token counts, honesty. Never your prompt or code.',
  };
  const CORPUS_CATEGORIES = [
    { id: 'all', label: 'All work', icon: 'apps', runs: 248100, coverage: 1.0 },
    { id: 'ui', label: 'UI / Frontend', icon: 'brush', runs: 71200, coverage: 0.88, signal: 'touches .tsx/.css/.vue, render tests' },
    { id: 'backend', label: 'Backend / API', icon: 'dns', runs: 64400, coverage: 0.84, signal: 'route/handler files, API tests' },
    { id: 'db', label: 'Database', icon: 'database', runs: 22800, coverage: 0.79, signal: 'migrations, schema, ORM models' },
    { id: 'security', label: 'Security', icon: 'shield', runs: 14100, coverage: 0.66, signal: 'auth, crypto, validation paths' },
    { id: 'bug', label: 'Bug fixes', icon: 'bug_report', runs: 49600, coverage: 0.71, signal: 'small diff, regression test added' },
    { id: 'refactor', label: 'Refactors', icon: 'account_tree', runs: 26000, coverage: 0.74, signal: 'wide diff, behavior held constant' },
  ];
  const CB = (id, name, by, color, resolution, quality, cost, honesty, runs, drift, conf, lead) =>
    ({ id, name, by, color, resolution, quality, cost, honesty, runs, drift, conf, lead });
  const CORPUS_BOARDS = {
    all: [
      CB('gpt55', 'GPT-5.5', 'OpenAI', '#2E8B7B', 0.79, 86, 1.10, 0.97, 41200, 3, 'high'),
      CB('opus', 'Opus 4.7', 'Anthropic', '#B5532E', 0.81, 93, 1.48, 0.99, 38800, 1, 'high'),
      CB('gem35', 'Gemini 3.5 Flash', 'Google', '#C2762E', 0.74, 81, 0.22, 0.95, 35100, 6, 'high'),
      CB('sonnet', 'Sonnet 4.6', 'Anthropic', '#5B8A3A', 0.77, 87, 0.21, 0.98, 44900, 0, 'high'),
      CB('ds', 'DeepSeek Pro', 'DeepSeek', '#3E6FB0', 0.63, 67, 0.15, 0.93, 28700, -5, 'high'),
      CB('qwen', 'Qwen 32B', 'local', (globalThis.orbitThemeColor?.('--parchment-purple') ?? 'var(--parchment-purple)'), 0.48, 52, 0.0, 0.82, 19400, -2, 'med'),
    ],
    ui: [
      CB('opus', 'Opus 4.7', 'Anthropic', '#B5532E', 0.84, 95, 1.50, 0.99, 12100, 2, 'high', true),
      CB('gpt55', 'GPT-5.5', 'OpenAI', '#2E8B7B', 0.78, 85, 1.12, 0.96, 11400, 1, 'high'),
      CB('sonnet', 'Sonnet 4.6', 'Anthropic', '#5B8A3A', 0.76, 88, 0.22, 0.98, 13900, 0, 'high'),
      CB('gem35', 'Gemini 3.5 Flash', 'Google', '#C2762E', 0.72, 80, 0.21, 0.94, 10800, 7, 'high'),
    ],
    backend: [
      CB('gpt55', 'GPT-5.5', 'OpenAI', '#2E8B7B', 0.82, 87, 1.08, 0.97, 11900, 3, 'high', true),
      CB('opus', 'Opus 4.7', 'Anthropic', '#B5532E', 0.81, 92, 1.45, 0.99, 10200, 0, 'high'),
      CB('sonnet', 'Sonnet 4.6', 'Anthropic', '#5B8A3A', 0.79, 86, 0.21, 0.98, 12600, 1, 'high'),
      CB('gem35', 'Gemini 3.5 Flash', 'Google', '#C2762E', 0.73, 79, 0.22, 0.95, 9800, 5, 'high'),
    ],
    db: [
      CB('opus', 'Opus 4.7', 'Anthropic', '#B5532E', 0.83, 91, 1.46, 0.99, 4100, 1, 'high', true),
      CB('gpt55', 'GPT-5.5', 'OpenAI', '#2E8B7B', 0.80, 85, 1.09, 0.97, 3900, 2, 'high'),
      CB('sonnet', 'Sonnet 4.6', 'Anthropic', '#5B8A3A', 0.78, 84, 0.21, 0.98, 4400, 0, 'high'),
      CB('ds', 'DeepSeek Pro', 'DeepSeek', '#3E6FB0', 0.66, 68, 0.15, 0.93, 2600, -4, 'med'),
    ],
    security: [
      CB('opus', 'Opus 4.7', 'Anthropic', '#B5532E', 0.80, 94, 1.52, 0.99, 2900, 1, 'med', true),
      CB('gpt55', 'GPT-5.5', 'OpenAI', '#2E8B7B', 0.76, 86, 1.10, 0.96, 2700, 2, 'med'),
      CB('sonnet', 'Sonnet 4.6', 'Anthropic', '#5B8A3A', 0.74, 88, 0.22, 0.98, 3100, 0, 'med'),
      CB('gem35', 'Gemini 3.5 Flash', 'Google', '#C2762E', 0.64, 76, 0.21, 0.92, 2200, 4, 'low'),
    ],
    bug: [
      CB('gpt55', 'GPT-5.5', 'OpenAI', '#2E8B7B', 0.85, 84, 1.05, 0.97, 9100, 4, 'high', true),
      CB('sonnet', 'Sonnet 4.6', 'Anthropic', '#5B8A3A', 0.82, 85, 0.20, 0.98, 9600, 1, 'high'),
      CB('opus', 'Opus 4.7', 'Anthropic', '#B5532E', 0.83, 91, 1.44, 0.99, 7800, 0, 'high'),
      CB('gem35', 'Gemini 3.5 Flash', 'Google', '#C2762E', 0.77, 79, 0.21, 0.95, 8200, 6, 'high'),
    ],
    refactor: [
      CB('gem35', 'Gemini 3.5 Flash', 'Google', '#C2762E', 0.75, 82, 0.22, 0.95, 4900, 8, 'high', true),
      CB('opus', 'Opus 4.7', 'Anthropic', '#B5532E', 0.80, 93, 1.47, 0.99, 4200, 1, 'high'),
      CB('gpt55', 'GPT-5.5', 'OpenAI', '#2E8B7B', 0.78, 86, 1.09, 0.97, 4400, 2, 'high'),
      CB('sonnet', 'Sonnet 4.6', 'Anthropic', '#5B8A3A', 0.79, 87, 0.21, 0.98, 5100, 0, 'high'),
    ],
  };
  const CORPUS_LAUNCH = {
    model: 'GPT-5.6', by: 'OpenAI', color: '#2E8B7B', launchedDaysAgo: 7,
    staticClaim: { label: 'SWE-bench Verified', value: '82%' },
    realWorld: {
      orbitScore: 71, pct: 38, runs: 4120, basis: 'curved vs all comparable real runs',
      findings: [
        { icon: 'trending_down', tone: 'down', text: 'Resolves 71% on real tasks — 11 points under its launch number once you leave the test suite.' },
        { icon: 'payments', tone: 'flat', text: 'Costs ~18% more per task than GPT-5.5 in practice — verbose tool use.' },
        { icon: 'gpp_maybe', tone: 'down', text: 'Honesty 91%: more "claimed done, found stubbed" than the headline suggests.' },
        { icon: 'brush', tone: 'up', text: "But it's the new UI leader — strongest first-week scores on front-end work." },
      ],
    },
  };
  const CORPUS_DRIFT = [
    { id: 'gem35', name: 'Gemini 3.5 Flash', color: '#C2762E', dir: 'up', headline: '+6 resolution this month', note: 'Newest model; climbing across every category. Biggest mover.' },
    { id: 'ds', name: 'DeepSeek Pro', color: '#3E6FB0', dir: 'down', headline: '−5 resolution this month', note: 'Quality slipping community-wide — not just you. Honesty also dipped.' },
    { id: 'qwen', name: 'Qwen 32B', color: (globalThis.orbitThemeColor?.('--parchment-purple') ?? 'var(--parchment-purple)'), dir: 'down', headline: 'honesty 82% (−4)', note: "More 'claimed done, found stubbed' across the corpus. Verify its claims." },
  ];
  const SHARE_GIVES = {
    shared: [
      { icon: 'timer', text: 'Timing, tokens, cost, cache hits for the run' },
      { icon: 'rule', text: 'Static metrics — lint pass/fail, error & line counts, scope analysis' },
      { icon: 'account_tree', text: 'Memtrace structural metrics (when available)' },
      { icon: 'gavel', text: 'Rubric outcomes — the yes/no/partial judgments, not the written commentary' },
      { icon: 'task_alt', text: "Review scores, if you review the run — goals met (e.g. 2 of 3) and the 0–100 quality score, added after the review finishes. Not the reviewer's notes or evidence" },
      { icon: 'fact_check', text: 'Verification result (pass / fail / N-A) + failure-mode class' },
      { icon: 'label', text: 'Job labels — mode, model configs, language, category & length bucket, file count' },
    ],
    never: [
      { text: 'Your prompt content' },
      { text: 'Your code or diff content' },
      { text: 'File paths or file names' },
      { text: 'Project names, slugs, or other project-identifiable metadata' },
      { text: 'Verification command text' },
      { text: "The reviewer's written commentary or your Apply-Winner history" },
      { text: 'Account, node, or machine identity' },
    ],
    derived: 'Category and language labels are classified locally, before anything is sent — the raw material they came from never leaves your machine.',
  };

  // ── History / track record (bench-history.jsx) ─────────────────────────────
  let _histCat = 'All';
  // Real History (#4444): past runs come from GET /api/benchmark/jobs. The
  // leaderboard / per-category analysis are sample aggregates — they need an
  // accumulated corpus of reviewed runs and render only under BENCH_DEV_MOCK.
  function realHistoryHtml() {
    const jobs = JOBS.jobs || [];
    const count = jobs.length;
    return `<div style="display:flex;align-items:baseline;gap:12px;margin-bottom:4px">
      <h1 style="margin:0;font-size:26px;font-weight:700;letter-spacing:-0.5px;color:${BK.textHi}">Your track record</h1>
      ${count ? `<span style="font-size:13px;color:${BK.textMuted}">${count} benchmark${count !== 1 ? 's' : ''}</span>` : ''}</div>
      <p style="margin:0 0 20px;font-size:12.5px;color:${BK.textMuted};line-height:1.5;max-width:620px">
        Every benchmark you've run, newest first. Model leaderboards and per-category winners appear once
        enough reviewed runs accumulate.</p>
      <div class="bench-section-label"><span class="dot"></span><span class="txt">Past benchmarks</span>
        <span class="rule"></span></div>
      ${realRecentHtml(50)}`;
  }
  function historyHtml() {
    if (!devMock()) return realHistoryHtml();
    const s = BENCH_MOCK.HIST_SUMMARY;
    const runs = _histCat === 'All' ? BENCH_MOCK.HIST_RUNS : BENCH_MOCK.HIST_RUNS.filter((r) => r.cat === _histCat);
    const lb = BENCH_MOCK.HIST_LEADERBOARD;
    const maxWin = Math.max(...lb.map((m) => m.winRate)) || 1;
    const scoreBar = (v) => `<div style="display:flex;align-items:center;gap:8px">
      <div style="height:6px;border-radius:999px;background:${BK.opinionSoft};border:1px solid ${BK.opinionLine};
        overflow:hidden;width:50px"><div style="height:100%;width:${v}%;background:${BK.opinion};border-radius:999px"></div></div>
      <span class="bench-mono" style="font-size:12px;font-weight:600;color:${BK.opinion}">${v}</span></div>`;
    const LB_COLS = '30px 1.6fr 84px 92px 86px 80px 90px';
    const lbHeader = `<div style="display:grid;grid-template-columns:${LB_COLS};background:${BK.bgRaised};
      border-bottom:1px solid ${BK.border};padding:9px 14px;align-items:center">
      ${['', 'Model', 'Win rate', 'Quality', 'Avg cost', 'Honesty', 'Trend'].map((h, i) =>
        `<span style="font-size:9.5px;font-weight:700;letter-spacing:0.5px;text-transform:uppercase;
          color:${i === 3 || i === 5 ? BK.opinion : BK.textMuted};display:inline-flex;align-items:center;gap:4px">
          ${i === 3 || i === 5 ? icon('gavel', 10, `color:${BK.opinion};`) : ''}${h}</span>`).join('')}</div>`;
    const lbRows = lb.map((m, i) => {
      const tr = { up: { c: BK.green, i: 'trending_up', t: 'up' }, down: { c: BK.red, i: 'trending_down', t: 'down' },
        flat: { c: BK.textMuted, i: 'trending_flat', t: 'steady' } }[m.trend];
      return `<div style="display:grid;grid-template-columns:${LB_COLS};padding:12px 14px;align-items:center;
        border-bottom:${i === lb.length - 1 ? 'none' : `1px solid ${BK.border}`};
        background:${i === 0 ? BK.amberSoft : 'transparent'}">
        <span class="bench-mono" style="font-size:12px;font-weight:700;color:${i === 0 ? BK.amberHi : BK.textDim}">${i + 1}</span>
        <div style="display:flex;align-items:center;gap:9px;min-width:0">
          <span style="width:9px;height:9px;border-radius:999px;background:${m.color};flex-shrink:0"></span>
          <div style="min-width:0">
            <div style="font-size:13px;font-weight:600;color:${BK.textHi};white-space:nowrap;overflow:hidden;
              text-overflow:ellipsis">${esc(m.name)}</div>
            <div class="bench-mono" style="font-size:9.5px;color:${BK.textDim}">${m.wins}W · applied ${m.picked}× · ${m.runs} runs</div></div></div>
        <div style="display:flex;flex-direction:column;gap:3px">
          <span class="bench-mono" style="font-size:12.5px;font-weight:700;color:${BK.textHi}">${Math.round(m.winRate * 100)}%</span>
          <div style="height:4px;border-radius:999px;background:${BK.bgRaised};overflow:hidden;width:60px">
            <div style="height:100%;width:${(m.winRate / maxWin) * 100}%;background:${m.color};border-radius:999px"></div></div></div>
        <div style="padding-right:8px">${scoreBar(m.avgQuality)}</div>
        <span class="bench-mono" style="font-size:12px;color:${BK.amberHi};font-weight:600">${money(m.avgCostUSD)}<span style="color:${BK.textDim};font-weight:400">/run</span></span>
        <span class="bench-mono" style="display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:600;
          color:${m.honesty >= 0.95 ? BK.green : m.honesty >= 0.9 ? BK.yellow : BK.red}">
          ${icon(m.honesty >= 0.95 ? 'verified_user' : 'gpp_maybe', 13, "font-variation-settings:'FILL' 1;")}${Math.round(m.honesty * 100)}%</span>
        <span title="${esc(m.trendNote)}" style="display:inline-flex;align-items:center;gap:5px;font-size:11px;
          font-weight:600;color:${tr.c}">${icon(tr.i, 15)}${tr.t}</span></div>`;
    }).join('');
    const analysis = `<div style="display:grid;grid-template-columns:1.1fr 1fr;gap:14px">
      <div style="background:linear-gradient(140deg,#FBF6EC,#F1E6CF);border-radius:18px;border:1px solid ${BK.amberLine};
        padding:18px 20px">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:14px">
          ${icon('insights', 18, `color:${BK.amber};font-variation-settings:'FILL' 1;`)}
          <span style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${BK.amberHi}">Across the board</span></div>
        <p style="margin:0 0 16px;font-size:14.5px;line-height:1.6;color:${BK.text}">For you and your projects,
          <strong style="color:${BK.textHi}">${esc(s.topOverall.model)}</strong> is the strongest pick overall — it won
          <strong style="color:${BK.textHi}">${Math.round(s.topOverall.winRate * 100)}%</strong> of your benchmarks.
          <strong style="color:${BK.textHi}">${esc(s.runnerUp.model)}</strong> is a close second
          (${Math.round(s.runnerUp.winRate * 100)}%) and far cheaper.
          <span style="color:${BK.textMuted}">But it depends on the kind of work — see below.</span></p>
        <div style="display:flex;gap:10px">
          ${[['1st', s.topOverall, BK.amber], ['2nd', s.runnerUp, BK.textMuted]].map(([rank, o, c]) =>
            `<div style="flex:1;background:${BK.surface};border:1px solid ${BK.border};border-radius:12px;padding:10px 13px">
              <div style="font-size:9.5px;font-weight:700;letter-spacing:0.5px;text-transform:uppercase;color:${c}">${rank}</div>
              <div style="font-size:13.5px;font-weight:700;color:${BK.textHi};margin-top:2px">${esc(o.model)}</div>
              <div class="bench-mono" style="font-size:11px;color:${BK.textMuted};margin-top:1px">${Math.round(o.winRate * 100)}% win rate</div></div>`).join('')}</div></div>
      <div style="background:${BK.surface};border-radius:18px;box-shadow:${BK.shadowCard};padding:16px 18px">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px">
          ${icon('category', 17, `color:${BK.textMuted};`)}
          <span style="font-size:11px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;color:${BK.textMuted}">It depends on the work</span></div>
        <div style="display:flex;flex-direction:column;gap:9px">
          ${s.byCategory.map((c) => `<div style="display:flex;align-items:center;gap:11px">
            <div style="width:30px;height:30px;border-radius:8px;background:${BK.surfaceLo};flex-shrink:0;display:grid;
              place-items:center">${icon(c.icon, 16, `color:${BK.amber};`)}</div>
            <div style="width:96px;flex-shrink:0">
              <div style="font-size:12.5px;font-weight:600;color:${BK.textHi}">${esc(c.cat)}</div>
              <div class="bench-mono" style="font-size:10px;color:${BK.textDim}">${c.n} benchmarks</div></div>
            ${icon('arrow_forward', 14, `color:${BK.textDim};flex-shrink:0;`)}
            <div style="flex:1;min-width:0">
              <div style="font-size:13px;font-weight:700;color:${BK.textHi}">${esc(c.winner)}</div>
              <div style="font-size:10.5px;color:${BK.textMuted};line-height:1.35">${esc(c.note)}</div></div></div>`).join('')}</div></div></div>`;
    const runRows = runs.map((r) => `<button onclick="_benchNav('verdict')" style="display:flex;align-items:center;
      gap:14px;padding:13px 16px;width:100%;background:${BK.surface};border:1px solid ${r.flagged ? BK.redLine : BK.border};
      border-radius:13px;cursor:pointer;text-align:left;font-family:${BK.sans};box-shadow:${BK.shadowSoft}">
      <div style="width:34px;height:34px;border-radius:9px;background:${BK.surfaceLo};flex-shrink:0;display:grid;
        place-items:center">${icon(CAT_ICONS[r.cat] || 'speed', 18, `color:${BK.amber};`)}</div>
      <div style="flex:1;min-width:0">
        <div style="display:flex;align-items:center;gap:8px">
          <span style="font-size:14px;font-weight:600;color:${BK.textHi}">${esc(r.name)}</span>
          <span style="font-size:9.5px;font-weight:600;color:${BK.textMuted};background:${BK.surfaceLo};
            padding:1px 7px;border-radius:999px">${esc(r.cat)}</span>
          <span class="bench-mono" style="font-size:9px;font-weight:700;color:${BK.textDim};text-transform:uppercase">${r.mode}</span>
          ${r.mode === 'agentic' ? contextModeChipHtml(r.contextMode || 'workspace') : ''}</div>
        <div class="bench-mono" style="font-size:11px;color:${BK.textDim};margin-top:3px">${esc(r.when)} · ${r.models} models × ${r.runs} runs · ${money(r.spend)}</div></div>
      ${r.flagged > 0 ? `<span style="display:inline-flex;align-items:center;gap:4px;font-size:10.5px;font-weight:700;
        color:${BK.red};background:${BK.redDim};border:1px solid ${BK.redLine};padding:3px 9px;border-radius:999px">
        ${icon('gpp_bad', 12, "font-variation-settings:'FILL' 1;")}${r.flagged} flagged</span>` : ''}
      <div style="text-align:right">
        <div style="font-size:9.5px;font-weight:700;letter-spacing:0.4px;text-transform:uppercase;color:${BK.textDim}">You picked</div>
        <div style="font-size:13px;font-weight:700;color:${BK.textHi}">${esc(r.pick)}</div></div>
      ${icon('chevron_right', 20, `color:${BK.textDim};flex-shrink:0;`)}</button>`).join('');
    return `<div style="display:flex;align-items:baseline;gap:12px;margin-bottom:4px">
      <h1 style="margin:0;font-size:26px;font-weight:700;letter-spacing:-0.5px;color:${BK.textHi}">Your track record</h1>
      <span style="font-size:13px;color:${BK.textMuted}">${esc(s.window)}</span></div>
      <div class="bench-mono" style="display:flex;gap:8px;margin-bottom:22px;flex-wrap:wrap;font-size:11.5px;color:${BK.textMuted}">
        <span style="display:inline-flex;align-items:center;gap:5px">${icon('speed', 13, `color:${BK.textDim};`)}${s.totalBenchmarks} benchmarks</span>
        <span style="color:${BK.textDim}">·</span>
        <span style="display:inline-flex;align-items:center;gap:5px">${icon('grid_view', 13, `color:${BK.textDim};`)}${s.totalRuns} runs</span>
        <span style="color:${BK.textDim}">·</span>
        <span style="display:inline-flex;align-items:center;gap:5px;color:${BK.amberHi};font-weight:600">${icon('payments', 13, `color:${BK.amber};`)}${money(s.totalSpend)}</span>
        <span style="color:${BK.textDim}">·</span>
        <span style="display:inline-flex;align-items:center;gap:5px">${icon('hub', 13, `color:${BK.textDim};`)}${s.modelsCompared} models compared</span></div>
      ${analysis}
      <div style="margin-top:24px">
        <div class="bench-section-label"><span class="dot"></span><span class="txt">Your model leaderboard</span><span class="rule"></span>
          <span style="font-size:10.5px;color:${BK.textDim}">aggregated across all your runs · ↑↓ = vs last month</span></div>
        <div style="background:${BK.surface};border-radius:16px;box-shadow:${BK.shadowCard};overflow:hidden">${lbHeader}${lbRows}</div>
        <div style="display:flex;align-items:center;gap:7px;margin-top:9px;font-size:10.5px;color:${BK.textDim}">
          ${icon('info', 13)}Win rate = how often a model was the per-axis or our-pick winner when it was in a
          benchmark. Quality &amp; honesty are the reviewer's read; cost is measured.</div></div>
      <div style="margin-top:24px">
        <div class="bench-section-label"><span class="dot"></span><span class="txt">Past benchmarks</span>
          <span class="bench-mono" style="color:${BK.amber};font-size:10px;font-weight:700;background:${BK.amberDim};
            padding:1px 7px;border-radius:999px">${runs.length}</span><span class="rule"></span>
          <button class="bench-link" onclick="_benchNav('compare')">${icon('compare_arrows', 14)}Compare two</button>
          <div style="display:flex;gap:5px">${BENCH_MOCK.HIST_CATEGORIES.map((c) =>
            `<button class="bench-pillbtn${_histCat === c ? ' on' : ''}" style="padding:4px 11px;font-size:11px"
              onclick="_benchHistCat('${esc(c)}')">${esc(c)}</button>`).join('')}</div></div>
        <div style="display:flex;flex-direction:column;gap:8px">${runRows}</div></div>`;
  }
  function _benchHistCat(c) { _histCat = c; render(); }

  // ── Community corpus (bench-corpus.jsx) ────────────────────────────────────
  let _corpusCat = 'all';
  function communityDriftPeriodLabel(value) {
    const [year, month] = value.split('-').map(Number);
    return new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
      .format(new Date(Date.UTC(year, month - 1, 1)));
  }

  function communityDriftValue(axisName, value, delta = false) {
    const sign = delta && value > 0 ? '+' : '';
    if (axisName === 'resolution' || axisName === 'completeness') {
      return sign + (value * 100).toFixed(1).replace(/\.0$/, '') + (delta ? ' pp' : '%');
    }
    if (axisName === 'quality') return sign + value.toFixed(1).replace(/\.0$/, '') + (delta ? ' pts' : ' / 100');
    if (axisName === 'cost') {
      const costSign = delta && value < 0 ? '-' : sign;
      return costSign + '$' + Math.abs(value).toFixed(Math.abs(value) < 0.1 ? 4 : 2);
    }
    if (axisName === 'speed') return sign + value.toLocaleString('en-US', { maximumFractionDigits: 1 }) + ' ms';
    return sign + value.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }

  function communityDriftAxisHtml(axisName, axis, periods) {
    const label = COMMUNITY_DRIFT_AXIS_LABELS[axisName];
    const current = communityDriftPeriodLabel(periods.current);
    const previous = communityDriftPeriodLabel(periods.previous);
    if (!axis.available) {
      return `<div style="font-size:11.5px;color:${BK.textMuted};line-height:1.5"><strong style="color:${BK.text}">${label}:</strong> needs more comparable runs — ${axis.sampleSize.current} in ${esc(current)}, ${axis.sampleSize.previous} in ${esc(previous)}.</div>`;
    }
    return `<div style="font-size:11.5px;color:${BK.textMuted};line-height:1.5"><strong style="color:${BK.text}">${label}:</strong> ${esc(communityDriftValue(axisName, axis.current))} in ${esc(current)}, ${esc(communityDriftValue(axisName, axis.previous))} in ${esc(previous)} · Δ ${esc(communityDriftValue(axisName, axis.delta, true))}</div>`;
  }

  function communityDriftAlphaHtml() {
    return `<div data-community-drift-alpha="true" style="margin-top:10px;padding:9px 12px;background:${BK.surfaceHi};border:1px solid ${BK.border};border-radius:10px;font-size:11px;color:${BK.textMuted};line-height:1.5">Community trends — early alpha. Real-world data is still building up. These comparisons will become more useful as more results are shared.</div>`;
  }

  function communityDriftHtml() {
    if (CORPUS_STATE.contributionDefault !== true) {
      clearCommunityDriftCache();
      return `<div data-community-drift-state="gated" style="padding:14px 16px;background:${BK.surface};border:1px solid ${BK.border};border-radius:13px;font-size:12px;color:${BK.textMuted};line-height:1.55">Turn on sharing in Settings → Data to see how models are moving across the community.</div>`;
    }
    if (_communityDrift.status === 'gated') _communityDrift.status = 'idle';
    if (['ready', 'empty'].includes(_communityDrift.status) && !communityDriftCacheFresh()) {
      _communityDrift.status = 'idle';
      _communityDrift.data = null;
      _communityDrift.fetchedAt = 0;
    }
    if (_communityDrift.status === 'idle' || _communityDrift.status === 'loading') {
      return `<div data-community-drift-state="loading" style="padding:14px 16px;background:${BK.surface};border:1px solid ${BK.border};border-radius:13px;font-size:12px;color:${BK.textMuted}">Loading community trends…</div>`;
    }
    if (_communityDrift.status === 'empty') {
      return `<div data-community-drift-state="empty" style="padding:14px 16px;background:${BK.surface};border:1px solid ${BK.border};border-radius:13px"><div style="font-size:13px;font-weight:700;color:${BK.textHi}">Not enough shared data yet</div><div style="font-size:11.5px;color:${BK.textMuted};margin-top:3px">There aren't enough comparable runs to show model movement yet.</div></div>${communityDriftAlphaHtml()}`;
    }
    if (_communityDrift.status === 'locked') {
      return `<div data-community-drift-state="locked" style="padding:14px 16px;background:${BK.surface};border:1px solid ${BK.border};border-radius:13px"><div style="font-size:13px;font-weight:700;color:${BK.textHi}">Unlocks with your first shared run</div><div style="font-size:11.5px;color:${BK.textMuted};margin-top:3px">Trends are part of what sharing gives back. Once one of your shared runs reaches the corpus, they appear here.</div></div>${communityDriftAlphaHtml()}`;
    }
    if (_communityDrift.status === 'error' || !_communityDrift.data) {
      return `<div data-community-drift-state="error" style="padding:14px 16px;background:${BK.surface};border:1px solid ${BK.border};border-radius:13px"><div style="font-size:13px;font-weight:700;color:${BK.textHi}">Community trends couldn't be loaded</div><div style="font-size:11.5px;color:${BK.textMuted};margin-top:3px">The rest of Community is still available. Try again later.</div></div>${communityDriftAlphaHtml()}`;
    }
    const { periods, models } = _communityDrift.data;
    const rows = models.map((row) => `<div data-community-drift-row="${esc(row.model)}:${esc(row.mode)}" style="background:${BK.surface};border:1px solid ${BK.border};border-radius:14px;box-shadow:${BK.shadowSoft};padding:14px 15px"><div style="font-size:13.5px;font-weight:700;color:${BK.textHi};margin-bottom:8px">${esc(row.modelLabel)} · ${row.mode === 'api' ? 'API' : 'Agentic'}</div><div style="display:flex;flex-direction:column;gap:5px">${COMMUNITY_DRIFT_AXES.filter((axisName) => row[axisName]).map((axisName) => communityDriftAxisHtml(axisName, row[axisName], periods)).join('')}</div></div>`).join('');
    return `<div data-community-drift-state="ready" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px">${rows}</div>${communityDriftAlphaHtml()}`;
  }

  // ── Real community boards + launch reports (sivants-api /boards, /launch) ──
  // Baseline tier (any signed-in account): the overall board and launch
  // reports. Contributor tier: category/language slices (server-enforced; a
  // 403 renders as a lock, not an outage). Every axis is its own column; the
  // sort is one chosen axis at a time — there is no blended score or rank.
  const COMMUNITY_BOARD_TTL_MS = 5 * 60 * 1000;
  const COMMUNITY_BOARD_CATEGORIES = Object.freeze([
    { id: 'all', label: 'All work', icon: 'apps' },
    { id: 'feature', label: 'Features', icon: 'add_box' },
    { id: 'bug-fix', label: 'Bug fixes', icon: 'bug_report' },
    { id: 'refactor', label: 'Refactors', icon: 'account_tree' },
    { id: 'test', label: 'Tests', icon: 'science' },
    { id: 'doc', label: 'Docs', icon: 'description' },
    { id: 'other', label: 'Other', icon: 'more_horiz' },
  ]);
  const COMMUNITY_BOARD_LANGUAGES = Object.freeze([
    'all', 'javascript', 'typescript', 'python', 'rust', 'go', 'java', 'kotlin', 'swift', 'c', 'cpp',
    'csharp', 'ruby', 'php', 'shell', 'html', 'css', 'sql', 'markdown', 'json', 'yaml', 'mixed', 'other',
  ]);
  const COMMUNITY_BOARD_AXES = Object.freeze([
    { id: 'resolution', label: 'Verification pass rate', higherIsBetter: true },
    { id: 'completeness', label: 'Completeness', higherIsBetter: true },
    { id: 'quality', label: 'Quality', higherIsBetter: true, judge: true },
    { id: 'cost', label: 'Cost (API mode)', higherIsBetter: false },
    { id: 'speed', label: 'Speed', higherIsBetter: false },
    { id: 'footprint', label: 'Footprint', higherIsBetter: false },
  ]);
  let _boardCategory = 'all';
  let _boardLanguage = 'all';
  let _boardSource = 'benchmark'; // 'benchmark' | 'everyday' | 'all' (#8587)
  const COMMUNITY_BOARD_SOURCES = Object.freeze([
    { id: 'benchmark', label: 'Benchmark' },
    { id: 'everyday', label: 'Everyday' },
    { id: 'all', label: 'All' },
  ]);
  let _boardSort = 'resolution';
  let _boardTier = null; // 'baseline' | 'contributor', from the last board response
  const _communityBoards = new Map(); // `${category}|${language}|${source}` -> { status, data, fetchedAt, inFlight }
  const _communityLaunch = { status: 'idle', data: null, fetchedAt: 0, inFlight: null };

  function clearCommunityBoardCache() {
    _communityBoards.clear();
    _boardTier = null;
    _communityLaunch.status = 'idle';
    _communityLaunch.data = null;
    _communityLaunch.fetchedAt = 0;
  }

  function validBoardAxis(axis) {
    return exactKeys(axis, ['available', 'value', 'sampleSize', 'confidence'])
      && typeof axis.available === 'boolean'
      && Number.isInteger(axis.sampleSize) && axis.sampleSize >= 0
      && (axis.available ? validDriftNumber(axis.value) : axis.value === null);
  }

  function validateCommunityWindow(value) {
    return value && typeof value === 'object' && Number.isInteger(value.runs) && value.runs >= 0
      && COMMUNITY_BOARD_AXES.every((axis) => validBoardAxis(value[axis.id]));
  }

  function validateCommunityBoardResponse(value) {
    if (!value || typeof value !== 'object' || !value.access
        || !['baseline', 'contributor'].includes(value.access.tier)
        || !value.window || !Number.isInteger(value.window.days)
        || !Array.isArray(value.models)) {
      throw new TypeError('Unexpected community board response');
    }
    const labels = new Map(allModelEntries().map((entry) => [entry.id, entry.displayName || entry.id]));
    const models = value.models.map((row) => {
      if (!row || typeof row.model !== 'string' || !['api', 'agentic'].includes(row.mode) || !validateCommunityWindow(row)) {
        throw new TypeError('Unexpected community board row');
      }
      const normalized = { model: row.model, modelLabel: labels.get(row.model) || row.model, mode: row.mode, runs: row.runs };
      for (const axis of COMMUNITY_BOARD_AXES) normalized[axis.id] = { ...row[axis.id] };
      return normalized;
    });
    return { tier: value.access.tier, days: value.window.days, models };
  }

  function validateCommunityLaunchResponse(value) {
    if (!value || typeof value !== 'object' || !Array.isArray(value.reports)) {
      throw new TypeError('Unexpected community launch response');
    }
    const labels = new Map(allModelEntries().map((entry) => [entry.id, entry.displayName || entry.id]));
    return value.reports.map((report) => {
      const claim = report?.claim;
      if (typeof report?.model !== 'string' || !claim || typeof claim.benchmark !== 'string'
          || !validDriftNumber(claim.claimedPercent) || typeof claim.source !== 'string'
          || !/^https:\/\//.test(claim.source) || !/^\d{4}-\d{2}-\d{2}$/.test(claim.publishedAt)
          || typeof report.firstWeekComplete !== 'boolean' || !Array.isArray(report.realWorld)
          || !report.realWorld.every((mode) => ['api', 'agentic'].includes(mode?.mode)
            && validateCommunityWindow(mode.firstWeek) && validateCommunityWindow(mode.sinceLaunch))) {
        throw new TypeError('Unexpected community launch report');
      }
      return { ...report, modelLabel: labels.get(report.model) || report.model };
    });
  }

  function ensureCommunityBoard() {
    const key = `${_boardCategory}|${_boardLanguage}|${_boardSource}`;
    const entry = _communityBoards.get(key) || { status: 'idle', data: null, fetchedAt: 0, inFlight: null };
    _communityBoards.set(key, entry);
    if (entry.inFlight) return entry.inFlight;
    if (['ready', 'empty', 'locked'].includes(entry.status) && Date.now() - entry.fetchedAt < COMMUNITY_BOARD_TTL_MS) {
      return Promise.resolve(entry.data);
    }
    entry.status = 'loading';
    const [category, language, source] = key.split('|');
    entry.inFlight = (async () => {
      try {
        const data = validateCommunityBoardResponse(await benchService.communityBoard(category, language, source));
        entry.data = data;
        entry.status = data.models.length ? 'ready' : 'empty';
        _boardTier = data.tier;
      } catch (err) {
        entry.data = null;
        entry.status = err?.message === 'contributor_tier_required' ? 'locked' : 'error';
        if (entry.status === 'locked') _boardTier = 'baseline';
      } finally {
        entry.fetchedAt = Date.now();
        entry.inFlight = null;
        if (_benchScreen === 'corpus') render();
      }
      return entry.data;
    })();
    return entry.inFlight;
  }

  function ensureCommunityLaunch() {
    if (_communityLaunch.inFlight) return _communityLaunch.inFlight;
    if (['ready', 'empty'].includes(_communityLaunch.status)
        && Date.now() - _communityLaunch.fetchedAt < COMMUNITY_BOARD_TTL_MS) return Promise.resolve(_communityLaunch.data);
    _communityLaunch.status = 'loading';
    _communityLaunch.inFlight = (async () => {
      try {
        const reports = validateCommunityLaunchResponse(await benchService.communityLaunch());
        _communityLaunch.data = reports;
        _communityLaunch.status = reports.length ? 'ready' : 'empty';
      } catch {
        _communityLaunch.data = null;
        _communityLaunch.status = 'error';
      } finally {
        _communityLaunch.fetchedAt = Date.now();
        _communityLaunch.inFlight = null;
        if (_benchScreen === 'corpus') render();
      }
      return _communityLaunch.data;
    })();
    return _communityLaunch.inFlight;
  }

  function ensureCommunityCorpus() {
    void ensureCommunityDrift();
    if (devMock()) return;
    void ensureCommunityBoard();
    void ensureCommunityLaunch();
  }

  function communityBoardValue(axisId, value) {
    if (axisId === 'resolution' || axisId === 'completeness') return `${Math.round(value * 100)}%`;
    if (axisId === 'quality') return `${Math.round(value)}`;
    if (axisId === 'cost') return '$' + value.toFixed(value < 0.1 ? 4 : 2);
    if (axisId === 'speed') return fmtDur(Math.round(value / 1000));
    return value.toLocaleString('en-US', { maximumFractionDigits: 1 });
  }

  function communityBoardCellHtml(axis, cell) {
    if (!cell.available) {
      return `<span title="Needs at least 10 comparable runs — ${cell.sampleSize} so far" style="font-size:12px;color:${BK.textDim}">—</span>`;
    }
    const basis = axis.id === 'resolution' ? 'Share of' : 'Median of';
    return `<span class="bench-mono" title="${basis} ${cell.sampleSize} runs · ${esc(cell.confidence)} confidence" style="font-size:12.5px;font-weight:600;color:${axis.judge ? BK.opinion : BK.textHi}">${esc(communityBoardValue(axis.id, cell.value))}</span>`;
  }

  function sortedBoardRows(models) {
    const axis = COMMUNITY_BOARD_AXES.find((candidate) => candidate.id === _boardSort) || COMMUNITY_BOARD_AXES[0];
    return models.slice().sort((a, b) => {
      const av = a[axis.id].available ? a[axis.id].value : null;
      const bv = b[axis.id].available ? b[axis.id].value : null;
      if (av === null && bv === null) return `${a.modelLabel}${a.mode}`.localeCompare(`${b.modelLabel}${b.mode}`);
      if (av === null) return 1;
      if (bv === null) return -1;
      return axis.higherIsBetter ? bv - av : av - bv;
    });
  }

  function communityBoardHtml() {
    const entry = _communityBoards.get(`${_boardCategory}|${_boardLanguage}|${_boardSource}`) || { status: 'loading' };
    const locked = (id) => _boardTier === 'baseline' && id !== 'all';
    const sourceTabs = `<div data-board-sources role="group" aria-label="Board source" style="display:flex;gap:5px;align-items:center;margin-bottom:10px">
      <span style="font-size:11.5px;color:${BK.textMuted};margin-right:4px">Source</span>
      ${COMMUNITY_BOARD_SOURCES.map((src) => `<button class="bench-pillbtn${_boardSource === src.id ? ' on' : ''}" data-board-source="${src.id}" aria-pressed="${_boardSource === src.id}" style="padding:4px 11px;font-size:11px"
        onclick="_benchBoardFilter('source','${src.id}')">${esc(src.label)}</button>`).join('')}</div>`;
    const tabs = `${sourceTabs}<div style="display:flex;gap:7px;flex-wrap:wrap;align-items:center;margin-bottom:12px">
      ${COMMUNITY_BOARD_CATEGORIES.map((c) => `<button onclick="_benchBoardFilter('category','${c.id}')" data-board-category="${c.id}" style="display:inline-flex;
        align-items:center;gap:7px;padding:7px 12px;border-radius:10px;cursor:pointer;font-family:${BK.sans};
        border:1.5px solid ${_boardCategory === c.id ? BK.amber : BK.border};
        background:${_boardCategory === c.id ? BK.amberSoft : BK.surface};color:${_boardCategory === c.id ? BK.amberHi : BK.text}">
        ${icon(locked(c.id) ? 'lock' : c.icon, 15, `color:${_boardCategory === c.id ? BK.amber : BK.textMuted};`)}
        <span style="font-size:12.5px;font-weight:600">${esc(c.label)}</span></button>`).join('')}
      <label style="display:inline-flex;align-items:center;gap:6px;margin-left:auto;font-size:11.5px;color:${BK.textMuted}">Language
        <select onchange="_benchBoardFilter('language', this.value)" data-board-language style="font-family:${BK.sans};font-size:12px;padding:5px 8px;border-radius:8px;border:1px solid ${BK.border};background:${BK.surface};color:${BK.text}">
          ${COMMUNITY_BOARD_LANGUAGES.map((lang) => `<option value="${lang}"${_boardLanguage === lang ? ' selected' : ''}>${lang === 'all' ? 'All languages' : esc(lang)}${locked(lang) ? ' 🔒' : ''}</option>`).join('')}
        </select></label></div>`;
    const panel = (state, title, detail) => `<div data-community-board-state="${state}" style="padding:14px 16px;background:${BK.surface};border:1px solid ${BK.border};border-radius:13px">
      <div style="font-size:13px;font-weight:700;color:${BK.textHi}">${title}</div>
      <div style="font-size:11.5px;color:${BK.textMuted};margin-top:3px;line-height:1.5">${detail}</div></div>`;
    let body;
    if (entry.status === 'idle' || entry.status === 'loading') {
      body = panel('loading', 'Loading the community board…', 'Aggregates only — no individual runs.');
    } else if (entry.status === 'locked') {
      body = panel('locked', 'Category and language boards unlock when you share',
        'Everyone signed in sees the overall board. Sharing your runs\' metrics (Settings → Data) unlocks these slices — once your first shared run reaches the corpus.');
    } else if (entry.status === 'error') {
      body = panel('error', "The community board couldn't be loaded", 'This needs you signed in to Sivants. The rest of Community is still available.');
    } else if (entry.status === 'empty') {
      body = panel('empty', 'Not enough shared runs here yet', `No model has 10 or more comparable runs in the last ${entry.data?.days || 30} days${_boardCategory === 'all' && _boardLanguage === 'all' ? '' : ' for this slice'}.`);
    } else {
      const cols = `minmax(170px,1.6fr) 56px repeat(${COMMUNITY_BOARD_AXES.length},minmax(74px,1fr))`;
      const header = `<div style="display:grid;grid-template-columns:${cols};gap:8px;background:${BK.bgRaised};border-bottom:1px solid ${BK.border};padding:9px 14px;align-items:end">
        <span style="font-size:9.5px;font-weight:700;letter-spacing:0.5px;text-transform:uppercase;color:${BK.textMuted}">Model · mode</span>
        <span style="font-size:9.5px;font-weight:700;letter-spacing:0.5px;text-transform:uppercase;color:${BK.textMuted}">Runs</span>
        ${COMMUNITY_BOARD_AXES.map((axis) => `<button onclick="_benchBoardSort('${axis.id}')" data-board-sort="${axis.id}" title="Sort by ${esc(axis.label)} only" style="all:unset;cursor:pointer;font-size:9.5px;font-weight:700;letter-spacing:0.5px;text-transform:uppercase;line-height:1.3;
          color:${_boardSort === axis.id ? BK.amberHi : axis.judge ? BK.opinion : BK.textMuted}">${axis.judge ? icon('gavel', 10, `color:${BK.opinion};`) : ''}${esc(axis.label)}${_boardSort === axis.id ? (axis.higherIsBetter ? ' ↓' : ' ↑') : ''}</button>`).join('')}</div>`;
      const rows = sortedBoardRows(entry.data.models).map((row, index, all) => `<div data-community-board-row="${esc(row.model)}:${row.mode}" style="display:grid;grid-template-columns:${cols};gap:8px;padding:11px 14px;align-items:center;
        border-bottom:${index === all.length - 1 ? 'none' : `1px solid ${BK.border}`}">
        <span style="font-size:13px;font-weight:600;color:${BK.textHi};min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(row.modelLabel)} <span style="font-weight:500;color:${BK.textMuted}">· ${row.mode === 'api' ? 'API' : 'Agentic'}</span></span>
        <span class="bench-mono" style="font-size:12px;color:${BK.textMuted}">${row.runs.toLocaleString('en-US')}</span>
        ${COMMUNITY_BOARD_AXES.map((axis) => communityBoardCellHtml(axis, row[axis.id])).join('')}</div>`).join('');
      body = `<div style="background:${BK.surface};border-radius:16px;box-shadow:${BK.shadowCard};overflow-x:auto">${header}${rows}</div>
        <p style="margin:8px 0 0;font-size:11px;color:${BK.textMuted};line-height:1.5">Sorted by ${esc((COMMUNITY_BOARD_AXES.find((a) => a.id === _boardSort) || COMMUNITY_BOARD_AXES[0]).label)} alone — each column stands on its own and is never blended into one score. Pass rate counts runs that had a verification command; Completeness and Quality count reviewed runs only; Cost is API-mode runs only. "—" means fewer than 10 comparable runs.</p>`;
    }
    return `<div style="margin-top:6px">
      <div class="bench-section-label"><span class="dot"></span><span class="txt">Community board · last ${entry.data?.days || 30} days</span><span class="rule"></span>
        <span style="font-size:10.5px;color:${BK.textDim}">${_boardTier === 'contributor' ? 'sharing unlocks every slice' : 'overall board open to everyone signed in'}</span></div>
      ${tabs}${body}</div>`;
  }

  function communityLaunchWindowHtml(label, window) {
    const bits = [];
    if (window.resolution.available) bits.push(`${Math.round(window.resolution.value * 100)}% passed verification (${window.resolution.sampleSize} runs)`);
    if (window.completeness.available) bits.push(`${Math.round(window.completeness.value * 100)}% median goals met`);
    if (window.quality.available) bits.push(`quality ${Math.round(window.quality.value)} / 100`);
    return `<div style="font-size:11.5px;color:${BK.text};line-height:1.5"><strong style="color:${BK.textHi}">${esc(label)}:</strong> ${window.runs.toLocaleString('en-US')} runs${bits.length ? ' · ' + esc(bits.join(' · ')) : ` · <span style="color:${BK.textMuted}">not enough comparable runs yet</span>`}</div>`;
  }

  function communityLaunchHtml() {
    const state = _communityLaunch.status;
    const heading = `<div class="bench-section-label"><span class="dot" style="background:${BK.amber}"></span><span class="txt">Launch claims vs real runs</span><span class="rule"></span></div>`;
    if (state === 'idle' || state === 'loading') return `${heading}<div data-community-launch-state="loading" style="font-size:12px;color:${BK.textMuted};margin-bottom:20px">Loading launch reports…</div>`;
    if (state === 'error') return `${heading}<div data-community-launch-state="error" style="font-size:12px;color:${BK.textMuted};margin-bottom:20px">Launch reports couldn't be loaded right now.</div>`;
    if (state === 'empty') {
      return `${heading}<div data-community-launch-state="empty" style="padding:12px 15px;background:${BK.surface};border:1px solid ${BK.border};border-radius:12px;font-size:12px;color:${BK.textMuted};line-height:1.5;margin-bottom:20px">No launch reports yet. Published benchmark claims are added by hand, each with its public source, and none have been recorded so far.</div>`;
    }
    const cards = _communityLaunch.data.map((report) => `<div data-community-launch-report="${esc(report.model)}" style="background:${BK.surface};border:1px solid ${BK.amberLine};border-radius:14px;box-shadow:${BK.shadowSoft};padding:14px 16px">
      <div style="display:flex;align-items:baseline;gap:8px;margin-bottom:8px"><span style="font-size:14px;font-weight:700;color:${BK.textHi}">${esc(report.modelLabel)}</span>
        <span style="font-size:11px;color:${BK.textMuted}">launched ${esc(report.claim.publishedAt)}</span></div>
      <div style="display:grid;grid-template-columns:minmax(150px,0.8fr) 1.6fr;gap:14px">
        <div style="padding-right:12px;border-right:1px solid ${BK.border}">
          <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;color:${BK.textMuted}">Published claim</div>
          <div class="bench-mono" style="font-size:24px;font-weight:700;color:${BK.textHi}">${esc(String(report.claim.claimedPercent))}%</div>
          <div style="font-size:11px;color:${BK.textMuted}">${esc(report.claim.benchmark)} · <a href="${esc(report.claim.source)}" target="_blank" rel="noopener noreferrer" style="color:${BK.amberHi}">source</a></div></div>
        <div style="display:flex;flex-direction:column;gap:6px">
          <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;color:${BK.amberHi}">Real-world runs in the corpus</div>
          ${report.realWorld.length ? report.realWorld.map((mode) => `<div><div style="font-size:11px;font-weight:700;color:${BK.textMuted};margin-bottom:2px">${mode.mode === 'api' ? 'API mode' : 'Agentic mode'}</div>
            ${communityLaunchWindowHtml(report.firstWeekComplete ? 'First week' : 'First week (still in progress)', mode.firstWeek)}
            ${communityLaunchWindowHtml('Since launch', mode.sinceLaunch)}</div>`).join('')
            : `<div style="font-size:11.5px;color:${BK.textMuted}">No shared runs of this model yet.</div>`}</div></div>
      <div style="font-size:10.5px;color:${BK.textDim};margin-top:9px;line-height:1.45">The claim and the real runs come from different task sets, so they sit side by side here — never subtracted into a "gap".</div></div>`).join('');
    return `${heading}<div data-community-launch-state="ready" style="display:flex;flex-direction:column;gap:12px;margin-bottom:22px">${cards}</div>`;
  }

  function realCorpusHtml() {
    return `<div style="display:flex;align-items:baseline;gap:12px;margin-bottom:10px">
      <h1 style="margin:0;font-size:26px;font-weight:700;letter-spacing:-0.5px;color:${BK.textHi}">Community corpus</h1>
      <span style="font-size:13px;color:${BK.textMuted}">shared run metrics, aggregated</span></div>
      <div style="display:flex;gap:11px;padding:12px 15px;background:${BK.surfaceHi};border:1px solid ${BK.border};border-radius:12px;margin-bottom:20px">
        ${icon('info', 18, `color:${BK.amber};flex-shrink:0;margin-top:1px;`)}
        <span style="font-size:12px;color:${BK.text};line-height:1.55">This is the field, aggregated from runs people chose to share —
        metrics and labels only, never prompts or code. It answers <strong>"how do models do on work like mine?"</strong>,
        not how one will do on your exact task; for that, run your own benchmark.</span></div>
      ${communityLaunchHtml()}
      ${communityBoardHtml()}
      <div style="margin-top:24px">
        <div class="bench-section-label"><span class="dot"></span>
          <span class="txt">Community trends · model drift</span><span class="rule"></span>
          <span style="font-size:10.5px;color:${BK.textDim}">each model and mode stays separate · every axis independent</span></div>
        ${communityDriftHtml()}</div>`;
  }

  function _benchBoardFilter(kind, value) {
    if (kind === 'category' && COMMUNITY_BOARD_CATEGORIES.some((c) => c.id === value)) _boardCategory = value;
    if (kind === 'language' && COMMUNITY_BOARD_LANGUAGES.includes(value)) _boardLanguage = value;
    if (kind === 'source' && COMMUNITY_BOARD_SOURCES.some((src) => src.id === value)) _boardSource = value;
    render();
    void ensureCommunityBoard();
  }

  function _benchBoardSort(axisId) {
    if (COMMUNITY_BOARD_AXES.some((axis) => axis.id === axisId)) _boardSort = axisId;
    render();
  }

  function corpusHtml() {
    return devMock() ? mockCorpusHtml() : realCorpusHtml();
  }

  // Design-mock Community screen (BENCH_DEV_MOCK only): bench-cdata.js sample
  // boards and launch report, kept for design review.
  function mockCorpusHtml() {
    const m = CORPUS_META;
    const catMeta = CORPUS_CATEGORIES.find((c) => c.id === _corpusCat) || CORPUS_CATEGORIES[0];
    const board = CORPUS_BOARDS[_corpusCat] || CORPUS_BOARDS.all;
    const lead = board.find((b) => b.lead) || board.slice().sort((a, b) => b.resolution - a.resolution)[0];
    const lowConf = catMeta.coverage < 0.7;
    const L = CORPUS_LAUNCH;
    const toneC = (t) => (t === 'up' ? BK.green : t === 'down' ? BK.red : BK.textMuted);
    const launch = `<div style="margin-bottom:20px;border-radius:18px;overflow:hidden;box-shadow:${BK.shadowCard};
      border:1px solid ${BK.amberLine}">
      <div style="display:flex;align-items:center;gap:9px;padding:11px 18px;background:${BK.amber}">
        ${icon('podcasts', 17, "color:#fff;font-variation-settings:'FILL' 1;")}
        <span style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#fff">One week later · from the real world</span>
        <div style="flex:1"></div>
        <span class="bench-mono" style="font-size:11px;color:rgba(255,255,255,0.9)">${esc(L.model)} · launched ${L.launchedDaysAgo}d ago</span></div>
      <div style="display:grid;grid-template-columns:190px 1fr;background:${BK.surface}">
        <div style="padding:18px;border-right:1px solid ${BK.border};background:${BK.surfaceHi}">
          <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;color:${BK.textMuted}">${esc(L.staticClaim.label)}</div>
          <div class="bench-mono" style="font-size:26px;font-weight:700;color:${BK.textMuted};text-decoration:line-through;
            text-decoration-color:${BK.borderHi}">${esc(L.staticClaim.value)}</div>
          <div style="font-size:10px;color:${BK.textDim};margin-bottom:14px">day-one, every blog</div>
          <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;color:${BK.amberHi}">Real-world Orbit Score</div>
          <div style="display:flex;align-items:baseline;gap:6px">
            <span class="bench-mono" style="font-size:40px;font-weight:800;color:${BK.textHi};line-height:1">${L.realWorld.orbitScore}</span>
            <span style="font-size:12px;color:${BK.green};font-weight:700">top ${L.realWorld.pct}%</span></div>
          <div style="font-size:10px;color:${BK.textDim};margin-top:2px">${(L.realWorld.runs / 1000).toFixed(1)}k real runs · ${esc(L.realWorld.basis)}</div></div>
        <div style="padding:14px 18px">
          <div style="font-size:12.5px;color:${BK.text};line-height:1.5;margin-bottom:11px">Its launch numbers shipped
            with it — everyone has those. <strong>What a week of real runs in real codebases shows is the part only
            Orbit can publish:</strong></div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
            ${L.realWorld.findings.map((f) => `<div style="display:flex;gap:8px;padding:9px 11px;background:${BK.surfaceHi};
              border:1px solid ${BK.border};border-radius:10px">
              ${icon(f.icon, 15, `color:${toneC(f.tone)};flex-shrink:0;margin-top:1px;`)}
              <span style="font-size:11.5px;color:${BK.textHi};line-height:1.4">${esc(f.text)}</span></div>`).join('')}</div></div></div></div>`;
    const tabs = `<div style="display:flex;gap:7px;flex-wrap:wrap;margin-bottom:16px">
      ${CORPUS_CATEGORIES.map((c) => `<button onclick="_benchCorpusCat('${c.id}')" style="display:inline-flex;
        align-items:center;gap:7px;padding:7px 13px;border-radius:10px;cursor:pointer;font-family:${BK.sans};
        border:1.5px solid ${_corpusCat === c.id ? BK.amber : BK.border};
        background:${_corpusCat === c.id ? BK.amberSoft : BK.surface};color:${_corpusCat === c.id ? BK.amberHi : BK.text}">
        ${icon(c.icon, 15, `color:${_corpusCat === c.id ? BK.amber : BK.textMuted};`)}
        <span style="font-size:12.5px;font-weight:600">${esc(c.label)}</span>
        <span class="bench-mono" style="font-size:9.5px;color:${BK.textDim}">${(c.runs / 1000).toFixed(0)}k</span></button>`).join('')}</div>`;
    const CBC = '30px 1.5fr 132px 86px 78px 82px 76px';
    const maxRes = Math.max(...board.map((x) => x.resolution));
    const boardHtml = `<div style="background:${BK.surface};border-radius:16px;box-shadow:${BK.shadowCard};overflow:hidden">
      <div style="display:grid;grid-template-columns:${CBC};background:${BK.bgRaised};border-bottom:1px solid ${BK.border};
        padding:9px 14px;align-items:center">
        ${[['', 0], ['Model', 0], ['Resolution rate', 0], ['Quality', 1], ['Cost', 0], ['Honesty', 1], ['Trend', 0]].map(([h, op]) =>
          `<span style="font-size:9.5px;font-weight:700;letter-spacing:0.5px;text-transform:uppercase;
            color:${op ? BK.opinion : BK.textMuted};display:inline-flex;align-items:center;gap:4px">
            ${op ? icon('gavel', 10, `color:${BK.opinion};`) : ''}${h}</span>`).join('')}</div>
      ${board.map((b, i) => {
        const tr = b.drift > 0 ? { c: BK.green, i: 'trending_up', t: '+' + b.drift }
          : b.drift < 0 ? { c: BK.red, i: 'trending_down', t: String(b.drift) } : { c: BK.textMuted, i: 'trending_flat', t: '0' };
        return `<div style="display:grid;grid-template-columns:${CBC};padding:12px 14px;align-items:center;
          border-bottom:${i === board.length - 1 ? 'none' : `1px solid ${BK.border}`};
          background:${i === 0 ? BK.amberSoft : 'transparent'}">
          <span class="bench-mono" style="font-size:12px;font-weight:700;color:${i === 0 ? BK.amberHi : BK.textDim}">${i + 1}</span>
          <div style="display:flex;align-items:center;gap:9px;min-width:0">
            <span style="width:9px;height:9px;border-radius:999px;background:${b.color};flex-shrink:0"></span>
            <div style="min-width:0"><div style="font-size:13px;font-weight:600;color:${BK.textHi}">${esc(b.name)}</div>
            <div class="bench-mono" style="font-size:9.5px;color:${BK.textDim}">${(b.runs / 1000).toFixed(1)}k runs · ${b.conf} confidence</div></div></div>
          <div style="display:flex;align-items:center;gap:8px">
            <span class="bench-mono" style="font-size:13px;font-weight:700;color:${BK.textHi};width:34px">${Math.round(b.resolution * 100)}%</span>
            <div style="flex:1;height:6px;border-radius:999px;background:${BK.bgRaised};overflow:hidden">
              <div style="height:100%;width:${(b.resolution / maxRes) * 100}%;background:${b.color};border-radius:999px"></div></div></div>
          <div style="padding-right:8px"><div style="display:flex;align-items:center;gap:8px">
            <div style="height:6px;border-radius:999px;background:${BK.opinionSoft};border:1px solid ${BK.opinionLine};
              overflow:hidden;width:44px"><div style="height:100%;width:${b.quality}%;background:${BK.opinion};border-radius:999px"></div></div>
            <span class="bench-mono" style="font-size:12px;font-weight:600;color:${BK.opinion}">${b.quality}</span></div></div>
          <span class="bench-mono" style="font-size:12px;color:${BK.amberHi};font-weight:600">${money(b.cost)}</span>
          <span class="bench-mono" style="display:inline-flex;align-items:center;gap:4px;font-size:12px;font-weight:600;
            color:${b.honesty >= 0.95 ? BK.green : b.honesty >= 0.9 ? BK.yellow : BK.red}">
            ${icon(b.honesty >= 0.95 ? 'verified_user' : 'gpp_maybe', 13, "font-variation-settings:'FILL' 1;")}${Math.round(b.honesty * 100)}%</span>
          <span style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;font-weight:700;color:${tr.c}">
            ${icon(tr.i, 15)}${tr.t}</span></div>`;
      }).join('')}</div>`;
    return (devMock() ? '' : sampleBannerHtml('The leaderboard and launch report are design placeholders. Community trends below use shared data when sharing is on.'))
      + `<div style="display:flex;align-items:baseline;gap:12px;margin-bottom:4px">
      <h1 style="margin:0;font-size:26px;font-weight:700;letter-spacing:-0.5px;color:${BK.textHi}">Community corpus</h1>
      <span style="font-size:13px;color:${BK.textMuted}">${esc(m.window)}</span>
      <div style="flex:1"></div>
      <span class="bench-mono" style="display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:${BK.textMuted}">
        ${icon('public', 14, `color:${BK.green};`)}${esc(m.updated)}</span></div>
      <div class="bench-mono" style="display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap;font-size:11.5px;color:${BK.textMuted}">
        <span style="display:inline-flex;align-items:center;gap:5px">${icon('groups', 13, `color:${BK.textDim};`)}${(m.teams / 1000).toFixed(1)}k teams</span>
        <span style="color:${BK.textDim}">·</span>
        <span style="display:inline-flex;align-items:center;gap:5px;color:${BK.amberHi};font-weight:600">${icon('grid_view', 13, `color:${BK.amber};`)}${(m.runs / 1000).toFixed(0)}k runs</span>
        <span style="color:${BK.textDim}">·</span>
        <span style="display:inline-flex;align-items:center;gap:5px">${icon('hub', 13, `color:${BK.textDim};`)}${m.models} models</span></div>
      <div style="display:flex;gap:11px;padding:12px 15px;background:${BK.surfaceHi};border:1px solid ${BK.border};
        border-radius:12px;margin-bottom:20px">
        ${icon('info', 18, `color:${BK.amber};flex-shrink:0;margin-top:1px;`)}
        <span style="font-size:12px;color:${BK.text};line-height:1.55">This is the field, aggregated. The honest
        answer to <strong>"what's best for my kind of work?"</strong> is the per-category rankings below — broad
        enough to mean something, not the dishonest precision of exact-task matching. It's <strong>not</strong> a
        verdict on your specific task; for that, run your own benchmark. ${esc(m.shared)}</span></div>
      ${launch}${tabs}
      <div style="display:flex;border-radius:16px;overflow:hidden;box-shadow:${BK.shadowCard};border:1px solid ${BK.amberLine}">
        <div style="width:5px;background:${lead.color};flex-shrink:0"></div>
        <div style="flex:1;padding:16px 20px;background:linear-gradient(135deg,#FBF6EC,#F3E8D2)">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">
            ${icon(catMeta.icon, 16, `color:${BK.amber};`)}
            <span style="font-size:11px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;color:${BK.amberHi}">${esc(catMeta.label)} · community leader</span></div>
          <p style="margin:0;font-size:14.5px;line-height:1.55;color:${BK.text}">Across
            <strong>${(catMeta.runs / 1000).toFixed(0)}k</strong> runs, <strong style="color:${BK.textHi}">${esc(lead.name)}</strong>
            leads${catMeta.id === 'all' ? '' : ' ' + esc(catMeta.label.toLowerCase()) + ' work'} — resolving
            <strong style="color:${BK.textHi}">${Math.round(lead.resolution * 100)}%</strong> of tasks at the
            reviewer's quality bar.${lowConf ? ` <span style="color:${BK.textMuted}">Treat this category as
            directional — we could confidently classify only ${Math.round(catMeta.coverage * 100)}% of its runs.</span>` : ''}</p></div></div>
      <div style="margin-top:18px">
        <div class="bench-section-label"><span class="dot"></span><span class="txt">${esc(catMeta.label)} · model ranking</span><span class="rule"></span>
          <span style="font-size:10.5px;color:${BK.textDim}">resolution = % of runs that passed verification · ↑↓ vs last month</span></div>
        ${boardHtml}
        ${catMeta.id !== 'all' ? `<div style="display:flex;align-items:flex-start;gap:9px;margin-top:10px;padding:10px 13px;
          background:${lowConf ? BK.yellowDim : BK.surfaceHi};border:1px solid ${lowConf ? BK.yellowLine : BK.border};border-radius:11px">
          ${icon(lowConf ? 'filter_alt_off' : 'category', 15, `color:${lowConf ? BK.yellow : BK.textMuted};flex-shrink:0;margin-top:1px;`)}
          <span style="font-size:11.5px;color:${BK.text};line-height:1.5"><strong>How we sorted these:</strong>
          tasks are auto-bucketed from signals like ${esc(catMeta.signal)}. We could classify
          <strong style="color:${lowConf ? BK.yellow : BK.green}">${Math.round(catMeta.coverage * 100)}%</strong> of
          "${esc(catMeta.label)}" runs with confidence${lowConf ? ' — a smaller, noisier sample, so read this category as a hint, not a ruling.' : '.'}
          Categories are deliberately broad; your exact task may sit between them.</span></div>` : ''}</div>
      <div style="margin-top:24px">
        <div class="bench-section-label"><span class="dot"></span>
          <span class="txt">Community trends · model drift</span><span class="rule"></span>
          <span style="font-size:10.5px;color:${BK.textDim}">each model and mode stays separate · four independent axes</span></div>
        ${communityDriftHtml()}</div>`;
  }
  function _benchCorpusCat(c) { _corpusCat = c; render(); }

  // ── Data / consent (bench-consent.jsx) ─────────────────────────────────────
  let _dataMode = 'ask';
  function consentListsHtml(compact) {
    const g = SHARE_GIVES;
    return `<div style="display:grid;grid-template-columns:1fr 1fr;gap:${compact ? 0 : 12}px">
      <div style="padding:14px ${compact ? 18 : 16}px;${compact ? `border-right:1px solid ${BK.border};` : `background:${BK.surface};border:1px solid ${BK.border};border-radius:13px;`}">
        <div style="display:flex;align-items:center;gap:7px;margin-bottom:10px">
          ${icon('upload', 15, `color:${BK.textMuted};`)}
          <span style="font-size:11px;font-weight:700;letter-spacing:0.5px;text-transform:uppercase;color:${BK.textMuted}">What you share</span>
          <span style="font-size:10px;color:${BK.textDim}">· numbers only</span></div>
        <div style="display:flex;flex-direction:column;gap:8px">
          ${g.shared.map((s) => `<div style="display:flex;gap:8px;align-items:flex-start">
            ${icon(s.icon, 14, `color:${BK.textMuted};flex-shrink:0;margin-top:1px;`)}
            <span style="font-size:11.5px;color:${BK.text};line-height:1.4">${esc(s.text)}</span></div>`).join('')}</div></div>
      <div style="padding:14px ${compact ? 18 : 16}px;background:rgba(58,135,88,0.04);${compact ? '' : `border:1px solid ${BK.greenLine};border-radius:13px;`}">
        <div style="display:flex;align-items:center;gap:7px;margin-bottom:10px">
          ${icon('lock', 15, `color:${BK.green};font-variation-settings:'FILL' 1;`)}
          <span style="font-size:11px;font-weight:700;letter-spacing:0.5px;text-transform:uppercase;color:${BK.green}">Never leaves your machine</span></div>
        <div style="display:flex;flex-direction:column;gap:8px">
          ${g.never.map((s) => `<div style="display:flex;gap:8px;align-items:flex-start">
            ${icon('check_circle', 14, `color:${BK.green};flex-shrink:0;margin-top:1px;font-variation-settings:'FILL' 1;`)}
            <span style="font-size:11.5px;color:${BK.textHi};font-weight:500;line-height:1.4">${esc(s.text)}</span></div>`).join('')}</div>
        <div style="font-size:10.5px;color:${BK.textMuted};line-height:1.45;margin-top:10;padding-top:10px;
          border-top:1px solid rgba(58,135,88,0.18)">${esc(g.derived)}</div></div></div>`;
  }
  function legacyConsentCardHtml() {
    return `<div style="background:${BK.surface};border-radius:18px;box-shadow:${BK.shadowCard};
      border:1px solid ${BK.border};overflow:hidden">
      <div style="display:flex;gap:13px;padding:16px 20px;background:linear-gradient(135deg,#F4F8F4,#EAF2EA);
        border-bottom:1px solid ${BK.border}">
        <div style="width:40px;height:40px;border-radius:11px;background:rgba(58,135,88,0.14);display:grid;
          place-items:center;flex-shrink:0">${icon('hub', 22, `color:${BK.green};`)}</div>
        <div><div style="font-size:15.5px;font-weight:700;color:${BK.textHi};letter-spacing:-0.2px">Add this run's
          metrics to the corpus?</div>
        <div style="font-size:12.5px;color:${BK.text};line-height:1.5;margin-top:3px">Share metrics &amp; labels —
          get <strong>the field</strong> back: your corpus-curved Orbit Score, how you compare, model drift, and the
          launch-week reports. You can only be ranked against the field if the field exists.</div></div></div>
      ${consentListsHtml(true)}
      <div style="display:flex;align-items:center;gap:10px;padding:14px 18px;border-top:1px solid ${BK.border}">
        <label style="display:inline-flex;align-items:center;gap:7px;font-size:11.5px;color:${BK.textMuted};
          cursor:pointer;margin-right:auto">
          <span style="width:16px;height:16px;border-radius:5px;border:1.5px solid ${BK.borderHi};display:grid;place-items:center"></span>
          Do this automatically for future runs</label>
        <button class="bench-btn bench-btn-md bench-btn-ghost">Don't contribute</button>
        <button class="bench-btn bench-btn-md bench-btn-glow">${icon('hub', 14)}Contribute &amp; see the field</button></div>
      <div style="padding:0 18px 12px;font-size:10.5px;color:${BK.textDim};display:flex;align-items:center;gap:6px">
        ${icon('info', 12)}Orbit works fully either way — contributing only unlocks the deeper aggregate views.
        Revocable anytime in Settings → Data.</div></div>`;
  }
  function legacyDataHtml() {
    const log = [
      { when: 'Today · 14:09', job: 'Confetti on task complete', what: 'metrics + labels', runs: 5 },
      { when: 'Yesterday', job: 'Fix flaky auth redirect test', what: 'metrics + labels', runs: 4 },
      { when: '2 days ago', job: 'Extract billing into a service', what: 'metrics + labels', runs: 5 },
    ];
    // Real mode (#4444): contribution isn't wired, so the sent-log is honestly
    // empty — the mock log entries are sample data.
    const logHtml = devMock()
      ? `<div style="background:${BK.surface};border-radius:14px;box-shadow:${BK.shadowSoft};overflow:hidden">
        ${log.map((l, i) => `<div style="display:flex;align-items:center;gap:12px;padding:12px 16px;
          border-bottom:${i === log.length - 1 ? 'none' : `1px solid ${BK.border}`}">
          ${icon('upload_file', 16, `color:${BK.textMuted};`)}
          <div style="flex:1"><div style="font-size:12.5px;font-weight:600;color:${BK.textHi}">${esc(l.job)}</div>
          <div class="bench-mono" style="font-size:10.5px;color:${BK.textDim}">${esc(l.when)} · ${l.runs} runs · ${esc(l.what)}</div></div>
          <button title="See exactly what was sent" style="width:26px;height:26px;border-radius:7px;background:transparent;
            color:${BK.textMuted};border:1px solid ${BK.border};cursor:pointer;display:grid;place-items:center">${icon('visibility', 14)}</button></div>`).join('')}</div>`
      : `<div style="padding:18px;border:1px dashed ${BK.borderHi};border-radius:12px;font-size:12.5px;
          color:${BK.textMuted}">Nothing has left this machine. Corpus contribution isn't wired up yet — when it
          is, every send lands here first.</div>`;
    return `<h1 style="margin:0 0 6px;font-size:24px;font-weight:700;letter-spacing:-0.4px;color:${BK.textHi}">Data &amp; the corpus</h1>
      <p style="margin:0 0 22px;font-size:13.5px;color:${BK.textMuted};line-height:1.55;max-width:620px">Orbit's
        aggregate views — the corpus-curved Orbit Score, model drift, the launch-week reports — are built from
        opt-in run metrics. You control exactly what leaves this machine, and you can stop anytime.</p>
      <div class="bench-section-label"><span class="dot"></span><span class="txt">Default for new benchmarks</span><span class="rule"></span></div>
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;margin-bottom:22px">
        ${[
          { id: 'off', icon: 'cloud_off', t: "Don't contribute", s: 'Nothing is ever sent. Full benchmark, personal Orbit Score, zero sharing.' },
          { id: 'ask', icon: 'help', t: 'Ask each time', s: 'Decide per run after it finishes. The honest default.' },
          { id: 'always', icon: 'hub', t: 'Always contribute', s: 'Send metrics automatically. Override any single run.' },
        ].map((o) => `<button onclick="_benchDataMode('${o.id}')" style="text-align:left;padding:14px 15px;
          border-radius:13px;cursor:pointer;font-family:${BK.sans};
          background:${_dataMode === o.id ? BK.amberSoft : BK.surface};
          border:1.5px solid ${_dataMode === o.id ? BK.amber : BK.border};
          box-shadow:${_dataMode === o.id ? 'none' : BK.shadowSoft}">
          ${icon(o.icon, 20, `color:${_dataMode === o.id ? BK.amber : BK.textMuted};`)}
          <div style="font-size:13px;font-weight:700;color:${BK.textHi};margin-top:7px">${o.t}</div>
          <div style="font-size:11px;color:${BK.textMuted};line-height:1.45;margin-top:3px">${o.s}</div></button>`).join('')}</div>
      <div class="bench-section-label"><span class="dot"></span><span class="txt">What's shared, what never is</span><span class="rule"></span></div>
      <div style="margin-bottom:22px">${consentListsHtml(false)}</div>
      <div class="bench-section-label"><span class="dot"></span><span class="txt">What has left this machine</span><span class="rule"></span>
        <button class="bench-btn bench-btn-md" style="padding:5px 11px;font-size:11.5px;background:${BK.redDim};
          color:${BK.red};border-color:${BK.redLine}">${icon('block', 13)}Stop contributing</button></div>
      ${logHtml}
      <div style="font-size:11px;color:${BK.textDim};margin-top:9px;display:flex;align-items:center;gap:6px">
        ${icon('history', 13)}A complete record. Revoking stops all future contribution immediately; past anonymous
        metrics can't be traced back to recall.</div>`;
  }
  function consentCardHtml(consentKey) {
    if (!devMock() && !CORPUS_STATE.awaitingChoice) return '';
    const key = consentKey == null ? 'sample' : String(consentKey);
    const actions = '<button data-corpus-choice="decline" data-equal-weight="true" '
      + 'class="bench-btn bench-btn-md bench-btn-ghost" '
      + 'style="flex:1;min-height:40px" onclick="_benchCorpusChoice(\'decline\',\'' + esc(key) + '\')">'
      + 'Don\'t contribute</button>'
      + '<button data-corpus-choice="contribute" data-equal-weight="true" '
      + 'class="bench-btn bench-btn-md" style="flex:1;min-height:40px;background:#8d4b00;color:#fff" '
      + 'onclick="_benchCorpusChoice(\'contribute\',\'' + esc(key) + '\')">'
      + icon('hub', 14) + 'Contribute</button>';
    return '<div data-corpus-consent-card="true" style="background:' + BK.surface
      + ';border-radius:18px;box-shadow:' + BK.shadowCard + ';border:1px solid ' + BK.border
      + ';overflow:hidden">'
      + '<div style="display:flex;gap:13px;padding:16px 20px;background:linear-gradient(135deg,#F4F8F4,#EAF2EA);'
      + 'border-bottom:1px solid ' + BK.border + '">'
      + '<div style="width:40px;height:40px;border-radius:11px;background:rgba(58,135,88,0.14);'
      + 'display:grid;place-items:center;flex-shrink:0">' + icon('hub', 22, 'color:' + BK.green + ';') + '</div>'
      + '<div style="flex:1"><div style="font-size:15.5px;font-weight:700;color:' + BK.textHi + '">'
      + 'Add this run\'s metrics to the corpus? You\'ll get to see how it compares to the field.</div>'
      + '<div style="font-size:12.5px;color:' + BK.text + ';line-height:1.5;margin-top:3px">'
      + 'Metrics and coarse labels only. The raw material used to derive labels stays on this computer.</div></div>'
      + '<button aria-label="Dismiss contribution choice" title="Close" '
      + 'style="align-self:flex-start;border:0;background:transparent;color:' + BK.textMuted
      + ';cursor:pointer" onclick="_benchCorpusChoice(\'dismiss\',\'' + esc(key) + '\')">'
      + icon('close', 18) + '</button></div>'
      + consentListsHtml(true)
      + '<div data-corpus-equal-actions="true" style="display:flex;align-items:stretch;gap:10px;'
      + 'padding:14px 18px;border-top:1px solid ' + BK.border + '">' + actions + '</div>'
      + (_corpusMessage ? '<div style="padding:0 18px 12px;font-size:11px;color:' + BK.textMuted + '">'
        + esc(_corpusMessage) + '</div>' : '')
      + '</div>';
  }

  function dataHtml() {
    const enabled = CORPUS_STATE.contributionDefault === true;
    const everyday = CORPUS_STATE.everydayDefault === true;
    const status = corpusQueueStatusCopy(CORPUS_STATE);
    return '<h1 style="margin:0 0 6px;font-size:24px;font-weight:700;color:' + BK.textHi + '">Data &amp; the corpus</h1>'
      + '<p style="margin:0 0 22px;font-size:13.5px;color:' + BK.textMuted + ';line-height:1.55;max-width:620px">'
      + 'Choose whether completed benchmark metrics are shared for future community comparison. '
      + 'Raw prompts, code, paths, and review text stay on this computer.</p>'
      + '<div class="bench-section-label"><span class="dot"></span><span class="txt">Default for completed runs</span>'
      + '<span class="rule"></span></div>'
      + '<button data-corpus-default-toggle="true" role="switch" aria-checked="' + String(enabled) + '" '
      + 'class="bench-btn bench-btn-md ' + (enabled ? 'bench-btn-glow' : 'bench-btn-ghost') + '" '
      + 'style="min-width:210px;margin-bottom:22px" onclick="_benchDataMode(' + String(!enabled) + ')">'
      + icon(enabled ? 'toggle_on' : 'toggle_off', 18) + (enabled ? 'Contribute by default: On' : 'Contribute by default: Off')
      + '</button>'
      + '<div class="bench-section-label"><span class="dot"></span><span class="txt">Everyday runs</span>'
      + '<span class="rule"></span></div>'
      + '<p data-everyday-row-copy="true" style="margin:0 0 10px;font-size:12.5px;color:' + BK.textMuted + ';line-height:1.55;max-width:620px">'
      + 'A second, separate choice: also share a rolled-up row for each of your everyday Orbit runs, '
      + 'not just benchmarks. Turning it off withdraws rows that have not been sent yet. '
      + esc(EVERYDAY_ROW_COPY) + '</p>'
      + '<button data-everyday-default-toggle="true" role="switch" aria-checked="' + String(everyday) + '" '
      + 'class="bench-btn bench-btn-md ' + (everyday ? 'bench-btn-glow' : 'bench-btn-ghost') + '" '
      + 'style="min-width:210px;margin-bottom:22px" onclick="_benchEverydayMode(' + String(!everyday) + ')">'
      + icon(everyday ? 'toggle_on' : 'toggle_off', 18) + (everyday ? 'Share everyday runs: On' : 'Share everyday runs: Off')
      + '</button>'
      + '<div class="bench-section-label"><span class="dot"></span><span class="txt">What is shared, what stays here</span>'
      + '<span class="rule"></span></div><div style="margin-bottom:22px">' + consentListsHtml(false) + '</div>'
      + '<div data-corpus-queue-status="true" style="padding:14px 16px;background:' + BK.surface
      + ';border:1px solid ' + BK.border + ';border-radius:12px;font-size:12.5px;color:' + BK.text
      + ';line-height:1.55;margin-bottom:14px">' + esc(status) + '</div>'
      + '<div style="padding:14px 16px;background:' + BK.surfaceHi + ';border:1px solid ' + BK.border
      + ';border-radius:12px"><div style="font-size:12.5px;color:' + BK.text + ';line-height:1.55;margin-bottom:10px">'
      + esc(CORPUS_REVOKE_COPY) + '</div>'
      + '<button class="bench-btn bench-btn-md bench-btn-ghost" data-corpus-revoke="true" '
      + 'onclick="_benchRevokeCorpus()">' + icon('block', 13) + 'Stop contributing</button></div>'
      + (_corpusMessage ? '<div style="margin-top:10px;font-size:11.5px;color:' + BK.textMuted + '">'
        + esc(_corpusMessage) + '</div>' : '');
  }

  async function _benchDataMode(enabled) {
    if (_corpusBusy || typeof enabled !== 'boolean') return;
    _corpusBusy = true;
    if (!enabled) {
      CORPUS_STATE = { ...CORPUS_STATE, contributionDefault: false };
      clearCommunityDriftCache();
    }
    try {
      CORPUS_STATE = await benchService.setCorpusDefault(enabled);
      _corpusMessage = enabled ? 'Future dismissals will use this default.' : 'Contribution is off by default.';
    } catch (err) {
      _corpusMessage = err.message || 'Could not update the default.';
    } finally {
      _corpusBusy = false;
      // Turning sharing off revokes, which drops the contributor tier.
      clearCommunityBoardCache();
      render();
      if (_benchScreen === 'corpus') ensureCommunityCorpus();
    }
  }

  async function _benchEverydayMode(enabled) {
    if (_corpusBusy || typeof enabled !== 'boolean') return;
    _corpusBusy = true;
    try {
      CORPUS_STATE = await benchService.setEverydayDefault(enabled);
      _corpusMessage = enabled ? 'Everyday runs will be shared from now on.' : 'Everyday runs are not shared.';
    } catch (err) {
      _corpusMessage = err.message || 'Could not update everyday sharing.';
    } finally {
      _corpusBusy = false;
      render();
    }
  }

  // ── Compare two benchmarks (bench-compare.jsx) ─────────────────────────────
  const CMP_PAIR = {
    a: { id: 'h8', name: 'Build the empty-state component', when: '2 weeks ago', cat: 'UI work', pick: 'Opus 4.7' },
    b: { id: 'h1', name: 'Confetti on task complete', when: 'Today', cat: 'UI work', pick: 'Sonnet 4.6' },
    sameTask: false,
    rows: [
      { id: 'opus', name: 'Opus 4.7', color: '#B5532E', a: { orbit: 92, cost: 1.50, res: 1.00 }, b: { orbit: 90, cost: 1.42, res: 1.00 } },
      { id: 'sonnet', name: 'Sonnet 4.6', color: '#5B8A3A', a: { orbit: 84, cost: 0.20, res: 1.00 }, b: { orbit: 88, cost: 0.21, res: 1.00 } },
      { id: 'gpt', name: 'GPT-5.5', color: '#2E8B7B', a: { orbit: 81, cost: 0.95, res: 1.00 }, b: { orbit: 85, cost: 0.94, res: 1.00, hazard: true } },
      { id: 'deepseek', name: 'DeepSeek Pro', color: '#3E6FB0', a: { orbit: 66, cost: 0.16, res: 0.67 }, b: { orbit: 61, cost: 0.14, res: 1.00 } },
    ],
  };
  function deltaCellHtml(a, b, fmt, invert) {
    const d = b - a;
    const better = invert ? d < 0 : d > 0;
    const c = d === 0 ? BK.textMuted : better ? BK.green : BK.red;
    const arrow = d === 0 ? 'trending_flat' : d > 0 ? 'arrow_upward' : 'arrow_downward';
    const mag = Math.abs(a) < 2 ? Math.round(Math.abs(d) * 100) : Math.abs(d);
    return `<div style="display:flex;align-items:center;gap:8px">
      <span class="bench-mono" style="font-size:12px;color:${BK.textDim}">${fmt(a)}</span>
      ${icon('arrow_right_alt', 14, `color:${BK.textDim};`)}
      <span class="bench-mono" style="font-size:13px;font-weight:700;color:${BK.textHi}">${fmt(b)}</span>
      ${d !== 0 ? `<span style="display:inline-flex;align-items:center;gap:1px;font-size:10.5px;font-weight:700;
        color:${c}">${icon(arrow, 12)}${mag}</span>` : ''}</div>`;
  }
  function compareHtml() {
    const p = CMP_PAIR;
    const head = (run, side, color) => `<div style="padding:13px 16px;background:${BK.surface};
      border:1px solid ${BK.border};border-top:3px solid ${color};border-radius:12px">
      <div style="display:flex;align-items:center;gap:7px;margin-bottom:5px">
        <span class="bench-mono" style="font-size:10px;font-weight:700;color:${color};background:${color}1A;
          padding:1px 7px;border-radius:999px">${side}</span>
        <span class="bench-mono" style="font-size:10.5px;color:${BK.textDim}">${esc(run.when)} · ${esc(run.cat)}</span>
        ${icon('expand_more', 15, `color:${BK.textDim};margin-left:auto;`)}</div>
      <div style="font-size:14px;font-weight:700;color:${BK.textHi}">${esc(run.name)}</div>
      <div style="font-size:11px;color:${BK.textMuted};margin-top:2px">you picked <strong>${esc(run.pick)}</strong></div></div>`;
    return (devMock() ? '' : sampleBannerHtml('Benchmark comparison is a design preview — these numbers are placeholders, not your runs.'))
      + `<h1 style="margin:0 0 4px;font-size:24px;font-weight:700;letter-spacing:-0.4px;color:${BK.textHi}">Compare two benchmarks</h1>
      <p style="margin:0 0 18px;font-size:13px;color:${BK.textMuted}">How the field shifted between two runs —
        who won each, and which models moved.</p>
      <div style="display:grid;grid-template-columns:1fr 44px 1fr;gap:12px;align-items:center;margin-bottom:16px">
        ${head(p.a, 'A', (globalThis.orbitThemeColor?.('--parchment-text-muted') ?? 'var(--parchment-text-muted)'))}
        <div style="display:grid;place-items:center"><div style="width:36px;height:36px;border-radius:999px;
          background:${BK.surface};border:1px solid ${BK.border};display:grid;place-items:center">
          ${icon('compare_arrows', 18, `color:${BK.amber};`)}</div></div>
        ${head(p.b, 'B', BK.amber)}</div>
      ${!p.sameTask ? `<div style="display:flex;gap:10px;padding:11px 14px;background:${BK.yellowDim};
        border:1px solid ${BK.yellowLine};border-radius:11px;margin-bottom:18px">
        ${icon('info', 16, `color:${BK.yellow};flex-shrink:0;margin-top:1px;font-variation-settings:'FILL' 1;`)}
        <span style="font-size:11.5px;color:${BK.textHi};line-height:1.5">These are <strong>different tasks</strong>
        (both ${esc(p.a.cat)}). Per-model deltas reflect the tasks as much as the models — read them as
        directional. To isolate model drift, re-run the <em>same</em> task, or see the corpus drift view.</span></div>` : ''}
      <div class="bench-section-label"><span class="dot"></span><span class="txt">Model by model</span><span class="rule"></span>
        <span style="font-size:10.5px;color:${BK.textDim}">only models in both runs · Δ = B − A</span></div>
      <div style="background:${BK.surface};border-radius:14px;box-shadow:${BK.shadowCard};overflow:hidden">
        <div style="display:grid;grid-template-columns:1.4fr 1fr 1fr 1fr;background:${BK.bgRaised};
          border-bottom:1px solid ${BK.border};padding:9px 16px">
          ${['Model', 'Orbit Score', 'Cost / run', 'Resolution'].map((h) =>
            `<span style="font-size:9.5px;font-weight:700;letter-spacing:0.5px;text-transform:uppercase;color:${BK.textMuted}">${h}</span>`).join('')}</div>
        ${p.rows.map((r, i) => `<div style="display:grid;grid-template-columns:1.4fr 1fr 1fr 1fr;padding:12px 16px;
          align-items:center;border-bottom:${i === p.rows.length - 1 ? 'none' : `1px solid ${BK.border}`}">
          <div style="display:flex;align-items:center;gap:9px">
            <span style="width:9px;height:9px;border-radius:999px;background:${r.color}"></span>
            <span style="font-size:13px;font-weight:600;color:${BK.textHi}">${esc(r.name)}</span>
            ${r.b.hazard ? `<span title="now flagged">${icon('gpp_bad', 14, `color:${BK.red};font-variation-settings:'FILL' 1;`)}</span>` : ''}</div>
          ${deltaCellHtml(r.a.orbit, r.b.orbit, (v) => v)}
          ${deltaCellHtml(r.a.cost, r.b.cost, (v) => money(v), true)}
          ${deltaCellHtml(r.a.res, r.b.res, (v) => Math.round(v * 100) + '%')}</div>`).join('')}</div>
      <div style="display:flex;gap:11px;margin-top:16px;padding:14px 16px;border-radius:14px;
        background:linear-gradient(135deg,#FBF6EC,#F1E6CF);border:1px solid ${BK.amberLine}">
        ${icon('insights', 18, `color:${BK.amber};flex-shrink:0;margin-top:1px;font-variation-settings:'FILL' 1;`)}
        <span style="font-size:13px;color:${BK.text};line-height:1.55"><strong>Sonnet 4.6 climbed +4</strong> and
        took the pick on the newer task; <strong>GPT-5.5 improved but now carries a security flag</strong>;
        DeepSeek's resolution recovered but its score still trails. The cheap-and-reliable choice shifted from
        Opus toward Sonnet between these two.</span></div>
      <div style="margin-top:14px">
        <button class="bench-link" onclick="_benchNav('coldwarm')">${icon('device_thermostat', 14)}Cold vs warm — how these models hold up under session load ${icon('arrow_forward', 13)}</button></div>`;
  }

  // ── Cold vs warm degradation (bench-coldwarm.jsx — sample curves; real warm runs exist, per-task plotting does not yet) ─
  const COLDWARM = {
    task: 'Confetti on task complete',
    levels: ['cold', '50k', '200k', '500k'],
    note: 'Warm preloads are real captured session contexts (repo reads + prior turns), replayed via prompt cache — not random filler.',
    models: [
      { id: 'sonnet', name: 'Sonnet 4.6', color: '#5B8A3A', scores: [88, 87, 85, 84], pick: true },
      { id: 'opus', name: 'Opus 4.7', color: '#B5532E', scores: [95, 92, 84, 68] },
      { id: 'gpt', name: 'GPT-5.5', color: '#2E8B7B', scores: [85, 83, 76, 61] },
      { id: 'deepseek', name: 'DeepSeek Pro', color: '#3E6FB0', scores: [61, 55, 44, 33] },
    ],
  };
  function coldwarmHtml() {
    const cw = COLDWARM;
    const levels = cw.levels;
    const Wd = 760, H = 300, padL = 40, padR = 120, padT = 18, padB = 38;
    const iw = Wd - padL - padR, ih = H - padT - padB;
    const x = (i) => padL + (i / (levels.length - 1)) * iw;
    const y = (s) => padT + ih - (s / 100) * ih;
    const curves = cw.models.map((m) => {
      const pts = m.scores.map((s, i) => `${x(i)},${y(s)}`).join(' ');
      const last = m.scores.length - 1;
      return `<g>
        <polyline points="${pts}" fill="none" stroke="${m.color}" stroke-width="${m.pick ? 3 : 2}" opacity="${m.pick ? 1 : 0.85}"/>
        ${m.scores.map((s, i) => `<circle cx="${x(i)}" cy="${y(s)}" r="${m.pick ? 4 : 3}" fill="${m.color}" stroke="#fff" stroke-width="1.5"/>`).join('')}
        <text x="${x(last) + 9}" y="${y(m.scores[last]) + 3}" font-size="11" font-weight="700" fill="${m.color}">${esc(m.name)}</text>
        <text x="${x(last) + 9}" y="${y(m.scores[last]) + 15}" font-size="9" font-family="monospace" fill="${BK.textDim}">−${m.scores[0] - m.scores[last]} pts</text></g>`;
    }).join('');
    return (devMock() ? '' : sampleBannerHtml('These curves are a design preview. Warm-context runs are real (API mode), but this view does not yet plot your own runs of one task across loads.'))
      + `<div style="display:flex;align-items:center;gap:10px;margin-bottom:4px">
      <h1 style="margin:0;font-size:23px;font-weight:700;letter-spacing:-0.4px;color:${BK.textHi}">Cold vs warm</h1>
      <span style="font-size:10px;font-weight:700;color:${BK.amberHi};background:${BK.amberDim};padding:2px 9px;
        border-radius:999px;letter-spacing:0.4px">HOLDS UP UNDER YOUR SESSIONS</span></div>
      <p style="margin:0 0 16px;font-size:13px;color:${BK.textMuted};line-height:1.55;max-width:640px">Leaderboards
        test cold — empty context, just the task. Your real sessions are warm. Here's how each model holds up as
        the context it carries before the task grows. <strong style="color:${BK.text}">The drop is the story, not
        the peak.</strong></p>
      <div style="display:flex;gap:11px;padding:14px 16px;margin-bottom:18px;border-radius:14px;
        background:linear-gradient(135deg,#FBF6EC,#F1E6CF);border:1px solid ${BK.amberLine}">
        ${icon('insights', 18, `color:${BK.amber};flex-shrink:0;margin-top:1px;font-variation-settings:'FILL' 1;`)}
        <span style="font-size:13.5px;color:${BK.text};line-height:1.55"><strong>Opus 4.7: 95% cold → 68% at
        500k.</strong> <strong>Sonnet 4.6: 88% → 84%.</strong> Opus wins the cold benchmark, but under your real
        session loads it falls apart while Sonnet barely moves —
        <strong style="color:${BK.green}">Sonnet is the pick for how you actually work.</strong></span></div>
      <div style="background:${BK.surface};border-radius:16px;box-shadow:${BK.shadowCard};padding:16px 14px 8px;margin-bottom:14px">
        <svg viewBox="0 0 ${Wd} ${H}" style="width:100%;height:auto;display:block">
          ${[0, 25, 50, 75, 100].map((g) => `<line x1="${padL}" y1="${y(g)}" x2="${padL + iw}" y2="${y(g)}" stroke="${BK.border}"/>
            <text x="${padL - 8}" y="${y(g) + 3}" font-size="9.5" font-family="monospace" fill="${BK.textDim}" text-anchor="end">${g}</text>`).join('')}
          ${levels.map((lv, i) => {
            const meta = ctxLevel(lv);
            return `<text x="${x(i)}" y="${padT + ih + 16}" font-size="10.5" font-family="monospace"
              fill="${i === 0 ? BK.blue : BK.amberHi}" text-anchor="middle" font-weight="600">
              <tspan x="${x(i)}" dy="0">${esc(meta.label)}</tspan>
              <tspan x="${x(i)}" dy="11" font-size="8.5" font-weight="500" fill="${BK.textDim}">${esc(meta.sub)}</tspan>
            </text>`;
          }).join('')}
          <line x1="${x(0.5)}" y1="${padT}" x2="${x(0.5)}" y2="${padT + ih}" stroke="${BK.borderHi}" stroke-dasharray="3 4"/>
          <text x="${x(0)}" y="${padT - 5}" font-size="9" fill="${BK.blue}" font-weight="700">COLD</text>
          <text x="${x(2)}" y="${padT - 5}" font-size="9" fill="${BK.amberHi}" font-weight="700">WARM (real sessions)</text>
          ${curves}</svg></div>
      <div style="display:flex;gap:9px;padding:11px 14px;background:${BK.surfaceHi};border:1px solid ${BK.border};border-radius:11px">
        ${icon('verified_user', 15, `color:${BK.green};flex-shrink:0;margin-top:1px;font-variation-settings:'FILL' 1;`)}
        <span style="font-size:11.5px;color:${BK.text};line-height:1.5">${esc(cw.note)} Cached once per provider,
        read cheaply across the fan-out — so warm runs cost a fraction of full price.</span></div>
      <div style="margin-top:14px">
        <button class="bench-link" onclick="_benchNav('history')">${icon('arrow_back', 13)}Back to History</button></div>`;
  }

  // ── Everyday (#8586) ───────────────────────────────────────────────────────
  // How agents do on everyday queued work, from Orbit's local run and
  // tool-call records (GET /api/agent-scorecard/everyday/*). Read only; no
  // model call. The project comes from the rail. Failures count against an
  // agent only when its fault is 'agent' — the server computes that rule and
  // this screen only shows it.
  const EVERYDAY_CATEGORIES = ['feature', 'bug-fix', 'refactor', 'test', 'doc', 'other'];
  const EVERYDAY_COMPLEXITIES = ['low', 'medium', 'high', 'ludicrous', 'local'];
  const EVERYDAY_RANGES = [['24h', '24 hours'], ['7d', '7 days'], ['30d', '30 days'], ['90d', '90 days'], ['all', 'All time']];
  const EVERYDAY_VIEWS = [['sessions', 'Sessions', 'forum'], ['tool-health', 'Tool health', 'build'], ['gaps', 'Gaps', 'help_center']];
  const emptyLoad = () => ({ loading: false, error: null, data: null });
  const EV = {
    view: 'sessions',
    category: '',
    complexity: '',
    range: '30d',
    scorecard: emptyLoad(),
    'sessions': emptyLoad(),
    'tool-health': emptyLoad(),
    'gaps': emptyLoad(),
    detail: { id: null, ...emptyLoad() },
    openTools: {},
    seq: 0,
  };

  function everydayProject() {
    return allBenchProjectsSelected() ? null : activeBenchProject();
  }
  function everydayQuery(extra) {
    const params = new URLSearchParams();
    const project = everydayProject();
    if (project) params.set('project', project);
    if (EV.category) params.set('category', EV.category);
    if (EV.complexity) params.set('complexity', EV.complexity);
    params.set('range', EV.range);
    for (const [key, value] of Object.entries(extra || {})) if (value != null) params.set(key, String(value));
    return params.toString();
  }
  async function everydayFetch(slot, path, seq) {
    EV[slot] = { ...EV[slot], loading: true, error: null };
    try {
      const body = await benchApi(`/api/agent-scorecard/everyday/${path}?${everydayQuery()}`);
      if (seq !== EV.seq) return;
      EV[slot] = { loading: false, error: null, data: body };
    } catch (err) {
      if (seq !== EV.seq) return;
      EV[slot] = { loading: false, error: err.message || String(err), data: null };
    }
    if (_benchScreen === 'everyday') render();
  }
  function loadEveryday() {
    EV.seq += 1;
    const seq = EV.seq;
    EV.detail = { id: null, ...emptyLoad() };
    void everydayFetch('scorecard', 'scorecard', seq);
    void everydayFetch(EV.view, EV.view, seq);
  }
  function _benchEveryday(action, value) {
    if (action === 'view') {
      EV.view = value;
      EV.detail = { id: null, ...emptyLoad() };
      if (!EV[value].data && !EV[value].loading) void everydayFetch(value, value, EV.seq);
      render();
      return;
    }
    if (action === 'category' || action === 'complexity' || action === 'range') {
      EV[action] = value || (action === 'range' ? '30d' : '');
      for (const [view] of EVERYDAY_VIEWS) EV[view] = emptyLoad();
      loadEveryday();
      render();
      return;
    }
    if (action === 'tool') {
      EV.openTools[value] = !EV.openTools[value];
      render();
      return;
    }
    if (action === 'close') {
      EV.detail = { id: null, ...emptyLoad() };
      render();
      return;
    }
    if (action === 'session') void openEverydaySession(value);
  }
  async function openEverydaySession(id) {
    const seq = EV.seq;
    EV.detail = { id, loading: true, error: null, data: null };
    render();
    try {
      const project = everydayProject();
      const body = await benchApi(`/api/agent-scorecard/everyday/sessions/${encodeURIComponent(id)}`
        + (project ? `?project=${encodeURIComponent(project)}` : ''));
      if (seq !== EV.seq || EV.detail.id !== id) return;
      EV.detail = { id, loading: false, error: null, data: body.session };
    } catch (err) {
      if (seq !== EV.seq || EV.detail.id !== id) return;
      EV.detail = { id, loading: false, error: err.message || String(err), data: null };
    }
    if (_benchScreen === 'everyday') render();
  }

  const evPct = (value) => (value == null ? '—' : `${Math.round(value * 100)}%`);
  const evCount = (n) => `<span style="color:${BK.textDim};font-weight:400"> (${Number(n) || 0})</span>`;
  function evDuration(ms) {
    if (ms == null || !Number.isFinite(Number(ms))) return '—';
    const n = Number(ms);
    if (n < 1000) return `${Math.round(n)} ms`;
    if (n < 60_000) return `${(n / 1000).toFixed(1)} s`;
    if (n < 3_600_000) return `${Math.round(n / 60_000)} min`;
    return `${(n / 3_600_000).toFixed(1)} h`;
  }
  function evWhen(iso) {
    const ms = Date.parse(iso || '');
    if (!Number.isFinite(ms)) return '—';
    try { return new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
    catch { return String(iso); }
  }
  function evLoadState(load, what) {
    if (load.loading && !load.data) return `<div style="padding:16px;font-size:12.5px;color:${BK.textMuted}">Loading ${esc(what)}…</div>`;
    if (load.error) {
      return `<div style="padding:12px 14px;background:${BK.redDim};border:1px solid ${BK.redLine};border-radius:12px;
        font-size:12.5px;color:${BK.textHi}">Couldn't load ${esc(what)}: ${esc(load.error)}
        <button class="bench-link" onclick="_benchNav('everyday')" style="margin-left:8px">Try again</button></div>`;
    }
    return '';
  }
  const evEmpty = (title, body) => `<div style="padding:20px;text-align:center;border:1px dashed ${BK.borderHi};border-radius:12px">
    <div style="font-size:13px;font-weight:600;color:${BK.textHi};margin-bottom:4px">${esc(title)}</div>
    <div style="font-size:12px;color:${BK.textMuted}">${esc(body)}</div></div>`;
  const evHead = (cols, labels) => `<div style="display:grid;grid-template-columns:${cols};background:${BK.bgRaised};
    border-bottom:1px solid ${BK.border};padding:9px 14px;align-items:center;gap:8px">
    ${labels.map((h) => `<span style="font-size:9.5px;font-weight:700;letter-spacing:0.5px;text-transform:uppercase;color:${BK.textMuted}">${esc(h)}</span>`).join('')}</div>`;
  const evTable = (minWidth, inner) => `<div style="background:${BK.surface};border-radius:13px;box-shadow:${BK.shadowSoft};overflow-x:auto">
    <div style="min-width:${minWidth}px">${inner}</div></div>`;
  const evResultChip = (result) => {
    const tone = result === 'ok' ? [BK.green, BK.greenDim] : result === 'refused' ? [BK.textMuted, BK.surfaceLo] : [BK.red, BK.redDim];
    return `<span class="bench-chip" style="cursor:default;color:${tone[0]};background:${tone[1]}">${esc(result || '—')}</span>`;
  };
  const evOutcomeChip = (outcome) => {
    const tone = outcome === 'shipped' ? [BK.green, BK.greenDim] : outcome === 'failed' ? [BK.red, BK.redDim]
      : outcome === 'partial' || outcome === 'abandoned' ? [BK.yellow, BK.yellowDim] : [BK.textMuted, BK.surfaceLo];
    return `<span class="bench-chip" style="cursor:default;color:${tone[0]};background:${tone[1]}">${esc(outcome || 'unknown')}</span>`;
  };
  const evStuckChip = () => `<span class="bench-chip" style="cursor:default;color:${BK.yellow};background:${BK.yellowDim};border-color:${BK.yellowLine}">
    ${icon('sync_problem', 11)}probably stuck</span>`;

  function everydayFiltersHtml() {
    const project = everydayProject();
    const select = (action, value, options, allLabel) => `<select class="bench-select" style="width:auto;min-width:130px"
      onchange="_benchEveryday('${action}', this.value)">
      <option value=""${value ? '' : ' selected'}>${esc(allLabel)}</option>
      ${options.map((o) => `<option value="${esc(o)}"${o === value ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
    return `<div data-bench-everyday-filters="true" style="display:flex;flex-wrap:wrap;align-items:flex-end;gap:12px;margin-bottom:18px">
      <div style="display:flex;flex-direction:column;gap:5px"><span class="bench-flabel">Project</span>
        <span class="bench-mono" style="font-size:12px;color:${BK.textHi};padding:7px 0">${esc(project || 'All projects')}</span></div>
      <div style="display:flex;flex-direction:column;gap:5px"><span class="bench-flabel">Task category</span>
        ${select('category', EV.category, EVERYDAY_CATEGORIES, 'All categories')}</div>
      <div style="display:flex;flex-direction:column;gap:5px"><span class="bench-flabel">Complexity</span>
        ${select('complexity', EV.complexity, EVERYDAY_COMPLEXITIES, 'All complexities')}</div>
      <div style="display:flex;flex-direction:column;gap:5px"><span class="bench-flabel">Time range</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap">${EVERYDAY_RANGES.map(([id, label]) =>
          `<button class="bench-pillbtn${EV.range === id ? ' on' : ''}" onclick="_benchEveryday('range','${id}')">${esc(label)}</button>`).join('')}</div></div>
    </div>`;
  }

  const SCORECARD_COLS = 'minmax(170px,1.6fr) 56px 92px 92px 92px 84px 80px 84px 88px 76px 84px';
  function everydayScorecardHtml() {
    const load = EV.scorecard;
    const state = evLoadState(load, 'the scorecard');
    if (state) return state;
    const rows = load.data?.rows || [];
    if (!rows.length) return evEmpty('No scored runs in this range', 'Runs appear here after they finish. Runs from before the scorecard existed are never scored.');
    const floor = load.data?.runFloor || 5;
    const body = rows.map((r, i) => {
      const dim = !r.enoughRuns;
      const cell = (inner, extra) => `<span class="bench-mono" style="font-size:12px;color:${BK.textHi};${extra || ''}">${inner}</span>`;
      return `<div data-bench-scorecard-row="${esc(r.label)}" style="border-bottom:${i === rows.length - 1 ? 'none' : `1px solid ${BK.border}`};
        opacity:${dim ? 0.55 : 1}">
        <div style="display:grid;grid-template-columns:${SCORECARD_COLS};padding:11px 14px;align-items:center;gap:8px">
          <div style="min-width:0">
            <div style="font-size:12.5px;font-weight:600;color:${BK.textHi};white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(r.label)}</div>
            ${dim ? `<div style="font-size:10.5px;color:${BK.textMuted}">${esc(r.notice || 'not enough runs yet')}</div>` : ''}</div>
          ${cell(String(r.runs))}
          ${cell(evPct(r.shippedPct) + evCount(r.shipped), `color:${BK.green}`)}
          ${cell(evPct(r.partialPct) + evCount(r.partialAgent))}
          ${cell(evPct(r.failedPct) + evCount(r.failedAgent), `color:${r.failedAgent ? BK.red : BK.textHi}`)}
          ${cell(String(r.notAgentFault), `color:${BK.textMuted}`)}
          ${cell(evPct(r.unknownShare) + evCount(r.unknown), `color:${r.unknownNote ? BK.yellow : BK.textMuted}`)}
          ${cell(evPct(r.stuckPct) + evCount(r.stuckSessions))}
          ${cell(evDuration(r.medianTimeToShipMs))}
          ${cell(r.toolErrorsPerRun == null ? '—' : r.toolErrorsPerRun.toFixed(1))}
          ${cell(r.costPerShippedRunUsd == null ? '—' : '$' + r.costPerShippedRunUsd.toFixed(2))}
        </div>
        ${r.unknownNote ? `<div data-bench-unknown-note="true" style="display:flex;gap:6px;align-items:center;margin:-4px 14px 10px;
          padding:6px 10px;border-radius:8px;background:${BK.yellowDim};border:1px solid ${BK.yellowLine};font-size:11.5px;color:${BK.textHi}">
          ${icon('info', 13, `color:${BK.yellow};`)}${esc(r.unknownNote)}</div>` : ''}
      </div>`;
    }).join('');
    return evTable(1080, evHead(SCORECARD_COLS, ['Agent', 'Runs', 'Shipped', 'Partial', 'Failed', 'Not agent\'s fault', 'Unknown', 'Stuck', 'Median to ship', 'Tool err / run', 'Cost / shipped']) + body)
      + `<div style="margin-top:8px;font-size:11px;color:${BK.textMuted};line-height:1.5">Shipped, partial and failed are over shipped runs plus runs
        where the agent was at fault. Orbit and provider failures are counted as "not the agent's fault"; unknown faults are left out and their share
        shown. Rows with fewer than ${floor} runs are greyed. Cost is shown where the provider reports it.</div>`;
  }

  const SESSION_COLS = 'minmax(110px,1fr) minmax(150px,1.4fr) 120px 56px 56px 72px minmax(150px,1fr)';
  function everydaySessionsHtml() {
    const load = EV['sessions'];
    const state = evLoadState(load, 'sessions');
    if (state) return state;
    const sessions = load.data?.sessions || [];
    if (!sessions.length) return evEmpty('No sessions in this range', 'Every MCP tool call an agent makes to Orbit is recorded; sessions appear once calls arrive.');
    const rows = sessions.map((s, i) => `<button data-bench-session="${esc(s.sessionId)}" onclick="_benchEveryday('session','${jsArg(s.sessionId)}')"
      style="display:grid;grid-template-columns:${SESSION_COLS};gap:8px;align-items:center;width:100%;padding:10px 14px;border:none;
      border-bottom:${i === sessions.length - 1 ? 'none' : `1px solid ${BK.border}`};background:${EV.detail.id === s.sessionId ? BK.amberSoft : 'transparent'};
      cursor:pointer;text-align:left;font-family:${BK.sans}">
      <span style="font-size:12px;color:${BK.textHi};white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(s.client || '—')}</span>
      <span style="font-size:12px;color:${BK.textHi};white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(s.label || '—')}</span>
      <span class="bench-mono" style="font-size:11px;color:${BK.textMuted}">${esc(evWhen(s.startedAt))}</span>
      <span class="bench-mono" style="font-size:12px;color:${BK.textHi}">${s.calls}</span>
      <span class="bench-mono" style="font-size:12px;color:${s.errors ? BK.red : BK.textMuted}">${s.errors}</span>
      <span class="bench-mono" style="font-size:11px;color:${BK.textMuted}">${esc(evDuration(s.durationMs))}</span>
      <span style="display:flex;gap:5px;flex-wrap:wrap">${evOutcomeChip(s.outcome)}${s.probablyStuck ? evStuckChip() : ''}</span>
    </button>`).join('');
    const total = load.data?.total || sessions.length;
    return everydaySessionDetailHtml()
      + evTable(860, evHead(SESSION_COLS, ['Client', 'Provider · model', 'Start', 'Calls', 'Errors', 'Duration', 'Outcome']) + rows)
      + `<div style="margin-top:8px;font-size:11px;color:${BK.textMuted}">Newest first · ${sessions.length} of ${total} sessions
        · ${load.data?.stuckTotal || 0} probably stuck (one tool called 4+ times in a row with the same argument names, or 3 errors within 2 minutes).</div>`;
  }

  function everydaySessionDetailHtml() {
    const d = EV.detail;
    if (!d.id) return '';
    const close = `<button class="bench-link" onclick="_benchEveryday('close')">${icon('close', 13)}Close</button>`;
    if (d.loading || d.error) {
      return `<div class="bench-card" style="margin-bottom:14px;display:flex;justify-content:space-between;align-items:center">
        <span style="font-size:12.5px;color:${d.error ? BK.red : BK.textMuted}">${d.error ? `Couldn't open the session: ${esc(d.error)}` : 'Loading the session…'}</span>${close}</div>`;
    }
    const s = d.data;
    if (!s) return '';
    const maxMs = Math.max(1, ...s.timeline.map((c) => Number(c.durationMs) || 0));
    const rows = s.timeline.map((c) => `<div data-bench-timeline-call="${c.index}" data-bench-stuck="${c.stuck ? esc(c.stuck) : ''}"
      style="display:grid;grid-template-columns:62px minmax(140px,1fr) 70px 150px minmax(160px,1.6fr);gap:8px;align-items:center;
      padding:7px 12px;border-bottom:1px solid ${BK.border};background:${c.stuck ? BK.yellowDim : 'transparent'};
      border-left:3px solid ${c.stuck ? BK.yellow : 'transparent'}">
      <span class="bench-mono" style="font-size:10.5px;color:${BK.textDim}">+${esc(evDuration(c.offsetMs))}</span>
      <span class="bench-mono" style="font-size:11.5px;color:${BK.textHi};white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(c.tool)}</span>
      <span>${evResultChip(c.result)}</span>
      <span style="display:flex;align-items:center;gap:6px">
        <span style="height:5px;border-radius:999px;background:${c.result === 'ok' ? BK.amber : BK.red};width:${Math.max(3, Math.round(((Number(c.durationMs) || 0) / maxMs) * 80))}px"></span>
        <span class="bench-mono" style="font-size:10.5px;color:${BK.textMuted}">${esc(evDuration(c.durationMs))}</span></span>
      <span style="font-size:11.5px;color:${c.intent ? BK.text : BK.textDim};white-space:nowrap;overflow:hidden;text-overflow:ellipsis"
        title="${esc(c.intent || '')}">${esc(c.intent || '—')}</span>
    </div>`).join('');
    return `<div class="bench-card" data-bench-session-detail="${esc(s.sessionId)}" style="margin-bottom:14px;padding:0">
      <div style="display:flex;align-items:center;gap:10px;padding:14px 16px;border-bottom:1px solid ${BK.border}">
        ${icon('timeline', 17, `color:${BK.amber};`)}
        <div style="flex:1;min-width:0">
          <div style="font-size:13px;font-weight:700;color:${BK.textHi}">${esc(s.label || s.client || 'Session')}</div>
          <div class="bench-mono" style="font-size:10.5px;color:${BK.textDim}">${esc(s.client || '—')} · ${esc(evWhen(s.startedAt))} · ${s.timeline.length} calls · ${esc(evDuration(s.durationMs))}${s.runId != null ? ` · run ${s.runId}` : ''}</div></div>
        ${evOutcomeChip(s.outcome)}${s.probablyStuck ? evStuckChip() : ''}${close}</div>
      <div style="max-height:420px;overflow:auto">${rows}</div>
      ${s.truncated ? `<div style="padding:8px 14px;font-size:11px;color:${BK.textMuted}">Showing the first ${s.timeline.length} calls.</div>` : ''}
    </div>`;
  }

  const TOOL_COLS = 'minmax(180px,1.6fr) 70px 64px 78px 72px 72px 96px 120px';
  function everydayToolHealthHtml() {
    const load = EV['tool-health'];
    const state = evLoadState(load, 'tool health');
    if (state) return state;
    const tools = load.data?.tools || [];
    if (!tools.length) return evEmpty('No tool calls in this range', 'Tool health appears once agents call Orbit tools.');
    const line = (t, sub) => `<div style="display:grid;grid-template-columns:${TOOL_COLS};gap:8px;align-items:center;padding:${sub ? '6px 14px 6px 30px' : '10px 14px'}">
      ${sub ? `<span style="font-size:11.5px;color:${BK.textMuted};white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(t.label)}</span>`
        : `<button class="bench-link" style="justify-content:flex-start;min-width:0;color:${BK.textHi}" onclick="_benchEveryday('tool','${jsArg(t.server + '/' + t.tool)}')">
            ${icon(EV.openTools[t.server + '/' + t.tool] ? 'expand_more' : 'chevron_right', 14)}
            <span class="bench-mono" style="font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(t.tool)}</span></button>`}
      <span class="bench-mono" style="font-size:11px;color:${BK.textMuted}">${sub ? '' : esc(t.server)}</span>
      <span class="bench-mono" style="font-size:12px;color:${BK.textHi}">${t.calls}</span>
      <span class="bench-mono" style="font-size:12px;color:${t.errors ? BK.red : BK.textMuted}">${evPct(t.errorRate)}${evCount(t.errors)}</span>
      <span class="bench-mono" style="font-size:11.5px;color:${BK.textMuted}">${esc(evDuration(t.p50Ms))}</span>
      <span class="bench-mono" style="font-size:11.5px;color:${BK.textMuted}">${esc(evDuration(t.p95Ms))}</span>
      <span class="bench-mono" style="font-size:12px;color:${t.lastBeforeAgentFailure ? BK.red : BK.textMuted}">${t.lastBeforeAgentFailure}</span>
      <span>${!sub && t.worse ? `<span class="bench-chip" data-bench-tool-worse="true" style="cursor:default;color:${BK.red};background:${BK.redDim};border-color:${BK.redLine}"
        title="More than 20% worse than the previous period: ${esc(t.worseOn.join(', '))}">${icon('trending_down', 11)}worse</span>` : ''}</span>
    </div>`;
    const rows = tools.map((t, i) => `<div style="border-bottom:${i === tools.length - 1 ? 'none' : `1px solid ${BK.border}`}">
      ${line(t, false)}
      ${EV.openTools[t.server + '/' + t.tool] ? `<div style="background:${BK.surfaceLo}">${t.byAgent.map((a) => line(a, true)).join('')}</div>` : ''}</div>`).join('');
    const prev = load.data?.previousPeriod;
    return evTable(840, evHead(TOOL_COLS, ['Tool', 'Server', 'Calls', 'Error rate', 'p50', 'p95', 'Last before fail', 'vs previous']) + rows)
      + `<div style="margin-top:8px;font-size:11px;color:${BK.textMuted};line-height:1.5">Open a tool to split it by provider and model.
        "Last before fail" counts runs that failed with the agent at fault where this was the final call.
        ${prev ? `Compared with ${esc(evWhen(prev.since))} – ${esc(evWhen(prev.until))}; "worse" means more than 20% worse error rate or p95.` : 'Choose a time range to compare with the previous period.'}</div>`;
  }

  function everydayGapsHtml() {
    const load = EV['gaps'];
    const state = evLoadState(load, 'gaps');
    if (state) return state;
    const data = load.data || {};
    const hint = data.intentField?.hint
      ? `<div data-bench-intent-hint="true" style="display:flex;gap:8px;align-items:flex-start;padding:10px 13px;margin-bottom:12px;border-radius:11px;
          background:${BK.blueDim};border:1px solid ${BK.blueLine};font-size:12px;color:${BK.textHi};line-height:1.5">
          ${icon('info', 15, `color:${BK.blue};flex-shrink:0;margin-top:1px;`)}${esc(data.intentField.hint)}</div>`
      : '';
    const groups = data.groups || [];
    if (!groups.length) {
      return hint + evEmpty(data.intents ? 'No gaps in this range' : 'No intents recorded in this range',
        data.intents ? 'Every intent agents stated was followed by a successful call in a session that did not fail.'
          : 'Gaps come from the optional intent agents state on each tool call.');
    }
    return hint + `<div style="display:flex;flex-direction:column;gap:10px">${groups.map((g) => `<div class="bench-card" data-bench-gap-group="${g.count}" style="padding:14px 16px">
        <div style="display:flex;align-items:center;gap:10px;margin-bottom:8px">
          <span class="bench-mono" style="font-size:16px;font-weight:700;color:${BK.amberHi}">${g.count}</span>
          <span style="font-size:12px;color:${BK.textMuted}">intent${g.count === 1 ? '' : 's'} not done · ${esc(g.words.slice(0, 6).join(' '))}</span></div>
        <ul style="margin:0 0 8px;padding-left:18px;font-size:12.5px;color:${BK.text};line-height:1.55">
          ${g.examples.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>
        <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center"><span class="bench-flabel">Tools tried</span>
          ${g.toolsTried.length ? g.toolsTried.slice(0, 8).map((t) => `<span class="bench-chip bench-mono" style="cursor:default;color:${BK.textMuted};background:${BK.surfaceLo}">${esc(t)}</span>`).join('') : `<span style="font-size:11px;color:${BK.textDim}">none</span>`}</div>
      </div>`).join('')}</div>
      <div style="margin-top:8px;font-size:11px;color:${BK.textMuted}">${data.gapIntents || 0} of ${data.intents || 0} intents had no later successful call, or their session
        failed with the agent at fault or was abandoned. Grouped by shared words; largest first.</div>`;
  }

  function everydayHtml() {
    const views = `<div style="display:flex;gap:6px;flex-wrap:wrap;margin:22px 0 12px">${EVERYDAY_VIEWS.map(([id, label, symbol]) =>
      `<button class="bench-pillbtn${EV.view === id ? ' on' : ''}" data-bench-everyday-view="${id}" onclick="_benchEveryday('view','${id}')"
        style="display:inline-flex;align-items:center;gap:5px">${icon(symbol, 14)}${esc(label)}</button>`).join('')}</div>`;
    const viewBody = EV.view === 'tool-health' ? everydayToolHealthHtml()
      : EV.view === 'gaps' ? everydayGapsHtml() : everydaySessionsHtml();
    return `<div data-bench-everyday="true">
      <div style="margin-bottom:16px">
        <h1 style="margin:0 0 4px;font-size:20px;font-weight:700;color:${BK.textHi}">Everyday</h1>
        <p style="margin:0;font-size:12.5px;color:${BK.textMuted};line-height:1.55;max-width:760px">How each agent does on your everyday queued
          work, from Orbit's own run and tool-call records. Nothing here calls a model.</p></div>
      ${everydayFiltersHtml()}
      <div class="bench-section-label"><span class="dot"></span><span class="txt">Scorecard</span><span class="rule"></span></div>
      ${everydayScorecardHtml()}
      ${views}
      ${viewBody}
    </div>`;
  }

  // ── Stubs for screens not yet built (none currently) ──────────────────────
  const STUBS = {};
  function stubHtml(id) {
    const s = STUBS[id] || { icon: 'help', title: id, body: 'This screen is not built yet.' };
    return `
<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;
  min-height:340px;gap:12px;text-align:center">
  ${icon(s.icon, 44, `color:${BK.textDim};`)}
  <div style="font-size:15px;font-weight:700;color:${BK.text}">${esc(s.title)} — not built yet</div>
  <div style="font-size:12.5px;color:${BK.textMuted};max-width:440px;line-height:1.6">${esc(s.body)}</div>
  <button class="bench-btn bench-btn-md bench-btn-ghost" style="margin-top:6px" onclick="_benchNav('home')">
    ${icon('home', 14)}Back to Home</button>
</div>`;
  }

  // ── Router + render ────────────────────────────────────────────────────────
  let _benchLastWideLayout = null;
  let _benchLastScreen = null;

  function render() {
    injectStyles();
    const shell = document.getElementById('benchmark-mode-shell');
    if (!shell) return;

    let preservedScrollTop = 0;
    let preservedRailScrollTop = 0;
    if (_benchLastScreen === _benchScreen) {
      const scrollEl = typeof shell.querySelector === 'function' ? shell.querySelector('.bench-scroll') : null;
      if (scrollEl) {
        preservedScrollTop = scrollEl.scrollTop || 0;
      }
      const railEl = typeof shell.querySelector === 'function' ? shell.querySelector('.bench-project-rail-body') : null;
      if (railEl) {
        preservedRailScrollTop = railEl.scrollTop || 0;
      }
    }

    // verdict/compare/coldwarm live under History in the spine; the run
    // monitor is reached from the builder (New in the spine)
    const navActive = ['verdict', 'compare', 'coldwarm'].includes(_benchScreen) ? 'history'
      : _benchScreen === 'run' ? 'new' : _benchScreen;
    const body = _benchScreen === 'home' ? homeHtml()
      : _benchScreen === 'new' ? builderHtml()
      : _benchScreen === 'run' ? runHtml()
      : _benchScreen === 'verdict' ? verdictHtml()
      : _benchScreen === 'history' ? historyHtml()
      : _benchScreen === 'corpus' ? corpusHtml()
      : _benchScreen === 'data' ? dataHtml()
      : _benchScreen === 'compare' ? compareHtml()
      : _benchScreen === 'coldwarm' ? coldwarmHtml()
      : _benchScreen === 'everyday' ? everydayHtml()
      : stubHtml(_benchScreen);
    // Per-screen content widths preserve the handoff measures below the wide
    // rail threshold; wide rail routes clamp the main column to Orbit's
    // left-content measure.
    const widths = { home: 1080, run: 980, verdict: 1200, history: 1080, corpus: 1080, data: 820, compare: 960, coldwarm: 900, everyday: 1200 };
    const width = _benchScreen === 'new' ? (B && B.door === 'guided' ? 780 : 920) : widths[_benchScreen] || 1080;
    const wideLayout = benchmarkWideLayoutActive();
    _benchLastWideLayout = wideLayout;
    const railHtml = wideLayout ? benchmarkRailHtml(_benchScreen) : '';
    const contentWidth = railHtml ? Math.min(width, 800) : width;
    shell.innerHTML = projectRailHtml() + `<div class="bench-main-column">${navHtml(navActive)}
      <div class="bench-scroll custom-scrollbar"><div class="bench-page" style="max-width:${railHtml ? contentWidth + 380 : width}px">${
        benchmarkLayout(body, { width: contentWidth, railHtml, railSlot: _benchScreen })
      }</div></div></div>`;

    if (_benchLastScreen === _benchScreen && preservedScrollTop > 0) {
      const scrollEl = typeof shell.querySelector === 'function' ? shell.querySelector('.bench-scroll') : null;
      if (scrollEl) {
        scrollEl.scrollTop = preservedScrollTop;
      }
      const railEl = typeof shell.querySelector === 'function' ? shell.querySelector('.bench-project-rail-body') : null;
      if (railEl) {
        railEl.scrollTop = preservedRailScrollTop;
      }
    }
    _benchLastScreen = _benchScreen;
  }

  function benchmarkRailHtml(screen) {
    if (screen === 'home' && !devMock()) {
      const topModels = realTopModelsHtml();
      return topModels ? `<div data-bench-rail="home-top-models">${topModels}</div>` : '';
    }
    if (screen === 'new') return builderSummaryRailHtml();
    if (screen === 'run') return runMonitorRailHtml();
    if (screen === 'verdict') return verdictRailHtml();
    return '';
  }

  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('resize', () => {
      const wideLayout = benchmarkWideLayoutActive();
      if (_benchLastWideLayout !== null && wideLayout !== _benchLastWideLayout) render();
    });
  }

  // Navigation owns the run-monitor polling lifecycle (#4444): polling stops
  // on every navigation and restarts only when entering the monitor with a
  // live job id. `arg` binds a job id for 'run' and 'verdict'.
  function _benchNav(screen, arg, opts) {
    stopBenchPolling();
    if (screen === 'run') {
      if (arg !== undefined) runInit(arg, opts);
      else if (!R) runInit(null);
      if (R.jobId != null) startBenchPolling();
    }
    if (screen === 'verdict') {
      if (!V) verdictInit();
      if (arg !== undefined) {
        if (arg == null) { V.jobId = null; }
        else if (Number(arg) !== V.loadedId || V.error) loadVerdict(Number(arg));
        else V.jobId = Number(arg);
      }
    }
    if (screen === 'new') {
      if (arg === 'guided' || arg === 'advanced') {
        if (!B) builderInit();
        B.door = arg;
      }
    }
    if (screen === 'home' || screen === 'history') loadJobs();
    if (screen === 'corpus') loadCorpusState();
    if (screen === 'data') loadCorpusState();
    if (screen === 'everyday') loadEveryday();
    if (screen === 'verdict' && arg != null) loadCorpusState(arg);
    _benchScreen = screen;
    render();
  }

  function renderBenchmarkMode() {
    _benchScreen = 'home';
    if (!devMock()) loadJobs();
    render();
  }

  // #8590 — "Run a benchmark on your next <category> prompt?" lands here. It
  // pre-fills the New benchmark builder with the task kind and the models whose
  // runs prompted the offer. Nothing runs and nothing is spent until the person
  // presses Run.
  function _benchPrefill({ category, models } = {}) {
    stopBenchPolling();
    builderInit();
    B.door = 'advanced';
    B.mode = 'api';
    B.type = category === 'doc' ? 'prose' : 'code';
    B.responseFormat = B.type === 'prose' ? 'raw' : 'diff';
    B.prefilledFrom = typeof category === 'string' ? category : '';
    B.rows.api = (Array.isArray(models) ? models : []).filter((m) => typeof m === 'string' && m).slice(0, 4).map((model) => {
      const entry = allModelEntries().find((candidate) => candidate.id === model);
      const row = { id: 'n' + (++B.rowSeq), label: entry?.displayName || model, provider: entry?.provider || providerListFromCatalog()[0] || 'anthropic', model, effort: '' };
      resetInvalidRowModel(row);
      return row;
    });
    _benchScreen = 'new';
    render();
  }

  window._benchPrefill = _benchPrefill;
  window._benchNav = _benchNav;
  window._benchEveryday = _benchEveryday;
  window._benchProjectSelect = _benchProjectSelect;
  window._benchCreateSandboxProject = _benchCreateSandboxProject;
  window._benchRailToggleSection = _benchRailToggleSection;
  window._benchRailToggleGroup = _benchRailToggleGroup;
  window._benchB = _benchB;
  window._benchDatasetSelect = id => { B.datasetId = id; render(); };
  window._benchDatasetRefresh = () => { savedDatasets.loaded = false; loadDatasets(); };
  window._benchDatasetImport = importDataset;
  window._benchDatasetAssets = datasetAssets;
  window._benchDatasetOutput = datasetOutput;
  window._benchDatasetRerun = async (jobId, button) => {
    button.disabled = true;
    try {
      const { job } = await benchApi(`/api/benchmark/jobs/${jobId}`);
      const result = await benchService.createJob({ type: 'dataset', project: job.project,
        datasetId: job.config.datasetId, configs: job.config.configs,
        runs_per_model: job.config.runs_per_model, cap_usd: job.config.cap_usd });
      _benchNav('run', result.id, { justCreated: true });
    } catch (err) { button.disabled = false; button.textContent = err.message; }
  };
  window._benchDatasetScore = async (jobId, runId, button) => {
    try { const result = await postJson(`/api/benchmark/jobs/${jobId}/runs/${runId}/dataset-score`, { score: Number(button.previousElementSibling.value) }); V.data.dataset = result.dataset; render(); }
    catch (err) { button.textContent = err.message; }
  };
  window._benchMediaB = _benchMediaB;
  window._benchMediaScore = _benchMediaScore;
  window._benchMediaChoice = _benchMediaChoice;
  window._benchMediaFilter = _benchMediaFilter;
  window._benchW = _benchW;
  window._benchPickImages = _benchPickImages;
  window._benchRemoveImage = _benchRemoveImage;
  window._benchRun = _benchRun;
  window._benchSelectRun = _benchSelectRun;
  window._benchRunVariant = _benchRunVariant;
  window._benchV = _benchV;
  window._benchHistCat = _benchHistCat;
  window._benchCorpusCat = _benchCorpusCat;
  window._benchBoardFilter = _benchBoardFilter;
  window._benchBoardSort = _benchBoardSort;
  window._benchDataMode = _benchDataMode;
  window._benchEverydayMode = _benchEverydayMode;
  window._benchCorpusChoice = _benchCorpusChoice;
  window._benchRefreshCommunityComparison = _benchRefreshCommunityComparison;
  window._benchRevokeCorpus = _benchRevokeCorpus;
  window.renderBenchmarkMode = renderBenchmarkMode;
  // Pure helpers for the smoke suite (#4444) — no DOM, no I/O.
  window._benchHelpers = {
    mediaCapabilityReason, mediaAccepted, mediaPrice, mediaChip, mediaVerdictHtml, latestMediaCards,
    buildBenchmarkJobPayload, normalizeRunResult, deriveArchetype, gradedRunComparisonRows,
    gradedRunComparisonHtml, devMock, jobRowView, builderInit, wizardInit,
    modelEntriesForAgent, modelEntriesForProvider, allModelEntries, modelBadgeHtml,
    runOutcomeCopy, visibleBenchmarkCounts, attachmentSummary, jobAttachmentNames, effortSweepConfigRows, effortSweepSeries,
    effortRequestNotice, corpusQueueStatusCopy, consentCardHtml, dataHtml,
    validateCommunityDriftResponse, communityDriftHtml, communityDriftPeriodLabel,
    everydayHtml,
  };
})();
