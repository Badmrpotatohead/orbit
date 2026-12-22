import { randomUUID } from 'node:crypto';

const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/i;
const PENDING_REF_PATTERN = /^refs\/orbit\/release-pending\/[A-Za-z0-9._-]{6,200}$/;
const initializedDbs = new WeakSet();

function nowIso() {
  return new Date().toISOString();
}

function json(value, fallback = null) {
  try { return value == null ? fallback : JSON.parse(value); } catch { return fallback; }
}

function normalizeParticipants(participants) {
  const rows = (Array.isArray(participants) ? participants : []).map((participant) => ({
    target: String(participant?.target || '').trim(),
    platform: String(participant?.platform || participant?.target || '').trim(),
    nodeId: String(participant?.nodeId || '').trim(),
    nodeLabel: String(participant?.nodeLabel || participant?.nodeId || '').trim(),
  }));
  if (!rows.length || rows.length > 8) throw new Error('A release group requires between one and eight members.');
  if (rows.some(row => !row.target || !row.platform || !row.nodeId)) throw new Error('Every release-group member requires target, platform, and node identity.');
  if (new Set(rows.map(row => row.target)).size !== rows.length) throw new Error('A release group cannot contain duplicate targets.');
  return rows.sort((a, b) => a.target.localeCompare(b.target));
}

function hydrateGroup(db, row) {
  if (!row) return null;
  const members = db.prepare('SELECT * FROM release_group_members WHERE group_id = ? ORDER BY target').all(row.id)
    .map(member => ({ ...member, artifact_evidence: json(member.artifact_evidence, null) }));
  return { ...row, members };
}

export function ensureReleaseGroupSchema(db) {
  if (!db) throw new Error('A database is required for release groups.');
  if (initializedDbs.has(db)) return { ok: true };
  db.exec(`
    CREATE TABLE IF NOT EXISTS release_groups (
      id                 TEXT PRIMARY KEY,
      project            TEXT NOT NULL,
      version            TEXT NOT NULL,
      tag                TEXT NOT NULL,
      state              TEXT NOT NULL DEFAULT 'intent',
      pending_ref        TEXT,
      version_commit     TEXT,
      source_commit      TEXT,
      remote             TEXT,
      default_branch     TEXT,
      failure_code       TEXT,
      failure_reason     TEXT,
      created_at         TEXT NOT NULL,
      staged_at          TEXT,
      accepted_at        TEXT,
      publishing_at      TEXT,
      published_at       TEXT,
      failed_at          TEXT,
      updated_at         TEXT NOT NULL,
      UNIQUE(project, version)
    );
    CREATE TABLE IF NOT EXISTS release_group_members (
      group_id           TEXT NOT NULL,
      target             TEXT NOT NULL,
      platform           TEXT NOT NULL,
      assigned_node_id   TEXT NOT NULL,
      assigned_node_label TEXT,
      intent_id          TEXT,
      build_id           TEXT,
      state              TEXT NOT NULL DEFAULT 'pending',
      artifact_evidence  TEXT,
      failure_reason     TEXT,
      started_at         TEXT,
      artifact_verified_at TEXT,
      succeeded_at       TEXT,
      updated_at         TEXT NOT NULL,
      PRIMARY KEY(group_id, target),
      FOREIGN KEY(group_id) REFERENCES release_groups(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_release_group_members_build
      ON release_group_members(build_id);
    CREATE INDEX IF NOT EXISTS idx_release_groups_state
      ON release_groups(project, state, updated_at);
  `);
  initializedDbs.add(db);
  return { ok: true };
}

export function getReleaseGroup(db, id) {
  ensureReleaseGroupSchema(db);
  return hydrateGroup(db, db.prepare('SELECT * FROM release_groups WHERE id = ?').get(String(id || '').trim()));
}

export function getReleaseGroupByVersion(db, project, version) {
  ensureReleaseGroupSchema(db);
  return hydrateGroup(db, db.prepare('SELECT * FROM release_groups WHERE project = ? AND version = ?')
    .get(String(project || '').trim(), String(version || '').trim()));
}

export function recoverInterruptedReleaseGroupPublications(db) {
  ensureReleaseGroupSchema(db);
  const timestamp = nowIso();
  const result = db.prepare(`
    UPDATE release_groups
       SET state = 'accepted', publishing_at = NULL, updated_at = ?
     WHERE state = 'publishing'
  `).run(timestamp);
  return { recovered: result.changes };
}

