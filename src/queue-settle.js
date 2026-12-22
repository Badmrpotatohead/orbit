/**
 * Settle-window tracker for depends_on releases.
 *
 * When a waiting entry is released because its dependencies shipped, we hold it
 * in a brief settle window before the runner is allowed to spawn it. This guards
 * against a race where the previous agent's git operations (index-lock release,
 * fsync) are still in flight when the dependent prompt's git preflight runs.
 *
 * Configured via ORBIT_DEPENDS_ON_SETTLE_MS (default 500). Set to 0 to disable.
 */
export function createDependsOnSettle() {
  const readyAtMap = new Map(); // entry.id → timestamp (ms)

  return {
    /** Record a settle window for this entry. No-op when settleMs === 0. */
    record(id) {
      const ms = +(process.env.ORBIT_DEPENDS_ON_SETTLE_MS ?? 500);
      if (ms > 0) readyAtMap.set(id, Date.now() + ms);
    },

    /**
     * Returns true if the entry is still inside its settle window.
     * Cleans up the map entry once the window has elapsed.
     */
    isSettling(id) {
      const readyAt = readyAtMap.get(id);
      if (readyAt == null) return false;
      if (Date.now() >= readyAt) {
        readyAtMap.delete(id);
        return false;
      }
      return true;
    }
  };
}
