// Bounded renderer resource ownership. Classic-script UMD keeps the registry
// available to the dashboard and to deterministic Node tests.
(function installRendererLifecycleRegistry(root, factory) {
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.OrbitRendererLifecycleRegistry = api;
})(typeof globalThis !== 'undefined' ? globalThis : window, function createRendererLifecycleRegistry(root) {
  'use strict';

  const RESOURCE_TYPES = Object.freeze([
    'dom-root', 'detached-node', 'listener', 'mutation-observer',
    'resize-observer', 'intersection-observer', 'performance-observer',
    'interval', 'timeout', 'animation-frame', 'event-source', 'worker',
    'message-port', 'document', 'frame', 'terminal', 'terminal-addon',
    'cached-panel-tree', 'subscription',
  ]);
  const RESOURCE_TYPE_SET = new Set(RESOURCE_TYPES);
  const owners = new Map();
  const disposedHistory = [];
  const HISTORY_LIMIT = 256;
  let nextResourceId = 1;

  const now = () => {
    try { return Number(root.performance?.now?.()) || 0; } catch { return 0; }
  };

  function ownerId(value) {
    const id = String(value || '').trim();
    if (!id) throw new TypeError('renderer lifecycle owner is required');
    return id;
  }

  function resourceType(value) {
    const type = String(value || '').trim();
    if (!RESOURCE_TYPE_SET.has(type)) throw new TypeError(`unsupported renderer lifecycle resource type: ${type}`);
    return type;
  }

  function weak(value) {
    if ((typeof value === 'object' && value !== null) || typeof value === 'function') {
      return typeof WeakRef === 'function' ? new WeakRef(value) : null;
    }
    return null;
  }

  function ensureOwner(value, meta = {}) {
    const id = ownerId(value);
    let record = owners.get(id);
    if (!record) {
      record = {
        id,
        meta: Object.freeze({ ...meta }),
        state: 'active',
        createdMono: now(),
        resources: new Map(),
        singletonKeys: new Map(),
      };
      owners.set(id, record);
    }
    return record;
  }

  function genericDispose(entry) {
    const resource = entry.ref?.deref?.();
    const target = entry.targetRef?.deref?.();
    const handler = entry.handlerRef?.deref?.();
    try {
      if (entry.type === 'listener' && target && handler) {
        target.removeEventListener(entry.eventType, handler, entry.eventOptions);
      } else if (entry.type === 'subscription' && target && handler && typeof target.delete === 'function') {
        target.delete(handler);
      } else if (entry.type === 'interval') {
        root.clearInterval?.(entry.handle);
      } else if (entry.type === 'timeout') {
        root.clearTimeout?.(entry.handle);
      } else if (entry.type === 'animation-frame') {
        root.cancelAnimationFrame?.(entry.handle);
      } else if (entry.type === 'event-source') {
        resource?.close?.();
      } else if (entry.type === 'worker') {
        resource?.terminate?.();
      } else if (entry.type === 'message-port') {
        resource?.close?.();
      } else if (entry.type.endsWith('-observer')) {
        resource?.disconnect?.();
      } else if (entry.type === 'terminal' || entry.type === 'terminal-addon') {
        resource?.dispose?.();
      }
    } catch {
      return false;
    }
    return true;
  }

  function register(owner, type, resource, options = {}) {
    const record = ensureOwner(owner, options.ownerMeta);
    const normalizedType = resourceType(type);
    const singletonKey = options.singletonKey ? `${normalizedType}:${String(options.singletonKey)}` : '';
    if (singletonKey && record.singletonKeys.has(singletonKey)) {
      return record.singletonKeys.get(singletonKey);
    }
    const token = Object.freeze({ owner: record.id, id: nextResourceId++ });
    const entry = {
      token,
      type: normalizedType,
      label: String(options.label || ''),
      shared: options.shared === true,
      createdMono: now(),
      ref: weak(resource),
      handle: options.handle,
      targetRef: weak(options.target),
      handlerRef: weak(options.handler),
      eventType: options.eventType,
      eventOptions: options.eventOptions,
      suspendMethod: String(options.suspendMethod || ''),
      resumeMethod: String(options.resumeMethod || ''),
      singletonKey,
    };
    record.resources.set(token.id, entry);
    if (singletonKey) record.singletonKeys.set(singletonKey, token);
    return token;
  }

  function release(token, options = {}) {
    if (!token) return false;
    const record = owners.get(String(token.owner || ''));
    const entry = record?.resources.get(Number(token.id));
    if (!entry) return false;
    if (options.dispose === true) genericDispose(entry);
    record.resources.delete(entry.token.id);
    if (entry.singletonKey) record.singletonKeys.delete(entry.singletonKey);
    return true;
  }

  function listen(owner, target, eventType, handler, options) {
    let token = null;
    const boundHandler = options?.once
      ? function lifecycleOnceListener(...args) {
          if (token) release(token);
          return handler.apply(this, args);
        }
      : handler;
    target.addEventListener(eventType, boundHandler, options);
    token = register(owner, 'listener', boundHandler, {
      target, handler: boundHandler, eventType, eventOptions: options,
      label: eventType,
    });
    return token;
  }

  function observe(owner, type, observer, options = {}) {
    return register(owner, type, observer, options);
  }

  function timeout(owner, callback, delay, options = {}) {
    let token = null;
    const wrapped = (...args) => {
      if (token) release(token);
      callback(...args);
    };
    const handle = root.setTimeout(wrapped, delay);
    token = register(owner, 'timeout', null, { ...options, handle });
    return token;
  }

  function interval(owner, callback, delay, options = {}) {
    const handle = root.setInterval(callback, delay);
    return register(owner, 'interval', null, { ...options, handle });
  }

  function animationFrame(owner, callback, options = {}) {
    let token = null;
    const wrapped = (frameTime) => {
      if (token) release(token);
      callback(frameTime);
    };
    const handle = root.requestAnimationFrame(wrapped);
    token = register(owner, 'animation-frame', null, { ...options, handle });
    return token;
  }

  function callOwnerMethod(record, methodName) {
    for (const entry of record.resources.values()) {
      const resource = entry.ref?.deref?.();
      const method = entry[methodName];
      if (resource && method && typeof resource[method] === 'function') {
        try { resource[method](); } catch {}
      }
    }
  }

  function suspend(owner) {
    const record = owners.get(ownerId(owner));
    if (!record || record.state === 'disposed') return false;
    callOwnerMethod(record, 'suspendMethod');
    record.state = 'suspended';
    return true;
  }

  function resume(owner) {
    const record = owners.get(ownerId(owner));
    if (!record || record.state === 'disposed') return false;
    callOwnerMethod(record, 'resumeMethod');
    record.state = 'active';
    return true;
  }

  function dispose(owner, options = {}) {
    const id = ownerId(owner);
    const record = owners.get(id);
    if (!record) return { owner: id, disposed: 0, remaining: 0 };
    let disposed = 0;
    for (const entry of [...record.resources.values()]) {
      if (entry.shared && options.includeShared !== true) continue;
      if (options.alreadyDisposed !== true) genericDispose(entry);
      record.resources.delete(entry.token.id);
      if (entry.singletonKey) record.singletonKeys.delete(entry.singletonKey);
      disposed += 1;
    }
    const remaining = record.resources.size;
    if (remaining === 0) {
      record.state = 'disposed';
      const summary = Object.freeze({
        owner: id,
        disposed,
        remaining,
        createdMono: record.createdMono,
        disposedMono: now(),
        meta: record.meta,
      });
      disposedHistory.push(summary);
      while (disposedHistory.length > HISTORY_LIMIT) disposedHistory.shift();
      owners.delete(id);
      return summary;
    }
    return { owner: id, disposed, remaining };
  }

  function countsForEntries(entries) {
    const counts = Object.fromEntries(RESOURCE_TYPES.map((type) => [type, 0]));
    let attachedNodes = 0;
    let retainedDetachedNodes = 0;
    for (const entry of entries) {
      const resource = entry.ref?.deref?.();
      if (entry.ref && !resource) continue;
      counts[entry.type] += 1;
      if ((entry.type === 'dom-root' || entry.type === 'cached-panel-tree') && resource?.nodeType === 1) {
        const size = 1 + Number(resource.querySelectorAll?.('*')?.length || 0);
        if (resource.isConnected) attachedNodes += size;
        else retainedDetachedNodes += size;
      } else if (entry.type === 'detached-node' && resource && resource.isConnected === false) {
        retainedDetachedNodes += 1 + Number(resource.querySelectorAll?.('*')?.length || 0);
      }
    }
    return { counts, attachedNodes, retainedDetachedNodes };
  }

  function snapshot() {
    const ownerReports = [];
    const totals = Object.fromEntries(RESOURCE_TYPES.map((type) => [type, 0]));
    let attachedNodes = 0;
    let retainedDetachedNodes = 0;
    for (const record of owners.values()) {
      const measured = countsForEntries(record.resources.values());
      for (const type of RESOURCE_TYPES) totals[type] += measured.counts[type];
      attachedNodes += measured.attachedNodes;
      retainedDetachedNodes += measured.retainedDetachedNodes;
      ownerReports.push(Object.freeze({
        owner: record.id,
        state: record.state,
        meta: record.meta,
        counts: Object.freeze(measured.counts),
        attachedNodes: measured.attachedNodes,
        retainedDetachedNodes: measured.retainedDetachedNodes,
        liveResources: Object.values(measured.counts).reduce((sum, value) => sum + value, 0),
      }));
    }
    return Object.freeze({
      owners: Object.freeze(ownerReports),
      totals: Object.freeze(totals),
      attachedNodes,
      retainedDetachedNodes,
      disposedOwners: Object.freeze(disposedHistory.slice()),
    });
  }

  function assertOwnerZero(owner, options = {}) {
    const record = owners.get(ownerId(owner));
    if (!record) return true;
    return [...record.resources.values()].every((entry) => entry.shared && options.allowShared === true);
  }

  function resetForTests() {
    for (const id of [...owners.keys()]) dispose(id, { includeShared: true });
    owners.clear();
    disposedHistory.length = 0;
  }

  if (root.document) {
    register('renderer:document', 'document', root.document, {
      label: 'dashboard', singletonKey: 'dashboard', shared: true,
    });
  }

  return Object.freeze({
    RESOURCE_TYPES,
    ensureOwner,
    register,
    release,
    listen,
    observe,
    timeout,
    interval,
    animationFrame,
    suspend,
    resume,
    dispose,
    snapshot,
    assertOwnerZero,
    resetForTests,
  });
});
