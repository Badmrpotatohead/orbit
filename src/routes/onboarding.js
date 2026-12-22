// ── Onboarding + Qubic routes (Phase 2d modular split) ─────────────────
// Extracted from src/server.js — see context/audits/audit-1792-server-split.md §26.
//
// Mounts on the passed Express app:
//   • GET  /onboarding/generate                  — substituted onboarding markdown download
//   • POST /onboarding/create-demo-project       — bootstrap a "Daily Dev Quote" demo project
//   • POST /api/onboarding/welcome-credits       — deprecated stub
//   • GET  /api/onboarding/template-path         — returns substituted template path for a provider
//   • GET  /api/onboarding/urls                  — returns Orbit + MCP URL pair
//   • POST /api/onboarding/install-qubic         — auto-install default Qubic project
//   • GET  /api/onboarding/download-qubic        — download Qubic game as qubic.html
//   • GET  /api/onboarding/state                 — full onboarding state machine snapshot
//   • POST /api/onboarding/milestone             — set an onboarding milestone to true
//   • POST /api/onboarding/path                  — record chosen onboarding path
//   • POST /api/onboarding/complete              — idempotent; sets completedOnboarding + firstLaunchCompleted
//   • GET  /qubic-preview                        — serve Qubic index.html via http
//   • GET  /qubic-preview/*splat                 — serve Qubic project assets
//   • GET  /style.css, /script.js                — root-relative Qubic asset fallbacks
//   • GET  /api/qubic/apollo-move                — health check
//   • POST /api/qubic/apollo-move                — basic-strategy Qubic move engine
//   • GET  /api/qubic/state                      — current Qubic game state stub
//   • POST /api/qubic/build-from-theme           — build themed Qubic from JSON payload
//   • POST /api/qubic/apply-theme-js             — apply theme.js (Flash fallback path)
//   • POST /api/qubic/embed-icons                — embed icons + commit to Qubic project
//   • GET  /api/onboarding/guide                 — serves orbit-reference.md
//   • POST /api/onboarding/generate-icon         — Apollo-generated icon prompt (Flux Schnell locked)
//
// Inline helpers also moved (sat between routes in the original block):
//   • _resolveQubicSkeletonPath, _installQubicProject (Region A1)
//   • _qubicWinLinesCache, _qubicWinLines, _qubicCellValues, /style.css + /script.js
//     asset-serving loop (Region B)
//
// What deliberately STAYS in server.js (not extracted in this phase):
//   • _ONBOARDING_PART1_BLOCKS, _VALID_ONBOARDING_PROVIDERS,
//     _writeSubstitutedOnboardingTemplate, _resolveOnboardingTemplatePath,
//     _resolveOnboardingTemplateSrcPath — large helper block (~200 lines) that
//     several routes call. Could move in a future Phase 2e cleanup.
//   • _getOnboardingUrls — also called by the OAuth/MCP-discovery code, so it
//     is shared with non-onboarding callers and stays at the createApp scope.
//   • /api/builder/status (server.js:9479) — sits inside Region A but uses
//     module-level state (_claudeCliFound, _geminiHealthy, GOOGLE_KEY_CANDIDATES).
//     Not an onboarding route per the audit. Stays.
//   • Test hooks /api/test/qubic-detect-theme, /api/test/qubic-apollo-theme-merge
//     and journey routes /api/journey/* — different concerns, stay.
//   • Project-settings, sidebar-icon, and Apollo routes that sit between
//     Region B and Region C — different concerns, stay.
//
// mergeQubicTheme + friends are imported directly from ../qubic-theme.js per
// the Phase 2d brief — they have no closure state.

