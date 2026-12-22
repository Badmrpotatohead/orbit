import { createHmac, timingSafeEqual } from 'node:crypto';
import { startTwinServer } from './http.mjs';

export function signaturesMatch(expected, received = '') {
  const left = Buffer.from(expected);
  const right = Buffer.from(received ?? '');
  return left.length === right.length && timingSafeEqual(left, right);
}

// Override the two canonical strings and header name for a service's wire contract.
// Use the raw incoming bytes so distinct payloads always produce distinct inputs.
export async function defineSignedTwin({
  secret, header = 'x-twin-signature',
  requestMessage = req => Buffer.concat([Buffer.from(req.method + '\n' + req.path + '\n'), req.rawBody]),
  replyMessage = (req, status, body) => [req.method, req.path, status, body].join('\n'),
  handle = () => ({ status: 200, body: { ok: true } }),
}) {
  if (!secret) throw new Error('A twin signing secret is required');
  const calls = [];
  const rejected = [];
  let mode = 'ok';
  const mac = value => createHmac('sha256', secret).update(value).digest('hex');
  const server = await startTwinServer(async req => {
    calls.push(req);
    let reply;
    if (mode === 'reject' || !signaturesMatch(mac(requestMessage(req)), req.headers.get(header))) {
      rejected.push(req);
      reply = { status: 401, body: { error: 'signature' } };
    } else if (mode === 'down') {
      reply = { status: 503, body: { error: 'unavailable' } };
    } else {
      reply = await handle(req);
    }
    const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body) ?? '';
    return { ...reply, body, headers: { ...reply.headers, [header]: mac(replyMessage(req, reply.status, body)) } };
  });
  return { ...server, calls, rejected, setMode(next) {
    if (!['ok', 'reject', 'down'].includes(next)) throw new Error('Unknown signed twin mode ' + next);
    mode = next;
  } };
}
