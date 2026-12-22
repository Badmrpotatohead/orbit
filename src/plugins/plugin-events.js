// src/plugins/plugin-events.js
// Internal plugin event bus (Prompt #2056).
//
// A minimal EventEmitter-style dispatcher used to fan Orbit's internal
// lifecycle events out to loaded plugins. Every handler invocation is wrapped
// in try/catch, and any promise returned by an async handler has a .catch()
// attached — so a misbehaving plugin handler can never kill the bus and an
// async throw can never escape as an unhandled rejection.

const _handlers = new Map(); // event name -> Set<handler>

function _log(msg) {
  try { console.log(`[plugin-events] ${msg}`); } catch { /* ignore */ }
}

export const pluginEvents = {
  /**
   * Register a handler for an event. Silently ignores bad arguments.
   */
  on(event, handler) {
    if (typeof event !== 'string' || typeof handler !== 'function') {
      _log(`ignored invalid on() registration for '${event}'`);
      return;
    }
    if (!_handlers.has(event)) _handlers.set(event, new Set());
    _handlers.get(event).add(handler);
  },

  /**
   * Remove a previously registered handler.
   */
  off(event, handler) {
    const set = _handlers.get(event);
    if (set) set.delete(handler);
  },

  /**
   * Fire an event to all registered handlers. Synchronous throws are caught
   * and logged; rejected promises from async handlers are caught and logged.
   * A handler failure never affects sibling handlers or the caller.
   */
  emit(event, payload) {
    const set = _handlers.get(event);
    if (!set || set.size === 0) return;
    // Snapshot so a handler that mutates registrations mid-emit can't break us.
    for (const handler of [...set]) {
      try {
        const result = handler(payload);
        if (result && typeof result.then === 'function') {
          result.catch(err =>
            _log(`async handler for '${event}' rejected: ${err && err.message || err}`));
        }
      } catch (err) {
        _log(`handler for '${event}' threw: ${err && err.message || err}`);
      }
    }
  },

  /**
   * Test/inspection helper — number of handlers registered for an event.
   */
  handlerCount(event) {
    const set = _handlers.get(event);
    return set ? set.size : 0;
  },
};

export default pluginEvents;
