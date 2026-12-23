import type { CountedWorkoutCategory } from './workout-type.js';

export const workoutMatchWindow = 2 * 60 * 60 * 1000;

export interface MatchableWorkout {
  readonly category: CountedWorkoutCategory | null;
  readonly startedMs: number | null;
}

/**
 * Link each synced workout, in order, to the nearest unused logged workout of the same counted category
 * that started within two hours. One-to-one; unclassified or untimed workouts are never linked.
 */
export function matchWorkouts<S extends MatchableWorkout, L extends MatchableWorkout>(synced: readonly S[], logged: readonly L[]): Map<S, L> {
  const buckets = new Map<number, L[]>();
  for (const item of logged) {
    if (!item.category || item.startedMs === null) continue;
    const bucket = Math.floor(item.startedMs / workoutMatchWindow);
    const group = buckets.get(bucket) ?? [];
    group.push(item);
    buckets.set(bucket, group);
  }
  const used = new Set<L>();
  const matches = new Map<S, L>();
  for (const item of synced) {
    if (!item.category || item.startedMs === null) continue;
    const bucket = Math.floor(item.startedMs / workoutMatchWindow);
    let nearest: L | undefined;
    let distance = Number.POSITIVE_INFINITY;
    for (const key of [bucket - 1, bucket, bucket + 1]) {
      for (const candidate of buckets.get(key) ?? []) {
        const delta = Math.abs(candidate.startedMs! - item.startedMs);
        if (!used.has(candidate) && candidate.category === item.category && delta < workoutMatchWindow && delta < distance) {
          nearest = candidate;
          distance = delta;
        }
      }
    }
    if (nearest) {
      used.add(nearest);
      matches.set(item, nearest);
    }
  }
  return matches;
}
