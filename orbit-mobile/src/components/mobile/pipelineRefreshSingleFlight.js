export function createPipelineRefreshSingleFlight(runRequest) {
  let inFlight = null;
  let trailingRequested = false;

  const refresh = (options = {}) => {
    if (inFlight) {
      trailingRequested = true;
      return inFlight;
    }

    const active = Promise.resolve().then(() => runRequest(options));
    inFlight = active;
    const finalize = () => {
      if (inFlight === active) inFlight = null;
      if (trailingRequested) {
        trailingRequested = false;
        void refresh({ fresh: true, trailing: true });
      }
    };
    void active.then(finalize, finalize);
    return active;
  };

  return Object.freeze({
    refresh,
    isInFlight: () => inFlight !== null,
  });
}
