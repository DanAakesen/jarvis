/** GPT-Live 1.2 voice usage as `GET /usage` reports it in the optional `liveUsage` key (contract: packages/contracts live-usage.fixtures.json).
    It stays apart from `entries`: nothing here is priced, added to a total or compared with an Azure figure. The parser is local on purpose, because the pinned contracts predate the type. */
export type LiveClosure = "confirmed" | "unconfirmed";
export type LiveCall = {
  jarvisSessionId: string; epoch: number | null; startedAt: string; endedAt: string | null;
  elapsedSeconds: number | null; providerSeconds: number | null; providerSecondsFinal: boolean; closure: LiveClosure;
};
export type LiveCost = { status: "measured" | "estimated" | "unverified"; usd: number | null; dkk: number | null };
export type LiveUsage = {
  model: string; calls: number; providerSeconds: number | null; unreportedCalls: number; elapsedSeconds: number | null; cost: LiveCost;
  unconfirmedCalls: number; mayStillBeCharging: boolean; recent: LiveCall[];
};
/** Absent is not zero: the key is missing when no Live call started in the period and from servers that predate it, so the two cannot be told apart. `unavailable` is different: the server's Live read failed, so the figures are unknown. */
export type LiveUsageView = { state: "absent" } | { state: "unavailable" } | { state: "unreadable"; reason: string } | ({ state: "ok" } & LiveUsage);

/** The server sends at most the 20 newest calls; the totals count every call. */
export const liveRecentLimit = 20;

const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const seconds = (v: unknown): v is number | null => v === null || typeof v === "number" && Number.isFinite(v) && v >= 0;
const amount = (v: unknown): v is number | null => v === null || typeof v === "number" && Number.isFinite(v) && v >= 0;
const moment = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));

function readCall(raw: unknown): LiveCall | null {
  if (!object(raw)) return null;
  const { jarvisSessionId, epoch, startedAt, endedAt, elapsedSeconds, providerSeconds, providerSecondsFinal, closure } = raw;
  if (typeof jarvisSessionId !== "string" || !(epoch === null || count(epoch)) || !moment(startedAt) || !(endedAt === null || moment(endedAt)) ||
    !seconds(elapsedSeconds) || !seconds(providerSeconds) || typeof providerSecondsFinal !== "boolean" || closure !== "confirmed" && closure !== "unconfirmed") return null;
  return { jarvisSessionId, epoch, startedAt, endedAt, elapsedSeconds, providerSeconds, providerSecondsFinal, closure };
}

/** Reads `liveUsage` from a usage report, with the report's `liveUsageUnavailable`. A key that is missing is `absent`; `liveUsageUnavailable: true` without `liveUsage` is `unavailable` (the server's Live read failed); one that is not understood is `unreadable`, so nothing is guessed and the rest of the report is unaffected. */
export function parseLiveUsage(raw: unknown, unavailable?: unknown): LiveUsageView {
  const bad = (reason: string): LiveUsageView => ({ state: "unreadable", reason });
  if (unavailable !== undefined && unavailable !== null) {
    // The contract sends the flag only as true and never beside liveUsage.
    if (unavailable !== true) return bad("the unavailable flag is not true");
    return raw === undefined || raw === null ? { state: "unavailable" } : bad("figures came with the unavailable flag");
  }
  if (raw === undefined || raw === null) return { state: "absent" };
  if (!object(raw)) return bad("it is not an object");
  const { model, calls, providerSeconds, unreportedCalls, elapsedSeconds, cost, unconfirmedCalls, mayStillBeCharging, recent } = raw;
  if (typeof model !== "string" || !model) return bad("no model");
  if (!count(calls) || !count(unreportedCalls) || !count(unconfirmedCalls) || unreportedCalls > calls || unconfirmedCalls > calls) return bad("the call counts do not add up");
  if (!seconds(providerSeconds) || !seconds(elapsedSeconds)) return bad("the seconds are not numbers");
  if (typeof mayStillBeCharging !== "boolean") return bad("no closure flag");
  if (!object(cost) || !(cost.status === "measured" || cost.status === "estimated" || cost.status === "unverified") || !amount(cost.usd) || !amount(cost.dkk)) return bad("the cost is not understood");
  if (!Array.isArray(recent)) return bad("no call list");
  if (recent.length > calls) return bad("more calls are listed than counted");
  const list = recent.slice(0, liveRecentLimit).map(readCall);
  if (list.some(call => call === null)) return bad("a call is not understood");
  // A flag the server cleared while a call has no provider receipt is not believed: only a receipt clears it.
  return { state: "ok", model, calls, providerSeconds, unreportedCalls, elapsedSeconds, unconfirmedCalls, mayStillBeCharging: mayStillBeCharging || unconfirmedCalls > 0,
    cost: { status: cost.status, usd: cost.usd, dkk: cost.dkk }, recent: list as LiveCall[] };
}