export function listReleaseGroups(db, { states = [], limit = 100 } = {}) {
  ensureReleaseGroupSchema(db);
  const normalizedStates = (Array.isArray(states) ? states : []).map(value => String(value || '').trim()).filter(Boolean);
  const boundedLimit = Math.max(1, Math.min(Number(limit) || 100, 500));
  const rows = normalizedStates.length
    ? db.prepare(`SELECT * FROM release_groups WHERE state IN (${normalizedStates.map(() => '?').join(', ')}) ORDER BY updated_at LIMIT ?`).all(...normalizedStates, boundedLimit)
    : db.prepare('SELECT * FROM release_groups ORDER BY updated_at DESC LIMIT ?').all(boundedLimit);
  return rows.map(row => hydrateGroup(db, row));
}

export function createOrResolveReleaseGroup(db, {
  id = randomUUID(), project, version, participants,
} = {}) {
  ensureReleaseGroupSchema(db);
  const normalizedProject = String(project || '').trim();
  const normalizedVersion = String(version || '').trim();
  if (!normalizedProject || !SEMVER_PATTERN.test(normalizedVersion)) throw new Error('Release group project and X.Y.Z version are required.');
  const normalizedParticipants = normalizeParticipants(participants);
  const existing = getReleaseGroupByVersion(db, normalizedProject, normalizedVersion);
  if (existing) {
    const existingTargets = existing.members.map(member => member.target).sort();
    const requestedTargets = normalizedParticipants.map(member => member.target);
    if (JSON.stringify(existingTargets) !== JSON.stringify(requestedTargets)) {
      throw new Error(`Release group ${existing.id} already owns ${normalizedProject} ${normalizedVersion} with a different target set.`);
    }
    return { created: false, group: existing };
  }
  const timestamp = nowIso();
  const groupId = String(id || '').trim();
  if (!/^[A-Za-z0-9._-]{6,200}$/.test(groupId)) throw new Error('Release group id is invalid.');
  const insert = () => {
    db.prepare(`
      INSERT INTO release_groups (id, project, version, tag, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'intent', ?, ?)
    `).run(groupId, normalizedProject, normalizedVersion, `v${normalizedVersion}`, timestamp, timestamp);
    const memberInsert = db.prepare(`
      INSERT INTO release_group_members
        (group_id, target, platform, assigned_node_id, assigned_node_label, state, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?)
    `);
    for (const member of normalizedParticipants) {
      memberInsert.run(groupId, member.target, member.platform, member.nodeId, member.nodeLabel || member.nodeId, timestamp);
    }
  };
  if (typeof db.transaction === 'function') db.transaction(insert)(); else insert();
  return { created: true, group: getReleaseGroup(db, groupId) };
}

export function resetReleaseGroupForRetry(db, id, { participants = null } = {}) {
  ensureReleaseGroupSchema(db);
  const group = getReleaseGroup(db, id);
  if (!group) throw new Error('Release group was not found.');
  if (!String(group.state).startsWith('failed_')) return { reset: false, group };
  const requested = participants ? normalizeParticipants(participants) : null;
  if (requested) {
    const existingTargets = group.members.map(member => member.target).sort();
    if (JSON.stringify(existingTargets) !== JSON.stringify(requested.map(member => member.target))) {
      throw new Error('A release-group retry must retain the original target set.');
    }
  }
  const timestamp = nowIso();
  const reset = () => {
    db.prepare(`
      UPDATE release_groups
         SET state = 'intent', pending_ref = NULL, version_commit = NULL, source_commit = NULL,
             remote = NULL, default_branch = NULL, failure_code = NULL, failure_reason = NULL,
             staged_at = NULL, accepted_at = NULL, publishing_at = NULL, published_at = NULL,
             failed_at = NULL, updated_at = ?
       WHERE id = ?
    `).run(timestamp, group.id);
    db.prepare(`
      UPDATE release_group_members
         SET intent_id = NULL, build_id = NULL, state = 'pending', artifact_evidence = NULL,
             failure_reason = NULL, started_at = NULL, artifact_verified_at = NULL,
             succeeded_at = NULL, updated_at = ?
       WHERE group_id = ?
    `).run(timestamp, group.id);
    if (requested) {
      const updateMember = db.prepare(`
        UPDATE release_group_members
           SET platform = ?, assigned_node_id = ?, assigned_node_label = ?, updated_at = ?
         WHERE group_id = ? AND target = ?
      `);
      for (const member of requested) updateMember.run(member.platform, member.nodeId, member.nodeLabel || member.nodeId, timestamp, group.id, member.target);
    }
  };
  if (typeof db.transaction === 'function') db.transaction(reset)(); else reset();
  return { reset: true, group: getReleaseGroup(db, group.id) };
}

