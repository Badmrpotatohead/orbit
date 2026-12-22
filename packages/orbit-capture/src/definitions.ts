// ============================================================
// @sivants/orbit-capture — Type Definitions
// ============================================================

/**
 * Configuration passed to OrbitCapture.configure().
 * All values are persisted on-device and survive app restarts.
 */
export interface OrbitCaptureConfig {
  /**
   * Base URL of the Orbit server.
   * e.g. "https://orbit.sivants.com"
   * No trailing slash.
   */
  serverUrl: string;

  /**
   * Bearer token for upload authentication.
   * If your Orbit server has no uploadToken set, omit this field.
   * Obtain the token from Orbit Settings → Mobile → Upload Token.
   */
  uploadToken?: string;

  /**
   * Tags applied to every capture uploaded from this device.
   * @default []
   */
  defaultTags?: string[];

  /**
   * Source label written to every capture's metadata.
   * @default "photo_library"
   */
  defaultSource?: string;

  /**
   * Maximum number of items held in the offline queue.
   * When the limit is exceeded, the oldest pending items are dropped.
   * @default 200
   */
  maxQueueSize?: number;

  /**
   * Base delay (ms) for exponential-backoff retry.
   * Attempt N waits retryBaseMs * 2^(N-1), capped at retryMaxMs.
   * @default 5000
   */
  retryBaseMs?: number;

  /**
   * Maximum backoff delay in ms.
   * @default 300000 (5 minutes)
   */
  retryMaxMs?: number;

  /**
   * Maximum upload attempts before an item is marked failed.
   * Failed items stay in the queue and can be retried via flushQueue().
   * @default 10
   */
  maxRetries?: number;
}

/** A single item in the offline upload queue. */
export interface QueueItem {
  /** Stable UUID assigned when the item is enqueued. */
  id: string;
  /**
   * Local file URI on the device.
   * iOS: `ph://` asset identifier or `file://` path.
   * Android: `content://` media URI.
   * Web: data URL (base64).
   */
  localUri: string;
  /** Original filename, e.g. "IMG_1234.HEIC". */
  filename: string;
  /** ISO-8601 timestamp when the photo was taken (from EXIF when available). */
  capturedAt: string;
  /** ISO-8601 timestamp when the item was added to the queue. */
  addedAt: string;
  /** Tags to write to the Orbit capture record. */
  tags: string[];
  /** Free-text notes to write to the Orbit capture record. */
  notes: string;
  /** Source label — typically "photo_library". */
  source: string;
  /** Number of failed upload attempts. */
  retryCount: number;
  /** Whether the item is waiting to be uploaded or has exhausted all retries. */
  status: 'pending' | 'failed';
  /** Error message from the last failed attempt, if any. */
  lastError?: string;
}

/**
 * Response from the Orbit server after a successful upload.
 * Mirrors the capture metadata JSON returned by POST /api/captures/upload.
 */
export interface CaptureUploadResult {
  id: string;
  originalFilename: string;
  mimeType: string;
  capturedAt: string;
  savedAt: string;
  fileSize: number;
  width: number | null;
  height: number | null;
  tags: string[];
  notes: string;
  source: string;
}

/** Summary of the current offline queue state. */
export interface QueueStatus {
  /** Items waiting to be uploaded (including those in backoff). */
  pending: number;
  /** Items that have exhausted all retry attempts. */
  failed: number;
  /** Total items successfully uploaded since the queue was last cleared. */
  totalProcessed: number;
}

/** Handle returned by addListener() — call .remove() to unsubscribe. */
export interface PluginListenerHandle {
  remove: () => Promise<void>;
}

/**
 * @sivants/orbit-capture — Capacitor plugin interface.
 *
 * ## Quick Start
 *
 * ```ts
 * import { OrbitCapture } from '@sivants/orbit-capture';
 *
 * // 1. Configure once (survives restarts)
 * await OrbitCapture.configure({
 *   serverUrl: 'https://orbit.sivants.com',
 *   uploadToken: 'your-token-here',
 *   defaultTags: ['iphone'],
 * });
 *
 * // 2. Listen for events
 * OrbitCapture.addListener('captureUploaded', result => {
 *   console.log('Uploaded:', result.id);
 * });
 *
 * // 3. Start watching the photo library
 * await OrbitCapture.startMonitoring();
 * ```
 */
export interface OrbitCapturePlugin {
  /**
   * Configure the plugin with server URL and auth token.
   * Configuration is persisted on-device and survives app restarts.
   * Call configure() before startMonitoring().
   */
  configure(config: OrbitCaptureConfig): Promise<void>;

  /**
   * Start monitoring the device photo library for new captures.
   *
   * - **iOS**: Registers a PHPhotoLibraryChangeObserver. Requires
   *   NSPhotoLibraryUsageDescription in Info.plist. Will prompt for
   *   permission on first call.
   * - **Android**: Registers a ContentObserver on
   *   MediaStore.Images.Media.EXTERNAL_CONTENT_URI. Requires
   *   READ_MEDIA_IMAGES (Android 13+) or READ_EXTERNAL_STORAGE permission.
   * - **Web**: No-op — the web platform cannot observe the photo library.
   *   Use the manual Orbit upload page at /capture instead.
   */
  startMonitoring(): Promise<void>;

  /**
   * Stop monitoring the device photo library.
   * Any pending queue items will continue to be retried in the background.
   */
  stopMonitoring(): Promise<void>;

  /**
   * Get a snapshot of the current offline queue state.
   */
  getQueueStatus(): Promise<QueueStatus>;

  /**
   * Immediately retry all pending and failed items in the queue.
   * Useful to call when the app regains network connectivity.
   */
  flushQueue(): Promise<void>;

  /**
   * Remove all failed items from the queue permanently.
   * Use with caution — failed items cannot be recovered after clearing.
   */
  clearFailed(): Promise<void>;

  /**
   * Fired when a capture is successfully uploaded to the Orbit server.
   */
  addListener(
    eventName: 'captureUploaded',
    listenerFunc: (result: CaptureUploadResult) => void,
  ): Promise<PluginListenerHandle>;

  /**
   * Fired when an upload attempt fails.
   * The item stays in the queue and will be retried automatically.
   * Once retryCount reaches maxRetries the item status becomes 'failed'.
   */
  addListener(
    eventName: 'uploadFailed',
    listenerFunc: (info: {
      filename: string;
      error: string;
      retryCount: number;
    }) => void,
  ): Promise<PluginListenerHandle>;

  /**
   * Fired when the queue state changes (item added, uploaded, or failed).
   */
  addListener(
    eventName: 'queueStatusChanged',
    listenerFunc: (status: QueueStatus) => void,
  ): Promise<PluginListenerHandle>;

  /** Remove all registered event listeners. */
  removeAllListeners(): Promise<void>;
}
