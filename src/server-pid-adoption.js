export function isOtherLiveOrbitServer(existing, {
  currentPid = process.pid,
  isAlive,
} = {}) {
  const existingPid = Number(existing?.pid);
  if (!Number.isSafeInteger(existingPid) || existingPid <= 0) return false;
  if (existingPid === Number(currentPid)) return false;
  return typeof isAlive === 'function' && isAlive(existingPid);
}