export function recordReleaseGroupProvenance(db, id, {
  pendingRef, versionCommit, sourceCommit, remote, defaultBranch,
} = {}) {
  ensureReleaseGroupSchema(db);
  const normalizedRef = String(pendingRef || '').trim();
  const normalizedCommit = String(versionCommit || '').trim().toLowerCase();
  const normalizedSource = String(sourceCommit || '').trim().toLowerCase();
  if (!PENDING_REF_PATTERN.test(normalizedRef) || !COMMIT_PATTERN.test(normalizedCommit) || !COMMIT_PATTERN.test(normalizedSource)) {
    throw new Error('Release-group staged provenance is incomplete or invalid.');
  }
  const timestamp = nowIso();
  const result = db.prepare(`
    UPDATE release_groups
       SET state = 'staged', pending_ref = ?, version_commit = ?, source_commit = ?, remote = ?,
           default_branch = ?, staged_at = COALESCE(staged_at, ?), updated_at = ?
     WHERE id = ? AND state = 'intent'
  `).run(normalizedRef, normalizedCommit, normalizedSource, String(remote || 'origin'), String(defaultBranch || '').trim(), timestamp, timestamp, String(id || '').trim());
  if (result.changes !== 1) throw new Error('Release group could not enter staged state.');
  return getReleaseGroup(db, id);
}

export function getReleaseGroupMember(db, id, target) {
  ensureReleaseGroupSchema(db);
  const row = db.prepare('SELECT * FROM release_group_members WHERE group_id = ? AND target = ?')
    .get(String(id || '').trim(), String(target || '').trim());
  return row ? { ...row, artifact_evidence: json(row.artifact_evidence, null) } : null;
}

export function markReleaseGroupMemberStarted(db, id, target, { intentId, buildId } = {}) {
  ensureReleaseGroupSchema(db);
  const timestamp = nowIso();
  const group = getReleaseGroup(db, id);
  if (!group) throw new Error('Release group was not found.');
  const member = group.members.find(row => row.target === String(target || '').trim());
  if (!member) throw new Error('Release-group member was not found.');
  const terminalFailure = String(group.state).startsWith('failed_');
  db.prepare(`
    UPDATE release_group_members
       SET intent_id = ?, build_id = ?, state = ?, started_at = COALESCE(started_at, ?), updated_at = ?
     WHERE group_id = ? AND target = ?
  `).run(String(intentId || '').trim() || null, String(buildId || '').trim() || null,
    terminalFailure ? 'group_failed' : 'running', timestamp, timestamp, group.id, member.target);
  return getReleaseGroup(db, group.id);
}

function failGroup(db, id, state, code, reason) {
  const timestamp = nowIso();
  db.prepare(`
    UPDATE release_groups
       SET state = ?, failure_code = ?, failure_reason = ?, failed_at = COALESCE(failed_at, ?), updated_at = ?
     WHERE id = ? AND state <> 'published'
  `).run(state, String(code || 'release_group_failed'), String(reason || 'The release group failed.'), timestamp, timestamp, id);
  db.prepare(`
    UPDATE release_group_members
       SET state = 'group_failed', failure_reason = ?, succeeded_at = NULL, updated_at = ?
     WHERE group_id = ?
  `).run(String(reason || 'The release group failed.'), timestamp, id);
  try {
    db.prepare(`
      UPDATE release_intents
         SET state = 'group_failed', error_text = ?, finished_at = COALESCE(finished_at, ?),
             lease_expires_at = NULL, updated_at = ?
       WHERE group_id = ?
    `).run(String(reason || 'The release group failed.'), timestamp, timestamp, id);
  } catch { /* release intents may not have been initialized yet */ }
}

export function failReleaseGroup(db, id, {
  state = 'failed_build', code = 'release_group_failed', reason = 'The release group failed.',
} = {}) {
  ensureReleaseGroupSchema(db);
  const group = getReleaseGroup(db, id);
  if (!group) throw new Error('Release group was not found.');
  if (group.state === 'published') return group;
  const run = () => failGroup(db, group.id, state, code, reason);
  if (typeof db.transaction === 'function') db.transaction(run)(); else run();
  return getReleaseGroup(db, group.id);
}

export function acceptReleaseGroup(db, id) {
  ensureReleaseGroupSchema(db);
  const accept = () => {
    const group = getReleaseGroup(db, id);
    if (!group) throw new Error('Release group was not found.');
    if (['accepted', 'publishing', 'published'].includes(group.state)) return { accepted: true, reused: true, group };
    const missing = group.members.filter(member => !member.build_id || !['running', 'artifact_verified'].includes(member.state));
    if (group.state !== 'staged' || missing.length) {
      const names = missing.map(member => member.target).join(', ') || 'group state';
      failGroup(
        db,
        group.id,
        'failed_acceptance',
        'atomic_acceptance_failed',
        `Release-group acceptance failed before every required target started: ${names}.`,
      );
      return { accepted: false, missing: missing.map(member => member.target), group: getReleaseGroup(db, group.id) };
    }
    const timestamp = nowIso();
    const result = db.prepare(`UPDATE release_groups SET state = 'accepted', accepted_at = ?, updated_at = ? WHERE id = ? AND state = 'staged'`)
      .run(timestamp, timestamp, group.id);
    return { accepted: result.changes === 1, reused: false, group: getReleaseGroup(db, group.id) };
  };
  return typeof db.transaction === 'function' ? db.transaction(accept)() : accept();
}

