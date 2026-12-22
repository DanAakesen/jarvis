/* GitHub usage for the owner, as the Usage page reads it from GET /usage/github.

   One rule shapes this file: the only money Windows shows for GitHub is the billable usage after discounts ("billedUsd").
   The gross compute value, the included allowances and the server's allowance note are never copied out of the answer, so no
   chart, tooltip, accessible name or hidden text can show them. A missing net figure is unknown; it is never drawn as zero
   and never worked out from anything else. */

export type GitHubUsage = {
  /** UTC month of the figures, "yyyy-MM". */
  month: string;
  plan: string | null;
  premium: { used: number; daily: { date: string; count: number }[] } | null;
  actions: { minutes: number; byRunner: { runner: string; minutes: number }[] } | null;
  storageGb: number | null;
  /** After discounts, subscriptions not included. Null when GitHub did not report it. */
  billedUsd: number | null;
  fetchedAt: string;
  stale: boolean;
  refreshError: string | null;
};
export type GitHubGone = { state: "not_connected" | "unavailable"; reason: string; checkedAt: string | null };
export type GitHubPart = { state: "ok"; usage: GitHubUsage } | GitHubGone | { state: "unknown" } | { state: "missing" } | { state: "invalid" };

/** A read this old is shown as old. */
export const oldAfter = 30 * 60_000;
/** A read this young is used as it is when the page opens; Refresh always asks. */
export const readLifetime = 15 * 60_000;
/** After a failed read the page does not ask again by itself for this long. */
export const failureCooldown = 5 * 60_000;

const object = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const amount = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
/** Text from the server that could carry a currency figure is cut at that figure, so no amount but the billable one is ever shown. */
export const scrub = (value: unknown, max = 200) => typeof value === "string"
  ? value.replace(/(?:US\$|USD|[$€£])\s?\d[\d,]*(?:\.\d+)?/gi, "").replace(/\s{2,}/g, " ").trim().slice(0, max) : "";

function parseUsage(body: Record<string, unknown>): GitHubUsage | null {
  const month = typeof body.month === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(body.month) ? body.month : null;
  if (!month) return null;
  const premium = object(body.premiumRequests), actions = object(body.actionsMinutes), storage = object(body.storage);
  const daily = Array.isArray(premium?.daily) ? premium.daily.flatMap(row => {
    const item = object(row), count = amount(item?.count);
    return item && typeof item.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(item.date) && count !== null ? [{ date: item.date, count }] : [];
  }).slice(0, 62) : [];
  const byRunner = Array.isArray(actions?.byRunner) ? actions.byRunner.flatMap(row => {
    const item = object(row), minutes = amount(item?.minutes), runner = scrub(item?.runner, 60);
    return item && runner && minutes !== null ? [{ runner, minutes }] : [];
  }).slice(0, 24) : [];
  const used = amount(premium?.used), minutes = amount(actions?.used);
  return {
    month, plan: scrub(body.plan, 40) || null,
    premium: used === null ? null : { used, daily },
    actions: minutes === null ? null : { minutes, byRunner },
    storageGb: amount(storage?.averageGb),
    billedUsd: amount(body.billedUsd),
    fetchedAt: typeof body.fetchedAt === "string" ? body.fetchedAt : "",
    stale: body.stale === true,
    refreshError: scrub(body.refreshError) || null,
  };
}

/** The server's answer as the page can use it. Unknown statuses are shown as such, never as a figure. */
export function parseGitHubPart(raw: unknown): GitHubPart {
  const body = object(raw);
  if (!body) return { state: "invalid" };
  const refused = object(body.refused);
  if (refused) return [404, 405, 501].includes(refused.status as number) ? { state: "missing" } : { state: "invalid" };
  if (body.status === "ok") { const usage = parseUsage(body); return usage ? { state: "ok", usage } : { state: "invalid" }; }
  if (body.status === "not_connected" || body.status === "unavailable")
    return { state: body.status, reason: scrub(body.reason), checkedAt: typeof body.checkedAt === "string" ? body.checkedAt : null };
  return typeof body.status === "string" ? { state: "unknown" } : { state: "invalid" };
}

/** The UTC month an instant falls in. GitHub bills in UTC, so a month ends at 00:00 UTC whatever the clock of this PC says. */
export const monthKey = (now: number) => new Date(now).toISOString().slice(0, 7);
export const isCurrentMonth = (usage: Pick<GitHubUsage, "month">, now: number) => usage.month === monthKey(now);
/** First day of the month after `month`, as "yyyy-MM-dd". */
export const resetsOn = (month: string) => {
  const [year, number] = month.split("-").map(Number);
  return new Date(Date.UTC(year, number, 1)).toISOString().slice(0, 10);
};
export const resetLabel = (month: string) => new Date(resetsOn(month) + "T00:00:00Z").toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short" });
export const monthName = (month: string) => new Date(month + "-15T12:00:00Z").toLocaleDateString("en-GB", { timeZone: "UTC", month: "long", year: "numeric" });

export function readAge(usage: GitHubUsage, now: number) {
  const at = Date.parse(usage.fetchedAt);
  return Number.isNaN(at) ? null : now - at;
}
/** Old: the server says so, the read time is unreadable, or it is more than half an hour ago. */
export const isOld = (usage: GitHubUsage, now: number) => usage.stale || readAge(usage, now) === null || (readAge(usage, now) as number) > oldAfter;
export const oldNote = (usage: GitHubUsage, now: number) => usage.stale && usage.refreshError ? "Old: the last refresh failed (" + usage.refreshError + ")" : isOld(usage, now) ? "Old: may be out of date." : null;

