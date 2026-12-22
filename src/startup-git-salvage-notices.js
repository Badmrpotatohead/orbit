// Durable hand-off for startup git salvage events (#6066).
//
// The startup sync runs from the launcher shell BEFORE the Orbit server exists,
// so it cannot broadcast an SSE event or write the queue DB. It appends a JSON
// line here instead; the server drains the file on boot and surfaces each entry
// on the dashboard. A file (not the reflog, not stdout in a terminal window the
// operator already closed) is the only channel that survives that gap.

import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const SALVAGE_NOTICE_FILENAME = 'startup-git-salvage.jsonl';

// Cap what a single boot will surface. A launcher stuck in a restart loop must
// not turn into an unbounded file or a hundred dashboard toasts.
const MAX_NOTICES = 50;

// Mirrors src/paths.js orbitDir so the launcher (running before the server, and
// possibly under a custom config dir) writes where the server will look.
export function defaultOrbitHome() {
  return process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit');
}

export function salvageNoticePath(orbitHome = defaultOrbitHome()) {
  return join(orbitHome, SALVAGE_NOTICE_FILENAME);
}

/** Append one salvage notice. Best effort: never throws into the caller. */
export function recordSalvageNotice(notice, { noticePath = salvageNoticePath() } = {}) {
  try {
    mkdirSync(dirname(noticePath), { recursive: true });
    appendFileSync(noticePath, `${JSON.stringify(notice)}\n`, 'utf8');
    return { ok: true, noticePath };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * Read every pending notice and delete the file. Consumption is destructive by
 * design — the dashboard event is the delivery, and a notice replayed on every
 * boot forever is noise, not safety. The salvage BRANCH remains the durable
 * record of the work itself.
 */
export function consumeSalvageNotices({ noticePath = salvageNoticePath() } = {}) {
  let raw = '';
  try {
    if (!existsSync(noticePath)) return [];
    raw = readFileSync(noticePath, 'utf8');
  } catch {
    return [];
  }
  const notices = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { notices.push(JSON.parse(line)); } catch { /* skip a torn line, keep the rest */ }
  }
  try { unlinkSync(noticePath); } catch { /* best effort */ }
  return notices.slice(-MAX_NOTICES);
}

function shellQuote(value) {
  return `'${String(value || '').replace(/'/g, `'"'"'`)}'`;
}

/**
 * Build the exact operator hand-off shown after a restart displaced work.
 * Keep the recovery commands structured so the UI can label and copy them
 * without trying to parse prose.
 */
export function buildSalvageOperatorNotice(notice = {}) {
  const count = Math.max(0, Number(notice.commitCount || 0));
  const plural = count === 1 ? 'commit' : 'commits';
  const salvageBranch = String(notice.salvageBranch || '').trim() || 'the recorded salvage ref';
  const localBranch = String(notice.localBranch || '').trim() || 'the canonical branch';
  const targetRef = String(notice.ref || '').trim() || 'the remote branch';
  const patchPath = String(notice.patchPath || '').trim() || null;
  const commitShas = Array.isArray(notice.commitShas)
    ? notice.commitShas.map(value => String(value || '').trim()).filter(value => /^[0-9a-f]{7,64}$/i.test(value))
    : [];
  const commitCommand = notice.salvageBranch
    ? commitShas.length
      ? `git cherry-pick ${commitShas.join(' ')}`
      : `git cherry-pick $(git rev-list --reverse ${shellQuote(targetRef)}..${shellQuote(salvageBranch)})`
    : null;
  const recoveryCommands = [
    ...(commitCommand ? [{ label: 'Restore displaced commits', command: commitCommand }] : []),
    ...(patchPath ? [{ label: 'Restore uncommitted work', command: `git apply --3way ${shellQuote(patchPath)}` }] : []),
  ];
  return {
    title: `RESTART MOVED YOUR WORK — ${count} unpushed ${plural}`,
    summary: `This restart moved ${count} unpushed ${plural} off ${localBranch}.`,
    salvageLabel: `Salvage ref: ${salvageBranch}`,
    patchLabel: patchPath
      ? `Uncommitted-work patch: ${patchPath}`
      : 'Uncommitted-work patch: none created',
    recoveryCommands,
  };
}

/** One-line human summary used for the log line and loud dashboard toast. */
export function describeSalvageNotice(notice = {}) {
  const operatorNotice = buildSalvageOperatorNotice(notice);
  return `${operatorNotice.summary} ${operatorNotice.salvageLabel}. ${operatorNotice.patchLabel}.`;
}
