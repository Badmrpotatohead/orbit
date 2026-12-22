import { MobilePushSubscriptionStore, MOBILE_PUSH_CATEGORIES } from './mobile-push-store.js';
import { MobilePushVapidService } from './mobile-push-vapid.js';
import { configureMobilePushRuntime, MobilePushError, MobilePushSender } from './mobile-push-send.js';

const SUBSCRIPTION_FIELDS = new Set(['endpoint', 'keys', 'categories']);
const KEY_FIELDS = new Set(['p256dh', 'auth']);
const CATEGORY_FIELDS = new Set(MOBILE_PUSH_CATEGORIES);
const TEST_FIELDS = new Set(['subscriptionId', 'category']);
const ID_PATTERN = /^[A-Za-z0-9-]{1,128}$/;

function rejectUnknownFields(value, allowed, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new MobilePushError(`${label} must be an object.`, { code: 'INVALID_REQUEST' });
  }
  const unknown = Object.keys(value).find(key => !allowed.has(key));
  if (unknown) throw new MobilePushError(`Unknown ${label} field '${unknown}'.`, { code: 'INVALID_REQUEST' });
}

function validSubscriptionId(value) {
  const id = String(value || '').trim();
  return ID_PATTERN.test(id) ? id : null;
}

function parseCategories(value, { partial = false } = {}) {
  if (value === undefined && !partial) {
    return { prompt_completed: true, diary_update: true, queue_update: false };
  }
  rejectUnknownFields(value, CATEGORY_FIELDS, 'categories');
  const entries = Object.entries(value);
  if (partial && entries.length === 0) {
    throw new MobilePushError('At least one category preference is required.', { code: 'INVALID_REQUEST' });
  }
  const result = partial ? {} : { prompt_completed: true, diary_update: true, queue_update: false };
  for (const [category, enabled] of entries) {
    if (typeof enabled !== 'boolean') {
      throw new MobilePushError(`categories.${category} must be a boolean.`, { code: 'INVALID_REQUEST' });
    }
    result[category] = enabled;
  }
  return result;
}

function parseSubscription(body) {
  rejectUnknownFields(body, SUBSCRIPTION_FIELDS, 'subscription');
  rejectUnknownFields(body.keys, KEY_FIELDS, 'keys');
  const endpoint = String(body.endpoint || '').trim();
  if (endpoint.length < 16 || endpoint.length > 2_048) {
    throw new MobilePushError('endpoint must be between 16 and 2048 characters.', { code: 'INVALID_ENDPOINT' });
  }
  let parsed;
  try { parsed = new URL(endpoint); } catch { /* handled below */ }
  if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new MobilePushError('endpoint must be a valid HTTPS URL without embedded credentials.', { code: 'INVALID_ENDPOINT' });
  }
  const p256dh = String(body.keys.p256dh || '').trim();
  const auth = String(body.keys.auth || '').trim();
  const base64Url = /^[A-Za-z0-9_-]+={0,2}$/;
  if (p256dh.length < 32 || p256dh.length > 512 || !base64Url.test(p256dh)) {
    throw new MobilePushError('keys.p256dh is missing or invalid.', { code: 'INVALID_KEYS' });
  }
  if (auth.length < 16 || auth.length > 256 || !base64Url.test(auth)) {
    throw new MobilePushError('keys.auth is missing or invalid.', { code: 'INVALID_KEYS' });
  }
  return { endpoint, p256dh, auth, preferences: parseCategories(body.categories) };
}

