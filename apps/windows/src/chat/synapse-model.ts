// Synapse, the full Chat's three columns. Everything shown comes from real events: no titles, items or counts are made up.
import { displayOutcome, openedUnverified, unsettledOf, type ToolCall } from "./tool-activity.ts";

export type KnowledgeSource = "calendar" | "mail" | "notes" | "memory" | "tasks" | "health" | "github" | "web";
export type SourceKey = KnowledgeSource | "camera" | "screen" | "voice";

export const SOURCES: readonly { key: SourceKey; name: string }[] = [
  { key: "calendar", name: "Calendar" },
  { key: "mail", name: "Mail" },
  { key: "notes", name: "Notes" },
  { key: "memory", name: "Memory" },
  { key: "tasks", name: "Tasks" },
  { key: "health", name: "Health" },
  { key: "github", name: "GitHub" },
  { key: "web", name: "Web" },
  { key: "camera", name: "Camera" },
  { key: "screen", name: "Screen" },
  { key: "voice", name: "Voice" },
];

// A tool that is not listed here still shows under Actions; it just lights no source.
const SOURCE_TOOLS: readonly [KnowledgeSource, RegExp][] = [
  ["calendar", /^calendar_/],
  ["mail", /^mail_/],
  ["notes", /^(vault_(search|read|write|delete)|show_knowledge)$/],
  ["memory", /^(memory_.+|conversation_search)$/],
  ["tasks", /^(vault_task_.+|owner_reminders)$/],
  ["health", /^(health_|gym_)/],
  ["github", /^(github_.+|repo_.+|pr_.+|checks_list|ci_log|create_issue|confirm_create_issue|get_pending_issue|issue_comment|start_issue|list_releases|get_release|manage_repository)$/],
  ["web", /^(search_web|search_x|weather)$/],
];

export function sourceFor(tool: string): KnowledgeSource | null {
  return SOURCE_TOOLS.find(([, rule]) => rule.test(tool))?.[0] ?? null;
}

export type StepState = "running" | "ok" | "refused" | "error" | "unverified" | "partial" | "partialUnknown" | "unconfirmed" | "stopped" | "unknown" | "ended";
export type Step = {
  id: string;
  tool: string;
  /** Where the step was seen: the typed reply's stream, the account's activity feed or a Live call's work list. */
  via: "stream" | "feed" | "live";
  state: StepState;
  /** Spoken work: it can no longer finish on this device once the call ends. */
  spoken?: boolean;
  messageId?: string;
  liveKey?: string;
  startedAt?: number;
  endedAt?: number;
};
export type StepData = { activityId?: unknown; toolName?: unknown; messageId?: unknown; type?: unknown; outcome?: unknown; status?: unknown; outcomeUnknown?: unknown; source?: unknown };
export type LiveRow = { key: string; tool: string; phase: "running" | "unknown" };

const STEP_LIMIT = 60;
const SPOKEN_GRACE = 4000;
const DECIDED = new Set<StepState>(["ok", "refused", "error", "unverified", "partial", "partialUnknown", "unconfirmed"]);
const LIVE_PREFIX = "live:";

const trim = (steps: Step[]) => steps.length > STEP_LIMIT ? steps.slice(-STEP_LIMIT) : steps;

// Live events carry the handler's outcome; saved calls arrive with their receipt already applied.
const OUTCOMES = new Set<unknown>(["ok", "refused", "error", "partial", "partialUnknown", "unconfirmed"]);

function finalState(tool: string, data: StepData): StepState {
  if (data.type === "failed") return "error";
  if (!OUTCOMES.has(data.outcome)) return "unknown";
  const call = { ...data, id: "", tool } as ToolCall;
  return openedUnverified(call) ? "unverified" : displayOutcome(call)!;
}

