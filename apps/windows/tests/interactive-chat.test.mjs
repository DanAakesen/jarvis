import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { markLeadParagraph, markMoments } from "../src/ui/lead-paragraph.ts";
import { exchangeAtLine, exchangeScrollTop, groupExchanges } from "../src/chat/chat-exchanges.ts";
import {
  completeInsightTurn,
  emptyInsightsStore,
  failedCount,
  formatToolLabel,
  recordPublicUpdate,
  recordToolInsight,
  resolveTurnInsights,
  startInsightTurn,
  unsettledReceipt,
  voiceWorkInsights,
} from "../src/chat/chat-insights.ts";

test("voice progress is one aggregate row built only from counts: no ids, names, outcomes or success", () => {
  assert.deepEqual(voiceWorkInsights(null), { items: [], active: false });
  assert.deepEqual(voiceWorkInsights({ running: 0, total: 0 }), { items: [], active: false });
  const running = voiceWorkInsights({ running: 1, total: 3 });
  assert.equal(running.active, true);
  assert.equal(running.items.length, 1);
  assert.equal(running.items[0].text, "1 step running of 3 started");
  assert.equal(running.items[0].status, "running");
  const ended = voiceWorkInsights({ running: 0, total: 3 });
  assert.equal(ended.active, false);
  assert.equal(ended.items[0].text, "3 steps ended");
  assert.equal(ended.items[0].status, "info");
});

test("insights capture real public commentary/progress and update tool_activity in place with accurate status", () => {
  let store = startInsightTurn(emptyInsightsStore(), "user-1");
  store = recordPublicUpdate(store, "acknowledgment", "Checking your calendar for tomorrow.", 1000);
  store = recordPublicUpdate(store, "acknowledgment", "Checking your calendar for tomorrow.", 1005); // duplicate ignored
  store = recordPublicUpdate(store, "commentary", "   ", 1010); // blank ignored
  store = recordToolInsight(store, {
    type: "tool-call-started",
    activityId: "act-1",
    toolName: "calendar_list_events",
    messageId: "user-1",
  }, 1020);
  store = recordPublicUpdate(store, "progress", "Comparing travel window", 1030);
  store = recordToolInsight(store, {
    type: "tool-call-finished",
    activityId: "act-1",
    toolName: "calendar_list_events",
    messageId: "user-1",
    outcome: "ok",
  }, 1040);
  store = recordToolInsight(store, {
    type: "tool-call-started",
    activityId: "act-2",
    toolName: "browser_do",
    messageId: "user-1",
  }, 1050);
  store = recordToolInsight(store, {
    type: "tool-call-finished",
    activityId: "act-2",
    toolName: "browser_do",
    messageId: "user-1",
    outcome: "ok",
    status: "opened_unverified",
  }, 1060);
  store = recordToolInsight(store, {
    type: "tool-call-started",
    activityId: "act-3",
    toolName: "mail_search",
    messageId: "user-1",
  }, 1070);
  store = recordToolInsight(store, {
    type: "tool-call-finished",
    activityId: "act-3",
    toolName: "mail_search",
    messageId: "user-1",
    outcome: "refused",
  }, 1080);

  const live = resolveTurnInsights(store, { userMessageId: "user-1", busy: true });
  assert.equal(live.active, true);
  assert.equal(live.items.length, 5);
  assert.deepEqual(
    live.items.map((item) => [item.kind, item.text, item.status]),
    [
      ["acknowledgment", "Checking your calendar for tomorrow.", "info"],
      ["tool", formatToolLabel("calendar_list_events"), "ok"],
      ["progress", "Comparing travel window", "info"],
      ["tool", formatToolLabel("browser_do"), "unverified"],
      ["tool", formatToolLabel("mail_search"), "refused"],
    ]
  );

  // Completing the turn binds insights to both userMessageId and replyId and keeps them in memory.
  store = completeInsightTurn(store, { replyId: "reply-1" });
  const retained = resolveTurnInsights(store, {
    userMessageId: "user-1",
    replyMessageId: "reply-1",
    // Persisted toolCalls from history refresh must not duplicate already-retained tool items.
    group: {
      active: false,
      calls: [
        { id: "persisted-1", tool: "calendar_list_events", outcome: "ok" },
        { id: "persisted-2", tool: "browser_do", outcome: "ok", status: "opened_unverified" },
        { id: "persisted-3", tool: "mail_search", outcome: "refused" },
      ],
    },
    busy: false,
  });
  assert.equal(retained.active, false);
  assert.equal(retained.items.length, 5);
  assert.equal(retained.items.filter((item) => item.kind === "tool").length, 3);
});

