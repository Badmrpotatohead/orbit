export function createMcpToolRegistry(categories) {
  const handlers = new Map();
  for (const category of categories) {
    if (!category || typeof category.execute !== 'function') throw new TypeError('MCP tool category requires an execute function.');
    for (const toolName of category.toolNames || []) {
      if (handlers.has(toolName)) throw new Error(`Duplicate MCP tool handler: ${toolName}`);
      handlers.set(toolName, category);
    }
  }
  return Object.freeze({
    categoryFor(toolName) {
      return handlers.get(toolName)?.category || null;
    },
    has(toolName) {
      return handlers.has(toolName);
    },
    execute(toolName, args, context) {
      const category = handlers.get(toolName);
      if (!category) return undefined;
      return category.execute(toolName, args, context);
    },
  });
}
