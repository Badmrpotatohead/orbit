// ============================================================
// Orbit — Dispatch release-note routes
// ============================================================
// HTTP surface behind the single Dispatch review panel. Target-agnostic: the
// same endpoints serve desktop, web, backend/service, Android, iOS, and custom
// Dispatch targets.

import express from 'express';

import { getDb } from '../queue.js';
import { getBuild } from '../modules/build-runner.js';
import { fetchRemoteHistory } from '../modules/remote-build-client.js';
import { runGitInWorker } from '../git-executor.js';
import { readReleaseConfig } from '../modules/release-config.js';
import { createReleaseNoteCommitReader } from '../release-notes-commits.js';
import { buildReleaseNoteReview, defaultReleaseChannel } from '../release-notes-review.js';
import {
  approveReleaseNoteRevision,
  getReleaseNote,
  listReleaseNotePublications,
  listReleaseNoteEvents,
  normalizeReleaseIdentity,
  releaseIdentityFingerprint,
  resolveReleaseNoteSourceRange,
  saveReleaseNoteRevision,
} from '../release-notes.js';
import {
  listReleaseNoteAdapters,
  getReleaseNoteAdapter,
  resolveReleaseNoteAdapterForTarget,
} from '../release-notes-adapters.js';

function text(value) {
  return String(value == null ? '' : value).trim();
}

function projectRootFromConfig(config, project) {
  const entry = config?.projects?.[project];
  return typeof entry?.path === 'string' && entry.path.trim() ? entry.path.trim() : null;
}

async function headCommitFor(projectRoot, requested) {
  const explicit = text(requested);
  if (explicit) return explicit.toLowerCase();
  try {
    const result = await runGitInWorker(projectRoot, ['rev-parse', 'HEAD'], { label: 'release-notes-head' });
    return result?.status === 0 ? String(result.stdout || '').trim().toLowerCase() : '';
  } catch {
    return '';
  }
}

