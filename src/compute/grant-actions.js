/**
 * Shared-computer management on this Orbit (prompt #8623).
 *
 * Three actions need the owner's trusted confirmation (sivants-api #300):
 * inviting someone, letting someone do more (an expansion), and turning on
 * standing approval (an expansion too). From an MCP tool or the Settings page
 * each one only creates a pending action. The owner answers it in a native
 * Orbit dialog that Electron main registers here; only that "yes" mints the
 * single-use confirmation token (POST /compute/grants/confirmations with the
 * orbit-native-dialog surface) and spends it. Nothing a caller passes —
 * confirmationToken, user_confirmed, confirmed — is ever read, so a
 * model-supplied confirmation cannot create an invite, expand a share or turn
 * on standing approval.
 *
 * Narrowing, revoking, declining and leaving need no confirmation and run
 * directly.
 */
import { randomBytes } from 'node:crypto';
import { ComputeGrantsError, validGrantId } from './grants-client.js';
import { WORDING, expandSentence, inviteSentence, standingSentence } from './sharing-wording.js';

export const PENDING_TTL_MS = 10 * 60 * 1000;
const EMAIL_RX = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const BLENDER_TEMPLATES = Object.freeze(['blender.bake@1', 'blender.contact_sheet@1', 'blender.export_glb@1', 'blender.export_model@1', 'blender.render_animation@1', 'blender.render_frame@1', 'blender.scene_check@1', 'blender.turntable@1']);

const KNOWN_TEMPLATES = [...BLENDER_TEMPLATES, 'node.project@1'];

export const DEFAULT_TERMS = Object.freeze({
  templates: ['blender.render_frame@1'],
  maxActiveJobs: 3,
  maxRuntimeSec: null,
  gpuSecondsPerDay: 4 * 60 * 60,
  maxInputBytes: 2 * 1024 * 1024 * 1024,
  allowedHours: null,
  expiresAt: null,
  approvalMode: 'per_job',
});

/** Invite templates the Settings page offers. */
export const INVITE_TEMPLATES = Object.freeze({
  node: { label: 'Run signed Node projects', terms: { templates: ['node.project@1'] } },
  render: { label: 'Render images', terms: { templates: ['blender.render_frame@1'] } },
  render_and_export: { label: 'Render images and export 3D models', terms: { templates: ['blender.export_glb@1', 'blender.export_model@1', 'blender.render_frame@1'] } },
  everything: { label: 'Everything Blender can do here', terms: { templates: [...BLENDER_TEMPLATES] } },
});

let presenter = null;

/**
 * Electron main only. `fn(dialog) -> Promise<boolean>` shows a native message
 * box built from `dialog` ({kind, message, detail, buttons, defaultId,
 * cancelId}) and resolves true only when the owner pressed the confirming
 * button (index 1).
 */
export function registerOwnerConfirmationPresenter(fn) {
  presenter = typeof fn === 'function' ? fn : null;
}

export function hasOwnerConfirmationPresenter() {
  return presenter !== null;
}

/**
 * #8636: show the registered native confirmation for a request forwarded from
 * the server child (native-dialog-bridge.js). Resolves false when none is registered.
 */
export async function presentOwnerConfirmation(request) {
  if (!presenter) return false;
  try { return (await presenter(request)) === true; } catch { return false; }
}

function allowedHourSet(hours) {
  if (!hours) return new Set(Array.from({ length: 24 }, (_, h) => h));
  const set = new Set();
  for (let h = hours.start; h !== hours.end % 24 || set.size === 0; h = (h + 1) % 24) {
    set.add(h);
    if (set.size > 24) break;
  }
  return set;
}

/** The full terms after applying `patch` to `base` (same merge the server does). */
export function mergeTerms(base = DEFAULT_TERMS, patch = {}) {
  const merged = { ...DEFAULT_TERMS, ...base };
  for (const [key, value] of Object.entries(patch || {})) {
    if (value !== undefined && Object.hasOwn(DEFAULT_TERMS, key)) merged[key] = value;
  }
  merged.templates = [...new Set(Array.isArray(merged.templates) ? merged.templates : [])].sort();
  return merged;
}

