// ============================================================
// Orbit Glossary — modal navigation history (Subtask B)
// ============================================================
//
// Tracks the user's traversal through the glossary modal so the
// modal can offer browser-like back/forward navigation across
// visited terms, plus a breadcrumb. Per spec:
//
//   "Browser-like back/forward navigation within modal"
//   "Breadcrumb of path traversed (e.g., Cursor → VS Code → Electron)"
//
// Pure state machine — no DOM. The UI layer drives this with
// push() when the user clicks a related term, back() / forward()
// when they hit the nav arrows.

export class ModalHistory {
  constructor() {
    /** @type {string[]} ordered slugs of visited entries */
    this._stack = [];
    /** @type {number} index in _stack of the current entry */
    this._cursor = -1;
  }

  /** Push a new entry on top of history. Truncates any forward stack. */
  push(slug) {
    if (typeof slug !== 'string' || !slug) return;
    // No-op if pushing the same slug we're already on.
    if (this._cursor >= 0 && this._stack[this._cursor] === slug) return;
    // Truncate forward history if we navigated back then push something new.
    if (this._cursor < this._stack.length - 1) {
      this._stack = this._stack.slice(0, this._cursor + 1);
    }
    this._stack.push(slug);
    this._cursor = this._stack.length - 1;
  }

  /** Replace the current entry without growing history. Used on initial open. */
  replace(slug) {
    if (typeof slug !== 'string' || !slug) return;
    if (this._cursor < 0) {
      this._stack = [slug];
      this._cursor = 0;
    } else {
      this._stack[this._cursor] = slug;
    }
  }

  back() {
    if (!this.canGoBack()) return null;
    this._cursor -= 1;
    return this._stack[this._cursor];
  }

  forward() {
    if (!this.canGoForward()) return null;
    this._cursor += 1;
    return this._stack[this._cursor];
  }

  canGoBack() {
    return this._cursor > 0;
  }

  canGoForward() {
    return this._cursor < this._stack.length - 1;
  }

  current() {
    if (this._cursor < 0) return null;
    return this._stack[this._cursor];
  }

  /** Slug list from history root to current cursor (inclusive). */
  breadcrumb() {
    if (this._cursor < 0) return [];
    return this._stack.slice(0, this._cursor + 1);
  }

  /** Number of entries currently in history (forward + backward). */
  size() {
    return this._stack.length;
  }

  /** Reset history. Used when modal is fully closed and reopened. */
  clear() {
    this._stack = [];
    this._cursor = -1;
  }
}