test("insights settle interrupted or errored turns cleanly and isolate consecutive turns", () => {
  let store = startInsightTurn(emptyInsightsStore(), "u-err");
  store = recordToolInsight(store, {
    type: "tool-call-started",
    activityId: "a-1",
    toolName: "web_search",
    messageId: "u-err",
  }, 2000);
  store = completeInsightTurn(store, { error: "Connection dropped" }, 2010);

  const errored = resolveTurnInsights(store, { userMessageId: "u-err", busy: false });
  assert.equal(errored.active, false);
  assert.equal(errored.items.length, 2);
  assert.equal(errored.items[0].status, "info", "a step the turn never confirmed is not claimed as failed");
  assert.equal(errored.items[1].kind, "error");
  assert.equal(errored.items[1].text, "Connection dropped");

  // Starting turn 2 must not bleed into turn 1 or carry turn 1's entries forward.
  store = startInsightTurn(store, "u-2");
  store = recordPublicUpdate(store, "commentary", "Second turn commentary", 3000);
  const turn2 = resolveTurnInsights(store, { userMessageId: "u-2", busy: true });
  assert.equal(turn2.active, true);
  assert.deepEqual(turn2.items.map((i) => i.text), ["Second turn commentary"]);

  const stillTurn1 = resolveTurnInsights(store, { userMessageId: "u-err", busy: true });
  assert.equal(stillTurn1.active, false);
  assert.equal(stillTurn1.items.length, 2);
});

test("a failed tool is counted once in a mixed turn, and the turn's own error never doubles it", () => {
  const tool = (store, id, name, outcome) => {
    store = recordToolInsight(store, { type: "tool-call-started", activityId: id, toolName: name, messageId: "u-mix" }, 100);
    return outcome ? recordToolInsight(store, { type: "tool-call-finished", activityId: id, toolName: name, messageId: "u-mix", outcome }, 110) : store;
  };
  let store = startInsightTurn(emptyInsightsStore(), "u-mix");
  store = tool(store, "m-1", "calendar_list_events", "ok");
  store = tool(store, "m-2", "mail_search", "error");
  store = tool(store, "m-3", "notes_search", "ok");
  store = completeInsightTurn(store, { error: "The turn ended" }, 200);

  const mixed = resolveTurnInsights(store, { userMessageId: "u-mix", busy: false });
  assert.deepEqual(mixed.items.filter((item) => item.kind === "tool").map((item) => item.status), ["ok", "error", "ok"]);
  assert.equal(mixed.items.filter((item) => item.kind === "error").length, 1, "one error row, however many steps ended");
  assert.equal(failedCount(mixed.items), 1, "one failed step is one failure, not two");

  const refused = recordToolInsight(startInsightTurn(emptyInsightsStore(), "u-r"), { type: "tool-call-finished", activityId: "r-1", toolName: "browser_do", messageId: "u-r", outcome: "refused" }, 10);
  assert.equal(failedCount(resolveTurnInsights(refused, { userMessageId: "u-r", busy: false }).items), 1);

  const onlyError = completeInsightTurn(startInsightTurn(emptyInsightsStore(), "u-e"), { error: "Connection dropped" }, 10);
  assert.equal(failedCount(resolveTurnInsights(onlyError, { userMessageId: "u-e", busy: false }).items), 1, "a turn that failed before any step still reports it");
  assert.equal(failedCount(resolveTurnInsights(tool(startInsightTurn(emptyInsightsStore(), "u-mix"), "ok-1", "notes_search", "ok"), { userMessageId: "u-mix", busy: false }).items), 0);
});

