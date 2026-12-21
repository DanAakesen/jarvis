import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeActivity, placeTools } from "../src/chat/tool-activity.ts";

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
      { id: "502", role: "user", text: "Also check this", toolCalls: [] },
      { id: "503", role: "assistant", text: "Both checked", toolCalls: [] },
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
