import { displayOutcome, openedUnverified, unsettledOf, type ActivityPlacement, type Group, type Outcome, type ToolCall } from "./tool-activity.ts";

export type InsightKind = "commentary" | "acknowledgment" | "progress" | "tool" | "error" | "stopped";
export type InsightStatus = "running" | "ok" | "error" | "refused" | "unverified" | "unconfirmed" | "partial" | "partialUnknown" | "info";
export type InsightIcon = "search" | "calendar" | "mail" | "note" | "task" | "browser" | "health" | "code" | "spark" | "tool" | "warn";

export type InsightEntry = {
  id: string;
  kind: InsightKind;
  text: string;
  toolName?: string;
  toolId?: string;
  status: InsightStatus;
  icon: InsightIcon;
  at: number;
};

export type TurnInsights = {
  turnKey: string;
  replyId?: string;
  items: InsightEntry[];
  active: boolean;
};

export type InsightsStore = {
  activeTurnKey: string | null;
  order: string[];
  turns: Record<string, TurnInsights>;
  seq: number;
};

const MAX_RETAINED_TURNS = 80;
const PENDING_TURN_KEY = "__pending__";
const OUTCOMES = new Set<string>(["ok", "refused", "error"]);

export function emptyInsightsStore(): InsightsStore {
  return { activeTurnKey: null, order: [], turns: {}, seq: 0 };
}

