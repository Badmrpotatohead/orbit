// Brainstorm commit (#8483, spec context/specs/spec-brainstorm-mode.md §5, phase B2).
//
// orbit_brainstorm_commit(draftId) turns a saved draft into a project, behind one
// human approval card:
//   1. project   — create and register it through the one shared creation path
//                  (src/project-create.js, the code orbit_create_project runs);
//   2. brief     — write context/brief.md through the one shared context write
//                  (src/project-context-write.js, the orbit_write_context path),
//                  done only when it is committed in the project's repository;
//   3. cards-N   — add the starter cards to the Work board Backlog in batches of
//                  up to five, each batch in one transaction with its step record.
//
// The card is built from the saved draft and lists exactly what will run. From
// the moment it is raised the draft is awaiting_approval with the hash of its
// contents recorded; save, resume and discard are refused until it is answered.
// On approval the hash is re-checked before anything runs. Each step is recorded
// on steps_json as it finishes, so a retry after a crash or restart continues
// from the first step not done, behind a Finish card that lists only those steps.
//
// Every effect is injected: src/routes/brainstorms.js wires the real ones, tests
// and the end-to-end check pass their own.
import { existsSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { brainstormCommitState, brainstormDraftContents, brainstormDraftHash } from './brainstorm-store.js';
import { WorkBoardStore } from './work-board.js';

export const BRAINSTORM_COMMIT_OPERATION = 'brainstorm_commit';
export const BRAINSTORM_BRIEF_NAME = 'brief';
export const BRAINSTORM_BRIEF_PATH = 'context/brief.md';
export const BRAINSTORM_CARD_BATCH = 5;

const KIND_LABELS = Object.freeze({ issue: 'issue', tech_debt: 'tech debt', deferred: 'deferred', idea: 'idea' });
const kindLabel = kind => KIND_LABELS[kind] || String(kind || '');

/** What a draft still needs before it can be committed, in plain words. */
export function missingForCommit(draftJson) {
  const { brief, cards, project } = brainstormDraftContents(draftJson);
  const missing = [];
  if (!project?.name || !project?.slug) missing.push('a project name and ID (save them with project: { name, slug })');
  if (!brief.trim()) missing.push('a brief');
  if (!cards.length) missing.push('at least one card');
  return missing;
}

/** Is a folder missing, empty, or holding something? */
export function folderState(path, { exists = existsSync, list = readdirSync } = {}) {
  if (!exists(path)) return 'missing';
  try { return list(path).length ? 'non-empty' : 'empty'; } catch { return 'non-empty'; }
}

/**
 * The plan the card shows and the run follows: the project, the context file,
 * and the steps with every card in its batch. Built once when the card is raised
 * and stored with the approval, so the run uses exactly what was shown.
 */
export function brainstormCommitPlan(draftJson, { projectsRoot }) {
  const { cards, project } = brainstormDraftContents(draftJson);
  const folder = join(projectsRoot, project.slug);
  const steps = [
    { key: 'project', label: `Create the project "${project.name}" (ID ${project.slug}) in ${folder}` },
    { key: 'brief', label: `Write the brief to ${BRAINSTORM_BRIEF_PATH} and commit it in the project` },
  ];
  for (let start = 0, batch = 1; start < cards.length; start += BRAINSTORM_CARD_BATCH, batch += 1) {
    const end = Math.min(cards.length, start + BRAINSTORM_CARD_BATCH);
    steps.push({ key: `cards-${batch}`, from: start, to: end,
      label: end - start === 1 ? `Add card ${start + 1} to the Work board Backlog` : `Add cards ${start + 1}–${end} to the Work board Backlog` });
  }
  return {
    name: project.name,
    slug: project.slug,
    folder,
    contextFile: BRAINSTORM_BRIEF_PATH,
    cards: cards.map(card => ({ title: card.title, kind: card.kind })),
    steps,
  };
}

/** The approval card: a plain-words summary plus every card, built from the plan. */
export function brainstormApprovalCard({ draftId, attempt, hash, kind, plan, stepKeys, done = {} }) {
  const remaining = plan.steps.filter(step => stepKeys.includes(step.key));
  const cardItems = remaining.filter(step => step.key.startsWith('cards-'))
    .flatMap(step => plan.cards.slice(step.from, step.to).map((card, index) => ({ n: step.from + index + 1, ...card })));
  const listItems = cardItems.map(card => `${card.title} · ${kindLabel(card.kind)}`);
  const finishing = kind === 'finish';
  const summaryLines = finishing
    ? [
      ['Project', `${plan.name} (ID ${plan.slug})`],
      ['Folder', plan.folder],
      ['Already done', plan.steps.filter(step => done[step.key]?.status === 'done').map(step => step.label).join('; ') || 'Nothing yet'],
      ['Will run', remaining.map(step => step.label).join('; ')],
    ]
    : [
      ['Project', plan.name],
      ['Project ID', plan.slug],
      ['Folder', plan.folder],
      ['Context file', `${plan.contextFile}: the brief, committed in the project`],
      ['Work board', `${plan.cards.length} ${plan.cards.length === 1 ? 'card' : 'cards'} added to Backlog in this order. No prompt is queued.`],
    ];
  const details = {
    draftId,
    attempt,
    draft_hash: hash,
    kind,
    project: plan.name,
    project_ID: plan.slug,
    folder: plan.folder,
    context_file: plan.contextFile,
    steps: remaining.map(step => step.label).join('; '),
  };
  for (const card of cardItems) details[`card_${card.n}`] = `${card.title} · ${kindLabel(card.kind)}`;
  details.presentation = {
    title: finishing ? `Finish creating "${plan.name}" from your brainstorm` : `Create "${plan.name}" from your brainstorm`,
    summaryLines,
    ...(listItems.length ? { listLabel: finishing ? 'Cards still to add to the Backlog' : 'Cards for the Backlog', listItems } : {}),
    approveLabel: finishing ? 'Finish' : 'Create project',
    requestedBy: 'your brainstorm session',
    sourceLabel: 'Brainstorm',
  };
  const description = finishing
    ? `Finish creating ${plan.name}: ${remaining.map(step => step.label).join('; ')}.`
    : `Create ${plan.name} (ID ${plan.slug}) in ${plan.folder}, write ${plan.contextFile} and add ${plan.cards.length} cards to its Work board Backlog.`;
  return { description, details };
}

function stepsLeft(plan, steps) {
  return plan.steps.filter(step => steps[step.key]?.status !== 'done').map(step => step.key);
}

function outcome(kind, message, extra = {}) {
  return { kind, message, at: new Date().toISOString(), reported: false, ...extra };
}

const MESSAGES = Object.freeze({
  denied: 'The card was denied. Nothing was created, and the draft is open again, so you can keep going with the user.',
  closed: 'The approval card was closed before anyone answered it (Orbit restarted). Nothing was created, and the draft is open again. Call orbit_brainstorm_commit again to raise a new card.',
  changed: 'The draft changed after the card was shown, so nothing ran. The draft is open again; check it with the user and commit again.',
  finishDenied: 'The Finish card was denied, so the remaining steps did not run. Call orbit_brainstorm_commit again when the user wants to finish.',
});

export function createBrainstormCommitter({
  store,
  getConfig,
  projectsRoot,
  projectRegistered,
  projectFor,
  createProject,
  writeBrief,
  approvals,
  inspectFolder = folderState,
  afterStep = () => {},
  log = () => {},
}) {
  const running = new Set();   // drafts whose approved steps are running now
  const raising = new Set();   // drafts whose card is being raised now

  function refusalFor(plan) {
    if (projectRegistered(plan.slug)) {
      return `The project ID "${plan.slug}" is already taken by another Orbit project. Nothing was created. Ask the user for a different name and ID, save them with project, then call orbit_brainstorm_commit again.`;
    }
    if (inspectFolder(plan.folder) === 'non-empty') {
      return `The folder ${plan.folder} already exists and is not empty. Nothing was created. Ask the user for a different project ID (the folder is named after it), save it with project, then call orbit_brainstorm_commit again.`;
    }
    return null;
  }

  function resultFor(row) {
    const state = brainstormCommitState(row.steps_json);
    const plan = state.approval?.plan || null;
    const cardIds = Object.keys(state.steps).filter(key => key.startsWith('cards-')).sort()
      .flatMap(key => state.steps[key].cardIds || []);
    return {
      draftId: row.id,
      project: plan ? { name: plan.name, slug: plan.slug, path: state.steps.project?.path || plan.folder } : null,
      steps: state.steps,
      cardIds,
    };
  }

  /** Hand an unreported outcome back once; the next call starts fresh. */
  function takeOutcome(id) {
    let taken = null;
    store.transition(id, (row, state) => {
      if (!state.outcome || state.outcome.reported) return null;
      taken = state.outcome;
      return { state: { ...state, outcome: { ...state.outcome, reported: true } } };
    });
    return taken;
  }

  async function raise(id, kind, { source = null } = {}) {
    const attempt = randomUUID();
    let card = null;
    let keys = null;
    const locked = store.transition(id, (row, state) => {
      const hash = brainstormDraftHash(row.draft_json);
      if (kind === 'commit') {
        if (row.status !== 'active') return null;
        const plan = brainstormCommitPlan(row.draft_json, { projectsRoot: projectsRoot() });
        const stepKeys = plan.steps.map(step => step.key);
        keys = stepKeys;
        card = brainstormApprovalCard({ draftId: row.id, attempt, hash, kind, plan, stepKeys });
        return { status: 'awaiting_approval', state: { approval: { attempt, hash, kind, plan, steps: stepKeys, raisedAt: new Date().toISOString(), requestId: null, approvedAt: null }, steps: {}, failure: null, outcome: null } };
      }
      // finish: the same plan and hash the first card was approved for.
      if (row.status !== 'awaiting_approval' || !state.approval?.plan) return null;
      if (hash !== state.approval.hash) return null;
      const plan = state.approval.plan;
      const stepKeys = stepsLeft(plan, state.steps);
      keys = stepKeys;
      card = brainstormApprovalCard({ draftId: row.id, attempt, hash, kind, plan, stepKeys, done: state.steps });
      return { state: { ...state, approval: { attempt, hash, kind, plan, steps: stepKeys, raisedAt: new Date().toISOString(), requestId: null, approvedAt: null } } };
    });
    if (!locked) return null;
    const queued = await approvals.queue({
      operation: BRAINSTORM_COMMIT_OPERATION,
      description: card.description,
      details: card.details,
      // The gate's audit log reads source.origin; a caller that names none is local.
      source: source || { origin: 'local', clientName: 'brainstorm commit' },
      onApproved: () => run(id, attempt),
      onDenied: reason => denied(id, attempt, reason),
    });
    if (queued?.pending && queued.requestId) {
      store.transition(id, (row, state) => (state.approval?.attempt === attempt
        ? { state: { ...state, approval: { ...state.approval, requestId: queued.requestId } } } : null));
      return { requestId: queued.requestId, card, stepKeys: keys };
    }
    // The card could not be raised: undo the lock exactly as a denial would.
    denied(id, attempt, queued?.reason || 'not_raised');
    throw new Error(`Orbit could not show the approval card (${queued?.reason || 'unknown reason'}). Nothing was created.`);
  }

  function denied(id, attempt, reason) {
    store.transition(id, (row, state) => {
      if (row.status !== 'awaiting_approval' || state.approval?.attempt !== attempt || state.approval.approvedAt) return null;
      const anyDone = Object.values(state.steps).some(step => step?.status === 'done' || step?.status === 'started');
      if (!anyDone) {
        const kind = reason === 'rejected' ? 'denied' : 'closed';
        return { status: 'active', state: { approval: null, steps: {}, failure: null, outcome: outcome(kind, MESSAGES[kind]) } };
      }
      return { state: { ...state, approval: { ...state.approval, requestId: null, closed: reason }, outcome: outcome('finish_denied', MESSAGES.finishDenied) } };
    });
    log(`[brainstorm-commit] ${id} card ${attempt} not approved: ${reason}`);
  }

  async function runStep(id, key, plan, row, state) {
    if (key === 'project') {
      const started = state.steps.project?.status === 'started';
      const config = getConfig();
      const existing = config.projects?.[plan.slug] || projectFor(plan.slug);
      if (started && existing?.path) {
        // A crash after registration and before the record: adopt our own project.
        return { status: 'done', slug: plan.slug, path: existing.path, at: new Date().toISOString(), recovered: true };
      }
      if (!started) {
        const refusal = refusalFor(plan);
        if (refusal) return { refused: refusal };
        store.transition(id, (current, now) => ({ state: { ...now, steps: { ...now.steps, project: { status: 'started', slug: plan.slug, path: plan.folder, at: new Date().toISOString() } } } }));
      }
      const created = await createProject({ slug: plan.slug, name: plan.name, projectPath: plan.folder, config });
      return { status: 'done', slug: plan.slug, path: created.path, git: created.git?.state || null, at: new Date().toISOString() };
    }
    if (key === 'brief') {
      const project = getConfig().projects?.[plan.slug] || projectFor(plan.slug);
      if (!project?.path) throw new Error(`The project ${plan.slug} is not registered, so the brief cannot be written.`);
      const { brief } = brainstormDraftContents(row.draft_json);
      const written = await writeBrief({ projectSlug: plan.slug, project, content: brief });
      if (written?.error) throw new Error(written.error);
      if (!written?.ok || !written.publication?.commit) {
        throw new Error(`${BRAINSTORM_BRIEF_PATH} was not committed in the project (${written?.publication?.reason || 'publication failed'}).`);
      }
      return { status: 'done', path: written.relativePath || BRAINSTORM_BRIEF_PATH, commit: written.publication.commit, at: new Date().toISOString() };
    }
    return null;
  }

  function addCardBatch(id, key, plan) {
    const step = plan.steps.find(item => item.key === key);
    let added = null;
    store.transition(id, (row, state) => {
      if (state.steps[key]?.status === 'done') return null;
      const { cards } = brainstormDraftContents(row.draft_json);
      const batch = cards.slice(step.from, step.to);
      const board = new WorkBoardStore(store.db);
      added = board.add(plan.slug, batch, { author: 'brainstorm', brainstormId: row.id }).map(card => card.id);
      return { state: { ...state, steps: { ...state.steps, [key]: { status: 'done', cardIds: added, at: new Date().toISOString() } } } };
    });
    return added;
  }

  async function run(id, attempt) {
    if (running.has(id)) return { skipped: 'running' };
    running.add(id);
    try {
      // Consume the approval once. A second approval of the same card, or an
      // approval of a card that was replaced, finds nothing to consume.
      const consumed = store.transition(id, (row, state) => {
        if (row.status !== 'awaiting_approval' || state.approval?.attempt !== attempt || state.approval.approvedAt) return null;
        return { state: { ...state, approval: { ...state.approval, approvedAt: new Date().toISOString() } } };
      });
      if (!consumed) return { skipped: 'stale' };
      const { approval } = consumed.state;
      if (brainstormDraftHash(consumed.row.draft_json) !== approval.hash) {
        store.transition(id, (row, state) => {
          const anyDone = Object.values(state.steps).some(step => step?.status);
          return anyDone
            ? { state: { ...state, failure: { step: 'approval', reason: 'The draft changed after the card was shown, so nothing ran.', at: new Date().toISOString() } } }
            : { status: 'active', state: { approval: null, steps: {}, failure: null, outcome: outcome('changed', MESSAGES.changed) } };
        });
        return { refused: 'changed' };
      }
      const { plan } = approval;
      for (const key of approval.steps) {
        const current = store.row(id);
        const state = brainstormCommitState(current.steps_json);
        if (state.steps[key]?.status === 'done') continue;
        try {
          if (key.startsWith('cards-')) {
            addCardBatch(id, key, plan);
          } else {
            const result = await runStep(id, key, plan, current, state);
            if (result?.refused) {
              store.transition(id, () => ({ status: 'active', state: { approval: null, steps: {}, failure: null, outcome: outcome('refused', result.refused) } }));
              return { refused: result.refused };
            }
            store.transition(id, (row, now) => ({ state: { ...now, steps: { ...now.steps, [key]: result }, failure: null } }));
          }
          await afterStep(key, id);
        } catch (error) {
          const reason = String(error?.message || error);
          log(`[brainstorm-commit] ${id} step ${key} failed: ${reason}`);
          store.transition(id, (row, now) => ({ state: { ...now, failure: { step: key, reason, at: new Date().toISOString() } } }));
          return { failed: key, reason };
        }
      }
      store.transition(id, (row, state) => {
        if (stepsLeft(plan, state.steps).length) return null;
        return { status: 'committed', projectSlug: plan.slug, state: { ...state, failure: null, outcome: outcome('committed', `Created ${plan.name}.`) } };
      });
      return { committed: true };
    } finally {
      running.delete(id);
    }
  }

  /**
   * orbit_brainstorm_commit and the draft view's Finish. Never raises a second
   * card while one is up, and never runs anything itself: only an approval does.
   */
  async function request(id, { source = null, via = 'tool' } = {}) {
    const row = store.row(id);
    if (!row) return { status: 'not_found', message: 'Draft not found.' };
    if (row.status === 'committed') {
      takeOutcome(id);
      return { status: 'committed', message: 'The project is created: its brief is committed and its starter cards are in the Work board Backlog.', ...resultFor(row) };
    }
    if (running.has(id)) return { status: 'running', message: 'You approved the card and Orbit is creating the project now. Call orbit_brainstorm_commit again in a moment for the result.' };
    if (raising.has(id)) return { status: 'waiting', message: 'The approval card is being shown on the Orbit dashboard. No second card was raised.' };
    const state = brainstormCommitState(row.steps_json);
    if (row.status === 'active') {
      if (via !== 'tool') return { status: 'not_waiting', message: 'This draft has no commit to finish.' };
      const told = takeOutcome(id);
      if (told) return { status: told.kind, message: told.message };
      const missing = missingForCommit(row.draft_json);
      if (missing.length) return { status: 'incomplete', missing, message: `The draft cannot be committed yet. It still needs ${missing.join(', ')}.` };
      const plan = brainstormCommitPlan(row.draft_json, { projectsRoot: projectsRoot() });
      const refusal = refusalFor(plan);
      if (refusal) return { status: 'refused', message: refusal };
      raising.add(id);
      try {
        const raised = await raise(id, 'commit', { source });
        if (!raised) return { status: 'not_waiting', message: 'The draft changed while the card was being raised. Call orbit_brainstorm_commit again.' };
        return { status: 'waiting', requestId: raised.requestId, message: 'The approval card is on the Orbit dashboard. Ask the user to approve it there; nothing is created until they do. Then call orbit_brainstorm_commit again for the result.', card: raised.card.details.presentation };
      } finally {
        raising.delete(id);
      }
    }
    if (row.status !== 'awaiting_approval') return { status: 'not_active', message: 'This draft is no longer active, so it cannot be committed.' };
    if (state.approval?.requestId && approvals.isPending(state.approval.requestId)) {
      return { status: 'waiting', requestId: state.approval.requestId, message: 'Still waiting for approval on the Orbit dashboard. No second card was raised.' };
    }
    const anyStarted = Object.values(state.steps).some(step => step?.status);
    const plan = state.approval?.plan || null;
    // The card was lost before anyone answered it (Orbit stopped): raise it again,
    // listing everything, because nothing has been approved or run.
    if (!anyStarted && !state.approval?.approvedAt) {
      store.transition(id, (current, now) => (current.status === 'awaiting_approval' ? { status: 'active', state: { approval: null, steps: {}, failure: null, outcome: null } } : null));
      return request(id, { source, via: 'tool' });
    }
    // A step failed, or the run stopped part way: Finish runs only what is left.
    const told = takeOutcome(id);
    raising.add(id);
    try {
      const raised = await raise(id, 'finish', { source });
      if (!raised) return { status: 'failed', message: 'The draft no longer matches the approved card, so it cannot be finished.' };
      const left = plan ? plan.steps.filter(step => raised.stepKeys.includes(step.key)) : [];
      const failure = state.failure;
      return {
        status: 'finish_waiting',
        requestId: raised.requestId,
        failure,
        done: Object.keys(state.steps).filter(key => state.steps[key]?.status === 'done'),
        remaining: left.map(step => step.label),
        message: `${told ? `${told.message} ` : ''}${failure ? `Couldn't finish: ${failure.step} (${failure.reason}). ` : 'The commit stopped before it finished. '}A Finish card listing only the remaining steps is on the Orbit dashboard. Ask the user to approve it, then call orbit_brainstorm_commit again.`,
      };
    } finally {
      raising.delete(id);
    }
  }

  /**
   * What the drafts list shows for a draft that is not plainly active:
   * waiting (its card is up), running, failed (a step failed: Finish),
   * stopped (the run stopped part way: Finish) or card_closed (the card was
   * lost before anyone answered it: show it again).
   */
  function phase(id) {
    const row = store.row(id);
    if (!row || row.status !== 'awaiting_approval') return null;
    if (running.has(id)) return { phase: 'running' };
    const state = brainstormCommitState(row.steps_json);
    if (raising.has(id) || (state.approval?.requestId && approvals.isPending(state.approval.requestId))) {
      return { phase: 'waiting', kind: state.approval?.kind || 'commit' };
    }
    if (state.failure) return { phase: 'failed', step: state.failure.step, reason: state.failure.reason };
    if (Object.values(state.steps).some(step => step?.status)) return { phase: 'stopped' };
    return { phase: 'card_closed' };
  }

  return { request, run, denied, phase, isRunning: id => running.has(id) };
}
