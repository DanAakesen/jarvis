import { test } from "node:test";
import assert from "node:assert/strict";
import { groupExchanges } from "../src/chat/chat-exchanges.ts";
import { mergeActivity, placeActivity, placeTools } from "../src/chat/tool-activity.ts";

import { emptyInsightsStore, failedCount, recordToolInsight, resolveRowInsights, resolveTurnInsights } from "../src/chat/chat-insights.ts";

test("History refines a live error without duplicating activity or changing definite results", () => {
  const event = { type: "tool-call-finished", activityId: "uuid", messageId: "100", toolName: "mail_send", outcome: "error" };
  const store = recordToolInsight(emptyInsightsStore(), event);
  const marked = { ...event, outcomeUnknown: true };
  const liveGroup = placeTools([{ id: "100", role: "user" }], buildLive([marked]), true).get("100");
  const liveStore = recordToolInsight(emptyInsightsStore(), marked);
  const liveItems = resolveTurnInsights(liveStore, { userMessageId: "100", group: liveGroup, busy: true }).items;
  assert.deepEqual(liveItems.map(item => item.status), ["unconfirmed"]);

  const mixed = recordToolInsight(store, { ...marked, activityId: "uuid-2" });
  const group = { active: false, calls: [
    { id: "1", tool: "mail_send", outcome: "unconfirmed" },
    { id: "2", tool: "mail_send", outcome: "error" },
  ] };
  const reordered = resolveTurnInsights(mixed, { userMessageId: "100", group, busy: false });
  assert.deepEqual(reordered.items.map(item => item.status), ["error", "unconfirmed"]);
  const toolCalls = [
    { id: "1", tool: "mail_send", outcome: "error", outcomeUnknown: true },
    { id: "2", tool: "vault_write", outcome: "error" },
    { id: "3", tool: "calendar_update_event", outcome: "ok" },
    { id: "4", tool: "mail_send", outcome: "refused" },
  ];
  const messages = [
    { id: "100", role: "user", toolCalls },
    { id: "101", role: "assistant", replyToTurnId: "100", toolCalls: [] },
  ];
  for (const live of [true, false]) {
    const group = placeTools(messages, live ? buildLive([event]) : [], false).get("101");
    const { items } = resolveTurnInsights(live ? store : emptyInsightsStore(), { userMessageId: "100", group, busy: false });
    assert.deepEqual(items.map(item => item.status), ["unconfirmed", "error", "ok", "refused"]);
    assert.equal(failedCount(items), 2);
  }
});

test("a stopped send stays on its request through reconnect, steering and cross-device continuation", () => {
  const send = { id: "1", tool: "mail_send", outcome: "ok" };
  const lookup = { id: "2", tool: "calendar_list_events", outcome: "ok" };
  const rows = [
    { id: "100", role: "user", toolCalls: [send] },
    { id: "101", role: "user", text: "What is two plus two?", toolCalls: [] },
    { id: "102", role: "assistant", text: "Four.", replyToTurnId: "101", toolCalls: [] },
    { id: "proactive", role: "assistant", text: "Your reminder", toolCalls: [] },
    { id: "103", role: "user", text: "Check my calendar", sourceTurnId: "103", toolCalls: [lookup] },
    { id: "104", role: "assistant", interrupted: true, toolCalls: [] },
    { id: "105", role: "user", text: "Just tomorrow", sourceTurnId: "103", toolCalls: [] },
    { id: "106", role: "assistant", replyToTurnId: "103", toolCalls: [] },
  ].map(row => ({ ...row, sessionId: "7", channel: "chat" }));
  assert.deepEqual([...placeTools(rows.slice(0, 2), [], true).keys()], ["100"]);
  const staleStart = [{ id: "live", messageId: "100", tool: "mail_send" }];
  assert.deepEqual(placeTools(rows, staleStart, true).get("100"), { calls: [send], active: false });
  for (const live of [[], [{ ...send, id: "uuid", messageId: "100" }]]) {
    const placed = placeTools(rows, live, false);
    assert.deepEqual(placed, new Map([
      ["100", { calls: [send], active: false }],
      ["106", { calls: [lookup], active: false }],
    ]));
  }
});

