import { useCallback, useEffect, useMemo, useRef } from "react";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { parseAzure, sampleAzure, validAzure, type Azure, type AzureGroup, type AzurePeriod } from "./azure-bill";

/** A snapshot this young is shown as it is when a page opens. Azure posts cost hourly at best and the server caches it for an hour. */
export const azureMaxAge = 5 * 60_000;
/** While a usage surface stays open, it asks again this often. A hidden window does not. */
export const azureRefresh = 10 * 60_000;

/** The one read behind every Azure cost surface. Home and Usage use the same period and grouping, so they share one request. */
export function useAzureBill(account: string | null, period: AzurePeriod, group: AzureGroup, enabled = true) {
  const sample = useCallback(() => sampleAzure(period, group), [period, group]);
  const valid = useCallback((value: unknown) => validAzure(value, period, group), [period, group]);
  const read = useWorkspaceRead<unknown>(account, "azureBill", { period, groupBy: group }, sample, valid, enabled, azureMaxAge);
  const refresh = useRef(read.refresh);
  refresh.current = read.refresh;
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => { if (!document.hidden) refresh.current(); }, azureRefresh);
    return () => window.clearInterval(timer);
  }, [enabled]);
  const azure = useMemo<Azure | undefined>(() => read.data === undefined ? undefined : parseAzure(read.data), [read.data]);
  return { azure, loading: read.loading, error: read.error, refresh: read.refresh };
}
