import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { createChatTransport } from "../electron/chat-transport.mjs";
import { workspaceRequest } from "../electron/workspace-request.mjs";

// jsdom belongs to the repository's web workspace; a Windows-only checkout can point NODE_PATH at it.
const require = createRequire(new URL("../../web/package.json", import.meta.url));
let dom;
try { dom = require.resolve("jsdom"); } catch { /* Windows-only checkout */ }
const skip = !dom && "requires the repository's web workspace dependencies";

const at = id => new Date(Date.UTC(2026, 11, 28, 10, 0, 0, Number(id))).toISOString();
const row = (id, role, text, extra = {}) => ({ id, sessionId: "7", role, text, at: at(id), ...extra });
const table = { version: 1, id: randomUUID(), type: "view", title: "Large", summary: "Large", source: { label: "Jarvis", issuedAt: at(1) },
  data: { view: { version: 1, renderer: "table", title: "Large", source: { id: "now", status: "complete" },
    data: { columns: ["Value"], rows: [["the saved table " + "x".repeat(1500)]] } } } };
const large = row("100", "jarvis", "Here it is.", { replyToTurnId: "99", blocks: [table] });
const bare = ({ blocks, ...reply }) => ({ ...reply, detailOmitted: true });
const question = row("99", "dan", "Show all");
const later = row("101", "dan", "And tomorrow?");
const sse = events => events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");

/** The DB-01 History page: newest first until the size budget, the newest always whole, `nextCursor` for the rest. */
function historyPage(rows, path) {
  const query = new URL(path, "https://example.test").searchParams;
  const before = query.get("before"), session = query.get("sessionId");
  const older = rows.filter(item => (!before || BigInt(item.id) < BigInt(before)) && (!session || item.sessionId === session));
  const page = [];
  let size = 0;
  for (const item of older.toReversed()) {
    size += JSON.stringify(item).length;
    if (page.length === Number(query.get("limit") ?? 50) || page.length && size > 1000) break;
    page.unshift(item);
  }
  return { messages: page, nextCursor: page.length < older.length ? page[0].id : null };
}

/** One server and one transform of the Chat hook for the whole file: a server per test takes a minute each. */
let loading;
const load = () => loading ??= (async () => {
  const vite = await createServer({
    configFile: false, envDir: false, logLevel: "silent", root: fileURLToPath(new URL("..", import.meta.url)),
    cacheDir: join(tmpdir(), "jarvis-chat-detail-test"), server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{ name: "omit-voice", enforce: "pre",
      resolveId: id => ["./useDesktopVoice", "./useLiveTrialVoice"].includes(id) ? "\0voice" : null,
      load: id => id === "\0voice" ? "export const useLiveTrialVoice=(o,c,realtime)=>realtime, useDesktopVoice=()=>({});" : null }],
  });
  const { usePreviewChat } = await vite.ssrLoadModule("/src/chat/usePreviewChat.ts");
  const { default: InlineResults } = await vite.ssrLoadModule("/src/chat/InlineResults.tsx");
  return { vite, usePreviewChat, InlineResults };
})();
after(async () => (await loading)?.vite.close());

