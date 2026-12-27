import { resultEvidence } from "../../shared/tool-step.mjs";

export type Outcome = "ok" | "refused" | "error" | "unconfirmed" | "partial" | "partialUnknown";
export type ToolCall = {
  id: string;
  tool: string;
  outcome?: Outcome;
  outcomeUnknown?: boolean;
  status?: "opened_unverified" | "partial" | "not_completed";
  messageId?: string;
  activityId?: string;
  itemNames?: string[];
  incomplete?: boolean;
  startedAt?: number;
  endedAt?: number;
};
export type ActivityMessage = {
  reminderItemId?: string;
  blocks?: unknown[]; nativeResults?: unknown[];
  id: string;
  role: string;
  text: string;
  historical?: boolean;
  sessionId?: string;
  channel?: string;
  interrupted?: boolean;
  sourceTurnId?: string;
  replyToTurnId?: string;
  attachments?: { id: string; name: string; size: number }[];
  toolCalls?: ToolCall[];
};
export type Group = { calls: ToolCall[]; active: boolean };

const outcomes = new Set<string>(["ok", "refused", "error"]);

export function openedUnverified(call: ToolCall): boolean {
  return (call.tool === "browser_do" || call.tool === "browser_do_shared" || call.tool === "pc_open") &&
    call.status === "opened_unverified";
}

/** What a receipt confirms outranks the handler's own "ok" or "error". An already mapped saved call keeps its state. */
export function displayOutcome(call: Pick<ToolCall, "outcome" | "status" | "outcomeUnknown">): Outcome | undefined {
  if (call.status === "partial") return call.outcomeUnknown === true ? "partialUnknown" : "partial";
  if (call.outcomeUnknown === true && (call.outcome === "error" || call.outcome === "ok")) return "unconfirmed";
  if (call.status === "not_completed") return "error";
  return call.outcome;
}

/** The write a folded header must keep flagging, most serious first. */
export function unsettledOf<T>(items: readonly T[], state: (item: T) => unknown): T | undefined {
  return ["partialUnknown", "unconfirmed", "partial"].map(wanted => items.find(item => state(item) === wanted))
    .find(item => item !== undefined);
}

export function mergeActivity(previous: ToolCall[], event: Record<string, unknown>): ToolCall[] {
  const { activityId: id, toolName: tool, messageId, outcome, type } = event;
  if (typeof id !== "string" || typeof tool !== "string" || typeof messageId !== "string") return previous;
  if (type !== "tool-call-started" && (type !== "tool-call-finished" || !outcomes.has(String(outcome)))) return previous;
  const call: ToolCall = {
    id,
    tool,
    messageId,
    ...(type === "tool-call-finished" ? { outcome: outcome as Outcome, ...resultEvidence(event) } : {}),
  };
  if ((call.outcome === "error" || call.outcome === "ok") && event.outcomeUnknown === true) call.outcomeUnknown = true;
  if ((call.outcome === "ok" || call.outcome === "error") && (event.status === "partial" || event.status === "not_completed")) call.status = event.status;
  if (call.outcome && event.status === "opened_unverified") call.status = "opened_unverified";
  const found = previous.find((c) => c.id === id);
  if (!found) return [...previous, call];
  if (!call.outcome || found.tool !== tool || found.messageId !== messageId) return previous;
  const merged = mergeSameCall(found, call);
  return merged === found ? previous : previous.map(c => c.id === id ? merged : c);
}

function mergeSameCall(base: ToolCall, incoming: ToolCall): ToolCall {
  let chosen = !base.outcome && incoming.outcome ? incoming : base;
  if ((base.activityId ?? base.id) === (incoming.activityId ?? incoming.id) && base.tool === incoming.tool) {
    if (!chosen.itemNames?.length && incoming.itemNames?.length) chosen = { ...chosen, itemNames: incoming.itemNames };
    if (incoming.incomplete && !chosen.incomplete) chosen = { ...chosen, incomplete: true };
  }
  if (base.status === "partial" || incoming.status === "partial") {
    return { ...chosen, status: "partial", ...(base.outcomeUnknown || incoming.outcomeUnknown ? { outcomeUnknown: true } : {}) };
  }
  if (base.outcomeUnknown === true || incoming.outcomeUnknown === true) return { ...chosen, outcomeUnknown: true };
  if (base.status === "not_completed" || incoming.status === "not_completed") return { ...chosen, status: "not_completed" };
  const needsUnverified = !openedUnverified(chosen) && (openedUnverified(base) || openedUnverified(incoming));
  return needsUnverified ? { ...chosen, status: "opened_unverified" } : chosen;
}

function dedupById(calls: ToolCall[]): ToolCall[] {
  const byId = new Map<string, ToolCall>();
  for (const call of calls) {
    if (typeof call?.tool !== "string" || typeof call.id !== "string") continue;
    const key = call.activityId ?? call.id;
    const existing = byId.get(key);
    if (!existing || existing.tool === call.tool) byId.set(key, existing ? mergeSameCall(existing, call) : call);
  }
  return [...byId.values()];
}

function streamKey(msg: ActivityMessage): string {
  return (msg.channel ?? "chat") + ":" + (msg.sessionId ?? "");
}

