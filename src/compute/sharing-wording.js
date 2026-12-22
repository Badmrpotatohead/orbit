/**
 * Every sentence a person sees about shared computers (prompt #8623), from the
 * spec's "UI wording" table. Each permission and each stop states its
 * consequence in plain words, and no sentence uses the words "grant", "node"
 * or "lease" (tests/shared-compute-two-account-8623.test.mjs checks every
 * export, and the Settings page copy in src/modules/shared-compute-settings.js
 * against these).
 */

export const WORDING = Object.freeze({
  turnOnSharing: 'Let other people run the jobs you share on this computer. Their files run in a locked-down area and can\'t see your files.',
  approveOneJob: 'Allow this render?',
  approveButton: 'Allow this render',
  denyButton: 'Don\'t allow',
  waitingForApproval: 'Waiting for the computer\'s owner to approve this render.',
  revokedWhileOffline: 'Access removed. Waiting for the computer to confirm the current job has stopped.',
  noSharedComputers: 'No shared computers yet. Ask someone to share a computer with you.',
  stopSharing: 'Stop sharing this computer. Jobs other people are running here will stop now. Your own jobs keep running.',
  stopSharingTitle: 'Stop sharing this computer.',
  stopSharingDetail: 'Jobs other people are running here will stop now. Your own jobs keep running.',
  turnOnSharingButton: 'Turn on sharing',
  stopSharingButton: 'Stop sharing',
  cancelButton: 'Cancel',
  shareButton: 'Share',
  keepAskingButton: 'Keep asking',
  allowWithoutAskingButton: 'Allow without asking',
  changeButton: 'Change',
  // #8624 — the owner's Shared compute panel and the in-app requester.
  pauseWhileUsing: "Pause while I'm using this PC",
  pauseOnDetail: 'Paused. No new job starts on this computer until you turn this off. Jobs already running finish.',
  pauseOffDetail: 'Off. Jobs start here as soon as it is their turn.',
  sendJobButton: 'Send job',
  downloadButton: 'Download results',
});

/** #8624 — what each template does, in plain words, for job lists and the send form. */
export const TEMPLATE_LABELS = Object.freeze({
  'blender.render_frame@1': 'Render an image',
  'blender.render_animation@1': 'Render animations',
  'blender.bake@1': 'Bake simulations and textures',
  'blender.export_glb@1': 'Export a 3D model',
  'blender.contact_sheet@1': 'Render a contact sheet',
  'blender.scene_check@1': 'Inspect a scene and return a report',
  'blender.export_model@1': 'Export a model as FBX, USD or OBJ',
  'node.project@1': 'Run a Node project',
  'browser.test@1': 'Run a browser test',
  'blender.turntable@1': 'Render a turntable',
});

/** #8624 — plain names for the scene features shared computers refuse. */
const SCENE_FEATURES = Object.freeze([
  [/freestyle/i, 'Freestyle'],
  [/scripted driver/i, 'Python drivers'],
  [/osl script node/i, 'OSL script nodes'],
  [/registered text block/i, 'text blocks that run on load'],
  [/linked librar/i, 'linked libraries'],
]);

export function sceneFeaturesFrom(text) {
  const found = SCENE_FEATURES.filter(([rx]) => rx.test(String(text || ''))).map(([, name]) => name);
  return [...new Set(found)];
}

/** Plain words for each template, in the order the invite sentence lists them. */
export const TEMPLATE_ABILITIES = Object.freeze({
  'blender.render_frame@1': 'render images',
  'blender.render_animation@1': 'render animations',
  'blender.bake@1': 'bake simulations and textures',
  'blender.export_glb@1': 'export 3D models',
  'blender.contact_sheet@1': 'render contact sheets',
  'blender.scene_check@1': 'inspect scenes and return reports',
  'blender.export_model@1': 'export FBX, USD or OBJ models',
  'node.project@1': 'run approved project jobs',
  'blender.turntable@1': 'render turntable videos',
});

export function abilitiesOf(templates = []) {
  const list = Object.keys(TEMPLATE_ABILITIES).filter(key => templates.includes(key)).map(key => TEMPLATE_ABILITIES[key]);
  return list.length ? list.join(', ') : 'nothing yet';
}

export function hoursOf(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s % 3600 === 0) return `${s / 3600} ${s === 3600 ? 'hour' : 'hours'}`;
  if (s < 3600) return `${Math.round(s / 60)} minutes`;
  return `${(s / 3600).toFixed(1)} hours`;
}

/** "Share this computer with [email]. They can: render images, export 3D models. Up to [4 hours] a day." */
export function inviteSentence(email, terms = {}) {
  return `Share this computer with ${email}. They can: ${abilitiesOf(terms.templates || [])}. Up to ${hoursOf(terms.gpuSecondsPerDay ?? 14400)} a day.`;
}

/** "Allow future Blender jobs from [name] without asking each time" */
export function standingSentence(name) {
  return `Allow future Blender jobs from ${name} without asking each time`;
}

/** "In line. [n] jobs ahead of yours." */
export function queuedSentence(ahead) {
  const n = Number.isInteger(ahead) && ahead >= 0 ? ahead : 0;
  return `In line. ${n} jobs ahead of yours.`;
}

/** "This scene uses [Freestyle] which shared computers can't run. Turn it off and try again." */
export function unsupportedSceneSentence(features = []) {
  const list = (Array.isArray(features) ? features : []).filter(Boolean).slice(0, 6).join(', ') || 'a feature';
  return `This scene uses ${list} which shared computers can't run. Turn it off and try again.`;
}

/** Sentences for a change that lets someone do more (shown in the native dialog). */
export function expandSentence(name, terms = {}) {
  return `Let ${name} do more on this computer? They can: ${abilitiesOf(terms.templates || [])}. Up to ${hoursOf(terms.gpuSecondsPerDay ?? 14400)} a day.`;
}

/**
 * The requester-side sentence for a job's state on a shared computer, or null
 * when the state needs no explanation.
 */
export function requesterStateSentence(job) {
  if (!job) return null;
  const code = String(job.error_code || '');
  if (job.status === 'awaiting_approval') {
    if (job.definition?.template === 'node.project') return "Waiting for the computer's owner to approve this project.";
    if (job.definition?.template === 'browser.test') return "Waiting for the computer's owner to approve this browser test.";
    return WORDING.waitingForApproval;
  }
  if (job.status === 'queued') return queuedSentence(job.progress?.ahead);
  if (job.status === 'cancel_pending' && (code === 'grant_revoked' || code === 'lease_refused' || code === 'sharing_stopped')) {
    return WORDING.revokedWhileOffline;
  }
  if (code === 'unsupported_scene_feature') {
    const named = sceneFeaturesFrom(job.error_message);
    const features = named.length ? named : (String(job.error_message || '').match(/:\s*(.+?)\)?$/)?.[1]?.split(/;\s*|,\s*/) || []);
    return unsupportedSceneSentence(features);
  }
  return null;
}
