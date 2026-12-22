import { watch } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { handleCompletionParseTelemetry } from './completion-parse-telemetry.js';
import { join } from 'node:path';
import { readCompletionLog } from './completion-log.js';

async function completionLogSignature(logPath) {
  return readCompletionLog(logPath, { includeContent: false }).signature;
}

export class CompletionOverlayCache {
  constructor({ workerCount = 2, onInvalidate = () => {} } = {}) {
    this.workerCount = Math.max(1, workerCount);
    this.onInvalidate = onInvalidate;
    this.inflight = new Map();
    this.watchers = new Map();
    this.workers = [];
    this.queue = [];
    this.nextTaskId = 1;
  }

  _ensureWorkers() {
    while (this.workers.length < this.workerCount) {
      const worker = new Worker(new URL('./completion-overlay-worker.js', import.meta.url));
      const slot = { worker, busy: false, task: null };
      worker.on('message', message => {
        if (handleCompletionParseTelemetry(message)) return;
        this._finishTask(slot, message);
      });
      worker.on('error', error => this._finishTask(slot, { error: error?.message || String(error) }));
      worker.unref();
      this.workers.push(slot);
    }
  }

  _finishTask(slot, message) {
    const task = slot.task;
    slot.worker.unref();
    slot.busy = false;
    slot.task = null;
    if (task) {
      if (message?.error) task.reject(new Error(message.error));
      else task.resolve(message.result);
    }
    this._dispatch();
  }

  _dispatch() {
    for (const slot of this.workers) {
      if (slot.busy || this.queue.length === 0) continue;
      const task = this.queue.shift();
      slot.busy = true;
      slot.task = task;
      // A pending parse owns event-loop liveness; idle workers remain unref'd.
      slot.worker.ref();
      slot.worker.postMessage({ id: task.id, logPath: task.logPath, count: task.count });
    }
  }

  _parse(logPath, count) {
    this._ensureWorkers();
    return new Promise((resolve, reject) => {
      this.queue.push({ id: this.nextTaskId++, logPath, count, resolve, reject });
      this._dispatch();
    });
  }

  _watch(slug, logPath) {
    if (this.watchers.has(slug)) return;
    const handles = [];
    const invalidate = () => {
      this.onInvalidate(slug);
    };
    for (const path of readCompletionLog(logPath, { includeContent: false }).existingFiles.map(file => file.path)) {
      try {
        const handle = watch(path, { persistent: false }, invalidate);
        handle.on('error', () => {});
        handles.push(handle);
      } catch { /* absent archive or unsupported watcher */ }
    }
    this.watchers.set(slug, handles);
  }

  async get(slug, project, count = 100) {
    const logPath = join(project.path, project.completion_log || 'COMPLETION_LOG.md');
    this._watch(slug, logPath);
    const signature = await completionLogSignature(logPath);
    const inflightKey = `${slug}:${signature}:${count}`;
    let pending = this.inflight.get(inflightKey);
    if (!pending) {
      pending = this._parse(logPath, count)
        .finally(() => this.inflight.delete(inflightKey));
      this.inflight.set(inflightKey, pending);
    }
    return pending;
  }

  close() {
    for (const handles of this.watchers.values()) for (const handle of handles) handle.close();
    for (const slot of this.workers) void slot.worker.terminate();
    this.watchers.clear();
    this.workers = [];
  }
}
