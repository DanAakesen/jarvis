// The Azure Cost Management bill of rg-jarvis as `GET /usage/azure` returns it, read once and shared by Home and Usage.
// Fields added after the first release (subscription, scope, basis, partial, delayed, breakdown) may be missing on an older
// server: they are then "not reported", never zero.
export const azurePeriods = ["current_month", "last_month", "7d", "30d", "90d"] as const;
export type AzurePeriod = typeof azurePeriods[number];
export const azureGroups = ["service", "resource", "meter"] as const;
export type AzureGroup = typeof azureGroups[number];
export const defaultAzurePeriod: AzurePeriod = "current_month";
export const azurePeriodName: Record<AzurePeriod, string> = { current_month: "This month", last_month: "Last month", "7d": "7 days", "30d": "30 days", "90d": "90 days" };
export const azurePeriodShort: Record<AzurePeriod, string> = { current_month: "This month", last_month: "Last month", "7d": "7 d", "30d": "30 d", "90d": "90 d" };
export const azureGroupName: Record<AzureGroup, string> = { service: "Service", resource: "Resource", meter: "Meter" };
export const isAzurePeriod = (value: unknown): value is AzurePeriod => azurePeriods.includes(value as AzurePeriod);

export const categoryKeys = ["infrastructure", "models", "voice", "factory", "shared", "unclassified"] as const;
export type CategoryKey = typeof categoryKeys[number];
export const categoryName: Record<CategoryKey, string> = { infrastructure: "Infrastructure", models: "Models", voice: "Voice", factory: "Factory", shared: "Shared", unclassified: "Unclassified" };
/** Chart colour slot of each category and of the nth series; "Other" and unclassified take the neutral slot 6. */
export const categorySlot: Record<CategoryKey, number> = { infrastructure: 1, models: 2, voice: 3, factory: 5, shared: 4, unclassified: 6 };
export const seriesSlot = (index: number, name: string) => name === "Other" || index > 4 ? 6 : [1, 2, 3, 5, 4][index];

export type Gone = { state: "unavailable" | "not_connected"; reason: string; checkedAt: string };
/** previousCost is null when the server did not give a comparison; it is never filled in with zero. */
export type Group = { name: string; cost: number; previousCost: number | null };
export type Day = { date: string; complete: boolean; total: number; costs: number[] };
export type Category = { key: CategoryKey; name: string; cost: number };
export type Breakdown =
  // The breakdown is read on its own, so its freshness is its own and can differ from the bill's.
  | { state: "ok"; categories: Category[]; sum: number; gap: number; reconciles: boolean; fetchedAt: string | null; stale: boolean; refreshError: string | null }
  | { state: "missing" }
  | { state: "mismatch" | "invalid"; reason: string }
  | Gone;
export type Bill = {
  state: "ok"; fetchedAt: string; stale: boolean; refreshError: string | null;
  currency: string | null; from: string; to: string; days: number; billedThrough: string | null; total: number;
  /** Null total and per-group comparison when the server says none is available (previousAvailable false) or sent none. */
  previous: { from: string; to: string; total: number } | null;
  previousAvailable: boolean | null;
  groups: Group[]; groupCount: number; series: string[]; daily: Day[];
  scope: string | null; basis: string | null; partial: boolean | null; delayed: boolean | null; breakdown: Breakdown;
  /** Whether the days add up to the total, within the rounding of whole cents per day. */
  dailyGap: number;
};
export type Subscription =
  | { state: "ok"; fetchedAt: string; stale: boolean; refreshError: string | null; from: string; to: string; currency: string | null; total: number; billedThrough: string | null; partial: boolean; delayed: boolean }
  | { state: "missing" } | { state: "invalid"; reason: string } | Gone;
/** Without a forecast the budget and what is billed stay complete; the reason is shown, never a zero. */
export type Forecast = { state: "ok"; total: number; reachedOn: string | null } | { state: "missing"; reason: string };
export type BudgetAlert = "none" | "forecast_over" | "threshold_reached" | "over_budget";
/** The monthly budget: always the current month, whatever period the bill is read for, with its own read time and freshness. */
export type Budget =
  | { state: "ok"; fetchedAt: string; stale: boolean; refreshError: string | null; month: string; currency: string; amount: number; spent: number; billedThrough: string | null; alertPercents: number[]; alert: BudgetAlert | null; forecast: Forecast }
  | { state: "missing" } | { state: "invalid"; reason: string } | Gone;