export const billable = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
export const units = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
export const decimals = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

/** The Usage view a ui-navigation route opens, or null when the route is not a Usage view. */
export function usageViewForRoute(route: unknown): "github" | "azure" | null {
  return route === "usage/github" ? "github" : route === "usage/azure" ? "azure" : null;
}

export type Snapshot = {
  /** The last good figures of this account, whichever month they are for. */
  held: GitHubUsage | null;
  /** The latest answer that was not a figure, shown when nothing current is held. */
  gone: GitHubPart | null;
  error: string | null;
  loading: boolean;
};
export type View =
  | { kind: "figure"; usage: GitHubUsage; failed: string | null }
  | { kind: "gone"; part: Exclude<GitHubPart, { state: "ok" }> }
  | { kind: "error"; message: string }
  | { kind: "loading" };

/** What the page draws. Figures of a finished UTC month are never drawn: the page waits for the new month's read or shows why it failed. */
export function present(snapshot: Snapshot, now: number): View {
  if (snapshot.held && isCurrentMonth(snapshot.held, now)) return { kind: "figure", usage: snapshot.held, failed: snapshot.error };
  if (snapshot.gone && snapshot.gone.state !== "ok") return { kind: "gone", part: snapshot.gone };
  if (snapshot.error && !snapshot.loading) return { kind: "error", message: snapshot.error };
  return { kind: "loading" };
}

export type GitHubLoad = () => Promise<unknown>;

/** One account's GitHub usage, read on demand. A reader belongs to one account: `dispose` makes every answer still on its way a no-op,
    so a late answer for a signed-out account can never reach the next one. */
export class GitHubUsageReader {
  private snapshot: Snapshot = { held: null, gone: null, error: null, loading: false };
  private listeners = new Set<() => void>();
  private inflight = false;
  private disposed = false;
  private failedAt: number | null = null;
  private load: GitHubLoad;
  private clock: () => number;
  constructor(load: GitHubLoad, clock: () => number = () => Date.now()) { this.load = load; this.clock = clock; }

  readonly get = () => this.snapshot;
  readonly subscribe = (listen: () => void) => { this.listeners.add(listen); return () => { this.listeners.delete(listen); }; };
  dispose() { this.disposed = true; this.listeners.clear(); }

  private set(next: Partial<Snapshot>) {
    this.snapshot = { ...this.snapshot, ...next };
    for (const listen of [...this.listeners]) listen();
  }

  /** Asks the server when the held read is old, none is held, or `force` says so. A failed read is not repeated by itself within five minutes. */
  async refresh(force = false, again = true): Promise<void> {
    if (this.disposed || this.inflight) return;
    const now = this.clock(), { held } = this.snapshot;
    if (!force) {
      if (held && isCurrentMonth(held, now) && !isOld(held, now) && (readAge(held, now) as number) < readLifetime) return;
      if (this.failedAt !== null && now - this.failedAt < failureCooldown) return;
    }
    this.inflight = true;
    this.set({ loading: true });
    let part: GitHubPart | null = null, failure = "";
    try { part = parseGitHubPart(await this.load()); }
    catch (error) { failure = scrub(error instanceof Error ? error.message : "") || "GitHub usage could not be read."; }
    this.inflight = false;
    if (this.disposed) return;
    const at = this.clock();
    if (part === null) return this.fail(failure, at);
    if (part.state === "ok") {
      if (isCurrentMonth(part.usage, at)) { this.failedAt = null; return this.set({ held: part.usage, gone: null, error: null, loading: false }); }
      // An answer for a month that has ended is never stored. Ask once more; if it is still that month, the read has failed.
      this.set({ loading: false });
      if (again) return this.refresh(true, false);
      return this.fail("GitHub still answered with figures for another month.", at);
    }
    if (part.state === "invalid") return this.fail("GitHub usage came back in a shape this version cannot read.", at);
    const reason = part.state === "unknown" ? "GitHub usage answered in a state this version does not know yet." : part.state === "missing" ? "" : part.reason;
    // A last good read of this month stays, marked old with the reason, when the new read finds GitHub unreachable or unreadable.
    if ((part.state === "unavailable" || part.state === "unknown") && held && isCurrentMonth(held, at)) {
      this.failedAt = at;
      return this.set({ held: { ...held, stale: true, refreshError: reason || "GitHub did not answer." }, gone: null, error: null, loading: false });
    }
    this.failedAt = at;
    this.set({ held: null, gone: part, error: null, loading: false });
  }

  /** Called on a timer: when the held figures are for a month that has ended, read again. */
  rollover() {
    const { held } = this.snapshot;
    if (held && !isCurrentMonth(held, this.clock())) { this.set({}); void this.refresh(false); }
  }

  private fail(message: string, at: number) {
    this.failedAt = at;
    this.set({ error: message, loading: false });
  }
}

let current: { account: string; reader: GitHubUsageReader } | null = null;
/** The reader of the signed-in account. Moving to another account, or none, drops the old reader and everything it held. */
export function readerFor(account: string | null, load: GitHubLoad): GitHubUsageReader | null {
  if (current && current.account !== account) { current.reader.dispose(); current = null; }
  if (!account) return null;
  if (!current) current = { account, reader: new GitHubUsageReader(load) };
  return current.reader;
}
export function forgetGitHubUsage() { current?.reader.dispose(); current = null; }
