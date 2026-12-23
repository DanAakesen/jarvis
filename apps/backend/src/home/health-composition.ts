import type sql from 'mssql';
import { createHealthProgress } from '../health/progress/service.js';
import { homeHealthSource } from './health.js';

/** Home's health port as production composes it. A deployment without Health gets no port and reads nothing. */
export function composeHomeHealth(
  config: { healthEnabled?: boolean; auth: { ownerObjectId: string } }, pool: sql.ConnectionPool, now?: () => string,
) {
  if (config.healthEnabled !== true) return {};
  const progress = createHealthProgress(pool, config.auth.ownerObjectId, now);
  return { health: homeHealthSource({ read: progress.readWithReadableGoals, weeklyAssessment: progress.weeklyAssessment }) };
}