test("A, B, late answer A, answer B show B's unconfirmed send exactly once in the exchange and timeline", () => {
  const event = { type: "tool-call-finished", toolName: "mail_send", messageId: "B", activityId: "uuid", outcome: "error", outcomeUnknown: true };
  const rows = [
    { id: "A", role: "user", toolCalls: [] },
    { id: "B", role: "user", toolCalls: [{ id: "21", tool: "mail_send", outcome: "error", outcomeUnknown: true }] },
    { id: "late", role: "assistant", replyToTurnId: "A", toolCalls: [] },
    { id: "answer", role: "assistant", replyToTurnId: "B", toolCalls: [] },
    { id: "proactive", role: "assistant", toolCalls: [] },
  ];
  assert.deepEqual(groupExchanges(rows).map(group => group.messages.map(m => m.id)), [["A", "late"], ["B", "answer"], ["proactive"]]);
  for (const events of [[event], []]) {
    const store = events.reduce((s, e) => recordToolInsight(s, e), emptyInsightsStore());
    for (const count of [3, 5]) {
      const page = rows.slice(0, count);
      const placement = placeActivity(page, buildLive(events), false);
      const shown = page.flatMap(row => resolveRowInsights(store, placement, row.id, false).items.map(item => [row.id, item.status]));
      assert.deepEqual(shown, [[count === 3 ? "B" : "answer", "unconfirmed"]]);
    }
  }
});

test("unlinked replies and Voice preambles cannot consume stopped or ambiguous actions", () => {
  for (const channel of ["chat", "voice"]) {
    const rows = [
      { id: "A", role: "user", toolCalls: [{ id: "11", tool: "mail_send", outcome: "ok" }] },
      { id: "B", role: "user" },
      { id: "four", role: "assistant" },
    ].map(row => ({ ...row, channel }));
    assert.deepEqual([...placeTools(rows, [], false).keys()], ["A"]);
    if (channel === "voice") assert.deepEqual([...placeTools([rows[0], rows[2]], [], false).keys()], ["A"]);
  }
});

test("structured Calendar errors preserve known partial completion and separate missing acknowledgements", () => {
  for (const outcome of ["error", "ok"]) {
    const event = { type: "tool-call-finished", toolName: "calendar_create_events", messageId: "A", activityId: "uuid", outcome, status: "partial" };
    const unknown = { ...event, status: undefined, outcomeUnknown: true };
    for (const events of [[event, unknown], [unknown, event]]) {
      const store = events.reduce((s, e) => recordToolInsight(s, e), emptyInsightsStore());
      assert.equal(store.turns.A.items[0].status, "partialUnknown");
    }
    const known = buildLive([event, event]);
    assert.equal(known[0].status, "partial");
    assert.equal(known[0].outcomeUnknown, undefined);
    for (const outcomeUnknown of [undefined, true]) {
      const finish = { ...event, outcomeUnknown };
      const live = buildLive([event, finish, event]);
      const rows = [{ id: "A", role: "user", toolCalls: [{ id: "12", tool: event.toolName, outcome }] }];
      const placement = placeActivity(rows, live, false);
      const status = outcomeUnknown ? "partialUnknown" : "partial";
      assert.deepEqual(placement.groups.get("A").calls.map(c => c.outcome), [status]);
      const store = [event, finish, event].reduce((s, e) => recordToolInsight(s, e), emptyInsightsStore());
      assert.deepEqual(resolveRowInsights(store, placement, "A", false).items.map(i => i.status), [status]);
    }
  }
});

test("uncertainty survives duplicate finishes, SQL id changes and reordered distinct attempts", () => {
  const plain = { type: "tool-call-finished", toolName: "mail_send", messageId: "A", activityId: "uuid", outcome: "error" };
  const marked = { ...plain, outcomeUnknown: true };
  for (const events of [[plain, marked], [marked, plain]]) {
    const live = buildLive(events);
    const store = events.reduce((s, e) => recordToolInsight(s, e), emptyInsightsStore());
    assert.equal(live.length, 1);
    assert.equal(live[0].outcomeUnknown, true);
    for (const id of ["uuid", "21"]) {
      const rows = [{ id: "A", role: "user", toolCalls: [{ id, tool: "mail_send", outcome: "error" }] }];
      const placement = placeActivity(rows, live, false);
      assert.equal(placement.groups.get("A").calls[0].outcome, "unconfirmed");
      assert.deepEqual(resolveRowInsights(store, placement, "A", false).items.map(i => i.status), ["unconfirmed"]);
    }
  }
  const rows = [{ id: "A", role: "user", toolCalls: [
    { id: "1", tool: "mail_send", outcome: "error", outcomeUnknown: true },
    { id: "2", tool: "mail_send", outcome: "error" },
    { id: "3", tool: "calendar_create_events", outcome: "ok", status: "partial", outcomeUnknown: true },
    { id: "4", tool: "calendar_create_event", outcome: "ok", outcomeUnknown: true },
  ] }];
  const live = buildLive([{ ...plain, activityId: "second" }, marked]);
  const group = placeTools(rows, live, false).get("A");
  assert.deepEqual(group.calls.map(c => c.outcome), ["unconfirmed", "error", "partialUnknown", "unconfirmed"]);
});

