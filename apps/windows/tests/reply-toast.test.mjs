import test from "node:test";
import assert from "node:assert/strict";
import { replyToastAction } from "../src/chat/reply-toast.mjs";

const reply = { id: "r1", role: "assistant", text: "Done" };
const hidden = { id: "r2", role: "assistant", text: "", blocks: [{ type: "view", title: "Browser task", data: { view: { renderer: "text", title: "Browser task", source: { id: "now" }, data: { format: "plain", content: "Browser: x\nStep 1\nAction: y\nResult: z" } } } }] };
const state = { toastAccount: "dan", account: "dan", owner: "dan", messages: [reply, hidden] };

test("a reply toast opens Chat at its reply while that reply is shown", () => {
  assert.deepEqual(replyToastAction({ ...state, id: "r1" }), { target: "r1" });
});

test("a stale reply toast still opens Chat but never targets a reply that is gone or not shown", () => {
  assert.deepEqual(replyToastAction({ ...state, id: "gone" }), { target: null });
  assert.deepEqual(replyToastAction({ ...state, id: "r2" }), { target: null });
  assert.deepEqual(replyToastAction({ ...state, id: "r1", owner: "other" }), { target: null });
});

test("a reply toast from another account does nothing", () => {
  assert.equal(replyToastAction({ ...state, id: "r1", account: "other", owner: "other" }), null);
  assert.equal(replyToastAction({ ...state, id: "r1", account: null }), null);
});