test("an interrupted step takes the saved outcome as one row and is never shown as failed before history confirms it", () => {
  for (const outcome of ["ok", "error"]) {
    let store = startInsightTurn(emptyInsightsStore(), "u-int");
    store = recordToolInsight(store, { type: "tool-call-started", activityId: "live-1", toolName: "web_search", messageId: "u-int" }, 10);
    store = completeInsightTurn(store, { error: "The reply was interrupted. Reconnect to check its status." }, 20);

    const before = resolveTurnInsights(store, { userMessageId: "u-int", busy: false });
    assert.equal(before.items[0].status, "info");
    assert.equal(failedCount(before.items), 1, "only the turn's own interruption is reported");

    // The saved turn arrives under a different id than the transient activity.
    const after = resolveTurnInsights(store, {
      userMessageId: "u-int",
      group: { active: false, calls: [{ id: "saved-1", tool: "web_search", outcome }] },
      busy: false,
    });
    assert.deepEqual(after.items.filter((item) => item.kind === "tool").map((item) => item.status), [outcome], "one row per tool, with the saved outcome");
    assert.equal(after.items.filter((item) => item.kind === "error").length, 1);
    assert.equal(failedCount(after.items), 1);
  }
});

test("a second unanswered turn with the same tools keeps its own rows once and never repeats the first turn's", () => {
  let store = emptyInsightsStore();
  const turn = (store, user, ids) => {
    store = startInsightTurn(store, user);
    ids.forEach(([id, name, outcome]) => {
      store = recordToolInsight(store, { type: "tool-call-started", activityId: id, toolName: name, messageId: user }, 10);
      store = recordToolInsight(store, { type: "tool-call-finished", activityId: id, toolName: name, messageId: user, outcome }, 20);
    });
    return completeInsightTurn(store, { userMessageId: user, error: "The turn ended" }, 30);
  };
  store = turn(store, "u-1", [["a-1", "mail_search", "ok"], ["a-2", "workspace_command", "error"]]);
  store = turn(store, "u-2", [["b-1", "mail_search", "ok"], ["b-2", "workspace_command", "error"]]);

  // With no reply between them the two turns share one group, which holds both turns' steps in order.
  const group = { active: false, calls: ["a-1", "a-2", "b-1", "b-2"].map((id, i) => ({ id, tool: i % 2 ? "workspace_command" : "mail_search", outcome: i % 2 ? "error" : "ok", messageId: id.startsWith("a") ? "u-1" : "u-2" })) };
  const second = resolveTurnInsights(store, { userMessageId: "u-2", group, busy: false });
  assert.deepEqual(second.items.map((item) => item.toolId ?? item.kind), ["b-1", "b-2", "error"], "the second turn lists its own steps once, then its error");
  assert.equal(failedCount(second.items), 1);
});

test("history-only turns without live insights fall back cleanly to persisted tool calls", () => {
  const historical = resolveTurnInsights(emptyInsightsStore(), {
    userMessageId: "old-u",
    replyMessageId: "old-r",
    group: {
      active: false,
      calls: [
        { id: "h-1", tool: "notes_search", outcome: "ok" },
        { id: "h-2", tool: "browser_do", outcome: "error" },
      ],
    },
    busy: false,
  });
  assert.equal(historical.active, false);
  assert.deepEqual(
    historical.items.map((i) => [i.kind, i.text, i.status]),
    [
      ["tool", formatToolLabel("notes_search"), "ok"],
      ["tool", formatToolLabel("browser_do"), "error"],
    ]
  );
});

test("the inline updates list never reads an unconfirmed or partial receipt as done", () => {
  const receipts = [[{ outcomeUnknown: true }, "unconfirmed"], [{ status: "partial" }, "partial"], [{ status: "partial", outcomeUnknown: true }, "partialUnknown"]];
  for (const [receipt, status] of receipts) {
    const saved = { id: "s-1", tool: "calendar_create_event", outcome: "ok", ...receipt };
    const live = recordToolInsight(startInsightTurn(emptyInsightsStore(), "u-1"),
      { type: "tool-call-finished", activityId: "s-1", toolName: saved.tool, messageId: "u-1", outcome: "ok", ...receipt }, 10);
    assert.equal(resolveTurnInsights(live, { userMessageId: "u-1", busy: false }).items[0].status, status);
    const history = resolveTurnInsights(emptyInsightsStore(), { userMessageId: "old", group: { active: false, calls: [saved] }, busy: false });
    assert.equal(history.items[0].status, status);
    assert.equal(unsettledReceipt(history.items)?.status, status);
  }
  const done = resolveTurnInsights(emptyInsightsStore(), { userMessageId: "old", group: { active: false, calls: [{ id: "s-2", tool: "calendar_create_event", outcome: "ok" }] }, busy: false });
  assert.equal(unsettledReceipt(done.items), undefined);
});