export type Azure = { period: AzurePeriod; group: AzureGroup; timeZone: string; today: string; bill: Bill | Gone; subscription: Subscription; budget: Budget };

type Raw = Record<string, unknown>;
const object = (value: unknown): value is Raw => !!value && typeof value === "object" && !Array.isArray(value);
const date = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value));
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const flag = (value: unknown) => typeof value === "boolean" ? value : null;
const bad = (what: string): never => { throw new Error("Jarvis returned an incomplete Azure cost report (" + what + ")."); };

function gone(part: Raw): Gone | null {
  if (part.status !== "unavailable" && part.status !== "not_connected") return null;
  return { state: part.status, reason: typeof part.reason === "string" ? part.reason : "", checkedAt: typeof part.checkedAt === "string" ? part.checkedAt : "" };
}
function fresh(part: Raw) {
  if (typeof part.fetchedAt !== "string" || !Number.isFinite(Date.parse(part.fetchedAt))) bad("fetchedAt");
  return { fetchedAt: part.fetchedAt as string, stale: part.stale === true, refreshError: typeof part.refreshError === "string" && part.refreshError ? part.refreshError : null };
}

function breakdown(raw: unknown, bill: Pick<Bill, "currency" | "from" | "to" | "total">): Breakdown {
  if (raw === undefined || raw === null) return { state: "missing" };
  if (!object(raw)) return { state: "invalid", reason: "The breakdown in this response was incomplete." };
  const missing = gone(raw);
  if (missing) return missing;
  const list = raw.categories, invalid: Breakdown = { state: "invalid", reason: "The breakdown in this response was incomplete." };
  if (raw.status !== "ok" || !Array.isArray(list)) return invalid;
  const seen = new Set<string>(), categories: Category[] = [];
  for (const item of list) {
    if (!object(item) || !categoryKeys.includes(item.key as CategoryKey) || !finite(item.cost) || seen.has(item.key as string)) return invalid;
    seen.add(item.key as string);
    categories.push({ key: item.key as CategoryKey, name: categoryName[item.key as CategoryKey], cost: item.cost });
  }
  categories.sort((a, b) => categoryKeys.indexOf(a.key) - categoryKeys.indexOf(b.key));
  // A breakdown of another range or currency is not a part of this total.
  if (raw.from !== bill.from || raw.to !== bill.to || (raw.currency ?? null) !== bill.currency)
    return { state: "mismatch", reason: "The breakdown covers a different range or currency than the total." };
  const sum = categories.reduce((total, c) => total + c.cost, 0), gap = bill.total - sum;
  const read = typeof raw.fetchedAt === "string" && Number.isFinite(Date.parse(raw.fetchedAt)) ? raw.fetchedAt : null;
  return {
    state: "ok", categories, sum, gap, reconciles: Math.abs(gap) <= 0.01 + 0.005 * categories.length,
    fetchedAt: read, stale: raw.stale === true, refreshError: typeof raw.refreshError === "string" && raw.refreshError ? raw.refreshError : null,
  };
}

