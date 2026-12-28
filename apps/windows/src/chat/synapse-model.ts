// Synapse, the full Chat's three columns. Everything shown comes from real events: no titles, items or counts are made up.
import { resultEvidence } from "../../shared/tool-step.mjs";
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
  itemNames?: string[];
  incomplete?: boolean;
};
export type StepData = { activityId?: unknown; toolName?: unknown; messageId?: unknown; type?: unknown; outcome?: unknown; status?: unknown; outcomeUnknown?: unknown; source?: unknown; itemNames?: unknown; incomplete?: unknown };
export type LiveRow = { key: string; tool: string; phase: "running" | "unknown" };

const STEP_LIMIT = 60;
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
  const evidence = type === "tool-call-finished" ? resultEvidence(data) : {};
  if (found) {
    if (tool !== undefined && tool !== found.tool ||
        messageId && found.messageId && messageId !== found.messageId ||
        data.source !== undefined && (data.source === "voice") !== !!found.spoken) return steps;
    if (started) {
      // If the feed won the race, the typed stream still owns settlement on Stop.
      return via === "stream" && found.via === "feed" && found.state === "running"
        ? steps.map(step => step === found ? { ...step, via } : step) : steps;
    }
    const state = finalState(found.tool, data);
    if (DECIDED.has(found.state)) {
      // A replay can add the item projection or qualify a receipt. It cannot turn a failure into success.
      const qualified = unsettledOf([found.state, state], value => value) ??
        (found.state === "ok" && state === "unverified" ? state : found.state);
      if (qualified === found.state && !(evidence.itemNames && !found.itemNames) &&
          !(evidence.incomplete && !found.incomplete)) return steps;
      if (state !== qualified && qualified === found.state) return steps;
      return steps.map(step => step === found ? { ...step, ...evidence, state: qualified } : step);
    }
    return steps.map(step => step === found ? { ...step, ...evidence, state, endedAt: now } : step);
  }
  if (typeof tool !== "string" || !tool) return steps;
  // A Live call's work row may have announced this call first; the activity id takes its place.
  const announced = data.source === "voice" && steps.find(step => step.id.startsWith(LIVE_PREFIX) && step.tool === tool &&
    (step.state === "running" || finished && step.state === "ended"));
  const base: Step = announced
    ? { ...announced, id, ...(messageId ? { messageId } : {}) }
    : { id, tool, via, state: "running", ...(messageId ? { messageId } : {}), ...(data.source === "voice" ? { spoken: true } : {}), ...(started ? { startedAt: now } : {}) };
  const next: Step = finished ? { ...base, ...evidence, state: finalState(tool, data), endedAt: now } : base;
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
  // An idle Windows microphone says nothing about a question spoken on iPhone.
  const open = (step: Step) => step.state === "running" && (step.spoken
    ? !inCall && (step.via !== "feed" || !!step.liveKey || !step.messageId)
    : step.via === "stream" && !busy);
  return steps.some(open) ? steps.map(step => open(step) ? { ...step, state: "unknown", endedAt: now } : step) : steps;
}

export type TurnMessage = {
  id: string; role: string; sourceTurnId?: string; channel?: string; sessionId?: string;
  replyToTurnId?: string; interrupted?: boolean;
};
export type Turn = { questions: ReadonlySet<string>; channel?: string; latest: boolean; answered?: boolean };

export function belongsToQuestion(data: StepData, messages: readonly TurnMessage[]): boolean {
  return typeof data.messageId === "string" && messages.some(message =>
    message.id === data.messageId && message.role === "user" && (message.channel ?? "chat") === data.source);
}

/** A chosen question and its steers share a root, session and channel. Timestamps never select a question. */
export function turnOf(messages: readonly TurnMessage[], selectedId?: string): Turn {
  const users = messages.filter(message => message.role === "user");
  const latest = users.at(-1);
  const question = selectedId === undefined ? latest : users.find(message => message.id === selectedId);
  if (!question) return { questions: new Set(), latest: selectedId === undefined };
  const id = question.sourceTurnId ?? question.id;
  const channel = question.channel ?? "chat";
  const questions = new Set(users.filter(row => row.sessionId === question.sessionId &&
    (row.channel ?? "chat") === channel && (row.sourceTurnId ?? row.id) === id).map(row => row.id));
  const answered = messages.some(row => row.role === "assistant" && !row.interrupted && row.replyToTurnId === id &&
    row.sessionId === question.sessionId && (row.channel ?? "chat") === channel);
  return { questions, channel, latest: !!latest && questions.has(latest.id), answered };
}

/** The SQL receipt ID is retained in history. Its activity UUID joins the two live transports to that receipt. */
export function persistedSteps(calls: readonly ToolCall[]): Step[] {
  return calls.map(call => ({
    id: call.activityId ?? call.id, tool: call.tool, via: "stream", ...(call.messageId ? { messageId: call.messageId } : {}),
    state: call.outcome ? finalState(call.tool, call) : "unknown",
    ...resultEvidence(call),
    ...(Number.isFinite(call.startedAt) ? { startedAt: call.startedAt } : {}),
    ...(Number.isFinite(call.endedAt) ? { endedAt: call.endedAt } : {}),
  }));
}

