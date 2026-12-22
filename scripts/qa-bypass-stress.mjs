#!/usr/bin/env node
// QA Stress Test: orbit_queue_prompt with bypassApprovalForMCP enabled
// Calls orbit_queue_prompt 3 times in quick succession.
// All 3 must succeed without requiring a staging_id.
//
// Prerequisites:
//   - Orbit server running (npm start or orbit start)
//   - bypassApprovalForMCP: true in ~/.orbit/config.json
//   - A project slug registered (first arg, or defaults to first registered project)
//
// Usage:  node scripts/qa-bypass-stress.mjs [project-slug] [port]

const slug = process.argv[2] || null;
const port = parseInt(process.argv[3] || '4853', 10);
const BASE  = `http://localhost:${port}`;

async function post(tool, args) {
  const res = await fetch(`${BASE}/mcp`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: Math.random(), method: 'tools/call', params: { name: tool, arguments: args } }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json.error) throw new Error(JSON.stringify(json.error));
  return json.result;
}

async function get(path) {
  const res = await fetch(`${BASE}${path}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function main() {
  console.log(`\n=== Orbit bypass stress test — port ${port} ===\n`);

  // 1. Check bypass state
  const bypass = await get('/debug/bypass');
  console.log('Bypass state from /debug/bypass:', bypass);
  if (!bypass.bypassApprovalForMCP) {
    console.error('FAIL: bypassApprovalForMCP is not true. Set it in ~/.orbit/config.json and restart the server.');
    process.exit(1);
  }

  // 2. Find a project slug
  let project = slug;
  if (!project) {
    const projects = await get('/projects');
    if (!projects || projects.length === 0) {
      console.error('FAIL: No projects registered. Run `orbit add <slug> --path <dir>` first.');
      process.exit(1);
    }
    project = projects[0].slug;
    console.log(`Using project: ${project}`);
  }

  // 3. Call orbit_queue_prompt 3 times in quick succession (all using content directly)
  const prompts = [
    `[QA Test 1] Bypass stress test — ${new Date().toISOString()}`,
    `[QA Test 2] Bypass stress test — ${new Date().toISOString()}`,
    `[QA Test 3] Bypass stress test — ${new Date().toISOString()}`,
  ];

  let passed = 0;
  await Promise.all(prompts.map(async (content, i) => {
    try {
      const result = await post('orbit_queue_prompt', { project, content });
      const text = result?.content?.[0]?.text || '';
      if (result?.isError || text.includes('Approval required') || text.includes('staging_id')) {
        console.error(`FAIL call ${i + 1}: approval still required — ${text.slice(0, 200)}`);
      } else {
        console.log(`PASS call ${i + 1}: ${text.slice(0, 120)}`);
        passed++;
      }
    } catch (err) {
      console.error(`FAIL call ${i + 1}: ${err.message}`);
    }
  }));

  console.log(`\n=== Result: ${passed}/3 passed ===`);
  process.exit(passed === 3 ? 0 : 1);
}

main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
