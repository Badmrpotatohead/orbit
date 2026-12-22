// qa-mcp-tools.mjs — Orbit-specific QA script
// Verifies the server health endpoint reports MCP online

const PORT = process.env.ORBIT_PORT || 4853;
const BASE = `http://localhost:${PORT}`;
const checks = [];
const failed = [];

function check(name, condition, message) {
  const pass = condition();
  checks.push({ name, pass, message: pass ? 'OK' : message });
  if (!pass) failed.push({ name, message });
}

function checkValue(name, value, message) {
  checks.push({ name, pass: value, message: value ? 'OK' : message });
  if (!value) failed.push({ name, message });
  return value;
}

// Health check
let healthData = null;
let healthRes = null;
try {
  healthRes = await fetch(`${BASE}/health`);
  healthData = await healthRes.json();
} catch (err) {
  checkValue('server reachable', false, `Cannot reach ${BASE}/health: ${err.message}`);
  console.log(JSON.stringify({ script: 'qa-mcp-tools', pass: false, checks, failed, skipped: false, environment_error: err.message, duration_ms: 0 }));
  process.exit(1);
}

checkValue('health endpoint responds 200', healthRes.status === 200, `Expected 200 from ${BASE}/health, got ${healthRes.status}`);
checkValue('health ok: true', healthData?.ok === true, `Health check failed — ok=${healthData?.ok}`);
checkValue('queue runner alive', healthData?.queue_runner?.alive === true, `queue_runner.alive is ${healthData?.queue_runner?.alive}, expected true`);
checkValue('mcp_online is true', healthData?.mcp_online === true, `mcp_online is ${healthData?.mcp_online}, expected true`);

const pass = failed.length === 0;
console.log(JSON.stringify({ script: 'qa-mcp-tools', pass, checks, failed, skipped: false, environment_error: null, duration_ms: 0 }));
process.exit(pass ? 0 : 1);
