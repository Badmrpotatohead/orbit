// #8622 — shared compute MCP tools. The tools submit, watch, fetch and cancel
// template jobs. None of them can approve a job: the owner's approval is a
// native dialog on the computer that runs it (src/compute/approval.js), which
// no MCP call can answer.
// #8623 — computers other accounts share with you appear in orbit_compute_nodes,
// and orbit_compute_grants manages sharing. Inviting someone, letting them do
// more and standing approval only create a pending action that the owner
// answers in the native Orbit dialog; no argument of this tool can confirm one.
import { getComputeGrantActions, getComputeRuntime } from '../compute/runtime.js';

export const COMPUTE_TOOL_NAMES = Object.freeze([
  'orbit_compute_nodes',
  'orbit_compute_submit',
  'orbit_compute_status',
  'orbit_compute_fetch',
  'orbit_compute_cancel',
  'orbit_compute_grants',
]);

export const COMPUTE_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'orbit_compute_nodes',
    description: 'List the computers that can run shared compute jobs (Blender renders, signed Node projects, and own-computer headless browser tests) for you: your own, plus computers other people shared with you (relation "granted"), with their templates, GPUs and whether they are busy. Read from the compute discovery list, which is separate from orbit_list_nodes: shared computers never join your account\'s computer list. Only computers whose isolated worker passed its test render (or whose own browser test worker is enabled) are listed.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'orbit_compute_submit',
    description: 'Run a template job on one of your computers or a computer shared with you. For unreal.render_frame@1 on your own Windows worker, pass project (absolute project folder, only Content assets transfer), params {map: "/Game/Maps/Example", sequence: "/Game/ExampleSequence", frame: 0, resolution: [1920,1080]}. Omit sequence for a frame-zero preview using the sole camera or default player view. Fetch render.png. For browser.test@1 (own computers only), pass node, template: "browser.test@1", params: { label?, baseUrl?, runs: [{ name, url?|path?, viewport?: {width, height, deviceScaleFactor?, isMobile?, hasTouch?}, waitUntil?: "load"|"domcontentloaded"|"networkidle", steps: [{action: "goto"|"wait"|"waitForSelector"|"click"|"type"|"keyDown"|"keyUp"|"keyPress"|"holdKeys"|"scroll"|"evaluate"|"screenshot"|"domAudit"|"networkSummary", ...}] }] }, and optional site_dir (absolute local build directory like dist/, auto-zipped and served on 127.0.0.1 inside the worker) or site_zip. Poll and fetch result.json + captures.zip. For node.project@1, pass project (absolute project directory with .orbit/jobs/project.json containing a name and .orbit/jobs/worker.mjs exporting default async function(input), or runtime "python" in the manifest with worker.py defining run(input) and pyodide@0.29.3 installed in the submitting project), params (JSON input), and node. Submit separate nonoverlapping ranges for independent runs. Poll and fetch result.json. Updates are signed per project. v1 Blender templates: blender.contact_sheet@1 {source: cameras|frames, cameras: [names] or frames: [integers], resolution: [tile width, tile height], samples, device?} returns sheet.png and manifest.json (1–16 tiles, up to 1024 pixels per side, 64 samples, 30 min max); blender.scene_check@1 {detail?: summary|full} inspects scene metadata and returns only report.json (5 min max); blender.render_animation@1 {frame_start, frame_end, frame_step: positive integers, resolution: [width, height], samples, device?, format: PNG} renders an inclusive Cycles range to frame_####.png files and manifest.json (120 frames, 512 MiB, 60 min max); blender.bake@1 {kind: cache, frame_start, frame_end} (up to 360 frames and 64 scene objects) → cache.zip and manifest.json, or {kind: texture, objects: [1–64 mesh names], bake_type?: NORMAL|AO|DIFFUSE|COMBINED|EMIT|SHADOW, resolution?: 1–4096, margin?: 0–64, selected_to_active?: boolean} → numbered PNGs in object order (last mesh is the target for selected-to-active). Diffuse includes color, direct and indirect light. Bake runtime limit is 60 minutes; blender.render_frame@1 {frame, engine: CYCLES|EEVEE, samples ≤ 4096, resolution: [width ≤ 7680, height ≤ 4320], format: PNG|EXR|JPEG, camera?, device?: CPU|CUDA|OPTIX|HIP|ONEAPI} → one image (30 min max); blender.export_model@1 {format: fbx|usd|obj, objects?: [names], apply_modifiers?: boolean, texture_max?: 16–4096} → model.fbx, model.usdz or model.obj (10 min max); blender.export_glb@1 {objects?: [names], apply_modifiers?: true, draco?: false, texture_max?: ≤ 4096} → model.glb (10 min max); blender.turntable@1 {object, frames ≤ 360, resolution: [≤ 1920, ≤ 1080], engine: CYCLES|EEVEE, samples ≤ 512, format: MP4|PNG_ZIP, device?} → turntable.mp4 or turntable.zip (60 min max). Inputs: scene (a local .blend path, sent as scene.blend) and optional textures [{path, name}] whose names are the relative paths the scene uses. The scene is not opened or run on this computer. Uploads the files and returns the jobId; own-computer Blender jobs start automatically. Shared jobs follow the owner approval settings. Use orbit_compute_status to follow it.',
    inputSchema: {
      type: 'object',
      properties: {
        node: { type: 'string', description: 'Node id or label from orbit_compute_nodes.' },
        template: { type: 'string', description: 'Template: unreal.render_frame@1, browser.test@1, node.project@1, blender.bake@1, blender.render_animation@1, blender.render_frame@1, blender.export_glb@1, blender.export_model@1, blender.contact_sheet@1, blender.scene_check@1 or blender.turntable@1.' },
        params: { type: 'object', description: 'Template params.' },
        expected_revision: { type: 'string', description: 'Optional SHA-512 of worker.mjs. Pin this across shards to reject edits during a batch.' },
        project: { type: 'string', description: 'Local project folder for node.project@1.' },
        site_dir: { type: 'string', description: 'Optional local static build folder (for example dist/) for browser.test@1; zipped and served locally on the worker.' },
        site_zip: { type: 'string', description: 'Optional pre-built site.zip archive for browser.test@1.' },
        scene: { type: 'string', description: 'Absolute path of the .blend file.' },
        textures: {
          type: 'array',
          description: 'Image textures (PNG, JPEG, EXR, TIFF, HDR) with the relative name the scene refers to them by.',
          items: { type: 'object', properties: { path: { type: 'string' }, name: { type: 'string' } }, required: ['path', 'name'] },
        },
        idempotency_key: { type: 'string', description: 'Optional. Re-sending the same key with the same job returns the original job.' },
      },
      required: ['node', 'template', 'params'],
    },
  },
  {
    name: 'orbit_compute_status',
    description: 'State of a shared compute job (submitted, uploading, awaiting_approval, queued, starting, running, packaging, completed, cancel_pending, cancelled, failed, denied, expired), upload progress, error, and the results once completed. Without job_id, lists your recent jobs.',
    inputSchema: { type: 'object', properties: { job_id: { type: 'string' } }, required: [] },
  },
  {
    name: 'orbit_compute_fetch',
    description: 'Download a completed job\'s results (for example render.png) to this computer and return their local paths. Each file is checked against the size and sha512 the computer recorded when it froze the result. Results are kept for 24 hours after the job finishes.',
    inputSchema: { type: 'object', properties: { job_id: { type: 'string' } }, required: ['job_id'] },
  },
  {
    name: 'orbit_compute_cancel',
    description: 'Cancel a shared compute job you submitted. A running render is stopped; its state is cancel_pending until the computer confirms the process is gone.',
    inputSchema: { type: 'object', properties: { job_id: { type: 'string' } }, required: ['job_id'] },
  },
  {
    name: 'orbit_compute_grants',
    description: 'Manage who can run Blender jobs on your computers, and computers shared with you. '
      + 'action "list": who you share with, pending invites, computers shared with you, and requests waiting for the owner. '
      + '"accept" {invite_code}: accept an invite someone sent to this account; their computer then appears in orbit_compute_nodes. '
      + '"decline" {invite_code}: decline an invite sent to you. "leave" {grant_id}: stop using a computer someone shared with you. '
      + '"revoke" {grant_id}: owner ends someone\'s access now (running jobs stop within one renewal period). '
      + '"change" {grant_id, terms}: owner change; fewer templates or lower limits apply now. '
      + '"invite" {email, terms?}: owner shares this computer. '
      + 'An invite, any change that lets someone do more, and approvalMode "standing" are NOT done by this tool: it returns a pending action, '
      + 'and the owner must answer the native Orbit dialog on this computer. No argument can confirm on the owner\'s behalf. '
      + 'terms: {templates: ["blender.bake@1", "blender.render_animation@1", "blender.render_frame@1", "blender.export_glb@1", "blender.export_model@1", "blender.contact_sheet@1", "blender.scene_check@1", "blender.turntable@1"], maxActiveJobs, gpuSecondsPerDay, maxInputBytes, maxRuntimeSec, allowedHours, expiresAt, approvalMode: per_job|standing}.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'accept', 'decline', 'leave', 'revoke', 'change', 'invite', 'pending'] },
        grant_id: { type: 'string' },
        invite_code: { type: 'string' },
        email: { type: 'string' },
        terms: { type: 'object' },
        pending_id: { type: 'string', description: 'For "pending": check one pending action.' },
      },
      required: ['action'],
    },
  },
]);

