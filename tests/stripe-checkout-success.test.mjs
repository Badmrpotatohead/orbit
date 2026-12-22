import test from 'node:test';
import assert from 'node:assert/strict';

import { mountStripeRoutes } from '../src/routes/stripe.js';

function mountStripeSuccess(overrides = {}) {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers); },
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers); },
  };
  mountStripeRoutes({
    app,
    getCreditsModule: async () => ({}),
    broadcastDeployEvent: () => {},
    ...overrides,
  });
  return routes.get('GET /stripe/success').at(-1);
}

test('checkout success logs account refresh failures and still renders success page', async () => {
  const logs = [];
  const expectedError = new Error('auth service unavailable');
  const handler = mountStripeSuccess({
    peekSecretFn: () => 'test-jwt',
    fetchFn: async () => { throw expectedError; },
    logFn: (line) => logs.push(line),
  });
  const response = {
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name] = value; },
    send(body) { this.body = body; },
  };

  await handler({}, response);

  assert.deepEqual(logs, ['[stripe] checkout-success account refresh failed: auth service unavailable']);
  assert.equal(response.headers['Content-Type'], 'text/html; charset=utf-8');
  assert.match(response.body, /Subscription activated!/);
});
