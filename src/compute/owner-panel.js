/**
 * The owner's "Shared compute" panel data (prompt #8624, spec "Quotas,
 * queueing and audit").
 *
 * Usage against each person's limits comes only from sivants-api's record of
 * jobs (GET /compute/jobs: the compute_jobs rows and their reservations), never
 * from this computer's own guesses, so the panel and the server cannot
 * disagree. A job that has not finished counts its reservation (the
 * template's maximum runtime, taken at submit); a finished one counts the GPU
 * seconds it actually used (the true-up). When the server already reports a
 * share's usage, that figure is shown as is.
 *
 * Jobs running or waiting on this computer, and its storage, come from this
 * computer's own job store (they are this computer's records).
 */

const TERMINAL = new Set(['completed', 'cancelled', 'failed', 'denied', 'expired']);
/** maxActiveJobs counts jobs from submitted through running (spec). */
const COUNTS_AS_ACTIVE = new Set(['submitted', 'uploading', 'awaiting_approval', 'queued', 'starting', 'running', 'packaging', 'cancel_pending']);
export const TEMPLATE_MAX_RUNTIME_SEC = Object.freeze({
  'unreal.render_frame@1': 30 * 60,
  'blender.render_frame@1': 30 * 60,
  'blender.render_animation@1': 3600, 'blender.bake@1': 3600,
  'blender.contact_sheet@1': 1800,
  'blender.scene_check@1': 300,
  'blender.export_model@1': 10 * 60,
  'blender.export_glb@1': 10 * 60,
  'blender.turntable@1': 60 * 60,
});

const pick = (row, ...keys) => {
  for (const key of keys) if (row && row[key] !== undefined && row[key] !== null) return row[key];
  return null;
};
const num = value => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));
const time = (value) => {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(n) ? n : null;
};

/**
 * One compute_jobs row from GET /compute/jobs, in camelCase or snake_case
 * ([UNVERIFIED] against the deployed sivants-api: both spellings are read).
 */
export function normalizeServerJob(row = {}) {
  const template = pick(row, 'template', 'templateKey', 'template_key')
    || (pick(row, 'templateId', 'template_id') ? `${pick(row, 'templateId', 'template_id')}@${pick(row, 'templateVersion', 'template_version') ?? 1}` : null);
  const status = String(pick(row, 'status', 'state') || '');
  const reservation = pick(row, 'reservation') || {};
  return {
    jobId: String(pick(row, 'jobId', 'job_id') || ''),
    grantId: pick(row, 'grantId', 'grant_id'),
    grantRevision: num(pick(row, 'grantRevision', 'grant_revision')),
    requester: pick(row, 'requesterEmail', 'requester_email', 'requesterLabel', 'requester_label') || null,
    requesterNodeId: pick(row, 'requesterNodeId', 'requester_node_id'),
    targetNodeId: pick(row, 'targetNodeId', 'target_node_id'),
    template: template ? String(template) : null,
    definitionDigest: pick(row, 'definitionDigest', 'definition_digest'),
    status,
    errorCode: pick(row, 'errorCode', 'error_code'),
    submittedAt: time(pick(row, 'submittedAt', 'submitted_at', 'createdAt', 'created_at')),
    startedAt: time(pick(row, 'startedAt', 'started_at')),
    finishedAt: time(pick(row, 'finishedAt', 'finished_at', 'completedAt', 'completed_at')),
    gpuSeconds: num(pick(row, 'gpuSeconds', 'gpu_seconds')),
    reservedGpuSeconds: num(pick(row, 'reservedGpuSeconds', 'reserved_gpu_seconds') ?? pick(reservation, 'gpuSeconds', 'gpu_seconds')),
    reservationStatus: pick(row, 'reservationStatus', 'reservation_status') ?? pick(reservation, 'status'),
    inputBytes: num(pick(row, 'inputBytes', 'input_bytes', 'bytesIn', 'bytes_in')),
    outputBytes: num(pick(row, 'outputBytes', 'output_bytes', 'bytesOut', 'bytes_out')),
  };
}

/** Start of the owner's local day. */
export function dayStart(now) {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/**
 * GPU seconds one job counts today: its held reservation while it has not
 * finished, its actual GPU seconds once it has (consumed or released).
 */
export function countedGpuSeconds(job, { maxRuntimeSec = null } = {}) {
  const finished = TERMINAL.has(job.status) || job.reservationStatus === 'consumed' || job.reservationStatus === 'released';
  if (finished) return Math.max(0, job.gpuSeconds || 0);
  if (job.reservedGpuSeconds !== null && job.reservedGpuSeconds !== undefined) return Math.max(0, job.reservedGpuSeconds);
  const templateMax = TEMPLATE_MAX_RUNTIME_SEC[job.template] ?? 0;
  return maxRuntimeSec ? Math.min(templateMax, maxRuntimeSec) : templateMax;
}

/** One share's usage against its limits, from the server's job records. */
export function shareUsage(share, jobs, { now = Date.now() } = {}) {
  const terms = share?.terms || {};
  const reported = share?.usage && typeof share.usage === 'object' ? share.usage : null;
  const mine = jobs.filter(job => job.grantId === share.grantId);
  const since = dayStart(now);
  const computed = {
    activeJobs: mine.filter(job => COUNTS_AS_ACTIVE.has(job.status)).length,
    gpuSecondsToday: Math.round(mine.filter(job => (job.submittedAt ?? job.finishedAt ?? 0) >= since || !TERMINAL.has(job.status))
      .reduce((sum, job) => sum + countedGpuSeconds(job, { maxRuntimeSec: terms.maxRuntimeSec }), 0)),
    jobsToday: mine.filter(job => (job.submittedAt ?? 0) >= since).length,
  };
  const activeJobs = num(reported?.activeJobs ?? reported?.active_jobs) ?? computed.activeJobs;
  const gpuSecondsToday = num(reported?.gpuSecondsToday ?? reported?.gpu_seconds_today ?? reported?.gpuSecondsUsed) ?? computed.gpuSecondsToday;
  return {
    grantId: share.grantId,
    name: share.granteeEmail || 'Someone you share with',
    templates: Array.isArray(terms.templates) ? terms.templates : [],
    activeJobs,
    maxActiveJobs: num(terms.maxActiveJobs) ?? 3,
    gpuSecondsToday,
    gpuSecondsPerDay: num(terms.gpuSecondsPerDay) ?? 14400,
    jobsToday: computed.jobsToday,
    source: reported ? 'server_usage' : 'server_jobs',
  };
}

export function historyEntries(jobs, { limit = 30 } = {}) {
  return [...jobs]
    .sort((a, b) => (b.submittedAt ?? 0) - (a.submittedAt ?? 0))
    .slice(0, limit)
    .map(job => ({
      jobId: job.jobId, requester: job.requester, template: job.template, state: job.status, errorCode: job.errorCode,
      submittedAt: job.submittedAt, finishedAt: job.finishedAt, gpuSeconds: job.gpuSeconds, inputBytes: job.inputBytes,
      shared: Boolean(job.grantId),
    }));
}

