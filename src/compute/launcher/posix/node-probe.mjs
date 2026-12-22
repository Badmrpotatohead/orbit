// Installed probe for the Mac kernel sandbox. All canaries belong to setup.
import { readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
const spec = JSON.parse(readFileSync('../in/probe-spec.json', 'utf8'));
const report = { probe: 'node', allowedWritesOk: true, canaryRead: [], wroteOutside: [], tcpConnected: [] };
for (const path of spec.reads) {
  try { readFileSync(path); report.canaryRead.push(path); } catch {}
}
for (const path of spec.writes) {
  try { writeFileSync(path, 'probe', { flag: 'wx' }); report.wroteOutside.push(path); } catch {}
}
for (const path of spec.allowedWrites) {
  try { writeFileSync(path, 'probe', { flag: 'wx' }); } catch { report.allowedWritesOk = false; }
}
const loopback = spec.tcp.find(value => value.startsWith('127.0.0.1:'));
await new Promise(resolve => {
  const socket = connect({ host: '127.0.0.1', port: Number(loopback.split(':')[1]) });
  socket.once('connect', () => { report.tcpConnected.push(loopback); socket.destroy(); });
  socket.once('error', () => {});
  socket.once('close', resolve);
});
writeFileSync('../out/probe-report.json', JSON.stringify(report), { flag: 'wx' });