export function recordReleaseGroupMemberOutcome(db, id, target, {
  succeeded, artifactEvidence = null, reason = null,
} = {}) {
  ensureReleaseGroupSchema(db);
  const group = getReleaseGroup(db, id);
  if (!group) throw new Error('Release group was not found.');
  if (group.state === 'published' || String(group.state).startsWith('failed_')) return { readyToPublish: false, group };
  const member = group.members.find(row => row.target === String(target || '').trim());
  if (!member) throw new Error('Release-group member was not found.');
  if (!succeeded) {
    const failureReason = String(reason || `Release target ${member.target} failed.`);
    failReleaseGroup(db, group.id, { state: 'failed_build', code: 'member_build_failed', reason: failureReason });
    return { readyToPublish: false, group: getReleaseGroup(db, group.id) };
  }
  const timestamp = nowIso();
  db.prepare(`
    UPDATE release_group_members
       SET state = 'artifact_verified', artifact_evidence = ?, failure_reason = NULL,
           artifact_verified_at = COALESCE(artifact_verified_at, ?), updated_at = ?
     WHERE group_id = ? AND target = ?
  `).run(JSON.stringify(artifactEvidence || {}), timestamp, timestamp, group.id, member.target);
  try {
    db.prepare(`UPDATE release_intents SET state = 'artifact_verified', error_text = NULL, updated_at = ? WHERE group_id = ? AND target = ?`)
      .run(timestamp, group.id, member.target);
  } catch {}
  const updated = getReleaseGroup(db, group.id);
  return {
    readyToPublish: updated.state === 'accepted' && updated.members.every(row => row.state === 'artifact_verified'),
    group: updated,
  };
}

export function claimReleaseGroupPublication(db, id) {
  ensureReleaseGroupSchema(db);
  const claim = () => {
    const group = getReleaseGroup(db, id);
    if (!group || group.state !== 'accepted' || !group.members.every(member => member.state === 'artifact_verified')) {
      return { claimed: false, group };
    }
    const timestamp = nowIso();
    const result = db.prepare(`
      UPDATE release_groups SET state = 'publishing', publishing_at = ?, updated_at = ?
       WHERE id = ? AND state = 'accepted'
    `).run(timestamp, timestamp, group.id);
    return { claimed: result.changes === 1, group: getReleaseGroup(db, group.id) };
  };
  return typeof db.transaction === 'function' ? db.transaction(claim)() : claim();
}

export function completeReleaseGroupPublication(db, id) {
  ensureReleaseGroupSchema(db);
  const timestamp = nowIso();
  const complete = () => {
    const result = db.prepare(`
      UPDATE release_groups
         SET state = 'published', failure_code = NULL, failure_reason = NULL,
             published_at = ?, updated_at = ?
       WHERE id = ? AND state = 'publishing'
    `).run(timestamp, timestamp, String(id || '').trim());
    if (result.changes !== 1) throw new Error('Release group was not awaiting publication completion.');
    db.prepare(`
      UPDATE release_group_members
         SET state = 'succeeded', failure_reason = NULL, succeeded_at = ?, updated_at = ?
       WHERE group_id = ? AND state = 'artifact_verified'
    `).run(timestamp, timestamp, String(id || '').trim());
    try {
      db.prepare(`
        UPDATE release_intents
           SET state = 'succeeded', error_text = NULL, finished_at = ?, lease_expires_at = NULL, updated_at = ?
         WHERE group_id = ? AND state = 'artifact_verified'
      `).run(timestamp, timestamp, String(id || '').trim());
    } catch {}
  };
  if (typeof db.transaction === 'function') db.transaction(complete)(); else complete();
  return getReleaseGroup(db, id);
}

export function releaseGroupArtifactEvidence(row) {
  let manifest = row?.artifact_manifest;
  if (typeof manifest === 'string') manifest = json(manifest, []);
  const entries = Array.isArray(manifest) ? manifest : [];
  const buildSucceeded = String(row?.status || '').trim().toLowerCase() === 'succeeded';
  const verified = buildSucceeded && entries.length > 0;
  return {
    verified,
    evidence: {
      buildStatus: String(row?.status || '').trim() || null,
      buildId: String(row?.id || row?.buildId || '').trim() || null,
      artifactManifest: entries,
      verifyResult: row?.verify_result || null,
      sourceCommit: row?.source_commit || null,
    },
    reason: verified
      ? null
      : (buildSucceeded ? 'The target reported success without a verified artifact manifest.' : (row?.terminal_failure_reason || row?.verify_output || row?.error || 'The target build failed.')),
  };
}