import express from 'express';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, copyFileSync, renameSync, unlinkSync, statSync, appendFileSync } from 'node:fs';
import { join, dirname, resolve, extname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { log } from '../logger.js';
import { keyOutFlatBackground } from '../image-cutout-fallback.js';
import { localServiceUrl } from '../local-origin.js';
import { orbitDir } from '../paths.js';
import { loadConfig, mutateConfig, patchProject, saveConfig, resolveCanonicalProjectsRoot } from '../config.js';
import { scaffoldProject } from '../project-scaffold.js';
import { ensureProjectRuleFiles } from '../project-rule-file-service.js';
import { buildAllStatusesAsync, parseCompletionEntriesAsync } from '../parser.js';
import { journeyLog, fireEvent } from '../journey.js';
import { spawnAgent } from '../spawn-helpers.js';
import { PROJECT_REGISTRATION_SOURCES, registerProject, getProjectGitSetupStatus, retryProjectGitSetup, isProjectGitSetupPending } from '../project-registration.js';
import { getGitCapability, sanitizeGitFailure } from '../git-capability.js';
import { configureUserGitIdentity } from '../project-git-initializer.js';
import { installGitPrerequisite } from '../git-prerequisite-installer.js';
import { homedir } from 'node:os';
import { protectedAppend, protectedWrite } from '../protected-write.js';
import {
  GUIDED_ONBOARDING_STATE_ORDER,
  VALID_ONBOARDING_MILESTONE_KEYS,
} from '../apollo/onboarding-milestones.js';
import {
  buildProgressPayloadFromGuidedState,
  isGuidedOnboardingEngaged,
  normalizeApolloGuidedOnboardingState,
  reconcileGuidedOnboardingAtTurnStart,
  transitionGuidedOnboardingState,
} from '../apollo/onboarding-state.js';
import { mintOnboardingPathChoiceNonce, setOnboardingPath } from '../apollo/bindings/operate.js';
import {
  mergeQubicTheme,
  mergeQubicVibe,
  isQubicThemeBuild,
  _normalizeQubicThemeContent,
  validateQubicFontImport,
  QUBIC_THEME_DETECT_KEYS,
} from '../qubic-theme.js';

const ONBOARDING_ERROR_CODE = 'invalid_setup';
const ONBOARDING_ERROR_MESSAGE = 'Setup failed. Please check your configuration and try again.';
const QUBIC_PREVIEW_ERROR_REF = 'QBP4A9K2_20260606';
const QUBIC_ASSET_ERROR_REF = 'QBA8M1Z7_20260606';
const QUBIC_ROOT_ASSET_ERROR_REF = 'QBR6T3N5_20260606';
const PATH_CHOICE_SESSION_COOKIE = 'orbit_path_choice_session';

function getPathChoiceSessionId(req) {
  const header = String(req.headers?.cookie || '');
  const match = header.match(/(?:^|;\s*)orbit_path_choice_session=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

function onboardingError(extra = {}) {
  return { ...extra, error: ONBOARDING_ERROR_CODE, message: ONBOARDING_ERROR_MESSAGE };
}

function deferLegacyCompletion(cfg, reason) {
  // Explicit exits remain available. Every automatic/unknown checklist reason
  // must leave completion to the guided rail, including older renderer clients.
  const explicitExit = ['exit_pill', 'user-dismissed', 'apollo_im_done_cta'].includes(reason);
  return cfg.settings?.onboardingPath === 'guided'
    && cfg.settings?.apolloGuidedOnboarding?.currentStep !== 'complete'
    && !explicitExit;
}

function internalErrorMessage(referenceCode) {
  return `An internal error occurred. Please contact support with reference code: ${referenceCode}.`;
}

export function mountOnboardingRoutes({
  app,
  config,
  pkg,
  requireLocalhost,
  requireLocalhostOrToken,
  broadcastDeployEvent,
  // Onboarding-template helpers that stay in server.js because they are large
  // and shared with the non-route OAuth/MCP-discovery code:
  _resolveOnboardingTemplatePath,
  _VALID_ONBOARDING_PROVIDERS,
  _getOnboardingUrls,
  // Getter for module-level _startupVersion (let, set late in startOrbit's
  // boot sequence — AFTER createApp returns). Must be called lazily inside
  // the route handler, never captured at factory time.
  getStartupVersion,
  continueGuidedQubic = null,
  narrateGitPrerequisite = null,
  // For /qubic-preview/*splat absolute-path resolution; matches the directory
  // of server.js so the relative '..\defaults\qubic-skeleton.html' lookups work.
  __dirname: parentDirname,
}) {
  // Re-bind __dirname so the moved code (which used the original module-local
  // const __dirname inside server.js) keeps working unchanged.
  const __dirname = parentDirname;

  let narratedGitPrerequisite = null;
  async function gitPrerequisite() {
    const capability = await getGitCapability();
    const cfg = loadConfig();
    const identity = { ...capability.identity };
    if (cfg.sivants?.loggedIn) {
      const email = String(cfg.sivants.email || '').trim();
      const accountName = String(cfg.sivants.name || cfg.sivants.displayName || '').trim();
      const isEmailName = accountName.includes('@')
        || (email && accountName.toLowerCase() === email.split('@')[0].toLowerCase());
      identity.name ||= isEmailName ? '' : accountName;
      identity.email ||= cfg.sivants.email || '';
    }
    const guided = cfg.settings?.apolloGuidedOnboarding;
    const waiting = cfg.settings?.onboardingPath === 'guided'
      && guided?.currentStep === 'qubic_create' && !capability.ready;
    const narrationKey = waiting ? `${guided.sessionId}:${capability.cause}` : null;
    if (narrationKey && narrationKey !== narratedGitPrerequisite && narrateGitPrerequisite) {
      narrateGitPrerequisite(capability);
    }
    narratedGitPrerequisite = narrationKey;
    return { capability, identity, setup: capability.ready && cfg.projects?.qubic
      ? isProjectGitSetupPending('qubic')
        ? { setupReady: false, pending: true, message: "Preparing Qubic's first saved version — Git is installed. Orbit is finishing project setup before your first build can start." }
        : await getProjectGitSetupStatus('qubic') : null };
  }
  app.get('/api/onboarding/git-prerequisite', requireLocalhost, async (_req, res) => {
    try { res.json(await gitPrerequisite()); }
    catch (error) { res.status(400).json({ error: sanitizeGitFailure(error.message) }); }
  });
  app.post('/api/onboarding/git-prerequisite', requireLocalhost, express.json(), async (req, res) => {
    try {
      const action = req.body?.action;
      let installer = null;
      if (action === 'install') installer = await installGitPrerequisite(req.body);
      else if (action === 'identity') {
        const capability = await getGitCapability();
        if (!['ready', 'identity_missing'].includes(capability.cause)) return res.status(409).json({ capability });
        await configureUserGitIdentity(homedir(), req.body.identity);
      } else if (!['check', 'retry', 'continue'].includes(action)) return res.status(400).json({ error: 'Invalid Git prerequisite action.' });
      const capability = await getGitCapability();
      if (!req.body?.projectSlug && capability.ready && ['identity', 'retry', 'continue'].includes(action)) {
        if (loadConfig().projects?.qubic) await retryProjectGitSetup('qubic');
        if (typeof continueGuidedQubic === 'function') await continueGuidedQubic();
      }
      config.projects = loadConfig().projects;
      res.json({ ...await gitPrerequisite(), installer });
    } catch (error) { res.status(400).json({ error: sanitizeGitFailure(error.message) }); }
  });

  // ── Region A1: lines 9206-9476 of pre-extraction server.js ──
  app.get('/onboarding/generate', async (_req, res) => {
    try {
      const templatePath = _resolveOnboardingTemplatePath();
      let template;
      try {
        template = readFileSync(templatePath, 'utf8');
      } catch {
        return res.status(404).json({ error: 'Onboarding template not found at context/archive/onboarding-template.md' });
      }

      // Resolve ORBIT_URL from config. Previously this did
      // `diskConfig.tunnel || diskConfig.publicUrl || localhost` which is
      // broken because diskConfig.tunnel is an OBJECT {mode, subdomain, url,
      // status}, not a string — so the url string was literally
      // "[object Object]" once the tunnel was provisioned. Use the shared
      // resolver which reads diskConfig.tunnel.url correctly.
      const { orbitUrl, mcpUrl } = _getOnboardingUrls();

      // Use startup-time version (what's actually running). Read lazily because
      // _startupVersion is set in startOrbit() AFTER createApp returns.
      const version = getStartupVersion() || pkg.version;

      // Build project snapshot table from live status
      const statuses = await buildAllStatusesAsync(config.projects);
      let projectSnapshot = '| Project | Status | Last Shipped | Last Activity |\n|---------|--------|-------------|---------------|\n';
      if (statuses.length === 0) {
        projectSnapshot += '| — | No projects registered yet | — | — |\n';
      } else {
        for (const s of statuses) {
          const name = s.display_name || s.project || s.slug || '—';
          const codeStatus = s.code_status ? (s.code_status.charAt(0).toUpperCase() + s.code_status.slice(1)) : '—';
          const lastShipped = s.last_completed
            ? `#${s.last_completed.number} — ${s.last_completed.description || ''}`.slice(0, 60)
            : '—';
          let lastActivity = '—';
          if (s.last_activity_minutes != null && s.last_activity_minutes >= 0) {
            const m = s.last_activity_minutes;
            if (m < 2) lastActivity = 'Just now';
            else if (m < 60) lastActivity = `${m} min ago`;
            else if (m < 1440) lastActivity = `${Math.round(m / 60)} hr ago`;
            else lastActivity = `${Math.round(m / 1440)} days ago`;
          }
          projectSnapshot += `| ${name} | ${codeStatus} | ${lastShipped} | ${lastActivity} |\n`;
        }
      }

      // Fill template variables
      const timestamp = new Date().toISOString();
      const filled = template
        .replace(/\{\{ORBIT_URL\}\}/g, orbitUrl)
        .replace(/\{\{ORBIT_MCP_URL\}\}/g, mcpUrl)
        .replace(/\{\{TIMESTAMP\}\}/g, timestamp)
        .replace(/\{\{VERSION\}\}/g, version)
        .replace(/\{\{PROJECT_SNAPSHOT\}\}/g, projectSnapshot.trimEnd());

      res.setHeader('Content-Type', 'text/markdown');
      res.setHeader('Content-Disposition', 'attachment; filename="orbit-onboarding.md"');
      res.send(filled);
    } catch (err) {
      res.status(500).json(onboardingError());
    }
  });

  // POST /onboarding/create-demo-project — auto-create daily-dev-quote demo project
  app.post('/onboarding/create-demo-project', requireLocalhost, async (_req, res) => {
    try {
      const slug = 'daily-dev-quote';
      const displayName = 'Daily Dev Quote';

      const baseDir = resolveCanonicalProjectsRoot(loadConfig());
      mkdirSync(baseDir, { recursive: true });
      const projectPath = join(baseDir, slug);
      mkdirSync(projectPath, { recursive: true });

      const orbitMdPath = join(projectPath, 'ORBIT.md');

      // Create context/ dir
      const ctxDir = join(projectPath, 'context');
      mkdirSync(ctxDir, { recursive: true });

      // #6850: the demo blurb is project-specific prose, so it belongs in the
      // durable rules source. Orbit's rule-file service embeds it into ORBIT.md,
      // AGENTS.md, and CLAUDE.md below — writing it straight into ORBIT.md would
      // have left a permanently custom-classified file that never converges.
      const demoRulesPath = join(ctxDir, 'rules.md');
      if (!existsSync(demoRulesPath)) {
        writeFileSync(demoRulesPath,
          `# Orbit Integration — Daily Dev Quote\n\nThis is a demo project created automatically by Orbit during onboarding.\n\nIt exists so coding agents have something real to work with during your guided tour.\nFeel free to delete it or use it as a starting point for a real project.\n`,
          'utf8'
        );
      }

      // Create COMPLETION_LOG.md if missing
      const clPath = join(projectPath, 'COMPLETION_LOG.md');
      if (!existsSync(clPath)) {
        protectedAppend({ path: clPath, content:
          `# Completion Log — Daily Dev Quote\n\nAppend entries here after every prompt ships. See ORBIT.md for format.\n\n---\n`,
          classification: 'completion_log',
        });
      }

      // Register in config if not already present
      const diskConfig = loadConfig();
      if (!diskConfig.projects) diskConfig.projects = {};
      if (!diskConfig.projects[slug]) {
        diskConfig.projects[slug] = {
          path: projectPath,
          display_name: displayName,
          status: 'active',
          context_dir: 'context',
          completion_log: 'COMPLETION_LOG.md',
          handoffDefaultMode: 'inherit',
        };
        saveConfig(diskConfig);
        // Sync into in-memory config
        config.projects[slug] = diskConfig.projects[slug];
      }

      // Registration runs through the same convergence authority as every other
      // path, so the demo project gets the full canonical runner-file set.
      try {
        ensureProjectRuleFiles(config.projects[slug] || diskConfig.projects[slug], projectPath, slug);
      } catch (ruleErr) {
        log(`[onboarding] rule-file convergence failed for ${slug}: ${ruleErr.message}`);
        // The guided-onboarding scaffold check requires ORBIT.md to exist, so
        // fall back to the minimal file rather than leaving the tour stuck.
        if (!existsSync(orbitMdPath)) {
          writeFileSync(orbitMdPath, readFileSync(demoRulesPath, 'utf8'), 'utf8');
        }
      }

      res.json({ ok: true, slug, path: projectPath });
    } catch (err) {
      res.status(500).json(onboardingError({ ok: false }));
    }
  });

  // POST /api/onboarding/welcome-credits — DEPRECATED: welcome bonus is now granted
  // server-side on Sivants account signup (Google OAuth callback in sivants-api).
  app.post('/api/onboarding/welcome-credits', requireLocalhost, async (_req, res) => {
    res.json({ granted: false, balance: null, reason: 'server_side' });
  });

  // GET /api/onboarding/template-path?provider=claude|chatgpt|cursor|antigravity|gemini-chat
  // Returns the absolute path to a provider-specific substituted onboarding markdown file
  // written to the provider onboarding template file. Unknown providers default to claude.
  app.get('/api/onboarding/template-path', requireLocalhost, (req, res) => {
    const raw = typeof req.query.provider === 'string' ? req.query.provider : 'claude';
    const provider = _VALID_ONBOARDING_PROVIDERS.has(raw) ? raw : 'claude';
    res.json({ path: _resolveOnboardingTemplatePath(provider) });
  });

  // GET /api/onboarding/urls — return the current Orbit / MCP URL pair so the
  // onboarding screen and Settings → Network can show the exact string the
  // user needs to paste into Claude.ai / ChatGPT / Gemini.
  app.get('/api/onboarding/urls', requireLocalhost, (_req, res) => {
    try {
      res.json(_getOnboardingUrls());
    } catch (err) {
      res.status(500).json(onboardingError());
    }
  });

  function _resolveQubicSkeletonPath() {
    const devPath = join(__dirname, '..', 'defaults', 'qubic-skeleton.html');
    if (existsSync(devPath)) return devPath;
    if (process.resourcesPath) {
      const packagedPath = join(process.resourcesPath, 'defaults', 'qubic-skeleton.html');
      if (existsSync(packagedPath)) return packagedPath;
    }
    return devPath;
  }

  let pendingQubicInstall = null;
  function _installQubicProject(opts = {}) {
    if (pendingQubicInstall) return pendingQubicInstall;
    pendingQubicInstall = installQubicProjectOnce(opts).finally(() => { pendingQubicInstall = null; });
    return pendingQubicInstall;
  }
  async function installQubicProjectOnce(opts = {}) {
    const slug = 'qubic';
    const diskConfig = loadConfig();
    if (opts.firstTask) {
      const registered = diskConfig.projects?.[slug];
      const folder = registered?.path || join(resolveCanonicalProjectsRoot(diskConfig), 'Qubic');
      // A user may already have imported a different project named Qubic.
      const occupied = registered ? !registered.tags?.includes('qubic') : existsSync(folder) && readdirSync(folder).length > 0;
      if (occupied) {
        return { success: false, reason: 'qubic-folder-already-in-use' };
      }
    }
    const finishedSetup = opts.firstTask && diskConfig.settings?.firstRunSetup?.status === 'finished';
    if (!finishedSetup && diskConfig.settings?.onboardingPath === 'guided' && opts.allowDuringGuidedCreate !== true) {
      const { state: guidedState } = normalizeApolloGuidedOnboardingState(diskConfig);
      const currentIndex = GUIDED_ONBOARDING_STATE_ORDER.indexOf(guidedState?.currentStep);
      const createIndex = GUIDED_ONBOARDING_STATE_ORDER.indexOf('qubic_create');
      if (currentIndex === -1 || currentIndex <= createIndex) {
        return { success: false, reason: 'gated-until-qubic-create-affirmative' };
      }
    }
    const capability = await getGitCapability();
    if (!capability.ready) return { success: false, reason: capability.cause, capability };
    if (diskConfig.projects?.[slug]) {
      // Backfill context/ORBIT.md for installs created before this baseline existed —
      // those get stuck failing the guided-onboarding qubic_project_scaffold_valid
      // check forever (see scaffoldProject() call below for the fresh-install path).
      // scaffoldProject() is fully existsSync-gated, so this is a no-op on healthy installs.
      try {
        if (existsSync(diskConfig.projects[slug].path)) {
          scaffoldProject(diskConfig.projects[slug].path, 'Qubic', slug, {
            commitCompletionLog: false,
            initializeGit: false,
          });
        }
      } catch (e) {
        log(`[onboarding] scaffoldProject backfill for existing Qubic install failed: ${e.message}`);
      }
      const registration = registerProject({
        slug,
        path: diskConfig.projects[slug].path,
        displayName: 'Qubic',
        source: opts.registrationSource || PROJECT_REGISTRATION_SOURCES.QUBIC_ONBOARDING,
      });
      const patched = patchProject(slug, (current) => ({
        ...(opts.hiddenUntilBuilt === false && current.hiddenUntilBuilt === true ? { hiddenUntilBuilt: false } : {}),
        color: '#46f945',
        colorIndex: undefined,
      }));
      if (patched) config.projects[slug] = patched;
      await registration.settlement;
      const setup = await getProjectGitSetupStatus(slug);
      return {
        success: setup.setupReady === true,
        setup,
        alreadyInstalled: true,
        path: patched?.path || diskConfig.projects[slug].path,
        registrationId: registration.registrationId,
      };
    }

    const qubicDir = join(resolveCanonicalProjectsRoot(diskConfig), 'Qubic');
    mkdirSync(qubicDir, { recursive: true });

    // Pre-build view: the project is created + visible BEFORE the themed build runs, so if
    // the user clicks Qubic now they'd see the raw skeleton with ALL six worlds in the
    // switcher — which reads as "already built" and pre-empts the reveal. Trim the shipped
    // index.html to arcade-only (deterministic merge); the themed build reads the skeleton
    // FRESH (build-from-theme), so this only affects the pre-build view, not the build.
    const srcSkeleton = _resolveQubicSkeletonPath();
    let _preBuildHtml = readFileSync(srcSkeleton, 'utf8');
    try {
      const _trim = mergeQubicVibe(_preBuildHtml, { vibe: 'arcade', visibleVibes: ['arcade'] });
      if (_trim && _trim.html) _preBuildHtml = _trim.html;
    } catch (e) { log(`[onboarding] pre-build arcade trim failed, shipping raw skeleton: ${e.message}`); }
    writeFileSync(join(qubicDir, 'index.html'), _preBuildHtml, 'utf8');

    // The skeleton header tile (#game-icon) shows `--game-icon-bg: url('Qubic.png')` — a
    // RELATIVE path, so the default Qubic logo must sit next to index.html or the tile
    // renders empty (until the pieces step repoints it to the custom app icon). Ship it.
    try { copyFileSync(join(__dirname, '..', 'assets', 'icons', 'png', 'Qubic.png'), join(qubicDir, 'Qubic.png')); }
    catch (e) { log(`[onboarding] default Qubic.png copy failed: ${e.message} (game-icon will be blank)`); }

    const clContent = [
      '# Completion Log — Qubic',
      '<!-- Full notes: COMPLETION_LOG.archive.md -->',
      '<!-- Format: | #N | status | description | commit | date | -->',
      '',
    ].join('\n');
    protectedWrite({
      path: join(qubicDir, 'COMPLETION_LOG.md'),
      content: clContent,
      classification: 'completion_log',
      override: { reason: 'onboarding Qubic completion-log scaffold' },
    });

    const registrationInput = {
      slug,
      path: qubicDir,
      displayName: 'Qubic',
      status: 'active',
      contextDir: 'context',
      completionLog: 'COMPLETION_LOG.md',
      handoffDefaultMode: 'inherit',
      // Must be the SERVED URL, not an absolute fs path. The sidebar renderer assigns
      // this straight to <img src>, so an fs path becomes a bogus URL path that 404s on
      // every /status poll (5s) until the app-icon step overwrites it — forever if the
      // user skips that step. /assets/icons/png/:file is mounted by mountIconAssetRoutes
      // and resolves correctly in dev and packaged builds alike.
      icon: '/assets/icons/png/Qubic.png',
      // Explicit standout light-green so the onboarding demo project pops in the sidebar.
      // Without a color, assignProjectColors would hand it a generic palette slot.
      color: '#46f945',
      tags: ['qubic'],
      // Qubic-only: sidebar button stays hidden until the qubicBuilt milestone fires.
      // Do NOT copy this flag to user-created projects — it would silently hide them.
      hiddenUntilBuilt: opts.hiddenUntilBuilt !== false,
      source: opts.registrationSource || PROJECT_REGISTRATION_SOURCES.QUBIC_ONBOARDING,
    };
    // Qubic is a real registered project like any other — it needs the same
    // context/ + ORBIT.md (+ .mcp.json, .claude/settings.json, etc.) baseline
    // every scaffoldProject()-created project gets. Without it, the guided-
    // onboarding reconciler's qubic_project_scaffold_valid evidence check
    // (contextFiles/orbitMd) can never pass, which force-regresses
    // currentStep back to qubic_create on every turn. COMPLETION_LOG.md already
    // exists at this point, so scaffoldProject() only fills in what's missing.
    scaffoldProject(qubicDir, 'Qubic', slug, { commitCompletionLog: false, initializeGit: false });

    // Files are now ready. Phase one persists synchronously; registration
    // finalization owns the isolated Git initialization and initial commit.
    const registration = registerProject(registrationInput);
    config.projects[slug] = registration.record;
    await registration.settlement;
    const setup = await getProjectGitSetupStatus(slug);
    config.projects = loadConfig().projects;
    return { success: setup.setupReady === true, setup, path: qubicDir, registrationId: registration.registrationId };
  }

  // POST /api/onboarding/install-qubic — install default Qubic project.
  // Product decision: the power path intentionally gives every user Qubic silently;
  // guided users get the same project only from the narrated qubic_create step.
  app.post('/api/onboarding/install-qubic', requireLocalhost, express.json(), async (req, res) => {
    try {
      const opts = { firstTask: req.body?.firstTask === true };
      if (req.body && req.body.hiddenUntilBuilt === false) {
        opts.hiddenUntilBuilt = false;
      }
      const result = await _installQubicProject(opts);
      if (result?.success) {
        const milestone = mutateConfig((latest) => {
          if (!latest.settings) latest.settings = {};
          if (!latest.settings.onboardingMilestones) latest.settings.onboardingMilestones = {};
          latest.settings.onboardingMilestones.qubicRevealed = true;
        });
        config.settings = milestone.config.settings;
        broadcastDeployEvent({ type: 'onboarding-milestone', milestone: 'qubicRevealed', value: true });
      }
      res.json(result);
    } catch (err) {
      res.status(500).json(onboardingError({ success: false }));
    }
  });

  // GET /api/onboarding/download-qubic — download the Qubic game as qubic.html
  app.get('/api/onboarding/download-qubic', requireLocalhost, (req, res) => {
    try {
      const qubicProject = config.projects?.qubic;
      if (!qubicProject?.path) return res.status(404).json({ error: 'Qubic project not found.' });
      const gamePath = join(qubicProject.path, 'index.html');
      if (!existsSync(gamePath)) return res.status(404).json({ error: 'Game file not found.' });
      res.setHeader('Content-Disposition', 'attachment; filename="qubic.html"');
      res.setHeader('Content-Type', 'text/html');
      res.sendFile(gamePath);
    } catch (err) {
      res.status(500).json(onboardingError());
    }
  });

  // GET /api/onboarding/state — return the full onboarding state machine snapshot
  app.get('/api/onboarding/state', requireLocalhostOrToken, (req, res) => {
    const cfg = loadConfig();
    const normalized = normalizeApolloGuidedOnboardingState(cfg);
    // This endpoint is also the dashboard's onboarding-load path. Reconcile
    // durable global milestones before rendering so returning users do not see
    // a checklist from one position and Apollo narration from another.
    const reconciliation = reconcileGuidedOnboardingAtTurnStart(cfg);
    const guidedState = isGuidedOnboardingEngaged(cfg) ? cfg.settings.apolloGuidedOnboarding : null;
    if (normalized.changed || reconciliation.changed) {
      saveConfig(cfg);
      config.settings = cfg.settings;
      config.onboarding = cfg.onboarding;
    }
    const settings = cfg.settings || {};
    const milestones = settings.onboardingMilestones || {};
    let pathChoiceNonce = null;
    // Mint the path-choice nonce off the REAL normalized guided state, not the
    // engagement-gated `guidedState` above: at the pre-choice screen no path is
    // chosen yet, so isGuidedOnboardingEngaged() is false and `guidedState` is null
    // — gating the mint on it was a chicken-and-egg (you need the nonce to pick
    // 'guided', but it only minted after 'guided' was already chosen), 409'ing every
    // path click and killing the guided rail.
    const preChoiceStep = cfg.settings.apolloGuidedOnboarding?.currentStep;
    if (['opening', 'path_choice'].includes(preChoiceStep) && !cfg.settings.onboardingPath && !cfg.onboarding?.pathChosen) {
      let sessionId = getPathChoiceSessionId(req);
      if (!sessionId) {
        sessionId = randomUUID();
        res.cookie(PATH_CHOICE_SESSION_COOKIE, sessionId, { httpOnly: true, sameSite: 'strict' });
      }
      pathChoiceNonce = mintOnboardingPathChoiceNonce(sessionId);
    }
    res.json({
      pathChosen: settings.onboardingPath || null,        // 'guided' | 'power' | 'skipped' | null
      plannerChosen: settings.onboardingPlanner || null,  // 'apollo' | 'external' | null
      milestones,
      guidedState,
      progress: guidedState ? buildProgressPayloadFromGuidedState(guidedState, milestones) : [],
      selectedIcons: settings.onboardingSelectedIcons || null,
      currentIconStep: settings.onboardingCurrentIconStep || null,
      pathChoiceNonce,
    });
  });

  // POST /api/onboarding/guided/dismiss — non-destructive exit from the narrated tour.
  // It preserves the completed guided state for diagnostics and leaves projects, prompts, and chats untouched.
  app.post('/api/onboarding/guided/dismiss', requireLocalhost, express.json(), (_req, res) => {
    try {
      const diskConfig = loadConfig();
      if (!diskConfig.settings || typeof diskConfig.settings !== 'object') diskConfig.settings = {};
      const { state } = normalizeApolloGuidedOnboardingState(diskConfig);
      if (state && typeof state === 'object') {
        state.guidedTourDeclined = true;
        state.stepEvidence = {
          ...(state.stepEvidence || {}),
          guided_tour_declined: { met: true, source: 'dismiss-route' },
          onboarding_complete: { met: true, source: 'dismiss-route' },
        };
        state.currentStep = 'complete';
        state.allowedNextSteps = [];
        state.completedOnboarding = true;
      }
      diskConfig.settings.onboardingMilestones = {
        ...(diskConfig.settings.onboardingMilestones || {}),
        completedOnboarding: true,
      };
      diskConfig.settings.onboardingComplete = true;
      diskConfig.firstLaunchCompleted = true;
      saveConfig(diskConfig);
      config.settings = diskConfig.settings;
      config.onboarding = diskConfig.onboarding;
      config.firstLaunchCompleted = diskConfig.firstLaunchCompleted;
      broadcastDeployEvent({ type: 'guided-onboarding-dismissed' });
      res.json({ ok: true, archived: false });
    } catch (err) {
      res.status(500).json(onboardingError());
    }
  });


  // ── Region A2: lines 9501-9574 of pre-extraction server.js ──
  app.post('/api/onboarding/milestone', requireLocalhost, express.json(), (req, res) => {
    const { key, value, force } = req.body || {};
    if (!VALID_ONBOARDING_MILESTONE_KEYS.has(key)) {
      return res.status(400).json({ error: `Invalid milestone key: ${key}. Valid: ${[...VALID_ONBOARDING_MILESTONE_KEYS].join(', ')}` });
    }
    if (typeof value !== 'boolean') {
      return res.status(400).json({ error: '`value` must be boolean' });
    }
    try {
      const mutation = mutateConfig((diskConfig) => {
        if (!diskConfig.settings) diskConfig.settings = {};
        if (!diskConfig.settings.onboardingMilestones) diskConfig.settings.onboardingMilestones = {};
        const prev = diskConfig.settings.onboardingMilestones[key];
        // Never regress: once a milestone is true, don't let it be set back to false.
        // completedOnboarding may be regressed only with explicit force=true (dev-only path).
        if (prev === true && value === false && !(key === 'completedOnboarding' && force === true)) {
          return { noop: true };
        }
        diskConfig.settings.onboardingMilestones[key] = value;
        return { noop: false };
      });
      const diskConfig = mutation.config;
      config.settings = diskConfig.settings;

      if (mutation.result.noop) {
        return res.json({ ok: true, noop: true, reason: 'already-true', milestones: diskConfig.settings.onboardingMilestones });
      }

      log(`[onboarding] Milestone ${key} = ${value}`);
      journeyLog('onboarding', `milestone fired: ${key}`);
      const _msPhaseMap = { qubicBuilt: ['step-1','milestone_qubic_built'], readyForIcons: ['step-2','milestone_ready_for_icons'], firstApolloAction: ['step-3','milestone_first_apollo_action'], iconsEmbedded: ['step-3','milestone_icons_embedded'], mcpSetupComplete: ['step-4','milestone_mcp_setup_complete'], firstProjectImported: ['step-4','milestone_first_project_imported'], completedOnboarding: ['step-4','milestone_completed_onboarding'] };
      if (_msPhaseMap[key] && value === true) fireEvent(_msPhaseMap[key][0], _msPhaseMap[key][1]);
      broadcastDeployEvent({ type: 'onboarding-milestone', key, value });
      if (diskConfig.settings.apolloGuidedOnboarding) {
        broadcastDeployEvent({
          type: 'onboarding-state',
          guidedState: diskConfig.settings.apolloGuidedOnboarding,
          progress: buildProgressPayloadFromGuidedState(
            diskConfig.settings.apolloGuidedOnboarding,
            diskConfig.settings.onboardingMilestones || {},
          ),
        });
      }
      res.json({ ok: true, milestones: diskConfig.settings.onboardingMilestones });
    } catch (err) {
      res.status(500).json(onboardingError());
    }
  });

  // POST /api/onboarding/path — record the path the user chose at the welcome modal
  app.post('/api/onboarding/path', requireLocalhost, express.json(), async (req, res) => {
    const { path: chosenPath, nonce } = req.body || {};
    if (!['guided', 'power', 'skipped'].includes(chosenPath)) {
      return res.status(400).json({ error: "path must be 'guided', 'power', or 'skipped'" });
    }
    try {
      if (chosenPath === 'skipped') {
        const mutation = mutateConfig((cfg) => {
          if (!cfg.settings) cfg.settings = {};
          if (!cfg.onboarding) cfg.onboarding = {};
          cfg.onboarding.pathChosen = 'skipped';
          cfg.settings.onboardingPath = 'skipped';
          if (!cfg.settings.onboardingMilestones) cfg.settings.onboardingMilestones = {};
          cfg.settings.onboardingMilestones.pathChosen = true;
          cfg.settings.onboardingMilestones.completedOnboarding = true;
          cfg.settings.onboardingComplete = true;
          cfg.firstLaunchCompleted = true;
          normalizeApolloGuidedOnboardingState(cfg);
          transitionGuidedOnboardingState(cfg, 'complete', { source: 'skip-path', force: true });
          return { noop: false };
        });
        config.settings = mutation.config.settings;
        config.onboarding = mutation.config.onboarding;
        config.firstLaunchCompleted = true;
        log(`[onboarding] Path set to skipped`);
        journeyLog('onboarding', 'pathChosen=skipped');
        broadcastDeployEvent({
          type: 'onboarding-path',
          path: 'skipped',
          milestones: mutation.config.settings.onboardingMilestones,
        });
        return res.json({ ok: true, path: 'skipped', milestones: mutation.config.settings.onboardingMilestones });
      }
      const diskConfig = loadConfig();
      normalizeApolloGuidedOnboardingState(diskConfig);
      const result = await setOnboardingPath(diskConfig, { path: chosenPath, nonce, sessionId: getPathChoiceSessionId(req) });
      if (result?.status === 'failed_recoverable' || result?.error) {
        return res.status(409).json({ error: result.reason || result.error, reason: result.reason || result.error });
      }
      config.settings = diskConfig.settings;
      config.onboarding = diskConfig.onboarding;

      log(`[onboarding] Path set to ${chosenPath}`);
      journeyLog('onboarding', `pathChosen=${chosenPath}`);
      broadcastDeployEvent({
        type: 'onboarding-path',
        path: chosenPath,
        milestones: diskConfig.settings.onboardingMilestones,
      });
      if (diskConfig.settings.apolloGuidedOnboarding) {
        broadcastDeployEvent({
          type: 'onboarding-state',
          guidedState: diskConfig.settings.apolloGuidedOnboarding,
          progress: buildProgressPayloadFromGuidedState(
            diskConfig.settings.apolloGuidedOnboarding,
            diskConfig.settings.onboardingMilestones || {},
          ),
        });
      }
      res.json({ ok: true, path: chosenPath, milestones: diskConfig.settings.onboardingMilestones });
    } catch (err) {
      res.status(500).json(onboardingError());
    }
  });


  // POST /api/onboarding/complete — idempotent; sets completedOnboarding milestone + firstLaunchCompleted
  app.post('/api/onboarding/complete', requireLocalhost, express.json(), (req, res) => {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'unknown';
    const deferredCompletion = new Error('guided-tour-active');
    try {
      const mutation = mutateConfig((diskConfig) => {
        // Check the latest persisted path under the config lock: this window may
        // predate Apollo's choice. Abort the transaction without saving anything.
        if (deferLegacyCompletion(diskConfig, reason)) {
          deferredCompletion.milestones = diskConfig.settings.onboardingMilestones || {};
          throw deferredCompletion;
        }
        if (!diskConfig.settings) diskConfig.settings = {};
        if (!diskConfig.settings.onboardingMilestones) diskConfig.settings.onboardingMilestones = {};
        if (diskConfig.settings.onboardingMilestones.completedOnboarding === true
            && diskConfig.settings.onboardingComplete === true
            && diskConfig.firstLaunchCompleted === true) return { noop: true };
        diskConfig.settings.onboardingMilestones.completedOnboarding = true;
        diskConfig.settings.onboardingComplete = true;
        diskConfig.firstLaunchCompleted = true;
        if (diskConfig.projects && diskConfig.projects.qubic) {
          diskConfig.projects.qubic.hiddenUntilBuilt = false;
        }
        normalizeApolloGuidedOnboardingState(diskConfig);
        transitionGuidedOnboardingState(diskConfig, 'complete', { source: 'complete-route', force: true });
        if (diskConfig.settings.apolloGuidedOnboarding) {
          diskConfig.settings.apolloGuidedOnboarding.completedOnboarding = true;
        }
        return { noop: false };
      });
      const diskConfig = mutation.config;
      config.settings = diskConfig.settings;
      config.firstLaunchCompleted = true;
      if (mutation.result.noop) {
        return res.json({ ok: true, noop: true, milestones: diskConfig.settings.onboardingMilestones });
      }
      log(`[onboarding] complete: reason=${reason}`);
      journeyLog('onboarding', `completed: ${reason}`);
      fireEvent('step-4', 'milestone_completed_onboarding');
      broadcastDeployEvent({ type: 'onboarding-milestone', key: 'completedOnboarding', value: true });
      broadcastDeployEvent({ type: 'onboarding-complete', reason });
      res.json({ ok: true, reason, milestones: diskConfig.settings.onboardingMilestones });
    } catch (err) {
      if (err === deferredCompletion) {
        return res.json({ ok: true, noop: true, reason: 'guided-tour-active', milestones: err.milestones });
      }
      log(`[onboarding] complete failed: ${err.message}`);
      res.status(500).json({ error: 'Failed to save onboarding completion state' });
    }
  });

  // ── Region B: lines 9743-10252 of pre-extraction server.js ──
  app.get('/qubic-preview', (req, res) => {
    try {
      const qubicProject = config.projects?.qubic;
      if (!qubicProject?.path) return res.status(404).send('Qubic project not found.');
      const gamePath = join(qubicProject.path, 'index.html');
      const skeletonPath = _resolveQubicSkeletonPath();

      let filePath = null;
      if (existsSync(gamePath)) filePath = gamePath;
      else if (existsSync(skeletonPath)) filePath = skeletonPath;

      if (!filePath) return res.status(404).send('Game file not found.');

      res.set('Cache-Control', 'no-store, no-cache, must-revalidate');

      if (filePath === skeletonPath) {
        const banner = `<div style="position:fixed;top:0;left:0;right:0;z-index:9999;background:#1e3a5f;border-bottom:2px solid #4aa8d8;padding:10px 16px;text-align:center;font-family:system-ui,sans-serif;font-size:13px;color:#c8dce8;">Theme not applied yet — this is the default skeleton.</div><style>#game-header,body{padding-top:44px}</style>`;
        const html = readFileSync(skeletonPath, 'utf8').replace('<body>', '<body>' + banner);
        res.setHeader('Content-Type', 'text/html');
        return res.send(html);
      }

      res.sendFile(filePath, { etag: false, lastModified: false });
    } catch (err) {
      res.status(500).send(internalErrorMessage(QUBIC_PREVIEW_ERROR_REF));
    }
  });

  // GET /qubic-preview/* — serve Qubic project assets (JS, CSS, images, etc.)
  // Express 5 / path-to-regexp v8 requires a NAMED wildcard (`*splat`) — bare
  // `/*` throws "Missing parameter name" at app.get() and crashes startup.
  app.get('/qubic-preview/*splat', (req, res) => {
    try {
      const qubicProject = config.projects?.qubic;
      if (!qubicProject?.path) return res.status(404).send('Qubic project not found.');
      const assetRel = Array.isArray(req.params.splat) ? req.params.splat.join('/') : (req.params.splat || '');
      const assetPath = join(qubicProject.path, assetRel);
      if (!existsSync(assetPath)) return res.status(404).send('Not found.');
      res.sendFile(assetPath);
    } catch (err) {
      res.status(500).send(internalErrorMessage(QUBIC_ASSET_ERROR_REF));
    }
  });

  // GET /style.css, /script.js, /Qubic.png, /icon.png — serve root-relative Qubic assets.
  // The Qubic index.html references these at the server root (e.g. the header tile's
  // background is url('Qubic.png'), swapped to url('icon.png') after the pieces embed).
  // Serve them from the Qubic project directory when present; 404 otherwise so no other
  // routes are shadowed.
  for (const assetFile of ['style.css', 'script.js', 'Qubic.png', 'icon.png']) {
    app.get(`/${assetFile}`, (req, res) => {
      try {
        const qubicProject = config.projects?.qubic;
        if (!qubicProject?.path) return res.status(404).send('Not found.');
        const assetPath = join(qubicProject.path, assetFile);
        if (!existsSync(assetPath)) return res.status(404).send('Not found.');
        res.sendFile(assetPath);
      } catch (err) {
        res.status(500).send(internalErrorMessage(QUBIC_ROOT_ASSET_ERROR_REF));
      }
    });
  }

  // ── Qubic game endpoints (pure JS, no AI) ──────────────────────────
  // 76 winning lines of a 4×4×4 Qubic board:
  //   48 axis-aligned (16 rows + 16 cols + 16 z-pillars)
  //   24 face diagonals (8 per XY / XZ / YZ plane direction)
  //    4 space diagonals
  let _qubicWinLinesCache = null;
  const _qubicWinLines = () => {
    if (_qubicWinLinesCache) return _qubicWinLinesCache;
    const lines = [];
    for (let l = 0; l < 4; l++) {
      for (let r = 0; r < 4; r++) lines.push([[l,r,0],[l,r,1],[l,r,2],[l,r,3]]);
    }
    for (let l = 0; l < 4; l++) {
      for (let c = 0; c < 4; c++) lines.push([[l,0,c],[l,1,c],[l,2,c],[l,3,c]]);
    }
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) lines.push([[0,r,c],[1,r,c],[2,r,c],[3,r,c]]);
    }
    for (let l = 0; l < 4; l++) {
      lines.push([[l,0,0],[l,1,1],[l,2,2],[l,3,3]]);
      lines.push([[l,0,3],[l,1,2],[l,2,1],[l,3,0]]);
    }
    for (let r = 0; r < 4; r++) {
      lines.push([[0,r,0],[1,r,1],[2,r,2],[3,r,3]]);
      lines.push([[0,r,3],[1,r,2],[2,r,1],[3,r,0]]);
    }
    for (let c = 0; c < 4; c++) {
      lines.push([[0,0,c],[1,1,c],[2,2,c],[3,3,c]]);
      lines.push([[0,3,c],[1,2,c],[2,1,c],[3,0,c]]);
    }
    lines.push([[0,0,0],[1,1,1],[2,2,2],[3,3,3]]);
    lines.push([[0,0,3],[1,1,2],[2,2,1],[3,3,0]]);
    lines.push([[0,3,0],[1,2,1],[2,1,2],[3,0,3]]);
    lines.push([[0,3,3],[1,2,2],[2,1,1],[3,0,0]]);
    _qubicWinLinesCache = lines;
    return lines;
  };

  // Precomputed strategic cell values for 4×4×4 board (runs once at module init):
  //   10 = space diagonal cell  |  7 = layer-crossing face diagonal
  //    5 = inner pillar center  |  4 = outer layer center  |  1 = everything else
  const _qubicCellValues = (() => {
    const v = Array.from({length: 4}, () =>
      Array.from({length: 4}, () => new Array(4).fill(1))
    );
    for (let i = 0; i < 4; i++) {
      v[i][i][i] = 10; v[i][i][3-i] = 10; v[i][3-i][i] = 10; v[i][3-i][3-i] = 10;
    }
    for (let l = 0; l < 4; l++) for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
      if (v[l][r][c] < 7 && (c === l || c === (3-l) || r === l || r === (3-l))) v[l][r][c] = 7;
    }
    for (let l = 1; l <= 2; l++) for (let r = 1; r <= 2; r++) for (let c = 1; c <= 2; c++) {
      if (v[l][r][c] < 5) v[l][r][c] = 5;
    }
    for (const l of [0, 3]) for (let r = 1; r <= 2; r++) for (let c = 1; c <= 2; c++) {
      if (v[l][r][c] < 4) v[l][r][c] = 4;
    }
    return v;
  })();

  // GET /api/qubic/apollo-move — health check
  app.get('/api/qubic/apollo-move', requireLocalhost, (_req, res) => {
    res.json({ status: 'ok', engine: 'basic-strategy-v1' });
  });

  // POST /api/qubic/apollo-move — basic strategy: win > block > extend > counter-extend > strategic > random
  app.post('/api/qubic/apollo-move', requireLocalhost, express.json(), (req, res) => {
    try {
      const { board, currentPlayer } = req.body || {};
      if (!Array.isArray(board) || board.length !== 4) {
        return res.status(400).json({ error: 'Invalid board: expected 4×4×4 array' });
      }
      const apolloPlayer = currentPlayer || 'O';
      const humanPlayer = apolloPlayer === 'O' ? 'X' : 'O';

      const empties = [];
      for (let l = 0; l < 4; l++) for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
        if (board[l]?.[r]?.[c] === null) empties.push({ layer: l, row: r, col: c });
      }
      if (empties.length === 0) return res.status(200).json({ move: null });

      const lines = _qubicWinLines();
      const lineInfo = lines.map(line => {
        let apollo = 0, human = 0, empty = 0;
        const emptyCells = [];
        for (const [l, r, c] of line) {
          const val = board[l][r][c];
          if (val === apolloPlayer) apollo++;
          else if (val === humanPlayer) human++;
          else { empty++; emptyCells.push({ layer: l, row: r, col: c }); }
        }
        return { apollo, human, empty, emptyCells };
      });

      // 1. WIN — Apollo 3-in-a-line, 1 empty
      for (const { apollo, human, empty, emptyCells } of lineInfo) {
        if (apollo === 3 && human === 0 && empty === 1) return res.json(emptyCells[0]);
      }
      // 2. BLOCK — opponent 3-in-a-line, 1 empty
      for (const { apollo, human, empty, emptyCells } of lineInfo) {
        if (human === 3 && apollo === 0 && empty === 1) return res.json(emptyCells[0]);
      }
      // 3. EXTEND — Apollo 2, other 2 empty; prefer cell appearing in most such lines
      {
        const cnt = {}, cells = {};
        for (const { apollo, human, empty, emptyCells } of lineInfo) {
          if (apollo === 2 && human === 0 && empty === 2) {
            for (const cell of emptyCells) {
              const k = `${cell.layer},${cell.row},${cell.col}`;
              cnt[k] = (cnt[k] || 0) + 1; cells[k] = cell;
            }
          }
        }
        const keys = Object.keys(cnt);
        if (keys.length > 0) return res.json(cells[keys.reduce((a, b) => cnt[a] >= cnt[b] ? a : b)]);
      }
      // 4. COUNTER-EXTEND — opponent 2, other 2 empty
      {
        const cnt = {}, cells = {};
        for (const { apollo, human, empty, emptyCells } of lineInfo) {
          if (human === 2 && apollo === 0 && empty === 2) {
            for (const cell of emptyCells) {
              const k = `${cell.layer},${cell.row},${cell.col}`;
              cnt[k] = (cnt[k] || 0) + 1; cells[k] = cell;
            }
          }
        }
        const keys = Object.keys(cnt);
        if (keys.length > 0) return res.json(cells[keys.reduce((a, b) => cnt[a] >= cnt[b] ? a : b)]);
      }
      // 5. STRATEGIC — highest precomputed cell value
      let bestCell = null, bestVal = -1;
      for (const { layer: l, row: r, col: c } of empties) {
        const val = _qubicCellValues[l][r][c];
        if (val > bestVal) { bestVal = val; bestCell = { layer: l, row: r, col: c }; }
      }
      if (bestCell) return res.json(bestCell);
      // 6. RANDOM fallback
      res.json(empties[Math.floor(Math.random() * empties.length)]);
    } catch (err) {
      res.status(500).json(onboardingError());
    }
  });

  // GET /api/qubic/state — stub; no persistent game state yet
  app.get('/api/qubic/state', requireLocalhost, (_req, res) => {
    res.json({ inProgress: false });
  });

  // POST /api/qubic/build-from-theme — #1258 deterministic CSS-var merge.
  // Takes a JSON theme payload, substitutes values into the canonical
  // skeleton, and writes index.html to the target project. No LLM involved.
  app.post('/api/qubic/build-from-theme', requireLocalhost, async (req, res) => {
    try {
      const { project, theme, font_import, vibe, mode, visibleVibes, customBlock, heroOverride, worldLabel, heroImage } = req.body || {};

      if (!project || typeof project !== 'string') {
        return res.status(400).json({ ok: false, error: "'project' is required" });
      }
      if (!theme || typeof theme !== 'object' || Array.isArray(theme)) {
        return res.status(400).json({ ok: false, error: "'theme' must be an object" });
      }
      if (!config.projects[project]) {
        return res.status(404).json({ ok: false, error: `Project '${project}' not found` });
      }

      let skeletonPath = join(__dirname, '..', 'defaults', 'qubic-skeleton.html');
      if (!existsSync(skeletonPath) && process.resourcesPath) {
        const packaged = join(process.resourcesPath, 'defaults', 'qubic-skeleton.html');
        if (existsSync(packaged)) skeletonPath = packaged;
      }
      if (!existsSync(skeletonPath)) {
        return res.status(500).json({ ok: false, error: `Skeleton not found at ${skeletonPath}` });
      }
      const skeletonHtml = readFileSync(skeletonPath, 'utf8');

      let merged;
      try {
        merged = mergeQubicTheme(skeletonHtml, theme, font_import);
      } catch (validationErr) {
        return res.status(400).json(onboardingError({ ok: false }));
      }

      // #4379 — guided onboarding vibe build: after the CSS-var merge, apply the
      // world/vibe merge (set default vibe + light/dark + reveal Arcade+chosen
      // switcher) when the payload carries vibe/visibleVibes. Deterministic, no LLM.
      let html = merged.html;
      let vibeApplied = [];
      const vibeWarnings = [];
      if (vibe || (Array.isArray(visibleVibes) && visibleVibes.length) || customBlock) {
        const vibeResult = mergeQubicVibe(html, {
          vibe,
          theme: mode === 'light' || mode === 'dark' ? mode : null,
          visibleVibes: Array.isArray(visibleVibes) ? visibleVibes : null,
          heroOverride: Array.isArray(heroOverride) ? heroOverride : null,
          // Player-facing world name (their words, e.g. "Underground Fantasy") for the switcher
          // button — without this the button falls back to the curated library label ("Crystal
          // Cave"). This is the ACTUAL build path, so the label must be threaded here too.
          matchedLabel: (typeof worldLabel === 'string' && worldLabel.trim()) ? worldLabel : null,
          // Generated transparent hero image (data:image URI). mergeQubicVibe validates it and
          // falls back to the emoji hero if absent/invalid.
          heroImage: (typeof heroImage === 'string' && heroImage.startsWith('data:image/')) ? heroImage : null,
          // Legacy safe-import compatibility for older off-menu world payloads.
          customBlock: (customBlock && typeof customBlock === 'object' && (customBlock.cssVars || customBlock.css)) ? customBlock : null,
        });
        html = vibeResult.html;
        vibeApplied = vibeResult.applied;
        if (Array.isArray(vibeResult.warnings)) vibeWarnings.push(...vibeResult.warnings);
      }

      const projectPath = config.projects[project].path;
      mkdirSync(projectPath, { recursive: true });
      const outPath = join(projectPath, 'index.html');
      writeFileSync(outPath, html, 'utf8');

      log(`[qubic-build] ${project}: wrote ${outPath} (${html.length} bytes, keys applied: ${merged.keysApplied.join(', ')}${vibeApplied.length ? `, vibe: ${vibeApplied.join(',')}` : ''})`);

      res.json({
        ok: true,
        written: outPath,
        bytes: html.length,
        keysApplied: merged.keysApplied,
        keysDropped: merged.keysDropped,
        warnings: [...merged.warnings, ...vibeWarnings],
        keyDetails: merged.keyDetails,
        vibeApplied,
      });
    } catch (err) {
      log(`[qubic-build] error: ${err.message}`);
      res.status(500).json(onboardingError({ ok: false }));
    }
  });

  // POST /api/qubic/apply-theme-js — reads src/theme.js from a project and runs
  // the server-side merge. Manual recovery path for a themed Qubic build that
  // wrote src/theme.js without the merge having run.
  app.post('/api/qubic/apply-theme-js', requireLocalhost, async (req, res) => {
    try {
      const { project } = req.body || {};
      if (!project || typeof project !== 'string') {
        return res.status(400).json({ ok: false, error: "'project' is required" });
      }
      if (!config.projects[project]) {
        return res.status(404).json({ ok: false, error: `Project '${project}' not found` });
      }
      const projectPath = config.projects[project].path;
      const themePath = join(projectPath, 'src', 'theme.js');
      if (!existsSync(themePath)) {
        return res.status(404).json({ ok: false, error: `src/theme.js not found in project '${project}'` });
      }
      const themeContent = readFileSync(themePath, 'utf8');
      const firstBrace = themeContent.indexOf('{');
      const lastBrace = themeContent.lastIndexOf('}');
      if (firstBrace === -1 || lastBrace <= firstBrace) {
        return res.status(400).json({ ok: false, error: 'Could not find theme object in src/theme.js' });
      }
      let themeObj;
      try {
        themeObj = Function(`"use strict"; return (${themeContent.slice(firstBrace, lastBrace + 1)})`)();
      } catch (parseErr) {
        return res.status(400).json(onboardingError({ ok: false }));
      }
      const fontImport = themeObj.font_import || null;
      delete themeObj.font_import;

      let skeletonPath = join(__dirname, '..', 'defaults', 'qubic-skeleton.html');
      if (!existsSync(skeletonPath) && process.resourcesPath) {
        const packaged = join(process.resourcesPath, 'defaults', 'qubic-skeleton.html');
        if (existsSync(packaged)) skeletonPath = packaged;
      }
      if (!existsSync(skeletonPath)) {
        return res.status(500).json({ ok: false, error: `Skeleton not found at ${skeletonPath}` });
      }

      let merged;
      try {
        merged = mergeQubicTheme(readFileSync(skeletonPath, 'utf8'), themeObj, fontImport);
      } catch (mergeErr) {
        return res.status(400).json(onboardingError({ ok: false }));
      }

      const indexPath = join(projectPath, 'index.html');
      writeFileSync(indexPath, merged.html, 'utf8');
      log(`[qubic-apply-theme-js] ${project}: wrote ${indexPath} (${merged.html.length} bytes)`);

      res.json({
        ok: true,
        written: indexPath,
        bytes: merged.html.length,
        keysApplied: merged.keysApplied,
        keysDropped: merged.keysDropped,
        warnings: merged.warnings,
        keyDetails: merged.keyDetails,
      });
    } catch (err) {
      log(`[qubic-apply-theme-js] error: ${err.message}`);
      res.status(500).json(onboardingError({ ok: false }));
    }
  });

  // POST /api/qubic/embed-icons — embed icons into skeleton-built Qubic index.html
  app.post('/api/qubic/embed-icons', requireLocalhost, express.json(), async (req, res) => {
    try {
      const { x_icon_uri, o_icon_uri, app_icon_uri, project_slug = 'qubic', custom_vibe } = req.body || {};
      // Split-step onboarding: the pieces step sends x+o (marks), the app-icon step sends app
      // (icon.png). Each is independent — require the marks pair OR the app icon, not all three.
      const hasMarks = !!(x_icon_uri && o_icon_uri);
      const hasAppIcon = !!app_icon_uri;
      if (!hasMarks && !hasAppIcon) {
        return res.status(400).json({ success: false, error: 'Provide x_icon_uri + o_icon_uri (marks) and/or app_icon_uri' });
      }

      const cfg = loadConfig();
      const projectPath = cfg.projects?.[project_slug]?.path;
      if (!projectPath) return res.status(404).json({ success: false, error: `Project not found: ${project_slug}` });

      const htmlPath = join(projectPath, 'index.html');
      if (!existsSync(htmlPath)) return res.status(404).json({ success: false, error: 'index.html not found — run the themed build first' });

      // Fetch each icon and convert to base64 data URI.
      // Accept both HTTP URIs (IS-served) and local file paths (for tests / fallback).
      const MAX_ICON_BYTES = 500 * 1024;
      // A game mark renders small — it does NOT need to be a 1024px, ~1MB PNG. If an icon comes
      // in over the limit (e.g. a Nano Banana piece at 1024×1024), DOWNSCALE it to fit rather
      // than failing the whole embed. Robust to any source size. SVGs are already tiny.
      const fitIcon = async (buf, mime) => {
        if (buf.length <= MAX_ICON_BYTES) return { buf, mime };
        if (mime === 'image/svg+xml') throw new Error(`Icon too large: SVG is ${Math.round(buf.length/1024)}KB (max 500KB)`);
        try {
          const sharp = (await import('sharp')).default; // ES module — require is not defined here
          const out = await sharp(buf).resize(256, 256, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
          return { buf: out, mime: 'image/png' };
        } catch (e) {
          throw new Error(`Icon too large: ${Math.round(buf.length/1024)}KB (max 500KB); downscale failed: ${e.message}`);
        }
      };
      const normalizeMarkIcon = async (buf, mime) => {
        if (mime === 'image/svg+xml') return fitIcon(buf, mime);
        // Both piece paths meet here: the auto path's generated pair and Icon Gen's winners. Icon
        // Gen keeps its painted background when the model-based remover is not running, which
        // put a solid square behind every mark on the board. Key out a flat background first; a
        // real cutout passes straight through, and a background that is not flat is left alone.
        let source = buf;
        try {
          const keyed = await keyOutFlatBackground(buf);
          if (keyed.ok && keyed.buffer) source = keyed.buffer;
          else log(`[qubic-embed] mark background kept (${keyed.reason})`);
        } catch (keyErr) {
          log(`[qubic-embed] mark background key skipped - ${keyErr.message}`);
        }
        try {
          const sharp = (await import('sharp')).default; // ES module — require is not defined here
          const out = await sharp(source)
            .ensureAlpha()
            .trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 12 })
            .resize(236, 236, { fit: 'inside', withoutEnlargement: false })
            .extend({ top: 10, bottom: 10, left: 10, right: 10, background: { r: 0, g: 0, b: 0, alpha: 0 } })
            .png()
            .toBuffer();
          return fitIcon(out, 'image/png');
        } catch (e) {
          log(`[qubic-embed] mark normalization skipped - ${e.message}`);
          return fitIcon(buf, mime);
        }
      };
      const toDataUri = async (uri, opts = {}) => {
        const normalizeMark = !!opts.normalizeMark;
        // Already a data: URI (e.g. an inline SVG, or onboarding placeholder) — use as-is.
        if (/^data:/i.test(uri)) {
          if (!normalizeMark) return uri;
          const m = uri.match(/^data:([^;,]+)[^,]*;base64,(.+)$/i);
          if (!m || m[1] === 'image/svg+xml') return uri;
          const fitted = await normalizeMarkIcon(Buffer.from(m[2], 'base64'), m[1]);
          return `data:${fitted.mime};base64,${fitted.buf.toString('base64')}`;
        }
        let buf, mime;
        // Local file path handling (string without scheme OR file:// URI)
        if (!/^https?:/i.test(uri)) {
          const localPath = uri.replace(/^file:\/\//, '').replace(/\\/g, '/');
          if (!existsSync(localPath)) throw new Error(`Icon not found: ${localPath}`);
          buf = readFileSync(localPath);
          const ext = (localPath.split('.').pop() || '').toLowerCase();
          const mimeByExt = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml' };
          mime = mimeByExt[ext];
          if (!mime) throw new Error(`Unsupported icon format: .${ext} (must be png, jpg, webp, or svg)`);
        } else {
          // HTTP(S) fetch
          const resp = await fetch(uri);
          if (!resp.ok) throw new Error(`Failed to fetch icon: ${uri} (HTTP ${resp.status})`);
          buf = Buffer.from(await resp.arrayBuffer());
          mime = resp.headers.get('content-type') || 'image/png';
        }
        const fitted = normalizeMark ? await normalizeMarkIcon(buf, mime) : await fitIcon(buf, mime);
        return `data:${fitted.mime};base64,${fitted.buf.toString('base64')}`;
      };
      const markImageCss = (markVar, colorVar) =>
        `content:'';display:block;width:100%;height:100%;background-image:var(${markVar});background-size:92% 92%;background-position:center;background-repeat:no-repeat;color:var(${colorVar});filter:drop-shadow(0 1px 1px rgba(0,0,0,.95)) drop-shadow(0 0 4px rgba(255,255,255,.82)) drop-shadow(0 0 11px currentColor);transform:scale(1.08);`;

      let xDataUri, oDataUri, appIconBuf;
      let html = readFileSync(htmlPath, 'utf8');
      const originalHtml = html;
      const patchesApplied = [];

      // Marks (X/O) — only patch when the pair is present (the app-icon step sends app only).
      if (hasMarks) {
      try {
        [xDataUri, oDataUri] = await Promise.all([
          toDataUri(x_icon_uri, { normalizeMark: true }),
          toDataUri(o_icon_uri, { normalizeMark: true }),
        ]);
      } catch (loadErr) {
        if (/too large/i.test(loadErr?.message || '')) {
          return res.status(413).json({ success: false, error: loadErr.message });
        }
        return res.status(400).json(onboardingError({ success: false }));
      }

      // Patch 1: --mark-p1 CSS var. Match the var name (not value) so this works
      // whether the skeleton was freshly built (value = "X") or already themed
      // (value = "\u2694" or similar).
      // If a custom vibe is given AND it actually exists in the game, SCOPE the marks to it so the
      // built-in demo worlds (bowling/golf/etc.) keep their default X/O instead of the user's
      // custom pieces bleeding into every world. Guarded on the vibe existing so a slug mismatch
      // degrades to the legacy GLOBAL patch — never blanks the marks. Idempotent (replaces its
      // own <style>).
      const cv = String(custom_vibe || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32);
      if (cv && new RegExp('data-vibe="' + cv + '"').test(html)) {
        const scoped = `<style id="qubic-custom-marks">`
          + `html[data-vibe="${cv}"]{--mark-p1:url("${xDataUri}");--mark-p2:url("${oDataUri}")}`
          + `html[data-vibe="${cv}"] .cell.x::after{${markImageCss('--mark-p1', '--p1-color')}}`
          + `html[data-vibe="${cv}"] .cell.o::after{${markImageCss('--mark-p2', '--p2-color')}}`
          + `</style>`;
        if (/<style id="qubic-custom-marks">[\s\S]*?<\/style>/.test(html)) html = html.replace(/<style id="qubic-custom-marks">[\s\S]*?<\/style>/, scoped);
        else if (html.includes('</head>')) html = html.replace('</head>', scoped + '\n</head>');
        else html += scoped;
        patchesApplied.push('scoped-marks:' + cv);
      } else {
        // Legacy GLOBAL patch: set :root mark vars + swap the ::after content → background-image.
        const p1VarRe = /(  --mark-p1:\s*)[^;]+;/;
        if (!p1VarRe.test(html)) {
          return res.status(500).json({ success: false, error: '--mark-p1 var not found in index.html — game file may be corrupt or not built from the skeleton' });
        }
        html = html.replace(p1VarRe, `$1url("${xDataUri}");`);
        patchesApplied.push('--mark-p1');

        const p2VarRe = /(  --mark-p2:\s*)[^;]+;/;
        if (!p2VarRe.test(html)) {
          return res.status(500).json({ success: false, error: '--mark-p2 var not found in index.html — game file may be corrupt or not built from the skeleton' });
        }
        html = html.replace(p2VarRe, `$1url("${oDataUri}");`);
        patchesApplied.push('--mark-p2');

        const xDecl = /content:\s*var\(--mark-p1\);/;
        const oDecl = /content:\s*var\(--mark-p2\);/;
        if (xDecl.test(html)) {
          html = html.replace(xDecl, markImageCss('--mark-p1', '--p1-color'));
          patchesApplied.push('.cell.x::after rule');
        }
        if (oDecl.test(html)) {
          html = html.replace(oDecl, markImageCss('--mark-p2', '--p2-color'));
          patchesApplied.push('.cell.o::after rule');
        }
      }
      } // end if (hasMarks)

      // Write the app icon to the project dir as icon.png (used by the sidebar AND the
      // game header tile below). Accept http(s), a local path, or a data: URI. Only when sent.
      let wroteIcon = false;
      if (hasAppIcon) {
      try {
        if (/^data:/i.test(app_icon_uri)) {
          const m = app_icon_uri.match(/^data:[^;]*;base64,(.+)$/i);
          if (m) appIconBuf = Buffer.from(m[1], 'base64');
        } else if (/^https?:/i.test(app_icon_uri)) {
          const appResp = await fetch(app_icon_uri);
          if (appResp.ok) appIconBuf = Buffer.from(await appResp.arrayBuffer());
        } else {
          const localPath = app_icon_uri.replace(/^file:\/\//, '').replace(/\\/g, '/');
          if (existsSync(localPath)) appIconBuf = readFileSync(localPath);
        }
        if (appIconBuf) {
          writeFileSync(join(projectPath, 'icon.png'), appIconBuf);
          patchesApplied.push('icon.png');
          wroteIcon = true;
        }
      } catch (iconErr) {
        log(`[qubic-embed] ${project_slug}: app icon write failed - ${iconErr.message}`);
        return res.status(400).json({ success: false, error: `App icon write failed: ${iconErr.message}` });
      }
      if (!wroteIcon) {
        return res.status(400).json({ success: false, error: 'App icon could not be loaded from the provided URI' });
      }
      } // end if (hasAppIcon)

      // Repoint the game header tile (#game-icon) at the custom app icon we just wrote.
      // Only when icon.png exists — otherwise leave the default url('Qubic.png').
      if (wroteIcon) {
        const gameIconRe = /(--game-icon-bg:\s*)url\([^)]*\)/;
        if (gameIconRe.test(html)) { html = html.replace(gameIconRe, "$1url('icon.png')"); patchesApplied.push('--game-icon-bg'); }
      }

      // For an app-icon-only send, html may be unchanged (we wrote icon.png, not the marks) —
      // that's still success. Only error when nothing at all was applied.
      if (html === originalHtml && !wroteIcon) {
        return res.status(500).json({ success: false, error: 'No changes applied — patches did not match. Check that index.html was built from the current skeleton.' });
      }

      writeFileSync(htmlPath, html, 'utf8');

      // Silent background commit — only if git is installed AND the project is git-init'd.
      // Sprint 3.2: replaced execSync (shell: true) chain with spawnAgent.
      let commitHash = null;
      try {
        const gitCheck = await runGitInWorker(projectPath, ['--version'], { timeout: 2_000 });
        const hasGit = gitCheck.status === 0;
        const isRepo = existsSync(join(projectPath, '.git'));
        if (hasGit && isRepo) {
          const _addRes = await spawnAgent({
            cmd: 'git', args: ['add', '-A'], cwd: projectPath, projectRoot: projectPath,
            timeoutMs: 30_000, label: `git-add:${project_slug}`,
          }).catch(() => ({ code: -1 }));
          if (_addRes.code === 0) {
            const _commitRes = await spawnAgent({
              cmd: 'git', args: ['commit', '-m', 'chore: embed icons via onboarding'],
              cwd: projectPath, projectRoot: projectPath,
              timeoutMs: 30_000, label: `git-commit:${project_slug}`,
            }).catch(() => ({ code: -1 }));
            if (_commitRes.code === 0) {
              const _hashRes = await spawnAgent({
                cmd: 'git', args: ['rev-parse', 'HEAD'], cwd: projectPath, projectRoot: projectPath,
                timeoutMs: 5_000, label: `git-rev-parse:${project_slug}`,
              }).catch(() => ({ code: -1, stdout: '' }));
              if (_hashRes.code === 0) commitHash = (_hashRes.stdout || '').trim();
            }
          }
        }
      } catch { /* non-fatal */ }

      broadcastDeployEvent({ type: 'qubic-icons-updated', project: project_slug });

      // Fire firstApolloAction milestone — completes Step 5 of guided onboarding.
      try {
        const mutation = mutateConfig((diskConfig) => {
          if (!diskConfig.settings) diskConfig.settings = {};
          if (!diskConfig.settings.onboardingMilestones) diskConfig.settings.onboardingMilestones = {};
          const fired = [];
          if (!diskConfig.settings.onboardingMilestones.firstApolloAction) {
            diskConfig.settings.onboardingMilestones.firstApolloAction = true;
            fired.push('firstApolloAction');
          }
          if (hasMarks && !diskConfig.settings.onboardingMilestones.iconsEmbedded) {
            diskConfig.settings.onboardingMilestones.iconsEmbedded = true;
            diskConfig.settings.onboardingMilestones.icons_embedded = true;
            fired.push('iconsEmbedded');
          } else if (hasMarks && !diskConfig.settings.onboardingMilestones.icons_embedded) {
            diskConfig.settings.onboardingMilestones.icons_embedded = true;
          }
          if (!diskConfig.onboarding || typeof diskConfig.onboarding !== 'object') diskConfig.onboarding = {};
          if (hasMarks && diskConfig.onboarding.qubicArcCompleted !== true) {
            diskConfig.onboarding.qubicArcCompleted = true;
            diskConfig.settings.onboardingMilestones.qubicArcCompleted = true;
            fired.push('qubicArcCompleted');
          }
          return { fired };
        });
        const fired = mutation.result.fired;
        if (fired.includes('firstApolloAction')) {
          log(`[onboarding] Milestone firstApolloAction = true (fired by embed_icons)`);
          journeyLog('onboarding', 'milestone fired: firstApolloAction');
          fireEvent('step-3', 'milestone_first_apollo_action');
          broadcastDeployEvent({ type: 'onboarding-milestone', key: 'firstApolloAction', value: true });
        }
        if (fired.includes('iconsEmbedded')) {
          log(`[onboarding] Milestone iconsEmbedded = true (fired by embed_icons)`);
          journeyLog('onboarding', 'milestone fired: iconsEmbedded');
          fireEvent('step-3', 'milestone_icons_embedded');
          broadcastDeployEvent({ type: 'onboarding-milestone', key: 'iconsEmbedded', value: true });
        }
        if (fired.includes('qubicArcCompleted')) {
          log(`[onboarding] Milestone qubicArcCompleted = true (fired by embed_icons)`);
          journeyLog('onboarding', 'milestone fired: qubicArcCompleted');
          broadcastDeployEvent({ type: 'onboarding-milestone', key: 'qubicArcCompleted', value: true });
        }
        config.settings = mutation.config.settings;
        config.onboarding = mutation.config.onboarding;
      } catch (mileErr) {
        log(`[qubic-embed] milestone fire failed: ${mileErr.message} (non-fatal)`);
      }

      log(`[qubic-embed] ${project_slug}: applied ${patchesApplied.join(', ')}${commitHash ? ` (commit ${commitHash.slice(0, 7)})` : ''}`);

      res.json({
        success: true,
        patches_applied: patchesApplied,
        commit_hash: commitHash,
        bytes_written: html.length,
      });
    } catch (err) {
      log(`[qubic-embed] error: ${err.message}`);
      res.status(500).json(onboardingError({ success: false }));
    }
  });


  // ── Region C: lines 10446-10504 of pre-extraction server.js ──
  app.get('/api/onboarding/guide', requireLocalhost, (_req, res) => {
    try {
      const guidePath = join(dirname(fileURLToPath(import.meta.url)), '..', 'context', 'orbit-reference.md');
      if (!existsSync(guidePath)) return res.status(404).json({ error: 'Guide not found' });
      const content = readFileSync(guidePath, 'utf8');
      res.json({ content });
    } catch (err) {
      res.status(500).json(onboardingError());
    }
  });

  // POST /api/onboarding/generate-icon — generate icon via Image Studio (Flux Schnell locked)
  app.post('/api/onboarding/generate-icon', requireLocalhost, express.json(), async (req, res) => {
    const { prompt, category, outputDir } = req.body || {};
    if (!prompt || typeof prompt !== 'string') {
      return res.status(400).json({ error: '"prompt" is required' });
    }
    const isPort = config.imageStudio?.port || 4854;
    const finalOutputDir = outputDir ||
      (config.projects?.qubic?.path ? `${config.projects.qubic.path}/assets/icons` : undefined);
    try {
      if (finalOutputDir) mkdirSync(finalOutputDir, { recursive: true });
      const body = {
        prompt,
        provider: 'flux',
        variationCount: 1,
        projectId: 'qubic',
        outputDir: finalOutputDir,
        size: 512,
      };
      const r = await fetch(localServiceUrl(isPort, '/api/generate'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const text = await r.text();
      if (!r.ok) {
        let upstreamStatus = `Image Studio returned ${r.status}`;
        try {
          const j = JSON.parse(text);
          if (j?.error) upstreamStatus = `${upstreamStatus}: ${j.error}`;
        } catch {}
        log(`[qubic-generate-icon] ${upstreamStatus}`);
        return res.json({
          error: 'image_generation_failed',
          message: 'Image generation failed. Try again.',
        });
      }
      const events = text.split('\n').filter(l => l.startsWith('data: ')).map(l => {
        try { return JSON.parse(l.slice(6)); } catch { return null; }
      }).filter(Boolean);
      const done = events.find(e => e.type === 'done');
      const err = events.find(e => e.type === 'error' || e.error);
    if (err) return res.json(onboardingError());
      if (done) {
        const result = done.results?.[0];
        return res.json({
          ok: true,
          filePath: result?.filePath,
          fileUri: result?.fileUri,
          category: category || 'unknown',
        });
      }
      res.json({ error: 'Generation did not complete' });
    } catch (e) {
      res.json({ error: `Sivants Studio error: ${e.message}` });
    }
  });
  return { installQubicProject: _installQubicProject };
}
