#!/usr/bin/env node
import process from 'node:process';
import { randomUUID } from 'node:crypto';

const MAX_RESPONSE_BODY = 64 * 1024;
const MAX_BOOTSTRAP_BODY = 16 * 1024;
const REQUEST_TIMEOUT_MS = 4_000;

async function readBootstrap() {
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (Buffer.byteLength(input) > MAX_BOOTSTRAP_BODY) {
      throw new Error('client bootstrap too large');
    }
  }
  return JSON.parse(input);
}

async function request(bootstrap, operation, payload = {}) {
  const correlationId = randomUUID();
  const response = await fetch(`${bootstrap.endpoint}/v1/${operation}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bootstrap.credential}`,
      'content-type': 'application/json',
      'x-correlation-id': correlationId,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const declaredLength = Number(response.headers.get('content-length') || 0);
  if (declaredLength > MAX_RESPONSE_BODY) throw new Error('service response exceeded bound');
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_RESPONSE_BODY) throw new Error('service response exceeded bound');
  return { status: response.status, body: JSON.parse(text), correlationId };
}

async function main() {
  const bootstrap = await readBootstrap();
  const processRecord = {
    type: 'client-ready',
    pid: process.pid,
    processStartIdentity: `${process.pid}:${randomUUID()}`,
    runId: bootstrap.runId,
    serviceBootId: bootstrap.serviceBootId,
  };
  if (bootstrap.mode === 'watch') {
    const observed = await request(bootstrap, 'operation-query', {
      operationId: bootstrap.operationId,
    });
    process.stdout.write(`${JSON.stringify({ ...processRecord, observed })}\n`);
    const interval = setInterval(async () => {
      try {
        await request(bootstrap, 'operation-query', { operationId: bootstrap.operationId });
      } catch {
        // The persistent orchestrator owns and may stop this disposable client.
      }
    }, 250);
    process.on('SIGTERM', () => {
      clearInterval(interval);
      process.exit(0);
    });
    return;
  }
  const result = await request(bootstrap, bootstrap.operation, bootstrap.payload || {});
  process.stdout.write(`${JSON.stringify({ ...processRecord, result })}\n`);
}

main().catch((error) => {
  process.stderr.write(`${JSON.stringify({ error: error.message })}\n`);
  process.exitCode = 1;
});
