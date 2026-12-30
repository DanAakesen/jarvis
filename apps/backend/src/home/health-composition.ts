import type sql from 'mssql';
import { createHealthProgress } from '../health/progress/service.js';
import { homeHealthSource } from './health.js';

/** Home's health port as production composes it. A deployment without Health gets no port and reads nothing. */
export function composeHomeHealth(
  config: { healthEnabled?: boolean; auth: { ownerObjectId: string } }, pool: sql.ConnectionPool,
  log: { warn(fields: object, message: string): void }, now?: () => string,
) {
  if (config.healthEnabled !== true) return {};
  const progress = createHealthProgress(pool, config.auth.ownerObjectId, now,
    unavailable => log.warn(unavailable, 'health.home_goal_unavailable'));
  return { health: homeHealthSource({
    read: (query, signal, onUnavailable) => progress.readWithReadableGoals(query, signal, 'readable', onUnavailable),
    weeklyAssessment: progress.weeklyAssessment,
  }) };
}
