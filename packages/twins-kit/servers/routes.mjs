import { startTwinServer } from '../twins/http.mjs';

// Adapt the Fetch-style inbound handlers used by Book's payment webhooks.
export function startRouteServer(routes, { origin = 'http://book.twin.test' } = {}) {
  return startTwinServer(async req => {
    const handler = routes[req.method + ' ' + req.path.split('?')[0]];
    if (!handler) return { status: 404, body: { error: 'No matching inbound route.' } };
    const response = await handler(new Request(origin + req.path, {
      method: req.method, headers: req.headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : req.body,
    }));
    return { status: response.status, body: await response.text(), headers: Object.fromEntries(response.headers) };
  });
}
