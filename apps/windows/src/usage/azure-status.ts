import type { Azure, Bill } from "./azure-bill.ts";

/** The parts of the Azure view that keep their last good read when a refresh fails. `request` is this page's own failed read, which leaves everything shown at its last good snapshot. */
export type StalePart = "request" | "bill" | "categories" | "subscription" | "budget";
export type Stale = { part: StalePart; error: string | null; readAt: string | null };

const partName: Record<StalePart, string> = { request: "Azure", bill: "the bill", categories: "the category split", subscription: "the subscription total", budget: "the monthly budget" };

/** What is showing an old read because a refresh failed. Posting lag (partial or delayed) is how Azure normally reports cost and never counts as a failure. */
export function staleParts(azure: Azure | undefined, requestError?: string): Stale[] {
  if (!azure) return [];
  const bill = azure.bill.state === "ok" ? azure.bill : undefined;
  if (requestError) return [{ part: "request", error: requestError, readAt: bill?.fetchedAt ?? null }];
  const found: Stale[] = [];
  if (bill?.stale) found.push({ part: "bill", error: bill.refreshError, readAt: bill.fetchedAt });
  if (bill?.breakdown.state === "ok" && bill.breakdown.stale) found.push({ part: "categories", error: bill.breakdown.refreshError, readAt: bill.breakdown.fetchedAt });
  if (azure.subscription.state === "ok" && azure.subscription.stale) found.push({ part: "subscription", error: azure.subscription.refreshError, readAt: azure.subscription.fetchedAt });
  if (azure.budget.state === "ok" && azure.budget.stale) found.push({ part: "budget", error: azure.budget.refreshError, readAt: azure.budget.fetchedAt });
  return found;
}

/** What every part shows in its own "read" line when its last refresh failed, so each source keeps its own state without a row of its own. */
export const staleMark = "couldn't refresh";

/** Normal posting lag. Shown next to the figure and in the status details, never as a failure. */
export const postingNote = {
  partial: "Partial: Azure has not finished posting this period, so the total can still grow.",
  delayed: "Delayed: Azure is posting cost later than usual, so the latest days can be missing.",
};
export function postingFlags(item: { partial: boolean | null; delayed: boolean | null }) {
  return (["partial", "delayed"] as const).filter(flag => item[flag]);
}

/** The compact status in the page header. The status comes first, so a narrow header cuts the billed-through date before it cuts the state. */
export function chipText(bill: Bill | undefined, stale: boolean, time: (value: string) => string, day: (value: string) => string) {
  const flags: string[] = [...(stale ? ["stale"] : []), ...(bill ? postingFlags(bill) : [])];
  return ["Azure", ...flags, ...(bill ? ["read " + time(bill.fetchedAt), bill.billedThrough ? "billed through " + day(bill.billedThrough) : "nothing billed yet"] : [])].join(" · ");
}

const list = (names: string[]) => names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1];

/** The one sentence for every failing part together. */
export function failureMessage(parts: readonly Stale[]) {
  const names = parts.some(p => p.part === "request") ? ["Azure"] : parts.map(p => partName[p.part]);
  return list(names).replace(/^./, c => c.toUpperCase()) + " could not refresh just now. Showing the last successful read.";
}

/** One part's line in the status details: what failed, why and which read is on screen. `time` formats a read time. */
export function staleLine(item: Stale, time: (value: string) => string) {
  return partName[item.part].replace(/^./, c => c.toUpperCase()) + " could not refresh" + (item.error ? ": " + item.error : "") + (item.readAt ? ". Showing the read from " + time(item.readAt) : "") + ".";
}

/**
 * Decides whether the failing parts need a new notice and remembers them. A notice is due only when a part fails that was not failing at the last look, so a failure that
 * persists across polling and redraws is told once, a part that recovers while another still fails stays quiet, and a later failure of a recovered part is told again.
 * Call it only when no read is in flight: the page's own error is cleared while a read runs, and that must not count as a recovery.
 */
export function announce(told: Map<string, readonly StalePart[]>, account: string, parts: readonly Stale[]): "notify" | "clear" | "none" {
  const before = told.get(account) ?? [], now = parts.map(p => p.part);
  if (now.length) told.set(account, now); else told.delete(account);
  if (!now.length) return before.length ? "clear" : "none";
  return now.some(part => !before.includes(part)) ? "notify" : "none";
}
