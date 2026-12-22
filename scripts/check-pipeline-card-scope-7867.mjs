#!/usr/bin/env node
// One-time, read-only preview of recent cards affected by the settlement/card changes.
import { spawnSync } from '../src/managed-child-process.js';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { configPath, queueDb } from '../src/paths.js';

const config = JSON.parse(readFileSync(configPath, 'utf8'));
const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
const db = new DatabaseSync(queueDb, { readOnly: true });
const rows = db.prepare(`SELECT id, project, prompt_number, status, verdict, report_status,
    report_summary, terminal_reason, metadata, integrated_commit_hash,
    integration_push_state, push_confirmed_at, push_error
  FROM prompts WHERE COALESCE(completed_at, updated_at) >= ?
    AND status IN ('completed', 'partial', 'failed', 'failed_setup', 'launch_failed', 'guard_dead')
  ORDER BY id`).all(cutoff);
db.close();

const object = value => {
  try { return JSON.parse(value || '{}') || {}; } catch { return {}; }
};
const ancestor = (root, commit, ref) => {
  if (!root || !commit || !ref) return null;
  const result = spawnSync('git', ['merge-base', '--is-ancestor', commit, ref], {
    cwd: root, windowsHide: true, timeout: 15_000,
  });
  return result.status === 0 ? true : result.status === 1 && !result.error ? false : null;
};

for (const row of rows) {
  const reasons = [];
  const reason = object(row.terminal_reason);
  const metadata = object(row.metadata);
  const projectRoot = config.projects?.[row.project]?.path;
  const needsRemoteCheck = !row.push_confirmed_at && Boolean(row.integrated_commit_hash);
  const ref = !needsRemoteCheck ? null : reason.evidence?.publish?.upstream?.ref
    || (() => {
      if (!projectRoot) return null;
      const branch = config.projects?.[row.project]?.gitPublish?.branch || 'master';
      const probe = spawnSync('git', ['for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`], {
        cwd: projectRoot, encoding: 'utf8', windowsHide: true, timeout: 10_000,
      });
      return probe.status === 0 ? String(probe.stdout || '').trim() : null;
    })();
  const remote = needsRemoteCheck
    ? ancestor(projectRoot, row.integrated_commit_hash, ref) : null;
  if (remote === true && !row.push_confirmed_at) reasons.push('remote ancestry would replace unpublished card copy after settlement');
  if (row.status === 'partial' && row.push_confirmed_at) reasons.push('landed partial loses Retry and remote doubt');
  if (row.verdict === 'shipped' && row.push_confirmed_at) reasons.push('shipped card loses What to do');
  if (metadata.autoPushRecovery) reasons.push('project checkout warning leaves prompt card');
  if (row.status === 'failed' && row.report_summary) reasons.push('agent stop reason becomes headline; queued duration leaves');
  if (['failed', 'failed_setup', 'launch_failed', 'guard_dead', 'partial'].includes(row.status)) reasons.push('retry classification status line leaves card');
  if (!reasons.length) continue;
  console.log(JSON.stringify({
    queueRowId: row.id, project: row.project, promptNumber: row.prompt_number,
    remoteRef: ref || null, integratedCommitAncestor: remote,
    changes: reasons,
  }));
}