/** Anything that lets the other person do more than before. Mirrors sivants-api expansionReasons. */
export function expansionReasons(before, after) {
  const reasons = [];
  if (after.templates.some(t => !before.templates.includes(t))) reasons.push('templates_added');
  if (after.maxActiveJobs > before.maxActiveJobs) reasons.push('max_active_jobs_raised');
  const runtimeCap = terms => (terms.maxRuntimeSec === null ? Infinity : terms.maxRuntimeSec);
  if (runtimeCap(after) > runtimeCap(before)) reasons.push('max_runtime_raised');
  if (after.gpuSecondsPerDay > before.gpuSecondsPerDay) reasons.push('gpu_seconds_raised');
  if (after.maxInputBytes > before.maxInputBytes) reasons.push('max_input_bytes_raised');
  const hoursWidened = () => {
    if (!after.allowedHours) return Boolean(before.allowedHours);
    if (!before.allowedHours) return false;
    if (after.allowedHours.timeZone !== before.allowedHours.timeZone) return true;
    const old = allowedHourSet(before.allowedHours);
    return [...allowedHourSet(after.allowedHours)].some(h => !old.has(h));
  };
  if (hoursWidened()) reasons.push('allowed_hours_widened');
  const expiry = terms => (terms.expiresAt === null ? Infinity : new Date(terms.expiresAt).getTime());
  if (expiry(after) > expiry(before)) reasons.push('expiry_extended');
  if (after.approvalMode === 'standing' && before.approvalMode !== 'standing') reasons.push('standing_enabled');
  return reasons;
}

/** Only the term fields a caller may set; everything else (tokens, flags) is dropped. */
export function pickTerms(input = {}) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const key of Object.keys(DEFAULT_TERMS)) if (input[key] !== undefined) out[key] = input[key];
  if (out.templates !== undefined) {
    if (!Array.isArray(out.templates) || out.templates.some(t => !KNOWN_TEMPLATES.includes(t))) {
      throw new ComputeGrantsError('invalid_terms', `Pick from: ${KNOWN_TEMPLATES.join(', ')}.`, 400);
    }
  }
  if (out.approvalMode !== undefined && !['per_job', 'standing'].includes(out.approvalMode)) {
    throw new ComputeGrantsError('invalid_terms', 'approvalMode is per_job or standing.', 400);
  }
  return out;
}

export function inviteDialog({ email, terms }) {
  const detail = [
    terms.approvalMode === 'standing'
      ? `${standingSentence(email)}.`
      : 'You approve each job before it runs.',
    'Their files run in a locked-down area and can\'t see your files.',
  ].join('\n');
  return { kind: 'invite', message: inviteSentence(email, terms), detail, buttons: [WORDING.cancelButton, WORDING.shareButton], defaultId: 0, cancelId: 0 };
}

/** Shown after an approved invite: the code to send. Button 1 copies it (main process). */
export function inviteCodeDialog({ email, inviteCode }) {
  return {
    kind: 'invite_code',
    message: `Send this invite code to ${email}`,
    detail: `${inviteCode}

It works once, for 7 days. It is also shown in Settings under Shared compute.`,
    buttons: ['Close', 'Copy code'],
    defaultId: 1,
    cancelId: 0,
    copyText: inviteCode,
  };
}

export function expandDialog({ name, after, reasons }) {
  if (reasons.length === 1 && reasons[0] === 'standing_enabled') {
    return {
      kind: 'standing',
      message: standingSentence(name),
      detail: 'Their jobs will start without asking you each time. You still get a notice, and you can stop sharing at any time.',
      buttons: [WORDING.keepAskingButton, WORDING.allowWithoutAskingButton],
      defaultId: 0,
      cancelId: 0,
    };
  }
  const detail = reasons.includes('standing_enabled')
    ? `${standingSentence(name)}.`
    : 'You still approve each job before it runs.';
  return { kind: 'expand', message: expandSentence(name, after), detail, buttons: [WORDING.cancelButton, WORDING.changeButton], defaultId: 0, cancelId: 0 };
}

export function shareOnDialog() {
  return {
    kind: 'share',
    message: WORDING.turnOnSharing,
    detail: 'You choose who can use it, and what they can do.',
    buttons: [WORDING.cancelButton, WORDING.turnOnSharingButton],
    defaultId: 0,
    cancelId: 0,
  };
}