export function formatToolLabel(raw: string): string {
  if (raw === "browser_do") return "Browser";
  if (raw === "browser_do_shared") return "Shared browser";
  const cleaned = raw.replace(/[_-]+/g, " ").trim();
  if (!cleaned) return "Tool";
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

export function classifyToolIcon(toolName: string): InsightIcon {
  const lower = toolName.toLowerCase();
  if (/(calendar|event|schedule|meeting|agenda|travel)/.test(lower)) return "calendar";
  if (/(mail|email|inbox|gmail|outlook|thread)/.test(lower)) return "mail";
  if (/(note|vault|obsidian|markdown|doc|knowledge|memory)/.test(lower)) return "note";
  if (/(task|todo|reminder|ticktick|checklist)/.test(lower)) return "task";
  if (/(browser|web|page|tab|url|fetch|http|site)/.test(lower)) return "browser";
  if (/(health|workout|nutrition|sleep|weight|lift|fitness)/.test(lower)) return "health";
  if (/(github|issue|pr|pull|repo|factory|code|commit|deploy|ci)/.test(lower)) return "code";
  if (/(search|find|lookup|query|list|read|get)/.test(lower)) return "search";
  return "tool";
}

function classifyTextIcon(text: string): InsightIcon {
  const lower = text.toLowerCase();
  if (/(search|check|look|find|read|inspect|scan)/.test(lower)) return "search";
  if (/(calendar|schedule|meeting|event)/.test(lower)) return "calendar";
  if (/(mail|email|inbox)/.test(lower)) return "mail";
  if (/(note|vault)/.test(lower)) return "note";
  if (/(task|reminder)/.test(lower)) return "task";
  if (/(browser|page|tab|website|site)/.test(lower)) return "browser";
  return "spark";
}

function pruneStore(order: string[], turns: Record<string, TurnInsights>): { order: string[]; turns: Record<string, TurnInsights> } {
  if (order.length <= MAX_RETAINED_TURNS) return { order, turns };
  const keptOrder = order.slice(-MAX_RETAINED_TURNS);
  const keptSet = new Set(keptOrder);
  const keptTurns: Record<string, TurnInsights> = {};
  for (const key of keptOrder) {
    if (keptSet.has(key) && turns[key]) keptTurns[key] = turns[key];
  }
  return { order: keptOrder, turns: keptTurns };
}

function upsertTurn(store: InsightsStore, turnKey: string, update: (existing: TurnInsights) => TurnInsights, makeActive?: boolean): InsightsStore {
  const existing = store.turns[turnKey] ?? { turnKey, items: [], active: Boolean(makeActive) };
  const nextTurn = update(existing);
  const order = store.order.includes(turnKey) ? store.order : [...store.order, turnKey];
  const turns = { ...store.turns, [turnKey]: nextTurn };
  const pruned = pruneStore(order, turns);
  return {
    ...store,
    activeTurnKey: makeActive === true ? turnKey : makeActive === false && store.activeTurnKey === turnKey ? null : store.activeTurnKey,
    order: pruned.order,
    turns: pruned.turns,
  };
}

function statusFromTool(call: Omit<ToolCall, "id">, active: boolean): InsightStatus {
  if (openedUnverified({ id: "", tool: call.tool, outcome: call.outcome, status: call.status })) return "unverified";
  return displayOutcome(call) ?? (active ? "running" : "info");
}

export function startInsightTurn(store: InsightsStore, userMessageId: string): InsightsStore {
  if (!userMessageId) return store;
  const pending = store.turns[PENDING_TURN_KEY];
  if (!pending) {
    return upsertTurn(store, userMessageId, (t) => ({ ...t, active: true }), true);
  }
  // Promote buffered pre-user insights into the real user message ID without duplicating.
  const nextTurns = { ...store.turns };
  delete nextTurns[PENDING_TURN_KEY];
  const existing = nextTurns[userMessageId] ?? { turnKey: userMessageId, items: [], active: true };
  const seenIds = new Set(existing.items.map((item) => item.id));
  const merged = [...existing.items, ...pending.items.filter((item) => !seenIds.has(item.id))];
  nextTurns[userMessageId] = { ...existing, items: merged, active: true };
  const order = store.order.filter((key) => key !== PENDING_TURN_KEY);
  if (!order.includes(userMessageId)) order.push(userMessageId);
  const pruned = pruneStore(order, nextTurns);
  return {
    ...store,
    activeTurnKey: userMessageId,
    order: pruned.order,
    turns: pruned.turns,
  };
}

export function recordPublicUpdate(
  store: InsightsStore,
  kind: "commentary" | "acknowledgment" | "progress",
  rawText: string,
  now = Date.now(),
): InsightsStore {
  const text = rawText.trim();
  if (!text) return store;
  const turnKey = store.activeTurnKey ?? PENDING_TURN_KEY;
  const seq = store.seq + 1;
  return upsertTurn(
    { ...store, seq },
    turnKey,
    (turn) => {
      // Avoid duplicate consecutive public updates with identical wording.
      const last = turn.items.at(-1);
      if (last && last.kind !== "tool" && last.text === text) {
        return { ...turn, active: true };
      }
      const entry: InsightEntry = {
        id: `${kind}:${seq}`,
        kind,
        text,
        status: "info",
        icon: classifyTextIcon(text),
        at: now,
      };
      return { ...turn, active: true, items: [...turn.items, entry] };
    },
    true,
  );
}

export function recordToolInsight(
  store: InsightsStore,
  event: Record<string, unknown>,
  now = Date.now(),
): InsightsStore {
  const { activityId, toolName, messageId, outcome, status, type } = event;
  if (typeof activityId !== "string" || typeof toolName !== "string") return store;
  if (type !== "tool-call-started" && (type !== "tool-call-finished" || !OUTCOMES.has(String(outcome)))) {
    return store;
  }
  const turnKey = typeof messageId === "string" && messageId ? messageId : store.activeTurnKey ?? PENDING_TURN_KEY;
  const entryId = `tool:${activityId}`;
  const finished = type === "tool-call-finished";
  const resolvedOutcome = finished ? (outcome as Outcome) : undefined;
  const resolvedStatus = statusFromTool(
    {
      tool: toolName,
      outcome: resolvedOutcome,
      outcomeUnknown: finished && event.outcomeUnknown === true,
      status: finished && (status === "opened_unverified" || status === "partial" || status === "not_completed") ? status : undefined,
    },
    !finished,
  );
  const icon: InsightIcon = resolvedStatus === "error" || resolvedStatus === "refused" ? "warn" : classifyToolIcon(toolName);

  return upsertTurn(
    store,
    turnKey,
    (turn) => {
      const idx = turn.items.findIndex((item) => item.id === entryId);
      const label = formatToolLabel(toolName);
      if (idx >= 0) {
        const current = turn.items[idx];
        const splitEvidence = (current.status === "partial" && resolvedStatus === "unconfirmed") ||
          (current.status === "unconfirmed" && resolvedStatus === "partial");
        // Never regress a finished tool back to running on out-of-order events.
        if ((current.status !== "running" && resolvedStatus === "running") ||
            current.status === "partialUnknown" || (!splitEvidence && resolvedStatus !== "partialUnknown" &&
              (current.status === "partial" || (current.status === "unconfirmed" && resolvedStatus !== "partial")))) {
          return turn;
        }
        const updated: InsightEntry = {
          ...current,
          text: label,
          toolName,
          toolId: activityId,
          status: splitEvidence ? "partialUnknown" : resolvedStatus,
          icon,
          at: finished ? now : current.at,
        };
        const items = turn.items.slice();
        items[idx] = updated;
        return { ...turn, active: true, items };
      }
      const created: InsightEntry = {
        id: entryId,
        kind: "tool",
        text: label,
        toolName,
        toolId: activityId,
        status: resolvedStatus,
        icon,
        at: now,
      };
      return { ...turn, active: true, items: [...turn.items, created] };
    },
    true,
  );
}

export function completeInsightTurn(
  store: InsightsStore,
  options: { replyId?: string; userMessageId?: string; error?: string; stopped?: boolean } = {},
  now = Date.now(),
): InsightsStore {
  const turnKey = options.userMessageId ?? store.activeTurnKey;
  if (!turnKey || !store.turns[turnKey]) {
    if (!options.error && !options.stopped) {
      return store.activeTurnKey ? { ...store, activeTurnKey: null } : store;
    }
    const fallbackKey = turnKey ?? PENDING_TURN_KEY;
    const seq = store.seq + 1;
    return upsertTurn(
      { ...store, seq },
      fallbackKey,
      (turn) => ({
        ...turn,
        replyId: options.replyId ?? turn.replyId,
        active: false,
        items: [
          ...turn.items,
          {
            id: `${options.stopped ? "stopped" : "error"}:${seq}`,
            kind: options.stopped ? "stopped" : "error",
            text: options.error || (options.stopped ? "Reply stopped" : "Turn ended"),
            status: options.stopped ? "info" : "error",
            icon: "warn",
            at: now,
          },
        ],
      }),
      false,
    );
  }

  const seq = store.seq + 1;
  return upsertTurn(
    { ...store, seq },
    turnKey,
    (turn) => {
      // A step still running when the turn ends has no confirmed outcome: it is neither shown as done nor as failed, and the
      // saved history settles it. The turn's own error row below is the one place the failure is stated.
      const settled = turn.items.map((item) =>
        item.status === "running" ? { ...item, status: "info" as InsightStatus } : item,
      );
      if (options.error) {
        const last = settled.at(-1);
        if (!last || last.kind !== "error" || last.text !== options.error) {
          settled.push({
            id: `error:${seq}`,
            kind: "error",
            text: options.error,
            status: "error",
            icon: "warn",
            at: now,
          });
        }
      } else if (options.stopped) {
        const last = settled.at(-1);
        if (!last || last.kind !== "stopped") {
          settled.push({
            id: `stopped:${seq}`,
            kind: "stopped",
            text: "Reply stopped",
            status: "info",
            icon: "warn",
            at: now,
          });
        }
      }
      return {
        ...turn,
        replyId: options.replyId ?? turn.replyId,
        active: false,
        items: settled,
      };
    },
    false,
  );
}

/** Shared by compact, Manual and Interactive Chat. A moved request has no second timeline of its own. */
export function resolveRowInsights(store: InsightsStore, placement: ActivityPlacement, rowId: string, busy: boolean) {
  return resolveTurnInsights(store, {
    owners: placement.owners.get(rowId) ?? [], group: placement.groups.get(rowId), busy,
  });
}

/**
 * Resolves the complete ordered Insights timeline for a turn by merging in-memory live insights
 * (public commentary, acknowledgment, progress, live tool_activity) with reconciled persisted
 * tool calls from history — guaranteeing zero duplication.
 */
export function resolveTurnInsights(
  store: InsightsStore,
  options: {
    userMessageId?: string;
    owners?: string[];
    replyMessageId?: string;
    group?: Group;
    busy: boolean;
  },
): { items: InsightEntry[]; active: boolean } {
  const { userMessageId, replyMessageId, group, busy } = options;
  let turn: TurnInsights | undefined;
  if (userMessageId && store.turns[userMessageId]) {
    turn = store.turns[userMessageId];
  } else if (replyMessageId) {
    turn = Object.values(store.turns).find((candidate) => candidate.replyId === replyMessageId);
  }
  if (!options.owners && !turn && busy && store.activeTurnKey && store.turns[store.activeTurnKey] && !userMessageId && !replyMessageId) {
    turn = store.turns[store.activeTurnKey];
  }

  const turns = options.owners ? options.owners.flatMap(id => store.turns[id] ?? []) : turn ? [turn] : [];
  const baseItems = turns.flatMap(t => t.items.map(item => ({ ...item })));
  const active = Boolean(group?.active || (busy && turns.some(t => t.active)));

  const persistedCalls: ToolCall[] = group?.calls ?? [];
  if (!persistedCalls.length) {
    return { items: baseItems, active };
  }

  // Reconcile persisted tool calls against any live tool items already captured in memory. A live step still running or
  // settled without an outcome (an interrupted turn) takes the saved outcome instead of leaving a second row beside it.
  const matchedBaseToolIndexes = new Set<number>();
  const appended: InsightEntry[] = [];
  const unsettled = (status: InsightStatus) => status === "running" || status === "info";
  const uncertain = (status: InsightStatus) => status === "unconfirmed" || status === "partial" || status === "partialUnknown";
  const refines = (previous: InsightStatus, next: InsightStatus) =>
    (unsettled(previous) && next !== "running") ||
    (uncertain(next) && (previous === "error" || previous === "ok" || (previous === "unconfirmed" && next === "partial") ||
      (next === "partialUnknown" && uncertain(previous))));

  // A steered turn can carry several requests. Every exact id match is
  // claimed first, so a same-named step from an earlier turn cannot take this turn's row and leave it repeated below it.
  const exactMatches = new Map<number, number>();
  persistedCalls.forEach((call, callIndex) => {
    const index = baseItems.findIndex(
      (item, idx) => !matchedBaseToolIndexes.has(idx) && item.kind === "tool" && item.toolId === (call.activityId ?? call.id),
    );
    if (index >= 0) {
      matchedBaseToolIndexes.add(index);
      exactMatches.set(callIndex, index);
    }
  });
  const shownInOtherTurns = new Set<string>();
  for (const other of Object.values(store.turns)) {
    if (turns.includes(other)) continue;
    for (const item of other.items) if (item.toolId) shownInOtherTurns.add(item.toolId);
  }

  for (const [callIndex, call] of persistedCalls.entries()) {
    const status = statusFromTool(call, active);
    const icon: InsightIcon = status === "error" || status === "refused" ? "warn" : classifyToolIcon(call.tool);
    const exactIndex = exactMatches.get(callIndex);
    if (exactIndex !== undefined) {
      if (refines(baseItems[exactIndex].status, status)) {
        baseItems[exactIndex] = { ...baseItems[exactIndex], status, icon };
      }
      continue;
    }
    // A step another turn already shows is not repeated in this one.
    if (shownInOtherTurns.has(call.activityId ?? call.id)) continue;

    // Fallback match by same tool name + outcome (handles history IDs that differ from transient activity IDs).
    const available = (item: InsightEntry, index: number) =>
      !call.activityId && !matchedBaseToolIndexes.has(index) && item.kind === "tool" && item.toolName === call.tool;
    // A definite failure and an uncertain result can arrive in either order. Match like
    // statuses before refining an older activity event which carried only "error".
    let fuzzyIndex = baseItems.findIndex((item, index) => available(item, index) && item.status === status);
    if (fuzzyIndex < 0 && status !== "running") {
      fuzzyIndex = baseItems.findIndex((item, index) => available(item, index) &&
        (refines(item.status, status) || refines(status, item.status)));
    }
    if (fuzzyIndex >= 0) {
      matchedBaseToolIndexes.add(fuzzyIndex);
      if (refines(baseItems[fuzzyIndex].status, status)) {
        baseItems[fuzzyIndex] = { ...baseItems[fuzzyIndex], status, icon };
      }
      continue;
    }

    appended.push({
      id: `tool:${call.activityId ?? call.id}`,
      kind: "tool",
      text: formatToolLabel(call.tool),
      toolName: call.tool,
      toolId: call.activityId ?? call.id,
      status,
      icon,
      at: 0,
    });
  }

  return {
    items: appended.length ? [...baseItems, ...appended] : baseItems,
    active,
  };
}

/**
 * How many failures the Activity and Insights headers report. Each failed or refused step counts once. The turn's own error
 * row repeats a failure the steps already show, so it counts only when no step explains it.
 */
export function failedCount(items: InsightEntry[]): number {
  const steps = items.filter((item) => item.kind === "tool" && (item.status === "error" || item.status === "refused")).length;
  return steps || (items.some((item) => item.kind === "error") ? 1 : 0);
}

/** The write a folded header must still flag: its receipt is unconfirmed or only partial. */
export function unsettledReceipt(items: InsightEntry[]): InsightEntry | undefined {
  return unsettledOf(items, (item) => item.status);
}

/** What the Voice server has reported during this call: tool steps running now and started so far. */
export type VoiceWork = { running: number; total: number };

/**
 * One Insights row for real Voice progress. The relay reports only that tool steps started or finished, so the row
 * counts them: no names, IDs, outcomes or success. A finished step may mean cleanup, so an empty count says "ended".
 */
export function voiceWorkInsights(work: VoiceWork | null | undefined): { items: InsightEntry[]; active: boolean } {
  if (!work || work.total < 1) return { items: [], active: false };
  const steps = (count: number) => (count === 1 ? "1 step" : `${count} steps`);
  const active = work.running > 0;
  return {
    active,
    items: [{
      id: "voice-work",
      kind: "progress",
      text: active ? `${steps(work.running)} running of ${work.total} started` : `${steps(work.total)} ended`,
      status: active ? "running" : "info",
      icon: "tool",
      at: 0,
    }],
  };
}