/** One tool event. The same call seen on two channels stays one step, and a finished step never goes back to running. */
export function observeStep(steps: readonly Step[], data: StepData, via: "stream" | "feed", now: number): readonly Step[] {
  const { activityId: id, toolName: tool, type } = data;
  const started = type === "tool-call-started", finished = type === "tool-call-finished" || type === "failed";
  if (typeof id !== "string" || !id || !(started || finished)) return steps;
  const messageId = typeof data.messageId === "string" && data.messageId ? data.messageId : undefined;
  const found = steps.find(step => step.id === id);
  if (found) {
    if (started || DECIDED.has(found.state)) return steps;
    return steps.map(step => step === found ? { ...step, state: finalState(step.tool, data), endedAt: now } : step);
  }
  if (typeof tool !== "string" || !tool) return steps;
  // A Live call's work row may have announced this call first; the activity id takes its place.
  const announced = steps.find(step => step.id.startsWith(LIVE_PREFIX) && step.tool === tool &&
    (step.state === "running" || finished && step.state === "ended"));
  const base: Step = announced
    ? { ...announced, id, ...(messageId ? { messageId } : {}) }
    : { id, tool, via, state: "running", ...(messageId ? { messageId } : {}), ...(data.source === "voice" ? { spoken: true } : {}), ...(started ? { startedAt: now } : {}) };
  const next: Step = finished ? { ...base, state: finalState(tool, data), endedAt: now } : base;
  return trim(announced ? steps.map(step => step === announced ? next : step) : [...steps, next]);
}

/** The Live call's own list of running work. A row that leaves it has ended, which is not the same as succeeded. */
export function observeLiveRows(steps: readonly Step[], rows: readonly LiveRow[], now: number): readonly Step[] {
  let next = steps.slice(), changed = false;
  for (const row of rows) {
    const known = next.findIndex(step => step.liveKey === row.key);
    if (known >= 0) {
      if (row.phase === "unknown" && next[known].state === "running") { next[known] = { ...next[known], state: "unknown" }; changed = true; }
      continue;
    }
    const seen = next.findIndex(step => !step.liveKey && step.tool === row.tool && step.state === "running" && step.spoken);
    if (seen >= 0) next[seen] = { ...next[seen], liveKey: row.key };
    else next.push({ id: LIVE_PREFIX + row.key, tool: row.tool, via: "live", spoken: true, liveKey: row.key, state: row.phase === "unknown" ? "unknown" : "running", startedAt: now });
    changed = true;
  }
  const keys = new Set(rows.map(row => row.key));
  next = next.map(step => {
    if (!step.liveKey || keys.has(step.liveKey) || step.state !== "running") return step;
    changed = true;
    return { ...step, state: "ended", endedAt: now };
  });
  return changed ? trim(next) : steps;
}

/** A turn or call that is over can no longer finish its open steps here, so they stop reading as running. A later result still wins. */
export function settleSteps(steps: readonly Step[], { busy, inCall }: { busy: boolean; inCall: boolean }, now: number): readonly Step[] {
  const open = (step: Step) => step.state === "running" && (step.spoken ? !inCall : step.via === "stream" && !busy);
  return steps.some(open) ? steps.map(step => open(step) ? { ...step, state: "unknown", endedAt: now } : step) : steps;
}

export type TurnMessage = { id: string; role: string; at?: string };
export type Turn = { id?: string; earlier: ReadonlySet<string>; since?: number };

/** The newest exchange: everything before its question belongs to earlier turns. */
export function turnOf(messages: readonly TurnMessage[]): Turn {
  let index = -1;
  for (let at = messages.length - 1; at >= 0; at--) if (messages[at].role === "user") { index = at; break; }
  if (index < 0) return { earlier: new Set() };
  const since = Date.parse(messages[index].at ?? "");
  return { id: messages[index].id, earlier: new Set(messages.slice(0, index).map(message => message.id)), ...(Number.isFinite(since) ? { since } : {}) };
}

/** Persisted calls have no timing and no running state: one without an outcome is simply unknown. */
export function persistedSteps(calls: readonly ToolCall[]): Step[] {
  return calls.map(call => ({ id: call.id, tool: call.tool, via: "stream" as const, ...(call.messageId ? { messageId: call.messageId } : {}),
    state: call.outcome ? finalState(call.tool, call as StepData) : "unknown" as const }));
}