export function stopSharingDialog() {
  return {
    kind: 'stop',
    message: WORDING.stopSharingTitle,
    detail: WORDING.stopSharingDetail,
    buttons: [WORDING.cancelButton, WORDING.stopSharingButton],
    defaultId: 0,
    cancelId: 0,
  };
}

/** Ask the owner through the native presenter. No presenter (headless) is "no". */
export async function askOwner(dialog, present = null) {
  const fn = present || presenter;
  if (!fn) return false;
  try {
    return (await fn(dialog)) === true;
  } catch {
    return false;
  }
}

/**
 * @param {object} options
 * @param {ReturnType<import('./grants-client.js').createComputeGrantsClient>} options.client
 * @param {(dialog: object) => Promise<boolean>} [options.present] test seam; defaults to the registered presenter
 * @param {() => string} [options.localNodeId]
 * @param {(change: object) => void} [options.onChange]
 */
export function createGrantActions({ client, present = null, localNodeId = () => '', now = () => Date.now(), onChange = () => {} } = {}) {
  const pending = new Map();
  const asking = new Set();

  function publicPending(entry) {
    return {
      id: entry.id,
      kind: entry.kind,
      status: entry.status,
      message: entry.dialog.message,
      createdAt: new Date(entry.createdAt).toISOString(),
      ...(entry.result ? { result: entry.result } : {}),
      ...(entry.error ? { error: entry.error } : {}),
    };
  }

  function sweep() {
    for (const entry of pending.values()) {
      if (entry.status === 'awaiting_owner' && now() - entry.createdAt > PENDING_TTL_MS) entry.status = 'expired';
    }
  }

  async function ask(entry) {
    if (asking.has(entry.id) || entry.status !== 'awaiting_owner') return publicPending(entry);
    asking.add(entry.id);
    try {
      const yes = await askOwner(entry.dialog, present);
      if (entry.status !== 'awaiting_owner') return publicPending(entry);
      if (!yes) {
        entry.status = presenter || present ? 'declined' : 'awaiting_owner';
        return publicPending(entry);
      }
      try {
        // Only here, after the native "yes": mint the trusted token and spend it.
        const minted = await client.mintConfirmation(entry.confirmationRequest);
        entry.result = await entry.perform(minted.confirmationToken);
        entry.status = 'done';
        onChange({ kind: entry.kind, result: entry.result });
        if (entry.kind === 'invite' && entry.result?.inviteCode) {
          void askOwner(inviteCodeDialog({ email: entry.result.email, inviteCode: entry.result.inviteCode }), present);
        }
      } catch (error) {
        entry.status = 'failed';
        entry.error = { code: error?.code || 'failed', message: String(error?.message || error) };
      }
      return publicPending(entry);
    } finally {
      asking.delete(entry.id);
    }
  }

  function addPending(kind, dialog, confirmationRequest, perform) {
    sweep();
    const entry = { id: `pa-${randomBytes(8).toString('hex')}`, kind, status: 'awaiting_owner', createdAt: now(), dialog,
      confirmationRequest, perform, result: null, error: null };
    pending.set(entry.id, entry);
    void ask(entry);
    return publicPending(entry);
  }

  async function ownerGrant(grantId) {
    if (!validGrantId(grantId)) throw new ComputeGrantsError('grant_not_found', 'No such shared computer.', 404);
    const { grants = [] } = await client.listGrants('owner');
    const grant = grants.find(row => row.grantId === grantId);
    if (!grant) throw new ComputeGrantsError('grant_not_found', 'No such shared computer.', 404);
    if (grant.status !== 'active') throw new ComputeGrantsError('grant_revoked', 'That person no longer has access.', 409);
    return grant;
  }

  return {
    /** Owner: invite an email. Always a pending action answered in the native dialog. */
    invite({ nodeId = null, email, terms = {} } = {}) {
      const address = String(email || '').trim().toLowerCase();
      if (!EMAIL_RX.test(address)) throw new ComputeGrantsError('invalid_email', 'A valid email is required.', 400);
      const target = String(nodeId || localNodeId() || '').trim();
      if (!target) throw new ComputeGrantsError('node_unknown', 'This computer has no Sivants identity yet.', 409);
      const full = mergeTerms(DEFAULT_TERMS, pickTerms(terms));
      const request = { action: 'invite', nodeId: target, email: address, terms: full };
      return addPending('invite', inviteDialog({ email: address, terms: full }), request,
        async (confirmationToken) => {
          const created = await client.createInvite({ nodeId: target, email: address, terms: full, confirmationToken });
          return { inviteId: created.invite?.inviteId || null, email: address, inviteCode: created.inviteToken || null };
        });
    },

    /**
     * Owner: change what someone may do. Narrowing applies now; anything that
     * lets them do more (including standing approval) becomes a pending action.
     */
    async change(grantId, termsPatch = {}) {
      const grant = await ownerGrant(grantId);
      const patch = pickTerms(termsPatch);
      const before = mergeTerms(DEFAULT_TERMS, grant.terms);
      const after = mergeTerms(before, patch);
      const reasons = expansionReasons(before, after);
      const name = grant.granteeEmail || 'this person';
      if (reasons.length === 0) {
        try {
          const updated = await client.patchGrant(grantId, patch);
          onChange({ kind: 'narrow', grantId });
          return { applied: true, grant: updated.grant || null };
        } catch (error) {
          if (error?.code !== 'confirmation_required') throw error;
        }
      }
      const pendingAction = addPending(reasons.length === 1 && reasons[0] === 'standing_enabled' ? 'standing' : 'expand',
        expandDialog({ name, after, reasons: reasons.length ? reasons : ['expand'] }),
        { action: 'expand', grantId, patch },
        async (confirmationToken) => {
          const updated = await client.patchGrant(grantId, patch, confirmationToken);
          return { grantId, applied: true, expanded: updated.expanded || reasons };
        });
      return { applied: false, pending: pendingAction };
    },

    /**
     * #8636: the owner pressed "Always allow <name>" in the native "Allow this
     * render?" dialog. That press is the owner's confirmation, so no second
     * dialog: mint the trusted token and switch this share to standing approval.
     * Callable only from the approval path (job-node), never from HTTP or MCP.
     * Turned off again in Settings → Shared compute.
     */
    async enableStandingFromApproval(grantId) {
      const grant = await ownerGrant(grantId);
      if (grant.terms?.approvalMode === 'standing') return { grantId, applied: true, already: true };
      const patch = { approvalMode: 'standing' };
      const minted = await client.mintConfirmation({ action: 'expand', grantId, patch });
      const updated = await client.patchGrant(grantId, patch, minted.confirmationToken);
      onChange({ kind: 'standing', grantId });
      return { grantId, applied: true, expanded: updated?.expanded || ['standing_enabled'] };
    },

    /** Owner or grantee: end access now. Running jobs stop within one renewal period. */
    async revoke(grantId) {
      if (!validGrantId(grantId)) throw new ComputeGrantsError('grant_not_found', 'No such shared computer.', 404);
      const result = await client.revokeGrant(grantId);
      onChange({ kind: 'revoke', grantId });
      return result;
    },
    /** Grantee: stop using a computer someone shared with you. */
    async leave(grantId) {
      if (!validGrantId(grantId)) throw new ComputeGrantsError('grant_not_found', 'No such shared computer.', 404);
      const { grants = [] } = await client.listGrants('grantee');
      if (!grants.some(row => row.grantId === grantId)) throw new ComputeGrantsError('grant_not_found', 'No such shared computer.', 404);
      const result = await client.revokeGrant(grantId);
      onChange({ kind: 'leave', grantId });
      return result;
    },
    async accept(inviteCode) {
      const result = await client.acceptInvite(String(inviteCode || '').trim());
      onChange({ kind: 'accept' });
      return result;
    },
    async decline(inviteCode) {
      return client.declineInvite(String(inviteCode || '').trim());
    },
    async list() {
      const [owner, grantee] = await Promise.all([client.listGrants('owner'), client.listGrants('grantee')]);
      return { owner: owner.grants || [], invites: owner.invites || [], grantee: grantee.grants || [] };
    },
    listPending() {
      sweep();
      return [...pending.values()].map(publicPending).reverse();
    },
    getPending(id) {
      const entry = pending.get(String(id || ''));
      return entry ? publicPending(entry) : null;
    },
    /** Show the native dialog again for an action still waiting on the owner. */
    review(id) {
      sweep();
      const entry = pending.get(String(id || ''));
      if (!entry) throw new ComputeGrantsError('pending_not_found', 'That request is gone.', 404);
      return ask(entry);
    },
  };
}