test("lead paragraph marks only a short clean opening paragraph and never changes content", () => {
  const text = (value) => ({ type: "text", value });
  const el = (tagName, ...children) => ({ type: "element", tagName, properties: {}, children });
  const run = (...blocks) => { const tree = { type: "root", children: blocks }; markLeadParagraph()(tree); return tree; };
  const classOf = (node) => node.properties.className;

  const clean = run(el("p", text("Your week is mostly clear. ")), el("ul", el("li", text("Mon"))));
  assert.deepEqual(classOf(clean.children[0]), ["jv-lead"]);
  assert.equal(clean.children[0].children[0].value, "Your week is mostly clear. ");

  assert.equal(classOf(run(el("p", text("Short reply."))).children[0]), undefined, "a single paragraph stays natural");
  assert.equal(classOf(run(el("p", text("Here is the list:")), el("ul")).children[0]), undefined, "a lead-in to a list is not a lead");
  assert.equal(classOf(run(el("p", text("See "), el("code", text("npm test"))), el("p", text("x"))).children[0]), undefined, "inline code is left alone");
  assert.equal(classOf(run(el("p", text("x".repeat(200))), el("p", text("y"))).children[0]), undefined, "long paragraphs are not leads");
});

test("a two-sentence lead splits into spans and times are wrapped without changing a word", () => {
  const text = (value) => ({ type: "text", value });
  const el = (tagName, ...children) => ({ type: "element", tagName, properties: {}, children });
  const words = (node) => node.type === "text" ? node.value : (node.children ?? []).map(words).join("");

  const lead = el("p", text("Row at five. Take the evening slowly."));
  const tree = { type: "root", children: [lead, el("p", text("The boat leaves at 18:35 and 6:30 pm, not 18:355."), el("code", text("19:00")))] };
  markLeadParagraph()(tree);
  markMoments()(tree);
  assert.deepEqual(lead.children.map((c) => c.properties?.className?.[0] ?? "text"), ["jv-lead__a", "text", "jv-lead__b"]);
  assert.equal(words(lead), "Row at five. Take the evening slowly.");
  const body = tree.children[1];
  assert.deepEqual(body.children.filter((c) => c.properties?.className?.[0] === "jv-time").map(words), ["18:35", "6:30 pm"]);
  assert.equal(words(body), "The boat leaves at 18:35 and 6:30 pm, not 18:355.19:00");
  assert.ok(!JSON.stringify(body.children.at(-1)).includes("jv-time"), "code keeps its text");

  const long = el("p", text("Here is what I have for the cabin weekend, in the order it will matter."));
  markLeadParagraph()({ type: "root", children: [long, el("p", text("x"))] });
  assert.ok(long.properties.className.includes("jv-lead--long"), "a longer lead reads at a calmer size");
});

test("exchanges open at each user message and keep late proactive replies apart", () => {
  const minute = 60000, base = Date.parse("2026-01-01T10:00:00Z");
  const m = (id, role, min) => ({ id, role, at: new Date(base + min * minute).toISOString() });
  const rows = [m("a", "user", 0), m("b", "assistant", 1), m("c", "assistant", 3), m("d", "user", 5), m("e", "assistant", 6), m("f", "assistant", 60)];
  const groups = groupExchanges(rows);
  assert.deepEqual(groups.map((g) => [g.question?.id, g.replies.map((r) => r.id)]), [["a", ["b", "c"]], ["d", ["e"]], [undefined, ["f"]]]);
});
test("exchange scroll anchors rest above their start, stay inside the content and name the exchange on the reading line", () => {
  assert.equal(exchangeScrollTop(900, 400, 24), 376);
  assert.equal(exchangeScrollTop(900, 10, 24), 0, "never above the top");
  assert.equal(exchangeScrollTop(300, 400, 24), 300, "never past the end");
  const starts = [0, 500, 1200];
  assert.equal(exchangeAtLine(starts, 0, 64, 600, 2000), 0);
  assert.equal(exchangeAtLine(starts, 440, 64, 600, 2000), 1, "the line has reached the second exchange");
  assert.equal(exchangeAtLine(starts, 1000, 64, 600, 2000), 1);
  assert.equal(exchangeAtLine(starts, 1140, 64, 600, 2000), 2);
  assert.equal(exchangeAtLine(starts, 2000, 64, 600, 2000), 2, "at the end the newest exchange counts as read");
  assert.equal(exchangeAtLine([0, 500, 1990], 2000, 64, 600, 2000), 2, "a last exchange that starts in view counts as read at the end");
});

