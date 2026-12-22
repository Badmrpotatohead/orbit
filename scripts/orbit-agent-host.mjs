#!/usr/bin/env node
// Run-side transport only. Native programs are chosen by Orbit's existing run
// owner; this client has no operation for arbitrary shell commands or PIDs.
import { connect, Socket } from 'node:net';

const [kind, action, ...args] = process.argv.slice(2);
const request = kind === 'hook' ? { kind, action, file: args[0] }
  : kind === 'browser' ? { kind, ...JSON.parse(action) } : null;
if (!request || !(process.env.ORBIT_AGENT_HOST_PORT || process.env.ORBIT_AGENT_HOST_SOCKET) || !process.env.ORBIT_AGENT_HOST_TOKEN) {
  throw new Error('Orbit run host is unavailable; do not retry a native launch inside the agent sandbox.');
}
const socket = connect(process.env.ORBIT_AGENT_HOST_SOCKET || { host: '127.0.0.1', port: Number(process.env.ORBIT_AGENT_HOST_PORT) });
const send = value => { if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`); };
let pending = '';
let completed = false;
const streams = [];
socket.on('connect', () => {
  send({ ...request, token: process.env.ORBIT_AGENT_HOST_TOKEN });
  if (kind === 'browser' || (kind === 'hook' && action === 'postgres')) {
    for (const fd of [0, 3]) {
      try {
        const input = fd === 0 ? process.stdin : new Socket({ fd, readable: true, writable: false });
        input.on('data', data => send({ fd, data: data.toString('base64') }));
        input.on('end', () => send({ fd, end: true }));
        input.on('error', () => {});
        streams.push(input);
      } catch { /* a launcher may use only stdin or only the CDP descriptors */ }
    }
  }
});
const output = new Map([[1, process.stdout], [2, process.stderr]]);
socket.on('data', data => {
  pending += data.toString();
  let newline;
  while ((newline = pending.indexOf('\n')) >= 0) {
    const value = JSON.parse(pending.slice(0, newline)); pending = pending.slice(newline + 1);
    if (value.error) { process.stderr.write(`[orbit-host] ${value.error}\n`); process.exitCode = 1; }
    if (value.fd) {
      if (!output.has(value.fd)) output.set(value.fd, new Socket({ fd: value.fd, readable: false, writable: true }));
      output.get(value.fd).write(Buffer.from(value.data, 'base64'));
    }
    if (value.exit) { completed = true; process.exitCode = Number.isInteger(value.code) ? value.code : 1; }
  }
});
socket.on('error', error => { process.stderr.write(`[orbit-host] ${error.message}\n`); process.exitCode = 1; });
socket.on('close', () => {
  for (const stream of streams) stream.destroy();
  for (const [fd, stream] of output) if (fd > 2) stream.end();
  if (!completed) process.exitCode = 1;
});
// The host closes this connection after the child's cleanup and exit receipt.
// Closing here also signals a disconnect and can interrupt that cleanup.
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { send({ signal }); });