function parseBill(part: Raw): Bill | Gone {
  const missing = gone(part);
  if (missing) return missing;
  if (part.status !== "ok") return bad("bill status");
  const { fetchedAt, stale, refreshError } = fresh(part);
  const currency = part.currency === null || typeof part.currency === "string" ? part.currency as string | null : bad("currency");
  if (!date(part.from) || !date(part.to) || part.from > part.to || !finite(part.total)) bad("range or total");
  if (part.billedThrough !== null && part.billedThrough !== undefined && !date(part.billedThrough)) bad("billedThrough");
  const series = Array.isArray(part.series) && part.series.every(name => typeof name === "string") ? part.series as string[] : bad("series");
  const previousAvailable = flag(part.previousAvailable);
  // previousAvailable false means every comparison figure is to be ignored, whatever else the response carries.
  const previous = previousAvailable !== false && object(part.previous) && date(part.previous.from) && date(part.previous.to) && finite(part.previous.total)
    ? { from: part.previous.from, to: part.previous.to, total: part.previous.total } : null;
  const groups = Array.isArray(part.groups) && part.groups.every(g => object(g) && typeof g.name === "string" && finite(g.cost))
    ? (part.groups as Raw[]).map(g => ({ name: g.name as string, cost: g.cost as number, previousCost: previous && finite(g.previousCost) ? g.previousCost : null })) : bad("groups");
  const daily = Array.isArray(part.daily) && part.daily.every(d => object(d) && date(d.date) && typeof d.complete === "boolean" && finite(d.total) && Array.isArray(d.costs) && d.costs.length === series.length && d.costs.every(finite))
    ? (part.daily as unknown as Day[]).map(d => ({ date: d.date, complete: d.complete, total: d.total, costs: [...d.costs] })) : bad("daily");
  const head = { currency, from: part.from as string, to: part.to as string, total: part.total as number };
  const days = Number.isSafeInteger(part.days) ? part.days as number : daily.length;
  return {
    state: "ok", fetchedAt, stale, refreshError, ...head, days,
    billedThrough: typeof part.billedThrough === "string" ? part.billedThrough : null, previous, previousAvailable,
    groups, groupCount: Number.isSafeInteger(part.groupCount) ? Math.max(part.groupCount as number, groups.length) : groups.length, series, daily,
    scope: typeof part.scope === "string" ? part.scope : null, basis: typeof part.basis === "string" ? part.basis : null,
    partial: flag(part.partial), delayed: flag(part.delayed), breakdown: breakdown(part.breakdown, head),
    dailyGap: head.total - daily.reduce((total, d) => total + d.total, 0),
  };
}

function parseSubscription(raw: unknown): Subscription {
  if (raw === undefined || raw === null) return { state: "missing" };
  if (!object(raw)) return { state: "invalid", reason: "The subscription total in this response was incomplete." };
  const missing = gone(raw);
  if (missing) return missing;
  if (raw.status !== "ok" || !date(raw.from) || !date(raw.to) || raw.from > raw.to || !finite(raw.total) || typeof raw.fetchedAt !== "string" || !Number.isFinite(Date.parse(raw.fetchedAt)) ||
    !(raw.currency === null || typeof raw.currency === "string") || !(raw.billedThrough === null || date(raw.billedThrough)))
    return { state: "invalid", reason: "The subscription total in this response was incomplete." };
  return { state: "ok", ...fresh(raw), from: raw.from, to: raw.to, currency: raw.currency as string | null, total: raw.total, billedThrough: raw.billedThrough as string | null, partial: raw.partial === true, delayed: raw.delayed === true };
}

function parseForecast(raw: unknown): Forecast {
  if (object(raw) && raw.status === "ok" && finite(raw.total) && (raw.reachedOn === null || raw.reachedOn === undefined || date(raw.reachedOn)))
    return { state: "ok", total: raw.total, reachedOn: typeof raw.reachedOn === "string" ? raw.reachedOn : null };
  return { state: "missing", reason: object(raw) && typeof raw.reason === "string" ? raw.reason : "" };
}
const budgetAlerts: BudgetAlert[] = ["none", "forecast_over", "threshold_reached", "over_budget"];
function parseBudget(raw: unknown): Budget {
  if (raw === undefined || raw === null) return { state: "missing" };
  const invalid: Budget = { state: "invalid", reason: "The budget in this response was incomplete." };
  if (!object(raw)) return invalid;
  const missing = gone(raw);
  if (missing) return missing;
  if (raw.status !== "ok" || typeof raw.month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(raw.month) || typeof raw.currency !== "string" || !raw.currency || !finite(raw.amount) || raw.amount <= 0 || !finite(raw.spent) ||
    typeof raw.fetchedAt !== "string" || !Number.isFinite(Date.parse(raw.fetchedAt)) || !(raw.billedThrough === null || raw.billedThrough === undefined || date(raw.billedThrough)))
    return invalid;
  const percents = Array.isArray(raw.alertPercents) ? raw.alertPercents.filter(finite) : [];
  return { state: "ok", ...fresh(raw), month: raw.month, currency: raw.currency, amount: raw.amount, spent: raw.spent, billedThrough: typeof raw.billedThrough === "string" ? raw.billedThrough : null,
    alertPercents: percents, alert: budgetAlerts.includes(raw.alert as BudgetAlert) ? raw.alert as BudgetAlert : null, forecast: parseForecast(raw.forecast) };
}

