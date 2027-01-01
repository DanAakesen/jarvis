import type { FolderId, HomeFilter } from "./mail-types.ts";

/** The Home Mail widget's views and what each asks the service for. Needs reply is the default. */
export const homeViews = ["Needs reply", "All", "Unread", "Waiting"] as const;
export type HomeView = typeof homeViews[number];
export const homeFilter: Record<HomeView, HomeFilter> = { "Needs reply": "needs_reply", All: "all", Unread: "unread", Waiting: "waiting" };
/** The list each view's rows are scoped to, which decides what opening one marks read. */
export const homeFolder: Record<HomeView, FolderId> = { "Needs reply": "needs_reply", All: "inbox", Unread: "inbox", Waiting: "waiting" };
export const homeCounts = [3, 5, 8] as const;
export const defaultHomeCount = 5;

export const homeCount = (value: unknown): number => homeCounts.find(n => n === value) ?? defaultHomeCount;

/**
 * The conversations the widget lists. The Unread view lists only conversations whose own flag says unread, whatever page held them;
 * `more` says rows were left out or the service has more, so the footer must not claim a total.
 */
export function homeRows<T extends { unread: boolean }>(view: HomeView, items: readonly T[], count: number, nextCursor: string | null): { rows: T[]; more: boolean } {
  const matching = view === "Unread" ? items.filter(t => t.unread) : [...items];
  return { rows: matching.slice(0, count), more: matching.length > count || !!nextCursor };
}

const keyFor = (accountId: string | null) => "jarvis.windows.mail.home." + (accountId ?? "none");
type Store = Pick<Storage, "getItem" | "setItem">;

/** How many conversations the widget lists. It is a setting of this PC, kept per account. */
export function readHomeCount(store: Store, accountId: string | null): number {
  try { return homeCount(Number(store.getItem(keyFor(accountId)))); } catch { return defaultHomeCount; }
}
export function writeHomeCount(store: Store, accountId: string | null, count: number) {
  try { store.setItem(keyFor(accountId), String(homeCount(count))); } catch { /* The choice then lasts for this session. */ }
}

/** The line in the footer. "Needs reply" and "Waiting" are guesses, so the words say so. */
export function homeNote(view: HomeView, shown: number, more: boolean, unread?: number | null) {
  // Gmail's count of unread messages; the rows are conversations and only some of them, so they never stand in for it.
  if (view === "Unread") return typeof unread === "number" ? unread + " unread" : "Unread mail";
  const count = (more ? "At least " : "") + shown;
  if (view === "Needs reply") return count + " may need a reply";
  if (view === "Waiting") return count + " may be waiting on others";
  return count + (shown === 1 && !more ? " conversation" : " conversations");
}
