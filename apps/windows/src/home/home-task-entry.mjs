// State and serialized submission queue for the Home Tasks widget's inline quick-add entry.
// Pure JS so it can be unit-tested directly without a browser window.

export const MAX_TASK_TITLE = 400;

/**
 * @typedef {"All" | "Work" | "Personal"} Scope
 * @typedef {"Work" | "Personal"} ConcreteScope
 * @typedef {"header" | "empty"} EntryTrigger
 * @typedef {{ id: number, title: string, scope: ConcreteScope, error: string }} FailedEntry
 * @typedef {{
 *   open: boolean,
 *   value: string,
 *   trigger: EntryTrigger | null,
 *   pendingCount: number,
 *   error: string,
 *   failed: FailedEntry[],
 * }} HomeTaskEntryState
 * @typedef {{ ok: true, queued?: boolean } | { ok: false, error: string, stale?: boolean }} CreateTaskResult
 * @typedef {{ title: string, scope: ConcreteScope, dueAt: string | null }} CreateTaskRequest
 */

/**
 * Resolves the concrete task scope matching Home's existing task creation default:
 * use the widget's scope when it is Work or Personal; when the widget is on All,
 * fall back to the library's scope (defaulting to Personal when All).
 * @param {Scope} widgetScope
 * @param {Scope} libraryScope
 * @returns {ConcreteScope}
 */
export function resolveHomeTaskScope(widgetScope, libraryScope) {
  const picked = widgetScope && widgetScope !== "All" ? widgetScope : libraryScope;
  return picked === "Work" ? "Work" : "Personal";
}

/**
 * Concise single-line placeholder matching the Tasks page "Add a task" pattern.
 * @param {Scope} widgetScope
 * @returns {string}
 */
export function homeTaskPlaceholder(widgetScope) {
  if (widgetScope === "Work") return "Add a work task";
  if (widgetScope === "Personal") return "Add a personal task";
  return "Add a task";
}

/**
 * Creates a controller managing the Home Tasks inline entry:
 * - Immediate typing during pending saves (input clears synchronously on submit)
 * - Double-submit prevention (synchronous draft read + clear before async dispatch)
 * - Serialized FIFO create queue so rapid sequential entries never race or get dropped
 * - Failure preservation: restores failed text into the input when empty, or keeps it
 *   in `failed` with Retry/Dismiss when the user has already started typing the next task
 * - No silent writes on blur; Escape/close resets without submitting
 *
 * @param {{
 *   createTask: (request: CreateTaskRequest) => Promise<CreateTaskResult>,
 *   onChange?: (state: HomeTaskEntryState) => void,
 * }} options
 */
export function createHomeTaskEntryController({ createTask, onChange }) {
  /** @type {HomeTaskEntryState} */
  let state = {
    open: false,
    value: "",
    trigger: null,
    pendingCount: 0,
    error: "",
    failed: [],
  };
  /** @type {Array<{ id: number, title: string, scope: ConcreteScope, dueAt: string | null }>} */
  const queue = [];
  let draining = false;
  let disposed = false;
  let seq = 0;

  function emit() {
    if (disposed) return;
    state = { ...state, failed: [...state.failed] };
    onChange?.(state);
  }

  /** @returns {HomeTaskEntryState} */
  function getState() {
    return state;
  }

  /** @param {EntryTrigger} trigger */
  function openFrom(trigger) {
    if (disposed) return;
    if (!state.open) {
      state = { ...state, open: true, trigger };
      emit();
    }
  }

  /** @param {string} next */
  function setValue(next) {
    if (disposed) return;
    const bounded = String(next ?? "").slice(0, MAX_TASK_TITLE);
    if (bounded === state.value) return;
    state = { ...state, value: bounded };
    emit();
  }

  /**
   * Synchronously claims the current input text and enqueues one create request.
   * Returns true if a task was enqueued, false for empty/whitespace input.
   * @param {{ widgetScope: Scope, libraryScope: Scope, dueAt?: string | null }} context
   * @returns {boolean}
   */
  function submit({ widgetScope, libraryScope, dueAt = null }) {
    if (disposed) return false;
    const title = state.value.trim().slice(0, MAX_TASK_TITLE);
    if (!title) return false;
    const scope = resolveHomeTaskScope(widgetScope, libraryScope);
    queue.push({ id: ++seq, title, scope, dueAt });
    // Clear synchronously so rapid double-Enter or button double-click cannot submit twice,
    // and so the user can immediately type the next task while this one saves.
    state = {
      ...state,
      value: "",
      error: "",
      pendingCount: state.pendingCount + 1,
    };
    emit();
    void drain();
    return true;
  }

  /** @param {number} id @returns {boolean} */
  function retryFailed(id) {
    if (disposed) return false;
    const index = state.failed.findIndex(item => item.id === id);
    if (index < 0) return false;
    const item = state.failed[index];
    const remaining = state.failed.filter(entry => entry.id !== id);
    queue.push({ id: ++seq, title: item.title, scope: item.scope, dueAt: null });
    state = {
      ...state,
      failed: remaining,
      pendingCount: state.pendingCount + 1,
    };
    emit();
    void drain();
    return true;
  }

  /** @param {number} id */
  function dismissFailed(id) {
    if (disposed) return;
    const remaining = state.failed.filter(entry => entry.id !== id);
    if (remaining.length === state.failed.length) return;
    state = { ...state, failed: remaining };
    emit();
  }

  /**
   * Closes the inline entry without submitting uncommitted text.
   * Returns the original trigger so the caller can restore keyboard focus.
   * @returns {EntryTrigger | null}
   */
  function close() {
    const returnTo = state.trigger;
    if (disposed) return returnTo;
    state = {
      ...state,
      open: false,
      value: "",
      trigger: null,
      error: "",
      failed: [],
    };
    emit();
    return returnTo;
  }

  /** Closes only when idle and empty (used when entering Edit Home mode). */
  function closeIfIdleEmpty() {
    if (disposed || !state.open) return;
    if (!state.value.trim() && !state.error && state.failed.length === 0) {
      close();
    }
  }

  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (queue.length > 0 && !disposed) {
        const item = queue.shift();
        if (!item) break;
        /** @type {CreateTaskResult} */
        let result;
        try {
          result = await createTask({
            title: item.title,
            scope: item.scope,
            dueAt: item.dueAt,
          });
        } catch (err) {
          result = {
            ok: false,
            error: err instanceof Error ? err.message : "Could not create the task.",
          };
        }
        if (disposed) return;
        const pendingCount = Math.max(0, state.pendingCount - 1);
        if (result.ok || result.stale) {
          state = { ...state, pendingCount };
          emit();
          continue;
        }
        const message = result.error || "Could not create the task.";
        if (state.value.trim() === "") {
          // Restore failed text directly into the input so the user can edit or press Enter to retry.
          state = {
            ...state,
            open: true,
            value: item.title,
            error: message,
            pendingCount,
          };
        } else {
          // Preserve both the user's new typing in `value` and the failed task separately.
          state = {
            ...state,
            open: true,
            failed: [
              ...state.failed,
              { id: item.id, title: item.title, scope: item.scope, error: message },
            ],
            pendingCount,
          };
        }
        emit();
      }
    } finally {
      draining = false;
    }
  }

  function dispose() {
    disposed = true;
    queue.length = 0;
  }

  return {
    getState,
    openFrom,
    setValue,
    submit,
    retryFailed,
    dismissFailed,
    close,
    closeIfIdleEmpty,
    dispose,
  };
}