/** Reads a response. Throws when what every server sends is malformed; the newer parts degrade on their own. */
export function parseAzure(raw: unknown): Azure {
  if (!object(raw) || !isAzurePeriod(raw.period) || !azureGroups.includes(raw.groupBy as AzureGroup) || !object(raw.bill)) bad("shape");
  const body = raw as Raw;
  return {
    period: body.period as AzurePeriod, group: body.groupBy as AzureGroup, timeZone: typeof body.timeZone === "string" ? body.timeZone : "UTC",
    today: typeof body.today === "string" ? body.today : "", bill: parseBill(body.bill as Raw), subscription: parseSubscription(body.subscription), budget: parseBudget(body.budget),
  };
}

/** The read is accepted only for the period and grouping that were asked for. */
export function validAzure(raw: unknown, period: AzurePeriod, group: AzureGroup) {
  try { const view = parseAzure(raw); return view.period === period && view.group === group; } catch { return false; }
}

const day = (value: string) => new Date(value + "T12:00:00Z");
export const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const short = (value: string, year = false) => day(value).toLocaleDateString(undefined, { timeZone: "UTC", day: "numeric", month: "short", year: year ? "numeric" : undefined });
/** "1 Dec – 15 Dec", or with years when the range crosses one. */
export function rangeLabel(from: string, to: string) {
  const years = from.slice(0, 4) !== to.slice(0, 4);
  return from === to ? short(from, years) : short(from, years) + " – " + short(to, years);
}
export const dayLabel = (value: string) => day(value).toLocaleDateString(undefined, { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });
export const dayTick = (value: string) => short(value);

/** Why a day's figure is not final. Days Azure has not posted draw no bar, so the reader never takes them for zero spend. */
export function dayState(bill: Bill, d: Day): "posted" | "posting" | "pending" {
  if (d.complete) return "posted";
  return bill.billedThrough !== null && d.date <= bill.billedThrough ? "posting" : "pending";
}
export const dayNote = (state: ReturnType<typeof dayState>) => state === "posted" ? "" : state === "posting" ? "still posting" : "not yet reported";

/** The headline's comparison, labelled with the range it compares to. */
export function comparison(bill: Bill) {
  const previous = bill.previous;
  if (!previous || bill.previousAvailable === false || bill.currency === null) return null;
  const change = previous.total > 0 ? (bill.total - previous.total) / previous.total : null;
  return { range: rangeLabel(previous.from, previous.to), total: previous.total, change };
}

/** Whether the group table has a previous column. It has none when there is no valid comparison, instead of a column of zeros. */
export const hasGroupComparison = (bill: Bill) => comparison(bill) !== null && bill.groups.some(g => g.previousCost !== null);

/** A part's share of a total, in whole percent. Without a positive total there is no share to state, so null, not 0. */
export const shareOf = (part: number, total: number) => total > 0 && part >= 0 && part <= total + 0.005 ? Math.round(100 * part / total) : null;
export const sharePercent = (part: number, total: number) => { const value = shareOf(part, total); return value === null ? "–" : value + "%"; };

/** Credits (negative amounts) the bill nets off, so a reader can tell a net total from a total of charges. */
export function credits(bill: Bill) {
  const days = bill.daily.filter(d => d.costs.some(cost => cost < 0)).length;
  const categories = bill.breakdown.state === "ok" ? bill.breakdown.categories.filter(c => c.cost < 0).length : 0;
  return { days, categories, groups: bill.groups.filter(g => g.cost < 0).length, amount: bill.groups.reduce((sum, g) => g.cost < 0 ? sum + g.cost : sum, 0) };
}
export const hasCredits = (bill: Bill) => { const c = credits(bill); return c.days + c.groups + c.categories > 0; };

/** Complete days only: average and peak must not count a day that is still posting or not yet reported. */
export function dayStats(bill: Bill) {
  const posted = bill.daily.filter(d => d.complete);
  const sum = posted.reduce((total, d) => total + d.total, 0);
  const peak = posted.reduce<Day | null>((best, d) => !best || d.total > best.total ? d : best, null);
  return { posted: posted.length, average: posted.length ? sum / posted.length : null, peak };
}

/** The bill has cost rows in its currency. A period with none is "no cost recorded", not 0.00. */
export const hasCost = (bill: Bill) => bill.currency !== null;
/** Notes the reader needs next to the figures, in order of weight. */
export function billNotes(bill: Bill) {
  const notes: string[] = [];
  if (hasCredits(bill)) notes.push("Credits lower this total. The chart draws negative amounts below the axis, and a share shows only where the amount fits inside the net total.");
  if (Math.abs(bill.dailyGap) > 0.01 + 0.005 * bill.daily.length) notes.push("The days add up to " + bill.daily.reduce((total, d) => total + d.total, 0).toFixed(2) + ", not the total.");
  return notes;
}