function result(payload, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], ...(isError ? { isError: true } : {}) };
}

function failure(error) {
  return result({ ok: false, code: error?.code || 'compute_error', error: String(error?.message || error), ...(error?.details?.length ? { details: error.details } : {}) }, true);
}

async function executeGrants(actions, args) {
  if (!actions) return result({ ok: false, code: 'compute_unavailable', error: 'Shared compute is not running in this Orbit.' }, true);
  const action = String(args.action || '');
  // Deliberately only these fields reach the actions: a confirmation token,
  // user_confirmed or any other flag in args is never read.
  const grantId = String(args.grant_id || '');
  switch (action) {
    case 'list': return result({ ok: true, ...(await actions.list()), pending: actions.listPending() });
    case 'pending': return result({ ok: true, pending: args.pending_id ? actions.getPending(args.pending_id) : actions.listPending() });
    // #8636 (owner request 2026-11-30): an agent given an invite code joins without the UI.
    // The owner already confirmed the share in their native dialog; the code proves it,
    // and sivants-api accepts it only for the account the invite was sent to.
    case 'accept': return result({ ok: true, ...(await actions.accept(String(args.invite_code || ''))) });
    case 'decline': return result({ ok: true, ...(await actions.decline(String(args.invite_code || ''))) });
    case 'leave': return result({ ok: true, ...(await actions.leave(grantId)) });
    case 'revoke': return result({ ok: true, ...(await actions.revoke(grantId)) });
    case 'change': {
      const changed = await actions.change(grantId, args.terms || {});
      return result({ ok: true, ...changed, ...(changed.applied ? {} : { next: 'Waiting for the owner to confirm in the Orbit dialog on this computer.' }) });
    }
    case 'invite': {
      const pending = actions.invite({ email: args.email, terms: args.terms || {} });
      return result({ ok: true, applied: false, pending, next: 'Waiting for the owner to confirm in the Orbit dialog on this computer. The invite code appears in the pending action once they confirm.' });
    }
    default:
      return result({ ok: false, code: 'invalid_action', error: 'action is list, accept, decline, leave, revoke, change, invite or pending.' }, true);
  }
}

