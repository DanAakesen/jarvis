// An owner gets fresh stores on account change. Only mounted editors subscribe.
export function settingsDraft<T extends object>(empty: T) {
  let value = empty;
  const listeners = new Set<() => void>();
  function set(next: T | ((current: T) => T)) {
    value = typeof next === "function" ? (next as (current:T)=>T)(value) : next;
    for (const notify of listeners) notify();
  }
  return {
    get: () => value,
    set,
    saved(submitted: T) {
      if (value === submitted) set(empty);
    },
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
  };
}