/** What the budget's alert state says in words. An unknown state says nothing rather than guessing. */
export function budgetAlertNote(budget: Extract<Budget, { state: "ok" }>) {
  const percents = budget.alertPercents.length ? " (alerts at " + budget.alertPercents.map(p => p + "%").join(", ") + ")" : "";
  if (budget.alert === "over_budget") return "Over the budget" + percents + ".";
  if (budget.alert === "threshold_reached") return "An alert threshold has been reached" + percents + ".";
  if (budget.alert === "forecast_over") return "Azure forecasts the month to end over the budget" + percents + ".";
  return null;
}
/** The forecast row. A missing forecast is stated as missing, never as zero, and never hides the billed figure. */
export function forecastNote(forecast: Forecast, currency: string, amount: number) {
  if (forecast.state === "missing") return "No forecast" + (forecast.reason ? ": " + forecast.reason : " yet");
  const text = "Forecast " + money.format(forecast.total) + " " + currency;
  return forecast.reachedOn ? text + ", reaching the budget on " + short(forecast.reachedOn) : forecast.total > amount ? text : text + ", within the budget";
}
/** Share of the budget billed so far, in whole percent. It can pass 100, and the meter clamps it. */
export const budgetUsed = (budget: Extract<Budget, { state: "ok" }>) => budget.amount > 0 ? Math.round(100 * budget.spent / budget.amount) : null;
export const monthLabel = (month: string) => new Date(month + "-15T12:00:00Z").toLocaleDateString(undefined, { timeZone: "UTC", month: "long", year: "numeric" });

/** A synthetic response for the browser preview, where no server answers. Shaped like the real one. */
export function sampleAzure(period: AzurePeriod, group: AzureGroup, now = new Date()): unknown {
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const utc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const first = period === "current_month" ? Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) : period === "last_month" ? Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1) : utc - (parseInt(period) - 1) * 86_400_000;
  const last = period === "last_month" ? Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0) : utc;
  const names = group === "service" ? ["Compute", "Storage", "Networking", "Databases"] : group === "resource" ? ["app-backend", "db-main", "storage-main", "gateway"] : ["Compute hours", "Transactions", "Data transfer", "Reads"];
  const daily: Day[] = [];
  for (let at = first; at <= last; at += 86_400_000) {
    const costs = names.map((_, i) => Math.round((4 - i + (at / 86_400_000) % 3) * 100) / 100);
    daily.push({ date: iso(at), complete: at < utc, total: Math.round(costs.reduce((s, c) => s + c, 0) * 100) / 100, costs });
  }
  const total = Math.round(daily.reduce((s, d) => s + d.total, 0) * 100) / 100;
  const stamp = now.toISOString();
  return {
    period, groupBy: group, timeZone: "UTC", today: iso(utc),
    bill: { status: "ok", fetchedAt: stamp, stale: false, currency: "USD", from: iso(first), to: iso(last), days: daily.length, billedThrough: iso(utc - 86_400_000), total,
      previousAvailable: true, previous: { from: iso(first - daily.length * 86_400_000), to: iso(first - 86_400_000), total: Math.round(total * 0.9 * 100) / 100 },
      groups: names.map((name, i) => ({ name, cost: Math.round(daily.reduce((s, d) => s + d.costs[i], 0) * 100) / 100 })), groupCount: names.length, series: names, daily,
      scope: "rg-jarvis", basis: "ActualCost", partial: false, delayed: false },
    subscription: { status: "ok", fetchedAt: stamp, stale: false, from: iso(first), to: iso(last), currency: "USD", total: Math.round((total + 3.11) * 100) / 100, billedThrough: iso(utc - 86_400_000), partial: false, delayed: false },
    budget: { status: "ok", fetchedAt: stamp, stale: false, month: iso(utc).slice(0, 7), currency: "USD", amount: 600, spent: 465.77, billedThrough: iso(utc - 86_400_000), alertPercents: [80, 100], alert: "forecast_over",
      forecast: { status: "ok", total: 640.2, reachedOn: null } },
  };
}
