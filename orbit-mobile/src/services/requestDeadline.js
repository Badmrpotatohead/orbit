/** Bound browser promises too: some browser APIs never reject when suspended. */
export async function withDeadline(operation, timeoutMs = 15000, message = 'The request timed out. Please retry.', onTimeout) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(new Error(message));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Headers AND body reads have a deadline; receiving headers alone is not completion. */
export async function fetchWithDeadline(input, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  const bounded = (operation) => withDeadline(operation, timeoutMs,
    'The request timed out. Check your connection and retry.', () => controller.abort());
  try {
    const response = await bounded(() => fetch(input, { ...options, signal: controller.signal }));
    return new Proxy(response, {
      get(target, key) {
        if (['json', 'text', 'arrayBuffer', 'blob', 'formData'].includes(key)) {
          return () => bounded(() => target[key]());
        }
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  } finally {
    options.signal?.removeEventListener('abort', abort);
  }
}
