import { useSyncExternalStore } from "react";
import { defaultAzurePeriod, type AzurePeriod } from "./azure-bill.ts";

// One period for every usage surface of this window: Home's Usage widget and the Usage page follow it together.
// It is a choice, not data: it is not kept across a restart, so each start opens on the month to date.
let current: AzurePeriod = defaultAzurePeriod;
const listeners = new Set<() => void>();
export const usagePeriod = () => current;
export function setUsagePeriod(period: AzurePeriod) {
  if (period === current) return;
  current = period;
  for (const listen of [...listeners]) listen();
}
export const subscribeUsagePeriod = (listen: () => void) => { listeners.add(listen); return () => { listeners.delete(listen); }; };
export const useUsagePeriod = () => useSyncExternalStore(subscribeUsagePeriod, usagePeriod, () => defaultAzurePeriod);
