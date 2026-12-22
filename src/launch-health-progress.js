// A phase label is not liveness. Only a new message from the current server
// generation, consumed once, proves it advanced while HTTP was unavailable.
export function createLaunchHealthProgress() {
  let generation = null;
  let sequence = 0;
  let consumed = 0;
  return {
    reset(owner) { generation = owner; sequence = 0; consumed = 0; },
    observe(owner, message) {
      if (owner !== generation || message?.type !== 'orbit-launch-progress'
        || !String(message.phase || '').startsWith('launch:')) return false;
      sequence += 1;
      return true;
    },
    acknowledge() { consumed = sequence; },
    consume() {
      const advanced = sequence > consumed;
      consumed = sequence;
      return advanced;
    },
  };
}
