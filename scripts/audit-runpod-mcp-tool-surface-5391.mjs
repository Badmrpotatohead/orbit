import { enumerateRunpodMcpToolsForOperator } from '../src/runpod-mcp.js';

const health = await enumerateRunpodMcpToolsForOperator({ timeoutMs: 45_000 });
if (!health.ok) {
  console.error(`RunPod MCP tools/list failed: ${health.reason}`);
  process.exitCode = 1;
} else {
  // Intentionally emit only protocol metadata. Never serialize process.env.
  console.log(JSON.stringify(health.tools.map(({ name, description }) => ({ name, description })), null, 2));
}