function buildLive(events) {
  return events.reduce((acc, event) => mergeActivity(acc, event), []);
}

test("finalized history replaces live UUIDs for repeated browser and search sequence (4 real => 4, not 8)", () => {
  const live = buildLive([
    { type: "tool-call-started", activityId: "uuid-1", toolName: "browser_do", messageId: "100" },
    { type: "tool-call-finished", activityId: "uuid-1", toolName: "browser_do", messageId: "100", outcome: "ok" },
    { type: "tool-call-started", activityId: "uuid-2", toolName: "web_search", messageId: "100" },
    { type: "tool-call-finished", activityId: "uuid-2", toolName: "web_search", messageId: "100", outcome: "ok" },
    { type: "tool-call-started", activityId: "uuid-3", toolName: "browser_do", messageId: "100" },
    { type: "tool-call-finished", activityId: "uuid-3", toolName: "browser_do", messageId: "100", outcome: "ok" },
    { type: "tool-call-started", activityId: "uuid-4", toolName: "web_search", messageId: "100" },
    { type: "tool-call-finished", activityId: "uuid-4", toolName: "web_search", messageId: "100", outcome: "ok" },
  ]);

  const persisted = [
    { id: "501", tool: "browser_do", outcome: "ok" },
    { id: "502", tool: "web_search", outcome: "ok" },
    { id: "503", tool: "browser_do", outcome: "ok" },
    { id: "504", tool: "web_search", outcome: "ok" },
  ];

  // After history refresh, assistant reply carries toolCalls: [] (even when historical stays false in the same session).
  const messages = [
    { id: "100", role: "user", text: "Check both pages", historical: false, toolCalls: persisted },
    { id: "101", role: "assistant", text: "Done", historical: false, toolCalls: [] },
  ];

  const placed = placeTools(messages, live, false);
  const group = placed.get("101");
  assert.ok(group);
  assert.equal(group.active, false);
  assert.deepEqual(group.calls, persisted);

  // If a live event was left dangling (missed finish SSE), finalized history still replaces it cleanly.
  const withDanglingLive = [...live, { id: "uuid-5", messageId: "100", tool: "web_search" }];
  assert.deepEqual(placeTools(messages, withDanglingLive, false).get("101")?.calls, persisted);
});