/** "46 s", "3 min 36 s", "4 min", "1 h 02 min", as value and unit pairs so a figure can be set large with a small unit. A real figure under a second is "<1 s", never "0 s". */
export function durationParts(value: number): [string, string][] {
  const total = Math.round(value);
  if (total < 1) return [[value > 0 ? "<1" : "0", "s"]];
  if (total < 60) return [[String(total), "s"]];
  const hours = Math.floor(total / 3600), minutes = Math.floor(total % 3600 / 60), rest = total % 60;
  if (hours > 0) return [[String(hours), "h"], [String(minutes).padStart(2, "0"), "min"]];
  return rest ? [[String(minutes), "min"], [String(rest), "s"]] : [[String(minutes), "min"]];
}
export const durationText = (value: number) => durationParts(value).map(([n, unit]) => n + " " + unit).join(" ");

/** The provider's reported duration summed over calls. No call reporting means no figure (never 0); some missing means a lower bound. */
export type ProviderFigure = { kind: "none" | "exact" | "atLeast"; seconds: number | null; missing: number; calls: number; final: "final" | "notFinal" | "unknown" };
export function providerFigure(live: LiveUsage): ProviderFigure {
  const { calls, unreportedCalls: missing } = live;
  const kind = live.providerSeconds === null ? "none" : missing > 0 ? "atLeast" : "exact";
  // Finality is only known when the list covers every call and at least one call has a figure; a call that has not reported can still add to the total.
  const covered = live.recent.length >= calls, reported = live.recent.filter(call => call.providerSeconds !== null);
  const final = !covered || reported.length === 0 ? "unknown" : missing > 0 || !reported.every(call => call.providerSecondsFinal) ? "notFinal" : "final";
  return { kind, seconds: live.providerSeconds, missing, calls, final };
}

/** Where one call stands. `confirmed` is only the provider's receipt: Jarvis's own end never confirms, and an unconfirmed call is never called stopped. */
export type CallState = { key: "closed" | "ended" | "open" | "orphan"; label: string; detail: string; confirmed: boolean };
export function callState(call: LiveCall): CallState {
  if (call.closure === "confirmed") return { key: "closed", label: "Closed", detail: "Provider confirmed", confirmed: true };
  if (call.endedAt !== null) return { key: "ended", label: "Ended in Jarvis", detail: "Provider has not confirmed", confirmed: false };
  if (call.epoch === null) return { key: "orphan", label: "Orphaned", detail: "Host reported it orphaned, no receipt", confirmed: false };
  return { key: "open", label: "No end seen", detail: "May still be open", confirmed: false };
}

/** An amount only when the server verified or estimated one; `unverified` and a missing figure are unknown, never 0. */
export function chargeAmount(cost: LiveCost, wanted: "dkk" | "usd"): { value: number; unit: "DKK" | "USD"; estimated: boolean } | null {
  if (cost.status === "unverified") return null;
  const order = wanted === "usd" ? (["usd", "dkk"] as const) : (["dkk", "usd"] as const);
  const key = order.find(k => cost[k] !== null);
  return key ? { value: cost[key] as number, unit: key === "usd" ? "USD" : "DKK", estimated: cost.status === "estimated" } : null;
}
