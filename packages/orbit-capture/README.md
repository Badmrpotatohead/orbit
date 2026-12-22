# @sivants/orbit-capture

Capacitor plugin that monitors your device photo library and automatically syncs new captures to your [Orbit](https://orbit.sivants.com) server — with an offline-first queue that retries reliably across network interruptions.

Open source · Part of the Orbit platform · [github.com/sivants/orbit-capture](https://github.com/sivants/orbit-capture)

---

## What It Does

- **Watches the photo library** — iOS uses `PHPhotoLibraryChangeObserver`, Android uses a `ContentObserver` on `MediaStore.Images`
- **Uploads automatically** — multipart POST to your Orbit server at `/api/captures/upload`
- **Offline-first queue** — captures persist across app restarts, retried with exponential backoff
- **HEIC → JPEG** — iOS automatically converts HEIC/HEIF to JPEG before upload
- **Deduplication** — each photo is only uploaded once, even if the library change fires multiple times
- **Open events** — `captureUploaded`, `uploadFailed`, `queueStatusChanged`

---

## Install

```bash
npm install @sivants/orbit-capture
npx cap sync
```

### iOS permissions

Add to `ios/App/App/Info.plist`:

```xml
<key>NSPhotoLibraryUsageDescription</key>
<string>OrbitCapture monitors your photo library to automatically sync captures to your Orbit server.</string>
```

### Android permissions

The plugin's `AndroidManifest.xml` declares the required permissions automatically. No extra step needed unless your `targetSdkVersion < 33`.

---

## Quick Start

```typescript
import { OrbitCapture } from '@sivants/orbit-capture';

// 1. Configure (survives app restarts — call once on startup)
await OrbitCapture.configure({
  serverUrl:   'https://orbit.sivants.com',   // your Orbit server URL
  uploadToken: 'your-upload-token-here',       // from Orbit Settings → Mobile
  defaultTags: ['iphone', 'chris'],
});

// 2. Subscribe to events
await OrbitCapture.addListener('captureUploaded', result => {
  console.log('Uploaded:', result.id, result.originalFilename);
});

await OrbitCapture.addListener('uploadFailed', info => {
  console.warn('Upload failed:', info.filename, info.error, `(attempt ${info.retryCount})`);
});

await OrbitCapture.addListener('queueStatusChanged', status => {
  console.log(`Queue: ${status.pending} pending, ${status.failed} failed`);
});

// 3. Start watching
await OrbitCapture.startMonitoring();
// → prompts for photo library permission on first call
```

---

## API Reference

### `configure(config)`

Configure the plugin. Call this once on app startup before `startMonitoring()`. Configuration is persisted on-device and survives restarts.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `serverUrl` | `string` | **required** | Base URL of your Orbit server, e.g. `"https://orbit.sivants.com"` |
| `uploadToken` | `string` | `undefined` | Bearer token from Orbit Settings → Mobile → Upload Token |
| `defaultTags` | `string[]` | `[]` | Tags applied to every capture from this device |
| `defaultSource` | `string` | `"photo_library"` | Source label written to every capture record |
| `maxQueueSize` | `number` | `200` | Max items held in the queue before oldest pending items are dropped |
| `retryBaseMs` | `number` | `5000` | Base backoff delay in ms (doubles each retry) |
| `retryMaxMs` | `number` | `300000` | Maximum backoff delay in ms (5 minutes) |
| `maxRetries` | `number` | `10` | Max upload attempts before an item is marked `failed` |

---

### `startMonitoring()`

Start watching the device photo library. Triggers a permission prompt on first call.

**iOS:** Registers `PHPhotoLibraryChangeObserver`. Requires `NSPhotoLibraryUsageDescription` in `Info.plist`.

**Android:** Registers a `ContentObserver` on `MediaStore.Images.Media.EXTERNAL_CONTENT_URI`. Requires `READ_MEDIA_IMAGES` (Android 13+) or `READ_EXTERNAL_STORAGE`.

**Web:** No-op with a console warning. Use the Orbit mobile upload page at `/capture` instead.

---

### `stopMonitoring()`

Stop watching the photo library. Pending queue items continue to retry in the background.

---

### `getQueueStatus()`

Returns the current queue state:

```typescript
{
  pending:        number;  // items waiting to upload (including those in backoff)
  failed:         number;  // items that exhausted all retries
  totalProcessed: number;  // successful uploads since last clear
}
```

---

### `flushQueue()`

Immediately retry all pending and failed items. Call this when the app regains network connectivity.

```typescript
// Example: retry on network reconnect
Network.addListener('networkStatusChange', status => {
  if (status.connected) OrbitCapture.flushQueue();
});
```

---

### `clearFailed()`

Permanently remove all failed items from the queue. Use with caution — these cannot be recovered.

---

### Events

Listen via `addListener(eventName, handler)`. Remove individual listeners with the returned handle, or call `removeAllListeners()` to clean up everything.

#### `captureUploaded`

Fired when a capture is successfully uploaded. Payload mirrors the Orbit server's capture metadata:

```typescript
{
  id:               string;
  originalFilename: string;
  mimeType:         string;
  capturedAt:       string;  // ISO-8601
  savedAt:          string;  // ISO-8601
  fileSize:         number;  // bytes
  width:            number | null;
  height:           number | null;
  tags:             string[];
  notes:            string;
  source:           string;
}
```

#### `uploadFailed`

Fired on each failed upload attempt. The item stays in the queue and will be retried automatically unless `retryCount >= maxRetries`.

```typescript
{
  filename:   string;
  error:      string;
  retryCount: number;
}
```

#### `queueStatusChanged`

Fired whenever the queue changes state (item added, uploaded, or failed).

```typescript
{
  pending:        number;
  failed:         number;
  totalProcessed: number;
}
```

---

## Upload Endpoint Contract

The plugin uploads to `{serverUrl}/api/captures/upload` as `multipart/form-data`:

| Field | Type | Notes |
|-------|------|-------|
| `file` | binary | The image file (JPEG after HEIC conversion on iOS) |
| `tags` | string | Comma-separated list, e.g. `"iphone,chris"` |
| `source` | string | e.g. `"photo_library"` |
| `capturedAt` | string | ISO-8601 timestamp (from EXIF when available) |
| `notes` | string | Optional free-text |

Auth header: `Authorization: Bearer {uploadToken}` (omitted if no token set).

This is the same endpoint used by the Orbit mobile upload page at `/capture`. If your Orbit server has no `uploadToken` configured, authentication is skipped.

---

## Integration with HFI, Cadenze, and Other Apps

Since this is a standard Capacitor plugin, it works in any Capacitor app. Configure each app with its own Orbit server URL and upload token. Use `defaultTags` to distinguish captures by app or device:

```typescript
// In HFI app
await OrbitCapture.configure({
  serverUrl:   'https://orbit.sivants.com',
  uploadToken: HFI_UPLOAD_TOKEN,
  defaultTags: ['hfi', 'iphone'],
  defaultSource: 'hfi_photo_library',
});
```

---

## Retry Behavior

The queue retries with exponential backoff:

| Attempt | Delay |
|---------|-------|
| 1 | 5 seconds |
| 2 | 10 seconds |
| 3 | 20 seconds |
| 4 | 40 seconds |
| 5 | 80 seconds |
| 6 | 160 seconds |
| 7 | 5 minutes (capped) |
| 8–10 | 5 minutes |
| 11+ | marked `failed` (stays in queue, `flushQueue()` resets) |

Defaults: `retryBaseMs = 5000`, `retryMaxMs = 300000`, `maxRetries = 10`.

---

## License

MIT — see [LICENSE](LICENSE) for details.

Part of the [Orbit by Sivants](https://orbit.sivants.com) platform.
