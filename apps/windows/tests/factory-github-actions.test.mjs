import assert from "node:assert/strict";
import test from "node:test";
import { workspaceRequest } from "../electron/workspace-request.mjs";
import { actionAsk, actionDone, actionLabel, knownActions, stillOffered, validActionResult } from "../src/factory/github-actions.mjs";

test("a GitHub action on a Factory task is sent only when confirmed and names what it touches", () => {
  assert.deepEqual(workspaceRequest("factoryGithubAction", { id: "42", kind: "delete_branch", confirmed: true }),
    { method: "POST", path: "/factory/tasks/42/github-actions", body: { kind: "delete_branch", confirmed: true } });
  assert.throws(() => workspaceRequest("factoryGithubAction", { id: "42", kind: "delete_branch" }));
  assert.throws(() => workspaceRequest("factoryGithubAction", { id: "42", kind: "merge", confirmed: true }));
  assert.equal(workspaceRequest("factoryCleanup", { project: "7" }).path, "/factory/cleanup?project=7");
  assert.equal(workspaceRequest("factoryCleanup", {}).path, "/factory/cleanup");
  // Start again is sent without a confirmation first, so the server can say what it costs; only the owner's answer adds confirm.
  assert.deepEqual(workspaceRequest("factoryControl", { id: "42", action: "start_again" }).body, { action: "start_again" });
  assert.deepEqual(workspaceRequest("factoryControl", { id: "42", action: "start_again", confirm: true }).body, { action: "start_again", confirm: true });

  const target = { issue: 12, pull: null, branch: "factory/task-42" };
  assert.deepEqual(knownActions(["close_issue_done", "force_push", "delete_branch"]), ["close_issue_done", "delete_branch"]);
  assert.equal(actionLabel("close_issue_not_planned", target), "Close issue #12 as not planned");
  assert.equal(actionLabel("close_pull_request", target), "", "an action with nothing to name is not offered");
  assert.match(actionAsk("delete_branch", target), /^Delete branch factory\/task-42 on GitHub\?/);
  assert.equal(validActionResult({ action: "delete_branch", status: "already_deleted", changed: false }, "delete_branch"), true);
  assert.equal(validActionResult({ action: "delete_branch", status: "closed", changed: true }, "delete_branch"), false);
  assert.equal(actionDone("delete_branch", "already_deleted", target), "Branch factory/task-42 was already deleted on GitHub.");
  assert.equal(actionDone("reopen_issue", "reopened", target), "Issue #12 reopened.");
});

test("several tasks at once: one button and one question that names every target", async () => {
  const { bulkAsk, bulkKinds, bulkLabel } = await import("../src/factory/github-actions.mjs");
  assert.ok(!bulkKinds.some(kind => kind.startsWith("reopen")));
  assert.equal(bulkLabel("delete_branch", 3), "Delete 3 branches");
  assert.equal(bulkLabel("close_issue_not_planned", 1), "Close 1 issue as not planned");
  assert.equal(bulkLabel("close_pull_request", 2), "Close 2 pull requests");
  const ask = bulkAsk("delete_branch", [{ issue: 1, pull: null, branch: "factory/a" }, { issue: 2, pull: null, branch: "factory/b" }]);
  assert.match(ask, /^Delete 2 branches on GitHub: factory\/a, factory\/b\? This cannot be undone/);
  assert.equal(bulkAsk("close_issue_done", [{ issue: 7, pull: null, branch: null }]), "Close 1 issue as done on GitHub: #7?");
});

test("a confirmation belongs to an offered action, target, task and verified report",()=>{
  const evidence={},target={issue:77,pull:12,branch:"factory/test"};
  for(const kind of ["reopen_issue","close_issue_done","close_issue_not_planned","close_pull_request","reopen_pull_request","delete_branch"]){
    const ask={kind,evidence,taskId:"31",label:actionLabel(kind,target)};
    assert.ok(stillOffered(ask,"31",evidence,[kind],target));
    assert.ok(!stillOffered(ask,"31",undefined,[kind],target),"pending or failed");
    assert.ok(!stillOffered(ask,"31",{},[kind],target),"replacement evidence");
    assert.ok(!stillOffered(ask,"32",evidence,[kind],target),"another task");
    assert.ok(!stillOffered(ask,"31",evidence,[],target),"withdrawn action");
    assert.ok(!stillOffered(ask,"31",evidence,[kind],{issue:78,pull:13,branch:"factory/other"}));
  }
});
