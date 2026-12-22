// #8091: route-owned authentication. Only declared, loaded plugin verifiers
// receive raw bytes; this surface never dispatches panel or MCP tools.
import express from 'express';

const handlers = new Map();
const mediaHandlers = new Map();
const namePattern = /^[a-z][a-z0-9-]{0,63}$/;
export function registerPluginWebhooks(pluginId, manifest, exports) {
  for (const key of handlers.keys()) if (key.startsWith(`${pluginId}/`)) handlers.delete(key);
  if (!namePattern.test(pluginId)) return;
  for (const name of manifest?.webhooks || []) {
    if (namePattern.test(name) && typeof exports?.[name] === 'function') {
      handlers.set(`${pluginId}/${name}`, exports[name]);
    }
  }
}

export function registerPluginMedia(pluginId, manifest, handler) {
  mediaHandlers.delete(pluginId);
  if (namePattern.test(pluginId) && manifest?.media === true && typeof handler === 'function') mediaHandlers.set(pluginId, handler);
}

export function mountPluginWebhookIngress(app) {
  app.all('/api/plugins/:pluginId/media/:token/:resource',
    express.raw({ type: 'application/json', limit: '2kb', inflate: false }), async (req, res) => {
      const handler = mediaHandlers.get(req.params.pluginId);
      if (!handler || !['GET', 'POST'].includes(req.method)) return res.sendStatus(404);
      try {
        const result = await handler({ token: req.params.token, resource: req.params.resource,
          method: req.method, body: req.body });
        if (!result || result.authorized !== true) return res.sendStatus(404);
        res.set('Cache-Control', 'no-store');
        res.set('Referrer-Policy', 'no-referrer');
        res.set('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; media-src data:; style-src 'unsafe-inline'");
        return res.status(result.status || 200).type(result.type || 'application/json').send(result.body);
      } catch { return res.sendStatus(404); }
    });
  app.post('/api/plugins/:pluginId/webhooks/:webhook',
    express.raw({ type: 'application/json', limit: '256kb', inflate: false }), async (req, res) => {
      const handler = handlers.get(`${req.params.pluginId}/${req.params.webhook}`);
      if (!handler || !Buffer.isBuffer(req.body)) return res.status(404).json({ error: 'Webhook unavailable' });
      try {
        // Handler must authenticate bytes and prevent replay before returning accepted.
        const result = await handler(req.body, req.headers);
        if (result?.accepted !== true) return res.status(401).json({ error: 'Webhook rejected' });
        return res.status(200).json({ accepted: true });
      } catch { return res.status(401).json({ error: 'Webhook rejected' }); }
    });
}
