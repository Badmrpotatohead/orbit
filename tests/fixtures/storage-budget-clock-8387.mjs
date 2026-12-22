// Deterministically spend the existing 2000 ms child budget after one vacuum
// iteration, so the real scheduler must request multiple real child slices.
const actualNow = performance.now.bind(performance);
let elapsed = 0;
Object.defineProperty(globalThis, 'performance', {
  value: { now: () => {
    // Driver statement instrumentation also reads performance.now(). Charge
    // only the vacuum owner's direct budget checks, regardless of driver cost.
    if (new Error().stack.split('\n')[2]?.includes('at compactQueueAtIdle ')) elapsed += 1000;
    return actualNow() + elapsed;
  } },
});
