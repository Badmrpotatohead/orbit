export const ToolRegistry = {
  inngest: {
    id: 'inngest',
    packageNames: ['inngest'],
    name: 'Inngest',
    icon: 'bolt',
    server: {
      name: 'Inngest Dev',
      command: 'npx inngest-cli@latest dev -u http://localhost:3000/api/inngest',
      executable: 'npx',
      args: ['inngest-cli@latest', 'dev', '-u', 'http://localhost:3000/api/inngest'],
      port: 8288,
      cwd: '.',
    },
    mcp: {
      name: 'inngest',
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'inngest-cli@latest', 'mcp'],
      env: {},
    },
  },
};

export function getRegisteredToolById(toolId) {
  return ToolRegistry[String(toolId || '').trim()] || null;
}

export function getRegisteredToolsForPackages(packageNames = []) {
  const installed = new Set(packageNames.map((name) => String(name || '').trim()).filter(Boolean));
  return Object.values(ToolRegistry).filter((tool) => (
    Array.isArray(tool.packageNames) && tool.packageNames.some((pkg) => installed.has(pkg))
  ));
}
