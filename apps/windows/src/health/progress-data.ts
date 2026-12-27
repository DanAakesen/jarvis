import type { HealthProgress, HealthWeeklyAssessment } from "@jarvis/contracts";
import { addDays } from "../home/home-data.mjs";
import { useHealth, useReport, useStored, reportKey, type Stored } from "./health-read";
import { sampleProgress, sampleWeekly } from "./progress-sample";

/** The server's request, as the workspace operation takes it. */
export type ProgressQuery = { period: HealthProgress["period"]; date?: string };

export const progressReport = (value: HealthProgress) => !!value && Array.isArray(value.days) && !!value.summaries && !!value.training?.current && !!value.todayBudget?.kcal && !!value.todayBurn;
const weeklyReport = (value: HealthWeeklyAssessment) => !!value && Array.isArray(value.facts) && Array.isArray(value.missing) && !!value.current && !!value.previous;

/** The server's progress for one period. Only today's periods keep a local copy, so stepping through days stores nothing. */
export function useHealthProgress(query: ProgressQuery): Stored<HealthProgress> {
  const { account, today } = useHealth();
  const valid = (value: HealthProgress) => progressReport(value) && value.period === query.period &&
    value.today === today && value.date === (query.date ?? today) && Array.isArray(value.training.current.sessions);
  return useStored<HealthProgress>(reportKey(account, "healthProgress", { period: query.period, date: query.date ?? today }, today), async () => {
    const api = window.jarvisWindow;
    if (api && !account) throw new Error("Sign in to load your health data.");
    const data = api ? await api.workspace<HealthProgress>("healthProgress", { ...query, fresh: true }) : sampleProgress(query, today);
    if (!valid(data)) throw new Error("Jarvis returned an incomplete report. Refresh to try again.");
    return data;
  }, query.date ? undefined : { slot: "healthProgress." + query.period, valid });
}

/** The last seven full days against the seven before them; the selected period never changes it. */
export const useWeeklyAssessment = () => {
  const { today } = useHealth();
  return useReport<HealthWeeklyAssessment>("healthWeekly", {}, () => sampleWeekly(today), value => weeklyReport(value) && value.current.to === addDays(today, -1));
};