test("Chat is one stable transcript: every loaded turn uses the full message components and nothing is previewed in it", () => {
  const chatView = readFileSync(new URL("../src/chat/ChatView.tsx", import.meta.url), "utf8");
  const horizon = readFileSync(new URL("../src/design/horizon-chat.css", import.meta.url), "utf8");
  const chat = readFileSync(new URL("../src/design/chat.css", import.meta.url), "utf8");
  const synapse = readFileSync(new URL("../src/design/synapse.css", import.meta.url), "utf8");
  assert.doesNotMatch(chatView, /jv-ic-earlier|jv-ic-cue|Open exchange|Show more|data-prior-exchange|isActiveExchange|is-active-exchange/);
  assert.doesNotMatch(horizon + chat, /jv-ic-earlier|jv-ic-cue|is-active-exchange/);
  assert.match(chatView, /const start=synapse\|\|firstId==="all"\?0:/, "full Chat never hides a loaded turn");
  assert.match(chatView, /data-exchange-start=\{synapse&&!browserOpen&&exchangeStarts\.has\(message\.id\)\?message\.id:undefined\}/);
  assert.match(chatView, /goTo=\(index:number\)=>\{[\s\S]*?el\.scrollTo\(/, "navigation scrolls the transcript");
  assert.doesNotMatch(chatView, /setFocusId|focusKey/, "navigation no longer swaps the exchange on screen");
  // A reply keeps one lead and one width for good, so a new reply never restyles the ones above it.
  assert.doesNotMatch(horizon + synapse, /\.jv-lead[^{]*\{[^}]*clamp\((?:3\d|4\d|5\d|6\d|7\d)px/, "no poster-size lead");
  assert.doesNotMatch(horizon + synapse, /is-synapse[^{]*\.jv-turn[^{]*\{[^}]*(?:opacity|filter)\s*:\s*0?\.\d/, "no turn is faded");
  // A jump moves the transcript only: scrollIntoView would also move the page and take the header away.
  assert.doesNotMatch(chatView, /row\.scrollIntoView/);
  // The conversation starts under the orb's band; its top only feathers as far as the scroll has carried content past it.
  assert.match(synapse, /\.is-synapse \.jv-chatscroll\s*\{[^}]*margin:\s*var\(--syn-band[^}]*black var\(--syn-feather\)[^}]*animation-timeline:\s*scroll\(self\)/);
});

test("Chat wiring enforces Voice safety, zero duplicate hosts/insights, and Decision API contract", () => {
  const chatView = readFileSync(new URL("../src/chat/ChatView.tsx", import.meta.url), "utf8");
  const fullApp = readFileSync(new URL("../src/chat/FullChatApp.tsx", import.meta.url), "utf8");
  const interactiveBrowser = readFileSync(new URL("../src/chat/InteractiveBrowser.tsx", import.meta.url), "utf8");
  const browserPane = readFileSync(new URL("../src/chat/BrowserPane.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/design/interactive-chat.css", import.meta.url), "utf8");
  const horizon = readFileSync(new URL("../src/design/horizon-chat.css", import.meta.url), "utf8");

  // One layout: there is no mode to switch, and the browser lives inside ChatView only, never a second panel beside it.
  assert.doesNotMatch(chatView + fullApp, /jv-mode-switch|chatMode|ChatSidePanel/);

  // Neither Chat draws the old "N steps" tool group, so tool activity never duplicates the actions column or Manual Activity.
  assert.doesNotMatch(chatView, /<ReplyHeading[^>]*group=/);

  // InteractiveBrowser preserves Decision API selectors and hides native HWNDs under intersecting overlays.
  assert.match(interactiveBrowser, /id="chat-side-panel"/);
  assert.match(interactiveBrowser, /className="context-tiles[^"]*"[\s\S]*?data-layout=\{/);
  assert.match(interactiveBrowser, /data-visible-tab=\{/);
  assert.match(interactiveBrowser, /obscured=\{obscured\}/);
  assert.match(browserPane, /const showHost\s*=\s*present\s*&&\s*!obscured\s*&&\s*!!tab\.url\s*&&\s*!tab\.error;/);

  // Dan's Design.md refinements:
  // 1) The Synapse orb and its sources are part of the one Chat layout.
  assert.match(chatView, /\{columnsShown&&<SynapseOrb\b/);
  // 2) Inline Voice directly above composer in full Chat — never VoiceDock, no duplicate scrollback caption,
  //    no share control of its own (the composer's "+" owns sharing), fixed-height browser Voice row.
  assert.match(chatView, /const voiceInline = synapse && state\.voice;/);
  assert.match(chatView, /const voiceDocked = full && !synapse && state\.voice;/);
  assert.match(chatView, /\{!synapse&&<VoiceDock\b/);
  assert.match(chatView, /\{voiceDocked&&dock\.mode!=="expanded"&&captions&&state\.transcript&&<div className="voice-live-caption">/);
  assert.doesNotMatch(chatView, /VoiceSharing|shareSlot|previewSlot|useVisualFeed/);
  assert.match(chatView, /<CallBand chat=\{chat\} still=\{[^}]*\} browser=\{browserOpen\}\/>/);
  const callComposer = readFileSync(new URL("../src/chat/CallComposer.tsx", import.meta.url), "utf8");
  assert.match(callComposer, /className=\{"jv-ic-voice" \+ \(browser \? " is-browser" : ""\)\}/);
  assert.doesNotMatch(callComposer, /VoiceSharing|shareSlot|previewSlot|useVisualFeed/);
  // Every other page draws that same composer, never a second reduced copy of it.
  assert.match(fullApp, /\{call&&<CallComposer\b/);
  assert.match(callComposer, /<ChatComposer\b/);
  assert.match(css, /\.jv \.jv-dock > \.jv-ic-voice\.is-browser\s*\{[^}]*height:\s*58px;/);
  const replyContent = readFileSync(new URL("../src/chat/ReplyContent.tsx", import.meta.url), "utf8");
  // 3) Beside and widget Chat keep a compact expandable Activity; the active reply never borrows an earlier turn's answer in the compact browser;
  //    contextual browser actions reuse the real tabs; lead styling rides on the marked paragraph only.
  assert.match(chatView, /<ManualActivity\b/);
  assert.match(chatView, /const summaryGroup=follow\?exchanges\.at\(-1\):exchanges\[currentIndex\];\s*const lastUserRow=summaryGroup\?\.question;\s*const latestCompactReply=summaryGroup\?\.replies\.at\(-1\);/);
  assert.match(chatView, /browser=\{readTogether\}/);
  assert.match(replyContent, /Read together/);
  assert.match(replyContent, /Compare tabs/);
  assert.doesNotMatch(css, /first-child:not\(:only-child\)/);
  const synapse = readFileSync(new URL("../src/design/synapse.css", import.meta.url), "utf8");
  assert.match(synapse, /\.jarvis-markdown > p\.jv-lead\s*\{/);
  assert.doesNotMatch(horizon, /#(?:[0-9a-f]{3}){1,2}\b/i);
  const insightsTimeline = readFileSync(new URL("../src/chat/InsightsTimeline.tsx", import.meta.url), "utf8");
  assert.match(insightsTimeline, /isLiveRow && item\.kind === "commentary"/);
  assert.match(insightsTimeline, /<JarvisOrb\b/);

  // One failure, one notice: the Voice header strip leaves chat.error to the shared notification system, and both Insights surfaces share one count.
  const voiceContext = chatView.match(/className="voice-context"[\s\S]*?<VoiceLookups chat=\{chat\}\/><\/div>}/);
  assert.ok(voiceContext, "the full-Chat Voice context strip is rendered");
  assert.doesNotMatch(voiceContext[0], /chat\.error/);
  const manualActivity = readFileSync(new URL("../src/chat/ManualActivity.tsx", import.meta.url), "utf8");
  assert.match(insightsTimeline, /failedCount\(items\)/);
  assert.match(manualActivity, /failedCount\(items\)/);

  // Design guard: no hardcoded purple/cyan hex values or lone colored edge stripes. Synapse's only hex values are the
  // approved source colours, each a named token.
  assert.doesNotMatch(css, /#(?:[0-9a-f]{3}){1,2}/i);
  assert.doesNotMatch(synapse.replace(/--syn-c-[a-z]+:\s*#[0-9a-f]{6};/gi, ""), /#(?:[0-9a-f]{3}){1,2}\b/i);
  assert.doesNotMatch(css + synapse, /border-(?:left|right|top|bottom):\s*[2-9]px\s+solid\s+var\(--accent/i);
});