/** What the newest exchange did: what was seen here, or else what its saved replies record. */
export function turnSteps(steps: readonly Step[], saved: readonly ToolCall[], turn: Turn): readonly Step[] {
  // A spoken question can be saved moments after the work it started, so that work gets a short grace.
  const current = steps.filter(step => step.state === "running" || (step.messageId
    ? !turn.earlier.has(step.messageId)
    : turn.since === undefined || (step.endedAt ?? step.startedAt ?? 0) >= turn.since - (step.spoken ? SPOKEN_GRACE : 0)));
  return current.length ? current : persistedSteps(saved);
}

/** The names the backend gave spoken steps, by activity id. Memory only. */
export function rememberItem(items: ReadonlyMap<string, string>, id: string, label: string): ReadonlyMap<string, string> {
  const next = new Map(items).set(id, label);
  if (next.size > STEP_LIMIT) next.delete(next.keys().next().value!);
  return next;
}

/** A note is named by its title and a search by its words; anything else stays as the backend named it. */
export function itemText(tool: string, label: string): string {
  if (/_read$/.test(tool) && /\.md$/i.test(label)) return label.slice(label.lastIndexOf("/") + 1, -3) || label;
  if (/_search$|^search_/.test(tool)) return "“" + label + "”";
  if (/_task$/.test(tool) && /^\d+$/.test(label)) return "Task " + label;
  return label;
}

export type SourceUse = { running: boolean; state: StepState; tools: string[]; items: string[] };

export function sourceUse(steps: readonly Step[], items: ReadonlyMap<string, string> = new Map()): ReadonlyMap<KnowledgeSource, SourceUse> {
  const used = new Map<KnowledgeSource, SourceUse>();
  for (const step of steps) {
    const key = sourceFor(step.tool);
    if (!key) continue;
    const use = used.get(key) ?? { running: false, state: step.state, tools: [], items: [] };
    use.running ||= step.state === "running";
    // The header folds the source's steps, so a later lookup never turns an unsettled write into "Done".
    use.state = unsettledOf([use.state, step.state], state => state) ?? step.state;
    use.tools = [...use.tools.filter(tool => tool !== step.tool), step.tool].slice(-2);
    const label = items.get(step.id);
    if (label) {
      const item = itemText(step.tool, label);
      use.items = [...use.items.filter(known => known !== item), item].slice(-3);
    }
    used.set(key, use);
  }
  return used;
}

const STATE_WORDS: Record<StepState, string> = {
  running: "", ok: "", refused: "Refused", error: "Failed", unverified: "Opened · unverified",
  partial: "Partially completed", partialUnknown: "Partially completed · Some unconfirmed", unconfirmed: "Outcome unconfirmed",
  stopped: "Stopped", unknown: "Outcome unknown", ended: "Ended",
};
export const stepNote = (step: Pick<Step, "state">) => STATE_WORDS[step.state];

/** A time is shown only when both ends were seen apart; a replayed start and finish has no honest duration. */
export function stepDuration(step: Step): string | null {
  if (!DECIDED.has(step.state) || step.startedAt === undefined || step.endedAt === undefined) return null;
  const ms = step.endedAt - step.startedAt;
  return ms >= 50 ? (ms / 1000).toFixed(1) + " s" : null;
}

export const COLUMNS = { narrow: 880, mid: 420, minLeft: 176, minRight: 240, floor: 120 } as const;
export const COLUMN_STORAGE_KEY = "jarvis-synapse-columns";
/** Side widths Dan chose, as shares of the whole width, so a resized window keeps the proportion. */
export type Shares = { left?: number; right?: number };
export type Columns = { left: number; right: number; narrow: boolean };
export type Side = "left" | "right";

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