export function requireSameOriginMobilePushWrite(req, res, next) {
  const fetchSite = String(req.headers?.['sec-fetch-site'] || '').toLowerCase();
  const origin = req.headers?.origin;
  const forwardedHost = String(req.headers?.['x-forwarded-host'] || '').split(',')[0].trim();
  const host = forwardedHost || String(req.headers?.host || '').trim();
  const forwardedProto = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const protocol = (forwardedProto || req.protocol || 'http').replace(/:$/, '').toLowerCase();
  const managedTunnelHost = host.toLowerCase().endsWith('.orbit.sivants.com');
  let parsed;
  try { parsed = origin ? new URL(origin) : null; } catch { /* reject below */ }
  const sameHost = parsed?.host.toLowerCase() === host.toLowerCase();
  // Fetch Metadata is derived from the browser-visible initiator. A managed
  // tunnel request can therefore be marked cross-site before cloudflared's
  // local HTTP hop reaches this server. Only admit the exact same managed
  // tunnel host over its public HTTPS origin, as in the origin check below.
  const managedTunnelSameOrigin = Boolean(sameHost && managedTunnelHost && parsed.protocol === 'https:');
  if (fetchSite === 'cross-site' && !managedTunnelSameOrigin) {
    console.warn('[mobile-push] rejected cross-origin write', {
      origin: origin || null,
      host: req.headers?.host || null,
      forwardedHost: req.headers?.['x-forwarded-host'] || null,
      forwardedProto: req.headers?.['x-forwarded-proto'] || null,
      protocol: req.protocol || null,
      fetchSite,
    });
    return res.status(403).json({ error: 'Cross-origin push writes are not allowed.', code: 'CROSS_ORIGIN_WRITE' });
  }
  if (!origin) return next();
  try {
    // cloudflared's local hop can be HTTP even when the public tunnel is HTTPS.
    // Keep the exact host check, but treat HTTPS origins on Orbit's managed tunnel
    // hostname as same-origin when that internal hop obscures the protocol.
    if (sameHost && (parsed.protocol === `${protocol}:` || managedTunnelSameOrigin)) return next();
  } catch { /* reject below */ }
  console.warn('[mobile-push] rejected cross-origin write', {
    origin,
    host: req.headers?.host || null,
    forwardedHost: req.headers?.['x-forwarded-host'] || null,
    forwardedProto: req.headers?.['x-forwarded-proto'] || null,
    protocol: req.protocol || null,
  });
  return res.status(403).json({ error: 'Cross-origin push writes are not allowed.', code: 'CROSS_ORIGIN_WRITE' });
}

function testPayload(category) {
  const urls = {
    prompt_completed: '/mobile/#pipeline',
    diary_update: '/mobile/#diary',
    queue_update: '/mobile/#pipeline',
  };
  return {
    version: 1,
    category,
    title: 'Orbit test notification',
    body: `Test ${category.replaceAll('_', ' ')} notification from this Orbit node.`,
    url: urls[category],
    tag: `orbit-test-${category}`,
    data: { project: null, promptId: null },
  };
}

function sendError(res, error) {
  const status = Number(error?.status) || (error?.code === 'SUBSCRIPTION_LIMIT_REACHED' ? 409 : 400);
  const safeStatus = status >= 400 && status <= 599 ? status : 500;
  const safeCode = typeof error?.code === 'string' ? error.code : 'PUSH_REQUEST_FAILED';
  const safeMessages = new Set([
    'SUBSCRIPTION_LIMIT_REACHED', 'ENDPOINT_OWNED_BY_ANOTHER_NODE', 'INVALID_REQUEST',
    'INVALID_ENDPOINT', 'INVALID_KEYS', 'UNKNOWN_CATEGORY', 'VAULT_UNAVAILABLE',
    'VAPID_RECORD_INVALID', 'NODE_UNAVAILABLE', 'PAYLOAD_TOO_LARGE', 'URL_NOT_ALLOWED',
    'CATEGORY_MISMATCH', 'INVALID_PAYLOAD', 'INVALID_SUBSCRIPTION_ID', 'SUBSCRIPTION_NOT_FOUND',
  ]);
  const message = safeMessages.has(safeCode) && typeof error?.message === 'string'
    ? error.message
    : 'Push notification request failed.';
  return res.status(safeStatus).json({ error: message, code: safeCode });
}