/** Include a quick finish, a still-running sibling and saved results once each, even if they arrive out of order. */
export function turnSteps(steps: readonly Step[], saved: readonly ToolCall[], turn: Turn): readonly Step[] {
  const selected = steps.filter(step => step.messageId
    ? turn.questions.has(step.messageId) && !!step.spoken === (turn.channel === "voice")
    : turn.latest && step.via === "live" && step.state === "running");
  const remaining = new Map(selected.map(step => [step.id, step]));
  const result = persistedSteps(saved).map((stored, index) => {
    const seen = remaining.get(stored.id);
    if (seen && seen.tool === stored.tool) {
      remaining.delete(seen.id);
      if (!saved[index].outcome) return seen;
      const state = unsettledOf([seen.state, stored.state], value => value) ??
        (stored.state === "ok" && seen.state === "unverified" ? seen.state : stored.state);
      return { ...seen, ...stored, state };
    }
    if (!saved[index].activityId && !saved[index].messageId) {
      // Older history: consume one matching attempt, without assigning a name to another call.
      const legacy = [...remaining.values()].find(step => step.tool === stored.tool && step.state === stored.state);
      if (legacy) { remaining.delete(legacy.id); return legacy; }
    }
    return stored;
  });
  const combined = [...result, ...remaining.values()];
  return turn.answered ? combined.map(step => step.state === "running" && step.messageId
    ? { ...step, state: "unknown" } : step) : combined;
}

export type SourceUse = { running: boolean; state: StepState; tools: string[]; items: string[]; incomplete?: boolean };

export function sourceUse(steps: readonly Step[]): ReadonlyMap<KnowledgeSource, SourceUse> {
  const used = new Map<KnowledgeSource, SourceUse>();
  for (const step of steps) {
    const key = sourceFor(step.tool);
    if (!key) continue;
    const use: SourceUse = used.get(key) ?? { running: false, state: step.state, tools: [], items: [] };
    use.running ||= step.state === "running";
    // The header folds the source's steps, so a later lookup never turns an unsettled write into "Done".
    use.state = unsettledOf([use.state, step.state], state => state) ??
      (["ok", "running"].includes(use.state) ? step.state : use.state);
    use.tools = [...use.tools.filter(tool => tool !== step.tool), step.tool].slice(-2);
    if (step.incomplete) use.incomplete = true;
    for (const item of step.itemNames ?? []) {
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
export const stepNote = (step: Pick<Step, "state" | "incomplete">) => STATE_WORDS[step.state] || (step.incomplete ? "Incomplete results" : "");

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

const SPOKEN_GRACE = 4000;
export type ShownResult = { id: string; minimised: boolean; pinned: boolean };

/**
 * The results a new question moves into the header chips: everything open and not pinned. A spoken question can be saved
 * after its own result arrived, so while speaking a result first drawn moments ago is not part of the earlier turn.
 */
export function leavingResults(results: readonly ShownResult[], drawnAt: ReadonlyMap<string, number>, { spoken, now }: { spoken: boolean; now: number }): string[] {
  return results.filter(result => !result.minimised && !result.pinned && !(spoken && now - (drawnAt.get(result.id) ?? 0) < SPOKEN_GRACE)).map(result => result.id);
}

/**
 * The variables synapse.css reads: the column widths and the orb's two places. It stands large in the free space above a
 * short conversation; docked, it sits in a band under the header that the conversation never enters.
 */
export function synapseFrame(width: number, height: number, columns: Columns, studio: boolean): Record<string, string> {
  const left = columns.left;
  const right = studio && !columns.narrow ? clamp(width * .42, 340, 660) : columns.right;
  const middle = width - left - right;
  const cy = Math.round(height * .36);
  const orb = clamp(Math.min(height * .43, middle * .62), 220, 350);
  const short = height < 700;
  const px = (value: number) => Math.round(value) + "px";
  return {
    "--syn-lw": px(left),
    "--syn-rw": px(right),
    "--syn-cy": px(cy),
    "--syn-orb": px(orb),
    "--syn-band": px(short ? 72 : 88),
    "--syn-dock": px(short ? 60 : 72),
    "--syn-chat": px(Math.min(760, middle - 32)),
  };
}

export type OrbStage = "hero" | "docked";
/** How far below its centre the large orb reaches: its ring at the widest activity scale. */
const HERO_REACH = .65;

/**
 * The large orb only stands where the whole conversation fits under it. Anything taller docks it, so it never covers a
 * result. Undocking needs some spare room, so a line that comes and goes does not move it back and forth.
 */
export function orbStage({ scrollable, contentTop, cy, orb, stage }: { scrollable: boolean; contentTop?: number; cy: number; orb: number; stage: OrbStage }): OrbStage {
  if (contentTop === undefined) return "hero";
  return !scrollable && contentTop >= cy + orb * HERO_REACH + (stage === "docked" ? 32 : 0) ? "hero" : "docked";
}

export function senseStatus(feed: boolean, { inCall, liveCall, shared }: { inCall: boolean; liveCall: boolean; shared: boolean }): string {
  if (!feed) return "Off";
  if (liveCall) return shared ? "Live" : "Not shared";
  return inCall ? "Per request" : "Per message";
}
