// qa-server-health.mjs — Orbit-specific QA script
// Verifies the Orbit server health endpoint returns all expected fields

const PORT = process.env.ORBIT_PORT || 4853;
const BASE = `http://localhost:${PORT}`;

const checks = [];
const failed = [];

function checkValue(name, value, message) {
  checks.push({ name, pass: !!value, message: value ? 'OK' : message });
  if (!value) failed.push({ name, message });
  return !!value;
}

let res, data;
try {
  res = await fetch(`${BASE}/health`);
  data = await res.json();
} catch (err) {
  checkValue('server reachable', false, `Cannot reach ${BASE}/health: ${err.message}`);
  console.log(JSON.stringify({ script: 'qa-server-health', pass: false, checks, failed, skipped: false, environment_error: err.message, duration_ms: 0 }));
  process.exit(1);
}

checkValue('response status 200', res.status === 200, `Expected 200, got ${res.status}`);
checkValue('ok: true', data?.ok === true, `ok field is ${data?.ok}, expected true`);
checkValue('queue runner alive', data?.queue_runner?.alive === true, `queue_runner.alive is ${data?.queue_runner?.alive}, expected true`);

if (checks.every(c => c.pass)) {
  const uptime = data?.uptime_seconds != null ? `uptime ${Math.round(data.uptime_seconds)}s` : 'uptime unknown';
  checks.forEach(c => { if (c.pass) c.message = `OK — ${uptime}`; });
}

const pass = failed.length === 0;
console.log(JSON.stringify({ script: 'qa-server-health', pass, checks, failed, skipped: false, environment_error: null, duration_ms: 0 }));
process.exit(pass ? 0 : 1);