export function createComputeToolCategory({ runtime = getComputeRuntime, grantActions = getComputeGrantActions } = {}) {
  return {
    category: 'compute',
    toolNames: COMPUTE_TOOL_NAMES,
    async execute(name, args = {}) {
      if (!COMPUTE_TOOL_NAMES.includes(name)) return undefined;
      if (name === 'orbit_compute_grants') {
        try { return await executeGrants(grantActions(), args || {}); } catch (error) { return failure(error); }
      }
      const compute = runtime();
      if (!compute) return result({ ok: false, code: 'compute_unavailable', error: 'Shared compute is not running in this Orbit.' }, true);
      try {
        if (name === 'orbit_compute_nodes') {
          const listed = compute.listNodes();
          return result({ ok: true, ...listed, ...(listed.nodes.length ? {} : { note: 'No computers can run compute jobs yet. Install the compute launcher on a GPU computer (node scripts/compute-launcher.mjs install) and let its test render pass, or ask someone to share a computer with you.' }) });
        }
        if (name === 'orbit_compute_submit') {
          const target = compute.resolveNode(args.node);
          if (!target) return result({ ok: false, code: 'unknown_node', error: `${args.node} is not a compute-capable computer you can use. Call orbit_compute_nodes.` }, true);
          if (String(args.template).split('@')[0] === 'node.project' && !target.templates?.includes('node.project@1')) {
            return result({ ok: false, code: 'worker_unavailable', error: 'Enable the Node worker in Settings on that computer.' }, true);
          }
          if (String(args.template).split('@')[0] === 'unreal.render_frame') {
            if (target.relation !== 'own' || !target.templates?.includes('unreal.render_frame@1')) {
              return result({ ok: false, code: 'worker_unavailable', error: 'Choose an owned Windows computer that passed the Unreal render probe.' }, true);
            }
          }
          if (String(args.template).split('@')[0] === 'browser.test') {
            if (target.relation === 'granted') {
              return result({ ok: false, code: 'private_template', error: 'Browser test jobs only run on your own computers.' }, true);
            }
            if (!target.templates?.includes('browser.test@1')) {
              return result({ ok: false, code: 'worker_unavailable', error: 'Enable the Browser test worker in Settings on that computer.' }, true);
            }
          }
          const submitted = await compute.requester.submit({
            node: target.nodeId, template: args.template, params: args.params, scene: args.scene, project: args.project,
            siteDir: args.site_dir, siteZip: args.site_zip,
            expectedRevision: args.expected_revision, shared: target.relation === 'granted',
            textures: Array.isArray(args.textures) ? args.textures : [], idempotencyKey: args.idempotency_key || null,
          });
          return result({ ok: true, ...submitted, ...(target.relation === 'granted' ? { sharedComputer: true } : {}),
            next: args.template?.startsWith('browser.test')
              ? 'Follow the job with orbit_compute_status, then fetch result.json and captures.zip.'
              : args.template?.startsWith('node.project')
                ? 'Follow the job with orbit_compute_status, then fetch result.json.'
                : 'The computer\'s owner must allow this render there (unless they allow your jobs without asking). Follow it with orbit_compute_status.' });
        }
        if (name === 'orbit_compute_status') {
          if (!args.job_id) return result({ ok: true, jobs: compute.requester.list() });
          const status = compute.status(String(args.job_id));
          return status ? result({ ok: true, ...status }) : result({ ok: false, code: 'unknown_job', error: 'No such job on this computer.' }, true);
        }
        if (name === 'orbit_compute_fetch') return result({ ok: true, ...(await compute.requester.fetch(String(args.job_id || ''))) });
        if (name === 'orbit_compute_cancel') return result({ ok: true, ...compute.requester.cancel(String(args.job_id || '')) });
      } catch (error) {
        return failure(error);
      }
      return undefined;
    },
  };
}
