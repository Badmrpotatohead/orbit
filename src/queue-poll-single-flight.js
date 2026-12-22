export function runSingleFlightOperation(registry, key, factory) {
  if (!(registry instanceof Map)) throw new TypeError('single-flight registry must be a Map');
  if (typeof factory !== 'function') throw new TypeError('single-flight factory must be a function');

  const existing = registry.get(key);
  if (existing) return { promise: existing, started: false };

  const promise = Promise.resolve().then(factory);
  registry.set(key, promise);
  const clear = () => {
    if (registry.get(key) === promise) registry.delete(key);
  };
  // Attach both outcomes so a deadline racing this operation never leaves an
  // unhandled rejection after the caller has moved on.
  promise.then(clear, clear);
  return { promise, started: true };
}

/**
 * Report a deadline without surrendering sequential ownership of the operation.
 * The deadline is an observability boundary, not permission to start later work
 * beside an operation that is still running.
 */
export async function awaitAuthoritativeOperation(operationPromise, deadlinePromise, deadlineObserver = null) {
  try {
    return await deadlinePromise;
  } catch (error) {
    if (!String(error?.message || error).startsWith('[deadline]')) throw error;
    deadlineObserver?.(error);
    return await operationPromise;
  }
}
