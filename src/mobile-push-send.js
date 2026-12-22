import webPush from 'web-push';
import { MOBILE_PUSH_CATEGORIES } from './mobile-push-store.js';
import { WEB_PUSH_VAPID_SUBJECT } from './mobile-push-vapid.js';

export const MOBILE_PUSH_ALLOWED_URLS = Object.freeze([
  '/mobile/#pipeline',
  '/mobile/#diary',
  '/mobile/#settings',
]);
export const MOBILE_PUSH_MAX_PAYLOAD_BYTES = 3_072;
export const MOBILE_PUSH_SEND_TIMEOUT_MS = 10_000;

let mobilePushRuntime = null;

const TOP_LEVEL_FIELDS = new Set(['version', 'category', 'title', 'body', 'url', 'tag', 'data']);
const DATA_FIELDS = new Set(['project', 'promptId']);

export class MobilePushError extends Error {
  constructor(message, { code = 'PUSH_ERROR', status = 400 } = {}) {
    super(message);
    this.name = 'MobilePushError';
    this.code = code;
    this.status = status;
  }
}

function boundedString(value, field, { min = 0, max }) {
  if (typeof value !== 'string') throw new MobilePushError(`${field} must be a string.`, { code: 'INVALID_PAYLOAD' });
  const normalized = value.trim();
  if (normalized.length < min || normalized.length > max) {
    throw new MobilePushError(`${field} must be between ${min} and ${max} characters.`, { code: 'INVALID_PAYLOAD' });
  }
  return normalized;
}

function nullableIdentifier(value, field, max) {
  if (value === null || value === undefined || value === '') return null;
  if (!['string', 'number'].includes(typeof value)) {
    throw new MobilePushError(`data.${field} must be a string, number, or null.`, { code: 'INVALID_PAYLOAD' });
  }
  const normalized = String(value).trim();
  if (!normalized || normalized.length > max) {
    throw new MobilePushError(`data.${field} is too long.`, { code: 'INVALID_PAYLOAD' });
  }
  return normalized;
}

export function validateMobilePushPayload(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new MobilePushError('Push payload must be an object.', { code: 'INVALID_PAYLOAD' });
  }
  const extraFields = Object.keys(input).filter(key => !TOP_LEVEL_FIELDS.has(key));
  if (extraFields.length) throw new MobilePushError(`Unknown push payload field '${extraFields[0]}'.`, { code: 'INVALID_PAYLOAD' });
  if (input.version !== 1) throw new MobilePushError('Push payload version must be 1.', { code: 'INVALID_PAYLOAD' });
  if (!MOBILE_PUSH_CATEGORIES.includes(input.category)) {
    throw new MobilePushError('Unknown push notification category.', { code: 'UNKNOWN_CATEGORY' });
  }
  if (!MOBILE_PUSH_ALLOWED_URLS.includes(input.url)) {
    throw new MobilePushError('Push notification URL is not allowlisted.', { code: 'URL_NOT_ALLOWED' });
  }
  if (!input.data || typeof input.data !== 'object' || Array.isArray(input.data)) {
    throw new MobilePushError('Push payload data must be an object.', { code: 'INVALID_PAYLOAD' });
  }
  const extraDataFields = Object.keys(input.data).filter(key => !DATA_FIELDS.has(key));
  if (extraDataFields.length) throw new MobilePushError(`Unknown push data field '${extraDataFields[0]}'.`, { code: 'INVALID_PAYLOAD' });

  const normalized = {
    version: 1,
    category: input.category,
    title: boundedString(input.title, 'title', { min: 1, max: 120 }),
    body: boundedString(input.body, 'body', { min: 1, max: 500 }),
    url: input.url,
    tag: boundedString(input.tag, 'tag', { min: 1, max: 128 }),
    data: {
      project: nullableIdentifier(input.data.project, 'project', 128),
      promptId: nullableIdentifier(input.data.promptId, 'promptId', 64),
    },
  };
  const serialized = JSON.stringify(normalized);
  if (Buffer.byteLength(serialized, 'utf8') > MOBILE_PUSH_MAX_PAYLOAD_BYTES) {
    throw new MobilePushError(`Push payload exceeds ${MOBILE_PUSH_MAX_PAYLOAD_BYTES} bytes.`, { code: 'PAYLOAD_TOO_LARGE', status: 413 });
  }
  return { payload: normalized, serialized };
}

function safeFailureCode(error) {
  const status = Number(error?.statusCode || error?.status);
  if (Number.isInteger(status) && status >= 400 && status <= 599) return `HTTP_${status}`;
  const code = String(error?.code || '').toUpperCase();
  if (/^[A-Z0-9_]{2,40}$/.test(code)) return code;
  return 'SEND_FAILED';
}