/** The real transport, request builder and Chat hook against a synthetic service. */
async function mountChat(server) {
  const calls = [];
  let listener, feed;
  const transport = createChatTransport(async (method, path, body) => {
    calls.push(method + " " + path);
    if (path === "/conversation/sessions") return Response.json({ id: "7" });
    if (path === "/conversation/turns/active") return Response.json({ turns: server.running ? [{ sessionId: "7", messageId: "99" }] : [] });
    if (path.endsWith("/events")) return server.replay?.length ? new Response(sse(server.replay.shift())) : Response.json({}, { status: 404 });
    if (path.startsWith("/conversation/submissions/")) return Response.json({ submissionId: path.split(/[/?]/)[3], kind: "turn", channel: "chat", sessionId: "7", messageId: "99", sourceTurnId: "99" });
    if (path.startsWith("/conversation/history")) return Response.json(historyPage(server.rows, path));
    if (method === "POST" && path.endsWith("/turns")) return new Response(sse(server.send(body)));
    throw new Error("unexpected " + method + " " + path);
  }, event => listener?.(event));
  const { window } = new (require(dom).JSDOM)("<div id='root'></div>", { url: "https://example.test" });
  const api = {
    onChatEvent: next => { listener = next; return () => { listener = null; }; },
    onWorkspaceEvent: next => { feed = next; return () => { feed = null; }; },
    sendChat: transport.send, resumeChat: transport.resume, findChat: transport.find,
    workspace: async (operation, input) => {
      if (operation === "history") {
        const { path } = workspaceRequest(operation, input);
        calls.push("page " + path);
        const page = historyPage(server.rows, path);
        // `exact` stands in for a slow, failing or stale read of one reply.
        return path.includes("sessionId") && await server.exact?.(path) || page;
      }
      return operation === "draft" ? { text: "", revision: 1 } : operation === "writeDraft" ? { text: input.text, revision: 2 } : null;
    },
  };
  window.jarvisWindow = new Proxy(api, { get: (known, name) => known[name] ?? (String(name).startsWith("on") ? () => () => {} : undefined) });
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true });
  const { createRoot } = await import("react-dom/client");
  const { usePreviewChat, InlineResults } = await load();
  const root = createRoot(window.document.querySelector("#root"));
  let chat, owner = "owner";
  const View = () => { chat = usePreviewChat([], owner); return null; };
  const settle = async run => act(async () => { run?.(); for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); });
  const signIn = async next => { owner = next; await settle(() => root.render(createElement(View))); };
  await signIn(owner);
  const until = async condition => { for (let i = 0; i < 300 && !condition(); i++) await act(() => new Promise(resolve => setTimeout(resolve, 10))); };
  return { calls, settle, signIn, until, chat: () => chat,
    emit: (name, data) => settle(() => listener({ name, data, turnId: "99" })),
    /** The account's activity feed reports work, which makes Chat read History again. */
    activity: async () => {
      const pages = () => calls.filter(call => call === "page /conversation/history?limit=50").length, before = pages();
      await settle(() => feed({ type: "conversation", started: false }));
      await until(() => pages() > before);
      await settle();
    },
    /** Long enough for any scheduled read to have run on its own. */
    idle: () => act(() => new Promise(resolve => setTimeout(resolve, 500))),
    rows: () => chat.state.messages.map(message => message.id),
    shown: (id = "100") => {
      const blocks = chat.state.messages.find(message => message.id === id)?.blocks;
      return blocks ? renderToStaticMarkup(createElement(InlineResults, { blocks, open() {}, onNote() {}, account: "owner" })) : "";
    },
    posts: () => calls.filter(call => call.startsWith("POST ")),
    async close() {
      await act(async () => root.unmount());
      window.close();
      for (const name of Object.keys(globals)) {
        if (saved[name]) Object.defineProperty(globalThis, name, saved[name]);
        else delete globalThis[name];
      }
    } };
}

const exactRead = "page /conversation/history?before=101&limit=1&sessionId=7";

for (const [name, ending] of [["continued", "the stream is lost"], ["interrupted", "the turn fails"], ["done", "the turn ends"]]) {
  test(`a ${name} reply sent without its detail is read by id behind a later message, also when ${ending}`, { skip }, async () => {
    const replay = [["user", question], [name, bare(large)], ...(name === "interrupted" ? [["error", { error: "The turn failed." }]] : [])];
    // A lost connection also fails the first read, so the reconnect has to bring the reply.
    let fail = name === "continued" ? 1 : 0;
    const server = { rows: [question, large, later], running: true, replay: [replay],
      exact: async () => { if (fail-- > 0) throw new Error("Jarvis could not reach the server."); } };
    const app = await mountChat(server);
    const reads = () => app.calls.filter(call => call === exactRead).length;
    try {
      await app.until(() => app.shown());
      assert.match(app.shown(), /the saved table/);
      assert.deepEqual(app.rows(), ["99", "100", "101"]);
      assert.deepEqual(app.chat().state.messages[1].blocks, [table]);
      assert.equal(reads(), name === "continued" ? 2 : 1);
      assert.equal(app.calls.includes("GET /conversation/sessions/7/turns/99/events"), true);
      assert.deepEqual(app.posts(), []);
      // A replayed copy without detail leaves what was read, and is not read again.
      const before = reads();
      await app.emit(name, bare(large));
      assert.match(app.shown(), /the saved table/);
      assert.deepEqual(app.rows(), ["99", "100", "101"]);
      assert.equal(reads(), before);
    } finally { await app.close(); }
  });
}

test("a failed read of the saved reply is retried on request, and another account never gets it", { skip }, async () => {
  let fail = 1, release;
  const gate = new Promise(resolve => { release = resolve; });
  const server = { rows: [question, large, later], running: true, replay: [[["user", question], ["done", bare(large)]]],
    exact: async () => { if (fail-- > 0) throw new Error("Jarvis returned HTTP 503."); } };
  const app = await mountChat(server);
  try {
    await app.until(() => app.calls.includes(exactRead));
    assert.equal(app.shown(), "");
    assert.equal(app.chat().state.messages.find(message => message.id === "100").text, "Here it is.");
    server.running = false;
    await app.settle(() => app.chat().dispatch({ type: "retry" }));
    await app.until(() => app.shown());
    assert.match(app.shown(), /the saved table/);
    assert.deepEqual(app.rows(), ["99", "100", "101"]);
    assert.deepEqual(app.posts(), []);
    // A read still in flight when the account changes is dropped, and the new account never asks for it.
    const next = { ...large, id: "102", at: at("102") };
    server.rows = [...server.rows, next, row("103", "dan", "Thanks")];
    server.exact = () => gate;
    await app.emit("done", bare(next));
    await app.until(() => app.calls.includes("page /conversation/history?before=103&limit=1&sessionId=7"));
    server.rows = [];
    await app.signIn("other");
    release();
    await app.settle();
    assert.deepEqual(app.rows(), []);
    const reads = app.calls.filter(call => call.includes("sessionId")).length;
    await app.settle(() => app.chat().dispatch({ type: "retry" }));
    assert.equal(app.calls.filter(call => call.includes("sessionId")).length, reads);
  } finally { await app.close(); }
});

