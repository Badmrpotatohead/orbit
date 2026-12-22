/**
 * Owner approval for one compute job (prompt #8622).
 *
 * The question is asked only through a native dialog that Electron main
 * registers here (electron/main.js). No HTTP route, IPC channel or MCP tool
 * can answer it, so an agent cannot approve a render on the owner's behalf.
 *
 * The answer is bound to the definition digest the dialog was built from: the
 * caller stores `approvedDigest` and the node starts a job only when that
 * digest equals the stored definition digest and the digest in the start
 * grant.
 */

let presenter = null;

/** Electron main only. `fn(options) -> Promise<boolean>` shows the native dialog. */
export function registerComputeApprovalPresenter(fn) {
  presenter = typeof fn === 'function' ? fn : null;
}

export function hasComputeApprovalPresenter() {
  return presenter !== null;
}

/**
 * #8636: show the registered native dialog for a request forwarded from the
 * server child (native-dialog-bridge.js). Resolves false when none is registered.
 */
export async function presentComputeApprovalDialog(options) {
  if (!presenter) return false;
  try { return normalizeResponse(await presenter(options)); } catch { return false; }
}

/**
 * The presenter answers with the index of the pressed button (electron/main.js),
 * or true/false (tests, older wiring). 0 = Don't allow, 1 = allow (once),
 * 2 = always allow this share. Anything else is "Don't allow".
 */
export function normalizeResponse(value) {
  if (value === true) return 1;
  return value === 1 || value === 2 ? value : 0;
}

const plain = value => String(value ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f‪-‮⁦-⁩]/g, '');

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} bytes`;
  const units = ['KB', 'MB', 'GB'];
  let value = n / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s} seconds`;
  const minutes = Math.round(s / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

/** What the dialog shows, derived only from the stored definition. */
export function computeApprovalSummary({ job, template, requesterLabel }) {
  const definition = job.definition;
  const params = definition.params || {};
  const uploadBytes = (definition.inputs || []).reduce((sum, input) => sum + (Number(input.bytes) || 0), 0);
  return {
    jobId: job.job_id,
    definitionDigest: job.definition_digest,
    requester: requesterLabel || job.requester_node_id,
    template: `${definition.template}@${definition.templateVersion}`,
    resolution: Array.isArray(params.resolution) ? `${params.resolution[0]}×${params.resolution[1]}` : 'default',
    samples: params.samples,
    uploadBytes,
    maxRuntimeSec: template?.maxRuntimeSec ?? null,
    // #8636: someone else's job (through a share) can be allowed always.
    grantId: job.grant_id || null,
    // #8624: a template without a resolution (export_glb) says what it does instead.
    ...((!Array.isArray(params.resolution) || definition.template === 'blender.render_animation') && typeof template?.describeForApproval === 'function'
      ? { what: template.describeForApproval(params).what } : {}),
  };
}

/**
 * Electron dialog options. Button 1 allows this job; for someone else's job
 * button 2 allows it and every later job from that share (standing approval,
 * revocable in Settings → Shared compute). Escape and Enter mean "Don't allow".
 */
export function computeApprovalDialogOptions(summary) {
  return {
    type: 'question',
    title: 'Orbit',
    message: summary.template === 'node.project@1'
      ? 'Allow this Node project to run here?'
      : summary.template === 'browser.test@1'
        ? 'Allow this browser test to run here?'
        : summary.template === 'blender.bake@1' ? 'Allow this bake?' : 'Allow this render?',
    detail: [
      `${plain(summary.requester)} · ${summary.what ? plain(summary.what) : `${plain(summary.resolution)}, ${plain(summary.samples)} samples`}`
        + ` · upload ${formatBytes(summary.uploadBytes)} · runs at most ${formatDuration(summary.maxRuntimeSec)}`,
      summary.template === 'browser.test@1'
        ? 'It runs in a fresh headless browser profile on this computer and closes when finished.'
        : 'It runs in a locked-down area on this computer and can\'t see your files.',
      `Job ${plain(summary.jobId)} · ${plain(String(summary.definitionDigest).slice(0, 12))}`,
    ].join('\n'),
    buttons: summary.template === 'node.project@1'
      ? ["Don't allow", 'Allow once', summary.grantId ? 'Allow this revision' : 'Trust this project and its updates']
      : summary.template === 'browser.test@1'
        ? ["Don't allow", 'Allow this browser test']
        : summary.grantId
          ? ['Don\'t allow', 'Allow once', `Always allow ${plain(summary.requester)}`]
          : ['Don\'t allow', 'Allow this render'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

/**
 * Ask the owner. Resolves {allowed, approvedDigest}; approvedDigest is the
 * digest the dialog showed, never one supplied afterwards. With no native
 * presenter (headless Orbit) the answer is "Don't allow".
 */
export async function requestComputeApproval(summary) {
  const digest = summary.definitionDigest;
  if (!presenter) return { allowed: false, approvedDigest: null, reason: 'approval_unavailable' };
  let response = 0;
  try {
    response = normalizeResponse(await presenter(computeApprovalDialogOptions(summary), summary));
  } catch {
    response = 0;
  }
  const allowed = response === 1 || response === 2;
  // "Always" exists only for a share; a 2 for anything else is just "allow".
  if (summary.template === 'node.project@1') return { allowed, approvedDigest: allowed ? digest : null, rememberProject: response === 2 };
  const always = response === 2 && Boolean(summary.grantId);
  return { allowed, approvedDigest: allowed ? digest : null, reason: allowed ? null : 'not_allowed', ...(always ? { always: true } : {}) };
}

// #8623 — a standing share skips the dialog but still tells the owner. Electron
// main registers a native notification here; headless Orbit only logs.
let noticePresenter = null;

export function registerComputeNoticePresenter(fn) {
  noticePresenter = typeof fn === 'function' ? fn : null;
}

/** #8636: show a notice forwarded from the server child, when main registered one. */
export function presentComputeNotice(notice) {
  if (noticePresenter && notice) noticePresenter(notice);
}

/** Notice for a job that started under standing permission (never asks, never blocks). */
export function notifyStandingJob(summary, { log = () => {} } = {}) {
  const name = plain(summary?.requester || 'Someone you share with');
  const notice = {
    title: 'Shared computer',
    body: `${name} started a Blender job on this computer (${summary?.what ? plain(summary.what) : `${plain(summary?.resolution)}, ${plain(summary?.samples)} samples`}). It runs in a locked-down area and can't see your files.`,
  };
  try {
    if (noticePresenter) noticePresenter(notice);
    else log(`[compute] ${notice.body}`);
  } catch { /* a notice never blocks the job */ }
  return notice;
}
