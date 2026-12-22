const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export async function waitForProjectOperationAgentRegistration(activeCodeProcesses, {
  queueRowId,
  slug,
  timeoutMilliseconds = 60_000,
  pollMilliseconds = 50,
} = {}) {
  const find = () => [...activeCodeProcesses.entries()].find(([, entry]) => (
    entry?.queueRowId === queueRowId && entry?.slug === slug
  )) || null;
  const immediate = find();
  if (immediate) return immediate;

  const deadline = Date.now() + Math.max(0, Number(timeoutMilliseconds) || 0);
  while (Date.now() < deadline) {
    await delay(Math.max(1, Number(pollMilliseconds) || 50));
    const found = find();
    if (found) return found;
  }
  return null;
}