const nativeResults = [{ version: 1, blockId: table.id, kind: "calendar", events: [{ eventId: "e1", calendarId: "primary", readOnly: false }] }];

for (const [shape, saved] of [["cards", large], ["native results only", row("100", "jarvis", "Here it is.", { replyToTurnId: "99", nativeResults })]]) {
  test(`a read that cannot see the reply yet keeps it pending until its saved ${shape} arrive`, { skip }, async () => {
    // Only the preceding message is older than id 101, so a stale exact read answers with nothing or with that one.
    let answer = { messages: [], nextCursor: null };
    const app = await mountChat({ rows: [question, large, later], running: true, replay: [[["user", question], ["done", bare(large)]]], exact: () => answer });
    const reads = () => app.calls.filter(call => call === exactRead).length;
    const detail = () => app.chat().state.messages.find(message => message.id === "100");
    try {
      await app.until(() => reads() > 0);
      await app.settle();
      for (const miss of [answer, { messages: [question], nextCursor: null }]) {
        answer = miss;
        const before = reads();
        await app.activity();
        assert.equal(reads(), before + 1, "each later read asks once");
        await app.idle();
        assert.equal(reads(), before + 1, "a miss starts no read of its own");
        assert.equal(detail().blocks ?? detail().nativeResults, undefined);
        assert.deepEqual(app.rows(), ["99", "100", "101"]);
        assert.equal(app.chat().error, "");
      }
      answer = { messages: [saved], nextCursor: "100" };
      await app.activity();
      assert.deepEqual([detail().blocks, detail().nativeResults], [saved.blocks, saved.nativeResults]);
      if (saved.blocks) assert.match(app.shown(), /the saved table/);
      assert.deepEqual(app.rows(), ["99", "100", "101"]);
      const recovered = reads();
      await app.activity();
      await app.emit("done", bare(large));
      assert.equal(reads(), recovered, "a recovered reply is not read again");
      assert.deepEqual(app.posts(), []);
    } finally { await app.close(); }
  });
}

test("a reply missing from a stale latest page is taken from a later page without a second read of it", { skip }, async () => {
  const server = { rows: [question], running: true, replay: [[["user", question], ["done", bare(large)]]] };
  const app = await mountChat(server);
  try {
    await app.until(() => app.calls.some(call => call.includes("sessionId")));
    await app.settle();
    const reads = app.calls.filter(call => call.includes("sessionId")).length;
    server.rows = [question, large];
    await app.activity();
    assert.match(app.shown(), /the saved table/);
    assert.deepEqual(app.rows(), ["99", "100"]);
    assert.equal(app.calls.filter(call => call.includes("sessionId")).length, reads);
    assert.deepEqual(app.posts(), []);
  } finally { await app.close(); }
});

test("one reply that cannot be read does not hold back a later one", { skip }, async () => {
  const second = { ...large, id: "102", at: at("102") };
  let broken = true;
  const app = await mountChat({ rows: [question, large, second, row("103", "dan", "Thanks")], running: true,
    replay: [[["user", question], ["continued", bare(large)], ["done", bare(second)]]],
    exact: path => { if (broken && path.includes("before=101")) throw new Error("Jarvis returned HTTP 503."); } });
  try {
    await app.until(() => app.shown("102"));
    assert.match(app.shown("102"), /the saved table/);
    assert.equal(app.shown(), "");
    assert.match(app.chat().error, /503/);
    broken = false;
    await app.activity();
    assert.match(app.shown(), /the saved table/);
    assert.equal(app.chat().error, "");
    assert.deepEqual(app.rows(), ["99", "100", "102", "103"]);
    assert.deepEqual(app.posts(), []);
  } finally { await app.close(); }
});

test("a reply saved while the stream was lost and its replay is gone comes from History, and nothing is sent again", { skip }, async () => {
  for (const echoed of [true, false]) {
    const server = { rows: [], send: body => {
      server.rows = [question, large, later];
      return echoed ? [["user", { ...question, submissionId: body.submissionId }]] : [];
    } };
    const app = await mountChat(server);
    try {
      await app.settle(() => app.chat().dispatch({ type: "send", text: "Show all" }));
      await app.until(() => app.shown() && !app.chat().error);
      assert.match(app.shown(), /the saved table/);
      assert.deepEqual(app.rows(), ["99", "100", "101"]);
      assert.equal(app.calls.includes("GET /conversation/sessions/7/turns/99/events"), echoed, "only an acknowledged turn can be reattached");
      assert.equal(app.calls.some(call => call.startsWith("GET /conversation/submissions/")), !echoed);
      assert.equal(app.chat().kept.length, 0);
      assert.deepEqual(app.posts(), ["POST /conversation/sessions", "POST /conversation/sessions/7/turns"]);
    } finally { await app.close(); }
  }
});