test("partial history preserves live-only steps while streaming, after SSE done before history refresh, and during continuation", () => {
  const live = [
    { id: "uuid-1", messageId: "200", tool: "browser_do", outcome: "ok" },
    { id: "uuid-2", messageId: "200", tool: "web_search", outcome: "ok" },
    { id: "uuid-3", messageId: "200", tool: "browser_do", outcome: "ok" },
    { id: "uuid-4", messageId: "200", tool: "web_search" },
  ];
  const partialPersisted = [
    { id: "601", tool: "browser_do", outcome: "ok" },
    { id: "602", tool: "web_search", outcome: "ok" },
  ];

  // Mid-turn history poll while streaming: persisted prefix + live-only finished + live-only running.
  const streaming = placeTools(
    [{ id: "200", role: "user", text: "Research this", toolCalls: partialPersisted }],
    live,
    true
  ).get("200");
  assert.ok(streaming);
  assert.equal(streaming.active, true);
  assert.deepEqual(
    streaming.calls.map((c) => [c.id, c.tool, c.outcome]),
    [
      ["601", "browser_do", "ok"],
      ["602", "web_search", "ok"],
      ["uuid-3", "browser_do", "ok"],
      ["uuid-4", "web_search", undefined],
    ]
  );

  // Mid-turn history poll when all live calls so far are already persisted must keep active=true while busy.
  const caughtUp = placeTools(
    [{ id: "200", role: "user", text: "Research this", toolCalls: partialPersisted }],
    live.slice(0, 2),
    true
  ).get("200");
  assert.equal(caughtUp?.active, true);
  assert.deepEqual(caughtUp?.calls, partialPersisted);

  // Right after SSE done (reply has no toolCalls array yet, historical is false), keep live-only tail until history arrives.
  const preRefresh = placeTools(
    [
      { id: "200", role: "user", text: "Research this", historical: false, toolCalls: partialPersisted },
      { id: "201", role: "assistant", text: "Answer", historical: false },
    ],
    live.slice(0, 3),
    false
  ).get("201");
  assert.deepEqual(
    preRefresh?.calls.map((c) => c.id),
    ["601", "602", "uuid-3"]
  );

  // Continued turn (busy=true with intermediate history-confirmed reply and no later user message) keeps running live call.
  const continued = placeTools(
    [
      { id: "200", role: "user", text: "Research this", historical: false, toolCalls: partialPersisted },
      { id: "201", role: "assistant", text: "Working on it", historical: false, toolCalls: [] },
    ],
    live,
    true
  ).get("201");
  assert.equal(continued?.active, true);
  assert.deepEqual(
    continued?.calls.map((c) => c.id),
    ["601", "602", "uuid-3", "uuid-4"]
  );
});

test("same-tool retries preserve errors, refusals, genuine repeats, and ordering", () => {
  const persisted = [
    { id: "701", tool: "browser_do", outcome: "error" },
    { id: "702", tool: "browser_do", outcome: "refused" },
    { id: "703", tool: "browser_do", outcome: "ok" },
  ];
  const live = [
    { id: "uuid-1", messageId: "300", tool: "browser_do", outcome: "error" },
    { id: "uuid-2", messageId: "300", tool: "browser_do", outcome: "refused" },
    { id: "uuid-3", messageId: "300", tool: "browser_do", outcome: "ok" },
  ];

  const complete = placeTools(
    [
      { id: "300", role: "user", text: "Try again", toolCalls: persisted },
      { id: "301", role: "assistant", text: "Succeeded on third try", toolCalls: [] },
    ],
    live,
    false
  ).get("301");
  assert.deepEqual(complete?.calls, persisted);

  // Two genuine error retries of the same tool with only the first persisted so far must not collapse the second.
  const partialRetry = placeTools(
    [{ id: "300", role: "user", text: "Try again", toolCalls: [{ id: "701", tool: "browser_do", outcome: "error" }] }],
    [
      { id: "uuid-1", messageId: "300", tool: "browser_do", outcome: "error" },
      { id: "uuid-2", messageId: "300", tool: "browser_do", outcome: "error" },
      { id: "uuid-3", messageId: "300", tool: "browser_do" },
    ],
    true
  ).get("300");
  assert.deepEqual(
    partialRetry?.calls.map((c) => [c.id, c.outcome]),
    [
      ["701", "error"],
      ["uuid-2", "error"],
      ["uuid-3", undefined],
    ]
  );
});

test("preserves opened_unverified warnings across verified and unverified browser calls", () => {
  const live = buildLive([
    { type: "tool-call-started", activityId: "uuid-1", toolName: "browser_do", messageId: "400" },
    { type: "tool-call-finished", activityId: "uuid-1", toolName: "browser_do", messageId: "400", outcome: "ok" },
    { type: "tool-call-started", activityId: "uuid-2", toolName: "browser_do", messageId: "400" },
    {
      type: "tool-call-finished",
      activityId: "uuid-2",
      toolName: "browser_do",
      messageId: "400",
      outcome: "ok",
      status: "opened_unverified",
    },
  ]);

  // Partial history with only the verified call persisted keeps the live opened_unverified call intact.
  const partial = placeTools(
    [{ id: "400", role: "user", text: "Open links", toolCalls: [{ id: "801", tool: "browser_do", outcome: "ok" }] }],
    live,
    true
  ).get("400");
  assert.deepEqual(
    partial?.calls.map((c) => [c.id, c.status]),
    [
      ["801", undefined],
      ["uuid-2", "opened_unverified"],
    ]
  );

  // Finalized history preserves opened_unverified both when persisted carries it and defensively if persisted omitted status.
  const persistedMissingStatus = [
    { id: "801", tool: "browser_do", outcome: "ok" },
    { id: "802", tool: "browser_do", outcome: "ok" },
  ];
  const finalized = placeTools(
    [
      { id: "400", role: "user", text: "Open links", toolCalls: persistedMissingStatus },
      { id: "401", role: "assistant", text: "Opened", toolCalls: [] },
    ],
    live,
    false
  ).get("401");
  assert.deepEqual(finalized?.calls, [
    { id: "801", tool: "browser_do", outcome: "ok" },
    { id: "802", tool: "browser_do", outcome: "ok", status: "opened_unverified" },
  ]);
});

