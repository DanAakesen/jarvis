export type Outcome = "ok" | "refused" | "error";
export type ToolCall = {
  id: string;
  tool: string;
  outcome?: Outcome;
  status?: "opened_unverified";
  messageId?: string;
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
  attachments?: { id: string; name: string; size: number }[];
  toolCalls?: ToolCall[];
};
export type Group = { calls: ToolCall[]; active: boolean };

const outcomes = new Set<string>(["ok", "refused", "error"]);

export function openedUnverified(call: ToolCall): boolean {
  return (call.tool === "browser_do" || call.tool === "browser_do_shared" || call.tool === "pc_open") &&
    call.status === "opened_unverified";
}

export function mergeActivity(previous: ToolCall[], event: Record<string, unknown>): ToolCall[] {
  const { activityId: id, toolName: tool, messageId, outcome, type } = event;
  if (typeof id !== "string" || typeof tool !== "string" || typeof messageId !== "string") return previous;
  if (type !== "tool-call-started" && (type !== "tool-call-finished" || !outcomes.has(String(outcome)))) return previous;
  const call: ToolCall = {
    id,
    tool,
    messageId,
    ...(type === "tool-call-finished" ? { outcome: outcome as Outcome } : {}),
  };
  if (call.outcome && event.status === "opened_unverified") call.status = "opened_unverified";
  const found = previous.find((c) => c.id === id);
  if (!found) return [...previous, call];
  if (found.outcome || !call.outcome) return previous;
  return previous.map((c) => (c.id === id ? call : c));
}

function mergeSameCall(base: ToolCall, incoming: ToolCall): ToolCall {
  const chosen = !base.outcome && incoming.outcome ? incoming : base;
  const needsUnverified = !openedUnverified(chosen) && (openedUnverified(base) || openedUnverified(incoming));
  return needsUnverified ? { ...chosen, status: "opened_unverified" } : chosen;
}

function dedupById(calls: ToolCall[]): ToolCall[] {
  const byId = new Map<string, ToolCall>();
  for (const call of calls) {
    if (typeof call?.tool !== "string" || typeof call.id !== "string") continue;
    const existing = byId.get(call.id);
    byId.set(call.id, existing ? mergeSameCall(existing, call) : call);
  }
  return [...byId.values()];
}

function streamKey(msg: ActivityMessage): string {
  return (msg.channel ?? "chat") + ":" + (msg.sessionId ?? "");
}

function isHistoryConfirmedReply(msg: ActivityMessage): boolean {
  return msg.role !== "user" && !msg.interrupted && (Array.isArray(msg.toolCalls) || msg.historical === true);
}

// A request's persisted history is authoritative once its completing non-interrupted reply has been
// confirmed by history and that turn is no longer actively continuing.
function isRequestFinalized(messages: ActivityMessage[], index: number, key: string, busy: boolean): boolean {
  const msg = messages[index];
  let replyIndex = -1;
  if (msg.role === "user") {
    for (let j = index + 1; j < messages.length; j++) {
      const candidate = messages[j];
      if (candidate.id === "streaming" || streamKey(candidate) !== key) continue;
      if (candidate.role !== "user" && !candidate.interrupted) {
        replyIndex = j;
        break;
      }
    }
  } else {
    replyIndex = index;
  }
  if (replyIndex < 0 || !isHistoryConfirmedReply(messages[replyIndex])) return false;
  if (!busy) return true;
  for (let k = replyIndex + 1; k < messages.length; k++) {
    const later = messages[k];
    if (later.id === "streaming" || streamKey(later) !== key) continue;
    if (later.role === "user") return true;
  }
  return false;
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
    const pi = reconciled.findIndex((call, index) => !usedPersisted[index] && call.id === live[li].id);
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
        !usedPersisted[index] &&
        call.tool === live[li].tool &&
        call.outcome === live[li].outcome &&
        openedUnverified(call) === liveUnverified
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
        !usedPersisted[index] &&
        call.tool === live[li].tool &&
        call.outcome === live[li].outcome
    );
    if (pi >= 0) {
      if (openedUnverified(live[li]) && !openedUnverified(reconciled[pi])) {
        reconciled[pi] = { ...reconciled[pi], status: "opened_unverified" };
      }
      usedPersisted[pi] = true;
      matchedLive[li] = true;
    }
  }

  // With no turn running, a step that started and never finished was interrupted. The saved turn's step of the same tool
  // takes its place instead of both staying listed.
  if (!busy) {
    for (let li = 0; li < live.length; li++) {
      if (matchedLive[li] || live[li].outcome) continue;
      const pi = reconciled.findIndex((call, index) => !usedPersisted[index] && call.tool === live[li].tool);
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

export function placeTools(messages: ActivityMessage[], live: ToolCall[], busy: boolean): Map<string, Group> {
  const pending = new Map<string, { anchor: string; calls: ToolCall[]; hasLive: boolean }>();
  const byRequest = new Map<string, ToolCall[]>();
  for (const tool of live) {
    if (!tool.messageId) continue;
    const group = byRequest.get(tool.messageId) ?? [];
    group.push(tool);
    byRequest.set(tool.messageId, group);
  }
  const placed = new Map<string, Group>();
  for (let index = 0; index < messages.length; index++) {
    const msg = messages[index];
    if (msg.id === "streaming") continue;
    const key = streamKey(msg);
    const requestLive = byRequest.get(msg.id) ?? [];
    const finalized = isRequestFinalized(messages, index, key, busy);
    const calls = reconcileRequest(msg.toolCalls ?? [], requestLive, finalized, busy);
    const prior = pending.get(key);
    if (msg.role === "user") {
      if (prior || calls.length) {
        pending.set(key, {
          anchor: msg.id,
          calls: dedupById([...(prior?.calls ?? []), ...calls]),
          hasLive: (prior?.hasLive ?? false) || requestLive.length > 0,
        });
      }
    } else {
      const group = dedupById([...(msg.interrupted ? [] : (prior?.calls ?? [])), ...calls]);
      // A call that has started and not finished is still running, also when a reply has already arrived in the same turn.
      if (group.length) {
        placed.set(msg.id, {
          calls: group,
          active: busy && group.some((c) => !c.outcome && byRequest.has(c.messageId ?? "")),
        });
      }
      if (!msg.interrupted) pending.delete(key);
    }
  }
  for (const p of pending.values()) {
    placed.set(p.anchor, { calls: p.calls, active: busy && p.hasLive });
  }
  return placed;
}
