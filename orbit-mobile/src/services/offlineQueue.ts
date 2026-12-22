// Offline action queue — persists Pipeline mutations (approve / cancel / retry /
// edit / follow-up) to localStorage while the device is offline, then replays
// them in order the moment connectivity returns. Pipeline.tsx enqueues actions
// when navigator.onLine is false and calls flush() on the window 'online' event.

import { api } from './api';

export type OfflineActionKind = 'approve' | 'cancel' | 'unqueue' | 'retry' | 'edit' | 'queue';

export interface OfflineAction {
  id: string;
  kind: OfflineActionKind;
  project: string;
  entryId?: string;
  content?: string;
  baseContent?: string;
  label: string;
  createdAt: number;
}

const STORAGE_KEY = 'orbit-offline-queue-v1';
const CHANGE_EVENT = 'orbit:offline-queue-changed';

function load(): OfflineAction[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as OfflineAction[]) : [];
  } catch {
    return [];
  }
}

function persist(actions: OfflineAction[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(actions));
  } catch {
    /* storage unavailable / quota exceeded — best effort */
  }
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
}

function genId(): string {
  return `off-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function replay(action: OfflineAction): Promise<void> {
  switch (action.kind) {
    case 'approve':
      // Approval is signed live with this phone's passkey against a fresh challenge.
      throw new Error('Offline approvals are never replayed. Open the prompt and approve it with your fingerprint while online.');
    case 'cancel':
      await api.cancelEntry(action.project, { id: action.entryId ?? '' });
      return;
    case 'unqueue':
      await api.unqueueEntry(action.project, { id: action.entryId ?? '' });
      return;
    case 'retry':
      await api.retryEntry(action.entryId ?? '');
      return;
    case 'edit':
      await api.editPromptContent(
        action.project,
        { id: action.entryId ?? '' },
        action.content ?? '',
        action.baseContent ?? action.content ?? '',
      );
      return;
    case 'queue':
      await api.queuePrompt(action.project, action.content ?? '');
      return;
  }
}

export interface FlushResult {
  flushed: number;
  dropped: number;
  remaining: number;
}

export const offlineQueue = {
  getAll(): OfflineAction[] {
    return load();
  },

  count(): number {
    return load().length;
  },

  enqueue(action: Omit<OfflineAction, 'id' | 'createdAt'>): OfflineAction {
    const full: OfflineAction = { ...action, id: genId(), createdAt: Date.now() };
    const actions = load();
    actions.push(full);
    persist(actions);
    return full;
  },

  clear(): void {
    persist([]);
  },

  // Subscribe to queue-size changes (enqueue / flush / clear). Returns an
  // unsubscribe function.
  subscribe(fn: () => void): () => void {
    const handler = () => fn();
    window.addEventListener(CHANGE_EVENT, handler);
    return () => window.removeEventListener(CHANGE_EVENT, handler);
  },

  // Replay every queued action in order. Successful actions are removed.
  // A server rejection (4xx — entry already gone, etc.) drops the action to
  // avoid an infinite retry loop. If the network drops again mid-flush, the
  // remaining actions are preserved in order for the next online window.
  async flush(): Promise<FlushResult> {
    const actions = load();
    if (actions.length === 0) return { flushed: 0, dropped: 0, remaining: 0 };

    const keep: OfflineAction[] = [];
    let flushed = 0;
    let dropped = 0;

    for (const action of actions) {
      if (!navigator.onLine) {
        keep.push(action);
        continue;
      }
      try {
        await replay(action);
        flushed++;
      } catch {
        if (!navigator.onLine) {
          keep.push(action);
        } else {
          dropped++;
        }
      }
    }

    persist(keep);
    return { flushed, dropped, remaining: keep.length };
  },
};