export function mountReleaseNotesRoutes({
  app,
  config,
  requireLocalhost,
  getConfig = null,
  db = null,
  log = null,
  readBuild = getBuild,
  readRemoteHistory = fetchRemoteHistory,
} = {}) {
  if (!app) throw new Error('mountReleaseNotesRoutes requires app');
  const guard = requireLocalhost || ((_req, _res, next) => next());
  const currentConfig = () => (typeof getConfig === 'function' ? getConfig() : config);
  const database = () => db || getDb();

  async function buildInput(project, input) {
    if (!text(input.buildId)) return input;
    const nodeId = text(input.nodeId);
    const row = nodeId && nodeId !== 'local'
      ? (await readRemoteHistory(nodeId, project, 100))?.builds?.find(candidate => String(candidate.id) === text(input.buildId))
      : readBuild(text(input.buildId), { db: database() });
    if (!row || row.project !== project || row.provenance === 'legacy-mobile') {
      throw new Error('The selected Dispatch build could not be resolved on its owning machine. Select a known build from history.');
    }
    return { ...input, target: row.target, version: row.version,
      buildIdentifier: ['ipa', 'aab', 'apk'].includes(row.kind) ? text(row.build_number) : String(row.id),
      toCommit: text(row.source_commit), headCommit: text(row.source_commit),
      channel: row.release_channel || (row.upload_intent === 'testflight' ? 'testflight' : ''),
      destination: row.release_destination || '', boundBuild: row };
  }

  function releaseContext(project) {
    const cfg = currentConfig();
    const projectRoot = projectRootFromConfig(cfg, project);
    if (!projectRoot) return { error: 'Project not found.', code: 404 };
    const release = readReleaseConfig(projectRoot, {
      projectSlug: project,
      projectMeta: cfg?.projects?.[project] || null,
    });
    if (!release.enabled) return { error: 'Release config is missing or invalid.', code: 400, projectRoot };
    return { projectRoot, releaseConfig: release.config };
  }

  async function reviewFromRequest(project, input, { regenerate = false } = {}) {
    const ctx = releaseContext(project);
    if (ctx.error) return { error: ctx.error, code: ctx.code };
    try { input = await buildInput(project, input); }
    catch (error) { return { error: error.message, code: 409 }; }
    const target = text(input.target);
    const targetConfig = ctx.releaseConfig?.targets?.[target] || null;
    if (!target) return { error: 'A Dispatch target is required.', code: 400 };
    if (!targetConfig) return { error: 'The Dispatch target is not configured.', code: 400 };
    const version = text(input.version);
    const buildIdentifier = text(input.buildIdentifier || input.build_identifier);
    const headCommit = input.boundBuild ? input.headCommit : await headCommitFor(ctx.projectRoot, input.headCommit || input.toCommit);
    const review = await buildReleaseNoteReview(database(), {
      project,
      target,
      targetConfig,
      channel: input.channel,
      locale: input.locale,
      destination: input.destination,
      version,
      buildIdentifier,
      headCommit,
      manualFromCommit: input.fromCommit || input.manualFromCommit || null,
      publishProvider: ctx.releaseConfig?.publish?.provider || null,
      readCommits: createReleaseNoteCommitReader({ projectRoot: ctx.projectRoot }),
      regenerate,
      actor: text(input.actor) || null,
    });
    const missingFields = [!version && 'version', !buildIdentifier && 'build number / identifier', !headCommit && 'source commit'].filter(Boolean);
    let artifactReuseReason = null;
    if (input.boundBuild && ['ipa', 'aab'].includes(input.boundBuild.kind)) {
      let manifest = [];
      try { manifest = Array.isArray(input.boundBuild.artifact_manifest) ? input.boundBuild.artifact_manifest : JSON.parse(input.boundBuild.artifact_manifest || '[]'); } catch { /* Report missing durable evidence below. */ }
      if (input.boundBuild.verify_result !== 'passed' || !manifest.some(item => item.path && item.sha512)) {
        artifactReuseReason = 'This older record lacks durable verification or artifact checksum evidence. Its files and log are preserved; artifact recovery is required before uploading these bytes.';
      }
    }
    return { review: { ...review, buildId: input.boundBuild ? String(input.boundBuild.id) : null, missingFields, artifactReuseReason },
      projectRoot: ctx.projectRoot, releaseConfig: ctx.releaseConfig, targetConfig, headCommit };
  }

  app.get('/release/notes/adapters', guard, (_req, res) => {
    res.json({ ok: true, adapters: listReleaseNoteAdapters() });
  });

  app.get('/release/notes/:project/review', guard, async (req, res) => {
    const outcome = await reviewFromRequest(req.params.project, req.query || {});
    if (outcome.error) return res.status(outcome.code || 400).json({ ok: false, error: outcome.error });
    res.json({ ok: true, review: outcome.review });
  });

  app.post('/release/notes/:project/regenerate', guard, express.json({ limit: '256kb' }), async (req, res) => {
    const outcome = await reviewFromRequest(req.params.project, req.body || {}, { regenerate: true });
    if (outcome.error) return res.status(outcome.code || 400).json({ ok: false, error: outcome.error });
    res.json({ ok: true, review: outcome.review });
  });

  // Edit, or supply notes manually when no trustworthy prior revision exists.
  app.post('/release/notes/:project/revision', guard, express.json({ limit: '256kb' }), async (req, res) => {
    const project = req.params.project;
    const ctx = releaseContext(project);
    if (ctx.error) return res.status(ctx.code || 400).json({ ok: false, error: ctx.error });
    let body;
    try { body = await buildInput(project, req.body || {}); }
    catch (error) { return res.status(409).json({ ok: false, error: error.message }); }
    const target = text(body.target);
    const targetConfig = ctx.releaseConfig?.targets?.[target] || null;
    const adapter = resolveReleaseNoteAdapterForTarget({
      destination: body.destination,
      kind: targetConfig?.kind,
      platform: targetConfig?.platform,
      publishProvider: ctx.releaseConfig?.publish?.provider || null,
    });
    const channel = defaultReleaseChannel({ target, targetConfig, requested: body.channel });
    const headCommit = body.boundBuild ? body.headCommit : await headCommitFor(ctx.projectRoot, body.headCommit || body.toCommit);
    const range = resolveReleaseNoteSourceRange(database(), {
      project, target, channel, headCommit, manualFromCommit: body.fromCommit || null,
    });
    if (!range.trustworthy) {
      return res.status(409).json({
        ok: false,
        error: 'Supply an explicit source commit range: Orbit has no trustworthy published revision for this target and channel.',
        code: range.reason,
      });
    }
    let identity;
    try {
      identity = normalizeReleaseIdentity({
        project,
        target,
        channel,
        locale: body.locale,
        destination: adapter.id,
        version: body.version,
        buildIdentifier: body.buildIdentifier || body.build_identifier,
        fromCommit: range.fromCommit,
        toCommit: range.toCommit,
      });
    } catch (error) {
      return res.status(400).json({ ok: false, error: error?.message || 'Release identity is incomplete.' });
    }
    const note = saveReleaseNoteRevision(database(), {
      identity,
      body: body.body,
      origin: text(body.origin) || 'manual',
      sourceRangeOrigin: range.origin,
      actor: text(body.actor) || null,
    });
    log?.(`[release-notes] ${project}/${target}@${channel}: revision ${note.revision} saved`);
    res.json({ ok: true, note, identityFingerprint: releaseIdentityFingerprint(identity) });
  });

  app.post('/release/notes/:project/approve', guard, express.json({ limit: '32kb' }), async (req, res) => {
    const body = req.body || {};
    const noteId = text(body.noteId);
    if (!noteId) return res.status(400).json({ ok: false, error: 'An approval requires the note revision id.' });
    const note = getReleaseNote(database(), noteId);
    if (!note || note.project !== req.params.project) return res.status(404).json({ ok: false, error: 'Note revision not found for this project.' });
    if (body.identityFingerprint && body.identityFingerprint !== note.identity_fingerprint) {
      return res.status(409).json({ ok: false, error: 'The release identity changed. Reload the review before approving.' });
    }
    if (body.buildId) {
      const ctx = await reviewFromRequest(req.params.project, body);
      if (ctx.error || ctx.review.identityFingerprint !== note.identity_fingerprint) {
        return res.status(409).json({ ok: false, error: ctx.error || 'The note does not match the selected build and source range.' });
      }
    }
    const outcome = approveReleaseNoteRevision(database(), {
      noteId,
      approvedBy: text(body.approvedBy) || text(body.actor),
      maxLength: getReleaseNoteAdapter(note.destination)?.maxLength || null,
    });
    if (!outcome.ok) return res.status(409).json({ ok: false, error: outcome.reason, code: outcome.code });
    log?.(`[release-notes] ${req.params.project}: note ${noteId} approved by ${outcome.note.approved_by}`);
    res.json({ ok: true, note: outcome.note });
  });

  app.get('/release/notes/:project/history', guard, (req, res) => {
    res.json({
      ok: true,
      publications: listReleaseNotePublications(database(), {
        project: req.params.project,
        target: text(req.query?.target) || null,
        channel: text(req.query?.channel) || null,
        limit: Number(req.query?.limit) || 100,
      }),
      events: listReleaseNoteEvents(database(), {
        identityFingerprint: text(req.query?.identityFingerprint) || null,
        limit: Number(req.query?.limit) || 100,
      }),
    });
  });

  return { ok: true };
}
