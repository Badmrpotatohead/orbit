// ============================================================
// @sivants/orbit-capture — Web Implementation
// ============================================================
// The web layer provides a full offline-capable upload queue.
// Photo library monitoring is not possible on web — startMonitoring()
// is a no-op with a console warning. All other methods work fully.
//
// Queue persistence: localStorage under the key 'orbit-capture-queue-v1'.
// Config persistence: localStorage under the key 'orbit-capture-config-v1'.
//
// Retry strategy: exponential backoff starting at retryBaseMs, capped at
// retryMaxMs. Items that reach maxRetries move to status='failed' and are
// not automatically retried further (but flushQueue() resets them).

import { WebPlugin } from '@capacitor/core';
import type {
  OrbitCapturePlugin,
  OrbitCaptureConfig,
  CaptureUploadResult,
  QueueItem,
  QueueStatus,
  PluginListenerHandle,
} from './definitions';

// ---------------------------------------------------------------------------
// Storage keys
// ---------------------------------------------------------------------------

const QUEUE_KEY  = 'orbit-capture-queue-v1';
const CONFIG_KEY = 'orbit-capture-config-v1';

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

const DEFAULTS: Required<Omit<OrbitCaptureConfig, 'serverUrl' | 'uploadToken'>> = {
  defaultTags:   [],
  defaultSource: 'photo_library',
  maxQueueSize:  200,
  retryBaseMs:   5_000,
  retryMaxMs:    300_000,
  maxRetries:    10,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function uuid(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  // Fallback for environments without crypto.randomUUID
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function backoffMs(retryCount: number, baseMs: number, maxMs: number): number {
  return clamp(baseMs * Math.pow(2, retryCount), baseMs, maxMs);
}

// ---------------------------------------------------------------------------
// Web Plugin Implementation
// ---------------------------------------------------------------------------

export class OrbitCaptureWeb extends WebPlugin implements OrbitCapturePlugin {
  private _config: OrbitCaptureConfig | null = null;
  private _timers = new Map<string, ReturnType<typeof setTimeout>>();
  private _totalProcessed = 0;
  private _monitoring = false;

  // ---- Lifecycle -----------------------------------------------------------

  constructor() {
    super();
    this._loadConfig();
    this._resumeQueue();
  }

  // ---- configure() ---------------------------------------------------------

  async configure(config: OrbitCaptureConfig): Promise<void> {
    this._config = { ...DEFAULTS, ...config };
    this._saveConfig();
    // Kick the queue in case there were pending items waiting on config
    this._processQueue();
  }

  // ---- startMonitoring() ---------------------------------------------------

  async startMonitoring(): Promise<void> {
    if (this._monitoring) return;
    this._monitoring = true;
    console.warn(
      '[OrbitCapture] Web platform cannot observe the photo library. ' +
      'Use the manual upload page at your Orbit server\'s /capture route instead.',
    );
  }

  // ---- stopMonitoring() ----------------------------------------------------

  async stopMonitoring(): Promise<void> {
    this._monitoring = false;
  }

  // ---- getQueueStatus() ----------------------------------------------------

  async getQueueStatus(): Promise<QueueStatus> {
    const queue = this._loadQueue();
    return {
      pending:        queue.filter(i => i.status === 'pending').length,
      failed:         queue.filter(i => i.status === 'failed').length,
      totalProcessed: this._totalProcessed,
    };
  }

  // ---- flushQueue() --------------------------------------------------------

  async flushQueue(): Promise<void> {
    // Re-mark all failed items as pending so they can be retried
    const queue = this._loadQueue();
    let changed = false;
    for (const item of queue) {
      if (item.status === 'failed') {
        item.status = 'pending';
        item.retryCount = 0;
        changed = true;
      }
    }
    if (changed) {
      this._saveQueue(queue);
      this._emitQueueStatus(queue);
    }
    this._processQueue();
  }

  // ---- clearFailed() -------------------------------------------------------

  async clearFailed(): Promise<void> {
    const queue = this._loadQueue().filter(i => i.status !== 'failed');
    this._saveQueue(queue);
    this._emitQueueStatus(queue);
  }

  // ---- Public queue enqueue (used by native bridge on web) -----------------

  /**
   * Enqueue a file for upload. On web this accepts a data URL (base64).
   * On native, this is called by the Swift/Kotlin layer with a local file URI.
   */
  async enqueueCapture(
    localUri: string,
    filename: string,
    capturedAt?: string,
    notes = '',
  ): Promise<QueueItem> {
    const cfg   = this._resolvedConfig();
    const queue = this._loadQueue();

    const item: QueueItem = {
      id:          uuid(),
      localUri,
      filename,
      capturedAt:  capturedAt || new Date().toISOString(),
      addedAt:     new Date().toISOString(),
      tags:        cfg.defaultTags ?? [],
      notes,
      source:      cfg.defaultSource ?? 'photo_library',
      retryCount:  0,
      status:      'pending',
    };

    queue.push(item);

    // Enforce max queue size (drop oldest pending items first)
    const maxSize = cfg.maxQueueSize ?? 200;
    if (queue.length > maxSize) {
      const pendingIdx = queue.findIndex(i => i.status === 'pending');
      if (pendingIdx !== -1) queue.splice(pendingIdx, 1);
    }

    this._saveQueue(queue);
    this._emitQueueStatus(queue);

    // Schedule immediate attempt
    this._scheduleItem(item.id, 0);

    return item;
  }

  // ---- Private: config -----------------------------------------------------

  private _resolvedConfig(): Required<OrbitCaptureConfig> {
    const cfg = this._config ?? { serverUrl: '' };
    return { ...DEFAULTS, ...cfg } as Required<OrbitCaptureConfig>;
  }

  private _loadConfig(): void {
    try {
      const raw = localStorage.getItem(CONFIG_KEY);
      if (raw) this._config = JSON.parse(raw) as OrbitCaptureConfig;
    } catch { /* localStorage unavailable or corrupt */ }
  }

  private _saveConfig(): void {
    try {
      if (this._config) localStorage.setItem(CONFIG_KEY, JSON.stringify(this._config));
    } catch { /* storage full or unavailable */ }
  }

  // ---- Private: queue storage ----------------------------------------------

  private _loadQueue(): QueueItem[] {
    try {
      const raw = localStorage.getItem(QUEUE_KEY);
      if (raw) return JSON.parse(raw) as QueueItem[];
    } catch { /* corrupt */ }
    return [];
  }

  private _saveQueue(queue: QueueItem[]): void {
    try {
      localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
    } catch { /* storage full */ }
  }

  // ---- Private: queue processing -------------------------------------------

  private _resumeQueue(): void {
    // On init, schedule all pending items with a short staggered delay
    const queue = this._loadQueue();
    let delay = 0;
    for (const item of queue) {
      if (item.status === 'pending') {
        this._scheduleItem(item.id, delay);
        delay += 200; // stagger 200ms apart to avoid hammering on startup
      }
    }
  }

  private _processQueue(): void {
    const queue = this._loadQueue();
    for (const item of queue) {
      if (item.status === 'pending' && !this._timers.has(item.id)) {
        this._scheduleItem(item.id, 0);
      }
    }
  }

  private _scheduleItem(itemId: string, delayMs: number): void {
    if (this._timers.has(itemId)) return; // already scheduled
    const timer = setTimeout(() => {
      this._timers.delete(itemId);
      this._uploadItem(itemId);
    }, delayMs);
    this._timers.set(itemId, timer);
  }

  private async _uploadItem(itemId: string): Promise<void> {
    const queue = this._loadQueue();
    const idx   = queue.findIndex(i => i.id === itemId);
    if (idx === -1) return; // removed

    const item = queue[idx];
    if (item.status !== 'pending') return;

    const cfg = this._resolvedConfig();
    if (!cfg.serverUrl) {
      // No server configured — reschedule after base delay
      this._scheduleItem(itemId, cfg.retryBaseMs);
      return;
    }

    try {
      const result = await this._doUpload(item, cfg);
      // Success — remove from queue
      queue.splice(idx, 1);
      this._saveQueue(queue);
      this._totalProcessed++;
      this._emitQueueStatus(queue);
      this.notifyListeners('captureUploaded', result);
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      item.retryCount++;
      item.lastError = error;

      if (item.retryCount >= (cfg.maxRetries ?? 10)) {
        item.status = 'failed';
        queue[idx] = item;
        this._saveQueue(queue);
        this._emitQueueStatus(queue);
        this.notifyListeners('uploadFailed', {
          filename:   item.filename,
          error,
          retryCount: item.retryCount,
        });
      } else {
        queue[idx] = item;
        this._saveQueue(queue);
        this._emitQueueStatus(queue);
        this.notifyListeners('uploadFailed', {
          filename:   item.filename,
          error,
          retryCount: item.retryCount,
        });
        // Schedule retry with exponential backoff
        const delay = backoffMs(
          item.retryCount - 1,
          cfg.retryBaseMs ?? 5_000,
          cfg.retryMaxMs  ?? 300_000,
        );
        this._scheduleItem(itemId, delay);
      }
    }
  }

  private async _doUpload(
    item: QueueItem,
    cfg: Required<OrbitCaptureConfig>,
  ): Promise<CaptureUploadResult> {
    const url = `${cfg.serverUrl.replace(/\/$/, '')}/api/captures/upload`;

    const formData = new FormData();

    // Resolve the file from localUri
    const blob = await this._resolveBlob(item.localUri, item.filename);
    formData.append('file', blob, item.filename);

    if (item.tags.length > 0) formData.append('tags', item.tags.join(','));
    if (item.notes)           formData.append('notes', item.notes);
    if (item.source)          formData.append('source', item.source);
    formData.append('capturedAt', item.capturedAt);

    const headers: Record<string, string> = {};
    if (cfg.uploadToken) {
      headers['Authorization'] = `Bearer ${cfg.uploadToken}`;
    }

    const res = await fetch(url, { method: 'POST', headers, body: formData });

    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText);
      throw new Error(`HTTP ${res.status}: ${text}`);
    }

    return res.json() as Promise<CaptureUploadResult>;
  }

  /**
   * Convert a localUri to a Blob for upload.
   * Supports data URLs (base64) and fetch-able URLs.
   */
  private async _resolveBlob(localUri: string, filename: string): Promise<Blob> {
    if (localUri.startsWith('data:')) {
      // Data URL — decode base64
      const [header, base64] = localUri.split(',', 2);
      const mimeMatch = header.match(/data:([^;]+)/);
      const mimeType  = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
      const binary    = atob(base64);
      const bytes     = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new Blob([bytes], { type: mimeType });
    }
    // Attempt fetch (works for http:// and blob: URIs)
    const res = await fetch(localUri);
    if (!res.ok) throw new Error(`Cannot fetch localUri: ${localUri}`);
    return res.blob();
  }

  // ---- Private: event helpers ----------------------------------------------

  private _emitQueueStatus(queue: QueueItem[]): void {
    const status: QueueStatus = {
      pending:        queue.filter(i => i.status === 'pending').length,
      failed:         queue.filter(i => i.status === 'failed').length,
      totalProcessed: this._totalProcessed,
    };
    this.notifyListeners('queueStatusChanged', status);
  }

  // ---- addListener() overload wrappers -------------------------------------

  // Capacitor's WebPlugin.addListener is already typed generically;
  // our interface overloads narrow the event names for callers.
  // The runtime implementation is inherited from WebPlugin.

  // ---- removeAllListeners() -----------------------------------------------

  async removeAllListeners(): Promise<void> {
    // Cancel all pending retry timers
    for (const timer of this._timers.values()) clearTimeout(timer);
    this._timers.clear();
    // Delegate to Capacitor base
    await super.removeAllListeners();
  }
}