function reconcileRequest(persistedRaw: ToolCall[], liveRaw: ToolCall[], finalized: boolean, busy: boolean): ToolCall[] {
  const persisted = dedupById(persistedRaw);
  const live = dedupById(liveRaw);
  if (!persisted.length) return live;
  if (!live.length) return persisted;

  const reconciled = persisted.map((call) => ({ ...call }));
  const usedPersisted = new Array<boolean>(reconciled.length).fill(false);
  const matchedLive = new Array<boolean>(live.length).fill(false);

  for (let li = 0; li < live.length; li++) {
    const pi = reconciled.findIndex((call, index) => !usedPersisted[index] && (call.activityId ?? call.id) === live[li].id && call.tool === live[li].tool);
    if (pi >= 0) {
      reconciled[pi] = mergeSameCall(reconciled[pi], live[li]);
      usedPersisted[pi] = true;
      matchedLive[li] = true;
    }
  }

  for (let li = 0; li < live.length; li++) {
    if (matchedLive[li] || !live[li].outcome) continue;
    const liveUnverified = openedUnverified(live[li]);
    const pi = reconciled.findIndex(
      (call, index) =>
        !usedPersisted[index] && !call.activityId &&
        call.tool === live[li].tool &&
        call.outcome === live[li].outcome &&
        displayOutcome(call) === displayOutcome(live[li]) && openedUnverified(call) === liveUnverified
    );
    if (pi >= 0) {
      usedPersisted[pi] = true;
      matchedLive[li] = true;
    }
  }

  for (let li = 0; li < live.length; li++) {
    if (matchedLive[li] || !live[li].outcome) continue;
    const pi = reconciled.findIndex(
      (call, index) =>
        !usedPersisted[index] && !call.activityId &&
        call.tool === live[li].tool &&
        call.outcome === live[li].outcome
    );
    if (pi >= 0) {
      reconciled[pi] = mergeSameCall(reconciled[pi], live[li]);
      usedPersisted[pi] = true;
      matchedLive[li] = true;
    }
  }

  // With no turn running, a step that started and never finished was interrupted. The saved turn's step of the same tool
  // takes its place instead of both staying listed.
  if (!busy) {
    for (let li = 0; li < live.length; li++) {
      if (matchedLive[li] || live[li].outcome) continue;
      const pi = reconciled.findIndex((call, index) => !usedPersisted[index] && !call.activityId && call.tool === live[li].tool);
      if (pi >= 0) {
        usedPersisted[pi] = true;
        matchedLive[li] = true;
      }
    }
  }

  if (finalized) return reconciled;

  const remainingLive = live.filter((_, index) => !matchedLive[index]);
  return [...reconciled, ...remainingLive];
}

export type ActivityPlacement = { groups: Map<string, Group>; owners: Map<string, string[]> };

// Route the transcript and its in-memory timeline together. A late reply can
// precede another request's answer, and a Voice preamble is never proof of ownership.
export function placeActivity(messages: ActivityMessage[], live: ToolCall[], busy: boolean): ActivityPlacement {
  const owners = new Map<string, string[]>();
  const pending = new Map<string, ActivityMessage[]>();
  const latest = new Map<string, string>();
  const linked = new Set(messages.flatMap(msg => msg.replyToTurnId ? [msg.replyToTurnId] : []));
  for (const msg of messages) {
    if (msg.id === "streaming" || msg.interrupted) continue;
    const stream = streamKey(msg);
    const requests = pending.get(stream) ?? [];
    if (msg.role === "user") {
      latest.set(stream, msg.id);
      owners.set(msg.id, [msg.id]);
      requests.push(msg);
      pending.set(stream, requests);
      continue;
    }
    const answered = requests.filter(request => {
      const root = request.sourceTurnId ?? request.id;
      if (msg.replyToTurnId) return root === msg.replyToTurnId;
      return !msg.reminderItemId && msg.channel !== "voice" && requests.length === 1 &&
        latest.get(stream) === request.id && !request.sourceTurnId && !linked.has(root);
    });
    if (!answered.length) continue;
    for (const request of answered) owners.delete(request.id);
    owners.set(msg.id, answered.map(request => request.id));
    pending.set(stream, requests.filter(request => !answered.includes(request)));
  }

  const byRequest = new Map<string, ToolCall[]>();
  for (const tool of live) {
    if (!tool.messageId) continue;
    const calls = byRequest.get(tool.messageId) ?? [];
    calls.push(tool);
    byRequest.set(tool.messageId, calls);
  }
  const groups = new Map<string, Group>();
  const byId = new Map(messages.map(msg => [msg.id, msg]));
  for (const msg of messages) {
    if (msg.id === "streaming") continue;
    const requests = owners.get(msg.id) ?? [];
    if (msg.role === "user" && !requests.length) continue;
    const running = busy && requests.includes(latest.get(streamKey(msg)) ?? "");
    const finalized = !running && msg.role !== "user" && !msg.interrupted &&
      (Array.isArray(msg.toolCalls) || msg.historical === true);
    const ids = msg.role === "user" ? requests : [...requests, msg.id];
    const calls = dedupById(ids.flatMap(id =>
      reconcileRequest((byId.get(id)?.toolCalls ?? []).map(call =>
        call.activityId ? { ...call, messageId: id } : call), byRequest.get(id) ?? [], finalized, running)
    )).map(call => ({ ...call, outcome: displayOutcome(call) }));
    if (!calls.length) continue;
    const active = running && (msg.role === "user" ? byRequest.has(msg.id) : calls.some(c => !c.outcome && byRequest.has(c.messageId ?? "")));
    groups.set(msg.id, { calls, active });
  }
  return { groups, owners };
}

/** The calls of these rows and of any reply elsewhere that also answered one of them. */
export function savedCalls(placement: ActivityPlacement, rows: readonly { id: string }[]): ToolCall[] {
  const ids = new Set(rows.map(row => row.id));
  for (const [row, owners] of placement.owners) if (owners.some(id => ids.has(id))) ids.add(row);
  return [...ids].flatMap(id => placement.groups.get(id)?.calls ?? []);
}

export function placeTools(messages: ActivityMessage[], live: ToolCall[], busy: boolean): Map<string, Group> {
  return placeActivity(messages, live, busy).groups;
}
