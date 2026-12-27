/**
 * Spreads a daily allowance over the local day, so a new day does not hand all of it to the night. A tenth opens between
 * midnight and the morning start, the rest evenly up to the next midnight. Nothing is stored: callers compare the runs
 * already counted today, which makes it safe across restarts and replicas. It only holds back work that can wait; the daily
 * caps themselves stay where they are.
 */
import { copenhagenDayStart, dayKey, nextCopenhagenDayStart, resolveCopenhagenLocalInstant } from './time.js';

const NIGHT_SHARE = 0.1;

function dayPoints(at: Date, morning: string) {
  const start = copenhagenDayStart(at).getTime();
  return {
    start,
    morning: resolveCopenhagenLocalInstant(dayKey(at), morning).getTime(),
    end: nextCopenhagenDayStart(at).getTime(),
  };
}

/** How many of `capacity` runs are open at `at`. All of them are by the next local midnight. */
export function releasedBy(capacity: number, at: Date, morning: string): number {
  const day = dayPoints(at, morning);
  const t = at.getTime();
  const share = t < day.morning
    ? NIGHT_SHARE * (t - day.start) / (day.morning - day.start)
    : NIGHT_SHARE + (1 - NIGHT_SHARE) * (t - day.morning) / (day.end - day.morning);
  return Math.round(capacity * share);
}

/** The first moment after `at` when more than `used` runs are open: later today, or else early tomorrow. */
export function nextReleaseAt(capacity: number, used: number, at: Date, morning: string): Date {
  if (used >= capacity) {
    const tomorrow = nextCopenhagenDayStart(at);
    return capacity < 1 ? tomorrow : nextReleaseAt(capacity, 0, tomorrow, morning);
  }
  const day = dayPoints(at, morning);
  const share = (used + 0.5) / capacity;
  const open = share <= NIGHT_SHARE
    ? day.start + (share / NIGHT_SHARE) * (day.morning - day.start)
    : day.morning + ((share - NIGHT_SHARE) / (1 - NIGHT_SHARE)) * (day.end - day.morning);
  // One millisecond past the rounding boundary, so floating point cannot leave it just short.
  return new Date(Math.max(at.getTime(), Math.ceil(open)) + 1);
}