export function columnWidths(total: number, shares: Shares = {}): Columns {
  let left = shares.left === undefined ? clamp(total * .2, 190, 270) : Math.max(COLUMNS.minLeft, total * shares.left);
  let right = shares.right === undefined ? clamp(total * .26, 266, 340) : Math.max(COLUMNS.minRight, total * shares.right);
  if (total < COLUMNS.narrow) return { left: 0, right: 0, narrow: true };
  let over = left + COLUMNS.mid + right - total;
  if (over > 0) { const next = Math.max(COLUMNS.minRight, right - over); over -= right - next; right = next; }
  if (over > 0) left = Math.max(COLUMNS.floor, left - over);
  return { left: Math.round(left), right: Math.round(right), narrow: false };
}

export function widthRange(side: Side, total: number, columns: Columns): { min: number; max: number } {
  const min = side === "left" ? COLUMNS.minLeft : COLUMNS.minRight;
  return { min, max: Math.max(min, Math.floor(total - (side === "left" ? columns.right : columns.left) - COLUMNS.mid)) };
}

export function resizedShares(shares: Shares, side: Side, width: number, total: number, columns: Columns): Shares {
  const { min, max } = widthRange(side, total, columns);
  return total > 0 ? { ...shares, [side]: clamp(width, min, max) / total } : shares;
}

export function readShares(storage?: Pick<Storage, "getItem">): Shares {
  try {
    const value = JSON.parse((storage ?? globalThis.localStorage).getItem(COLUMN_STORAGE_KEY) ?? "{}");
    const share = (n: unknown) => typeof n === "number" && n > 0 && n < 1 ? n : undefined;
    return { ...(share(value?.left) ? { left: value.left } : {}), ...(share(value?.right) ? { right: value.right } : {}) };
  } catch { return {}; }
}

export function writeShares(shares: Shares, storage?: Pick<Storage, "setItem">) {
  try { (storage ?? globalThis.localStorage).setItem(COLUMN_STORAGE_KEY, JSON.stringify(shares)); } catch { /* Widths stay for this run. */ }
}

export type ShownResult = { id: string; minimised: boolean; pinned: boolean };

/**
 * The results a new question moves into the header chips: everything open and not pinned. A spoken question can be saved
 * after its own result arrived, so while speaking a result first drawn moments ago is not part of the earlier turn.
 */
export function leavingResults(results: readonly ShownResult[], drawnAt: ReadonlyMap<string, number>, { spoken, now }: { spoken: boolean; now: number }): string[] {
  return results.filter(result => !result.minimised && !result.pinned && !(spoken && now - (drawnAt.get(result.id) ?? 0) < SPOKEN_GRACE)).map(result => result.id);
}

const HEADER = 52;

/** The variables synapse.css reads: the column widths, where the orb sits and how older turns fade under it. */
export function synapseFrame(width: number, height: number, columns: Columns, studio: boolean): Record<string, string> {
  const left = columns.left;
  const right = studio && !columns.narrow ? clamp(width * .42, 340, 660) : columns.right;
  const middle = width - left - right;
  const cy = Math.round(height * .36);
  const orb = clamp(Math.min(height * .43, middle * .62), 220, 350);
  const px = (value: number) => Math.round(value) + "px";
  return {
    "--syn-lw": px(left),
    "--syn-rw": px(right),
    "--syn-cy": px(cy),
    "--syn-orb": px(orb),
    "--syn-chat": px(Math.min(760, middle - 32)),
    // Measured from the top of the conversation, which starts under the header.
    "--syn-fa": px(Math.max(30, cy - orb * .5 - HEADER)),
    "--syn-fb": px(cy + 10 - HEADER),
    "--syn-fm": px(cy + orb * .5 - HEADER),
    "--syn-fc": px(Math.min(cy + orb * .66 - HEADER, height - HEADER - 140)),
  };
}

export function senseStatus(feed: boolean, { inCall, liveCall, shared }: { inCall: boolean; liveCall: boolean; shared: boolean }): string {
  if (!feed) return "Off";
  if (liveCall) return shared ? "Live" : "Not shared";
  return inCall ? "Per request" : "Per message";
}