export function mountMobilePushRoutes(app, {
  dbPath,
  requireAuth = (_req, _res, next) => next(),
  ownerNode,
  store = null,
  vapidService = null,
  sender = null,
} = {}) {
  const subscriptions = store || new MobilePushSubscriptionStore({ dbPath });
  const vapid = vapidService || new MobilePushVapidService();
  const pushSender = sender || new MobilePushSender({ store: subscriptions, vapidService: vapid });
  const resolveOwnerNode = typeof ownerNode === 'function' ? ownerNode : () => ownerNode;
  if (typeof pushSender?.send === 'function') {
    configureMobilePushRuntime({ sender: pushSender, ownerNode: resolveOwnerNode });
  }

  function requireOwnerNode(req, res, next) {
    const resolved = String(resolveOwnerNode(req) || '').trim();
    if (!resolved || resolved.length > 256) {
      return res.status(503).json({ error: 'This Orbit node does not have a stable push owner identity yet.', code: 'NODE_UNAVAILABLE' });
    }
    req.mobilePushOwnerNode = resolved;
    next();
  }

  app.get('/api/mobile/push/public-key', requireAuth, requireOwnerNode, async (_req, res) => {
    const result = await vapid.getPublicKey();
    if (!result.available) return res.status(503).json({ error: result.error, code: result.code });
    return res.json({ publicKey: result.publicKey });
  });

  app.get('/api/mobile/push/status', requireAuth, requireOwnerNode, (req, res) => {
    const rawId = req.headers?.['x-orbit-push-subscription-id'] || req.query?.subscriptionId;
    if (!rawId) return res.json({ subscription: null });
    const id = validSubscriptionId(rawId);
    if (!id) return res.status(400).json({ error: 'A valid subscription ID is required.', code: 'INVALID_SUBSCRIPTION_ID' });
    return res.json({ subscription: subscriptions.getOwned(id, req.mobilePushOwnerNode) });
  });

  app.post('/api/mobile/push/subscriptions', requireAuth, requireSameOriginMobilePushWrite, requireOwnerNode, (req, res) => {
    try {
      const parsed = parseSubscription(req.body);
      const subscription = subscriptions.register({ ...parsed, ownerNode: req.mobilePushOwnerNode });
      return res.status(201).json({ subscription });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.patch('/api/mobile/push/subscriptions/:id/preferences', requireAuth, requireSameOriginMobilePushWrite, requireOwnerNode, (req, res) => {
    try {
      const id = validSubscriptionId(req.params?.id);
      if (!id) throw new MobilePushError('A valid subscription ID is required.', { code: 'INVALID_SUBSCRIPTION_ID' });
      rejectUnknownFields(req.body, new Set(['categories']), 'preference request');
      const preferences = parseCategories(req.body.categories, { partial: true });
      const subscription = subscriptions.updatePreferences(id, req.mobilePushOwnerNode, preferences);
      if (!subscription) return res.status(404).json({ error: 'Subscription not found for this device and Orbit node.', code: 'SUBSCRIPTION_NOT_FOUND' });
      return res.json({ subscription });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.delete('/api/mobile/push/subscriptions/:id', requireAuth, requireSameOriginMobilePushWrite, requireOwnerNode, (req, res) => {
    const id = validSubscriptionId(req.params?.id);
    if (!id) return res.status(400).json({ error: 'A valid subscription ID is required.', code: 'INVALID_SUBSCRIPTION_ID' });
    const deleted = subscriptions.deleteOwned(id, req.mobilePushOwnerNode);
    if (!deleted) return res.status(404).json({ error: 'Subscription not found for this device and Orbit node.', code: 'SUBSCRIPTION_NOT_FOUND' });
    return res.json({ ok: true });
  });

  app.post('/api/mobile/push/test', requireAuth, requireSameOriginMobilePushWrite, requireOwnerNode, async (req, res) => {
    try {
      rejectUnknownFields(req.body, TEST_FIELDS, 'test request');
      const subscriptionId = validSubscriptionId(req.body.subscriptionId);
      if (!subscriptionId) throw new MobilePushError('A valid subscription ID is required.', { code: 'INVALID_SUBSCRIPTION_ID' });
      const category = req.body.category;
      if (!MOBILE_PUSH_CATEGORIES.includes(category)) {
        throw new MobilePushError('category must be prompt_completed, diary_update, or queue_update.', { code: 'UNKNOWN_CATEGORY' });
      }
      if (!subscriptions.getOwned(subscriptionId, req.mobilePushOwnerNode)) {
        return res.status(404).json({ error: 'Subscription not found for this device and Orbit node.', code: 'SUBSCRIPTION_NOT_FOUND' });
      }
      if (!subscriptions.isCategoryEnabled(subscriptionId, req.mobilePushOwnerNode, category)) {
        return res.status(409).json({
          error: `Enable ${category.replaceAll('_', ' ')} notifications for this device before sending a test.`,
          code: 'CATEGORY_DISABLED',
        });
      }
      const result = await pushSender.send(category, testPayload(category), {
        ownerNode: req.mobilePushOwnerNode,
        subscriptionId,
      });
      return res.json(result);
    } catch (error) {
      return sendError(res, error);
    }
  });

  return { store: subscriptions, vapidService: vapid, sender: pushSender };
}

export const mobilePushTestPayload = testPayload;
