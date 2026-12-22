// ============================================================
// @sivants/orbit-capture — Plugin Entry Point
// ============================================================

import { registerPlugin } from '@capacitor/core';
import type { OrbitCapturePlugin } from './definitions';

export * from './definitions';

/**
 * The OrbitCapture plugin instance.
 *
 * On iOS and Android, calls are bridged to the native implementation.
 * On Web, the fallback JavaScript implementation is used.
 */
const OrbitCapture = registerPlugin<OrbitCapturePlugin>('OrbitCapture', {
  web: () => import('./web').then(m => new m.OrbitCaptureWeb()),
});

export { OrbitCapture };