test("deduplicates same IDs and never collapses across different user message IDs", () => {
  // Same ID in persisted and live deduplicates and upgrades outcome / preserves status.
  const sameId = placeTools(
    [{ id: "500", role: "user", text: "Check", toolCalls: [{ id: "same-1", tool: "browser_do", outcome: "ok" }] }],
    [
      { id: "same-1", messageId: "500", tool: "browser_do" },
      { id: "same-1", messageId: "500", tool: "browser_do", outcome: "ok", status: "opened_unverified" },
    ],
    true
  ).get("500");
  assert.deepEqual(sameId?.calls, [{ id: "same-1", tool: "browser_do", outcome: "ok", status: "opened_unverified" }]);

  // Steered user message (502) in the same turn as 501 must never reconcile against 501's persisted tool call.
  const steered = placeTools(
    [
      { id: "501", role: "user", text: "First", toolCalls: [{ id: "901", tool: "web_search", outcome: "ok" }] },
      { id: "502", role: "user", text: "Also check this", sourceTurnId: "501", toolCalls: [] },
      { id: "503", role: "assistant", text: "Both checked", replyToTurnId: "501", toolCalls: [] },
    ],
    [
      { id: "uuid-a", messageId: "501", tool: "web_search", outcome: "ok" },
      { id: "uuid-b", messageId: "502", tool: "web_search", outcome: "ok" },
    ],
    false
  ).get("503");
  assert.deepEqual(
    steered?.calls.map((c) => c.id),
    ["901", "uuid-b"]
  );
});

test("supports history-only and live-only turns", () => {
  const historyOnly = placeTools(
    [
      {
        id: "600",
        role: "user",
        text: "Earlier",
        historical: true,
        toolCalls: [
          { id: "950", tool: "browser_do", outcome: "ok" },
          { id: "951", tool: "web_search", outcome: "error" },
        ],
      },
      { id: "601", role: "assistant", text: "Earlier reply", historical: true, toolCalls: [] },
    ],
    [],
    false
  ).get("601");
  assert.equal(historyOnly?.active, false);
  assert.deepEqual(historyOnly?.calls, [
    { id: "950", tool: "browser_do", outcome: "ok" },
    { id: "951", tool: "web_search", outcome: "error" },
  ]);

  const liveOnly = placeTools(
    [{ id: "602", role: "user", text: "Now" }],
    [
      { id: "uuid-1", messageId: "602", tool: "browser_do", outcome: "ok" },
      { id: "uuid-2", messageId: "602", tool: "web_search" },
    ],
    true
  ).get("602");
  assert.equal(liveOnly?.active, true);
  assert.deepEqual(
    liveOnly?.calls.map((c) => [c.id, c.outcome]),
    [
      ["uuid-1", "ok"],
      ["uuid-2", undefined],
    ]
  );
});

test("an interrupted step is replaced by the saved step of the same tool once no turn is running", () => {
  const messages = [{ id: "700", role: "user", text: "Search", toolCalls: [{ id: "960", tool: "web_search", outcome: "ok" }] }];
  const live = [{ id: "uuid-1", messageId: "700", tool: "web_search" }];

  assert.deepEqual(placeTools(messages, live, false).get("700")?.calls.map((c) => c.id), ["960"], "one step, not the saved one beside a running copy");
  assert.deepEqual(placeTools(messages, live, true).get("700")?.calls.map((c) => c.id), ["960", "uuid-1"], "while the turn runs, the live step is still running");
  assert.deepEqual(
    placeTools([{ ...messages[0], toolCalls: [] }], live, false).get("700")?.calls.map((c) => c.id),
    ["uuid-1"],
    "with nothing saved yet the unconfirmed step stays listed"
  );
});