function classifyFailure(error) {
  const status = Number(error?.statusCode || error?.status);
  if (status === 410) return { classification: 'expired', code: 'HTTP_410', permanent: true };
  if (status === 404) return { classification: 'invalid', code: 'HTTP_404', permanent: true };
  return { classification: 'temporary_failure', code: safeFailureCode(error), permanent: false };
}

function withTimeout(promise, timeoutMs) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Push send timed out.');
      error.code = 'SEND_TIMEOUT';
      reject(error);
    }, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export class MobilePushSender {
  constructor({ store, vapidService, webPushClient = webPush, timeoutMs = MOBILE_PUSH_SEND_TIMEOUT_MS } = {}) {
    if (!store || !vapidService) throw new Error('MobilePushSender requires store and vapidService.');
    this.store = store;
    this.vapidService = vapidService;
    this.webPushClient = webPushClient;
    this.timeoutMs = Math.max(1_000, Math.min(Number(timeoutMs) || MOBILE_PUSH_SEND_TIMEOUT_MS, 30_000));
  }

  async send(category, payloadInput, { ownerNode, subscriptionId = null } = {}) {
    if (!ownerNode) throw new MobilePushError('Push owner node is unavailable.', { code: 'NODE_UNAVAILABLE', status: 503 });
    if (!MOBILE_PUSH_CATEGORIES.includes(category)) {
      throw new MobilePushError('Unknown push notification category.', { code: 'UNKNOWN_CATEGORY' });
    }
    const { payload, serialized } = validateMobilePushPayload(payloadInput);
    if (payload.category !== category) {
      throw new MobilePushError('Payload category does not match the requested category.', { code: 'CATEGORY_MISMATCH' });
    }

    const keys = await this.vapidService.getKeyPair();
    if (!keys.available) {
      throw new MobilePushError(keys.error, { code: keys.code || 'VAULT_UNAVAILABLE', status: 503 });
    }
    this.webPushClient.setVapidDetails(WEB_PUSH_VAPID_SUBJECT, keys.publicKey, keys.privateKey);

    // This query is the authoritative preference gate. Callers cannot supply a
    // raw subscription or bypass the selected category column.
    const subscriptions = this.store.listEnabled(category, ownerNode, { subscriptionId });
    const result = { attempted: subscriptions.length, sent: 0, expiredRemoved: 0, failed: 0 };
    for (const subscription of subscriptions) {
      try {
        await withTimeout(this.webPushClient.sendNotification({
          endpoint: subscription.endpoint,
          keys: { p256dh: subscription.p256dh, auth: subscription.auth },
        }, serialized, {
          TTL: 60,
          timeout: this.timeoutMs,
          urgency: 'normal',
        }), this.timeoutMs + 250);
        this.store.markSuccess(subscription.id, ownerNode);
        result.sent += 1;
      } catch (error) {
        const failure = classifyFailure(error);
        if (failure.permanent) {
          this.store.deleteOwned(subscription.id, ownerNode);
          result.expiredRemoved += 1;
        } else {
          this.store.markFailure(subscription.id, ownerNode, failure.code);
          result.failed += 1;
        }
      }
    }
    return result;
  }
}

export function configureMobilePushRuntime({ sender, ownerNode } = {}) {
  if (!sender || typeof sender.send !== 'function') {
    throw new Error('Mobile push runtime requires a sender.');
  }
  if (typeof ownerNode !== 'function' && !String(ownerNode || '').trim()) {
    throw new Error('Mobile push runtime requires an owner node resolver.');
  }
  mobilePushRuntime = { sender, ownerNode };
  return mobilePushRuntime;
}

export async function sendMobilePushNotification(category, payloadInput) {
  const runtime = mobilePushRuntime;
  if (!runtime) {
    return { attempted: 0, sent: 0, expiredRemoved: 0, failed: 0, skipped: true, reason: 'not-configured' };
  }
  const ownerNode = typeof runtime.ownerNode === 'function'
    ? runtime.ownerNode()
    : runtime.ownerNode;
  if (!String(ownerNode || '').trim()) {
    return { attempted: 0, sent: 0, expiredRemoved: 0, failed: 0, skipped: true, reason: 'owner-node-unavailable' };
  }
  return runtime.sender.send(category, payloadInput, { ownerNode: String(ownerNode).trim() });
}

export function classifyMobilePushFailure(error) {
  return classifyFailure(error);
}
