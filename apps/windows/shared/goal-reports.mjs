// The same complete server report feeds Settings and the account's encrypted offline copy.
export const targetFields = {
  training: ["gymSessionsPerWeek", "runSessionsPerWeek", "dailySteps"],
  nutrition: ["restingKcal", "deficitKcal", "proteinGrams"],
};

/** @param {"sleep"|"training"|"nutrition"} kind @param {any} report */
export function validGoalReport(kind, report) {
  if (!report?.targets || report.stale || Array.isArray(report.targets)) return false;
  if (kind === "sleep") {
    const hours = report.targets.sleepHours;
    return hours === null || typeof hours === "number" && hours >= 0 && hours <= 24;
  }
  return targetFields[kind].every(field => {
    const value = report.targets[field], range = report.bounds?.[field];
    return Number.isFinite(range?.min) && Number.isFinite(range.max) && range.min <= range.max &&
      (value === null || Number.isSafeInteger(value) && value >= range.min && value <= range.max);
  });
}

/** @param {any} report @param {Record<string,number|null>} changes */
export const confirmsTargets = (report, changes) =>
  Object.entries(changes).every(([field, value]) => report.targets[field] === value);

/** After a lost receipt, verify once without resending the edit or substituting an offline copy.
 * @param {{workspace:(op:string,input:Record<string,unknown>)=>Promise<any>}} api
 * @param {"training"|"nutrition"} kind @param {Record<string,number|null>} changes @param {()=>boolean} active */
export async function saveTargets(api, kind, changes, active) {
  try {
    return await api.workspace(kind === "training" ? "saveTrainingTargets" : "saveNutritionTargets", changes);
  } catch (error) {
    if (!active() || /HTTP 4\d\d/.test(String(error))) throw error;
    const verified = await api.workspace(kind + "Targets", { fresh: true }).catch(() => null);
    if (!validGoalReport(kind, verified) || !confirmsTargets(verified, changes)) throw error;
    return verified;
  }
}
