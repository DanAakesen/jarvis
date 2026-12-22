// A Realtime or Live call books its usage when it ends, so a report read before the end no longer describes the account.
// The count lives outside React because the call is owned by the app shell and the reports by whichever page is open.
let ended = 0;
const listeners = new Set<() => void>();

/** How many calls have ended in this session. A report read at a lower count predates the latest call. */
export const callEnds = () => ended;

/** Call this once when a Realtime or Live call has ended, by End or by the line closing. */
export function callEnded() {
  ended += 1;
  listeners.forEach(listener => listener());
}

/** Runs when a call ends. Returns the way to stop listening. */
export function onCallEnd(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
