import { createHash, randomUUID } from 'node:crypto';

import { createProductionProjectOperationHandlers } from './project-operation-adapters.js';

const WATCH_EVENT_LIMIT = 2_000;
const OUTPUT_LIMIT = 512;

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function boundedLimit(value, fallback = 100, maximum = OUTPUT_LIMIT) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? Math.min(number, maximum) : fallback;
}

function generationConflict(message) {
  return {
    status: 'failed',
    code: 'generation_conflict',
    message,
  };
}

function sanitizeQueueRow(row) {
  if (!row) return null;
  return {
    resourceId: `queue_${row.id}`,
    promptNumber: row.prompt_number ?? null,
    project: row.project,
    status: row.status,
    model: row.model || null,
    createdAt: row.created_at || null,
    startedAt: row.started_at || null,
    completedAt: row.completed_at || null,
    error: row.error ? String(row.error).slice(0, 2_048) : null,
    terminalReason: row.terminal_reason ? String(row.terminal_reason).slice(0, 2_048) : null,
  };
}

function numericResourceId(value, prefix) {
  const text = String(value || '');
  const candidate = text.startsWith(`${prefix}_`) ? text.slice(prefix.length + 1) : text;
  const number = Number(candidate);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

export class ProjectOperationWatchStateV1 {
  constructor() {
    this.sequenceByProject = new Map();
    this.eventsByProject = new Map();
    this.subscriptions = new Map();
  }

  record(projectId, event = {}) {
    if (!projectId) return null;
    const sequence = (this.sequenceByProject.get(projectId) || 0) + 1;
    this.sequenceByProject.set(projectId, sequence);
    const events = this.eventsByProject.get(projectId) || [];
    events.push({
      sequence,
      kind: String(event.kind || event.event || 'change').slice(0, 64),
      relativePath: event.relativePath ? String(event.relativePath).slice(0, 4_096) : null,
    });
    if (events.length > WATCH_EVENT_LIMIT) events.splice(0, events.length - WATCH_EVENT_LIMIT);
    this.eventsByProject.set(projectId, events);
    return sequence;
  }

  subscribe(projectId, payload = {}) {
    const id = `watch_${randomUUID()}`;
    const cursor = this.sequenceByProject.get(projectId) || 0;
    this.subscriptions.set(id, {
      projectId,
      relativePath: payload.relativePath || '',
      generation: 1,
    });
    return { id, cursor, generation: 1 };
  }

  replay(projectId, resourceId, cursor, maxEvents) {
    const subscription = this.subscriptions.get(resourceId);
    if (!subscription || subscription.projectId !== projectId) {
      return { status: 'failed', code: 'watch_interrupted', message: 'The watcher subscription is unavailable.' };
    }
    const events = this.eventsByProject.get(projectId) || [];
    const requested = Math.max(0, Number(cursor) || 0);
    const oldest = events[0]?.sequence ?? requested;
    if (events.length && requested + 1 < oldest) {
      return {
        status: 'interrupted',
        code: 'watch_interrupted',
        message: 'The watcher cursor has a gap.',
        outputCursor: events.at(-1)?.sequence || requested,
        data: { gap: { requested, oldestAvailable: oldest }, resnapshotRequired: true },
      };
    }
    const selected = events
      .filter((entry) => entry.sequence > requested)
      .slice(0, boundedLimit(maxEvents));
    return {
      resource: { type: 'watch', id: resourceId, generation: subscription.generation },
      outputCursor: selected.at(-1)?.sequence ?? requested,
      data: { events: selected, resnapshotRequired: false },
    };
  }
}

export function createServerProjectOperationHandlers(deps, {
  watchState = new ProjectOperationWatchStateV1(),
} = {}) {
  const queue = {
    create: async ({ authority, payload }) => {
      const assigned = await deps.queue.assign(
        authority.slug,
        payload.content,
        payload.metadata || null,
        payload.status || 'pending',
        payload.model || null,
      );
      return {
        resource: {
          type: 'queue',
          id: `queue_${assigned.id}`,
          promptNumber: Number(assigned.promptNumber),
          generation: 1,
        },
        data: { status: payload.status || 'pending' },
      };
    },
    status: async ({ authority, payload }) => {
      const row = deps.queue.get(numericResourceId(payload.resourceId, 'queue'));
      if (!row || row.project !== authority.slug) {
        return { status: 'failed', code: 'queue_not_found', message: 'The authority queue resource was not found.' };
      }
      return { resource: { type: 'queue', id: `queue_${row.id}`, generation: 1 }, data: sanitizeQueueRow(row) };
    },
    output: async ({ authority, payload }) => deps.queue.output(authority, payload),
    cancel: async ({ authority, payload }) => deps.queue.cancel(authority, payload),
    reconcile: async ({ authority, payload }) => deps.queue.reconcile(authority, payload),
  };

  const git = {
    read: async ({ authority, payload }) => deps.git.read(authority, payload),
    mutate: async ({ authority, payload }) => {
      const currentHead = await deps.git.head(authority);
      if (currentHead !== payload.expectedHead) {
        return { status: 'failed', code: 'git_revision_conflict', message: 'Git HEAD changed on the authority.' };
      }
      return deps.git.mutate(authority, payload);
    },
  };

  const file = {
    read: async ({ authority, payload }) => deps.file.read(authority, payload),
    write: async ({ authority, payload }) => {
      const current = await deps.file.identity(authority, payload.relativePath);
      if (payload.expectedDigest != null && current.digest !== payload.expectedDigest) {
        return { status: 'failed', code: 'file_revision_conflict', message: 'The file digest changed on the authority.' };
      }
      if (payload.expectedGeneration != null && current.generation !== payload.expectedGeneration) {
        return { status: 'failed', code: 'file_revision_conflict', message: 'The file generation changed on the authority.' };
      }
      return deps.file.write(authority, payload, current);
    },
    delete: async ({ authority, payload }) => {
      const current = await deps.file.identity(authority, payload.relativePath);
      if (payload.expectedDigest != null && current.digest !== payload.expectedDigest) {
        return { status: 'failed', code: 'file_revision_conflict', message: 'The file digest changed on the authority.' };
      }
      if (payload.expectedGeneration != null && current.generation !== payload.expectedGeneration) {
        return { status: 'failed', code: 'file_revision_conflict', message: 'The file generation changed on the authority.' };
      }
      return deps.file.delete(authority, payload, current);
    },
  };

  const watch = {
    subscribe: async ({ authority, payload }) => {
      const resource = watchState.subscribe(authority.projectId, payload);
      return { resource: { type: 'watch', ...resource }, outputCursor: resource.cursor };
    },
    replay: async ({ authority, payload }) => (
      watchState.replay(authority.projectId, payload.resourceId, payload.cursor, payload.maxEvents)
    ),
    resnapshot: async ({ authority, payload }) => {
      const snapshot = await deps.watch.resnapshot(authority, payload);
      return {
        resource: { type: 'watch', id: payload.resourceId, generation: 1 },
        outputCursor: watchState.sequenceByProject.get(authority.projectId) || 0,
        data: snapshot,
      };
    },
  };

  const agent = {
    start: async ({ authority, payload }) => deps.agent.start(authority, payload),
    status: async ({ authority, payload }) => deps.agent.status(authority, payload),
    cancel: async ({ authority, payload }) => deps.agent.cancel(authority, payload),
  };

  const pty = {
    create: async ({ authority, payload }) => deps.pty.create(authority, payload),
    input: async ({ authority, payload }) => deps.pty.input(authority, payload),
    resize: async ({ authority, payload }) => deps.pty.resize(authority, payload),
    output: async ({ authority, payload }) => deps.pty.output(authority, payload),
    close: async ({ authority, payload }) => deps.pty.close(authority, payload),
  };

  const server = {
    start: async ({ authority, payload, idempotencyId, requestId }) => deps.server.start(authority, payload, { idempotencyId, requestId }),
    stop: async ({ authority, payload, idempotencyId, requestId }) => deps.server.stop(authority, {
      ...payload,
      idempotencyKey: idempotencyId,
      callerNodeId: authority.requesterNodeId || authority.authorityNodeId,
    }, { idempotencyId, requestId }),
    restart: async ({ authority, payload, idempotencyId, requestId }) => deps.server.restart(authority, {
      ...payload,
      idempotencyKey: idempotencyId,
      callerNodeId: authority.requesterNodeId || authority.authorityNodeId,
    }, { idempotencyId, requestId }),
    status: async ({ authority, payload, requestId }) => deps.server.status(authority, payload, { requestId }),
    logs: async ({ authority, payload }) => deps.server.logs(authority, payload),
  };

  const release = {
    start: async ({ authority, payload, idempotencyId }) => deps.release.start(authority, payload, idempotencyId),
    cancel: async ({ authority, payload }) => deps.release.cancel(authority, payload),
    status: async ({ authority, payload }) => deps.release.status(authority, payload),
    results: async ({ authority, payload }) => deps.release.results(authority, payload),
  };

  const vault = {
    status: async ({ authority, payload }) => deps.vault.status(authority, payload),
  };

  const settings = {
    read: async ({ authority, payload }) => deps.settings.read(authority, payload),
    write: async ({ authority, payload }) => {
      const current = await deps.settings.generation(authority);
      if (current !== payload.expectedGeneration) return generationConflict('Project settings changed on the authority.');
      return deps.settings.write(authority, payload, current);
    },
  };

  const managedCommand = {
    read: async ({ authority, payload }) => deps.managedCommand.read(authority, payload),
    write: async ({ authority, payload }) => {
      const current = await deps.managedCommand.generation(authority, payload);
      if (current !== payload.expectedGeneration) return generationConflict('The managed command changed on the authority.');
      return deps.managedCommand.write(authority, payload, current);
    },
  };

  const releaseCommand = {
    read: async ({ authority, payload }) => deps.releaseCommand.read(authority, payload),
    write: async ({ authority, payload }) => {
      const current = await deps.releaseCommand.generation(authority, payload);
      if (current !== payload.expectedGeneration) return generationConflict('The release command changed on the authority.');
      return deps.releaseCommand.write(authority, payload, current);
    },
  };

  const handlers = createProductionProjectOperationHandlers({
    queue,
    git,
    file,
    watch,
    agent,
    pty,
    server,
    release,
    vault,
    settings,
    'managed-command': managedCommand,
    'release-command': releaseCommand,
  });
  return { handlers, watchState, sha256 };
}
