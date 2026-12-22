import { buildGeneratedPromptHeader } from '../prompt-contract.js';
// ── QA + test routes (Phase 2e modular split) ──────────────────────────
// Extracted from src/server.js — see context/audits/audit-1792-server-split.md §34
// (QA Routes) and §43 (QA Apollo Checks). Plus test-harness routes that
// originally sat in the onboarding block (Phase 2d deliberately left them).
//
// Inline state moved into the factory (QA-only):
//   • QA_TEMPLATES — Tier 2 template registry (~50 lines)
//
// What deliberately STAYS in server.js (shared with non-QA code):
//   • _qaRegistry — populated at createApp init by the _qaInitRegistry IIFE.
//     Used by the queue runner, coordinator routes, MCP server, and the
//     spawn fast-path. Passed via factory.
//   • checkFunctionalPresence + checkSemanticDiff — also called by the spawn
//     fast-path (server.js:8042-8044). Passed via factory.
//   • _draftFixRateLimit — defined at line 2791 (way before the route block).
//     Only used by /qa/draft-fix today, but easier to keep in place than to
//     hoist the definition. Passed via factory.
//   • callSivants, resolveSivantsJwt, resolveGoogleApiKey - module-level
//     helpers in server.js. Passed via factory to avoid circular imports.

import express from 'express';
import { promises as fsp, readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from '../logger.js';
import { isAsarPathSegment } from '../no-asar-fs.js';
import { getSivantsModel, loadConfig, saveConfig } from '../config.js';
import { getSecret } from '../vault.js';
import { chatOnce } from '../chat.js';
import { getAgentWorkService } from '../agent-work-service.js';
import {
  runQaScript, createQaRun, completeQaRun, insertScriptResult,
  getQaResultForPrompt, getQaDetailForPrompt, getQaEnabledDate,
  getQaHistoryAll, getQaHistory, clearQaHistory, clearAllQaHistory,
  setQaScriptDisabled,
} from '../qa.js';
import {
  presenceChecksPath, semanticDiffsPath, autoFixHistoryPath,
} from '../paths.js';
import {
  mergeQubicTheme,
  isQubicThemeBuild,
  _normalizeQubicThemeContent,
  QUBIC_THEME_DETECT_KEYS,
} from '../qubic-theme.js';

export function mountQaRoutes({
  app,
  config,
  requireLocalhost,
  broadcastDeployEvent,
  // Server-owned closure state (declared at createApp scope, used outside QA too):
  _qaRegistry,
  _draftFixRateLimit,
  checkFunctionalPresence,
  checkSemanticDiff,
  // Module-level server.js helpers (passing via factory avoids circular import):
  callSivants,
  resolveSivantsJwt,
  resolveGoogleApiKey,
  // For /api/test/qubic-apollo-theme-merge skeleton-path resolution:
  __dirname: parentDirname,
}) {
  // Re-bind __dirname so the moved code (which used the original module-local
  // const __dirname inside server.js) keeps working unchanged.
  const __dirname = parentDirname;
  // Cluster C reads files via promise-based fs as 'fs.readFile' / 'fs.appendFile'.
  // Re-bind to fsp so the moved source compiles unchanged.
  const fs = fsp;

  // ── Region A: lines 9303-9413 of pre-extraction server.js ──
  // POST /api/test/create-project — register a test project (localhost only). Used by the
  // onboarding regression test harness (scripts/test-onboarding-build.mjs). Not for production.
  app.post('/api/test/create-project', requireLocalhost, express.json(), (req, res) => {
    try {
      const { slug, name, path: projectPath } = req.body || {};
      if (!slug || !name || !projectPath) {
        return res.status(400).json({ ok: false, error: 'slug, name, and path are required' });
      }
      const resolvedPath = resolve(projectPath);
      mkdirSync(resolvedPath, { recursive: true });
      const diskConfig = loadConfig();
      if (!diskConfig.projects) diskConfig.projects = {};
      diskConfig.projects[slug] = {
        path: resolvedPath,
        display_name: name,
        status: 'active',
        context_dir: 'context',
        completion_log: 'COMPLETION_LOG.md',
        handoffDefaultMode: 'inherit',
      };
      saveConfig(diskConfig);
      config.projects[slug] = diskConfig.projects[slug];
      res.json({ ok: true, slug, path: resolvedPath });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // DELETE /api/test/create-project/:slug — deregister a test project (localhost only).
  app.delete('/api/test/create-project/:slug', requireLocalhost, (req, res) => {
    try {
      const { slug } = req.params;
      const diskConfig = loadConfig();
      if (diskConfig.projects?.[slug]) {
        delete diskConfig.projects[slug];
        saveConfig(diskConfig);
      }
      if (config.projects[slug]) delete config.projects[slug];
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/test/qubic-detect-theme — test hook: runs isQubicThemeBuild + _normalizeQubicThemeContent
  // on provided content and returns detection result. Used by variant 4a/4b in the QA stress test.
  app.post('/api/test/qubic-detect-theme', requireLocalhost, express.json(), (req, res) => {
    try {
      const { content } = req.body || {};
      if (typeof content !== 'string') return res.status(400).json({ ok: false, error: 'content string required' });
      const isThemeBuild = isQubicThemeBuild(content);
      const normalizedContent = isThemeBuild ? _normalizeQubicThemeContent(content) : null;
      let normalizedPayload = null;
      if (normalizedContent) {
        try {
          const fb = normalizedContent.indexOf('{');
          const lb = normalizedContent.lastIndexOf('}');
          normalizedPayload = fb !== -1 ? JSON.parse(normalizedContent.slice(fb, lb + 1)) : null;
        } catch { /* ignore */ }
      }
      res.json({ ok: true, isThemeBuild, normalizedContent, normalizedPayload });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  async function handleQubicThemeMergeTest(req, res) {
    try {
      const { project, themeFile } = req.body || {};
      if (!project || typeof project !== 'string') return res.status(400).json({ ok: false, error: 'project required' });
      if (!themeFile || typeof themeFile !== 'string') return res.status(400).json({ ok: false, error: 'themeFile required' });
      if (!(themeFile === 'theme.js' || themeFile === 'src/theme.js' || themeFile === 'theme.json')) {
        return res.status(400).json({ ok: false, error: 'themeFile must be theme.js, src/theme.js, or theme.json' });
      }
      const projectConfig = config.projects[project];
      if (!projectConfig) return res.status(404).json({ ok: false, error: `Project '${project}' not found` });
      const projectPath = projectConfig.path;
      const themePath = join(projectPath, themeFile);
      if (!existsSync(themePath)) return res.status(404).json({ ok: false, error: `${themeFile} not found in project` });

      let themeContent = readFileSync(themePath, 'utf8');
      if (!themeContent) {
        await new Promise(r => setTimeout(r, 50));
        themeContent = readFileSync(themePath, 'utf8');
      }
      const firstBrace = themeContent.indexOf('{');
      const lastBrace = themeContent.lastIndexOf('}');
      if (firstBrace === -1 || lastBrace <= firstBrace) return res.status(400).json({ ok: false, error: 'No object found in theme file' });

      const themeObj = Function(`"use strict"; return (${themeContent.slice(firstBrace, lastBrace + 1)})`)();
      const hasThemeKey = Object.keys(themeObj).some(k => QUBIC_THEME_DETECT_KEYS.has(k));
      if (!hasThemeKey) return res.status(400).json({ ok: false, error: 'No whitelisted CSS-var keys found — not a valid theme file' });

      const fontImport = themeObj.font_import || null;
      delete themeObj.font_import;

      let skeletonPath = join(__dirname, '..', 'defaults', 'qubic-skeleton.html');
      if (!existsSync(skeletonPath) && process.resourcesPath) {
        const packaged = join(process.resourcesPath, 'defaults', 'qubic-skeleton.html');
        if (existsSync(packaged)) skeletonPath = packaged;
      }
      if (!existsSync(skeletonPath)) return res.status(500).json({ ok: false, error: 'Skeleton not found' });

      const merged = mergeQubicTheme(readFileSync(skeletonPath, 'utf8'), themeObj, fontImport);
      writeFileSync(join(projectPath, 'index.html'), merged.html, 'utf8');
      const checks = {
        font: /--font:/.test(merged.html),
        font_import: !fontImport || merged.html.includes("@import url('https://fonts."),
        bg: merged.html.includes('--bg:'),
        p1_color: merged.html.includes('--p1-color:'),
      };
      res.json({ ok: true, success: true, keysApplied: merged.keysApplied, bytes: merged.html.length, checks });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }

  // POST /api/test/qubic-apollo-theme-merge — test hook: simulates the Apollo auto-merge guard
  // for a given project + themeFile (e.g. 'theme.js' or 'src/theme.js'). Used by variant 4c.
  app.post('/api/test/qubic-apollo-theme-merge', requireLocalhost, express.json(), handleQubicThemeMergeTest);

  // POST /api/test/qubic-flash-theme-merge — compatibility alias for the Flash-named
  // onboarding regression route. Calls mergeQubicTheme directly; no self-HTTP hop.
  app.post('/api/test/qubic-flash-theme-merge', requireLocalhost, express.json(), handleQubicThemeMergeTest);

  app.get('/api/test/qubic-flash-theme-merge', requireLocalhost, (_req, res) => {
    try {
      const html = mergeQubicTheme(readFileSync(join(__dirname, '..', 'defaults', 'qubic-skeleton.html'), 'utf8'), {
        bg: '#111111',
        p1_color: '#ffffff',
        font_family: "'Orbitron', sans-serif",
      }, 'https://fonts.googleapis.com/css2?family=Orbitron&display=swap').html;
      res.json({
        ok: true,
        success: true,
        checks: {
          font: html.includes("--font: 'Orbitron', sans-serif;"),
          font_import: html.includes("@import url('https://fonts.googleapis.com"),
          bg: html.includes('--bg: #111111;'),
          p1_color: html.includes('--p1-color: #ffffff;'),
        },
      });
    } catch (err) {
      res.status(500).json({ ok: false, success: false, error: err.message });
    }
  });


  // ── Region B: lines 14126-14586 of pre-extraction server.js ──
  // ── Tier 2: QA Template Registry ─────────────────────────────────────────
  const QA_TEMPLATES = [
    {
      id: 'ui-smoke-test',
      name: 'UI Smoke Test',
      description: 'Click every nav item and button via Playwright, assert no JS errors or blank panels',
      requires: ['playwright'],
      prerequisite: 'dev_server',
      tier: 2,
      basePrompt: `Generate a Playwright test script (.mjs) for an Orbit QA smoke test.
The script must:
- Launch a Chromium browser pointing at the dev server (default http://localhost:3000 or read from env).
- Click every navigation item and major button visible on the page.
- Listen for console errors (page.on('console')) and assert zero JS errors.
- Assert no panel/section is blank (check innerText.trim().length > 0 for major content areas).
- If the dev server is not running, output { "script": "ui-smoke-test", "pass": true, "skipped": true, "checks": [], "failed": [], "duration_ms": 0 } and exit 0.
- Output valid Orbit QA JSON: { "script": "ui-smoke-test", "pass": boolean, "checks": [{ "name": string, "pass": boolean, "message": string }], "failed": [{ "name": string, "message": string }], "duration_ms": number }
- Exit 0 if pass, exit 1 if fail.
- Use a 30-second timeout per page action.
- Wrap everything in an async IIFE.`
    },
    {
      id: 'state-persistence',
      name: 'State Persistence',
      description: 'Verify app state (config, layout, settings) survives a restart',
      requires: [],
      prerequisite: null,
      tier: 2,
      basePrompt: `Generate a Node.js script (.mjs) for an Orbit QA state persistence test.
The script must:
- Read the project's config/state files (e.g. config.json, settings files, Orbit data directory).
- Verify critical fields exist and have valid values (not null, not empty).
- Check that saved state matches expected schema (keys present, types correct).
- Use actual config paths discovered from the project's file structure.
- Output valid Orbit QA JSON: { "script": "state-persistence", "pass": boolean, "checks": [{ "name": string, "pass": boolean, "message": string }], "failed": [{ "name": string, "message": string }], "duration_ms": number }
- Exit 0 if pass, exit 1 if fail.
- Wrap everything in an async IIFE.`
    },
    {
      id: 'api-health',
      name: 'API Health',
      description: 'All configured API endpoints return expected status codes',
      requires: [],
      prerequisite: 'dev_server',
      tier: 2,
      basePrompt: `Generate a Node.js script (.mjs) for an Orbit QA API health check.
The script must:
- Make HTTP requests (using native fetch) to every API endpoint found in the project's route definitions.
- Verify each returns the expected HTTP status code (200 for GET, etc.).
- If the server is not running, output { "script": "api-health", "pass": true, "skipped": true, "checks": [], "failed": [], "duration_ms": 0 } and exit 0.
- Output valid Orbit QA JSON: { "script": "api-health", "pass": boolean, "checks": [{ "name": string, "pass": boolean, "message": string }], "failed": [{ "name": string, "message": string }], "duration_ms": number }
- Exit 0 if pass, exit 1 if fail.
- Use a 10-second timeout per request.
- Wrap everything in an async IIFE.`
    }
  ];

  // GET /qa/templates — list templates with enabled/script_exists flags per project
  app.get('/qa/templates', (req, res) => {
    const slug = req.query.project;
    const project = slug ? config.projects[slug] : null;
    const projectQaDir = project?.path ? resolve(project.path, 'scripts/qa') : null;

    const templates = QA_TEMPLATES.map(t => {
      const scriptFile = `${t.id}.mjs`;
      const scriptExists = projectQaDir ? existsSync(resolve(projectQaDir, scriptFile)) : false;
      const registryEntry = _qaRegistry.get(t.id);
      return {
        id: t.id,
        name: t.name,
        description: t.description,
        requires: t.requires,
        prerequisite: t.prerequisite,
        tier: t.tier,
        enabled: !!registryEntry,
        script_exists: scriptExists,
        last_result: registryEntry?.last_result || null,
        last_run_at: registryEntry?.last_run_at || null,
      };
    });
    res.json({ templates });
  });

  // POST /qa/templates/:id/generate — use Apollo to generate a customized script
  app.post('/qa/templates/:id/generate', express.json(), async (req, res) => {
    const template = QA_TEMPLATES.find(t => t.id === req.params.id);
    if (!template) return res.status(404).json({ error: `Template '${req.params.id}' not found.` });

    const slug = req.body.project;
    const project = slug ? config.projects[slug] : null;
    if (!project?.path) return res.status(400).json({ error: 'Valid project with path required.' });

    // Gather project context: file tree (top 2 levels) + CLAUDE.md if present
    let fileTree = '';
    try {
      const listDir = (dir, prefix = '', depth = 0) => {
        if (depth > 2) return '';
        let out = '';
        const entries = readdirSync(dir, { withFileTypes: true })
          .filter(e => !e.name.startsWith('.') && e.name !== 'node_modules')
          .slice(0, 50);
        for (const e of entries) {
          out += prefix + (e.isDirectory() ? e.name + '/' : e.name) + '\n';
          if (e.isDirectory() && !isAsarPathSegment(join(dir, e.name)) && depth < 2) {
            out += listDir(resolve(dir, e.name), prefix + '  ', depth + 1);
          }
        }
        return out;
      };
      fileTree = listDir(project.path);
    } catch { fileTree = '(could not read project directory)'; }

    let claudeMd = '';
    try {
      const claudePath = resolve(project.path, 'CLAUDE.md');
      if (existsSync(claudePath)) claudeMd = readFileSync(claudePath, 'utf8').slice(0, 3000);
    } catch { /* ignore */ }

    const apolloPrompt = `You are generating a QA test script for the project "${slug}".

${template.basePrompt}

## Project file structure:
\`\`\`
${fileTree}
\`\`\`

${claudeMd ? `## Project CLAUDE.md (excerpt):\n\`\`\`\n${claudeMd}\n\`\`\`` : ''}

IMPORTANT: Output ONLY the JavaScript code. No markdown fences, no explanations. The code must be a complete, runnable .mjs file.`;

    // Call Apollo via chatOnce — prefer google/gemini, fallback to anthropic.
    // Resolve API key: try multiple candidate names (consistent with Apollo AI window logic).
    let apiKey = null;
    let provider = 'google';
    let model = getSivantsModel('apollo_chat', loadConfig());

    const googleCandidates = ['google', 'gemini', 'google-api', 'gemini-api', 'google_api_key', 'GOOGLE_API_KEY'];
    for (const name of googleCandidates) {
      try { apiKey = getSecret(name); if (apiKey) break; } catch { /* ignore */ }
    }

    if (!apiKey) {
      try {
        apiKey = getSecret('anthropic');
        if (apiKey) {
          provider = 'anthropic';
          model = 'claude-haiku-5-5';
        }
      } catch { /* ignore */ }
    }

    if (!apiKey) {
      return res.status(400).json({ error: 'No API key for Apollo (google/gemini/anthropic) found in vault.' });
    }

    try {
      const { text } = await chatOnce({
        messages: [{ role: 'user', content: apolloPrompt }],
        provider,
        model,
        apiKey,
        systemPrompt: 'You are a QA script generator. Output only valid JavaScript code, no markdown fences or commentary.',
      });
      // Strip any accidental markdown fences
      let code = text.trim();
      if (code.startsWith('```')) {
        code = code.replace(/^```(?:javascript|js|mjs)?\n?/, '').replace(/\n?```$/, '');
      }
      res.json({ ok: true, code, template_id: template.id, provider, model });
    } catch (err) {
      res.status(500).json({ error: `Apollo generation failed: ${err.message}` });
    }
  });

  // POST /qa/templates/:id/save — save generated script to project's scripts/qa/ dir
  app.post('/qa/templates/:id/save', express.json(), requireLocalhost, (req, res) => {
    const template = QA_TEMPLATES.find(t => t.id === req.params.id);
    if (!template) return res.status(404).json({ error: `Template '${req.params.id}' not found.` });

    const { code, project: slug } = req.body;
    if (!code || typeof code !== 'string') return res.status(400).json({ error: '"code" field is required.' });

    const project = slug ? config.projects[slug] : null;
    if (!project?.path) return res.status(400).json({ error: 'Valid project with path required.' });

    const qaDir = resolve(project.path, 'scripts/qa');
    try { mkdirSync(qaDir, { recursive: true }); } catch { /* already exists */ }

    const scriptPath = resolve(qaDir, `${template.id}.mjs`);
    writeFileSync(scriptPath, code, 'utf8');

    // Register in _qaRegistry so it appears in scripts list and can be run
    if (!_qaRegistry.has(template.id)) {
      _qaRegistry.set(template.id, { name: template.id, enabled: true, last_result: null, last_run_at: null });
    }

    log(`[qa] Saved template script: ${template.id}.mjs for project ${slug}`);
    res.json({ ok: true, path: scriptPath, registered: true });
  });

  // Run a QA script by name
  app.get('/qa/run/:scriptName', async (req, res) => {
    const { scriptName } = req.params;
    const slug = req.query.project;
    if (!slug) return res.status(400).json({ error: '"project" query parameter is required.' });
    const project = config.projects[slug];
    if (!project) return res.status(404).json({ error: `Project '${slug}' not found.` });
    if (!project.path) return res.status(400).json({ error: `Project '${slug}' has no path configured.` });

    // Validate script name — alphanumeric + hyphens only (no path traversal)
    if (!/^[a-zA-Z0-9-]+$/.test(scriptName)) {
      return res.status(400).json({ error: 'Invalid script name. Only alphanumeric characters and hyphens allowed.' });
    }

    try {
      const entry = _qaRegistry.get(scriptName);
      const scope = entry?.scope === 'universal' ? 'universal' : 'project';
      const result = await runQaScript(scriptName, project.path, { scope });
      // Update registry entry so GET /qa/scripts reflects latest result
      if (entry) { entry.last_result = result; entry.last_run_at = new Date().toISOString(); }
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // List registered QA scripts with metadata
  app.get('/qa/scripts', (_req, res) => {
    res.json({ scripts: Array.from(_qaRegistry.values()) });
  });

  // Save a QA script (from Apollo "Save to scripts/qa/" action)
  app.put('/qa/scripts/:slug/:name', requireLocalhost, express.json(), (req, res) => {
    const { slug, name } = req.params;
    if (!/^[a-zA-Z0-9-]+$/.test(name)) return res.status(400).json({ error: 'Invalid script name' });
    const project = config.projects[slug];
    if (!project?.path) return res.status(404).json({ error: `Project '${slug}' not found or has no path` });
    const content = req.body?.content;
    if (typeof content !== 'string') return res.status(400).json({ error: '"content" field required' });
    try {
      const qaDir = join(project.path, 'scripts', 'qa');
      mkdirSync(qaDir, { recursive: true });
      const filePath = join(qaDir, `${name}.mjs`);
      writeFileSync(filePath, content, 'utf8');
      // Register in registry if not already present
      if (!_qaRegistry.has(name)) {
        _qaRegistry.set(name, { name, enabled: true, last_result: null, last_run_at: null });
      }
      log(`[qa] Apollo saved script: ${filePath}`);
      res.json({ ok: true, path: `scripts/qa/${name}.mjs` });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Toggle a script enabled/disabled
  app.post('/qa/scripts/:name/toggle', requireLocalhost, (req, res) => {
    const entry = _qaRegistry.get(req.params.name);
    if (!entry) return res.status(404).json({ error: 'Script not found' });
    entry.enabled = !entry.enabled;
    // M2 (#3083): persist the disabled flag so it survives restarts. Write to DB
    // AND in-memory; in-memory above already flipped, DB mirrors it here.
    try {
      setQaScriptDisabled(entry.name, !entry.enabled);
    } catch (err) {
      log(`[qa] Failed to persist disabled flag for ${entry.name}: ${err.message}`);
    }
    res.json({ name: entry.name, enabled: entry.enabled });
  });

  // Store a completed QA run result
  app.post('/qa/results', express.json(), (req, res) => {
    const { project, prompt_number, triggered_by, scripts } = req.body || {};
    if (!project) return res.status(400).json({ error: '"project" field is required.' });
    if (!Array.isArray(scripts) || scripts.length === 0) {
      return res.status(400).json({ error: '"scripts" must be a non-empty array of script results.' });
    }

    try {
      const scriptNames = scripts.map(s => s.script_name);
      const runId = createQaRun({ project, prompt_number, triggered_by, scripts_run: scriptNames });

      let pass_count = 0, fail_count = 0, flaky_count = 0, skipped_count = 0, environment_error_count = 0;

      for (const s of scripts) {
        const r = s.result || (s.pass ? 'pass' : 'fail');
        insertScriptResult(runId, {
          script_name: s.script_name,
          result: r,
          checks_json: s.checks || null,
          failed_json: s.failed || null,
          duration_ms: s.duration_ms || 0,
          stderr: s.stderr || null,
        });
        if (r === 'pass') pass_count++;
        else if (r === 'fail') fail_count++;
        else if (r === 'flaky') flaky_count++;
        else if (r === 'skipped') skipped_count++;
        else if (r === 'environment_error') {
          environment_error_count++;
          log(`[qa] Setup error on script ${s.script_name}: ${s.environment_error || 'unknown'}`);
        }
      }

      completeQaRun(runId, { pass_count, fail_count, flaky_count, skipped_count, environment_error_count });
      res.json({ ok: true, run_id: runId, pass_count, fail_count, flaky_count, skipped_count, environment_error_count });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Get badge result for a single prompt
  app.get('/qa/result/:project/:promptNumber', (req, res) => {
    const { project: slug, promptNumber } = req.params;
    try {
      const qaResult = getQaResultForPrompt(slug, promptNumber);
      const enabledDate = getQaEnabledDate(slug);
      res.json({ qa_result: qaResult, enabled_date: enabledDate });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Get full script-level QA detail for a single prompt
  app.get('/qa/detail/:project/:promptNumber', (req, res) => {
    const { project: slug, promptNumber } = req.params;
    try {
      const detail = getQaDetailForPrompt(slug, promptNumber);
      const enabledDate = getQaEnabledDate(slug);
      res.json({ detail, enabled_date: enabledDate });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Get QA run history — global (all projects) or per-project
  app.get('/qa/history', (req, res) => {
    try {
      const history = getQaHistoryAll(100);
      res.json(history);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/qa/history/:project', (req, res) => {
    const { project: slug } = req.params;
    try {
      const history = getQaHistory(slug);
      res.json(history);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Run all enabled QA scripts for a project (manual trigger)
  app.post('/qa/run-all/:project', requireLocalhost, async (req, res) => {
    const slug = req.params.project;
    const project = config.projects[slug];
    if (!project) return res.status(404).json({ error: `Project '${slug}' not found.` });
    if (!project.path) return res.status(400).json({ error: `Project '${slug}' has no path configured.` });

    try {
      const availableNames = Array.from(_qaRegistry.keys()).filter(n => {
        const entry = _qaRegistry.get(n);
        return entry && entry.enabled;
      });
      if (availableNames.length === 0) return res.json({ ok: true, message: 'No enabled scripts found.', run_id: null });

      const runId = createQaRun({
        project: slug,
        prompt_number: null,
        triggered_by: 'manual',
        scripts_run: availableNames,
      });

      // Respond immediately so the caller isn't blocked
      res.json({ ok: true, run_id: runId, scripts: availableNames });

      // Run scripts in the background (sequential to avoid races)
      let pass_count = 0, fail_count = 0, flaky_count = 0, skipped_count = 0, environment_error_count = 0;
      for (const scriptName of availableNames) {
        const regEntry = _qaRegistry.get(scriptName);
        const scope = regEntry?.scope === 'universal' ? 'universal' : 'project';
        const result = await runQaScript(scriptName, project.path, { scope });
        insertScriptResult(runId, {
          script_name: scriptName,
          result: result.result,
          checks_json: result.checks || null,
          failed_json: result.failed || null,
          duration_ms: result.duration_ms || 0,
          stderr: result.stderr || null,
          scope: result.scope || scope,
        });
        if (regEntry) { regEntry.last_result = result; regEntry.last_run_at = new Date().toISOString(); }

        if (result.result === 'pass') pass_count++;
        else if (result.result === 'fail') fail_count++;
        else if (result.result === 'flaky') flaky_count++;
        else if (result.result === 'skipped') skipped_count++;
        else if (result.result === 'environment_error') {
          environment_error_count++;
          log(`[qa] Setup error on script ${scriptName}: ${result.environment_error || 'unknown'}`);
        }
      }
      completeQaRun(runId, { pass_count, fail_count, flaky_count, skipped_count, environment_error_count });

      log(`[QA] run-all complete: ${slug} run=${runId} pass=${pass_count} fail=${fail_count} setup_error=${environment_error_count}`);
      broadcastDeployEvent({
        type: 'qa:result',
        runId,
        promptNumber: null,
        project: slug,
        pass_count,
        fail_count,
        flaky_count,
        skipped_count,
        environment_error_count,
      });
    } catch (err) {
      log(`[QA] run-all error: ${err.message}`);
      if (!res.headersSent) res.status(500).json({ error: err.message });
    }
  });

  // Clear QA history for a project
  app.post('/qa/history/:project/clear', requireLocalhost, (req, res) => {
    try {
      const count = clearQaHistory(req.params.project);
      res.json({ ok: true, deleted: count });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Clear all QA history
  app.post('/qa/history/clear-all', requireLocalhost, (req, res) => {
    try {
      const count = clearAllQaHistory();
      res.json({ ok: true, deleted: count });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Delete a user-defined QA script from a project's scripts/qa/ directory
  app.delete('/qa/scripts/:name', requireLocalhost, (req, res) => {
    const { name } = req.params;
    const slug = req.query.project;
    if (!slug) return res.status(400).json({ error: '"project" query param is required.' });
    const project = config.projects[slug];
    if (!project?.path) return res.status(404).json({ error: `Project '${slug}' not found or has no path.` });
    // Only alphanumeric + hyphens — no path traversal
    if (!/^[a-zA-Z0-9-]+$/.test(name)) return res.status(400).json({ error: 'Invalid script name.' });
    const scriptPath = join(project.path, 'scripts', 'qa', `${name}.mjs`);
    try {
      if (!existsSync(scriptPath)) return res.status(404).json({ error: 'Script file not found.' });
      unlinkSync(scriptPath);
      _qaRegistry.delete(name);
      res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });


  // ── Region C: lines 16672-16896 of pre-extraction server.js ──
  // POST /qa/presence-check/:project/:promptNumber — manual re-run of presence check
  app.post('/qa/presence-check/:project/:promptNumber', async (req, res) => {
    const slug = req.params.project;
    const promptNum = parseInt(req.params.promptNumber, 10);
    const projectConfig = config.projects[slug];
    if (!projectConfig) return res.status(404).json({ error: `Project '${slug}' not found.` });
    try {
      const logPath = join(projectConfig.path, projectConfig.completion_log || 'COMPLETION_LOG.md');
      const { parseCompletionEntriesAsync } = await import('../parser.js');
      const entries = await parseCompletionEntriesAsync(logPath, 0, promptNum);
      const entry = entries[0];
      if (!entry) return res.status(404).json({ error: `No completion entry found for prompt #${promptNum}.` });
      checkFunctionalPresence(slug, projectConfig.path, promptNum, entry.notes || '', entry.commit || '').catch(() => {});
      res.json({ queued: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /qa/semantic-diff/:project/:promptNumber — manual re-run of semantic diff
  app.post('/qa/semantic-diff/:project/:promptNumber', async (req, res) => {
    const slug = req.params.project;
    const promptNum = parseInt(req.params.promptNumber, 10);
    const projectConfig = config.projects[slug];
    if (!projectConfig) return res.status(404).json({ error: `Project '${slug}' not found.` });
    try {
      const logPath = join(projectConfig.path, projectConfig.completion_log || 'COMPLETION_LOG.md');
      const { parseCompletionEntriesAsync } = await import('../parser.js');
      const entries = await parseCompletionEntriesAsync(logPath, 0, promptNum);
      const entry = entries[0];
      if (!entry) return res.status(404).json({ error: `No completion entry found for prompt #${promptNum}.` });
      checkSemanticDiff(slug, projectConfig.path, promptNum, entry.description || '', entry.notes || '', entry.commit || '').catch(() => {});
      res.json({ queued: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /qa/apollo-checks — returns recent presence check failures + semantic diff failures
  app.get('/qa/apollo-checks', async (_req, res) => {
    const results = [];
    try {
      let raw = '';
      try { raw = await fs.readFile(presenceChecksPath, 'utf8'); } catch { /* no file yet */ }
      for (const line of raw.split('\n').filter(l => l.trim())) {
        try {
          const e = JSON.parse(line);
          if (e.missing?.length > 0) results.push({ type: 'presence_check', ...e });
        } catch { /* skip invalid */ }
      }
    } catch { /* ignore */ }
    try {
      let raw = '';
      try { raw = await fs.readFile(semanticDiffsPath, 'utf8'); } catch { /* no file yet */ }
      for (const line of raw.split('\n').filter(l => l.trim())) {
        try {
          const e = JSON.parse(line);
          if (e.match === 'mismatch' || e.match === 'partial' || e.missing?.length > 0 || e.unintentional_deletions?.length > 0) {
            results.push({ type: 'semantic_diff', ...e });
          }
        } catch { /* skip invalid */ }
      }
    } catch { /* ignore */ }
    results.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    res.json(results.slice(0, 50));
  });

  // POST /qa/draft-fix/:project/:promptNumber — a ready-made corrective prompt.
  // #8582 — no model drafts it: the button gets a fix prompt built from the
  // failure evidence and the drafting job is recorded for the connected agent.
  app.post('/qa/draft-fix/:project/:promptNumber', express.json(), async (req, res) => {
    const slug = req.params.project;
    const promptNum = parseInt(req.params.promptNumber, 10);
    const { type } = req.body; // 'presence_check' or 'semantic_diff'

    if (type !== 'presence_check' && type !== 'semantic_diff') {
      return res.status(400).json({ error: 'type must be presence_check or semantic_diff' });
    }

    const projectConfig = config.projects[slug];
    if (!projectConfig) return res.status(404).json({ error: `Project '${slug}' not found.` });

    // Rate limit: 1 draft per project+promptNumber per minute
    const rlKey = `${slug}:${promptNum}`;
    const lastDraft = _draftFixRateLimit.get(rlKey) || 0;
    if (Date.now() - lastDraft < 60000) {
      return res.status(429).json({ error: 'Please wait before generating another draft' });
    }

    // Get completion entry (notes + description)
    let completionNotes = '';
    let promptDescription = '';
    try {
      const logPath = join(projectConfig.path, projectConfig.completion_log || 'COMPLETION_LOG.md');
      const { parseCompletionEntriesAsync } = await import('../parser.js');
      const entries = await parseCompletionEntriesAsync(logPath, 0, promptNum);
      if (entries[0]) {
        completionNotes = entries[0].notes || '';
        promptDescription = entries[0].description || '';
      }
    } catch { /* proceed without completion data */ }

    // Get latest failure entry from JSONL
    let failureEntry = null;
    const srcPath = type === 'presence_check' ? presenceChecksPath : semanticDiffsPath;
    try {
      let raw = '';
      try { raw = await fs.readFile(srcPath, 'utf8'); } catch { /* no file */ }
      const lines = raw.split('\n').filter(l => l.trim());
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const e = JSON.parse(lines[i]);
          if (e.project === slug && e.promptNumber === promptNum) {
            if (type === 'presence_check' && e.status === 'failed') { failureEntry = e; break; }
            if (type === 'semantic_diff' && (e.match === 'mismatch' || e.match === 'partial')) { failureEntry = e; break; }
          }
        } catch { /* skip */ }
      }
    } catch { /* ignore */ }

    if (!failureEntry) return res.status(404).json({ error: `No failure entry found for prompt #${promptNum}` });

    // Detect source files from completion notes (same heuristic as checkFunctionalPresence)
    const notes = completionNotes || '';
    const fileMatches = [...notes.matchAll(/((?:src|lib|test|tests|scripts|app)\/[a-zA-Z0-9_\-\/]+\.(js|ts|tsx|jsx|html|css|json|md|mjs))/g)].map(m => m[1]);
    const extras = [];
    if (/dashboard\.html|UI|banner|badge|panel/i.test(notes)) extras.push('src/dashboard.html');
    if (/server\.js|REST endpoint|route\b/i.test(notes)) extras.push('src/server.js');
    if (/tools\.js|MCP tool/i.test(notes)) extras.push('src/tools.js');
    if (/\bpaths\.js\b/i.test(notes)) extras.push('src/paths.js');
    const rawFiles = [...new Set([...fileMatches, ...extras])];

    // Read file content (cap at 8k chars per file)
    const FILE_CAP = 8000;
    let fileContextStr = '';
    for (const relPath of rawFiles) {
      try {
        const fp = join(projectConfig.path, relPath);
        const content = await fs.readFile(fp, 'utf8');
        fileContextStr += `\n\n=== ${relPath} ===\n${content.slice(0, FILE_CAP)}`;
      } catch { /* skip unreadable file */ }
    }

    // Project display name
    const projectName = projectConfig.project || slug;

    // Build failure context string
    let failureContext = '';
    if (type === 'presence_check') {
      failureContext = `Tier 1.5 (Functional Presence Check) FAILED for Prompt #${promptNum}:\nMissing: ${JSON.stringify(failureEntry.missing)}\nPartial: ${JSON.stringify(failureEntry.partial || [])}`;
    } else {
      failureContext = `Tier 3 (Semantic Diff) FAILED for Prompt #${promptNum}:\nMatch: ${failureEntry.match}\nMissing: ${JSON.stringify(failureEntry.missing || [])}\nUnintentional deletions: ${JSON.stringify(failureEntry.unintentional_deletions || [])}\nNotes: ${failureEntry.notes || ''}`;
    }

    const readyPrompt = [
      `[${projectName}] Prompt #NEXT — Fix: QA check failure for #${promptNum}`,
      'complexity: low',
      'audit: false',
      '',
      '## Context',
      `Original prompt #${promptNum}: ${promptDescription || '(no description recorded)'}`,
      notes ? `Completion notes: ${notes}` : 'Completion notes: (none recorded)',
      '',
      failureContext,
      rawFiles.length ? `\nFiles named in the notes: ${rawFiles.join(', ')}` : '',
      '',
      '## Task',
      `Address the missing or failed items listed above so prompt #${promptNum} fully delivers what it described. Keep the change scoped to those items.`,
      '',
      '## Verification',
      '- Each listed missing or partial item is present and working',
      '- Relevant tests or syntax checks pass',
      '- All changes committed with a descriptive message referencing #NEXT',
    ].filter(line => line !== null).join('\n');

    try {
      _draftFixRateLimit.set(rlKey, Date.now());
      const agentWork = getAgentWorkService();
      const target = `${promptNum}:${type}`;
      const done = agentWork.latestResult({ project: slug, kind: 'qa_draft_fix', target });
      const recorded = done?.result?.draftPrompt ? null : agentWork.record({
        project: slug,
        kind: 'qa_draft_fix',
        target,
        input: {
          project: slug,
          promptNumber: promptNum,
          failureType: type,
          promptDescription,
          completionNotes: notes,
          failure: failureContext,
          files: rawFiles,
          readyPrompt,
        },
      });

      // Append draft action to auto-fix history
      const histEntry = JSON.stringify({
        timestamp: new Date().toISOString(),
        project: slug,
        promptNumber: promptNum,
        failureType: type,
        action: 'drafted',
      }) + '\n';
      await fs.appendFile(autoFixHistoryPath, histEntry, 'utf8').catch(() => {});

      const draft = done?.result?.draftPrompt || readyPrompt;
      res.json({
        draftPrompt: buildGeneratedPromptHeader(draft, { project: projectName, title: 'Fix QA check failure', complexity: 'low' }),
        source: done ? 'agent' : 'ready_made',
        agentWork: done ? { id: done.id, status: done.status } : recorded?.receipt || null,
        agentPrompt: recorded?.prompt || null,
      });
    } catch (err) {
      _draftFixRateLimit.delete(rlKey);
      res.status(500).json({ error: err.message });
    }
  });

  // POST /qa/auto-fix-audit — append audit entry for approve/open_in_chat/dismissed actions
  app.post('/qa/auto-fix-audit', express.json(), async (req, res) => {
    const { project, promptNumber, failureType, action, queueId } = req.body;
    if (!project || !promptNumber || !failureType || !action) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    const entry = JSON.stringify({
      timestamp: new Date().toISOString(),
      project,
      promptNumber,
      failureType,
      action,
      ...(queueId != null ? { queueId } : {}),
    }) + '\n';
    await fs.appendFile(autoFixHistoryPath, entry, 'utf8').catch(() => {});
    res.json({ ok: true });
  });
}
